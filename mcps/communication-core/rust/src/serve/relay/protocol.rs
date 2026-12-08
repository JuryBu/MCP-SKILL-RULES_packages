use serde_json::Value;
use std::io::ErrorKind;
use tokio::io::{AsyncRead, AsyncReadExt};

use super::{RelayError, RelayResult};

pub const PROTOCOL_VERSION: &str = "CAT-RELAY-V1";
pub const LAN_PROTOCOL_VERSION: &str = "CAT-RELAY-LAN-V1";
pub const WIRE_PREFACE: &[u8] = b"CRLY\x01";
pub const LAN_WIRE_PREFACE: &[u8] = b"CRLAN\x01";
pub const FRAME_HEADER_BYTES: usize = 5;
pub const MAX_FRAME_PAYLOAD_BYTES: usize = 16 * 1024 * 1024;
pub const BUNDLE_CHUNK_BYTES: usize = 64 * 1024;
pub const BUNDLE_UPLOAD_CHUNK_BYTES: usize = 256 * 1024;
pub const BUCKET_MS: i64 = 21_600_000;
pub const DEFAULT_RING_TTL_MS: i64 = 7 * 24 * 60 * 60 * 1000;
pub const ZERO_XOR_HEX: &str = "0000000000000000000000000000000000000000000000000000000000000000";

pub mod frame_type {
    pub const SERVER_HELLO: u8 = 0x01;
    pub const CLIENT_AUTH: u8 = 0x02;
    pub const AUTH_OK: u8 = 0x03;
    pub const TOPOLOGY_UPDATE: u8 = 0x04;
    pub const DRAIN_NOTICE: u8 = 0x05;
    pub const PING: u8 = 0x06;
    pub const PONG: u8 = 0x07;
    pub const PEER_PRESENCE: u8 = 0x08;
    pub const RELAY_ENVELOPE: u8 = 0x10;
    pub const ENVELOPE_ACK: u8 = 0x11;
    pub const STATE_TRACK_UPDATE: u8 = 0x12;
    pub const RANGE_SYNC_REQ: u8 = 0x13;
    pub const RANGE_SYNC_RES: u8 = 0x14;
    pub const BUNDLE_UPLOAD_INIT: u8 = 0x20;
    pub const BUNDLE_CHUNK: u8 = 0x21;
    pub const BUNDLE_COMPLETE: u8 = 0x22;
    pub const BUNDLE_DOWNLOAD_REQ: u8 = 0x23;
    pub const BUNDLE_DOWNLOAD_RES: u8 = 0x24;
    pub const BUNDLE_RELEASE_ACK: u8 = 0x25;
    pub const ADMIN_CONTROL: u8 = 0x30;
    pub const ADMIN_RESULT: u8 = 0x31;
    pub const ERROR_FRAME: u8 = 0x7f;
}

pub mod lan_frame_type {
    pub const HELLO: u8 = 0x40;
    pub const AUTH: u8 = 0x41;
    pub const AUTH_OK: u8 = 0x42;
    pub const PING: u8 = 0x43;
    pub const PONG: u8 = 0x44;
    pub const BUNDLE_INIT: u8 = 0x45;
    pub const BUNDLE_READY: u8 = 0x46;
    pub const BUNDLE_CHUNK: u8 = 0x47;
    pub const BUNDLE_FINISH: u8 = 0x48;
    pub const BUNDLE_ACK: u8 = 0x49;
    pub const BUNDLE_CANCEL: u8 = 0x4a;
    pub const ERROR: u8 = 0x4f;
}

pub mod delivery_stage {
    pub const CLOUD_STORED: u8 = 1;
    pub const MACHINE_RECEIVED: u8 = 2;
    pub const CORE_INGESTED: u8 = 3;
    pub const HOST_DELIVERED: u8 = 4;
    pub const PROCESSED: u8 = 5;
}

#[derive(Clone, PartialEq, Eq)]
pub struct WireFrame {
    pub frame_type: u8,
    pub payload: Vec<u8>,
}

impl std::fmt::Debug for WireFrame {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("WireFrame")
            .field("frame_type", &self.frame_type)
            .field("payload_len", &self.payload.len())
            .finish()
    }
}

fn check_payload_len(payload_len: usize, limit: usize) -> RelayResult<()> {
    if payload_len > limit {
        return Err(RelayError::new(
            "FRAME_PAYLOAD_TOO_LARGE",
            "wire frame payload exceeds the configured limit",
        ));
    }
    Ok(())
}

fn write_wire_header(output: &mut Vec<u8>, frame_type: u8, payload_len: usize) {
    output.push(frame_type);
    output.extend_from_slice(&(payload_len as u32).to_be_bytes());
}

fn read_payload_len(header: &[u8; FRAME_HEADER_BYTES]) -> usize {
    u32::from_be_bytes([header[1], header[2], header[3], header[4]]) as usize
}

