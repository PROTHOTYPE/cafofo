use std::collections::{HashMap, VecDeque};
use std::path::{Path as FsPath, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use axum::body::Body;
use axum::extract::{Path, Query, State};
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde::{Deserialize, Serialize};
use tokio::io::{AsyncReadExt, AsyncSeekExt};
use tokio::process::Command;
use tokio::sync::{watch, Mutex, Semaphore};
use tokio_util::io::ReaderStream;
use uuid::Uuid;

use crate::state::AppState;

const DEFAULT_MAX_CACHED_AUDIO_FILES: usize = 20;
const DEFAULT_MAX_CACHE_BYTES: u64 = 512 * 1024 * 1024; // 512 MiB
const DEFAULT_CACHE_TTL_SECS: u64 = 24 * 60 * 60; // 24 horas
const STALE_PART_FILE_TTL: Duration = Duration::from_secs(10 * 60);
const CACHE_JANITOR_INTERVAL: Duration = Duration::from_secs(30 * 60);
const SEARCH_RATE_LIMIT_WINDOW: Duration = Duration::from_secs(10);
const MAX_SEARCHES_PER_WINDOW: usize = 6;
const PREPARE_RATE_LIMIT_WINDOW: Duration = Duration::from_secs(10);
const MAX_PREPARES_PER_WINDOW: usize = 10;
const MAX_CONCURRENT_YTDLP_SEARCHES: usize = 2;
const SEARCH_PERMIT_WAIT_TIMEOUT: Duration = Duration::from_secs(5);

#[derive(Debug, Clone, Copy)]
struct CacheEvictionPolicy {
    max_files: usize,
    max_bytes: u64,
    ttl: Duration,
    stale_part_ttl: Duration,
}

impl CacheEvictionPolicy {
    fn from_env() -> Self {
        let max_files = std::env::var("CAFOFO_MUSIC_CACHE_MAX_FILES")
            .ok()
            .and_then(|v| v.trim().parse::<usize>().ok())
            .filter(|&v| v > 0)
            .unwrap_or(DEFAULT_MAX_CACHED_AUDIO_FILES);
        let max_bytes = std::env::var("CAFOFO_MUSIC_CACHE_MAX_MB")
            .ok()
            .and_then(|v| v.trim().parse::<u64>().ok())
            .filter(|&v| v > 0)
            .map(|mb| mb.saturating_mul(1024 * 1024))
            .unwrap_or(DEFAULT_MAX_CACHE_BYTES);
        let ttl = std::env::var("CAFOFO_MUSIC_CACHE_TTL_HOURS")
            .ok()
            .and_then(|v| v.trim().parse::<u64>().ok())
            .filter(|&v| v > 0)
            .map(|h| Duration::from_secs(h.saturating_mul(3600)))
            .unwrap_or(Duration::from_secs(DEFAULT_CACHE_TTL_SECS));

        Self {
            max_files,
            max_bytes,
            ttl,
            stale_part_ttl: STALE_PART_FILE_TTL,
        }
    }
}

fn music_cache_dir() -> PathBuf {
    std::env::temp_dir().join("cafofo-music")
}

fn ytdlp_cache_dir() -> PathBuf {
    std::env::temp_dir().join("yt-dlp-cache")
}

/// Cópia temporária gravável de `cookies.txt` para cada invocação do `yt-dlp`.
/// Evita `OSError: Read-only file system` quando `/etc/cafofo` está montado `:ro`
/// no Docker e impede corrupção por escritas concorrentes no arquivo original.
struct TempCookiesGuard {
    path: PathBuf,
}

impl TempCookiesGuard {
    fn copy_from(source: &FsPath) -> Option<Self> {
        let dest = std::env::temp_dir().join(format!(
            "cafofo-ytdlp-cookies-{}.txt",
            Uuid::new_v4().simple()
        ));
        if let Err(err) = std::fs::copy(source, &dest) {
            tracing::warn!(
                source = %source.display(),
                %err,
                "failed to create writable temp copy of cookies file; falling back to source path"
            );
            return None;
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(&dest, std::fs::Permissions::from_mode(0o600));
        }
        Some(Self { path: dest })
    }
}

impl Drop for TempCookiesGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.path);
    }
}

#[derive(Debug, Clone, Default)]
struct YtdlpRuntimeConfig {
    pot_provider_url: Option<String>,
    cookies_file: Option<String>,
    proxy_url: Option<String>,
    js_runtimes: Option<String>,
}

impl YtdlpRuntimeConfig {
    fn from_env() -> Self {
        let read = |key: &str| {
            std::env::var(key)
                .ok()
                .map(|v| v.trim().to_string())
                .filter(|v| !v.is_empty())
        };
        Self {
            pot_provider_url: read("YTDLP_POT_PROVIDER_URL"),
            cookies_file: read("YTDLP_COOKIES_FILE"),
            proxy_url: read("YTDLP_PROXY"),
            js_runtimes: read("YTDLP_JS_RUNTIMES"),
        }
    }

