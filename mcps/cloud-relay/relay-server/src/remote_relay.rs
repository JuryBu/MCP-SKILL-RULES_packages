use std::collections::{HashMap, VecDeque};
use std::fs;
use std::future::Future;
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use hmac::{Hmac, Mac};
use serde::{Deserialize, Serialize};
use sha2::Sha256;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader, BufWriter};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{oneshot, watch, Notify, OwnedSemaphorePermit, Semaphore};
use tokio::time::timeout;
use tokio_rustls::TlsAcceptor;

use crate::crypto::ct_eq;
use crate::tls_cert::{build_tls_server_config, ensure_certificate, LoadedCert};

type HmacSha256 = Hmac<Sha256>;

pub const REMOTE_WIRE_MAGIC: &[u8; 6] = b"CRMT1\0";
pub const MAX_HANDSHAKE_JSON_BYTES: usize = 4_096;
pub const MAX_DATA_FRAME_BYTES: usize = 65_536;
pub const FLAG_HIGH_PRIO: u8 = 0x00;
pub const FLAG_VIDEO_DROPPABLE: u8 = 0x01;
pub const FLAG_PING: u8 = 0x80;
pub const FLAG_PONG: u8 = 0x81;

// Strict bounded asymmetric memory budgets so co-hosted 2 GiB cloud nodes stay well under MemoryMax=64M
// Worst-case per session (host->client 2.0 MiB + client->host 0.75 MiB + 4x72 KiB IO + TLS) ~3.3 MiB (< 36 MiB at 8 sessions)
const MAX_HIGH_QUEUE_FRAMES: usize = 64;
const MAX_HIGH_QUEUE_BYTES: usize = 512 * 1024; // 512 KiB per direction
const MAX_VIDEO_QUEUE_FRAMES: usize = 512; // Host -> Client primary video stream (~7.5x 2K IDR burst)
const MAX_VIDEO_QUEUE_BYTES: usize = 1536 * 1024; // 1.5 MiB Host -> Client
const MAX_REVERSE_VIDEO_QUEUE_FRAMES: usize = 64; // Client -> Host carries no video stream
const MAX_REVERSE_VIDEO_QUEUE_BYTES: usize = 256 * 1024; // 256 KiB Client -> Host
const IO_BUFFER_CAPACITY: usize = 72 * 1024; // > 65541B max frame wire length (avoids 5B split header records)
const WRITE_BATCH_MAX_FRAMES: usize = 32;
const WRITE_BATCH_MAX_BYTES: usize = 32 * 1024;
const MAX_CONSUMED_SIDS: usize = 4_096;
const HANDSHAKE_TOTAL_TIMEOUT_SECS: u64 = 10;
const HANDSHAKE_WRITE_TIMEOUT_SECS: u64 = 2;
const DATA_WRITE_TIMEOUT_SECS: u64 = 15;
const PAIR_WAIT_TIMEOUT_SECS: u64 = 30;

#[derive(Clone, Debug)]
pub struct RemoteRelayConfig {
    pub listen: String,
    pub data_dir: PathBuf,
    pub ticket_secret: String,
    pub sni: String,
    pub node_id: String,
    pub max_sessions: usize,
    pub idle_timeout_sec: u64,
    pub worker_threads: usize,
    pub print_fingerprint: bool,
}

impl RemoteRelayConfig {
    pub fn parse_args<I: IntoIterator<Item = String>>(args: I) -> Result<Self, String> {
        let mut iter = args.into_iter();
        let _bin = iter.next();
        let mut listen = "127.0.0.1:8443".to_string();
        let mut data_dir = PathBuf::from("/etc/cat-remote-relay");
        let mut ticket_secret: Option<String> = None;
        let mut ticket_secret_file: Option<PathBuf> = None;
        let mut sni = "catremote-v1.internal".to_string();
        let mut node_id = "cat-remote-relay".to_string();
        let mut max_sessions: usize = 8;
        let mut idle_timeout_sec: u64 = 90;
        let mut worker_threads: usize = 2;
        let mut print_fingerprint = false;

        while let Some(arg) = iter.next() {
            match arg.as_str() {
                "-h" | "--help" => {
                    return Err(
                        "Usage: cat-remote-relay --listen 127.0.0.1:8443 --data-dir DIR --ticket-secret-file FILE [--sni catremote-v1.internal] [--max-sessions 8] [--idle-timeout-sec 90] [--worker-threads 2] [--print-fingerprint]".to_string()
                    );
                }
                "-V" | "--version" => {
                    return Err(format!("cat-remote-relay {}", env!("CARGO_PKG_VERSION")));
                }
                "--listen" => listen = iter.next().ok_or("missing value for --listen")?,
                "--data-dir" => data_dir = PathBuf::from(iter.next().ok_or("missing value for --data-dir")?),
                "--ticket-secret" => ticket_secret = Some(iter.next().ok_or("missing value for --ticket-secret")?),
                "--ticket-secret-file" => {
                    ticket_secret_file = Some(PathBuf::from(iter.next().ok_or("missing value for --ticket-secret-file")?));
                }
                "--sni" => sni = iter.next().ok_or("missing value for --sni")?,
                "--node-id" => node_id = iter.next().ok_or("missing value for --node-id")?,
                "--max-sessions" => {
                    let v = iter.next().ok_or("missing value for --max-sessions")?;
                    max_sessions = v.parse::<usize>().map_err(|_| "invalid --max-sessions")?;
                }
                "--idle-timeout-sec" => {
                    let v = iter.next().ok_or("missing value for --idle-timeout-sec")?;
                    idle_timeout_sec = v.parse::<u64>().map_err(|_| "invalid --idle-timeout-sec")?;
                }
                "--worker-threads" => {
                    let v = iter.next().ok_or("missing value for --worker-threads")?;
                    worker_threads = v.parse::<usize>().map_err(|_| "invalid --worker-threads")?;
                }
                "--print-fingerprint" => print_fingerprint = true,
                other => return Err(format!("unknown argument: {other}")),
            }
        }

        if let Some(path) = ticket_secret_file {
            let content = fs::read_to_string(&path)
                .map_err(|e| format!("failed to read ticket secret file '{}': {e}", path.display()))?;
            ticket_secret = Some(content.trim().to_string());
        }
        let secret = ticket_secret
            .or_else(|| std::env::var("CAT_REMOTE_TICKET_SECRET").ok())
            .unwrap_or_default()
            .trim()
            .to_string();

        if !print_fingerprint && secret.len() < 16 {
            return Err("ticket secret is required (>= 16 chars) via --ticket-secret-file, --ticket-secret, or CAT_REMOTE_TICKET_SECRET".to_string());
        }

        Ok(Self {
            listen,
            data_dir,
            ticket_secret: secret,
            sni,
            node_id,
            max_sessions: max_sessions.clamp(1, 32),
            idle_timeout_sec: idle_timeout_sec.clamp(10, 3600),
            worker_threads: worker_threads.clamp(1, 8),
            print_fingerprint,
        })
    }

