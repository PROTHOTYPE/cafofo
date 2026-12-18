use std::io::Cursor;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, Condvar};
use std::thread;
use std::time::Duration;

use cafofo_audio_engine::{
    list_input_devices, AudioDeviceInfo, AudioMetrics, LoopbackMode, LoopbackTargetMode,
    MicrophoneCapture, MicrophoneConfig, ProcessLoopbackCapture, ProcessLoopbackConfig,
    PushToTalkConfig, PushToTalkMonitor, DENOISE_FRAME_SIZE,
};
use cafofo_game_detector::{
    spawn_detection_loop, ActiveGameSession, DetectedProcess, GameDetector, KnownGameEntry,
};
use cafofo_protocol::GamePresenceUpdate;
use cafofo_screen_capture::{enumerate_visible_windows, WindowInfo};
use ringbuf::traits::{Consumer, Observer};
use rodio::{Decoder, OutputStream, Sink};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter};
use tokio::sync::Mutex;
use tokio::task::JoinHandle;

use crate::audio_bridge::{
    encode_loopback_frame, encode_mic_frame, AudioBridgeInfo, LocalAudioBridge,
};

const MAX_ENTRY_SOUND_DOWNLOAD_BYTES: usize = 1_048_576;
/// 20 ms mono at 48 kHz = 960 i16 samples (aligned with Opus 20 ms framing => 50 pkt/s).
const MIC_20MS_MONO_SAMPLES: usize = DENOISE_FRAME_SIZE * 2;
/// 20 ms stereo at 48 kHz = 960 frames * 2 channels = 1920 i16 samples (3840 bytes).
const LOOPBACK_20MS_STEREO_SAMPLES: usize = DENOISE_FRAME_SIZE * 2 * 2;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PttStateEvent {
    pub active: bool,
}

struct ActiveNativeMic {
    stop_flag: Arc<AtomicBool>,
    data_ready: Arc<(std::sync::Mutex<()>, Condvar)>,
    thread_handle: Option<thread::JoinHandle<()>>,
    _metrics: Arc<AudioMetrics>,
}

impl ActiveNativeMic {
    fn stop(mut self) {
        self.stop_flag.store(true, Ordering::Relaxed);
        self.data_ready.1.notify_all();
        if let Some(handle) = self.thread_handle.take() {
            let _ = handle.join();
        }
    }
}

struct ActiveWasapiLoopback {
    mode: LoopbackMode,
    stop_flag: Arc<AtomicBool>,
    data_ready: Arc<(std::sync::Mutex<()>, Condvar)>,
    thread_handle: Option<thread::JoinHandle<()>>,
}

impl ActiveWasapiLoopback {
    fn stop(mut self) {
        self.stop_flag.store(true, Ordering::Relaxed);
        self.data_ready.1.notify_all();
        if let Some(handle) = self.thread_handle.take() {
            let _ = handle.join();
        }
    }
}

pub struct CafofoRuntime {
    audio_bridge: Arc<LocalAudioBridge>,
    muted: Arc<AtomicBool>,
    deafened: Arc<AtomicBool>,
    rnnoise_enabled: Arc<AtomicBool>,
    mic_test_mode: Arc<AtomicBool>,
    vad_gate_threshold_bits: Arc<AtomicU32>,
    input_gain_bits: Arc<AtomicU32>,
    ptt_enabled: Arc<AtomicBool>,
    ptt_pressed: Arc<AtomicBool>,
    ptt_monitor: std::sync::Mutex<Option<PushToTalkMonitor>>,
    native_mic: Mutex<Option<ActiveNativeMic>>,
    wasapi_loopback: Mutex<Option<ActiveWasapiLoopback>>,
    detector: Arc<Mutex<GameDetector>>,
    detection_task: Mutex<Option<JoinHandle<()>>>,
    custom_games_path: Mutex<Option<PathBuf>>,
    http_client: reqwest::Client,
}

impl Default for CafofoRuntime {
    fn default() -> Self {
        Self::new()
    }
}