    fn extra_args_with_cookies(&self, cookies_override: Option<&FsPath>) -> Vec<String> {
        let mut args = Vec::new();
        if let Some(ref pot_url) = self.pot_provider_url {
            args.push("--extractor-args".to_string());
            args.push(format!("youtubepot-bgutilhttp:base_url={pot_url}"));
        }
        if let Some(ref js_rt) = self.js_runtimes {
            args.push("--js-runtimes".to_string());
            args.push(js_rt.clone());
        }
        if let Some(override_path) = cookies_override {
            args.push("--cookies".to_string());
            args.push(override_path.to_string_lossy().to_string());
        } else if let Some(ref cookies) = self.cookies_file {
            if FsPath::new(cookies).is_file() {
                args.push("--cookies".to_string());
                args.push(cookies.clone());
            } else {
                tracing::warn!(
                    path = %cookies,
                    "YTDLP_COOKIES_FILE is configured but file does not exist; continuing without cookies"
                );
            }
        }
        if let Some(ref proxy) = self.proxy_url {
            args.push("--proxy".to_string());
            args.push(proxy.clone());
        }
        args
    }

    #[cfg(test)]
    fn extra_args(&self) -> Vec<String> {
        self.extra_args_with_cookies(None)
    }
}

pub fn ytdlp_pot_configured() -> bool {
    YtdlpRuntimeConfig::from_env().pot_provider_url.is_some()
}

pub fn ytdlp_cookies_configured() -> bool {
    YtdlpRuntimeConfig::from_env()
        .cookies_file
        .as_deref()
        .is_some_and(|p| FsPath::new(p).is_file())
}