    pub fn san_hosts(&self) -> Vec<String> {
        vec![self.sni.clone(), "127.0.0.1".to_string(), "localhost".to_string()]
    }
}

#[derive(Debug, Deserialize)]
struct HandshakeRequest {
    role: String,
    ticket: String,
}

#[derive(Debug, Serialize)]
struct HandshakeReply {
    ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    paired: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    sid: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    cap_kbps: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error_code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error_message: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct TicketPayload {
    pub sid: String,
    #[serde(default)]
    pub role: Option<String>,
    #[serde(default)]
    pub dev: String,
    #[serde(default)]
    pub m: String,
    #[serde(default)]
    pub iat: Option<i64>,
    pub exp: i64,
    #[serde(default)]
    pub mode: String,
    #[serde(default)]
    pub cap_kbps: Option<u64>,
}

fn now_unix_sec() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

/// Stateless HMAC-SHA256 verification identical to Node.js `CatLinkRemoteControl`:
/// `HMAC-SHA256(secret, "CRMT-TICKET-V1|" + bodyB64)` base64url (no padding).
/// Enforces role binding when `payload.role` is present.
pub fn verify_session_ticket(
    ticket: &str,
    secret: &str,
    now_sec: i64,
    expected_role: Option<&str>,
) -> Result<TicketPayload, &'static str> {
    let mut parts = ticket.split('.');
    let body_b64 = parts.next().ok_or("FORMAT_INVALID")?;
    let sig_b64 = parts.next().ok_or("FORMAT_INVALID")?;
    if parts.next().is_some() || body_b64.is_empty() || sig_b64.is_empty() {
        return Err("FORMAT_INVALID");
    }

    let mut mac = HmacSha256::new_from_slice(secret.as_bytes()).map_err(|_| "SECRET_INVALID")?;
    mac.update(b"CRMT-TICKET-V1|");
    mac.update(body_b64.as_bytes());
    let expected = URL_SAFE_NO_PAD.encode(mac.finalize().into_bytes());
    if !ct_eq(sig_b64.as_bytes(), expected.as_bytes()) {
        return Err("SIGNATURE_INVALID");
    }

    let decoded = URL_SAFE_NO_PAD
        .decode(body_b64.as_bytes())
        .map_err(|_| "PAYLOAD_INVALID")?;
    let payload: TicketPayload = serde_json::from_slice(&decoded).map_err(|_| "PAYLOAD_INVALID")?;
    if payload.sid.is_empty() || payload.sid.len() > 128 {
        return Err("PAYLOAD_INVALID");
    }
    if let (Some(req_role), Some(ticket_role)) = (expected_role, payload.role.as_deref()) {
        if ticket_role != req_role {
            return Err("ROLE_MISMATCH");
        }
    }
    if let Some(iat) = payload.iat {
        if iat > now_sec + 60 {
            return Err("TICKET_NOT_YET_VALID");
        }
    }
    if payload.exp < now_sec {
        return Err("TICKET_EXPIRED");
    }
    Ok(payload)
}

#[derive(Clone, Debug)]
pub struct PriorityFrame {
    pub flags: u8,
    pub payload: Vec<u8>,
}

/// Dual-priority outbound buffer designed to defeat 5G TCP head-of-line blocking:
/// - Priority 0 (control / input / TCP / audio): never dropped, strictly byte+frame bounded, always dequeued first.
/// - Priority 1 (UDP video): bounded ring queue; oldest stale video frames are evicted immediately on congestion.
/// Uses `Notified::enable()` while holding the mutex to prevent Tokio Notify missed-wakeup deadlocks.
pub struct PriorityQueue {
    state: Mutex<PriorityQueueInner>,
    notify_rx: Notify,
    notify_high_space: Notify,
    dropped_video_frames: AtomicU64,
    max_high_frames: usize,
    max_high_bytes: usize,
    max_video_frames: usize,
    max_video_bytes: usize,
}

struct PriorityQueueInner {
    high: VecDeque<PriorityFrame>,
    high_bytes: usize,
    video: VecDeque<PriorityFrame>,
    video_bytes: usize,
    closed: bool,
}

impl PriorityQueue {
    pub fn new() -> Arc<Self> {
        Self::with_limits(
            MAX_HIGH_QUEUE_FRAMES,
            MAX_HIGH_QUEUE_BYTES,
            MAX_VIDEO_QUEUE_FRAMES,
            MAX_VIDEO_QUEUE_BYTES,
        )
    }

    pub fn with_limits(
        max_high_frames: usize,
        max_high_bytes: usize,
        max_video_frames: usize,
        max_video_bytes: usize,
    ) -> Arc<Self> {
        Arc::new(Self {
            state: Mutex::new(PriorityQueueInner {
                high: VecDeque::with_capacity(16),
                high_bytes: 0,
                video: VecDeque::with_capacity(max_video_frames.min(64)),
                video_bytes: 0,
                closed: false,
            }),
            notify_rx: Notify::new(),
            notify_high_space: Notify::new(),
            dropped_video_frames: AtomicU64::new(0),
            max_high_frames: max_high_frames.max(1),
            max_high_bytes: max_high_bytes.max(1),
            max_video_frames: max_video_frames.max(1),
            max_video_bytes: max_video_bytes.max(1),
        })
    }

    pub fn dropped_video_count(&self) -> u64 {
        self.dropped_video_frames.load(Ordering::Relaxed)
    }

    pub fn close(&self) {
        let mut g = self.state.lock().unwrap();
        g.closed = true;
        drop(g);
        self.notify_rx.notify_waiters();
        self.notify_high_space.notify_waiters();
    }

