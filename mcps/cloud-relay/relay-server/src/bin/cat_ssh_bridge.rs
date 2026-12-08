use std::collections::HashMap;
use std::fs;
use std::io::{self, Read, Write};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::path::PathBuf;
use std::process;
use std::sync::atomic::{AtomicU32, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use rustls_pki_types::ServerName;
use serde::{Deserialize, Serialize};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{mpsc, oneshot, watch, Notify, Semaphore};
use tokio::time::{interval_at, sleep_until, timeout, Instant};
use tokio_rustls::client::TlsStream;
use tokio_rustls::TlsConnector;

use cat_relay_server::remote_relay::{
    FLAG_HIGH_PRIO, FLAG_PING, FLAG_PONG, MAX_DATA_FRAME_BYTES, MAX_HANDSHAKE_JSON_BYTES,
    REMOTE_WIRE_MAGIC,
};
use cat_relay_server::tls_cert::build_pinned_tls_client_config;

const MUX_HEADER_BYTES: usize = 8;
const MAX_MUX_BODY_BYTES: usize = MAX_DATA_FRAME_BYTES - MUX_HEADER_BYTES; // 65528
const MUX_OP_TCP_OPEN: u8 = 0x01;
const MUX_OP_TCP_DATA: u8 = 0x02;
const MUX_OP_TCP_CLOSE: u8 = 0x03;

const MAX_PING_PAYLOAD_BYTES: usize = 64;

const KEEPALIVE_PING_INTERVAL: Duration = Duration::from_secs(25);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const HANDSHAKE_WRITE_TIMEOUT: Duration = Duration::from_secs(5);
const PAIR_TIMEOUT: Duration = Duration::from_secs(30);
const FRAME_WRITE_TIMEOUT: Duration = Duration::from_secs(15);
const STREAM_CLOSE_GRACE: Duration = Duration::from_secs(2);
const STREAM_BACKPRESSURE_TIMEOUT: Duration = Duration::from_secs(5);
const CTRL_CLOSE_SEND_TIMEOUT: Duration = Duration::from_secs(1);

const OUTBOUND_QUEUE_CAP: usize = 128;
const CTRL_QUEUE_CAP: usize = 32;
const PER_STREAM_QUEUE_CAP: usize = 64;
const STDIO_QUEUE_CAP: usize = 32;

#[derive(Debug)]
struct BridgeError {
    code: &'static str,
    message: String,
    exit_code: i32,
}

impl BridgeError {
    fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
            exit_code: 1,
        }
    }

    fn usage(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
            exit_code: 2,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum RunMode {
    ProxyCommand,
    TcpListen,
}

#[derive(Clone, Debug)]
enum TransportConfig {
    Direct {
        host: String,
        target_port: u16,
    },
    Relay {
        host: String,
        port: u16,
        sni: String,
        cert_sha256: String,
        target_port: u16,
        ticket: String,
    },
}

#[derive(Clone, Debug)]
struct BridgeConfig {
    mode: RunMode,
    transport: TransportConfig,
    listen: SocketAddr,
    idle_timeout_sec: u64,
    max_streams: usize,
}

enum ParseOutcome {
    Run(BridgeConfig),
    ExitOk(String),
}

fn usage_text() -> String {
    "Usage:\n  cat-ssh-bridge --mode proxy-command (--direct-host HOST | --relay-host HOST --relay-port 443 --sni HOSTNAME --cert-sha256 64HEX [--ticket-file FILE]) [--target-port 22]\n  cat-ssh-bridge --mode tcp-listen [--listen 127.0.0.1:0] (--direct-host HOST | --relay-host HOST --relay-port 443 --sni HOSTNAME --cert-sha256 64HEX [--ticket-file FILE]) [--target-port 22] [--idle-timeout-sec 300] [--max-streams 16]\n\nTicket secret must be provided via CATLINK_REMOTE_TICKET env var or --ticket-file (never on the command line).".to_string()
}

fn parse_loopback_listen_addr(raw: &str) -> Result<SocketAddr, BridgeError> {
    let trimmed = raw.trim();
    let normalized = if let Some(port_part) = trimmed.strip_prefix("localhost:") {
        format!("127.0.0.1:{port_part}")
    } else {
        trimmed.to_string()
    };
    let addr: SocketAddr = normalized.parse().map_err(|_| {
        BridgeError::usage(
            "INVALID_LISTEN_ADDR",
            format!("invalid --listen socket address '{trimmed}' (expected 127.0.0.1:<port> or [::1]:<port>)"),
        )
    })?;
    let is_strict_loopback = matches!(
        addr.ip(),
        IpAddr::V4(ip) if ip == Ipv4Addr::LOCALHOST
    ) || matches!(
        addr.ip(),
        IpAddr::V6(ip) if ip == Ipv6Addr::LOCALHOST
    );
    if !is_strict_loopback {
        return Err(BridgeError::usage(
            "LISTEN_NOT_LOOPBACK",
            format!("--listen must bind strictly to loopback (127.0.0.1 or ::1), refused '{trimmed}'"),
        ));
    }
    Ok(addr)
}

fn parse_port(flag: &str, raw: &str) -> Result<u16, BridgeError> {
    let port: u16 = raw
        .parse()
        .map_err(|_| BridgeError::usage("INVALID_ARGUMENT", format!("invalid {flag}: '{raw}'")))?;
    if port == 0 {
        return Err(BridgeError::usage(
            "INVALID_ARGUMENT",
            format!("{flag} must be between 1 and 65535"),
        ));
    }
    Ok(port)
}

fn parse_args<I: IntoIterator<Item = String>>(args: I) -> Result<ParseOutcome, BridgeError> {
    let mut iter = args.into_iter();
    let _bin = iter.next();

    let mut mode: Option<RunMode> = None;
    let mut direct_host: Option<String> = None;
    let mut relay_host: Option<String> = None;
    let mut relay_port: u16 = 443;
    let mut sni = "catremote-v1.internal".to_string();
    let mut cert_sha256: Option<String> = None;
    let mut target_port: u16 = 22;
    let mut ticket_file: Option<PathBuf> = None;
    let mut listen_raw = "127.0.0.1:0".to_string();
    let mut idle_timeout_sec: u64 = 300;
    let mut max_streams: usize = 16;

    while let Some(arg) = iter.next() {
        if arg == "--ticket" || arg.starts_with("--ticket=") {
            return Err(BridgeError::usage(
                "TICKET_CLI_FORBIDDEN",
                "passing ticket on command line is forbidden; use CATLINK_REMOTE_TICKET env var or --ticket-file",
            ));
        }
        match arg.as_str() {
            "-h" | "--help" => return Ok(ParseOutcome::ExitOk(usage_text())),
            "-V" | "--version" => {
                return Ok(ParseOutcome::ExitOk(format!(
                    "cat-ssh-bridge {}",
                    env!("CARGO_PKG_VERSION")
                )));
            }
            "--mode" => {
                let v = iter
                    .next()
                    .ok_or_else(|| BridgeError::usage("MISSING_ARGUMENT", "missing value for --mode"))?;
                mode = match v.as_str() {
                    "proxy-command" => Some(RunMode::ProxyCommand),
                    "tcp-listen" => Some(RunMode::TcpListen),
                    other => {
                        return Err(BridgeError::usage(
                            "INVALID_MODE",
                            format!("unsupported --mode '{other}' (expected 'proxy-command' or 'tcp-listen')"),
                        ));
                    }
                };
            }
            "--direct-host" => {
                let v = iter.next().ok_or_else(|| {
                    BridgeError::usage("MISSING_ARGUMENT", "missing value for --direct-host")
                })?;
                direct_host = Some(v.trim().to_string());
            }
            "--relay-host" => {
                let v = iter.next().ok_or_else(|| {
                    BridgeError::usage("MISSING_ARGUMENT", "missing value for --relay-host")
                })?;
                relay_host = Some(v.trim().to_string());
            }
            "--relay-port" => {
                let v = iter.next().ok_or_else(|| {
                    BridgeError::usage("MISSING_ARGUMENT", "missing value for --relay-port")
                })?;
                relay_port = parse_port("--relay-port", &v)?;
            }
            "--sni" => {
                let v = iter.next().ok_or_else(|| {
                    BridgeError::usage("MISSING_ARGUMENT", "missing value for --sni")
                })?;
                sni = v.trim().to_string();
            }
            "--cert-sha256" => {
                let v = iter.next().ok_or_else(|| {
                    BridgeError::usage("MISSING_ARGUMENT", "missing value for --cert-sha256")
                })?;
                cert_sha256 = Some(v.trim().to_string());
            }
            "--target-port" => {
                let v = iter.next().ok_or_else(|| {
                    BridgeError::usage("MISSING_ARGUMENT", "missing value for --target-port")
                })?;
                target_port = parse_port("--target-port", &v)?;
            }
            "--ticket-file" => {
                let v = iter.next().ok_or_else(|| {
                    BridgeError::usage("MISSING_ARGUMENT", "missing value for --ticket-file")
                })?;
                ticket_file = Some(PathBuf::from(v));
            }
            "--listen" => {
                listen_raw = iter.next().ok_or_else(|| {
                    BridgeError::usage("MISSING_ARGUMENT", "missing value for --listen")
                })?;
            }
            "--idle-timeout-sec" => {
                let v = iter.next().ok_or_else(|| {
                    BridgeError::usage("MISSING_ARGUMENT", "missing value for --idle-timeout-sec")
                })?;
                idle_timeout_sec = v.parse::<u64>().map_err(|_| {
                    BridgeError::usage("INVALID_ARGUMENT", "invalid --idle-timeout-sec")
                })?;
                if idle_timeout_sec == 0 {
                    return Err(BridgeError::usage(
                        "INVALID_ARGUMENT",
                        "--idle-timeout-sec must be >= 1",
                    ));
                }
            }
            "--max-streams" => {
                let v = iter.next().ok_or_else(|| {
                    BridgeError::usage("MISSING_ARGUMENT", "missing value for --max-streams")
                })?;
                max_streams = v.parse::<usize>().map_err(|_| {
                    BridgeError::usage("INVALID_ARGUMENT", "invalid --max-streams")
                })?;
                if max_streams == 0 {
                    return Err(BridgeError::usage(
                        "INVALID_ARGUMENT",
                        "--max-streams must be >= 1",
                    ));
                }
            }
            other => {
                return Err(BridgeError::usage(
                    "UNKNOWN_ARGUMENT",
                    format!("unknown argument: '{other}'"),
                ));
            }
        }
    }

    let mode = mode.ok_or_else(|| {
        BridgeError::usage("MISSING_MODE", "--mode is required ('proxy-command' or 'tcp-listen')")
    })?;

    let listen = if mode == RunMode::TcpListen {
        parse_loopback_listen_addr(&listen_raw)?
    } else {
        SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 0)
    };

    let has_direct = direct_host.as_deref().is_some_and(|s| !s.is_empty());
    let has_relay = relay_host.as_deref().is_some_and(|s| !s.is_empty());

    if has_direct && has_relay {
        return Err(BridgeError::usage(
            "CONFLICTING_TRANSPORT",
            "cannot specify both --direct-host and --relay-host",
        ));
    }
    if !has_direct && !has_relay {
        return Err(BridgeError::usage(
            "MISSING_TRANSPORT",
            "must specify either --direct-host or --relay-host",
        ));
    }

    let transport = if has_direct {
        TransportConfig::Direct {
            host: direct_host.unwrap(),
            target_port,
        }
    } else {
        let host = relay_host.unwrap();
        let pin = cert_sha256.ok_or_else(|| {
            BridgeError::usage(
                "CERT_PIN_REQUIRED",
                "--cert-sha256 (64-hex leaf cert SHA-256) is required for relay mode",
            )
        })?;
        // Validate pin format upfront before any network I/O
        let _ = build_pinned_tls_client_config(&pin)
            .map_err(|e| BridgeError::usage("CERT_PIN_INVALID", e))?;

        let server_name = ServerName::try_from(sni.clone())
            .map_err(|_| BridgeError::usage("SNI_INVALID", format!("invalid --sni '{sni}'")))?;
        if !matches!(server_name, ServerName::DnsName(_)) {
            return Err(BridgeError::usage(
                "SNI_INVALID",
                format!("--sni must be a DNS hostname (not an IP address): '{sni}'"),
            ));
        }

        let ticket = load_ticket(ticket_file.as_ref())?;
        TransportConfig::Relay {
            host,
            port: relay_port,
            sni,
            cert_sha256: pin,
            target_port,
            ticket,
        }
    };

    Ok(ParseOutcome::Run(BridgeConfig {
        mode,
        transport,
        listen,
        idle_timeout_sec: idle_timeout_sec.clamp(1, 86_400),
        max_streams: max_streams.clamp(1, 128),
    }))
}

