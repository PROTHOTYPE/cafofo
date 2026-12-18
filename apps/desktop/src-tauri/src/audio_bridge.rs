use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{mpsc, OnceCell};
use tokio_tungstenite::tungstenite::handshake::server::{ErrorResponse, Request, Response};
use tokio_tungstenite::tungstenite::http::StatusCode;
use tokio_tungstenite::tungstenite::Message;

const CHANNEL_CAPACITY: usize = 8;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AudioBridgeInfo {
    pub port: u16,
    pub token: String,
    pub cafofo_pid: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum BridgeRoute {
    Mic,
    Loopback,
}

struct BridgeServerHandle {
    port: u16,
}

/// Loopback-only (`127.0.0.1:0`) binary WebSocket server streaming low-latency
/// PCM audio frames directly from Rust real-time audio threads into a dedicated
/// WebView2 Web Worker -> MessagePort -> AudioWorklet (0% React UI thread load).
pub struct LocalAudioBridge {
    token: String,
    server: OnceCell<BridgeServerHandle>,
    mic_tx: Arc<Mutex<Option<mpsc::Sender<Vec<u8>>>>>,
    loopback_tx: Arc<Mutex<Option<mpsc::Sender<Vec<u8>>>>>,
    mic_subscribers: Arc<AtomicUsize>,
    loopback_subscribers: Arc<AtomicUsize>,
}

impl LocalAudioBridge {
    pub fn new() -> Self {
        Self {
            token: generate_session_token(),
            server: OnceCell::new(),
            mic_tx: Arc::new(Mutex::new(None)),
            loopback_tx: Arc::new(Mutex::new(None)),
            mic_subscribers: Arc::new(AtomicUsize::new(0)),
            loopback_subscribers: Arc::new(AtomicUsize::new(0)),
        }
    }

    pub async fn info(&self) -> Result<AudioBridgeInfo, String> {
        let handle = self
            .server
            .get_or_try_init(|| async {
                let listener = TcpListener::bind("127.0.0.1:0")
                    .await
                    .map_err(|e| format!("failed to bind local audio bridge: {e}"))?;
                let port = listener
                    .local_addr()
                    .map_err(|e| format!("failed to read audio bridge local addr: {e}"))?
                    .port();

                let token = self.token.clone();
                let mic_tx = Arc::clone(&self.mic_tx);
                let loopback_tx = Arc::clone(&self.loopback_tx);
                let mic_subscribers = Arc::clone(&self.mic_subscribers);
                let loopback_subscribers = Arc::clone(&self.loopback_subscribers);

                tauri::async_runtime::spawn(async move {
                    run_accept_loop(
                        listener,
                        token,
                        mic_tx,
                        loopback_tx,
                        mic_subscribers,
                        loopback_subscribers,
                    )
                    .await;
                });

                tracing::info!(port, "local binary audio bridge listening on 127.0.0.1");
                Ok::<BridgeServerHandle, String>(BridgeServerHandle { port })
            })
            .await?;

        Ok(AudioBridgeInfo {
            port: handle.port,
            token: self.token.clone(),
            cafofo_pid: std::process::id(),
        })
    }

    /// Lock-free check to avoid encoding/allocating frames when no Web Worker is subscribed.
    #[inline]
    pub fn has_mic_subscriber(&self) -> bool {
        self.mic_subscribers.load(Ordering::Relaxed) > 0
    }

    /// Lock-free check to avoid encoding/allocating loopback frames when no Web Worker is subscribed.
    #[inline]
    pub fn has_loopback_subscriber(&self) -> bool {
        self.loopback_subscribers.load(Ordering::Relaxed) > 0
    }

    /// Non-blocking send from synchronous audio thread; drops frame if no consumer
    /// is connected or consumer is saturated (prevents latency buildup / RAM growth).
    #[inline]
    pub fn try_send_mic(&self, frame: Vec<u8>) {
        if let Ok(guard) = self.mic_tx.lock() {
            if let Some(tx) = guard.as_ref() {
                let _ = tx.try_send(frame);
            }
        }
    }

    /// Non-blocking send from synchronous WASAPI loopback thread.
    #[inline]
    pub fn try_send_loopback(&self, frame: Vec<u8>) {
        if let Ok(guard) = self.loopback_tx.lock() {
            if let Some(tx) = guard.as_ref() {
                let _ = tx.try_send(frame);
            }
        }
    }

    pub fn close_mic_subscribers(&self) {
        if let Ok(mut guard) = self.mic_tx.lock() {
            *guard = None;
        }
    }

    pub fn close_loopback_subscribers(&self) {
        if let Ok(mut guard) = self.loopback_tx.lock() {
            *guard = None;
        }
    }
}

struct SubscriberGuard {
    counter: Arc<AtomicUsize>,
}

impl SubscriberGuard {
    fn new(counter: Arc<AtomicUsize>) -> Self {
        counter.fetch_add(1, Ordering::Relaxed);
        Self { counter }
    }
}

impl Drop for SubscriberGuard {
    fn drop(&mut self) {
        self.counter.fetch_sub(1, Ordering::Relaxed);
    }
}

async fn run_accept_loop(
    listener: TcpListener,
    expected_token: String,
    mic_tx: Arc<Mutex<Option<mpsc::Sender<Vec<u8>>>>>,
    loopback_tx: Arc<Mutex<Option<mpsc::Sender<Vec<u8>>>>>,
    mic_subscribers: Arc<AtomicUsize>,
    loopback_subscribers: Arc<AtomicUsize>,
) {
    loop {
        match listener.accept().await {
            Ok((stream, _peer)) => {
                let _ = stream.set_nodelay(true);
                let token = expected_token.clone();
                let mic_slot = Arc::clone(&mic_tx);
                let loopback_slot = Arc::clone(&loopback_tx);
                let mic_sub = Arc::clone(&mic_subscribers);
                let lb_sub = Arc::clone(&loopback_subscribers);
                tauri::async_runtime::spawn(async move {
                    handle_ws_connection(stream, token, mic_slot, loopback_slot, mic_sub, lb_sub)
                        .await;
                });
            }
            Err(err) => {
                tracing::warn!(%err, "local audio bridge accept error");
                tokio::time::sleep(std::time::Duration::from_millis(50)).await;
            }
        }
    }
}

async fn handle_ws_connection(
    stream: TcpStream,
    expected_token: String,
    mic_slot: Arc<Mutex<Option<mpsc::Sender<Vec<u8>>>>>,
    loopback_slot: Arc<Mutex<Option<mpsc::Sender<Vec<u8>>>>>,
    mic_subscribers: Arc<AtomicUsize>,
    loopback_subscribers: Arc<AtomicUsize>,
) {
    let mut selected_route: Option<BridgeRoute> = None;
    let route_slot = &mut selected_route;

    let ws_result = tokio_tungstenite::accept_hdr_async(
        stream,
        |req: &Request, resp: Response| -> Result<Response, ErrorResponse> {
            let origin = req
                .headers()
                .get("origin")
                .and_then(|v| v.to_str().ok());
            match validate_upgrade_request(req.uri().path(), req.uri().query(), origin, &expected_token) {
                Ok(route) => {
                    *route_slot = Some(route);
                    Ok(resp)
                }
                Err(reason) => {
                    tracing::warn!(reason, "rejected unauthorized local audio bridge upgrade");
                    let mut err = ErrorResponse::new(Some(reason.to_string()));
                    *err.status_mut() = StatusCode::FORBIDDEN;
                    Err(err)
                }
            }
        },
    )
    .await;

    let Ok(ws_stream) = ws_result else {
        return;
    };
    let Some(route) = selected_route else {
        return;
    };

    let (tx, mut rx) = mpsc::channel::<Vec<u8>>(CHANNEL_CAPACITY);
    let (slot, sub_counter) = match route {
        BridgeRoute::Mic => (mic_slot, mic_subscribers),
        BridgeRoute::Loopback => (loopback_slot, loopback_subscribers),
    };
    let _subscriber_guard = SubscriberGuard::new(sub_counter);

    {
        if let Ok(mut guard) = slot.lock() {
            *guard = Some(tx);
        }
    }

    let (mut ws_sink, mut ws_source) = ws_stream.split();

    loop {
        tokio::select! {
            maybe_frame = rx.recv() => {
                let Some(frame) = maybe_frame else {
                    let _ = ws_sink.send(Message::Close(None)).await;
                    break;
                };
                if ws_sink.send(Message::Binary(frame.into())).await.is_err() {
                    break;
                }
            }
            incoming = ws_source.next() => {
                match incoming {
                    Some(Ok(Message::Ping(payload))) => {
                        if ws_sink.send(Message::Pong(payload)).await.is_err() {
                            break;
                        }
                    }
                    Some(Ok(Message::Close(_))) | None | Some(Err(_)) => break,
                    _ => {}
                }
            }
        }
    }
}

fn validate_upgrade_request(
    path: &str,
    query: Option<&str>,
    origin: Option<&str>,
    expected_token: &str,
) -> Result<BridgeRoute, &'static str> {
    let route = match path {
        "/mic" => BridgeRoute::Mic,
        "/loopback" => BridgeRoute::Loopback,
        _ => return Err("unknown audio bridge route"),
    };

    if let Some(orig) = origin {
        if !is_allowed_origin(orig) {
            return Err("disallowed audio bridge origin");
        }
    }

    let token = query
        .and_then(|q| {
            q.split('&')
                .find_map(|pair| pair.strip_prefix("token="))
        })
        .unwrap_or("");

    if token.is_empty() || !constant_time_eq(token.as_bytes(), expected_token.as_bytes()) {
        return Err("invalid audio bridge token");
    }

    Ok(route)
}