    /// Push a droppable video frame without ever blocking the reader loop.
    pub fn push_video_droppable(&self, frame: PriorityFrame) -> bool {
        let mut g = self.state.lock().unwrap();
        if g.closed {
            return false;
        }
        let flen = frame.payload.len();
        while g.video.len() >= self.max_video_frames
            || (g.video_bytes + flen > self.max_video_bytes && !g.video.is_empty())
        {
            if let Some(evicted) = g.video.pop_front() {
                g.video_bytes = g.video_bytes.saturating_sub(evicted.payload.len());
                self.dropped_video_frames.fetch_add(1, Ordering::Relaxed);
            }
        }
        g.video_bytes += flen;
        g.video.push_back(frame);
        drop(g);
        self.notify_rx.notify_one();
        true
    }

    /// Non-blocking high-priority push for local PONG replies (drops PONG rather than deadlocking reader).
    pub fn try_push_high_nonblocking(&self, frame: PriorityFrame) -> bool {
        let mut g = self.state.lock().unwrap();
        if g.closed {
            return false;
        }
        let flen = frame.payload.len();
        if g.high.len() >= self.max_high_frames
            || (g.high_bytes + flen > self.max_high_bytes && !g.high.is_empty())
        {
            return false;
        }
        g.high_bytes += flen;
        g.high.push_back(frame);
        drop(g);
        self.notify_rx.notify_one();
        true
    }

    /// Reliable high-priority push with both frame & byte backpressure (deadlock-free via `enable()`).
    pub async fn push_high_reliable(&self, frame: PriorityFrame) -> bool {
        let flen = frame.payload.len();
        loop {
            let notified = self.notify_high_space.notified();
            tokio::pin!(notified);
            {
                let mut g = self.state.lock().unwrap();
                if g.closed {
                    return false;
                }
                let has_room = g.high.len() < self.max_high_frames
                    && (g.high_bytes + flen <= self.max_high_bytes || g.high.is_empty());
                if has_room {
                    g.high_bytes += flen;
                    g.high.push_back(frame);
                    drop(g);
                    self.notify_rx.notify_one();
                    return true;
                }
                notified.as_mut().enable();
            }
            notified.await;
        }
    }

    /// Non-blocking priority dequeue for writer batch coalescing (high-priority always preempts video).
    pub fn try_pop_next(&self) -> Option<PriorityFrame> {
        let mut g = self.state.lock().unwrap();
        if let Some(f) = g.high.pop_front() {
            g.high_bytes = g.high_bytes.saturating_sub(f.payload.len());
            drop(g);
            self.notify_high_space.notify_one();
            return Some(f);
        }
        if let Some(f) = g.video.pop_front() {
            g.video_bytes = g.video_bytes.saturating_sub(f.payload.len());
            return Some(f);
        }
        None
    }

    /// Priority-isolated batch dequeue:
    /// - High-priority batches only coalesce high-priority frames (never delayed behind video records).
    /// - Video batches stop immediately when any high-priority frame arrives so control/audio preempts fast.
    pub fn try_pop_for_batch(&self, batch_is_high: bool) -> Option<PriorityFrame> {
        let mut g = self.state.lock().unwrap();
        if batch_is_high {
            if let Some(f) = g.high.pop_front() {
                g.high_bytes = g.high_bytes.saturating_sub(f.payload.len());
                drop(g);
                self.notify_high_space.notify_one();
                return Some(f);
            }
            return None;
        }
        if !g.high.is_empty() {
            return None;
        }
        if let Some(f) = g.video.pop_front() {
            g.video_bytes = g.video_bytes.saturating_sub(f.payload.len());
            return Some(f);
        }
        None
    }

    /// Pop next frame with strict priority: high-priority queue always preempts video (deadlock-free via `enable()`).
    pub async fn pop_next(&self) -> Option<PriorityFrame> {
        loop {
            let notified = self.notify_rx.notified();
            tokio::pin!(notified);
            {
                let mut g = self.state.lock().unwrap();
                if let Some(f) = g.high.pop_front() {
                    g.high_bytes = g.high_bytes.saturating_sub(f.payload.len());
                    drop(g);
                    self.notify_high_space.notify_one();
                    return Some(f);
                }
                if let Some(f) = g.video.pop_front() {
                    g.video_bytes = g.video_bytes.saturating_sub(f.payload.len());
                    return Some(f);
                }
                if g.closed {
                    return None;
                }
                notified.as_mut().enable();
            }
            notified.await;
        }
    }
}

type TlsStream = tokio_rustls::server::TlsStream<TcpStream>;

struct WaitingPeer {
    waiter_id: u64,
    role: String,
    stream: TlsStream,
    reply_tx: oneshot::Sender<bool>,
}

struct RendezvousBook {
    waiting: HashMap<String, WaitingPeer>,
    consumed_sids: HashMap<String, i64>, // sid -> exp_sec (anti-replay)
}

impl RendezvousBook {
    fn new() -> Self {
        Self {
            waiting: HashMap::new(),
            consumed_sids: HashMap::new(),
        }
    }

    fn prune_consumed(&mut self, now_sec: i64) {
        if self.consumed_sids.len() < 64 {
            return;
        }
        self.consumed_sids.retain(|_, exp| *exp >= now_sec);
        while self.consumed_sids.len() >= MAX_CONSUMED_SIDS {
            if let Some(k) = self.consumed_sids.keys().next().cloned() {
                self.consumed_sids.remove(&k);
            } else {
                break;
            }
        }
    }
}

enum PairOutcome {
    Paired(TlsStream, TlsStream, OwnedSemaphorePermit),
    Waiting(u64, oneshot::Receiver<bool>),
    CapacityFull(TlsStream),
    Replayed(TlsStream),
}

pub struct RemoteRelayServer {
    listener: TcpListener,
    local_addr: SocketAddr,
    acceptor: TlsAcceptor,
    cert: LoadedCert,
    config: Arc<RemoteRelayConfig>,
    book: Arc<Mutex<RendezvousBook>>,
    pre_auth_sem: Arc<Semaphore>,
    session_sem: Arc<Semaphore>,
    next_waiter_id: Arc<AtomicU64>,
}