impl CafofoRuntime {
    pub fn new() -> Self {
        Self {
            audio_bridge: Arc::new(LocalAudioBridge::new()),
            muted: Arc::new(AtomicBool::new(false)),
            deafened: Arc::new(AtomicBool::new(false)),
            rnnoise_enabled: Arc::new(AtomicBool::new(true)),
            mic_test_mode: Arc::new(AtomicBool::new(false)),
            vad_gate_threshold_bits: Arc::new(AtomicU32::new(0.35f32.to_bits())),
            input_gain_bits: Arc::new(AtomicU32::new(1.0f32.to_bits())),
            ptt_enabled: Arc::new(AtomicBool::new(false)),
            ptt_pressed: Arc::new(AtomicBool::new(false)),
            ptt_monitor: std::sync::Mutex::new(None),
            native_mic: Mutex::new(None),
            wasapi_loopback: Mutex::new(None),
            detector: Arc::new(Mutex::new(GameDetector::default())),
            detection_task: Mutex::new(None),
            custom_games_path: Mutex::new(None),
            http_client: reqwest::Client::builder()
                .timeout(Duration::from_secs(6))
                .build()
                .expect("failed to build reqwest client"),
        }
    }

    pub fn init_ptt_monitor(&self, app: AppHandle) {
        let mut guard = match self.ptt_monitor.lock() {
            Ok(g) => g,
            Err(_) => return,
        };
        if guard.is_some() {
            return;
        }
        let ptt_pressed = Arc::clone(&self.ptt_pressed);
        let monitor = PushToTalkMonitor::start_with_callback(
            PushToTalkConfig::default(),
            Some(move |active: bool| {
                ptt_pressed.store(active, Ordering::Release);
                let _ = app.emit("ptt-state-changed", PttStateEvent { active });
            }),
        );
        *guard = Some(monitor);
    }

    pub fn set_push_to_talk_config(&self, vk_code: Option<u16>, in_voice_call: bool) {
        self.ptt_enabled.store(vk_code.is_some(), Ordering::Release);
        if vk_code.is_none() || !in_voice_call {
            self.ptt_pressed.store(false, Ordering::Release);
        }
        if let Ok(guard) = self.ptt_monitor.lock() {
            if let Some(monitor) = guard.as_ref() {
                monitor.set_key(vk_code);
                monitor.set_active_in_call(in_voice_call);
            }
        }
    }

    pub async fn audio_bridge_info(&self) -> Result<AudioBridgeInfo, String> {
        self.audio_bridge.info().await
    }