fn load_ticket(ticket_file: Option<&PathBuf>) -> Result<String, BridgeError> {
    let raw = if let Some(path) = ticket_file {
        fs::read_to_string(path).map_err(|e| {
            BridgeError::new(
                "TICKET_FILE_READ_FAILED",
                format!("failed to read --ticket-file '{}': {e}", path.display()),
            )
        })?
    } else {
        std::env::var("CATLINK_REMOTE_TICKET").map_err(|_| {
            BridgeError::usage(
                "TICKET_MISSING",
                "relay ticket required via CATLINK_REMOTE_TICKET env var or --ticket-file",
            )
        })?
    };
    let trimmed = raw.trim().to_string();
    if trimmed.is_empty() {
        return Err(BridgeError::usage(
            "TICKET_EMPTY",
            "relay ticket must not be empty",
        ));
    }
    Ok(trimmed)
}

#[derive(Serialize)]
struct HandshakeRequest<'a> {
    role: &'a str,
    ticket: &'a str,
}

#[derive(Deserialize)]
struct HandshakeReply {
    ok: bool,
    #[serde(default)]
    paired: Option<bool>,
    #[serde(default)]
    error_code: Option<String>,
    #[serde(default)]
    error_message: Option<String>,
}

struct WireFrame {
    flags: u8,
    payload: Vec<u8>,
}

struct MuxFrame {
    op: u8,
    #[allow(dead_code)]
    target_port: u16,
    stream_id: u32,
    body: Vec<u8>,
}

fn encode_mux_wire_frame(flags: u8, op: u8, target_port: u16, stream_id: u32, body: &[u8]) -> WireFrame {
    debug_assert!(body.len() <= MAX_MUX_BODY_BYTES);
    let mut payload = Vec::with_capacity(MUX_HEADER_BYTES + body.len());
    payload.push(op);
    payload.push(0u8);
    payload.extend_from_slice(&target_port.to_be_bytes());
    payload.extend_from_slice(&stream_id.to_be_bytes());
    payload.extend_from_slice(body);
    WireFrame { flags, payload }
}