pub fn encode_wire_frame(frame_type: u8, payload: &[u8]) -> RelayResult<Vec<u8>> {
    check_payload_len(payload.len(), MAX_FRAME_PAYLOAD_BYTES)?;
    let mut output = Vec::with_capacity(FRAME_HEADER_BYTES + payload.len());
    write_wire_header(&mut output, frame_type, payload.len());
    output.extend_from_slice(payload);
    Ok(output)
}

pub fn encode_json_frame(frame_type: u8, value: &Value) -> RelayResult<Vec<u8>> {
    encode_wire_frame(frame_type, &serde_json::to_vec(value)?)
}

pub fn decode_json_frame_payload(payload: &[u8]) -> RelayResult<Value> {
    check_payload_len(payload.len(), MAX_FRAME_PAYLOAD_BYTES)?;
    if payload.is_empty() {
        return Err(RelayError::new(
            "FRAME_PAYLOAD_EMPTY",
            "expected a non-empty JSON frame payload",
        ));
    }
    serde_json::from_slice(payload)
        .map_err(|_| RelayError::new("FRAME_JSON_INVALID", "invalid JSON frame payload"))
}

pub fn encode_hybrid_frame(
    frame_type: u8,
    header: &Value,
    binary_body: &[u8],
) -> RelayResult<Vec<u8>> {
    check_payload_len(binary_body.len(), MAX_FRAME_PAYLOAD_BYTES)?;
    let header = serde_json::to_vec(header)?;
    let header_len = u16::try_from(header.len()).map_err(|_| {
        RelayError::new(
            "HYBRID_HEADER_TOO_LARGE",
            "hybrid header exceeds 65535 bytes",
        )
    })?;
    let payload_len = 2 + header.len() + binary_body.len();
    check_payload_len(payload_len, MAX_FRAME_PAYLOAD_BYTES)?;
    let mut output = Vec::with_capacity(FRAME_HEADER_BYTES + payload_len);
    write_wire_header(&mut output, frame_type, payload_len);
    output.extend_from_slice(&header_len.to_be_bytes());
    output.extend_from_slice(&header);
    output.extend_from_slice(binary_body);
    Ok(output)
}

pub fn decode_hybrid_frame_payload(payload: &[u8]) -> RelayResult<(Value, &[u8])> {
    check_payload_len(payload.len(), MAX_FRAME_PAYLOAD_BYTES)?;
    let truncated = || RelayError::new("HYBRID_FRAME_TRUNCATED", "truncated hybrid frame header");
    let prefix = payload.get(..2).ok_or_else(truncated)?;
    let header_end = 2 + u16::from_be_bytes([prefix[0], prefix[1]]) as usize;
    let header = payload.get(2..header_end).ok_or_else(truncated)?;
    let header = serde_json::from_slice(header)
        .map_err(|_| RelayError::new("HYBRID_HEADER_INVALID", "invalid hybrid JSON header"))?;
    Ok((header, &payload[header_end..]))
}

pub async fn read_wire_frame<Reader: AsyncRead + Unpin + ?Sized>(
    reader: &mut Reader,
) -> RelayResult<WireFrame> {
    let mut header = [0; FRAME_HEADER_BYTES];
    reader.read_exact(&mut header).await.map_err(|error| {
        if error.kind() == ErrorKind::UnexpectedEof {
            RelayError::new("FRAME_HEADER_TRUNCATED", "truncated wire frame header")
        } else {
            error.into()
        }
    })?;
    let payload_len = read_payload_len(&header);
    check_payload_len(payload_len, MAX_FRAME_PAYLOAD_BYTES)?;
    let mut payload = vec![0; payload_len];
    reader.read_exact(&mut payload).await.map_err(|error| {
        if error.kind() == ErrorKind::UnexpectedEof {
            RelayError::new("FRAME_PAYLOAD_TRUNCATED", "truncated wire frame payload")
        } else {
            error.into()
        }
    })?;
    Ok(WireFrame {
        frame_type: header[0],
        payload,
    })
}

pub struct WireFrameDecoder {
    header: [u8; FRAME_HEADER_BYTES],
    header_bytes: usize,
    payload: Vec<u8>,
    max_payload_bytes: usize,
}

impl Default for WireFrameDecoder {
    fn default() -> Self {
        Self::new(MAX_FRAME_PAYLOAD_BYTES)
    }
}

impl WireFrameDecoder {
    pub fn new(max_payload_bytes: usize) -> Self {
        Self {
            header: [0; FRAME_HEADER_BYTES],
            header_bytes: 0,
            payload: Vec::new(),
            max_payload_bytes: if max_payload_bytes == 0 {
                MAX_FRAME_PAYLOAD_BYTES
            } else {
                max_payload_bytes.clamp(256, MAX_FRAME_PAYLOAD_BYTES)
            },
        }
    }