    pub async fn start_native_mic(
        &self,
        device_id: Option<String>,
        rnnoise_enabled: bool,
        vad_gate_threshold: Option<f32>,
        input_gain: Option<f32>,
    ) -> Result<(), String> {
        let _ = self.audio_bridge.info().await?;
        self.stop_native_mic().await;

        self.rnnoise_enabled
            .store(rnnoise_enabled, Ordering::Relaxed);
        if let Some(t) = vad_gate_threshold {
            self.vad_gate_threshold_bits
                .store(t.clamp(0.0, 0.95).to_bits(), Ordering::Relaxed);
        }
        if let Some(g) = input_gain {
            self.input_gain_bits
                .store(g.clamp(0.0, 2.0).to_bits(), Ordering::Relaxed);
        }

        let stop_flag = Arc::new(AtomicBool::new(false));
        let stop_clone = Arc::clone(&stop_flag);
        let muted = Arc::clone(&self.muted);
        let deafened = Arc::clone(&self.deafened);
        let rnnoise = Arc::clone(&self.rnnoise_enabled);
        let mic_test = Arc::clone(&self.mic_test_mode);
        let vad_gate_bits = Arc::clone(&self.vad_gate_threshold_bits);
        let gain_bits = Arc::clone(&self.input_gain_bits);
        let ptt_enabled = Arc::clone(&self.ptt_enabled);
        let ptt_pressed = Arc::clone(&self.ptt_pressed);
        let bridge = Arc::clone(&self.audio_bridge);

        type MicInitPayload = (Arc<AudioMetrics>, Arc<(std::sync::Mutex<()>, Condvar)>);
        let (init_tx, init_rx) = std::sync::mpsc::channel::<Result<MicInitPayload, String>>();

        let thread_handle = thread::Builder::new()
            .name("cafofo-native-mic".to_string())
            .spawn(move || {
                let initial_cfg = MicrophoneConfig {
                    device_id,
                    noise_suppression: rnnoise.load(Ordering::Relaxed),
                    vad_gate_threshold: f32::from_bits(vad_gate_bits.load(Ordering::Relaxed)),
                    input_gain: f32::from_bits(gain_bits.load(Ordering::Relaxed)),
                };
                let mut capture = match MicrophoneCapture::start(initial_cfg) {
                    Ok(c) => {
                        let _ = init_tx.send(Ok((
                            Arc::clone(&c.metrics),
                            Arc::clone(&c.data_ready),
                        )));
                        c
                    }
                    Err(err) => {
                        let _ = init_tx.send(Err(err.to_string()));
                        return;
                    }
                };

                let mut frame_buf = [0i16; MIC_20MS_MONO_SAMPLES];
                let silence_buf = [0i16; MIC_20MS_MONO_SAMPLES];
                let mut seq = 0u32;

                while !stop_clone.load(Ordering::Relaxed) {
                    let is_test = mic_test.load(Ordering::Relaxed);
                    let is_muted = !is_test
                        && (muted.load(Ordering::Relaxed)
                            || deafened.load(Ordering::Relaxed)
                            || (ptt_enabled.load(Ordering::Acquire)
                                && !ptt_pressed.load(Ordering::Acquire)));

                    capture.set_muted(is_muted);
                    capture.set_noise_suppression(rnnoise.load(Ordering::Relaxed));
                    capture.set_vad_gate_threshold(f32::from_bits(
                        vad_gate_bits.load(Ordering::Relaxed),
                    ));
                    capture.set_input_gain(f32::from_bits(gain_bits.load(Ordering::Relaxed)));

                    while capture.consumer.occupied_len() >= MIC_20MS_MONO_SAMPLES
                        && !stop_clone.load(Ordering::Relaxed)
                    {
                        let popped = capture.consumer.pop_slice(&mut frame_buf);
                        if popped == MIC_20MS_MONO_SAMPLES && bridge.has_mic_subscriber() {
                            seq = seq.wrapping_add(1);
                            let (rms, vad, payload) = if is_muted {
                                (0.0, 0.0, &silence_buf[..])
                            } else {
                                (
                                    capture.metrics.rms(),
                                    capture.metrics.vad(),
                                    &frame_buf[..],
                                )
                            };
                            bridge.try_send_mic(encode_mic_frame(seq, rms, vad, payload));
                        }
                    }

                    if !stop_clone.load(Ordering::Relaxed)
                        && capture.consumer.occupied_len() < MIC_20MS_MONO_SAMPLES
                    {
                        let (lock, cvar) = &*capture.data_ready;
                        if let Ok(guard) = lock.lock() {
                            let _ = cvar.wait_timeout(guard, Duration::from_millis(25));
                        }
                    }
                }
            })
            .map_err(|e| format!("failed to spawn native mic thread: {e}"))?;

        let (metrics, data_ready) = init_rx
            .recv()
            .map_err(|_| "native mic initialization channel closed".to_string())??;

        let mut guard = self.native_mic.lock().await;
        *guard = Some(ActiveNativeMic {
            stop_flag,
            data_ready,
            thread_handle: Some(thread_handle),
            _metrics: metrics,
        });
        Ok(())
    }

    pub async fn stop_native_mic(&self) {
        let existing = {
            let mut guard = self.native_mic.lock().await;
            guard.take()
        };
        if let Some(mic) = existing {
            mic.stop();
        }
        self.mic_test_mode.store(false, Ordering::Relaxed);
        self.audio_bridge.close_mic_subscribers();
    }

    pub fn update_native_mic_controls(
        &self,
        muted: Option<bool>,
        deafened: Option<bool>,
        rnnoise_enabled: Option<bool>,
        vad_gate_threshold: Option<f32>,
        input_gain: Option<f32>,
        mic_test_mode: Option<bool>,
    ) {
        if let Some(m) = muted {
            self.muted.store(m, Ordering::Relaxed);
        }
        if let Some(d) = deafened {
            self.deafened.store(d, Ordering::Relaxed);
            if d {
                self.muted.store(true, Ordering::Relaxed);
            }
        }
        if let Some(r) = rnnoise_enabled {
            self.rnnoise_enabled.store(r, Ordering::Relaxed);
        }
        if let Some(t) = vad_gate_threshold {
            self.vad_gate_threshold_bits
                .store(t.clamp(0.0, 0.95).to_bits(), Ordering::Relaxed);
        }
        if let Some(g) = input_gain {
            self.input_gain_bits
                .store(g.clamp(0.0, 2.0).to_bits(), Ordering::Relaxed);
        }
        if let Some(test) = mic_test_mode {
            self.mic_test_mode.store(test, Ordering::Relaxed);
        }
    }