fn decode_mux_payload(payload: &[u8]) -> Option<MuxFrame> {
    if payload.len() < MUX_HEADER_BYTES {
        return None;
    }
    let op = payload[0];
    let target_port = u16::from_be_bytes([payload[2], payload[3]]);
    let stream_id = u32::from_be_bytes([payload[4], payload[5], payload[6], payload[7]]);
    let body = payload[MUX_HEADER_BYTES..].to_vec();
    Some(MuxFrame {
        op,
        target_port,
        stream_id,
        body,
    })
}

async fn write_wire_frame<W: AsyncWrite + Unpin>(w: &mut W, frame: &WireFrame) -> Result<(), String> {
    if frame.payload.len() > MAX_DATA_FRAME_BYTES {
        return Err(format!(
            "outbound frame payload {}B exceeds max {}B",
            frame.payload.len(),
            MAX_DATA_FRAME_BYTES
        ));
    }
    let mut buf = Vec::with_capacity(5 + frame.payload.len());
    buf.push(frame.flags);
    buf.extend_from_slice(&(frame.payload.len() as u32).to_be_bytes());
    buf.extend_from_slice(&frame.payload);
    timeout(FRAME_WRITE_TIMEOUT, async {
        w.write_all(&buf).await?;
        w.flush().await
    })
    .await
    .map_err(|_| "relay frame write timed out".to_string())?
    .map_err(|e| format!("relay frame write failed: {e}"))
}

async fn read_wire_frame<R: AsyncRead + Unpin>(
    r: &mut R,
    cancel_rx: &mut watch::Receiver<bool>,
) -> Result<Option<WireFrame>, String> {
    if *cancel_rx.borrow() {
        return Ok(None);
    }
    let mut hdr = [0u8; 5];
    tokio::select! {
        biased;
        _ = cancel_rx.changed() => return Ok(None),
        res = r.read_exact(&mut hdr) => {
            match res {
                Ok(_) => {}
                Err(e) if e.kind() == io::ErrorKind::UnexpectedEof => return Ok(None),
                Err(e) => return Err(format!("relay frame header read failed: {e}")),
            }
        }
    }
    let flags = hdr[0];
    let len = u32::from_be_bytes([hdr[1], hdr[2], hdr[3], hdr[4]]) as usize;
    if len > MAX_DATA_FRAME_BYTES {
        return Err(format!(
            "inbound frame length {len} exceeds max {MAX_DATA_FRAME_BYTES}"
        ));
    }
    let mut payload = vec![0u8; len];
    if len > 0 {
        tokio::select! {
            biased;
            _ = cancel_rx.changed() => return Ok(None),
            res = r.read_exact(&mut payload) => {
                match res {
                    Ok(_) => {}
                    Err(e) if e.kind() == io::ErrorKind::UnexpectedEof => return Ok(None),
                    Err(e) => return Err(format!("relay frame payload read failed: {e}")),
                }
            }
        }
    }
    Ok(Some(WireFrame { flags, payload }))
}

async fn read_wire_frame_grace<R: AsyncRead + Unpin>(
    r: &mut R,
    cancel_rx: &mut watch::Receiver<bool>,
    half_close_rx: &mut watch::Receiver<bool>,
    grace_deadline: &mut Option<Instant>,
    grace: Duration,
) -> Result<Option<WireFrame>, String> {
    if *cancel_rx.borrow() {
        return Ok(None);
    }
    if grace_deadline.is_none() && *half_close_rx.borrow() {
        *grace_deadline = Some(Instant::now() + grace);
    }

    let mut hdr = [0u8; 5];
    let mut hdr_read = 0usize;
    while hdr_read < hdr.len() {
        let dl = *grace_deadline;
        let grace_sleep = async {
            match dl {
                Some(deadline) => sleep_until(deadline).await,
                None => std::future::pending::<()>().await,
            }
        };
        let wait_half_close = async {
            if dl.is_some() {
                std::future::pending::<()>().await
            } else if half_close_rx.changed().await.is_err() {
                std::future::pending::<()>().await
            }
        };

        tokio::select! {
            biased;
            _ = cancel_rx.changed() => return Ok(None),
            _ = wait_half_close => {
                if *half_close_rx.borrow() {
                    *grace_deadline = Some(Instant::now() + grace);
                }
            }
            _ = grace_sleep => return Ok(None),
            res = r.read(&mut hdr[hdr_read..]) => {
                match res {
                    Ok(0) => return Ok(None),
                    Ok(n) => hdr_read += n,
                    Err(e) => return Err(format!("relay frame header read failed: {e}")),
                }
            }
        }
    }

    let flags = hdr[0];
    let len = u32::from_be_bytes([hdr[1], hdr[2], hdr[3], hdr[4]]) as usize;
    if len > MAX_DATA_FRAME_BYTES {
        return Err(format!(
            "inbound frame length {len} exceeds max {MAX_DATA_FRAME_BYTES}"
        ));
    }

    let mut payload = vec![0u8; len];
    let mut payload_read = 0usize;
    let is_data_frame = flags != FLAG_PING && flags != FLAG_PONG;
    let mut body_deadline = if is_data_frame && grace_deadline.is_some() {
        Some(Instant::now() + grace)
    } else {
        *grace_deadline
    };

    while payload_read < len {
        let dl = body_deadline;
        let grace_sleep = async {
            match dl {
                Some(deadline) => sleep_until(deadline).await,
                None => std::future::pending::<()>().await,
            }
        };
        let wait_half_close = async {
            if dl.is_some() {
                std::future::pending::<()>().await
            } else if half_close_rx.changed().await.is_err() {
                std::future::pending::<()>().await
            }
        };

        tokio::select! {
            biased;
            _ = cancel_rx.changed() => return Ok(None),
            _ = wait_half_close => {
                if *half_close_rx.borrow() {
                    let next_dl = Instant::now() + grace;
                    *grace_deadline = Some(next_dl);
                    body_deadline = Some(next_dl);
                }
            }
            _ = grace_sleep => return Ok(None),
            res = r.read(&mut payload[payload_read..]) => {
                match res {
                    Ok(0) => return Ok(None),
                    Ok(n) => {
                        payload_read += n;
                        if is_data_frame && body_deadline.is_some() {
                            body_deadline = Some(Instant::now() + grace);
                        }
                    }
                    Err(e) => return Err(format!("relay frame payload read failed: {e}")),
                }
            }
        }
    }

    Ok(Some(WireFrame { flags, payload }))
}