impl RemoteRelayServer {
    pub async fn bind(config: RemoteRelayConfig) -> Result<Self, String> {
        let cert = ensure_certificate(&config.data_dir, &config.node_id, &config.san_hosts())?;
        let tls_cfg = build_tls_server_config(&cert)?;
        let acceptor = TlsAcceptor::from(tls_cfg);
        let listener = TcpListener::bind(&config.listen)
            .await
            .map_err(|e| format!("failed to bind '{}': {e}", config.listen))?;
        let local_addr = listener
            .local_addr()
            .map_err(|e| format!("failed to read local_addr: {e}"))?;
        let pre_auth_limit = config.max_sessions.saturating_mul(2).saturating_add(16).min(128);
        let session_limit = config.max_sessions;

        Ok(Self {
            listener,
            local_addr,
            acceptor,
            cert,
            config: Arc::new(config),
            book: Arc::new(Mutex::new(RendezvousBook::new())),
            pre_auth_sem: Arc::new(Semaphore::new(pre_auth_limit)),
            session_sem: Arc::new(Semaphore::new(session_limit)),
            next_waiter_id: Arc::new(AtomicU64::new(1)),
        })
    }

    pub fn local_addr(&self) -> SocketAddr {
        self.local_addr
    }

    pub fn cert_sha256(&self) -> &str {
        &self.cert.cert_sha256
    }

    pub async fn run_until<F: Future<Output = ()>>(self, shutdown: F) -> Result<(), String> {
        let (shutdown_tx, shutdown_rx) = watch::channel(false);
        tokio::pin!(shutdown);
        loop {
            tokio::select! {
                _ = &mut shutdown => {
                    let _ = shutdown_tx.send(true);
                    tokio::time::sleep(Duration::from_millis(100)).await;
                    return Ok(());
                }
                accepted = self.listener.accept() => {
                    let (tcp, _peer_addr) = match accepted {
                        Ok(pair) => pair,
                        Err(_) => {
                            // Avoid 100% CPU busy loop on EMFILE/ENFILE
                            tokio::time::sleep(Duration::from_millis(50)).await;
                            continue;
                        }
                    };
                    let pre_permit = match self.pre_auth_sem.clone().try_acquire_owned() {
                        Ok(p) => p,
                        Err(_) => {
                            drop(tcp);
                            continue;
                        }
                    };
                    let _ = tcp.set_nodelay(true);
                    let acceptor = self.acceptor.clone();
                    let cfg = self.config.clone();
                    let book = self.book.clone();
                    let session_sem = self.session_sem.clone();
                    let next_wid = self.next_waiter_id.clone();
                    let srx = shutdown_rx.clone();
                    tokio::spawn(async move {
                        handle_connection(tcp, pre_permit, acceptor, cfg, book, session_sem, next_wid, srx).await;
                    });
                }
            }
        }
    }
}

async fn write_handshake_json<W: AsyncWrite + Unpin>(w: &mut W, reply: &HandshakeReply) -> Result<(), String> {
    let bytes = serde_json::to_vec(reply).map_err(|e| e.to_string())?;
    let len = (bytes.len() as u32).to_be_bytes();
    timeout(Duration::from_secs(HANDSHAKE_WRITE_TIMEOUT_SECS), async {
        w.write_all(&len).await?;
        w.write_all(&bytes).await?;
        w.flush().await
    })
    .await
    .map_err(|_| "handshake write timed out".to_string())?
    .map_err(|e| e.to_string())
}

async fn write_error_and_close<W: AsyncWrite + Unpin>(w: &mut W, code: &str, msg: &str) {
    let _ = write_handshake_json(
        w,
        &HandshakeReply {
            ok: false,
            paired: None,
            sid: None,
            cap_kbps: None,
            error_code: Some(code.to_string()),
            error_message: Some(msg.to_string()),
        },
    )
    .await;
    let _ = timeout(Duration::from_secs(HANDSHAKE_WRITE_TIMEOUT_SECS), w.shutdown()).await;
}

