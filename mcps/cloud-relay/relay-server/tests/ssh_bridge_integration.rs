use std::collections::HashMap;
use std::fs;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::SocketAddr;
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use hmac::{Hmac, Mac};
use rustls_pki_types::ServerName;
use sha2::Sha256;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{mpsc, oneshot, watch};
use tokio::time::timeout;
use tokio_rustls::TlsConnector;

use cat_relay_server::crypto::random_hex;
use cat_relay_server::remote_relay::{
    RemoteRelayConfig, RemoteRelayServer, TicketPayload, FLAG_HIGH_PRIO, FLAG_PING, FLAG_PONG,
    MAX_DATA_FRAME_BYTES, REMOTE_WIRE_MAGIC,
};
use cat_relay_server::tls_cert::build_pinned_tls_client_config;

type HmacSha256 = Hmac<Sha256>;

const TICKET_SECRET: &str = "ssh-bridge-integration-secret-32-bytes";
const TEST_SNI: &str = "catremote-v1.internal";
const MUX_HEADER_BYTES: usize = 8;
const MAX_MUX_BODY_BYTES: usize = MAX_DATA_FRAME_BYTES - MUX_HEADER_BYTES;
const MUX_OP_TCP_OPEN: u8 = 0x01;
const MUX_OP_TCP_DATA: u8 = 0x02;
const MUX_OP_TCP_CLOSE: u8 = 0x03;

struct TempDirGuard(PathBuf);

impl TempDirGuard {
    fn new(tag: &str) -> Self {
        let p = std::env::temp_dir().join(format!("cat-ssh-bridge-it-{tag}-{}", random_hex(6)));
        fs::create_dir_all(&p).unwrap();
        Self(p)
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn now_unix_sec() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_secs() as i64
}

fn sign_ticket(secret: &str, sid: &str, role: &str) -> String {
    let now = now_unix_sec();
    let payload = TicketPayload {
        sid: sid.to_string(),
        role: Some(role.to_string()),
        dev: "dev_it_test".to_string(),
        m: "test_machine".to_string(),
        iat: Some(now - 5),
        exp: now + 120,
        mode: "ssh".to_string(),
        cap_kbps: Some(20_000),
    };
    let body_b64 = URL_SAFE_NO_PAD.encode(serde_json::to_vec(&payload).unwrap());
    let mut mac = HmacSha256::new_from_slice(secret.as_bytes()).unwrap();
    mac.update(b"CRMT-TICKET-V1|");
    mac.update(body_b64.as_bytes());
    let sig_b64 = URL_SAFE_NO_PAD.encode(mac.finalize().into_bytes());
    format!("{body_b64}.{sig_b64}")
}

struct TestRemoteRelay {
    addr: SocketAddr,
    cert_sha256: String,
    shutdown_tx: Option<oneshot::Sender<()>>,
    join: Option<tokio::task::JoinHandle<Result<(), String>>>,
    _dir: TempDirGuard,
}

impl TestRemoteRelay {
    async fn start(tag: &str) -> Self {
        let dir = TempDirGuard::new(tag);
        let cfg = RemoteRelayConfig {
            listen: "127.0.0.1:0".to_string(),
            data_dir: dir.0.clone(),
            ticket_secret: TICKET_SECRET.to_string(),
            sni: TEST_SNI.to_string(),
            node_id: format!("relay-{tag}"),
            max_sessions: 8,
            idle_timeout_sec: 60,
            worker_threads: 2,
            print_fingerprint: false,
        };
        let srv = RemoteRelayServer::bind(cfg).await.unwrap();
        let addr = srv.local_addr();
        let cert_sha256 = srv.cert_sha256().to_string();
        let (tx, rx) = oneshot::channel();
        let join = tokio::spawn(async move {
            srv.run_until(async move {
                let _ = rx.await;
            })
            .await
        });
        Self {
            addr,
            cert_sha256,
            shutdown_tx: Some(tx),
            join: Some(join),
            _dir: dir,
        }
    }