async fn connect_and_handshake_relay(
    host: &str,
    port: u16,
    sni: &str,
    cert_sha256: &str,
    ticket: &str,
) -> Result<TlsStream<TcpStream>, BridgeError> {
    let tls_cfg = build_pinned_tls_client_config(cert_sha256)
        .map_err(|e| BridgeError::new("CERT_PIN_INVALID", e))?;
    let server_name = ServerName::try_from(sni.to_string())
        .map_err(|_| BridgeError::new("SNI_INVALID", format!("invalid SNI '{sni}'")))?;

    let tcp = timeout(CONNECT_TIMEOUT, TcpStream::connect((host, port)))
        .await
        .map_err(|_| BridgeError::new("RELAY_CONNECT_TIMEOUT", "timed out connecting to relay TCP"))?
        .map_err(|e| BridgeError::new("RELAY_CONNECT_FAILED", format!("relay TCP connect failed: {e}")))?;
    let _ = tcp.set_nodelay(true);

    let connector = TlsConnector::from(tls_cfg);
    let mut tls = timeout(CONNECT_TIMEOUT, connector.connect(server_name, tcp))
        .await
        .map_err(|_| BridgeError::new("TLS_HANDSHAKE_TIMEOUT", "timed out during pinned TLS handshake"))?
        .map_err(|e| {
            let msg = e.to_string();
            let code = if msg.contains("CERT_PIN_MISMATCH") {
                "CERT_PIN_MISMATCH"
            } else {
                "TLS_HANDSHAKE_FAILED"
            };
            BridgeError::new(code, format!("pinned TLS handshake failed: {msg}"))
        })?;

    let req_bytes = serde_json::to_vec(&HandshakeRequest {
        role: "client",
        ticket,
    })
    .map_err(|e| BridgeError::new("HANDSHAKE_ENCODE_FAILED", e.to_string()))?;

    let mut hs_packet = Vec::with_capacity(REMOTE_WIRE_MAGIC.len() + 4 + req_bytes.len());
    hs_packet.extend_from_slice(REMOTE_WIRE_MAGIC);
    hs_packet.extend_from_slice(&(req_bytes.len() as u32).to_be_bytes());
    hs_packet.extend_from_slice(&req_bytes);

    timeout(HANDSHAKE_WRITE_TIMEOUT, async {
        tls.write_all(&hs_packet).await?;
        tls.flush().await
    })
    .await
    .map_err(|_| BridgeError::new("HANDSHAKE_WRITE_TIMEOUT", "timed out writing relay handshake"))?
    .map_err(|e| BridgeError::new("HANDSHAKE_WRITE_FAILED", format!("handshake write failed: {e}")))?;

    let reply_bytes = timeout(PAIR_TIMEOUT, async {
        let mut len_buf = [0u8; 4];
        tls.read_exact(&mut len_buf).await?;
        let reply_len = u32::from_be_bytes(len_buf) as usize;
        if reply_len == 0 || reply_len > MAX_HANDSHAKE_JSON_BYTES {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                format!("invalid handshake reply length: {reply_len}"),
            ));
        }
        let mut buf = vec![0u8; reply_len];
        tls.read_exact(&mut buf).await?;
        Ok(buf)
    })
    .await
    .map_err(|_| BridgeError::new("RELAY_PAIR_TIMEOUT", "timed out waiting for relay pairing reply"))?
    .map_err(|e| BridgeError::new("HANDSHAKE_READ_FAILED", format!("handshake reply read failed: {e}")))?;

    let reply: HandshakeReply = serde_json::from_slice(&reply_bytes).map_err(|e| {
        BridgeError::new(
            "HANDSHAKE_INVALID",
            format!("malformed handshake reply JSON: {e}"),
        )
    })?;

    if !reply.ok || reply.paired != Some(true) {
        let remote_code = reply.error_code.unwrap_or_else(|| "RELAY_REJECTED".to_string());
        let remote_msg = reply
            .error_message
            .unwrap_or_else(|| "remote relay rejected handshake".to_string());
        return Err(BridgeError::new(
            "RELAY_HANDSHAKE_REJECTED",
            format!("{remote_code}: {remote_msg}"),
        ));
    }

    Ok(tls)
}

fn spawn_stdin_reader() -> mpsc::Receiver<Vec<u8>> {
    let (tx, rx) = mpsc::channel::<Vec<u8>>(STDIO_QUEUE_CAP);
    std::thread::spawn(move || {
        let mut stdin = io::stdin().lock();
        let mut buf = vec![0u8; MAX_MUX_BODY_BYTES];
        loop {
            match stdin.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => {
                    if tx.blocking_send(buf[..n].to_vec()).is_err() {
                        break;
                    }
                }
                Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
                Err(_) => break,
            }
        }
    });
    rx
}

fn spawn_stdout_writer() -> (mpsc::Sender<Vec<u8>>, oneshot::Receiver<Result<(), String>>) {
    let (tx, mut rx) = mpsc::channel::<Vec<u8>>(STDIO_QUEUE_CAP);
    let (done_tx, done_rx) = oneshot::channel();
    std::thread::spawn(move || {
        let mut stdout = io::stdout().lock();
        let mut res: Result<(), String> = Ok(());
        while let Some(chunk) = rx.blocking_recv() {
            if let Err(e) = stdout.write_all(&chunk).and_then(|_| stdout.flush()) {
                res = Err(format!("stdout write failed: {e}"));
                break;
            }
        }
        if res.is_ok() {
            if let Err(e) = stdout.flush() {
                res = Err(format!("stdout flush failed: {e}"));
            }
        }
        let _ = done_tx.send(res);
    });
    (tx, done_rx)
}

async fn run_proxy_command_direct(host: &str, target_port: u16) -> Result<(), BridgeError> {
    let tcp = timeout(CONNECT_TIMEOUT, TcpStream::connect((host, target_port)))
        .await
        .map_err(|_| BridgeError::new("DIRECT_CONNECT_TIMEOUT", "timed out connecting to direct host"))?
        .map_err(|e| BridgeError::new("DIRECT_CONNECT_FAILED", format!("direct TCP connect failed: {e}")))?;
    let _ = tcp.set_nodelay(true);

    let (mut tcp_read, mut tcp_write) = tcp.into_split();
    let mut stdin_rx = spawn_stdin_reader();
    let (stdout_tx, stdout_done) = spawn_stdout_writer();
    let (stop_tx, mut stop_rx) = watch::channel(false);

    let stop_tx_up = stop_tx.clone();
    let upstream = tokio::spawn(async move {
        loop {
            tokio::select! {
                biased;
                _ = stop_rx.changed() => break,
                chunk = stdin_rx.recv() => {
                    match chunk {
                        Some(data) => {
                            if tcp_write.write_all(&data).await.is_err() {
                                let _ = stop_tx_up.send(true);
                                break;
                            }
                        }
                        None => {
                            // Propagate stdin EOF as TCP half-close so peer finishes flushing remaining response
                            let _ = tcp_write.shutdown().await;
                            break;
                        }
                    }
                }
            }
        }
    });

    let mut read_buf = vec![0u8; MAX_MUX_BODY_BYTES];
    let mut read_err: Option<String> = None;
    loop {
        match tcp_read.read(&mut read_buf).await {
            Ok(0) => break,
            Ok(n) => {
                if stdout_tx.send(read_buf[..n].to_vec()).await.is_err() {
                    break;
                }
            }
            Err(e) => {
                read_err = Some(format!("direct TCP read failed: {e}"));
                break;
            }
        }
    }

    let _ = stop_tx.send(true);
    drop(stdout_tx);
    let _ = stdout_done.await;
    let _ = timeout(Duration::from_millis(200), upstream).await;

    if let Some(err) = read_err {
        return Err(BridgeError::new("DIRECT_IO_ERROR", err));
    }
    Ok(())
}

