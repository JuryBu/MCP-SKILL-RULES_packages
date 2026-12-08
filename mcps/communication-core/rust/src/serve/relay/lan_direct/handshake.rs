use super::super::crypto::{hmac_sha256_hex, timing_safe_equal_hex};
use super::super::protocol::{
    decode_json_frame_payload, encode_json_frame, lan_frame_type, WireFrame,
    BUNDLE_UPLOAD_CHUNK_BYTES, LAN_WIRE_PREFACE, MAX_FRAME_PAYLOAD_BYTES,
};
use super::{lan_cert, lan_error, now_ms, Inner, LanAnnouncement, RelayResult, AUTH_SKEW_MS};
use rustls_pki_types::ServerName;
use serde_json::{json, Value};
use std::net::SocketAddr;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::time;
use tokio_rustls::{TlsAcceptor, TlsConnector, TlsStream};

const PROTOCOL: &str = "CAT-RELAY-LAN-V1";
const AUTH_FRAME_LIMIT: usize = 8192;
const FRAME_HEADER_BYTES: usize = 5;

pub(super) async fn read_frame(
    stream: &mut (impl AsyncRead + Unpin),
    authenticated: bool,
) -> RelayResult<WireFrame> {
    let mut header = [0; FRAME_HEADER_BYTES];
    stream.read_exact(&mut header).await?;
    let frame_type = header[0];
    let length = u32::from_be_bytes([header[1], header[2], header[3], header[4]]) as usize;
    let frame_limit = if authenticated && frame_type == lan_frame_type::BUNDLE_CHUNK {
        BUNDLE_UPLOAD_CHUNK_BYTES + AUTH_FRAME_LIMIT + 2
    } else {
        AUTH_FRAME_LIMIT
    };
    if length > frame_limit.min(MAX_FRAME_PAYLOAD_BYTES) {
        return Err(lan_error(
            "LAN_FRAME_TOO_LARGE",
            "LAN frame exceeds the allowed size",
        ));
    }
    let mut payload = vec![0; length];
    stream.read_exact(&mut payload).await?;
    Ok(WireFrame {
        frame_type,
        payload,
    })
}

async fn read_control(
    stream: &mut (impl AsyncRead + Unpin),
    frame_type: u8,
    error_code: &str,
) -> RelayResult<Value> {
    let frame = read_frame(stream, false).await?;
    if frame.frame_type != frame_type {
        return Err(lan_error(error_code, "Unexpected LAN handshake frame"));
    }
    decode_json_frame_payload(&frame.payload)
}

async fn write_control(
    stream: &mut (impl AsyncWrite + Unpin),
    frame_type: u8,
    payload: &Value,
) -> RelayResult<()> {
    stream
        .write_all(&encode_json_frame(frame_type, payload)?)
        .await?;
    stream.flush().await?;
    Ok(())
}

fn field<'value>(payload: &'value Value, key: &str) -> &'value str {
    payload.get(key).and_then(Value::as_str).unwrap_or("")
}

fn valid_nonce(nonce: &str) -> bool {
    (16..=128).contains(&nonce.len()) && nonce.bytes().all(|byte| byte.is_ascii_hexdigit())
}

fn mac(
    secret: &str,
    server_nonce: &str,
    client_nonce: &str,
    certificate: &str,
    peer: &str,
    machine: &str,
    timestamp: Option<i64>,
) -> String {
    let transcript = match timestamp {
        Some(timestamp) => format!(
            "LAN-AUTH-C|{server_nonce}|{client_nonce}|{certificate}|{peer}|{machine}|{timestamp}"
        ),
        None => format!("LAN-AUTH-S|{server_nonce}|{client_nonce}|{certificate}|{peer}|{machine}"),
    };
    hmac_sha256_hex(secret.as_bytes(), transcript.as_bytes())
}