async fn handle_connection(
    tcp: TcpStream,
    pre_permit: OwnedSemaphorePermit,
    acceptor: TlsAcceptor,
    cfg: Arc<RemoteRelayConfig>,
    book: Arc<Mutex<RendezvousBook>>,
    session_sem: Arc<Semaphore>,
    next_waiter_id: Arc<AtomicU64>,
    shutdown_rx: watch::Receiver<bool>,
) {
    // Single combined timeout covering TLS accept + SNI check + magic + handshake JSON + ticket verify
    let auth_result = timeout(Duration::from_secs(HANDSHAKE_TOTAL_TIMEOUT_SECS), async {
        let mut tls = acceptor.accept(tcp).await.map_err(|_| ("TLS_FAILED", None))?;

        // Enforce expected SNI when configured
        if !cfg.sni.is_empty() {
            let peer_sni = tls.get_ref().1.server_name().unwrap_or("");
            if !peer_sni.eq_ignore_ascii_case(&cfg.sni) {
                return Err(("SNI_MISMATCH", Some(tls)));
            }
        }

        let mut magic = [0u8; 6];
        tls.read_exact(&mut magic).await.map_err(|_| ("READ_EOF", None))?;
        if &magic != REMOTE_WIRE_MAGIC {
            return Err(("MAGIC_INVALID", None));
        }

        let mut len_buf = [0u8; 4];
        tls.read_exact(&mut len_buf).await.map_err(|_| ("READ_EOF", None))?;
        let json_len = u32::from_be_bytes(len_buf) as usize;
        if json_len == 0 || json_len > MAX_HANDSHAKE_JSON_BYTES {
            return Err(("HANDSHAKE_TOO_LARGE", Some(tls)));
        }

        let mut json_buf = vec![0u8; json_len];
        tls.read_exact(&mut json_buf).await.map_err(|_| ("READ_EOF", None))?;
        let req: HandshakeRequest = match serde_json::from_slice(&json_buf) {
            Ok(r) => r,
            Err(_) => return Err(("HANDSHAKE_INVALID", Some(tls))),
        };
        if req.role != "host" && req.role != "client" {
            return Err(("ROLE_INVALID", Some(tls)));
        }

        let now_sec = now_unix_sec();
        let payload = match verify_session_ticket(&req.ticket, &cfg.ticket_secret, now_sec, Some(&req.role)) {
            Ok(p) => p,
            Err(reason) => return Err((reason, Some(tls))),
        };
        Ok((tls, req, payload, now_sec))
    })
    .await;

    let (tls, req, payload, now_sec) = match auth_result {
        Ok(Ok(tuple)) => tuple,
        Ok(Err((code, Some(mut s)))) => {
            write_error_and_close(&mut s, code, "Handshake rejected").await;
            return;
        }
        _ => return,
    };

    // Release pre-auth slot once ticket is verified
    drop(pre_permit);

    // Pair host & client atomically under payload.sid (anti-replay + ABA-safe waiter_id + atomic session permit)
    let outcome = {
        let mut guard = book.lock().unwrap();
        guard.prune_consumed(now_sec);
        if guard.consumed_sids.contains_key(&payload.sid) {
            PairOutcome::Replayed(tls)
        } else {
            let existing = guard.waiting.remove(&payload.sid);
            match existing {
                Some(peer) if peer.role != req.role => match session_sem.clone().try_acquire_owned() {
                    Ok(permit) => {
                        let _ = peer.reply_tx.send(true);
                        guard.consumed_sids.insert(payload.sid.clone(), payload.exp);
                        // Canonical ordering: (host_stream, client_stream) so asymmetric video budget targets Host -> Client
                        if peer.role == "host" {
                            PairOutcome::Paired(peer.stream, tls, permit)
                        } else {
                            PairOutcome::Paired(tls, peer.stream, permit)
                        }
                    }
                    Err(_) => {
                        let _ = peer.reply_tx.send(false);
                        PairOutcome::CapacityFull(tls)
                    }
                },
                Some(old_same_role) => {
                    // Replace stale waiter of same role cleanly; old waiter gets Ok(Ok(false)) and never touches map
                    let _ = old_same_role.reply_tx.send(false);
                    if guard.waiting.len() >= cfg.max_sessions {
                        PairOutcome::CapacityFull(tls)
                    } else {
                        let wid = next_waiter_id.fetch_add(1, Ordering::Relaxed);
                        let (tx, rx) = oneshot::channel();
                        guard.waiting.insert(
                            payload.sid.clone(),
                            WaitingPeer {
                                waiter_id: wid,
                                role: req.role.clone(),
                                stream: tls,
                                reply_tx: tx,
                            },
                        );
                        PairOutcome::Waiting(wid, rx)
                    }
                }
                None => {
                    if guard.waiting.len() >= cfg.max_sessions || session_sem.available_permits() == 0 {
                        PairOutcome::CapacityFull(tls)
                    } else {
                        let wid = next_waiter_id.fetch_add(1, Ordering::Relaxed);
                        let (tx, rx) = oneshot::channel();
                        guard.waiting.insert(
                            payload.sid.clone(),
                            WaitingPeer {
                                waiter_id: wid,
                                role: req.role.clone(),
                                stream: tls,
                                reply_tx: tx,
                            },
                        );
                        PairOutcome::Waiting(wid, rx)
                    }
                }
            }
        }
    };

    let (mut peer_a, mut peer_b, _session_permit) = match outcome {
        PairOutcome::Replayed(mut s) => {
            write_error_and_close(&mut s, "TICKET_REPLAYED", "Session ticket has already been consumed").await;
            return;
        }
        PairOutcome::CapacityFull(mut s) => {
            write_error_and_close(&mut s, "RELAY_CAPACITY_FULL", "Max remote sessions reached").await;
            return;
        }
        PairOutcome::Waiting(my_wid, rx) => {
            let mut srx = shutdown_rx.clone();
            tokio::select! {
                res = timeout(Duration::from_secs(PAIR_WAIT_TIMEOUT_SECS), rx) => {
                    match res {
                        Ok(Ok(true)) | Ok(Ok(false)) => {
                            // Claimed by partner or cleanly evicted by reconnect; NEVER touch map again!
                            return;
                        }
                        _ => {
                            let stale_stream = {
                                let mut guard = book.lock().unwrap();
                                if guard.waiting.get(&payload.sid).map(|e| e.waiter_id) == Some(my_wid) {
                                    guard.waiting.remove(&payload.sid).map(|e| e.stream)
                                } else {
                                    None
                                }
                            };
                            if let Some(mut s) = stale_stream {
                                write_error_and_close(&mut s, "PAIR_TIMEOUT", "Peer did not arrive in time").await;
                            }
                            return;
                        }
                    }
                }
                _ = srx.changed() => {
                    let mut guard = book.lock().unwrap();
                    if guard.waiting.get(&payload.sid).map(|e| e.waiter_id) == Some(my_wid) {
                        let _ = guard.waiting.remove(&payload.sid);
                    }
                    return;
                }
            }
        }
        PairOutcome::Paired(a, b, permit) => (a, b, permit),
    };

    let ok_reply = HandshakeReply {
        ok: true,
        paired: Some(true),
        sid: Some(payload.sid.clone()),
        cap_kbps: payload.cap_kbps,
        error_code: None,
        error_message: None,
    };
    let (res_a, res_b) = tokio::join!(
        write_handshake_json(&mut peer_a, &ok_reply),
        write_handshake_json(&mut peer_b, &ok_reply)
    );
    if res_a.is_err() || res_b.is_err() {
        let _ = timeout(Duration::from_secs(1), peer_a.shutdown()).await;
        let _ = timeout(Duration::from_secs(1), peer_b.shutdown()).await;
        return;
    }

    // `_session_permit` is held for exact lifetime of bridge_paired_streams and released on drop
    let _stats = bridge_paired_streams(peer_a, peer_b, Duration::from_secs(cfg.idle_timeout_sec), shutdown_rx).await;
}

#[derive(Debug, Default)]
pub struct BridgeStats {
    pub dropped_video_a_to_b: u64,
    pub dropped_video_b_to_a: u64,
}