async fn run_proxy_command_relay(
    host: &str,
    port: u16,
    sni: &str,
    cert_sha256: &str,
    target_port: u16,
    ticket: &str,
) -> Result<(), BridgeError> {
    let tls = connect_and_handshake_relay(host, port, sni, cert_sha256, ticket).await?;
    let (mut relay_read, mut relay_write) = tokio::io::split(tls);

    let (data_tx, mut data_rx) = mpsc::channel::<WireFrame>(OUTBOUND_QUEUE_CAP);
    let (ctrl_tx, mut ctrl_rx) = mpsc::channel::<WireFrame>(CTRL_QUEUE_CAP);
    let (cancel_tx, cancel_rx) = watch::channel(false);
    let (half_close_tx, mut half_close_rx) = watch::channel(false);
    let (data_drained_tx, data_drained_rx) = oneshot::channel::<()>();

    // Send MUX_OP_TCP_OPEN for stream_id = 1 immediately
    const STREAM_ID: u32 = 1;
    data_tx
        .send(encode_mux_wire_frame(
            FLAG_HIGH_PRIO,
            MUX_OP_TCP_OPEN,
            target_port,
            STREAM_ID,
            &[],
        ))
        .await
        .map_err(|_| BridgeError::new("INTERNAL_CHANNEL_CLOSED", "outbound channel closed"))?;

    let mut writer_cancel = cancel_rx.clone();
    let writer_cancel_tx = cancel_tx.clone();
    let relay_writer = tokio::spawn(async move {
        let mut ping_ticker = interval_at(
            Instant::now() + KEEPALIVE_PING_INTERVAL,
            KEEPALIVE_PING_INTERVAL,
        );
        let mut ctrl_open = true;
        let mut data_open = true;
        let mut drained_tx = Some(data_drained_tx);
        let mut write_failed = false;
        loop {
            tokio::select! {
                biased;
                maybe_ctrl = ctrl_rx.recv(), if ctrl_open => {
                    match maybe_ctrl {
                        Some(ctrl_frame) => {
                            if write_wire_frame(&mut relay_write, &ctrl_frame).await.is_err() {
                                write_failed = true;
                                let _ = writer_cancel_tx.send(true);
                                break;
                            }
                        }
                        None => ctrl_open = false,
                    }
                }
                maybe_data = data_rx.recv(), if data_open => {
                    match maybe_data {
                        Some(frame) => {
                            if write_wire_frame(&mut relay_write, &frame).await.is_err() {
                                write_failed = true;
                                let _ = writer_cancel_tx.send(true);
                                break;
                            }
                        }
                        None => {
                            // All queued outbound frames (including MUX_OP_TCP_CLOSE) are flushed onto the wire.
                            // Keep the TLS write half open until cancel so remote relay does not tear down the downlink.
                            data_open = false;
                            if let Some(tx) = drained_tx.take() {
                                let _ = tx.send(());
                            }
                        }
                    }
                }
                _ = ping_ticker.tick() => {
                    let ping = WireFrame {
                        flags: FLAG_PING,
                        payload: b"ka".to_vec(),
                    };
                    if write_wire_frame(&mut relay_write, &ping).await.is_err() {
                        write_failed = true;
                        let _ = writer_cancel_tx.send(true);
                        break;
                    }
                }
                _ = writer_cancel.changed() => {
                    let _ = timeout(Duration::from_secs(1), relay_write.shutdown()).await;
                    break;
                }
            }
        }
        write_failed
    });

    let mut stdin_rx = spawn_stdin_reader();
    let (stdout_tx, stdout_done) = spawn_stdout_writer();

    enum StdinExit {
        EofSentClose,
        Cancelled,
        WriteClosed,
    }

    let mut stdin_cancel = cancel_rx.clone();
    let stdin_data_tx = data_tx;
    let stdin_task = tokio::spawn(async move {
        let exit = loop {
            tokio::select! {
                biased;
                _ = stdin_cancel.changed() => break StdinExit::Cancelled,
                maybe_chunk = stdin_rx.recv() => {
                    match maybe_chunk {
                        Some(chunk) => {
                            let mut write_failed = false;
                            for slice in chunk.chunks(MAX_MUX_BODY_BYTES) {
                                let frame = encode_mux_wire_frame(
                                    FLAG_HIGH_PRIO,
                                    MUX_OP_TCP_DATA,
                                    target_port,
                                    STREAM_ID,
                                    slice,
                                );
                                if stdin_data_tx.send(frame).await.is_err() {
                                    write_failed = true;
                                    break;
                                }
                            }
                            if write_failed {
                                break StdinExit::WriteClosed;
                            }
                        }
                        None => {
                            // stdin EOF -> send MUX_OP_TCP_CLOSE and drop sender so writer flushes it
                            let close_frame = encode_mux_wire_frame(
                                FLAG_HIGH_PRIO,
                                MUX_OP_TCP_CLOSE,
                                target_port,
                                STREAM_ID,
                                &[],
                            );
                            let _ = stdin_data_tx.send(close_frame).await;
                            break StdinExit::EofSentClose;
                        }
                    }
                }
            }
        };
        drop(stdin_data_tx);
        exit
    });

    let mut reader_cancel = cancel_rx.clone();
    let reader_ctrl_tx = ctrl_tx;
    let reader_cancel_tx = cancel_tx.clone();
    let relay_reader = tokio::spawn(async move {
        let mut clean_remote_close = false;
        let mut reader_err: Option<String> = None;
        let mut grace_deadline: Option<Instant> = None;
        loop {
            match read_wire_frame_grace(
                &mut relay_read,
                &mut reader_cancel,
                &mut half_close_rx,
                &mut grace_deadline,
                STREAM_CLOSE_GRACE,
            )
            .await
            {
                Ok(Some(frame)) => match frame.flags {
                    FLAG_PING => {
                        if frame.payload.len() <= MAX_PING_PAYLOAD_BYTES {
                            let _ = reader_ctrl_tx.try_send(WireFrame {
                                flags: FLAG_PONG,
                                payload: frame.payload,
                            });
                        }
                    }
                    FLAG_PONG => {}
                    _ => {
                        if let Some(mux) = decode_mux_payload(&frame.payload) {
                            if mux.stream_id != STREAM_ID {
                                continue;
                            }
                            match mux.op {
                                MUX_OP_TCP_DATA => {
                                    if !mux.body.is_empty() {
                                        if stdout_tx.send(mux.body).await.is_err() {
                                            break;
                                        }
                                        if grace_deadline.is_some() || *half_close_rx.borrow() {
                                            grace_deadline = Some(Instant::now() + STREAM_CLOSE_GRACE);
                                        }
                                    }
                                }
                                MUX_OP_TCP_CLOSE => {
                                    clean_remote_close = true;
                                    break;
                                }
                                _ => {}
                            }
                        }
                    }
                },
                Ok(None) => break,
                Err(e) => {
                    reader_err = Some(e);
                    break;
                }
            }
        }
        drop(stdout_tx);
        let _ = reader_cancel_tx.send(true);
        (clean_remote_close, reader_err)
    });

    tokio::pin!(stdin_task);
    tokio::pin!(relay_reader);

    let finish_with_reader = |reader_err: Option<String>,
                              stdout_res: Result<
        Result<Result<(), String>, oneshot::error::RecvError>,
        tokio::time::error::Elapsed,
    >|
     -> Result<(), BridgeError> {
        if let Some(err) = reader_err {
            return Err(BridgeError::new("RELAY_READ_ERROR", err));
        }
        match stdout_res {
            Ok(Ok(Ok(()))) => Ok(()),
            Ok(Ok(Err(e))) => Err(BridgeError::new("STDOUT_WRITE_FAILED", e)),
            Ok(Err(_)) => Err(BridgeError::new(
                "STDOUT_WRITE_FAILED",
                "stdout writer thread terminated unexpectedly",
            )),
            Err(_) => Err(BridgeError::new(
                "STDOUT_WRITE_FAILED",
                "timed out waiting for stdout flush",
            )),
        }
    };

    let outcome: Result<(), BridgeError> = tokio::select! {
        biased;
        reader_res = &mut relay_reader => {
            let (_clean_remote_close, reader_err) = reader_res.unwrap_or((false, Some("reader task panicked".to_string())));
            // Ensure stdout flushes all received bytes before exiting
            let stdout_res = timeout(Duration::from_secs(5), stdout_done).await;
            let _ = cancel_tx.send(true);
            let _ = timeout(Duration::from_millis(500), relay_writer).await;
            let _ = timeout(Duration::from_millis(200), stdin_task).await;
            finish_with_reader(reader_err, stdout_res)
        }
        stdin_res = &mut stdin_task => {
            match stdin_res.unwrap_or(StdinExit::WriteClosed) {
                StdinExit::EofSentClose => {
                    // Wait for relay_writer to flush MUX_OP_TCP_CLOSE onto the TLS wire without closing TLS
                    match timeout(FRAME_WRITE_TIMEOUT, data_drained_rx).await {
                        Ok(Ok(())) => {
                            // Preserve half-close semantics: wait for remote MUX_OP_TCP_CLOSE, natural close,
                            // or STREAM_CLOSE_GRACE of inactivity (sliding while remote data keeps arriving).
                            let _ = half_close_tx.send(true);
                            let (_clean_remote_close, reader_err) = match relay_reader.await {
                                Ok(pair) => pair,
                                Err(_) => (false, Some("reader task panicked".to_string())),
                            };
                            let stdout_res = timeout(Duration::from_secs(5), stdout_done).await;
                            let _ = cancel_tx.send(true);
                            let _ = timeout(Duration::from_millis(500), relay_writer).await;
                            finish_with_reader(reader_err, stdout_res)
                        }
                        Ok(Err(_)) => {
                            // Writer exited before draining (either remote already closed or write error)
                            let _ = half_close_tx.send(true);
                            let (clean_remote_close, reader_err) =
                                match timeout(Duration::from_secs(3), relay_reader).await {
                                    Ok(Ok(pair)) => pair,
                                    _ => (false, None),
                                };
                            let stdout_res = timeout(Duration::from_secs(5), stdout_done).await;
                            let _ = cancel_tx.send(true);
                            let writer_failed =
                                matches!(timeout(Duration::from_millis(500), relay_writer).await, Ok(Ok(true)));
                            if writer_failed && !clean_remote_close && reader_err.is_none() {
                                Err(BridgeError::new(
                                    "RELAY_WRITE_FAILED",
                                    "relay write failed before flushing MUX_OP_TCP_CLOSE",
                                ))
                            } else {
                                finish_with_reader(reader_err, stdout_res)
                            }
                        }
                        Err(_) => {
                            let _ = cancel_tx.send(true);
                            let _ = timeout(Duration::from_millis(500), relay_reader).await;
                            let _ = timeout(Duration::from_secs(1), stdout_done).await;
                            let _ = timeout(Duration::from_millis(500), relay_writer).await;
                            Err(BridgeError::new(
                                "RELAY_WRITE_TIMEOUT",
                                "timed out flushing MUX_OP_TCP_CLOSE after stdin EOF",
                            ))
                        }
                    }
                }
                StdinExit::Cancelled => {
                    // Cancelled by relay_reader (e.g. remote MUX_OP_TCP_CLOSE) or relay_writer; await reader & stdout flush
                    let (_clean_remote_close, reader_err) = match timeout(Duration::from_secs(3), relay_reader).await {
                        Ok(Ok(pair)) => pair,
                        _ => (false, Some("relay reader did not finish after cancel".to_string())),
                    };
                    let stdout_res = timeout(Duration::from_secs(5), stdout_done).await;
                    let _ = timeout(Duration::from_millis(500), relay_writer).await;
                    finish_with_reader(reader_err, stdout_res)
                }
                StdinExit::WriteClosed => {
                    let _ = cancel_tx.send(true);
                    let _ = timeout(Duration::from_secs(1), relay_writer).await;
                    let _ = timeout(Duration::from_millis(500), relay_reader).await;
                    let _ = timeout(Duration::from_secs(1), stdout_done).await;
                    Err(BridgeError::new("RELAY_WRITE_FAILED", "relay connection closed while sending stdin"))
                }
            }
        }
    };

    outcome
}