    pub async fn start_wasapi_loopback(
        &self,
        target_mode: LoopbackTargetMode,
        target_pid: Option<u32>,
    ) -> Result<LoopbackMode, String> {
        let _ = self.audio_bridge.info().await?;
        self.stop_wasapi_loopback().await;

        let resolved_pid = match target_mode {
            LoopbackTargetMode::IncludeProcessTree => {
                let pid = target_pid.unwrap_or(0);
                if pid == 0 {
                    return Err("target_pid must be non-zero for IncludeProcessTree mode".into());
                }
                pid
            }
            LoopbackTargetMode::ExcludeProcessTree => {
                target_pid.filter(|&p| p > 0).unwrap_or_else(std::process::id)
            }
        };

        let stop_flag = Arc::new(AtomicBool::new(false));
        let stop_clone = Arc::clone(&stop_flag);
        let bridge = Arc::clone(&self.audio_bridge);
        type LoopbackInitPayload = (LoopbackMode, Arc<(std::sync::Mutex<()>, Condvar)>);
        let (init_tx, init_rx) =
            std::sync::mpsc::channel::<Result<LoopbackInitPayload, String>>();

        let thread_handle = thread::Builder::new()
            .name("cafofo-loopback-bridge".to_string())
            .spawn(move || {
                let mut capture = match ProcessLoopbackCapture::start(ProcessLoopbackConfig {
                    target_pid: resolved_pid,
                    target_mode,
                    allow_standard_fallback: true,
                }) {
                    Ok(c) => {
                        let _ = init_tx.send(Ok((c.mode, Arc::clone(&c.data_ready))));
                        c
                    }
                    Err(err) => {
                        let _ = init_tx.send(Err(err.to_string()));
                        return;
                    }
                };

                let mut buf = vec![0i16; LOOPBACK_20MS_STEREO_SAMPLES];
                let mut seq = 0u32;

                while !stop_clone.load(Ordering::Relaxed) {
                    while capture.consumer.occupied_len() >= LOOPBACK_20MS_STEREO_SAMPLES
                        && !stop_clone.load(Ordering::Relaxed)
                    {
                        let popped = capture.consumer.pop_slice(&mut buf);
                        if popped == LOOPBACK_20MS_STEREO_SAMPLES
                            && bridge.has_loopback_subscriber()
                        {
                            seq = seq.wrapping_add(1);
                            bridge.try_send_loopback(encode_loopback_frame(seq, &buf));
                        }
                    }

                    if !stop_clone.load(Ordering::Relaxed)
                        && capture.consumer.occupied_len() < LOOPBACK_20MS_STEREO_SAMPLES
                    {
                        let (lock, cvar) = &*capture.data_ready;
                        if let Ok(guard) = lock.lock() {
                            let _ = cvar.wait_timeout(guard, Duration::from_millis(25));
                        }
                    }
                }
                capture.stop();
            })
            .map_err(|e| format!("failed to spawn WASAPI loopback bridge thread: {e}"))?;

        let (mode, data_ready) = init_rx
            .recv()
            .map_err(|_| "WASAPI loopback init channel closed".to_string())??;

        let mut guard = self.wasapi_loopback.lock().await;
        *guard = Some(ActiveWasapiLoopback {
            mode,
            stop_flag,
            data_ready,
            thread_handle: Some(thread_handle),
        });
        tracing::info!(?mode, pid = resolved_pid, "started WASAPI process loopback");
        Ok(mode)
    }

    pub async fn stop_wasapi_loopback(&self) {
        let existing = {
            let mut guard = self.wasapi_loopback.lock().await;
            guard.take()
        };
        if let Some(loopback) = existing {
            tracing::debug!(mode = ?loopback.mode, "stopping WASAPI process loopback");
            loopback.stop();
        }
        self.audio_bridge.close_loopback_subscribers();
    }