fn apply_ytdlp_runtime_args(cmd: &mut Command) -> Option<TempCookiesGuard> {
    let cfg = YtdlpRuntimeConfig::from_env();
    let guard = cfg
        .cookies_file
        .as_deref()
        .map(FsPath::new)
        .filter(|p| p.is_file())
        .and_then(TempCookiesGuard::copy_from);
    let override_path = guard.as_ref().map(|g| g.path.as_path());
    for arg in cfg.extra_args_with_cookies(override_path) {
        cmd.arg(arg);
    }
    guard
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MusicSearchResult {
    pub video_id: String,
    pub title: String,
    pub author: String,
    pub duration_sec: u64,
    pub thumbnail_url: String,
    pub url: String,
}

#[derive(Debug, Clone)]
struct CachedAudioFile {
    path: PathBuf,
    content_type: &'static str,
}

type InFlightDownloadRx = watch::Receiver<Option<Result<CachedAudioFile, String>>>;

#[derive(Debug, Clone)]
pub struct MusicHub {
    in_flight_downloads: Arc<Mutex<HashMap<String, InFlightDownloadRx>>>,
    download_semaphore: Arc<Semaphore>,
    search_semaphore: Arc<Semaphore>,
    search_rate_limits: Arc<Mutex<HashMap<String, VecDeque<Instant>>>>,
    prepare_rate_limits: Arc<Mutex<HashMap<String, VecDeque<Instant>>>>,
    http: reqwest::Client,
}

impl Default for MusicHub {
    fn default() -> Self {
        Self {
            in_flight_downloads: Arc::new(Mutex::new(HashMap::new())),
            download_semaphore: Arc::new(Semaphore::new(2)),
            search_semaphore: Arc::new(Semaphore::new(MAX_CONCURRENT_YTDLP_SEARCHES)),
            search_rate_limits: Arc::new(Mutex::new(HashMap::new())),
            prepare_rate_limits: Arc::new(Mutex::new(HashMap::new())),
            http: reqwest::Client::builder()
                .timeout(Duration::from_secs(6))
                .build()
                .expect("failed to build music reqwest client"),
        }
    }
}

fn check_user_rate_limit(
    buckets: &mut HashMap<String, VecDeque<Instant>>,
    user_id: &str,
    now: Instant,
    max_requests: usize,
    window: Duration,
) -> bool {
    if buckets.len() > 512 {
        buckets.retain(|_, q| {
            while let Some(&front) = q.front() {
                if now.saturating_duration_since(front) >= window {
                    q.pop_front();
                } else {
                    break;
                }
            }
            !q.is_empty()
        });
    }

    let queue = buckets.entry(user_id.to_string()).or_default();
    while let Some(&front) = queue.front() {
        if now.saturating_duration_since(front) >= window {
            queue.pop_front();
        } else {
            break;
        }
    }
    if queue.len() >= max_requests {
        return false;
    }
    queue.push_back(now);
    true
}

#[derive(Debug, Deserialize)]
pub struct PrepareQuery {
    pub wait: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct SearchQuery {
    pub q: String,
}

#[allow(dead_code)]
#[derive(Debug, Deserialize)]
pub struct StreamQuery {
    pub start: Option<f64>,
    pub token: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct ErrorBody {
    error: String,
}

fn is_valid_video_id(video_id: &str) -> bool {
    video_id.len() == 11
        && video_id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_'))
}

fn extract_youtube_video_id(input: &str) -> Option<String> {
    let trimmed = input.trim();
    if is_valid_video_id(trimmed) {
        return Some(trimmed.to_string());
    }
    let lower = trimmed.to_ascii_lowercase();
    if !(lower.starts_with("http://") || lower.starts_with("https://")) {
        return None;
    }

    // youtu.be/<id>
    if let Some(pos) = lower.find("youtu.be/") {
        let rest = &trimmed[pos + "youtu.be/".len()..];
        let candidate: String = rest
            .chars()
            .take_while(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_'))
            .collect();
        if is_valid_video_id(&candidate) {
            return Some(candidate);
        }
    }

    // youtube.com/watch?v=<id> or music.youtube.com/watch?v=<id>
    if let Some(pos) = lower.find("v=") {
        let rest = &trimmed[pos + 2..];
        let candidate: String = rest
            .chars()
            .take_while(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_'))
            .collect();
        if is_valid_video_id(&candidate) {
            return Some(candidate);
        }
    }

    // youtube.com/shorts/<id> or /embed/<id>
    for marker in ["shorts/", "embed/"] {
        if let Some(pos) = lower.find(marker) {
            let rest = &trimmed[pos + marker.len()..];
            let candidate: String = rest
                .chars()
                .take_while(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_'))
                .collect();
            if is_valid_video_id(&candidate) {
                return Some(candidate);
            }
        }
    }

    None
}

async fn authenticate_request(
    headers: &HeaderMap,
    state: &AppState,
) -> Result<String, (StatusCode, Json<ErrorBody>)> {
    let raw = headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .trim();
    let token = raw
        .strip_prefix("Bearer ")
        .or_else(|| raw.strip_prefix("bearer "))
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            (
                StatusCode::UNAUTHORIZED,
                Json(ErrorBody {
                    error: "Authorization Bearer token obrigatório.".to_string(),
                }),
            )
        })?;

    let authed = state.auth.verify_bearer_token(token).await.map_err(|err| {
        (
            StatusCode::UNAUTHORIZED,
            Json(ErrorBody {
                error: format!("Token inválido: {err}"),
            }),
        )
    })?;
    Ok(authed.user_id)
}

fn parse_ytdlp_json_line(line: &str) -> Option<MusicSearchResult> {
    let v: serde_json::Value = serde_json::from_str(line).ok()?;
    let video_id = v.get("id")?.as_str()?.trim().to_string();
    if !is_valid_video_id(&video_id) {
        return None;
    }
    let title = v
        .get("title")
        .and_then(|x| x.as_str())
        .unwrap_or("Faixa do YouTube")
        .trim()
        .to_string();
    let author = v
        .get("uploader")
        .or_else(|| v.get("channel"))
        .or_else(|| v.get("artist"))
        .and_then(|x| x.as_str())
        .unwrap_or("YouTube")
        .trim()
        .to_string();
    let duration_sec = v
        .get("duration")
        .and_then(|x| x.as_f64())
        .map(|d| d.max(0.0).round() as u64)
        .unwrap_or(0);
    let thumbnail_url = v
        .get("thumbnail")
        .and_then(|x| x.as_str())
        .map(str::to_string)
        .or_else(|| {
            v.get("thumbnails")
                .and_then(|arr| arr.as_array())
                .and_then(|arr| arr.last())
                .and_then(|obj| obj.get("url"))
                .and_then(|u| u.as_str())
                .map(str::to_string)
        })
        .unwrap_or_else(|| format!("https://i.ytimg.com/vi/{video_id}/hqdefault.jpg"));

    Some(MusicSearchResult {
        url: format!("https://www.youtube.com/watch?v={video_id}"),
        video_id,
        title,
        author,
        duration_sec,
        thumbnail_url,
    })
}

pub async fn search_music_handler(
    headers: HeaderMap,
    Query(query): Query<SearchQuery>,
    State(state): State<AppState>,
) -> Result<Json<Vec<MusicSearchResult>>, (StatusCode, Json<ErrorBody>)> {
    let user_id = authenticate_request(&headers, &state).await?;
    let clean_q = query.q.trim();
    if clean_q.is_empty() || clean_q.len() > 240 {
        return Err((
            StatusCode::BAD_REQUEST,
            Json(ErrorBody {
                error: "Informe o nome de uma música ou um link do YouTube.".to_string(),
            }),
        ));
    }

    {
        let mut limits = state.music.search_rate_limits.lock().await;
        if !check_user_rate_limit(
            &mut limits,
            &user_id,
            Instant::now(),
            MAX_SEARCHES_PER_WINDOW,
            SEARCH_RATE_LIMIT_WINDOW,
        ) {
            return Err((
                StatusCode::TOO_MANY_REQUESTS,
                Json(ErrorBody {
                    error: "Muitas buscas seguidas. Aguarde alguns segundos e tente novamente."
                        .to_string(),
                }),
            ));
        }
    }

    let _search_permit = tokio::time::timeout(
        SEARCH_PERMIT_WAIT_TIMEOUT,
        state.music.search_semaphore.acquire(),
    )
    .await
    .map_err(|_| {
        (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(ErrorBody {
                error: "Servidor de busca ocupado no momento. Tente novamente em instantes."
                    .to_string(),
            }),
        )
    })?
    .map_err(|_| {
        (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(ErrorBody {
                error: "Serviço de busca indisponível.".to_string(),
            }),
        )
    })?;

    let ytdlp_cache = ytdlp_cache_dir();
    let _ = tokio::fs::create_dir_all(&ytdlp_cache).await;

    if let Some(video_id) = extract_youtube_video_id(clean_q) {
        let watch_url = format!("https://www.youtube.com/watch?v={video_id}");
        let mut cmd = Command::new("yt-dlp");
        cmd.kill_on_drop(true)
            .stdin(Stdio::null())
            .arg("--no-playlist")
            .arg("--dump-single-json")
            .arg("--skip-download")
            .arg("--no-warnings")
            .arg("--cache-dir")
            .arg(&ytdlp_cache)
            .arg("--extractor-args")
            .arg("youtube:player_client=android,tv_embedded,web");
        let _cookies_guard = apply_ytdlp_runtime_args(&mut cmd);
        cmd.arg(&watch_url);

        let output = tokio::time::timeout(Duration::from_secs(12), cmd.output()).await;

        if let Ok(Ok(out)) = output {
            if out.status.success() {
                let stdout = String::from_utf8_lossy(&out.stdout);
                if let Some(parsed) = parse_ytdlp_json_line(stdout.trim()) {
                    return Ok(Json(vec![parsed]));
                }
            }
        }

        // Fast oEmbed fallback if yt-dlp metadata timed out
        if let Ok(resp) = state
            .music
            .http
            .get(format!(
                "https://www.youtube.com/oembed?url=https://www.youtube.com/watch?v={video_id}&format=json"
            ))
            .send()
            .await
        {
            if let Ok(val) = resp.json::<serde_json::Value>().await {
                let title = val
                    .get("title")
                    .and_then(|v| v.as_str())
                    .unwrap_or("Vídeo do YouTube")
                    .to_string();
                let author = val
                    .get("author_name")
                    .and_then(|v| v.as_str())
                    .unwrap_or("YouTube")
                    .to_string();
                return Ok(Json(vec![MusicSearchResult {
                    thumbnail_url: format!("https://i.ytimg.com/vi/{video_id}/hqdefault.jpg"),
                    url: watch_url,
                    video_id,
                    title,
                    author,
                    duration_sec: 0,
                }]));
            }
        }

        return Ok(Json(vec![MusicSearchResult {
            thumbnail_url: format!("https://i.ytimg.com/vi/{video_id}/hqdefault.jpg"),
            url: watch_url,
            video_id: video_id.clone(),
            title: format!("YouTube ({video_id})"),
            author: "YouTube".to_string(),
            duration_sec: 0,
        }]));
    }

    let search_arg = format!("ytsearch5:{clean_q}");
    let mut search_cmd = Command::new("yt-dlp");
    search_cmd
        .kill_on_drop(true)
        .stdin(Stdio::null())
        .arg("--flat-playlist")
        .arg("--dump-json")
        .arg("--skip-download")
        .arg("--no-warnings")
        .arg("--cache-dir")
        .arg(&ytdlp_cache);
    let _cookies_guard = apply_ytdlp_runtime_args(&mut search_cmd);
    search_cmd.arg(&search_arg);

    let output = tokio::time::timeout(Duration::from_secs(15), search_cmd.output())
        .await
    .map_err(|_| {
        (
            StatusCode::GATEWAY_TIMEOUT,
            Json(ErrorBody {
                error: "Busca no YouTube excedeu o tempo limite.".to_string(),
            }),
        )
    })?
    .map_err(|err| {
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(ErrorBody {
                error: format!("Erro ao executar yt-dlp: {err}"),
            }),
        )
    })?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        tracing::warn!(%stderr, "yt-dlp search failed");
        return Err((
            StatusCode::BAD_GATEWAY,
            Json(ErrorBody {
                error: "Não foi possível buscar no YouTube agora. Tente colar o link direto.".to_string(),
            }),
        ));
    }

    let stdout = String::from_utf8_lossy(&output.stdout);
    let results: Vec<MusicSearchResult> = stdout
        .lines()
        .filter_map(parse_ytdlp_json_line)
        .take(5)
        .collect();

    Ok(Json(results))
}

fn content_type_for_ext(ext: &str) -> &'static str {
    match ext.to_ascii_lowercase().as_str() {
        "m4a" | "mp4" => "audio/mp4",
        "webm" => "audio/webm",
        "mp3" => "audio/mpeg",
        "ogg" | "opus" => "audio/ogg",
        _ => "audio/mp4",
    }
}

async fn touch_file_mtime(path: PathBuf) {
    let _ = tokio::task::spawn_blocking(move || {
        if let Ok(file) = std::fs::OpenOptions::new().write(true).open(&path) {
            let _ = file.set_modified(SystemTime::now());
        }
    })
    .await;
}

async fn find_cached_audio_file(video_id: &str) -> Option<CachedAudioFile> {
    let cache_dir = music_cache_dir();
    let policy = CacheEvictionPolicy::from_env();
    let now = SystemTime::now();

    for ext in ["m4a", "mp4", "webm", "mp3", "ogg"] {
        let candidate = cache_dir.join(format!("{video_id}.{ext}"));
        if let Ok(meta) = tokio::fs::metadata(&candidate).await {
            if meta.len() > 4096 {
                let modified = meta.modified().unwrap_or(UNIX_EPOCH);
                if now.duration_since(modified).unwrap_or(Duration::ZERO) >= policy.ttl {
                    let _ = tokio::fs::remove_file(&candidate).await;
                    continue;
                }
                touch_file_mtime(candidate.clone()).await;
                return Some(CachedAudioFile {
                    path: candidate,
                    content_type: content_type_for_ext(ext),
                });
            }
        }
    }
    None
}

async fn prune_music_cache_dir(
    cache_dir: &FsPath,
    policy: CacheEvictionPolicy,
    now: SystemTime,
) -> usize {
    let Ok(mut rd) = tokio::fs::read_dir(cache_dir).await else {
        return 0;
    };

    let mut removed = 0usize;
    let mut entries: Vec<(PathBuf, SystemTime, u64)> = Vec::new();
    let mut total_bytes: u64 = 0;

    while let Ok(Some(ent)) = rd.next_entry().await {
        let path = ent.path();
        let Ok(meta) = ent.metadata().await else {
            continue;
        };
        if !meta.is_file() {
            continue;
        }

        let modified = meta.modified().unwrap_or(UNIX_EPOCH);
        let age = now.duration_since(modified).unwrap_or(Duration::ZERO);
        let name = ent.file_name();
        let name_str = name.to_string_lossy();

        if name_str.contains(".part.") {
            if age >= policy.stale_part_ttl && tokio::fs::remove_file(&path).await.is_ok() {
                removed += 1;
            }
            continue;
        }

        if age >= policy.ttl {
            if tokio::fs::remove_file(&path).await.is_ok() {
                removed += 1;
            }
            continue;
        }

        let size = meta.len();
        total_bytes = total_bytes.saturating_add(size);
        entries.push((path, modified, size));
    }

    // Ordena do menos recentemente acessado (LRU) para o mais recente
    entries.sort_by_key(|(_, mtime, _)| *mtime);

    let mut remaining = entries.len();
    for (path, _, size) in entries {
        let exceeds_files = remaining > policy.max_files;
        let exceeds_bytes = remaining > 1 && total_bytes > policy.max_bytes;
        if !exceeds_files && !exceeds_bytes {
            break;
        }
        if tokio::fs::remove_file(&path).await.is_ok() {
            removed += 1;
            remaining = remaining.saturating_sub(1);
            total_bytes = total_bytes.saturating_sub(size);
        }
    }

    removed
}

async fn prune_music_cache_if_needed() {
    let cache_dir = music_cache_dir();
    let policy = CacheEvictionPolicy::from_env();
    let removed = prune_music_cache_dir(&cache_dir, policy, SystemTime::now()).await;
    if removed > 0 {
        tracing::info!(removed, "pruned expired/LRU cached music files");
    }
}

/// Inicia limpeza periódica em background do cache de áudio em disco (TTL + LRU + `.part` órfãos).
pub fn spawn_cache_janitor() {
    tokio::spawn(async {
        prune_music_cache_if_needed().await;
        let mut interval = tokio::time::interval(CACHE_JANITOR_INTERVAL);
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        interval.tick().await; // consome o tick imediato
        loop {
            interval.tick().await;
            prune_music_cache_if_needed().await;
        }
    });
}

async fn download_audio_to_cache(video_id: &str) -> Result<CachedAudioFile, String> {
    let cache_dir = music_cache_dir();
    let ytdlp_cache = ytdlp_cache_dir();
    let _ = tokio::fs::create_dir_all(&cache_dir).await;
    let _ = tokio::fs::create_dir_all(&ytdlp_cache).await;

    let unique = Uuid::new_v4().simple().to_string();
    let part_prefix = format!("{video_id}.part.{unique}.");
    let out_template = cache_dir.join(format!("{part_prefix}%(ext)s"));
    let watch_url = format!("https://www.youtube.com/watch?v={video_id}");

    // Baixa o áudio nativo (preferindo formato 140 m4a/AAC 128kbps compatível com 100% dos navegadores)
    // Usando .output() para drenar stdout/stderr completamente e jamais gerar SIGPIPE.
    let mut dl_cmd = Command::new("yt-dlp");
    dl_cmd
        .kill_on_drop(true)
        .stdin(Stdio::null())
        .arg("--no-playlist")
        .arg("--no-warnings")
        .arg("--no-progress")
        .arg("--no-part")
        .arg("--cache-dir")
        .arg(&ytdlp_cache)
        .arg("-f")
        .arg("140/bestaudio[ext=m4a]/bestaudio[ext=mp4]/bestaudio[ext=webm]/bestaudio/best")
        .arg("-o")
        .arg(&out_template);
    let _cookies_guard = apply_ytdlp_runtime_args(&mut dl_cmd);
    dl_cmd.arg(&watch_url);

    let output = tokio::time::timeout(Duration::from_secs(45), dl_cmd.output())
        .await
    .map_err(|_| "Timeout ao baixar áudio do YouTube (45s).".to_string())?
    .map_err(|err| format!("Falha ao executar yt-dlp: {err}"))?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(format!("yt-dlp falhou: {}", stderr.trim()));
    }

    // Localiza o arquivo temporário baixado e renomeia atomicamente para o cache final
    let mut rd = tokio::fs::read_dir(&cache_dir)
        .await
        .map_err(|err| format!("Falha ao ler diretório de cache: {err}"))?;
    let mut downloaded_path: Option<PathBuf> = None;
    while let Ok(Some(ent)) = rd.next_entry().await {
        let fname = ent.file_name();
        if fname.to_string_lossy().starts_with(&part_prefix) {
            downloaded_path = Some(ent.path());
            break;
        }
    }

    let tmp_path = downloaded_path
        .ok_or_else(|| "yt-dlp concluiu mas o arquivo de áudio não foi encontrado.".to_string())?;
    let meta = tokio::fs::metadata(&tmp_path)
        .await
        .map_err(|err| format!("Falha ao verificar arquivo baixado: {err}"))?;
    if meta.len() <= 4096 {
        let _ = tokio::fs::remove_file(&tmp_path).await;
        return Err("Áudio baixado está vazio ou corrompido.".to_string());
    }

    let ext = FsPath::new(&tmp_path)
        .extension()
        .and_then(|s| s.to_str())
        .unwrap_or("m4a")
        .to_ascii_lowercase();
    let final_path = cache_dir.join(format!("{video_id}.{ext}"));
    tokio::fs::rename(&tmp_path, &final_path)
        .await
        .map_err(|err| format!("Falha ao finalizar arquivo em cache: {err}"))?;

    prune_music_cache_if_needed().await;

    Ok(CachedAudioFile {
        path: final_path,
        content_type: content_type_for_ext(&ext),
    })
}