fn emit_listening_json(addr: SocketAddr, mode: &str) -> Result<(), BridgeError> {
    let line = serde_json::json!({
        "event": "listening",
        "listen": addr.to_string(),
        "mode": mode,
    });
    let mut stdout = io::stdout().lock();
    writeln!(stdout, "{line}")
        .and_then(|_| stdout.flush())
        .map_err(|e| BridgeError::new("STDOUT_WRITE_FAILED", format!("failed to emit listening event: {e}")))
}

async fn run_tcp_listen_direct(
    listen: SocketAddr,
    host: String,
    target_port: u16,
    idle_timeout: Duration,
    max_streams: usize,
) -> Result<(), BridgeError> {
    let listener = TcpListener::bind(listen)
        .await
        .map_err(|e| BridgeError::new("LISTEN_BIND_FAILED", format!("failed to bind '{listen}': {e}")))?;
    let local_addr = listener
        .local_addr()
        .map_err(|e| BridgeError::new("LISTEN_ADDR_FAILED", e.to_string()))?;

    emit_listening_json(local_addr, "direct")?;

    let stream_sem = Arc::new(Semaphore::new(max_streams));
    let active_streams = Arc::new(AtomicUsize::new(0));
    let idle_notify = Arc::new(Notify::new());
    let mut idle_deadline: Option<Instant> = Some(Instant::now() + idle_timeout);

    let shutdown = shutdown_signal();
    tokio::pin!(shutdown);

    loop {
        let idle_sleep = async {
            match idle_deadline {
                Some(dl) => sleep_until(dl).await,
                None => std::future::pending::<()>().await,
            }
        };

        tokio::select! {
            _ = &mut shutdown => break,
            _ = idle_sleep => {
                if active_streams.load(Ordering::Acquire) == 0 {
                    break;
                }
                idle_deadline = None;
            }
            _ = idle_notify.notified() => {
                if active_streams.load(Ordering::Acquire) == 0 {
                    idle_deadline = Some(Instant::now() + idle_timeout);
                } else {
                    idle_deadline = None;
                }
            }
            accepted = listener.accept() => {
                let (mut local_sock, _peer) = match accepted {
                    Ok(pair) => pair,
                    Err(_) => {
                        tokio::time::sleep(Duration::from_millis(50)).await;
                        continue;
                    }
                };
                let permit = match stream_sem.clone().try_acquire_owned() {
                    Ok(p) => p,
                    Err(_) => {
                        drop(local_sock);
                        continue;
                    }
                };
                let _ = local_sock.set_nodelay(true);
                active_streams.fetch_add(1, Ordering::AcqRel);
                idle_deadline = None;

                let h = host.clone();
                let active_c = active_streams.clone();
                let notify_c = idle_notify.clone();
                tokio::spawn(async move {
                    if let Ok(Ok(mut remote_sock)) =
                        timeout(CONNECT_TIMEOUT, TcpStream::connect((h.as_str(), target_port))).await
                    {
                        let _ = remote_sock.set_nodelay(true);
                        let _ = tokio::io::copy_bidirectional(&mut local_sock, &mut remote_sock).await;
                    }
                    drop(local_sock);
                    drop(permit);
                    if active_c.fetch_sub(1, Ordering::AcqRel) == 1 {
                        notify_c.notify_one();
                    }
                });
            }
        }
    }

    Ok(())
}