    pub async fn init_game_detector(&self, app: AppHandle, custom_games_file: PathBuf) {
        if let Ok(raw) = tokio::fs::read_to_string(&custom_games_file).await {
            if let Ok(entries) = serde_json::from_str::<Vec<KnownGameEntry>>(&raw) {
                let mut guard = self.detector.lock().await;
                guard.set_custom_games(entries);
            }
        }

        {
            let mut path_guard = self.custom_games_path.lock().await;
            *path_guard = Some(custom_games_file);
        }

        let mut task_guard = self.detection_task.lock().await;
        if task_guard.is_none() {
            let detector = Arc::clone(&self.detector);
            let handle = spawn_detection_loop(detector, Duration::from_secs(8), move |session| {
                let payload = session_to_presence(session);
                if let Err(err) = app.emit("game-presence-changed", &payload) {
                    tracing::warn!(%err, "failed to emit game-presence-changed event");
                }
            });
            *task_guard = Some(handle);
        }
    }

    pub async fn set_game_catalog(&self, app: AppHandle, entries: Vec<KnownGameEntry>) {
        let changed = {
            let mut guard = self.detector.lock().await;
            guard.update_catalog(entries);
            guard.poll_change()
        };
        if let Some(session) = changed {
            let _ = app.emit("game-presence-changed", session_to_presence(session));
        }
    }

    pub async fn sync_custom_games(
        &self,
        app: AppHandle,
        entries: Vec<KnownGameEntry>,
    ) -> Result<Vec<KnownGameEntry>, String> {
        let (updated, changed) = {
            let mut guard = self.detector.lock().await;
            let mut merged = guard.custom_games().to_vec();
            for mut incoming in entries {
                incoming.is_custom = true;
                if let Some(existing) = merged.iter_mut().find(|g| {
                    g.game_id == incoming.game_id
                        || g.executables.iter().any(|exe| {
                            incoming
                                .executables
                                .iter()
                                .any(|inc_exe| exe.eq_ignore_ascii_case(inc_exe))
                        })
                }) {
                    *existing = incoming;
                } else {
                    merged.push(incoming);
                }
            }
            guard.set_custom_games(merged);
            let list = guard.custom_games().to_vec();
            let changed = guard.poll_change();
            (list, changed)
        };

        self.persist_custom_games(&updated).await?;
        if let Some(session) = changed {
            let _ = app.emit("game-presence-changed", session_to_presence(session));
        }

        Ok(updated)
    }

    pub async fn list_custom_games(&self) -> Vec<KnownGameEntry> {
        let guard = self.detector.lock().await;
        guard.custom_games().to_vec()
    }

    pub async fn add_custom_game(
        &self,
        app: AppHandle,
        name: String,
        executable: String,
    ) -> Result<Vec<KnownGameEntry>, String> {
        let trimmed_name = name.trim();
        let trimmed_exe = executable.trim();
        if trimmed_name.is_empty() || trimmed_exe.is_empty() {
            return Err("Game name and executable are required".to_string());
        }

        let slug = trimmed_name
            .to_ascii_lowercase()
            .chars()
            .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
            .collect::<String>();

        let entry = KnownGameEntry {
            game_id: format!("custom:{slug}"),
            name: trimmed_name.to_string(),
            executables: vec![trimmed_exe.to_string()],
            is_custom: true,
        };

        let (updated, changed) = {
            let mut guard = self.detector.lock().await;
            guard.add_custom_game(entry);
            let list = guard.custom_games().to_vec();
            let changed = guard.poll_change();
            (list, changed)
        };

        self.persist_custom_games(&updated).await?;
        if let Some(session) = changed {
            let _ = app.emit("game-presence-changed", session_to_presence(session));
        }

        Ok(updated)
    }

    pub async fn remove_custom_game(
        &self,
        app: AppHandle,
        game_id: String,
    ) -> Result<Vec<KnownGameEntry>, String> {
        let (updated, changed) = {
            let mut guard = self.detector.lock().await;
            guard.remove_custom_game(&game_id);
            let list = guard.custom_games().to_vec();
            let changed = guard.poll_change();
            (list, changed)
        };

        self.persist_custom_games(&updated).await?;
        if let Some(session) = changed {
            let _ = app.emit("game-presence-changed", session_to_presence(session));
        }

        Ok(updated)
    }

    pub async fn active_game_session(&self) -> Option<ActiveGameSession> {
        let guard = self.detector.lock().await;
        guard.current_session().cloned()
    }