async fn ensure_cached_audio_file(
    hub: &MusicHub,
    video_id: &str,
) -> Result<CachedAudioFile, String> {
    if let Some(existing) = find_cached_audio_file(video_id).await {
        return Ok(existing);
    }

    // Single-flight dedupe + tarefa desacoplada (tokio::spawn):
    // Mesmo que o request HTTP que disparou o download seja cancelado pelo cliente,
    // a tarefa conclui o download e limpa `in_flight_downloads` sem corromper o map.
    let mut rx = {
        let mut guard = hub.in_flight_downloads.lock().await;
        if let Some(existing_rx) = guard.get(video_id) {
            existing_rx.clone()
        } else {
            let (tx, rx) = watch::channel(None);
            guard.insert(video_id.to_string(), rx.clone());
            let hub_clone = hub.clone();
            let vid = video_id.to_string();
            tokio::spawn(async move {
                let _permit = hub_clone.download_semaphore.acquire().await;
                let result = match find_cached_audio_file(&vid).await {
                    Some(existing) => Ok(existing),
                    None => download_audio_to_cache(&vid).await,
                };
                let _ = tx.send(Some(result));
                let mut cleanup = hub_clone.in_flight_downloads.lock().await;
                cleanup.remove(&vid);
            });
            rx
        }
    };

    if rx.wait_for(|v| v.is_some()).await.is_ok() {
        if let Some(res) = rx.borrow().clone() {
            return res;
        }
    }

    if let Some(existing) = find_cached_audio_file(video_id).await {
        return Ok(existing);
    }

    Err("Download em andamento foi interrompido. Tente novamente.".to_string())
}