#[allow(clippy::too_many_arguments)]
async fn run_tcp_listen_relay(
    listen: SocketAddr,
    host: &str,
    port: u16,
    sni: &str,
    cert_sha256: &str,
    target_port: u16,
    ticket: &str,
    idle_timeout: Duration,
    max_streams: usize,
) -> Result<(), BridgeError> {
    // Establish pinned TLS + CRMT1\0 handshake BEFORE exposing the local listener
    let tls = connect_and_handshake_relay(host, port, sni, cert_sha256, ticket).await?;
    let listener = TcpListener::bind(listen)
        .await
        .map_err(|e| BridgeError::new("LISTEN_BIND_FAILED", format!("failed to bind '{listen}': {e}")))?;
    let local_addr = listener
        .local_addr()
        .map_err(|e| BridgeError::new("LISTEN_ADDR_FAILED", e.to_string()))?;

    emit_listening_json(local_addr, "relay")?;

    let (mut relay_read, mut relay_write) = tokio::io::split(tls);
    let (data_tx, mut data_rx) = mpsc::channel::<WireFrame>(OUTBOUND_QUEUE_CAP);
    let (ctrl_tx, mut ctrl_rx) = mpsc::channel::<WireFrame>(CTRL_QUEUE_CAP);
    let (cancel_tx, cancel_rx) = watch::channel(false);

    let streams: Arc<Mutex<HashMap<u32, mpsc::Sender<Vec<u8>>>>> =
        Arc::new(Mutex::new(HashMap::new()));
    let next_stream_id = Arc::new(AtomicU32::new(1));
    let stream_sem = Arc::new(Semaphore::new(max_streams));
    let active_streams = Arc::new(AtomicUsize::new(0));
    let idle_notify = Arc::new(Notify::new());

    // Writer task: serializes outbound data frames + prioritized PONG/PING frames
    let mut writer_cancel = cancel_rx.clone();
    let writer_cancel_tx = cancel_tx.clone();
    let relay_writer = tokio::spawn(async move {
        let mut ping_ticker = interval_at(
            Instant::now() + KEEPALIVE_PING_INTERVAL,
            KEEPALIVE_PING_INTERVAL,
        );
        let mut ctrl_open = true;
        loop {
            tokio::select! {
                biased;
                maybe_ctrl = ctrl_rx.recv(), if ctrl_open => {
                    match maybe_ctrl {
                        Some(ctrl_frame) => {
                            if write_wire_frame(&mut relay_write, &ctrl_frame).await.is_err() {
                                let _ = writer_cancel_tx.send(true);
                                break;
                            }
                        }
                        None => ctrl_open = false,
                    }
                }
                maybe_data = data_rx.recv() => {
                    match maybe_data {
                        Some(frame) => {
                            if write_wire_frame(&mut relay_write, &frame).await.is_err() {
                                let _ = writer_cancel_tx.send(true);
                                break;
                            }
                        }
                        None => {
                            let _ = timeout(Duration::from_secs(1), relay_write.shutdown()).await;
                            break;
                        }
                    }
                }
                _ = ping_ticker.tick() => {
                    let ping = WireFrame {
                        flags: FLAG_PING,
                        payload: b"ka".to_vec(),
                    };
                    if write_wire_frame(&mut relay_write, &ping).await.is_err() {
                        let _ = writer_cancel_tx.send(true);
                        break;
                    }
                }
                _ = writer_cancel.changed() => {
                    let _ = timeout(Duration::from_secs(1), relay_write.shutdown()).await;
                    break;
                }
            }
        }
    });

    // Reader task: demultiplexes incoming frames to active local TCP streams
    let mut reader_cancel = cancel_rx.clone();
    let reader_cancel_tx = cancel_tx.clone();
    let reader_ctrl_tx = ctrl_tx;
    let reader_streams = streams.clone();
    let relay_reader = tokio::spawn(async move {
        loop {
            match read_wire_frame(&mut relay_read, &mut reader_cancel).await {
                Ok(Some(frame)) => match frame.flags {
                    FLAG_PING => {
                        if frame.payload.len() <= MAX_PING_PAYLOAD_BYTES {
                            let _ = reader_ctrl_tx.try_send(WireFrame {
                                flags: FLAG_PONG,
                                payload: frame.payload,
                            });
                        }
                    }
                    FLAG_PONG => {}
                    _ => {
                        if let Some(mux) = decode_mux_payload(&frame.payload) {
                            match mux.op {
                                MUX_OP_TCP_DATA => {
                                    if mux.body.is_empty() {
                                        continue;
                                    }
                                    let maybe_tx = {
                                        let g = reader_streams.lock().unwrap();
                                        g.get(&mux.stream_id).cloned()
                                    };
                                    if let Some(tx) = maybe_tx {
                                        let send_res = tokio::select! {
                                            biased;
                                            _ = reader_cancel.changed() => break,
                                            res = timeout(STREAM_BACKPRESSURE_TIMEOUT, tx.send(mux.body)) => res,
                                        };
                                        match send_res {
                                            Ok(Ok(())) => {}
                                            _ => {
                                                // Stream closed locally or stalled past backpressure timeout
                                                let removed = {
                                                    let mut g = reader_streams.lock().unwrap();
                                                    g.remove(&mux.stream_id).is_some()
                                                };
                                                if removed {
                                                    // Route MUX_OP_TCP_CLOSE through high-priority ctrl_tx with timeout
                                                    // so backpressured data_tx never silently drops close notifications.
                                                    let _ = reader_ctrl_tx
                                                        .send_timeout(
                                                            encode_mux_wire_frame(
                                                                FLAG_HIGH_PRIO,
                                                                MUX_OP_TCP_CLOSE,
                                                                target_port,
                                                                mux.stream_id,
                                                                &[],
                                                            ),
                                                            CTRL_CLOSE_SEND_TIMEOUT,
                                                        )
                                                        .await;
                                                }
                                            }
                                        }
                                    }
                                }
                                MUX_OP_TCP_CLOSE => {
                                    let mut g = reader_streams.lock().unwrap();
                                    let _ = g.remove(&mux.stream_id);
                                }
                                _ => {}
                            }
                        }
                    }
                },
                Ok(None) | Err(_) => break,
            }
        }
        // Tear down all local stream channels when relay closes
        {
            let mut g = reader_streams.lock().unwrap();
            g.clear();
        }
        let _ = reader_cancel_tx.send(true);
    });

    let mut idle_deadline: Option<Instant> = Some(Instant::now() + idle_timeout);
    let mut main_cancel = cancel_rx.clone();
    let shutdown = shutdown_signal();
    tokio::pin!(shutdown);

    loop {
        let idle_sleep = async {
            match idle_deadline {
                Some(dl) => sleep_until(dl).await,
                None => std::future::pending::<()>().await,
            }
        };

        tokio::select! {
            _ = &mut shutdown => break,
            _ = main_cancel.changed() => break,
            _ = idle_sleep => {
                if active_streams.load(Ordering::Acquire) == 0 {
                    break;
                }
                idle_deadline = None;
            }
            _ = idle_notify.notified() => {
                if active_streams.load(Ordering::Acquire) == 0 {
                    idle_deadline = Some(Instant::now() + idle_timeout);
                } else {
                    idle_deadline = None;
                }
            }
            accepted = listener.accept() => {
                let (local_sock, _peer) = match accepted {
                    Ok(pair) => pair,
                    Err(_) => {
                        tokio::time::sleep(Duration::from_millis(50)).await;
                        continue;
                    }
                };
                let permit = match stream_sem.clone().try_acquire_owned() {
                    Ok(p) => p,
                    Err(_) => {
                        drop(local_sock);
                        continue;
                    }
                };
                let _ = local_sock.set_nodelay(true);

                // Allocate unique non-zero stream_id and register receiver BEFORE sending TCP_OPEN
                let (down_tx, mut down_rx) = mpsc::channel::<Vec<u8>>(PER_STREAM_QUEUE_CAP);
                let stream_id = {
                    let mut g = streams.lock().unwrap();
                    let mut id;
                    loop {
                        id = next_stream_id.fetch_add(1, Ordering::Relaxed);
                        if id == 0 {
                            continue;
                        }
                        if !g.contains_key(&id) {
                            break;
                        }
                    }
                    g.insert(id, down_tx);
                    id
                };

                if data_tx
                    .send(encode_mux_wire_frame(
                        FLAG_HIGH_PRIO,
                        MUX_OP_TCP_OPEN,
                        target_port,
                        stream_id,
                        &[],
                    ))
                    .await
                    .is_err()
                {
                    let mut g = streams.lock().unwrap();
                    g.remove(&stream_id);
                    drop(permit);
                    break;
                }

                active_streams.fetch_add(1, Ordering::AcqRel);
                idle_deadline = None;

                let (mut local_read, mut local_write) = local_sock.into_split();
                let out_tx = data_tx.clone();
                let streams_c = streams.clone();
                let active_c = active_streams.clone();
                let notify_c = idle_notify.clone();
                let mut stream_cancel = cancel_rx.clone();

                tokio::spawn(async move {
                    let (down_done_tx, mut down_done_rx) = watch::channel(false);
                    let down_task = tokio::spawn(async move {
                        while let Some(chunk) = down_rx.recv().await {
                            if local_write.write_all(&chunk).await.is_err() {
                                break;
                            }
                        }
                        let _ = local_write.shutdown().await;
                        let _ = down_done_tx.send(true);
                    });

                    let mut read_buf = vec![0u8; MAX_MUX_BODY_BYTES];
                    loop {
                        tokio::select! {
                            biased;
                            _ = stream_cancel.changed() => break,
                            _ = down_done_rx.changed() => {
                                // Remote closed the stream; wait briefly for local peer to finish or drop
                                let _ = timeout(STREAM_CLOSE_GRACE, async {
                                    let mut drain = [0u8; 256];
                                    while let Ok(n) = local_read.read(&mut drain).await {
                                        if n == 0 {
                                            break;
                                        }
                                    }
                                }).await;
                                break;
                            }
                            res = local_read.read(&mut read_buf) => {
                                match res {
                                    Ok(0) | Err(_) => break,
                                    Ok(n) => {
                                        let mut failed = false;
                                        for slice in read_buf[..n].chunks(MAX_MUX_BODY_BYTES) {
                                            let frame = encode_mux_wire_frame(
                                                FLAG_HIGH_PRIO,
                                                MUX_OP_TCP_DATA,
                                                target_port,
                                                stream_id,
                                                slice,
                                            );
                                            if out_tx.send(frame).await.is_err() {
                                                failed = true;
                                                break;
                                            }
                                        }
                                        if failed {
                                            break;
                                        }
                                    }
                                }
                            }
                        }
                    }

                    let removed = {
                        let mut g = streams_c.lock().unwrap();
                        g.remove(&stream_id).is_some()
                    };
                    if removed {
                        let _ = out_tx
                            .send(encode_mux_wire_frame(
                                FLAG_HIGH_PRIO,
                                MUX_OP_TCP_CLOSE,
                                target_port,
                                stream_id,
                                &[],
                            ))
                            .await;
                    }

                    let _ = timeout(STREAM_CLOSE_GRACE, down_task).await;
                    drop(permit);
                    if active_c.fetch_sub(1, Ordering::AcqRel) == 1 {
                        notify_c.notify_one();
                    }
                });
            }
        }
    }

    let _ = cancel_tx.send(true);
    {
        let mut g = streams.lock().unwrap();
        g.clear();
    }
    drop(data_tx);
    let _ = timeout(Duration::from_secs(1), relay_reader).await;
    let _ = timeout(Duration::from_secs(1), relay_writer).await;
    Ok(())
}