    pub async fn list_running_processes(&self) -> Vec<DetectedProcess> {
        let mut guard = self.detector.lock().await;
        guard.list_processes()
    }

    async fn persist_custom_games(&self, entries: &[KnownGameEntry]) -> Result<(), String> {
        let path = {
            let guard = self.custom_games_path.lock().await;
            guard.clone()
        };
        let Some(file_path) = path else {
            return Ok(());
        };
        if let Some(parent) = file_path.parent() {
            tokio::fs::create_dir_all(parent)
                .await
                .map_err(|e| format!("failed to create custom games dir: {e}"))?;
        }
        let json = serde_json::to_string_pretty(entries)
            .map_err(|e| format!("failed to serialize custom games: {e}"))?;
        tokio::fs::write(&file_path, json)
            .await
            .map_err(|e| format!("failed to write custom games: {e}"))?;
        Ok(())
    }

    pub async fn play_entry_sound(&self, url: String, volume: f32) -> Result<(), String> {
        if self.deafened.load(Ordering::Relaxed) {
            return Ok(());
        }
        let trimmed = url.trim();
        if trimmed.is_empty() {
            return Ok(());
        }

        let parsed = reqwest::Url::parse(trimmed)
            .map_err(|_| "invalid entry sound URL".to_string())?;
        if parsed.scheme() != "https" {
            return Err("entry sound URL must use https".to_string());
        }
        let host = parsed.host_str().unwrap_or("").to_ascii_lowercase();
        if host.is_empty()
            || host == "localhost"
            || host.ends_with(".localhost")
            || host.ends_with(".local")
            || host.parse::<std::net::IpAddr>().is_ok()
        {
            return Err("entry sound host is not allowed".to_string());
        }
        let path = parsed.path();
        if !path.starts_with("/storage/v1/object/public/entrance-sounds/") || path.contains("..") {
            return Err(
                "entry sound must originate from Supabase entrance-sounds storage".to_string(),
            );
        }

        let response = self
            .http_client
            .get(parsed)
            .send()
            .await
            .map_err(|e| format!("failed to download entry sound: {e}"))?;

        if !response.status().is_success() {
            return Err(format!(
                "entry sound download returned HTTP {}",
                response.status()
            ));
        }

        let bytes = response
            .bytes()
            .await
            .map_err(|e| format!("failed to read entry sound bytes: {e}"))?;

        if bytes.len() > MAX_ENTRY_SOUND_DOWNLOAD_BYTES {
            return Err("entry sound exceeds 1 MB playback limit".to_string());
        }

        let clamped_vol = volume.clamp(0.0, 2.0);
        let data = bytes.to_vec();

        thread::Builder::new()
            .name("cafofo-entry-sound".to_string())
            .spawn(move || {
                let Ok((_stream, stream_handle)) = OutputStream::try_default() else {
                    tracing::warn!("no audio output device available for entry sound");
                    return;
                };
                let Ok(sink) = Sink::try_new(&stream_handle) else {
                    return;
                };
                sink.set_volume(clamped_vol);

                let Ok(source) = Decoder::new(Cursor::new(data)) else {
                    tracing::warn!("failed to decode entry sound audio");
                    return;
                };

                sink.append(source);
                sink.sleep_until_end();
            })
            .map_err(|e| format!("failed to spawn audio playback thread: {e}"))?;

        Ok(())
    }

    pub fn list_audio_inputs(&self) -> Result<Vec<AudioDeviceInfo>, String> {
        list_input_devices().map_err(|e| e.to_string())
    }

    pub fn list_windows(&self) -> Result<Vec<WindowInfo>, String> {
        enumerate_visible_windows().map_err(|e| e.to_string())
    }
}

fn session_to_presence(session: Option<ActiveGameSession>) -> GamePresenceUpdate {
    match session {
        Some(s) => GamePresenceUpdate {
            user_id: String::new(),
            game_id: Some(s.game_id),
            game_name: Some(s.game_name),
            process_name: Some(s.process_name),
            started_at_ms: Some(s.started_at_ms),
        },
        None => GamePresenceUpdate {
            user_id: String::new(),
            game_id: None,
            game_name: None,
            process_name: None,
            started_at_ms: None,
        },
    }
}