pub(super) async fn accept(
    inner: &Inner,
    acceptor: TlsAcceptor,
    socket: TcpStream,
) -> RelayResult<(TlsStream<TcpStream>, String)> {
    socket.set_nodelay(true)?;
    let mut stream = acceptor.accept(socket).await?;
    let mut preface = [0; LAN_WIRE_PREFACE.len()];
    stream.read_exact(&mut preface).await?;
    if preface.as_slice() != LAN_WIRE_PREFACE {
        return Err(lan_error("LAN_HANDSHAKE_ERROR", "Invalid LAN wire preface"));
    }
    let server_nonce = lan_cert::random_hex::<24>()?;
    let options = &inner.options;
    write_control(
        &mut stream,
        lan_frame_type::HELLO,
        &json!({
            "protocol": PROTOCOL,
            "machine_id": options.local_machine_id,
            "peer_id": options.local_peer_id,
            "server_nonce": server_nonce,
            "server_cert_sha256": inner.cert_sha256,
            "ts_ms": now_ms(),
        }),
    )
    .await?;
    let auth = read_control(&mut stream, lan_frame_type::AUTH, "LAN_AUTH_INVALID").await?;
    let machine = field(&auth, "machine_id");
    let peer = field(&auth, "peer_id");
    let client_nonce = field(&auth, "client_nonce");
    let timestamp = auth.get("ts_ms").and_then(Value::as_i64).unwrap_or(0);
    if field(&auth, "protocol") != PROTOCOL
        || options
            .allowed_peers
            .get(machine)
            .is_none_or(|allowed| allowed != peer)
        || !valid_nonce(client_nonce)
        || now_ms().abs_diff(timestamp) > AUTH_SKEW_MS
    {
        return Err(lan_error(
            "LAN_AUTH_INVALID",
            "LAN client identity or timestamp was rejected",
        ));
    }
    let expected = mac(
        &options.cluster_secret,
        &server_nonce,
        client_nonce,
        &inner.cert_sha256,
        peer,
        machine,
        Some(timestamp),
    );
    if !timing_safe_equal_hex(field(&auth, "client_hmac"), &expected) {
        return Err(lan_error(
            "LAN_AUTH_INVALID",
            "LAN client authentication failed",
        ));
    }
    let server_hmac = mac(
        &options.cluster_secret,
        &server_nonce,
        client_nonce,
        &inner.cert_sha256,
        &options.local_peer_id,
        &options.local_machine_id,
        None,
    );
    write_control(
        &mut stream,
        lan_frame_type::AUTH_OK,
        &json!({
            "ok": true,
            "machine_id": options.local_machine_id,
            "peer_id": options.local_peer_id,
            "server_hmac": server_hmac,
        }),
    )
    .await?;
    Ok((TlsStream::Server(stream), machine.to_owned()))
}

pub(super) async fn dial(
    inner: &Inner,
    announcement: &LanAnnouncement,
    remote: SocketAddr,
) -> RelayResult<TlsStream<TcpStream>> {
    let options = &inner.options;
    let socket = time::timeout(options.connect_timeout, TcpStream::connect(remote))
        .await
        .map_err(|_| lan_error("LAN_CONNECT_TIMEOUT", "LAN TCP connection timed out"))?
        .map_err(|_| lan_error("LAN_TCP_ERROR", "LAN TCP connection failed"))?;
    socket.set_nodelay(true)?;
    let (client, pin) = lan_cert::pinned_client(&announcement.cert_sha256)?;
    let connector = TlsConnector::from(client);
    time::timeout(options.handshake_timeout, async {
        let mut stream = connector
            .connect(ServerName::IpAddress(remote.ip().into()), socket)
            .await
            .map_err(|_| {
                if pin.rejected() {
                    lan_error(
                        "LAN_CERT_PIN_MISMATCH",
                        "LAN TLS certificate does not match the verified announcement",
                    )
                } else {
                    lan_error("LAN_TLS_ERROR", "LAN TLS handshake failed")
                }
            })?;
        stream.write_all(LAN_WIRE_PREFACE).await?;
        stream.flush().await?;
        let hello = read_control(&mut stream, lan_frame_type::HELLO, "LAN_HELLO_INVALID").await?;
        let server_nonce = field(&hello, "server_nonce");
        if field(&hello, "protocol") != PROTOCOL
            || field(&hello, "machine_id") != announcement.machine_id
            || field(&hello, "peer_id") != announcement.peer_id
            || !valid_nonce(server_nonce)
            || !timing_safe_equal_hex(
                field(&hello, "server_cert_sha256"),
                &announcement.cert_sha256,
            )
        {
            return Err(lan_error(
                "LAN_HELLO_INVALID",
                "LAN hello does not match the verified peer",
            ));
        }
        let client_nonce = lan_cert::random_hex::<24>()?;
        let timestamp = now_ms();
        let client_hmac = mac(
            &options.cluster_secret,
            server_nonce,
            &client_nonce,
            &announcement.cert_sha256,
            &options.local_peer_id,
            &options.local_machine_id,
            Some(timestamp),
        );
        write_control(
            &mut stream,
            lan_frame_type::AUTH,
            &json!({
                "protocol": PROTOCOL,
                "machine_id": options.local_machine_id,
                "peer_id": options.local_peer_id,
                "client_nonce": client_nonce,
                "ts_ms": timestamp,
                "client_hmac": client_hmac,
            }),
        )
        .await?;
        let response =
            read_control(&mut stream, lan_frame_type::AUTH_OK, "LAN_AUTH_REJECTED").await?;
        let expected = mac(
            &options.cluster_secret,
            server_nonce,
            &client_nonce,
            &announcement.cert_sha256,
            &announcement.peer_id,
            &announcement.machine_id,
            None,
        );
        if response.get("ok").and_then(Value::as_bool) != Some(true)
            || field(&response, "machine_id") != announcement.machine_id
            || field(&response, "peer_id") != announcement.peer_id
            || !timing_safe_equal_hex(field(&response, "server_hmac"), &expected)
        {
            return Err(lan_error(
                "LAN_SERVER_HMAC_INVALID",
                "LAN server authentication failed",
            ));
        }
        Ok(TlsStream::Client(stream))
    })
    .await
    .map_err(|_| lan_error("LAN_CONNECT_TIMEOUT", "LAN TLS or authentication timed out"))?
}