fn is_allowed_origin(origin: &str) -> bool {
    let lower = origin.trim().to_ascii_lowercase();
    lower == "http://tauri.localhost"
        || lower == "https://tauri.localhost"
        || lower == "tauri://localhost"
        || lower.starts_with("http://localhost:")
        || lower.starts_with("http://127.0.0.1:")
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

fn generate_session_token() -> String {
    let mut bytes = [0u8; 32];
    if getrandom::getrandom(&mut bytes).is_err() {
        // Fallback entropy only if OS RNG unexpectedly fails
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        for (i, b) in bytes.iter_mut().enumerate() {
            *b = ((now >> ((i % 16) * 8)) as u8) ^ ((std::process::id() as u8).wrapping_add(i as u8));
        }
    }
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(64);
    for b in bytes {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}

/// Encodes a 10 ms mono mic frame: `[seq: u32 LE, rms: f32 LE, vad: f32 LE, pcm_i16_le...]`.
pub fn encode_mic_frame(seq: u32, rms: f32, vad: f32, pcm: &[i16]) -> Vec<u8> {
    let mut buf = Vec::with_capacity(12 + pcm.len() * 2);
    buf.extend_from_slice(&seq.to_le_bytes());
    buf.extend_from_slice(&rms.to_le_bytes());
    buf.extend_from_slice(&vad.to_le_bytes());
    for &sample in pcm {
        buf.extend_from_slice(&sample.to_le_bytes());
    }
    buf
}

/// Encodes a 20 ms stereo loopback frame: `[seq: u32 LE, pcm_stereo_i16_le...]`.
pub fn encode_loopback_frame(seq: u32, pcm: &[i16]) -> Vec<u8> {
    let mut buf = Vec::with_capacity(4 + pcm.len() * 2);
    buf.extend_from_slice(&seq.to_le_bytes());
    for &sample in pcm {
        buf.extend_from_slice(&sample.to_le_bytes());
    }
    buf
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_token_route_and_origin() {
        let token = generate_session_token();
        assert_eq!(token.len(), 64);

        let query = format!("token={token}");
        assert_eq!(
            validate_upgrade_request("/mic", Some(&query), Some("http://tauri.localhost"), &token),
            Ok(BridgeRoute::Mic)
        );
        assert_eq!(
            validate_upgrade_request(
                "/loopback",
                Some(&query),
                Some("http://localhost:1420"),
                &token
            ),
            Ok(BridgeRoute::Loopback)
        );
        assert!(validate_upgrade_request(
            "/mic",
            Some("token=wrong"),
            Some("http://tauri.localhost"),
            &token
        )
        .is_err());
        assert!(validate_upgrade_request(
            "/mic",
            Some(&query),
            Some("https://evil.example"),
            &token
        )
        .is_err());
        assert!(validate_upgrade_request(
            "/other",
            Some(&query),
            Some("http://tauri.localhost"),
            &token
        )
        .is_err());
    }

    #[test]
    fn encodes_mic_and_loopback_binary_frames_with_exact_lengths() {
        let mic = encode_mic_frame(7, 0.25, 0.9, &[100i16; 480]);
        assert_eq!(mic.len(), 12 + 480 * 2);
        assert_eq!(u32::from_le_bytes(mic[0..4].try_into().unwrap()), 7);

        let lb = encode_loopback_frame(42, &[-50i16; 1920]);
        assert_eq!(lb.len(), 4 + 1920 * 2);
        assert_eq!(u32::from_le_bytes(lb[0..4].try_into().unwrap()), 42);
    }
}