async fn read_frame<R: AsyncRead + Unpin>(
    r: &mut R,
    idle_timeout: Duration,
    cancel_rx: &mut watch::Receiver<bool>,
) -> Option<PriorityFrame> {
    if *cancel_rx.borrow() {
        return None;
    }
    let mut hdr = [0u8; 5];
    tokio::select! {
        biased;
        _ = cancel_rx.changed() => return None,
        res = timeout(idle_timeout, r.read_exact(&mut hdr)) => {
            res.ok()?.ok()?;
        }
    }
    let flags = hdr[0];
    let len = u32::from_be_bytes([hdr[1], hdr[2], hdr[3], hdr[4]]) as usize;
    if len > MAX_DATA_FRAME_BYTES {
        return None;
    }
    let mut payload = vec![0u8; len];
    if len > 0 {
        tokio::select! {
            biased;
            _ = cancel_rx.changed() => return None,
            res = timeout(idle_timeout, r.read_exact(&mut payload)) => {
                res.ok()?.ok()?;
            }
        }
    }
    Some(PriorityFrame { flags, payload })
}

async fn write_frames_batch<W: AsyncWrite + Unpin>(
    w: &mut W,
    batch: &[PriorityFrame],
    cancel_rx: &mut watch::Receiver<bool>,
) -> Result<(), ()> {
    if *cancel_rx.borrow() {
        return Err(());
    }
    tokio::select! {
        biased;
        _ = cancel_rx.changed() => Err(()),
        res = timeout(Duration::from_secs(DATA_WRITE_TIMEOUT_SECS), async {
            for frame in batch {
                let len = (frame.payload.len() as u32).to_be_bytes();
                let hdr = [frame.flags, len[0], len[1], len[2], len[3]];
                w.write_all(&hdr).await?;
                if !frame.payload.is_empty() {
                    w.write_all(&frame.payload).await?;
                }
            }
            w.flush().await
        }) => res.map_err(|_| ())?.map_err(|_| ()),
    }
}