    async fn stop(mut self) {
        if let Some(tx) = self.shutdown_tx.take() {
            let _ = tx.send(());
        }
        if let Some(j) = self.join.take() {
            let _ = timeout(Duration::from_secs(5), j).await;
        }
    }
}

/// Spawns a local loopback TCP Echo server simulating `sshd:22`.
async fn start_echo_server() -> (SocketAddr, watch::Sender<bool>, tokio::task::JoinHandle<()>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let (stop_tx, mut stop_rx) = watch::channel(false);
    let handle = tokio::spawn(async move {
        loop {
            tokio::select! {
                _ = stop_rx.changed() => break,
                accepted = listener.accept() => {
                    let (mut sock, _) = match accepted {
                        Ok(pair) => pair,
                        Err(_) => break,
                    };
                    let _ = sock.set_nodelay(true);
                    tokio::spawn(async move {
                        let mut buf = vec![0u8; 32 * 1024];
                        loop {
                            match sock.read(&mut buf).await {
                                Ok(0) | Err(_) => break,
                                Ok(n) => {
                                    if sock.write_all(&buf[..n]).await.is_err() {
                                        break;
                                    }
                                }
                            }
                        }
                        let _ = sock.shutdown().await;
                    });
                }
            }
        }
    });
    (addr, stop_tx, handle)
}

/// Spawns a one-shot server that writes a fixed payload and immediately closes (tests remote MUX_OP_TCP_CLOSE).
async fn start_banner_and_close_server(
    banner: Vec<u8>,
) -> (SocketAddr, watch::Sender<bool>, tokio::task::JoinHandle<()>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let (stop_tx, mut stop_rx) = watch::channel(false);
    let handle = tokio::spawn(async move {
        loop {
            tokio::select! {
                _ = stop_rx.changed() => break,
                accepted = listener.accept() => {
                    let (mut sock, _) = match accepted {
                        Ok(pair) => pair,
                        Err(_) => break,
                    };
                    let _ = sock.set_nodelay(true);
                    let payload = banner.clone();
                    tokio::spawn(async move {
                        let _ = sock.write_all(&payload).await;
                        let _ = sock.shutdown().await;
                    });
                }
            }
        }
    });
    (addr, stop_tx, handle)
}

fn encode_mux_frame(flags: u8, op: u8, target_port: u16, stream_id: u32, body: &[u8]) -> Vec<u8> {
    let payload_len = MUX_HEADER_BYTES + body.len();
    let mut out = Vec::with_capacity(5 + payload_len);
    out.push(flags);
    out.extend_from_slice(&(payload_len as u32).to_be_bytes());
    out.push(op);
    out.push(0u8);
    out.extend_from_slice(&target_port.to_be_bytes());
    out.extend_from_slice(&stream_id.to_be_bytes());
    out.extend_from_slice(body);
    out
}

fn encode_raw_frame(flags: u8, payload: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(5 + payload.len());
    out.push(flags);
    out.extend_from_slice(&(payload.len() as u32).to_be_bytes());
    out.extend_from_slice(payload);
    out
}

/// Simulated host-side `CRMT1\0` peer connecting to `cat-remote-relay` and forwarding allowed local TCP ports.
fn spawn_mock_host_tunnel(
    relay_addr: SocketAddr,
    cert_sha256: String,
    host_ticket: String,
    allowed_port: u16,
) -> (watch::Sender<bool>, tokio::task::JoinHandle<()>) {
    let (stop_tx, mut stop_rx) = watch::channel(false);
    let handle = tokio::spawn(async move {
        let tls_cfg = build_pinned_tls_client_config(&cert_sha256).unwrap();
        let tcp = TcpStream::connect(relay_addr).await.unwrap();
        let _ = tcp.set_nodelay(true);
        let sni = ServerName::try_from(TEST_SNI.to_string()).unwrap();
        let mut tls = TlsConnector::from(tls_cfg).connect(sni, tcp).await.unwrap();

        let req_json = serde_json::json!({
            "role": "host",
            "ticket": host_ticket,
        });
        let req_bytes = serde_json::to_vec(&req_json).unwrap();
        tls.write_all(REMOTE_WIRE_MAGIC).await.unwrap();
        tls.write_all(&(req_bytes.len() as u32).to_be_bytes())
            .await
            .unwrap();
        tls.write_all(&req_bytes).await.unwrap();
        tls.flush().await.unwrap();

        let mut len_buf = [0u8; 4];
        tls.read_exact(&mut len_buf).await.unwrap();
        let reply_len = u32::from_be_bytes(len_buf) as usize;
        let mut reply_buf = vec![0u8; reply_len];
        tls.read_exact(&mut reply_buf).await.unwrap();
        let reply: serde_json::Value = serde_json::from_slice(&reply_buf).unwrap();
        assert_eq!(reply["ok"], true, "host handshake failed: {reply}");
        assert_eq!(reply["paired"], true, "host pairing failed: {reply}");

        let (mut r, mut w) = tokio::io::split(tls);
        let (out_tx, mut out_rx) = mpsc::channel::<Vec<u8>>(256);
        let mut writer_stop = stop_rx.clone();
        let writer_task = tokio::spawn(async move {
            loop {
                tokio::select! {
                    biased;
                    _ = writer_stop.changed() => break,
                    maybe_buf = out_rx.recv() => {
                        match maybe_buf {
                            Some(buf) => {
                                if w.write_all(&buf).await.is_err() || w.flush().await.is_err() {
                                    break;
                                }
                            }
                            None => break,
                        }
                    }
                }
            }
            let _ = w.shutdown().await;
        });

        let streams: Arc<Mutex<HashMap<u32, mpsc::Sender<Vec<u8>>>>> =
            Arc::new(Mutex::new(HashMap::new()));

        loop {
            let mut hdr = [0u8; 5];
            let read_res = tokio::select! {
                biased;
                _ = stop_rx.changed() => break,
                res = r.read_exact(&mut hdr) => res,
            };
            if read_res.is_err() {
                break;
            }
            let flags = hdr[0];
            let len = u32::from_be_bytes([hdr[1], hdr[2], hdr[3], hdr[4]]) as usize;
            let mut payload = vec![0u8; len];
            if len > 0 && r.read_exact(&mut payload).await.is_err() {
                break;
            }

            if flags == FLAG_PING {
                let _ = out_tx.send(encode_raw_frame(FLAG_PONG, &payload)).await;
                continue;
            }
            if flags == FLAG_PONG || payload.len() < MUX_HEADER_BYTES {
                continue;
            }

            let op = payload[0];
            let target_port = u16::from_be_bytes([payload[2], payload[3]]);
            let stream_id = u32::from_be_bytes([payload[4], payload[5], payload[6], payload[7]]);
            let body = &payload[MUX_HEADER_BYTES..];

            match op {
                MUX_OP_TCP_OPEN => {
                    if target_port != allowed_port {
                        let _ = out_tx
                            .send(encode_mux_frame(
                                FLAG_HIGH_PRIO,
                                MUX_OP_TCP_CLOSE,
                                target_port,
                                stream_id,
                                &[],
                            ))
                            .await;
                        continue;
                    }
                    let (local_tx, mut local_rx) = mpsc::channel::<Vec<u8>>(64);
                    {
                        let mut g = streams.lock().unwrap();
                        g.insert(stream_id, local_tx);
                    }
                    let out_tx_c = out_tx.clone();
                    let streams_c = streams.clone();
                    tokio::spawn(async move {
                        let Ok(sock) = TcpStream::connect(("127.0.0.1", target_port)).await else {
                            let removed = {
                                let mut g = streams_c.lock().unwrap();
                                g.remove(&stream_id).is_some()
                            };
                            if removed {
                                let _ = out_tx_c
                                    .send(encode_mux_frame(
                                        FLAG_HIGH_PRIO,
                                        MUX_OP_TCP_CLOSE,
                                        target_port,
                                        stream_id,
                                        &[],
                                    ))
                                    .await;
                            }
                            return;
                        };
                        let _ = sock.set_nodelay(true);
                        let (mut lr, mut lw) = sock.into_split();

                        let write_local = tokio::spawn(async move {
                            while let Some(chunk) = local_rx.recv().await {
                                if lw.write_all(&chunk).await.is_err() {
                                    break;
                                }
                            }
                            let _ = lw.shutdown().await;
                        });

                        let mut buf = vec![0u8; MAX_MUX_BODY_BYTES];
                        loop {
                            match lr.read(&mut buf).await {
                                Ok(0) | Err(_) => break,
                                Ok(n) => {
                                    for slice in buf[..n].chunks(MAX_MUX_BODY_BYTES) {
                                        if out_tx_c
                                            .send(encode_mux_frame(
                                                FLAG_HIGH_PRIO,
                                                MUX_OP_TCP_DATA,
                                                target_port,
                                                stream_id,
                                                slice,
                                            ))
                                            .await
                                            .is_err()
                                        {
                                            break;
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
                            let _ = out_tx_c
                                .send(encode_mux_frame(
                                    FLAG_HIGH_PRIO,
                                    MUX_OP_TCP_CLOSE,
                                    target_port,
                                    stream_id,
                                    &[],
                                ))
                                .await;
                        }
                        let _ = write_local.await;
                    });
                }
                MUX_OP_TCP_DATA => {
                    let tx_opt = {
                        let g = streams.lock().unwrap();
                        g.get(&stream_id).cloned()
                    };
                    if let Some(tx) = tx_opt {
                        let _ = tx.send(body.to_vec()).await;
                    }
                }
                MUX_OP_TCP_CLOSE => {
                    let mut g = streams.lock().unwrap();
                    g.remove(&stream_id);
                }
                _ => {}
            }
        }

        {
            let mut g = streams.lock().unwrap();
            g.clear();
        }
        drop(out_tx);
        let _ = writer_task.await;
    });
    (stop_tx, handle)
}

fn make_mixed_payload(seed: u8, total_len: usize) -> Vec<u8> {
    let utf8_banner = "SSH-2.0-CatLink_猫猫隧道测试_🚀_UTF8!\n".as_bytes();
    let mut out = Vec::with_capacity(total_len);
    out.extend_from_slice(utf8_banner);
    let mut i: usize = 0;
    while out.len() < total_len {
        let b = ((i.wrapping_mul(31) ^ (seed as usize).wrapping_mul(17) ^ (i >> 8)) & 0xff) as u8;
        out.push(b);
        i += 1;
    }
    out.truncate(total_len);
    out
}

#[tokio::test]
async fn proxy_command_relay_roundtrip_large_binary_and_utf8_clean_exit() {
    let relay = TestRemoteRelay::start("proxy-rt").await;
    let (echo_addr, echo_stop, echo_handle) = start_echo_server().await;

    let sid = format!("rsess_ssh_proxy_{}", random_hex(6));
    let host_ticket = sign_ticket(TICKET_SECRET, &sid, "host");
    let client_ticket = sign_ticket(TICKET_SECRET, &sid, "client");

    let (host_stop, host_handle) = spawn_mock_host_tunnel(
        relay.addr,
        relay.cert_sha256.clone(),
        host_ticket,
        echo_addr.port(),
    );

    let payload = make_mixed_payload(0x42, 180 * 1024); // > 64 KiB -> forces multi-frame chunking
    let relay_port = relay.addr.port().to_string();
    let target_port = echo_addr.port().to_string();
    let cert_pin = relay.cert_sha256.clone();

    let res = tokio::task::spawn_blocking(move || {
        let mut child = Command::new(env!("CARGO_BIN_EXE_cat-ssh-bridge"))
            .args([
                "--mode",
                "proxy-command",
                "--relay-host",
                "127.0.0.1",
                "--relay-port",
                &relay_port,
                "--sni",
                TEST_SNI,
                "--cert-sha256",
                &cert_pin,
                "--target-port",
                &target_port,
            ])
            .env("CATLINK_REMOTE_TICKET", &client_ticket)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .expect("spawn cat-ssh-bridge");

        let mut child_stdin = child.stdin.take().unwrap();
        let mut child_stdout = child.stdout.take().unwrap();
        let mut child_stderr = child.stderr.take().unwrap();

        let send_bytes = payload.clone();
        let writer = std::thread::spawn(move || {
            child_stdin.write_all(&send_bytes).unwrap();
            child_stdin.flush().unwrap();
            child_stdin
        });

        let mut received = vec![0u8; payload.len()];
        child_stdout.read_exact(&mut received).unwrap();
        assert_eq!(received, payload, "proxy-command echoed bytes must match byte-for-byte");

        // Close stdin -> bridge must send MUX_OP_TCP_CLOSE and exit 0 cleanly
        let child_stdin = writer.join().unwrap();
        drop(child_stdin);

        let status = child.wait().expect("wait cat-ssh-bridge");
        let mut stderr_buf = String::new();
        let _ = child_stderr.read_to_string(&mut stderr_buf);
        assert!(
            status.success(),
            "cat-ssh-bridge should exit 0 on stdin EOF, got {:?}, stderr={stderr_buf}",
            status.code()
        );
    });

    timeout(Duration::from_secs(20), res)
        .await
        .expect("proxy-command roundtrip timed out")
        .unwrap();

    let _ = host_stop.send(true);
    let _ = echo_stop.send(true);
    let _ = timeout(Duration::from_secs(5), host_handle).await;
    let _ = timeout(Duration::from_secs(5), echo_handle).await;

    // Also verify remote-initiated MUX_OP_TCP_CLOSE flushes stdout and exits 0 even while stdin stays open!
    let banner = make_mixed_payload(0x99, 96 * 1024);
    let (banner_addr, banner_stop, banner_handle) = start_banner_and_close_server(banner.clone()).await;
    let sid2 = format!("rsess_ssh_close_{}", random_hex(6));
    let host_ticket2 = sign_ticket(TICKET_SECRET, &sid2, "host");
    let client_ticket2 = sign_ticket(TICKET_SECRET, &sid2, "client");
    let (host_stop2, host_handle2) = spawn_mock_host_tunnel(
        relay.addr,
        relay.cert_sha256.clone(),
        host_ticket2,
        banner_addr.port(),
    );

    let relay_port2 = relay.addr.port().to_string();
    let target_port2 = banner_addr.port().to_string();
    let cert_pin2 = relay.cert_sha256.clone();

    let res2 = tokio::task::spawn_blocking(move || {
        let mut child = Command::new(env!("CARGO_BIN_EXE_cat-ssh-bridge"))
            .args([
                "--mode",
                "proxy-command",
                "--relay-host",
                "127.0.0.1",
                "--relay-port",
                &relay_port2,
                "--sni",
                TEST_SNI,
                "--cert-sha256",
                &cert_pin2,
                "--target-port",
                &target_port2,
            ])
            .env("CATLINK_REMOTE_TICKET", &client_ticket2)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .expect("spawn cat-ssh-bridge for remote close test");

        // Keep child stdin deliberately OPEN so only remote MUX_OP_TCP_CLOSE triggers exit
        let _keep_stdin_open = child.stdin.take().unwrap();
        let mut child_stdout = child.stdout.take().unwrap();
        let mut child_stderr = child.stderr.take().unwrap();

        let mut received = Vec::new();
        child_stdout.read_to_end(&mut received).unwrap();
        assert_eq!(received, banner, "must flush all bytes before exit on remote MUX_OP_TCP_CLOSE");

        let status = child.wait().expect("wait cat-ssh-bridge");
        let mut stderr_buf = String::new();
        let _ = child_stderr.read_to_string(&mut stderr_buf);
        assert!(
            status.success(),
            "cat-ssh-bridge must exit 0 on remote MUX_OP_TCP_CLOSE, got {:?}, stderr={stderr_buf}",
            status.code()
        );
    });

    timeout(Duration::from_secs(20), res2)
        .await
        .expect("remote close proxy-command test timed out")
        .unwrap();

    let _ = host_stop2.send(true);
    let _ = banner_stop.send(true);
    let _ = timeout(Duration::from_secs(5), host_handle2).await;
    let _ = timeout(Duration::from_secs(5), banner_handle).await;
    relay.stop().await;
}

#[tokio::test]
async fn tcp_listen_relay_multiplexes_concurrent_streams_and_idle_exits() {
    let relay = TestRemoteRelay::start("tcp-listen").await;
    let (echo_addr, echo_stop, echo_handle) = start_echo_server().await;

    let sid = format!("rsess_ssh_mux_{}", random_hex(6));
    let host_ticket = sign_ticket(TICKET_SECRET, &sid, "host");
    let client_ticket = sign_ticket(TICKET_SECRET, &sid, "client");

    let ticket_dir = TempDirGuard::new("ticket-file");
    let ticket_path = ticket_dir.0.join("client.ticket");
    fs::write(&ticket_path, format!("{client_ticket}\n")).unwrap();

    let (host_stop, host_handle) = spawn_mock_host_tunnel(
        relay.addr,
        relay.cert_sha256.clone(),
        host_ticket,
        echo_addr.port(),
    );

    let mut child = Command::new(env!("CARGO_BIN_EXE_cat-ssh-bridge"))
        .args([
            "--mode",
            "tcp-listen",
            "--listen",
            "127.0.0.1:0",
            "--relay-host",
            "127.0.0.1",
            "--relay-port",
            &relay.addr.port().to_string(),
            "--sni",
            TEST_SNI,
            "--cert-sha256",
            &relay.cert_sha256,
            "--target-port",
            &echo_addr.port().to_string(),
            "--ticket-file",
            ticket_path.to_str().unwrap(),
            "--idle-timeout-sec",
            "2",
            "--max-streams",
            "8",
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn cat-ssh-bridge tcp-listen");

    let child_stdout = child.stdout.take().unwrap();
    let listen_line = timeout(
        Duration::from_secs(15),
        tokio::task::spawn_blocking(move || {
            let mut reader = BufReader::new(child_stdout);
            let mut line = String::new();
            reader.read_line(&mut line).expect("read listening json line");
            line
        }),
    )
    .await
    .expect("timed out waiting for listening JSON line")
    .unwrap();

    let info: serde_json::Value =
        serde_json::from_str(listen_line.trim()).expect("listening output must be valid JSON");
    assert_eq!(info["event"], "listening");
    assert_eq!(info["mode"], "relay");
    let listen_addr: SocketAddr = info["listen"]
        .as_str()
        .expect("listen field missing")
        .parse()
        .expect("listen field must be valid SocketAddr");
    assert!(listen_addr.ip().is_loopback());
    assert!(listen_addr.port() > 0);

    // Launch 4 concurrent TCP streams (> 64 KiB each) multiplexed over the single relay connection
    let mut tasks = Vec::new();
    for idx in 0..4u8 {
        tasks.push(tokio::spawn(async move {
            let payload = make_mixed_payload(idx.wrapping_add(11), 90 * 1024);
            let sock = TcpStream::connect(listen_addr).await.unwrap();
            let _ = sock.set_nodelay(true);
            let (mut r, mut w) = sock.into_split();

            let to_send = payload.clone();
            let writer = tokio::spawn(async move {
                w.write_all(&to_send).await.unwrap();
                w.flush().await.unwrap();
                w
            });

            let mut received = vec![0u8; payload.len()];
            r.read_exact(&mut received).await.unwrap();
            assert_eq!(
                received, payload,
                "concurrent stream {idx} bytes must match byte-for-byte"
            );

            let w = writer.await.unwrap();
            drop(w);
            drop(r);
        }));
    }

    for t in tasks {
        timeout(Duration::from_secs(20), t)
            .await
            .expect("concurrent stream timed out")
            .unwrap();
    }

    // All streams closed -> bridge must auto-exit cleanly after --idle-timeout-sec 2
    let status = timeout(
        Duration::from_secs(8),
        tokio::task::spawn_blocking(move || child.wait().expect("wait tcp-listen idle exit")),
    )
    .await
    .expect("tcp-listen bridge did not auto-exit after idle timeout")
    .unwrap();
    assert!(
        status.success(),
        "tcp-listen should exit 0 on idle timeout, got {:?}",
        status.code()
    );

    let _ = host_stop.send(true);
    let _ = echo_stop.send(true);
    let _ = timeout(Duration::from_secs(5), host_handle).await;
    let _ = timeout(Duration::from_secs(5), echo_handle).await;
    relay.stop().await;
}

#[tokio::test]
async fn relay_rejects_wrong_cert_sha256_pin() {
    let relay = TestRemoteRelay::start("bad-pin").await;
    let sid = format!("rsess_bad_pin_{}", random_hex(6));
    let client_ticket = sign_ticket(TICKET_SECRET, &sid, "client");
    let wrong_pin = "0".repeat(64);
    assert_ne!(wrong_pin, relay.cert_sha256);

    let relay_port = relay.addr.port().to_string();
    let ticket_for_check = client_ticket.clone();

    let output = timeout(
        Duration::from_secs(15),
        tokio::task::spawn_blocking(move || {
            Command::new(env!("CARGO_BIN_EXE_cat-ssh-bridge"))
                .args([
                    "--mode",
                    "proxy-command",
                    "--relay-host",
                    "127.0.0.1",
                    "--relay-port",
                    &relay_port,
                    "--sni",
                    TEST_SNI,
                    "--cert-sha256",
                    &wrong_pin,
                    "--target-port",
                    "22",
                ])
                .env("CATLINK_REMOTE_TICKET", &client_ticket)
                .stdin(Stdio::null())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .output()
                .expect("run cat-ssh-bridge with wrong pin")
        }),
    )
    .await
    .expect("wrong cert pin test timed out")
    .unwrap();

    assert!(
        !output.status.success(),
        "wrong cert_sha256 MUST fail with non-zero exit code"
    );
    let stderr_str = String::from_utf8_lossy(&output.stderr);
    assert!(
        !stderr_str.contains(&ticket_for_check),
        "stderr must NEVER leak ticket secret"
    );
    let err_json: serde_json::Value =
        serde_json::from_str(stderr_str.trim()).expect("stderr must be structured JSON");
    assert_eq!(err_json["ok"], false);
    assert_eq!(err_json["error_code"], "CERT_PIN_MISMATCH");

    relay.stop().await;
}

#[test]
fn tcp_listen_rejects_non_loopback_bind_address() {
    for bad_addr in ["0.0.0.0:0", "[::]:0", "192.0.2.10:2222"] {
        let output = Command::new(env!("CARGO_BIN_EXE_cat-ssh-bridge"))
            .args([
                "--mode",
                "tcp-listen",
                "--listen",
                bad_addr,
                "--direct-host",
                "127.0.0.1",
                "--target-port",
                "22",
            ])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .output()
            .expect("run cat-ssh-bridge with non-loopback listen");

        assert!(
            !output.status.success(),
            "non-loopback listen address '{bad_addr}' MUST be rejected"
        );
        let stderr_str = String::from_utf8_lossy(&output.stderr);
        let err_json: serde_json::Value =
            serde_json::from_str(stderr_str.trim()).expect("stderr must be structured JSON");
        assert_eq!(err_json["ok"], false);
        assert_eq!(err_json["error_code"], "LISTEN_NOT_LOOPBACK");
    }
}

#[tokio::test]
async fn direct_mode_roundtrip_and_cli_ticket_rejection() {
    // 1. CLI --ticket flag must be strictly forbidden and never echoed back
    let forbidden_secret = "super_secret_cli_ticket_should_never_leak";
    let out = Command::new(env!("CARGO_BIN_EXE_cat-ssh-bridge"))
        .args([
            "--mode",
            "proxy-command",
            "--relay-host",
            "127.0.0.1",
            "--cert-sha256",
            &"a".repeat(64),
            "--ticket",
            forbidden_secret,
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .output()
        .expect("run cat-ssh-bridge with --ticket");
    assert!(!out.status.success());
    let stderr_str = String::from_utf8_lossy(&out.stderr);
    assert!(!stderr_str.contains(forbidden_secret));
    let err_json: serde_json::Value = serde_json::from_str(stderr_str.trim()).unwrap();
    assert_eq!(err_json["ok"], false);
    assert_eq!(err_json["error_code"], "TICKET_CLI_FORBIDDEN");

    // 2. Direct proxy-command roundtrip
    let (echo_addr, echo_stop, echo_handle) = start_echo_server().await;
    let payload = make_mixed_payload(0x77, 130 * 1024);
    let target_port = echo_addr.port().to_string();

    let res = tokio::task::spawn_blocking(move || {
        let mut child = Command::new(env!("CARGO_BIN_EXE_cat-ssh-bridge"))
            .args([
                "--mode",
                "proxy-command",
                "--direct-host",
                "127.0.0.1",
                "--target-port",
                &target_port,
            ])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .expect("spawn direct proxy-command");

        let mut child_stdin = child.stdin.take().unwrap();
        let mut child_stdout = child.stdout.take().unwrap();
        let send_bytes = payload.clone();
        let writer = std::thread::spawn(move || {
            child_stdin.write_all(&send_bytes).unwrap();
            child_stdin.flush().unwrap();
            drop(child_stdin);
        });

        let mut received = Vec::new();
        child_stdout.read_to_end(&mut received).unwrap();
        writer.join().unwrap();
        assert_eq!(received, payload);

        let status = child.wait().unwrap();
        assert!(status.success());
    });

    timeout(Duration::from_secs(15), res)
        .await
        .expect("direct proxy-command timed out")
        .unwrap();

    // 3. Direct tcp-listen roundtrip + idle auto-exit
    let mut child = Command::new(env!("CARGO_BIN_EXE_cat-ssh-bridge"))
        .args([
            "--mode",
            "tcp-listen",
            "--listen",
            "127.0.0.1:0",
            "--direct-host",
            "127.0.0.1",
            "--target-port",
            &echo_addr.port().to_string(),
            "--idle-timeout-sec",
            "1",
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn direct tcp-listen");

    let child_stdout = child.stdout.take().unwrap();
    let line = tokio::task::spawn_blocking(move || {
        let mut r = BufReader::new(child_stdout);
        let mut s = String::new();
        r.read_line(&mut s).unwrap();
        s
    })
    .await
    .unwrap();
    let info: serde_json::Value = serde_json::from_str(line.trim()).unwrap();
    assert_eq!(info["event"], "listening");
    assert_eq!(info["mode"], "direct");
    let listen_addr: SocketAddr = info["listen"].as_str().unwrap().parse().unwrap();

    {
        let mut sock = TcpStream::connect(listen_addr).await.unwrap();
        let msg = b"direct-loopback-ssh-check\x00\xff";
        sock.write_all(msg).await.unwrap();
        let mut buf = vec![0u8; msg.len()];
        sock.read_exact(&mut buf).await.unwrap();
        assert_eq!(&buf, msg);
    }

    let status = timeout(
        Duration::from_secs(6),
        tokio::task::spawn_blocking(move || child.wait().unwrap()),
    )
    .await
    .expect("direct tcp-listen did not exit on idle timeout")
    .unwrap();
    assert!(status.success());

    let _ = echo_stop.send(true);
    let _ = timeout(Duration::from_secs(5), echo_handle).await;
}

#[tokio::test]
async fn relay_client_echoes_flag_ping_with_exact_flag_pong_payload() {
    use cat_relay_server::tls_cert::{build_tls_server_config, ensure_certificate};
    use tokio_rustls::TlsAcceptor;

    let dir = TempDirGuard::new("ping-pong");
    let cert = ensure_certificate(
        &dir.0,
        "ping-test",
        &[TEST_SNI.to_string(), "127.0.0.1".to_string()],
    )
    .unwrap();
    let srv_cfg = build_tls_server_config(&cert).unwrap();
    let acceptor = TlsAcceptor::from(srv_cfg);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();

    let server_task = tokio::spawn(async move {
        let (tcp, _) = listener.accept().await.unwrap();
        let mut tls = acceptor.accept(tcp).await.unwrap();

        let mut magic = [0u8; 6];
        tls.read_exact(&mut magic).await.unwrap();
        assert_eq!(&magic, REMOTE_WIRE_MAGIC);

        let mut len_buf = [0u8; 4];
        tls.read_exact(&mut len_buf).await.unwrap();
        let hs_len = u32::from_be_bytes(len_buf) as usize;
        let mut hs_buf = vec![0u8; hs_len];
        tls.read_exact(&mut hs_buf).await.unwrap();
        let req: serde_json::Value = serde_json::from_slice(&hs_buf).unwrap();
        assert_eq!(req["role"], "client");

        let reply = serde_json::to_vec(&serde_json::json!({
            "ok": true,
            "paired": true,
            "sid": "rsess_ping_check"
        }))
        .unwrap();
        tls.write_all(&(reply.len() as u32).to_be_bytes())
            .await
            .unwrap();
        tls.write_all(&reply).await.unwrap();
        tls.flush().await.unwrap();

        // Expect MUX_OP_TCP_OPEN(stream_id=1) from proxy-command client
        let mut hdr = [0u8; 5];
        tls.read_exact(&mut hdr).await.unwrap();
        let plen = u32::from_be_bytes([hdr[1], hdr[2], hdr[3], hdr[4]]) as usize;
        let mut payload = vec![0u8; plen];
        tls.read_exact(&mut payload).await.unwrap();
        assert_eq!(hdr[0], FLAG_HIGH_PRIO);
        assert_eq!(payload[0], MUX_OP_TCP_OPEN);

        // Send an oversized FLAG_PING (> 64 bytes) which MUST be ignored (no PONG echo),
        // followed by a valid <= 64-byte FLAG_PING and assert the first PONG matches the valid ping.
        let oversized_ping = vec![0xABu8; 65];
        tls.write_all(&encode_raw_frame(FLAG_PING, &oversized_ping))
            .await
            .unwrap();
        let ping_payload = b"cat-ping-\x00\x7f\xff-nonce";
        tls.write_all(&encode_raw_frame(FLAG_PING, ping_payload))
            .await
            .unwrap();
        let boundary_ping = vec![0x5Au8; 64];
        tls.write_all(&encode_raw_frame(FLAG_PING, &boundary_ping))
            .await
            .unwrap();
        tls.flush().await.unwrap();

        let mut pong_hdr = [0u8; 5];
        tls.read_exact(&mut pong_hdr).await.unwrap();
        let pong_len = u32::from_be_bytes([pong_hdr[1], pong_hdr[2], pong_hdr[3], pong_hdr[4]]) as usize;
        let mut pong_payload = vec![0u8; pong_len];
        tls.read_exact(&mut pong_payload).await.unwrap();
        assert_eq!(pong_hdr[0], FLAG_PONG);
        assert_eq!(
            pong_payload, ping_payload,
            "oversized >64B FLAG_PING must NOT be echoed; first PONG must match valid ping"
        );

        tls.read_exact(&mut pong_hdr).await.unwrap();
        let pong2_len = u32::from_be_bytes([pong_hdr[1], pong_hdr[2], pong_hdr[3], pong_hdr[4]]) as usize;
        let mut pong2_payload = vec![0u8; pong2_len];
        tls.read_exact(&mut pong2_payload).await.unwrap();
        assert_eq!(pong_hdr[0], FLAG_PONG);
        assert_eq!(
            pong2_payload, boundary_ping,
            "exact 64B FLAG_PING must be echoed back"
        );

        // Send MUX_OP_TCP_CLOSE so client exits cleanly with 0
        tls.write_all(&encode_mux_frame(FLAG_HIGH_PRIO, MUX_OP_TCP_CLOSE, 22, 1, &[]))
            .await
            .unwrap();
        tls.flush().await.unwrap();
        let _ = tls.shutdown().await;
    });

    let port_str = addr.port().to_string();
    let pin = cert.cert_sha256.clone();
    let client_task = tokio::task::spawn_blocking(move || {
        let mut child = Command::new(env!("CARGO_BIN_EXE_cat-ssh-bridge"))
            .args([
                "--mode",
                "proxy-command",
                "--relay-host",
                "127.0.0.1",
                "--relay-port",
                &port_str,
                "--sni",
                TEST_SNI,
                "--cert-sha256",
                &pin,
                "--target-port",
                "22",
            ])
            .env("CATLINK_REMOTE_TICKET", "dummy-ticket-for-mock-relay")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .expect("spawn cat-ssh-bridge for ping-pong test");
        let _keep_stdin = child.stdin.take();
        let mut stderr = child.stderr.take().unwrap();
        let status = child.wait().expect("wait cat-ssh-bridge");
        let mut err_buf = String::new();
        let _ = stderr.read_to_string(&mut err_buf);
        assert!(
            status.success(),
            "expected exit 0, got {:?}, stderr={err_buf}",
            status.code()
        );
    });

    timeout(Duration::from_secs(10), server_task)
        .await
        .expect("ping-pong server timed out")
        .unwrap();
    timeout(Duration::from_secs(10), client_task)
        .await
        .expect("ping-pong client timed out")
        .unwrap();
}

/// Spawns a local TCP backend that waits for client EOF (half-close), verifies the full request,
/// and only then sends a delayed multi-chunk response before closing.
async fn start_delayed_response_after_eof_server(
    expected_req: Vec<u8>,
    resp_part1: Vec<u8>,
    resp_part2: Vec<u8>,
) -> (SocketAddr, watch::Sender<bool>, tokio::task::JoinHandle<()>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let (stop_tx, mut stop_rx) = watch::channel(false);
    let handle = tokio::spawn(async move {
        loop {
            tokio::select! {
                _ = stop_rx.changed() => break,
                accepted = listener.accept() => {
                    let (mut sock, _) = match accepted {
                        Ok(pair) => pair,
                        Err(_) => break,
                    };
                    let _ = sock.set_nodelay(true);
                    let exp = expected_req.clone();
                    let p1 = resp_part1.clone();
                    let p2 = resp_part2.clone();
                    tokio::spawn(async move {
                        let mut req_buf = Vec::new();
                        sock.read_to_end(&mut req_buf).await.unwrap();
                        assert_eq!(req_buf, exp, "backend must receive complete request before half-close EOF");
                        tokio::time::sleep(Duration::from_millis(350)).await;
                        sock.write_all(&p1).await.unwrap();
                        sock.flush().await.unwrap();
                        tokio::time::sleep(Duration::from_millis(350)).await;
                        sock.write_all(&p2).await.unwrap();
                        sock.flush().await.unwrap();
                        let _ = sock.shutdown().await;
                    });
                }
            }
        }
    });
    (addr, stop_tx, handle)
}

#[tokio::test]
async fn proxy_command_relay_half_close_preserves_delayed_remote_response() {
    // Part 1: Real TestRemoteRelay + mock host tunnel + backend that only replies AFTER client closes stdin.
    let relay = TestRemoteRelay::start("half-close").await;
    let req_payload = make_mixed_payload(0x13, 96 * 1024);
    let resp_part1 = make_mixed_payload(0x27, 80 * 1024);
    let resp_part2 = make_mixed_payload(0x3B, 80 * 1024);
    let mut expected_resp = Vec::with_capacity(resp_part1.len() + resp_part2.len());
    expected_resp.extend_from_slice(&resp_part1);
    expected_resp.extend_from_slice(&resp_part2);

    let (srv_addr, srv_stop, srv_handle) = start_delayed_response_after_eof_server(
        req_payload.clone(),
        resp_part1,
        resp_part2,
    )
    .await;

    let sid = format!("rsess_half_close_{}", random_hex(6));
    let host_ticket = sign_ticket(TICKET_SECRET, &sid, "host");
    let client_ticket = sign_ticket(TICKET_SECRET, &sid, "client");

    let (host_stop, host_handle) = spawn_mock_host_tunnel(
        relay.addr,
        relay.cert_sha256.clone(),
        host_ticket,
        srv_addr.port(),
    );

    let relay_port = relay.addr.port().to_string();
    let target_port = srv_addr.port().to_string();
    let cert_pin = relay.cert_sha256.clone();
    let req_for_child = req_payload.clone();
    let exp_for_child = expected_resp.clone();

    let res = tokio::task::spawn_blocking(move || {
        let mut child = Command::new(env!("CARGO_BIN_EXE_cat-ssh-bridge"))
            .args([
                "--mode",
                "proxy-command",
                "--relay-host",
                "127.0.0.1",
                "--relay-port",
                &relay_port,
                "--sni",
                TEST_SNI,
                "--cert-sha256",
                &cert_pin,
                "--target-port",
                &target_port,
            ])
            .env("CATLINK_REMOTE_TICKET", &client_ticket)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .expect("spawn cat-ssh-bridge for half-close test");

        let mut child_stdin = child.stdin.take().unwrap();
        let mut child_stdout = child.stdout.take().unwrap();
        let mut child_stderr = child.stderr.take().unwrap();

        // Write full request and IMMEDIATELY close stdin (half-close) before any response arrives
        let writer = std::thread::spawn(move || {
            child_stdin.write_all(&req_for_child).unwrap();
            child_stdin.flush().unwrap();
            drop(child_stdin);
        });

        let mut received = Vec::new();
        child_stdout.read_to_end(&mut received).unwrap();
        writer.join().unwrap();

        let status = child.wait().expect("wait cat-ssh-bridge");
        let mut stderr_buf = String::new();
        let _ = child_stderr.read_to_string(&mut stderr_buf);
        assert!(
            status.success(),
            "half-close proxy-command should exit 0, got {:?}, stderr={stderr_buf}",
            status.code()
        );
        assert_eq!(
            received, exp_for_child,
            "delayed response bytes sent after stdin EOF must arrive intact on stdout"
        );
    });

    timeout(Duration::from_secs(20), res)
        .await
        .expect("half-close real relay test timed out")
        .unwrap();

    let _ = host_stop.send(true);
    let _ = srv_stop.send(true);
    let _ = timeout(Duration::from_secs(5), host_handle).await;
    let _ = timeout(Duration::from_secs(5), srv_handle).await;
    relay.stop().await;

    // Part 2: Sliding grace window verification via mock TLS relay:
    // After client closes stdin and sends MUX_OP_TCP_CLOSE, remote streams 6 chunks spaced 450ms apart
    // (total 2.7s > STREAM_CLOSE_GRACE 2s) and finally sends MUX_OP_TCP_CLOSE.
    use cat_relay_server::tls_cert::{build_tls_server_config, ensure_certificate};
    use tokio_rustls::TlsAcceptor;

    let dir = TempDirGuard::new("half-close-sliding");
    let cert = ensure_certificate(
        &dir.0,
        "half-close-sliding",
        &[TEST_SNI.to_string(), "127.0.0.1".to_string()],
    )
    .unwrap();
    let srv_cfg = build_tls_server_config(&cert).unwrap();
    let acceptor = TlsAcceptor::from(srv_cfg);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();

    let client_req = b"half-close-sliding-request-payload".to_vec();
    let chunks: Vec<Vec<u8>> = (0..6u8)
        .map(|i| make_mixed_payload(0x50 + i, 12 * 1024))
        .collect();
    let expected_stream: Vec<u8> = chunks.iter().flat_map(|c| c.iter().copied()).collect();
    let req_check = client_req.clone();

    let server_task = tokio::spawn(async move {
        let (tcp, _) = listener.accept().await.unwrap();
        let mut tls = acceptor.accept(tcp).await.unwrap();

        let mut magic = [0u8; 6];
        tls.read_exact(&mut magic).await.unwrap();
        assert_eq!(&magic, REMOTE_WIRE_MAGIC);
        let mut len_buf = [0u8; 4];
        tls.read_exact(&mut len_buf).await.unwrap();
        let hs_len = u32::from_be_bytes(len_buf) as usize;
        let mut hs_buf = vec![0u8; hs_len];
        tls.read_exact(&mut hs_buf).await.unwrap();

        let reply = serde_json::to_vec(&serde_json::json!({
            "ok": true,
            "paired": true,
            "sid": "rsess_half_close_sliding"
        }))
        .unwrap();
        tls.write_all(&(reply.len() as u32).to_be_bytes())
            .await
            .unwrap();
        tls.write_all(&reply).await.unwrap();
        tls.flush().await.unwrap();

        // Read until client sends MUX_OP_TCP_CLOSE
        let mut collected_req = Vec::new();
        loop {
            let mut hdr = [0u8; 5];
            tls.read_exact(&mut hdr).await.unwrap();
            let plen = u32::from_be_bytes([hdr[1], hdr[2], hdr[3], hdr[4]]) as usize;
            let mut payload = vec![0u8; plen];
            if plen > 0 {
                tls.read_exact(&mut payload).await.unwrap();
            }
            if hdr[0] == FLAG_PING || hdr[0] == FLAG_PONG || payload.len() < MUX_HEADER_BYTES {
                continue;
            }
            match payload[0] {
                MUX_OP_TCP_OPEN => {}
                MUX_OP_TCP_DATA => collected_req.extend_from_slice(&payload[MUX_HEADER_BYTES..]),
                MUX_OP_TCP_CLOSE => break,
                _ => {}
            }
        }
        assert_eq!(collected_req, req_check);

        // Stream 6 chunks spaced 450ms apart (total 2.7s > 2s grace) to verify sliding deadline
        for chunk in chunks {
            tokio::time::sleep(Duration::from_millis(450)).await;
            tls.write_all(&encode_mux_frame(FLAG_HIGH_PRIO, MUX_OP_TCP_DATA, 22, 1, &chunk))
                .await
                .unwrap();
            tls.flush().await.unwrap();
        }
        tls.write_all(&encode_mux_frame(FLAG_HIGH_PRIO, MUX_OP_TCP_CLOSE, 22, 1, &[]))
            .await
            .unwrap();
        tls.flush().await.unwrap();
        let _ = tls.shutdown().await;
    });

    let port_str = addr.port().to_string();
    let pin = cert.cert_sha256.clone();
    let client_task = tokio::task::spawn_blocking(move || {
        let mut child = Command::new(env!("CARGO_BIN_EXE_cat-ssh-bridge"))
            .args([
                "--mode",
                "proxy-command",
                "--relay-host",
                "127.0.0.1",
                "--relay-port",
                &port_str,
                "--sni",
                TEST_SNI,
                "--cert-sha256",
                &pin,
                "--target-port",
                "22",
            ])
            .env("CATLINK_REMOTE_TICKET", "dummy-ticket-sliding")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .expect("spawn cat-ssh-bridge for sliding half-close test");

        let mut child_stdin = child.stdin.take().unwrap();
        let mut child_stdout = child.stdout.take().unwrap();
        let mut child_stderr = child.stderr.take().unwrap();

        child_stdin.write_all(&client_req).unwrap();
        child_stdin.flush().unwrap();
        drop(child_stdin);

        let mut received = Vec::new();
        child_stdout.read_to_end(&mut received).unwrap();

        let status = child.wait().expect("wait cat-ssh-bridge");
        let mut err_buf = String::new();
        let _ = child_stderr.read_to_string(&mut err_buf);
        assert!(
            status.success(),
            "sliding half-close expected exit 0, got {:?}, stderr={err_buf}",
            status.code()
        );
        assert_eq!(
            received, expected_stream,
            "all chunks across >2s sliding window must be delivered intact"
        );
    });

    timeout(Duration::from_secs(15), server_task)
        .await
        .expect("sliding half-close server timed out")
        .unwrap();
    timeout(Duration::from_secs(15), client_task)
        .await
        .expect("sliding half-close client timed out")
        .unwrap();
}

#[tokio::test]
async fn relay_rejects_handshake_when_paired_is_not_true() {
    use cat_relay_server::tls_cert::{build_tls_server_config, ensure_certificate};
    use tokio_rustls::TlsAcceptor;

    let dir = TempDirGuard::new("paired-check");
    let cert = ensure_certificate(
        &dir.0,
        "paired-check",
        &[TEST_SNI.to_string(), "127.0.0.1".to_string()],
    )
    .unwrap();
    let srv_cfg = build_tls_server_config(&cert).unwrap();
    let acceptor = TlsAcceptor::from(srv_cfg);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();

    let server_task = tokio::spawn(async move {
        let replies = [
            serde_json::json!({ "ok": true }),
            serde_json::json!({ "ok": true, "paired": false }),
        ];
        for reply_val in replies {
            let (tcp, _) = listener.accept().await.unwrap();
            let mut tls = acceptor.accept(tcp).await.unwrap();
            let mut magic = [0u8; 6];
            tls.read_exact(&mut magic).await.unwrap();
            let mut len_buf = [0u8; 4];
            tls.read_exact(&mut len_buf).await.unwrap();
            let hs_len = u32::from_be_bytes(len_buf) as usize;
            let mut hs_buf = vec![0u8; hs_len];
            tls.read_exact(&mut hs_buf).await.unwrap();

            let reply = serde_json::to_vec(&reply_val).unwrap();
            tls.write_all(&(reply.len() as u32).to_be_bytes())
                .await
                .unwrap();
            tls.write_all(&reply).await.unwrap();
            tls.flush().await.unwrap();
            let _ = tls.shutdown().await;
        }
    });

    let port_str = addr.port().to_string();
    let pin = cert.cert_sha256.clone();
    let client_task = tokio::task::spawn_blocking(move || {
        for case in ["missing_paired", "paired_false"] {
            let output = Command::new(env!("CARGO_BIN_EXE_cat-ssh-bridge"))
                .args([
                    "--mode",
                    "proxy-command",
                    "--relay-host",
                    "127.0.0.1",
                    "--relay-port",
                    &port_str,
                    "--sni",
                    TEST_SNI,
                    "--cert-sha256",
                    &pin,
                    "--target-port",
                    "22",
                ])
                .env("CATLINK_REMOTE_TICKET", "dummy-ticket-paired-check")
                .stdin(Stdio::null())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .output()
                .expect("run cat-ssh-bridge for paired check");

            assert!(
                !output.status.success(),
                "case {case}: handshake without paired=true MUST fail"
            );
            let stderr_str = String::from_utf8_lossy(&output.stderr);
            let err_json: serde_json::Value =
                serde_json::from_str(stderr_str.trim()).expect("stderr must be structured JSON");
            assert_eq!(err_json["ok"], false);
            assert_eq!(err_json["error_code"], "RELAY_HANDSHAKE_REJECTED");
        }
    });

    timeout(Duration::from_secs(10), server_task)
        .await
        .expect("paired-check server timed out")
        .unwrap();
    timeout(Duration::from_secs(10), client_task)
        .await
        .expect("paired-check client timed out")
        .unwrap();
}