fn parse_byte_range(range_header: &str, total_len: u64) -> Option<(u64, u64)> {
    if total_len == 0 {
        return None;
    }
    let spec = range_header.trim().strip_prefix("bytes=")?;
    let first_range = spec.split(',').next()?.trim();
    let (start_str, end_str) = first_range.split_once('-')?;

    if start_str.is_empty() {
        // Suffix range: bytes=-N
        let suffix: u64 = end_str.trim().parse().ok()?;
        if suffix == 0 {
            return None;
        }
        let start = total_len.saturating_sub(suffix);
        return Some((start, total_len - 1));
    }

    let start: u64 = start_str.trim().parse().ok()?;
    if start >= total_len {
        return None;
    }

    let end = if end_str.trim().is_empty() {
        total_len - 1
    } else {
        end_str
            .trim()
            .parse::<u64>()
            .ok()?
            .min(total_len - 1)
    };

    if start > end {
        return None;
    }
    Some((start, end))
}

pub async fn prepare_music_handler(
    headers: HeaderMap,
    Path(video_id): Path<String>,
    Query(query): Query<PrepareQuery>,
    State(state): State<AppState>,
) -> Result<StatusCode, (StatusCode, Json<ErrorBody>)> {
    let user_id = authenticate_request(&headers, &state).await?;
    if !is_valid_video_id(&video_id) {
        return Err((
            StatusCode::BAD_REQUEST,
            Json(ErrorBody {
                error: "video_id inválido.".to_string(),
            }),
        ));
    }

    {
        let mut limits = state.music.prepare_rate_limits.lock().await;
        if !check_user_rate_limit(
            &mut limits,
            &user_id,
            Instant::now(),
            MAX_PREPARES_PER_WINDOW,
            PREPARE_RATE_LIMIT_WINDOW,
        ) {
            return Err((
                StatusCode::TOO_MANY_REQUESTS,
                Json(ErrorBody {
                    error: "Muitas requisições de preparo de áudio. Aguarde alguns segundos."
                        .to_string(),
                }),
            ));
        }
    }

    let should_wait = matches!(
        query.wait.as_deref().map(str::trim),
        Some("1" | "true" | "TRUE")
    );

    if should_wait {
        ensure_cached_audio_file(&state.music, &video_id)
            .await
            .map_err(|err| {
                tracing::warn!(%video_id, %err, "synchronous music prepare failed");
                (StatusCode::BAD_GATEWAY, Json(ErrorBody { error: err }))
            })?;
        return Ok(StatusCode::OK);
    }

    let hub = state.music.clone();
    tokio::spawn(async move {
        if let Err(err) = ensure_cached_audio_file(&hub, &video_id).await {
            tracing::warn!(%video_id, %err, "background music pre-warm failed");
        }
    });

    Ok(StatusCode::ACCEPTED)
}