async fn shutdown_signal() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{signal, SignalKind};
        let mut sigterm =
            signal(SignalKind::terminate()).expect("failed to install SIGTERM handler");
        tokio::select! {
            _ = tokio::signal::ctrl_c() => {}
            _ = sigterm.recv() => {}
        }
    }

    #[cfg(not(unix))]
    {
        let _ = tokio::signal::ctrl_c().await;
    }
}

fn emit_error_json(code: &str, message: &str) {
    let err = serde_json::json!({
        "ok": false,
        "error_code": code,
        "error_message": message,
    });
    let _ = writeln!(io::stderr(), "{err}");
}

fn main() {
    let config = match parse_args(std::env::args()) {
        Ok(ParseOutcome::Run(cfg)) => cfg,
        Ok(ParseOutcome::ExitOk(msg)) => {
            println!("{msg}");
            process::exit(0);
        }
        Err(err) => {
            emit_error_json(err.code, &err.message);
            process::exit(err.exit_code);
        }
    };

    let rt = match tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()
    {
        Ok(r) => r,
        Err(e) => {
            emit_error_json("RUNTIME_INIT_FAILED", &format!("failed to start tokio runtime: {e}"));
            process::exit(1);
        }
    };

    let result = rt.block_on(async move {
        match (config.mode, config.transport) {
            (RunMode::ProxyCommand, TransportConfig::Direct { host, target_port }) => {
                run_proxy_command_direct(&host, target_port).await
            }
            (
                RunMode::ProxyCommand,
                TransportConfig::Relay {
                    host,
                    port,
                    sni,
                    cert_sha256,
                    target_port,
                    ticket,
                },
            ) => {
                run_proxy_command_relay(&host, port, &sni, &cert_sha256, target_port, &ticket).await
            }
            (RunMode::TcpListen, TransportConfig::Direct { host, target_port }) => {
                run_tcp_listen_direct(
                    config.listen,
                    host,
                    target_port,
                    Duration::from_secs(config.idle_timeout_sec),
                    config.max_streams,
                )
                .await
            }
            (
                RunMode::TcpListen,
                TransportConfig::Relay {
                    host,
                    port,
                    sni,
                    cert_sha256,
                    target_port,
                    ticket,
                },
            ) => {
                run_tcp_listen_relay(
                    config.listen,
                    &host,
                    port,
                    &sni,
                    &cert_sha256,
                    target_port,
                    &ticket,
                    Duration::from_secs(config.idle_timeout_sec),
                    config.max_streams,
                )
                .await
            }
        }
    });

    // Exit immediately without waiting on detached blocking stdin reader thread in proxy-command mode
    match result {
        Ok(()) => process::exit(0),
        Err(err) => {
            emit_error_json(err.code, &err.message);
            process::exit(err.exit_code);
        }
    }
}