    pub fn push(&mut self, mut chunk: &[u8]) -> RelayResult<Vec<WireFrame>> {
        let mut frames = Vec::new();
        while !chunk.is_empty() {
            if self.header_bytes < FRAME_HEADER_BYTES {
                let take = chunk.len().min(FRAME_HEADER_BYTES - self.header_bytes);
                self.header[self.header_bytes..self.header_bytes + take]
                    .copy_from_slice(&chunk[..take]);
                self.header_bytes += take;
                chunk = &chunk[take..];
                if self.header_bytes < FRAME_HEADER_BYTES {
                    break;
                }
            }
            let payload_len = read_payload_len(&self.header);
            check_payload_len(payload_len, self.max_payload_bytes)?;
            let take = chunk.len().min(payload_len - self.payload.len());
            self.payload.extend_from_slice(&chunk[..take]);
            chunk = &chunk[take..];
            if self.payload.len() == payload_len {
                frames.push(WireFrame {
                    frame_type: self.header[0],
                    payload: std::mem::take(&mut self.payload),
                });
                self.header_bytes = 0;
            }
        }
        Ok(frames)
    }

    pub fn buffered_bytes(&self) -> usize {
        self.header_bytes + self.payload.len()
    }

    pub fn drain_remainder(&mut self) -> Vec<u8> {
        let mut remainder = Vec::with_capacity(self.buffered_bytes());
        remainder.extend_from_slice(&self.header[..self.header_bytes]);
        remainder.extend_from_slice(&self.payload);
        self.reset();
        remainder
    }

    pub fn reset(&mut self) {
        self.header_bytes = 0;
        self.payload = Vec::new();
    }
}

pub fn is_terminal_stage_result(result: &str) -> bool {
    matches!(result, "done" | "failed")
}

pub fn should_advance_state_track(current: Option<&Value>, incoming: &Value) -> bool {
    if !incoming.is_object() {
        return false;
    }
    let next_stage = js_number(incoming.get("stage"));
    if !matches!(next_stage, 1.0 | 2.0 | 3.0 | 4.0 | 5.0) {
        return false;
    }
    let Some(current) = current.filter(|value| js_truthy(value)) else {
        return true;
    };
    let current_stage = js_number(current.get("stage"));
    if next_stage > current_stage {
        return true;
    }
    if next_stage < current_stage {
        return false;
    }
    let result = current.get("result").and_then(Value::as_str).unwrap_or("");
    if is_terminal_stage_result(result) {
        return false;
    }
    let current_ack = js_number(current.get("ack_seq").or(Some(&Value::Null)));
    let next_ack = js_number(incoming.get("ack_seq").or(Some(&Value::Null)));
    if next_stage == f64::from(delivery_stage::PROCESSED) && next_ack == current_ack {
        return result == "processing"
            && incoming
                .get("result")
                .and_then(Value::as_str)
                .is_some_and(is_terminal_stage_result);
    }
    next_ack > current_ack || next_ack.is_nan() || current_ack.is_nan()
}

pub(super) fn js_truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(value) => *value,
        Value::Number(value) => value.as_f64().is_some_and(|number| number != 0.0),
        Value::String(value) => !value.is_empty(),
        _ => true,
    }
}

pub(super) fn js_number(value: Option<&Value>) -> f64 {
    match value {
        None => f64::NAN,
        Some(Value::Null) => 0.0,
        Some(Value::Bool(value)) => u8::from(*value).into(),
        Some(Value::Number(value)) => value.as_f64().unwrap_or(f64::NAN),
        Some(Value::String(value)) => parse_js_number(value),
        Some(Value::Array(items)) if items.is_empty() => 0.0,
        Some(Value::Array(items)) if items.len() == 1 => match &items[0] {
            Value::Bool(_) => f64::NAN,
            item => js_number(Some(item)),
        },
        _ => f64::NAN,
    }
}

fn parse_js_number(value: &str) -> f64 {
    let trimmed = value.trim_matches(|character: char| {
        (character.is_whitespace() && character != '\u{85}') || character == '\u{feff}'
    });
    match trimmed {
        "" => return 0.0,
        "Infinity" | "+Infinity" => return f64::INFINITY,
        "-Infinity" => return f64::NEG_INFINITY,
        _ => {}
    }
    let radix = match trimmed.as_bytes() {
        [b'0', b'x' | b'X', ..] => 16,
        [b'0', b'o' | b'O', ..] => 8,
        [b'0', b'b' | b'B', ..] => 2,
        _ => 0,
    };
    if radix != 0 {
        let digits = &trimmed[2..];
        if digits.is_empty() {
            return f64::NAN;
        }
        return digits
            .chars()
            .try_fold(0.0, |acc, digit| {
                digit
                    .to_digit(radix)
                    .map(|digit| acc * f64::from(radix) + f64::from(digit))
            })
            .unwrap_or(f64::NAN);
    }
    if !trimmed.bytes().any(|byte| byte.is_ascii_digit()) {
        return f64::NAN;
    }
    trimmed.parse().unwrap_or(f64::NAN)
}