pub async fn stream_music_handler(
    headers: HeaderMap,
    Path(video_id): Path<String>,
    Query(query): Query<StreamQuery>,
    State(state): State<AppState>,
) -> Response {
    let header_token = headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .and_then(|raw| {
            raw.strip_prefix("Bearer ")
                .or_else(|| raw.strip_prefix("bearer "))
        })
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let query_token = query
        .token
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let Some(token) = header_token.or(query_token) else {
        return (
            StatusCode::UNAUTHORIZED,
            Json(ErrorBody {
                error: "Autenticação obrigatória para reproduzir áudio.".to_string(),
            }),
        )
            .into_response();
    };

    if let Err(err) = state.auth.verify_bearer_token(token).await {
        return (
            StatusCode::UNAUTHORIZED,
            Json(ErrorBody {
                error: format!("Token inválido: {err}"),
            }),
        )
            .into_response();
    }

    if !is_valid_video_id(&video_id) {
        return (
            StatusCode::BAD_REQUEST,
            Json(ErrorBody {
                error: "video_id inválido.".to_string(),
            }),
        )
            .into_response();
    }

    let cached = match ensure_cached_audio_file(&state.music, &video_id).await {
        Ok(f) => f,
        Err(err) => {
            tracing::warn!(%video_id, %err, "failed to prepare cached YouTube audio");
            return (
                StatusCode::BAD_GATEWAY,
                Json(ErrorBody { error: err }),
            )
                .into_response();
        }
    };

    let mut file = match tokio::fs::File::open(&cached.path).await {
        Ok(f) => f,
        Err(err) => {
            tracing::warn!(%video_id, %err, "failed to open cached audio file");
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(ErrorBody {
                    error: format!("Falha ao abrir áudio em cache: {err}"),
                }),
            )
                .into_response();
        }
    };

    let total_len = match file.metadata().await {
        Ok(m) => m.len(),
        Err(err) => {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(ErrorBody {
                    error: format!("Falha ao ler metadados do áudio: {err}"),
                }),
            )
                .into_response();
        }
    };

    if let Some(range_raw) = headers.get(header::RANGE).and_then(|v| v.to_str().ok()) {
        let Some((start, end)) = parse_byte_range(range_raw, total_len) else {
            return Response::builder()
                .status(StatusCode::RANGE_NOT_SATISFIABLE)
                .header(header::CONTENT_RANGE, format!("bytes */{total_len}"))
                .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
                .body(Body::empty())
                .unwrap_or_else(|_| StatusCode::RANGE_NOT_SATISFIABLE.into_response());
        };

        if file.seek(std::io::SeekFrom::Start(start)).await.is_err() {
            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
        }
        let chunk_len = end - start + 1;
        let limited = file.take(chunk_len);
        let stream = ReaderStream::new(limited);

        return Response::builder()
            .status(StatusCode::PARTIAL_CONTENT)
            .header(header::CONTENT_TYPE, cached.content_type)
            .header(header::CONTENT_LENGTH, chunk_len.to_string())
            .header(
                header::CONTENT_RANGE,
                format!("bytes {start}-{end}/{total_len}"),
            )
            .header(header::ACCEPT_RANGES, "bytes")
            .header(header::CACHE_CONTROL, "private, max-age=900")
            .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
            .header(
                header::ACCESS_CONTROL_EXPOSE_HEADERS,
                "Content-Length, Content-Range, Accept-Ranges",
            )
            .body(Body::from_stream(stream))
            .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response());
    }

    let stream = ReaderStream::new(file);
    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, cached.content_type)
        .header(header::CONTENT_LENGTH, total_len.to_string())
        .header(header::ACCEPT_RANGES, "bytes")
        .header(header::CACHE_CONTROL, "private, max-age=900")
        .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
        .header(
            header::ACCESS_CONTROL_EXPOSE_HEADERS,
            "Content-Length, Content-Range, Accept-Ranges",
        )
        .body(Body::from_stream(stream))
        .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_http_byte_ranges() {
        assert_eq!(parse_byte_range("bytes=0-", 1000), Some((0, 999)));
        assert_eq!(parse_byte_range("bytes=0-1023", 500), Some((0, 499)));
        assert_eq!(parse_byte_range("bytes=100-199", 1000), Some((100, 199)));
        assert_eq!(parse_byte_range("bytes=-250", 1000), Some((750, 999)));
        assert_eq!(parse_byte_range("bytes=1000-", 1000), None);
        assert_eq!(parse_byte_range("bytes=500-400", 1000), None);
    }

    #[test]
    fn extracts_youtube_video_ids() {
        assert_eq!(
            extract_youtube_video_id("https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=12"),
            Some("dQw4w9WgXcQ".to_string())
        );
        assert_eq!(
            extract_youtube_video_id("https://youtu.be/dQw4w9WgXcQ"),
            Some("dQw4w9WgXcQ".to_string())
        );
        assert_eq!(extract_youtube_video_id("hungria provavelmente"), None);
    }

    #[test]
    fn enforces_per_user_music_rate_limit_and_recovers() {
        let mut buckets = HashMap::new();
        let t0 = Instant::now();
        let window = Duration::from_secs(10);

        for _ in 0..3 {
            assert!(check_user_rate_limit(&mut buckets, "user-a", t0, 3, window));
        }
        assert!(!check_user_rate_limit(&mut buckets, "user-a", t0, 3, window));
        assert!(check_user_rate_limit(&mut buckets, "user-b", t0, 3, window));

        let after = t0 + window + Duration::from_millis(10);
        assert!(check_user_rate_limit(&mut buckets, "user-a", after, 3, window));
    }

    #[test]
    fn builds_ytdlp_extra_args_for_pot_proxy_js_and_cookies() {
        let missing_cfg = YtdlpRuntimeConfig {
            pot_provider_url: Some("http://127.0.0.1:4416".to_string()),
            cookies_file: Some("/nonexistent/path/cookies.txt".to_string()),
            proxy_url: Some("socks5://127.0.0.1:9050".to_string()),
            js_runtimes: Some("deno".to_string()),
        };
        let args = missing_cfg.extra_args();
        assert_eq!(
            args,
            vec![
                "--extractor-args",
                "youtubepot-bgutilhttp:base_url=http://127.0.0.1:4416",
                "--js-runtimes",
                "deno",
                "--proxy",
                "socks5://127.0.0.1:9050",
            ]
        );

        let temp_cookies = std::env::temp_dir().join(format!(
            "cafofo-test-cookies-{}.txt",
            Uuid::new_v4().simple()
        ));
        std::fs::write(&temp_cookies, "# Netscape HTTP Cookie File\n").expect("write temp cookies");
        let with_cookies = YtdlpRuntimeConfig {
            cookies_file: Some(temp_cookies.to_string_lossy().to_string()),
            ..Default::default()
        };
        let cookie_args = with_cookies.extra_args();
        let _ = std::fs::remove_file(&temp_cookies);
        assert_eq!(cookie_args.len(), 2);
        assert_eq!(cookie_args[0], "--cookies");
    }

    #[tokio::test]
    async fn prunes_music_cache_by_ttl_stale_parts_bytes_and_lru_count() {
        let dir = std::env::temp_dir().join(format!(
            "cafofo-music-prune-test-{}",
            Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).expect("create temp cache dir");

        let now = SystemTime::now();
        let write_with_age = |name: &str, size: usize, age: Duration| {
            let p = dir.join(name);
            let f = std::fs::File::create(&p).expect("create test file");
            f.set_len(size as u64).expect("set file len");
            f.set_modified(now - age).expect("set mtime");
            p
        };

        let expired = write_with_age("expired0001.m4a", 100, Duration::from_secs(25 * 3600));
        let stale_part = write_with_age("stuck000001.part.abc.m4a", 100, Duration::from_secs(900));
        let active_part = write_with_age("active00001.part.xyz.m4a", 100, Duration::from_secs(30));
        let oldest_lru = write_with_age("track000001.m4a", 600, Duration::from_secs(3600));
        let middle_lru = write_with_age("track000002.m4a", 600, Duration::from_secs(1800));
        let newest_lru = write_with_age("track000003.m4a", 600, Duration::from_secs(60));

        let policy = CacheEvictionPolicy {
            max_files: 5,
            max_bytes: 1200, // cabe no máximo 2 faixas de 600 bytes
            ttl: Duration::from_secs(24 * 3600),
            stale_part_ttl: Duration::from_secs(600),
        };

        let removed = prune_music_cache_dir(&dir, policy, now).await;
        assert_eq!(removed, 3);
        assert!(!expired.exists(), "expired track should be removed");
        assert!(!stale_part.exists(), "stale .part file should be removed");
        assert!(active_part.exists(), "fresh in-flight .part file must be kept");
        assert!(!oldest_lru.exists(), "oldest LRU track should be evicted for byte budget");
        assert!(middle_lru.exists(), "second newest track should remain");
        assert!(newest_lru.exists(), "newest track should remain");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn temp_cookies_guard_copies_and_cleans_up_on_drop() {
        let source = std::env::temp_dir().join(format!(
            "cafofo-src-cookies-{}.txt",
            Uuid::new_v4().simple()
        ));
        std::fs::write(&source, "# Netscape HTTP Cookie File\n").expect("write source cookies");

        let copied_path = {
            let guard = TempCookiesGuard::copy_from(&source).expect("copy temp cookies");
            assert!(guard.path.is_file());
            assert_ne!(guard.path, source);
            guard.path.clone()
        };

        assert!(!copied_path.exists(), "temp cookies file must be removed on drop");
        let _ = std::fs::remove_file(&source);
    }
}