/// Bridges two paired full-duplex streams with dual-priority framing and immediate bidirectional teardown:
/// When ANY reader/writer fails, closes, or server shuts down, all 4 tasks cancel immediately.
pub async fn bridge_paired_streams<S: AsyncRead + AsyncWrite + Unpin + Send + 'static>(
    stream_a: S,
    stream_b: S,
    idle_timeout: Duration,
    mut server_shutdown: watch::Receiver<bool>,
) -> BridgeStats {
    let (ra_raw, wa_raw) = tokio::io::split(stream_a);
    let (rb_raw, wb_raw) = tokio::io::split(stream_b);
    let mut ra = BufReader::with_capacity(IO_BUFFER_CAPACITY, ra_raw);
    let mut wa = BufWriter::with_capacity(IO_BUFFER_CAPACITY, wa_raw);
    let mut rb = BufReader::with_capacity(IO_BUFFER_CAPACITY, rb_raw);
    let mut wb = BufWriter::with_capacity(IO_BUFFER_CAPACITY, wb_raw);
    let q_to_b = PriorityQueue::with_limits(
        MAX_HIGH_QUEUE_FRAMES,
        MAX_HIGH_QUEUE_BYTES,
        MAX_VIDEO_QUEUE_FRAMES,
        MAX_VIDEO_QUEUE_BYTES,
    );
    let q_to_a = PriorityQueue::with_limits(
        MAX_HIGH_QUEUE_FRAMES,
        MAX_HIGH_QUEUE_BYTES,
        MAX_REVERSE_VIDEO_QUEUE_FRAMES,
        MAX_REVERSE_VIDEO_QUEUE_BYTES,
    );
    let (cancel_tx, cancel_rx) = watch::channel(false);

    // Propagate global server shutdown into this session's cancel channel
    let cancel_from_srv = cancel_tx.clone();
    let qa_srv = q_to_a.clone();
    let qb_srv = q_to_b.clone();
    let srv_watcher = tokio::spawn(async move {
        if *server_shutdown.borrow() || server_shutdown.changed().await.is_ok() {
            let _ = cancel_from_srv.send(true);
            qa_srv.close();
            qb_srv.close();
        }
    });

    let qb_in = q_to_b.clone();
    let qa_pong = q_to_a.clone();
    let ctx_ra = cancel_tx.clone();
    let mut crx_ra = cancel_rx.clone();
    let reader_a = tokio::spawn(async move {
        while let Some(frame) = read_frame(&mut ra, idle_timeout, &mut crx_ra).await {
            match frame.flags {
                FLAG_PING => {
                    if frame.payload.len() <= 64 {
                        let _ = qa_pong.try_push_high_nonblocking(PriorityFrame {
                            flags: FLAG_PONG,
                            payload: frame.payload,
                        });
                    }
                }
                FLAG_PONG => {}
                FLAG_VIDEO_DROPPABLE => {
                    if !qb_in.push_video_droppable(frame) {
                        break;
                    }
                }
                FLAG_HIGH_PRIO => {
                    if !qb_in.push_high_reliable(frame).await {
                        break;
                    }
                }
                _ => {} // Drop unknown flags
            }
        }
        let _ = ctx_ra.send(true);
        qb_in.close();
        qa_pong.close();
    });

    let qa_in = q_to_a.clone();
    let qb_pong = q_to_b.clone();
    let ctx_rb = cancel_tx.clone();
    let mut crx_rb = cancel_rx.clone();
    let reader_b = tokio::spawn(async move {
        while let Some(frame) = read_frame(&mut rb, idle_timeout, &mut crx_rb).await {
            match frame.flags {
                FLAG_PING => {
                    if frame.payload.len() <= 64 {
                        let _ = qb_pong.try_push_high_nonblocking(PriorityFrame {
                            flags: FLAG_PONG,
                            payload: frame.payload,
                        });
                    }
                }
                FLAG_PONG => {}
                FLAG_VIDEO_DROPPABLE => {
                    if !qa_in.push_video_droppable(frame) {
                        break;
                    }
                }
                FLAG_HIGH_PRIO => {
                    if !qa_in.push_high_reliable(frame).await {
                        break;
                    }
                }
                _ => {}
            }
        }
        let _ = ctx_rb.send(true);
        qa_in.close();
        qb_pong.close();
    });

    let qb_out = q_to_b.clone();
    let qa_cl_wb = q_to_a.clone();
    let ctx_wb = cancel_tx.clone();
    let mut crx_wb = cancel_rx.clone();
    let writer_b = tokio::spawn(async move {
        let mut batch: Vec<PriorityFrame> = Vec::with_capacity(WRITE_BATCH_MAX_FRAMES);
        while let Some(first) = qb_out.pop_next().await {
            let batch_is_high = first.flags != FLAG_VIDEO_DROPPABLE;
            let mut batch_bytes = 5 + first.payload.len();
            batch.push(first);
            while batch.len() < WRITE_BATCH_MAX_FRAMES && batch_bytes < WRITE_BATCH_MAX_BYTES {
                match qb_out.try_pop_for_batch(batch_is_high) {
                    Some(next) => {
                        batch_bytes += 5 + next.payload.len();
                        batch.push(next);
                    }
                    None => break,
                }
            }
            let write_res = write_frames_batch(&mut wb, &batch, &mut crx_wb).await;
            batch.clear();
            if write_res.is_err() {
                break;
            }
        }
        let _ = ctx_wb.send(true);
        qb_out.close();
        qa_cl_wb.close();
        let _ = timeout(Duration::from_secs(1), wb.shutdown()).await;
    });

    let qa_out = q_to_a.clone();
    let qb_cl_wa = q_to_b.clone();
    let ctx_wa = cancel_tx.clone();
    let mut crx_wa = cancel_rx.clone();
    let writer_a = tokio::spawn(async move {
        let mut batch: Vec<PriorityFrame> = Vec::with_capacity(WRITE_BATCH_MAX_FRAMES);
        while let Some(first) = qa_out.pop_next().await {
            let batch_is_high = first.flags != FLAG_VIDEO_DROPPABLE;
            let mut batch_bytes = 5 + first.payload.len();
            batch.push(first);
            while batch.len() < WRITE_BATCH_MAX_FRAMES && batch_bytes < WRITE_BATCH_MAX_BYTES {
                match qa_out.try_pop_for_batch(batch_is_high) {
                    Some(next) => {
                        batch_bytes += 5 + next.payload.len();
                        batch.push(next);
                    }
                    None => break,
                }
            }
            let write_res = write_frames_batch(&mut wa, &batch, &mut crx_wa).await;
            batch.clear();
            if write_res.is_err() {
                break;
            }
        }
        let _ = ctx_wa.send(true);
        qa_out.close();
        qb_cl_wa.close();
        let _ = timeout(Duration::from_secs(1), wa.shutdown()).await;
    });

    let _ = tokio::join!(reader_a, reader_b, writer_a, writer_b);
    srv_watcher.abort();
    BridgeStats {
        dropped_video_a_to_b: q_to_b.dropped_video_count(),
        dropped_video_b_to_a: q_to_a.dropped_video_count(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sign_test_ticket(secret: &str, payload: &TicketPayload) -> String {
        let body_b64 = URL_SAFE_NO_PAD.encode(serde_json::to_vec(payload).unwrap());
        let mut mac = HmacSha256::new_from_slice(secret.as_bytes()).unwrap();
        mac.update(b"CRMT-TICKET-V1|");
        mac.update(body_b64.as_bytes());
        let sig_b64 = URL_SAFE_NO_PAD.encode(mac.finalize().into_bytes());
        format!("{body_b64}.{sig_b64}")
    }

    #[test]
    fn ticket_verify_enforces_role_binding_and_rejects_tamper_expired_future() {
        let secret = "test-remote-relay-secret-32-bytes-0001";
        let now = 1_800_000_000i64;
        let payload = TicketPayload {
            sid: "rsess_demo_1".to_string(),
            role: Some("client".to_string()),
            dev: "dev_demo".to_string(),
            m: "development".to_string(),
            iat: Some(now - 5),
            exp: now + 60,
            mode: "virtual_20_9".to_string(),
            cap_kbps: Some(18_000),
        };
        let ticket = sign_test_ticket(secret, &payload);
        let verified = verify_session_ticket(&ticket, secret, now, Some("client")).expect("valid client ticket");
        assert_eq!(verified.sid, "rsess_demo_1");
        assert_eq!(verified.cap_kbps, Some(18_000));

        // Role mismatch strictly rejected (client ticket cannot impersonate host!)
        assert_eq!(
            verify_session_ticket(&ticket, secret, now, Some("host")).unwrap_err(),
            "ROLE_MISMATCH"
        );
        // Tampered signature rejected
        assert_eq!(
            verify_session_ticket(&format!("{ticket}a"), secret, now, Some("client")).unwrap_err(),
            "SIGNATURE_INVALID"
        );
        // Expired rejected
        assert_eq!(
            verify_session_ticket(&ticket, secret, now + 61, Some("client")).unwrap_err(),
            "TICKET_EXPIRED"
        );
        // Future iat rejected
        let future_p = TicketPayload { iat: Some(now + 120), ..payload };
        let future_t = sign_test_ticket(secret, &future_p);
        assert_eq!(
            verify_session_ticket(&future_t, secret, now, Some("client")).unwrap_err(),
            "TICKET_NOT_YET_VALID"
        );
    }

    #[tokio::test]
    async fn priority_queue_drops_oldest_video_enforces_high_byte_cap_and_closes_without_deadlock() {
        let q = PriorityQueue::new();
        // 200-packet 2K IDR burst MUST survive with 0 drops inside the 512-frame / 1.5 MiB budget
        for i in 0..200u32 {
            assert!(q.push_video_droppable(PriorityFrame {
                flags: FLAG_VIDEO_DROPPABLE,
                payload: vec![(i & 0xff) as u8; 1040],
            }));
        }
        assert_eq!(q.dropped_video_count(), 0);
        for _ in 0..200 {
            assert!(q.try_pop_next().is_some());
        }
        assert!(q.try_pop_next().is_none());

        // Push MAX_VIDEO_QUEUE_FRAMES + 36 frames -> oldest 36 evicted!
        let total = (MAX_VIDEO_QUEUE_FRAMES + 36) as u32;
        for i in 0..total {
            assert!(q.push_video_droppable(PriorityFrame {
                flags: FLAG_VIDEO_DROPPABLE,
                payload: i.to_be_bytes().to_vec(),
            }));
        }
        assert_eq!(q.dropped_video_count(), 36);

        // Push high-priority control frame -> MUST dequeue ahead of all queued video frames (both pop_next & try_pop_next)!
        assert!(q
            .push_high_reliable(PriorityFrame {
                flags: FLAG_HIGH_PRIO,
                payload: b"CTRL1".to_vec(),
            })
            .await);
        assert!(q
            .push_high_reliable(PriorityFrame {
                flags: FLAG_HIGH_PRIO,
                payload: b"CTRL2".to_vec(),
            })
            .await);

        let first = q.pop_next().await.unwrap();
        assert_eq!(first.flags, FLAG_HIGH_PRIO);
        assert_eq!(first.payload, b"CTRL1");

        let second = q.try_pop_next().unwrap();
        assert_eq!(second.flags, FLAG_HIGH_PRIO);
        assert_eq!(second.payload, b"CTRL2");

        let next_vid = q.try_pop_next().unwrap();
        assert_eq!(next_vid.flags, FLAG_VIDEO_DROPPABLE);
        assert_eq!(u32::from_be_bytes(next_vid.payload.try_into().unwrap()), 36);

        // Drain rest and verify concurrent close() never deadlocks pop_next()
        while q.try_push_high_nonblocking(PriorityFrame {
            flags: FLAG_HIGH_PRIO,
            payload: vec![0u8; 64 * 1024],
        }) {}
        let q_clone = q.clone();
        let closer = tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(10)).await;
            q_clone.close();
        });
        while q.pop_next().await.is_some() {}
        closer.await.unwrap();
    }

    #[tokio::test]
    async fn bridge_batched_writer_delivers_250_packet_idr_burst_and_preempts_high_under_backpressure() {
        // Small duplex buffer on B forces real writer backpressure so queue fills & priority preemption is genuinely exercised
        let (mut a_client, a_srv) = tokio::io::duplex(256 * 1024);
        let (mut b_client, b_srv) = tokio::io::duplex(8 * 1024);
        let (_tx, rx) = watch::channel(false);
        let bridge = tokio::spawn(bridge_paired_streams(a_srv, b_srv, Duration::from_secs(30), rx));

        let sender = tokio::spawn(async move {
            let mut pkt = vec![0u8; 5 + 1040];
            for i in 0..250u32 {
                pkt[0] = FLAG_VIDEO_DROPPABLE;
                pkt[1..5].copy_from_slice(&1040u32.to_be_bytes());
                pkt[5..9].copy_from_slice(&i.to_be_bytes());
                a_client.write_all(&pkt).await.unwrap();
            }
            // Inject high-priority control frame right after 250 video packets while B is still stalled!
            let mut ctrl_pkt = [0u8; 9];
            ctrl_pkt[0] = FLAG_HIGH_PRIO;
            ctrl_pkt[1..5].copy_from_slice(&4u32.to_be_bytes());
            ctrl_pkt[5..9].copy_from_slice(b"CTRL");
            a_client.write_all(&ctrl_pkt).await.unwrap();
            // Trailing video sentinel preserves FIFO order behind all 250 video packets
            let mut end_pkt = [0u8; 9];
            end_pkt[0] = FLAG_VIDEO_DROPPABLE;
            end_pkt[1..5].copy_from_slice(&4u32.to_be_bytes());
            end_pkt[5..9].copy_from_slice(b"DONE");
            a_client.write_all(&end_pkt).await.unwrap();
            a_client.flush().await.unwrap();
            a_client
        });

        // Give reader_a time to ingest all 250 video + CTRL into q_to_b while b_client is NOT reading yet
        tokio::time::sleep(Duration::from_millis(60)).await;

        let mut video_seen = 0u32;
        let mut ctrl_seen_at_video_index: Option<u32> = None;
        let mut saw_done = false;
        let mut hdr = [0u8; 5];
        while !saw_done {
            b_client.read_exact(&mut hdr).await.unwrap();
            let flags = hdr[0];
            let len = u32::from_be_bytes([hdr[1], hdr[2], hdr[3], hdr[4]]) as usize;
            let mut body = vec![0u8; len];
            b_client.read_exact(&mut body).await.unwrap();
            if flags == FLAG_HIGH_PRIO && body == b"CTRL" {
                ctrl_seen_at_video_index = Some(video_seen);
            } else if flags == FLAG_VIDEO_DROPPABLE && body == b"DONE" {
                saw_done = true;
            } else if flags == FLAG_VIDEO_DROPPABLE {
                assert_eq!(u32::from_be_bytes(body[0..4].try_into().unwrap()), video_seen);
                video_seen += 1;
            }
        }
        assert_eq!(video_seen, 250);
        let ctrl_pos = ctrl_seen_at_video_index.expect("CTRL frame must arrive");
        assert!(
            ctrl_pos < 200,
            "CTRL frame must preempt queued video frames under backpressure, arrived at video_idx={ctrl_pos}"
        );
        let a_client = sender.await.unwrap();
        drop(a_client);
        drop(b_client);
        let stats = timeout(Duration::from_secs(2), bridge)
            .await
            .expect("bridge teardown")
            .expect("bridge join");
        assert_eq!(stats.dropped_video_a_to_b, 0);
        assert_eq!(stats.dropped_video_b_to_a, 0);

        // Verify priority isolation helper directly: high batch never mixes video, video batch yields when high exists
        let q = PriorityQueue::new();
        assert!(q.push_video_droppable(PriorityFrame { flags: FLAG_VIDEO_DROPPABLE, payload: b"V1".to_vec() }));
        assert!(q.push_high_reliable(PriorityFrame { flags: FLAG_HIGH_PRIO, payload: b"H1".to_vec() }).await);
        assert!(q.try_pop_for_batch(false).is_none(), "video batch must yield immediately when high-prio exists");
        assert_eq!(q.try_pop_for_batch(true).unwrap().payload, b"H1");
        assert!(q.try_pop_for_batch(true).is_none(), "high batch must never pull video frames");
        assert_eq!(q.try_pop_for_batch(false).unwrap().payload, b"V1");
    }

    #[tokio::test]
    async fn bridge_tears_down_immediately_on_single_peer_eof() {
        let (a_client, a_srv) = tokio::io::duplex(4096);
        let (_b_client, b_srv) = tokio::io::duplex(4096);
        let (_tx, rx) = watch::channel(false);
        let bridge = tokio::spawn(bridge_paired_streams(a_srv, b_srv, Duration::from_secs(90), rx));
        drop(a_client); // Peer A drops immediately while Peer B stays silent
        // Bridge MUST finish in < 1s (NOT hang for 90s idle_timeout!)
        timeout(Duration::from_secs(1), bridge)
            .await
            .expect("bridge must tear down immediately on EOF")
            .expect("bridge task panicked");
    }
}
