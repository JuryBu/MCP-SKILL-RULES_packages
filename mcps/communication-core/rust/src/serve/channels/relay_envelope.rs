//! Wire-exact Rust port of `src/relay-envelope.mjs` (`[COMM_RELAY_V1]` cross-machine frame codec).

use std::collections::{BTreeMap, HashSet};
use std::sync::OnceLock;

use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use thiserror::Error;
use uuid::Uuid;

pub const RELAY_FRAME_START: &str = "[COMM_RELAY_V1]";
pub const RELAY_FRAME_END: &str = "[END_COMM_RELAY_V1]";
pub const DEFAULT_MAX_FRAME_CHARS: usize = 1800;
pub const MAX_CONFIGURABLE_FRAME_CHARS: usize = 1900;
pub const MAX_META_DEPTH: usize = 32;
pub const MAX_RELAY_RECIPIENTS: usize = 16;

pub const ALLOWED_RELAY_OPS: &[&str] = &[
    "message",
    "delivery_ack",
    "processing_ack",
    "status_query",
    "status_reply",
    "list_query",
    "list_reply",
    "snapshot_query",
    "snapshot_reply",
    "board_delta",
    "board_dissolved",
    "board_state_sync",
    "board_ack",
    "file_notice",
    "file_ack",
    "message_control",
    "message_control_reply",
];

const TWO_SEGMENT_DEFAULT_SURFACE_HOSTS: &[&str] = &["antigravity", "codex", "windsurf"];

const ALLOWED_HEADER_KEYS: &[&str] = &[
    "relay_id",
    "op",
    "from_machine",
    "to_machine",
    "source",
    "recipients",
    "in_reply_to",
    "body_sha256",
    "meta",
];

const REQUIRED_HEADER_KEYS: &[&str] = &[
    "relay_id",
    "op",
    "from_machine",
    "to_machine",
    "source",
    "recipients",
    "body_sha256",
    "meta",
];

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RelayEndpoint {
    pub host: String,
    pub surface: String,
    pub conversation_id: String,
}

impl RelayEndpoint {
    pub fn format(&self) -> String {
        format!("{}/{}/{}", self.host, self.surface, self.conversation_id)
    }
}

#[derive(Debug, Clone)]
pub struct EncodeRelayInput {
    pub relay_id: Option<String>,
    pub op: String,
    pub from_machine: String,
    pub to_machine: String,
    pub source: RelayEndpoint,
    pub recipients: Vec<RelayEndpoint>,
    pub in_reply_to: Option<String>,
    pub body: String,
    pub meta: Value,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EncodedRelayFrame {
    pub frame_text: String,
    pub relay_id: String,
    pub body_sha256: String,
    pub char_length: usize,
    pub cq_length: usize,
}

#[derive(Debug, Clone, PartialEq)]
pub struct DecodedRelayFrame {
    pub relay_id: String,
    pub op: String,
    pub from_machine: String,
    pub to_machine: String,
    pub source: RelayEndpoint,
    pub source_text: String,
    pub recipients: Vec<RelayEndpoint>,
    pub recipients_text: Vec<String>,
    pub in_reply_to: Option<String>,
    pub body_sha256: String,
    pub meta: Value,
    pub body: String,
}

#[derive(Debug, Error, PartialEq, Eq)]
pub enum RelayCodecError {
    #[error("invalid_input: {0}")]
    InvalidInput(String),
    #[error("unsupported_op: {0}")]
    UnsupportedOp(String),
    #[error("relay_frame_too_large (chars={frame_length}, cq={cq_encoded_length}, max={max_frame_chars})")]
    FrameTooLarge {
        frame_length: usize,
        cq_encoded_length: usize,
        max_frame_chars: usize,
    },
}

fn normalize_line_endings(text: &str) -> String {
    text.replace("\r\n", "\n").replace('\r', "\n")
}

fn has_control_char(s: &str) -> bool {
    s.chars().any(|c| (c as u32) <= 0x1F || (c as u32) == 0x7F)
}

fn validate_segment(value: &str, name: &str, max_bytes: usize) -> Result<String, RelayCodecError> {
    let trimmed = value.trim();
    if trimmed.is_empty() || trimmed.len() > max_bytes || trimmed != value {
        return Err(RelayCodecError::InvalidInput(format!("{name} invalid length/whitespace")));
    }
    if value
        .chars()
        .any(|c| c == '/' || c == ',' || c == '*' || c.is_whitespace() || (c as u32) <= 0x1F || (c as u32) == 0x7F)
    {
        return Err(RelayCodecError::InvalidInput(format!("{name} contains forbidden chars")));
    }
    Ok(value.to_string())
}

fn validate_token(value: &str, name: &str, max_bytes: usize) -> Result<String, RelayCodecError> {
    if value.is_empty()
        || value.len() > max_bytes
        || value.chars().any(|c| c.is_whitespace())
        || has_control_char(value)
    {
        return Err(RelayCodecError::InvalidInput(format!("{name} invalid token")));
    }
    Ok(value.to_string())
}

/// Exact UTF-16 code-unit compatible CQ length calculation matching JS `cqEncodedLength`.
pub fn cq_encoded_length(text: &str) -> usize {
    let mut len = 0usize;
    for ch in text.chars() {
        let utf16_units = ch.len_utf16();
        len += utf16_units;
        if matches!(ch, '&' | '[' | ']' | ',') {
            len += 4;
        }
    }
    len
}

pub fn utf16_char_len(text: &str) -> usize {
    text.encode_utf16().count()
}

pub fn parse_endpoint(text: &str) -> Result<RelayEndpoint, RelayCodecError> {
    if text.is_empty() || text.chars().any(|c| c.is_whitespace()) || has_control_char(text) {
        return Err(RelayCodecError::InvalidInput("invalid endpoint".to_string()));
    }
    let parts: Vec<&str> = text.split('/').collect();
    match parts.len() {
        3 => Ok(RelayEndpoint {
            host: validate_segment(parts[0], "endpoint.host", 64)?,
            surface: validate_segment(parts[1], "endpoint.surface", 64)?,
            conversation_id: validate_segment(parts[2], "endpoint.conversation_id", 256)?,
        }),
        2 => {
            let host = validate_segment(parts[0], "endpoint.host", 64)?;
            if !TWO_SEGMENT_DEFAULT_SURFACE_HOSTS.contains(&host.as_str()) {
                return Err(RelayCodecError::InvalidInput(format!(
                    "host {host} requires explicit surface"
                )));
            }
            Ok(RelayEndpoint {
                host,
                surface: "desktop".to_string(),
                conversation_id: validate_segment(parts[1], "endpoint.conversation_id", 256)?,
            })
        }
        _ => Err(RelayCodecError::InvalidInput("endpoint must have 2 or 3 segments".to_string())),
    }
}

pub fn compute_body_sha256(body: &str) -> String {
    let normalized = normalize_line_endings(body);
    let mut hasher = Sha256::new();
    hasher.update(normalized.as_bytes());
    hex::encode(hasher.finalize())
}

fn validate_meta_depth(val: &Value, depth: usize) -> Result<(), RelayCodecError> {
    if depth > MAX_META_DEPTH {
        return Err(RelayCodecError::InvalidInput("meta nesting exceeds limit".to_string()));
    }
    match val {
        Value::Array(items) => {
            for item in items {
                validate_meta_depth(item, depth + 1)?;
            }
        }
        Value::Object(map) => {
            for v in map.values() {
                validate_meta_depth(v, depth + 1)?;
            }
        }
        _ => {}
    }
    Ok(())
}

/// Canonical stable JSON serialization (sorted object keys recursively), matching `contracts.mjs#stableStringify`.
pub fn stable_stringify(val: &Value) -> String {
    match val {
        Value::Null => "null".to_string(),
        Value::Bool(b) => if *b { "true" } else { "false" }.to_string(),
        Value::Number(n) => n.to_string(),
        Value::String(s) => serde_json::to_string(s).unwrap_or_else(|_| "\"\"".to_string()),
        Value::Array(items) => {
            let inner: Vec<String> = items.iter().map(stable_stringify).collect();
            format!("[{}]", inner.join(","))
        }
        Value::Object(map) => {
            let mut sorted: BTreeMap<&String, &Value> = BTreeMap::new();
            for (k, v) in map {
                sorted.insert(k, v);
            }
            let inner: Vec<String> = sorted
                .into_iter()
                .map(|(k, v)| {
                    format!(
                        "{}:{}",
                        serde_json::to_string(k).unwrap_or_default(),
                        stable_stringify(v)
                    )
                })
                .collect();
            format!("{{{}}}", inner.join(","))
        }
    }
}

pub fn encode_relay_frame(
    input: &EncodeRelayInput,
    max_frame_chars: usize,
    enforce_cq_budget: bool,
) -> Result<EncodedRelayFrame, RelayCodecError> {
    if !(128..=MAX_CONFIGURABLE_FRAME_CHARS).contains(&max_frame_chars) {
        return Err(RelayCodecError::InvalidInput("maxFrameChars out of bounds".to_string()));
    }
    let relay_id = match &input.relay_id {
        Some(id) => validate_token(id, "relay_id", 128)?,
        None => format!("rly_{}", Uuid::new_v4()),
    };
    if !ALLOWED_RELAY_OPS.contains(&input.op.as_str()) {
        return Err(RelayCodecError::UnsupportedOp(input.op.clone()));
    }
    let from_machine = validate_segment(&input.from_machine, "from_machine", 128)?;
    let to_machine = validate_segment(&input.to_machine, "to_machine", 128)?;

    let source = RelayEndpoint {
        host: validate_segment(&input.source.host, "source.host", 64)?,
        surface: validate_segment(&input.source.surface, "source.surface", 64)?,
        conversation_id: validate_segment(&input.source.conversation_id, "source.conversation_id", 256)?,
    };

    if input.recipients.is_empty() || input.recipients.len() > MAX_RELAY_RECIPIENTS {
        return Err(RelayCodecError::InvalidInput("recipients must be 1..=16".to_string()));
    }
    let mut formatted_recipients = Vec::with_capacity(input.recipients.len());
    for (idx, r) in input.recipients.iter().enumerate() {
        let ep = RelayEndpoint {
            host: validate_segment(&r.host, &format!("recipients[{idx}].host"), 64)?,
            surface: validate_segment(&r.surface, &format!("recipients[{idx}].surface"), 64)?,
            conversation_id: validate_segment(&r.conversation_id, &format!("recipients[{idx}].conversation_id"), 256)?,
        };
        formatted_recipients.push(ep.format());
    }

    let in_reply_to = match &input.in_reply_to {
        Some(s) if !s.is_empty() => Some(validate_token(s, "in_reply_to", 128)?),
        _ => None,
    };

    let normalized_body = normalize_line_endings(&input.body);
    let body_sha256 = compute_body_sha256(&normalized_body);

    let mut meta_obj = match &input.meta {
        Value::Object(m) => m.clone(),
        _ => return Err(RelayCodecError::InvalidInput("meta must be object".to_string())),
    };
    let hop_count = match meta_obj.get("hop_count") {
        None => 1i64,
        Some(Value::Number(n)) => {
            let v = n.as_i64().unwrap_or(0);
            if v < 1 {
                return Err(RelayCodecError::InvalidInput("meta.hop_count must be positive int".to_string()));
            }
            v
        }
        Some(_) => return Err(RelayCodecError::InvalidInput("meta.hop_count must be positive int".to_string())),
    };
    meta_obj.insert("hop_count".to_string(), Value::from(hop_count));
    let meta_val = Value::Object(meta_obj);
    validate_meta_depth(&meta_val, 0)?;
    let meta_json = stable_stringify(&meta_val);
    if meta_json.contains('\r') || meta_json.contains('\n') {
        return Err(RelayCodecError::InvalidInput("meta JSON must be single-line".to_string()));
    }

    let mut lines = Vec::with_capacity(16);
    lines.push(RELAY_FRAME_START.to_string());
    lines.push(format!("relay_id: {relay_id}"));
    lines.push(format!("op: {}", input.op));
    lines.push(format!("from_machine: {from_machine}"));
    lines.push(format!("to_machine: {to_machine}"));
    lines.push(format!("source: {}", source.format()));
    lines.push(format!("recipients: {}", formatted_recipients.join(", ")));
    if let Some(ref reply) = in_reply_to {
        lines.push(format!("in_reply_to: {reply}"));
    }
    lines.push(format!("body_sha256: {body_sha256}"));
    lines.push(format!("meta: {meta_json}"));
    lines.push("---".to_string());

    if !normalized_body.is_empty() {
        for line in normalized_body.split('\n') {
            if line.is_empty() {
                lines.push("|".to_string());
            } else {
                lines.push(format!("| {line}"));
            }
        }
    }
    lines.push(RELAY_FRAME_END.to_string());

    let frame_text = lines.join("\n");
    let char_length = utf16_char_len(&frame_text);
    let cq_length = cq_encoded_length(&frame_text);
    if char_length > max_frame_chars || (enforce_cq_budget && cq_length > max_frame_chars) {
        return Err(RelayCodecError::FrameTooLarge {
            frame_length: char_length,
            cq_encoded_length: cq_length,
            max_frame_chars,
        });
    }

    Ok(EncodedRelayFrame {
        frame_text,
        relay_id,
        body_sha256,
        char_length,
        cq_length,
    })
}

pub fn decode_relay_frame(frame_text: &str, max_frame_chars: usize) -> Result<DecodedRelayFrame, &'static str> {
    if max_frame_chars < 128 {
        return Err("invalid_max_frame_chars");
    }
    let normalized = normalize_line_endings(frame_text);
    if utf16_char_len(&normalized) > max_frame_chars {
        return Err("frame_too_large");
    }
    let lines: Vec<&str> = normalized.split('\n').collect();
    if lines.len() < 3 || lines[0] != RELAY_FRAME_START {
        return Err("missing_frame_start");
    }
    if *lines.last().unwrap() != RELAY_FRAME_END {
        return Err("missing_frame_end");
    }
    let Some(sep_idx) = lines.iter().enumerate().skip(1).find(|(_, &l)| l == "---").map(|(i, _)| i) else {
        return Err("missing_header_separator");
    };
    if sep_idx >= lines.len() - 1 {
        return Err("missing_header_separator");
    }

    let mut headers: BTreeMap<&str, &str> = BTreeMap::new();
    for &line in &lines[1..sep_idx] {
        let Some(pos) = line.find(": ") else {
            return Err("malformed_header_line");
        };
        if pos == 0 {
            return Err("malformed_header_line");
        }
        let key = &line[..pos];
        let val = &line[pos + 2..];
        if !ALLOWED_HEADER_KEYS.contains(&key) {
            return Err("unknown_header_key");
        }
        if headers.contains_key(key) {
            return Err("duplicate_header_key");
        }
        headers.insert(key, val);
    }

    for &req in REQUIRED_HEADER_KEYS {
        if !headers.contains_key(req) {
            return Err("missing_required_header");
        }
    }

    let op = headers["op"];
    if !ALLOWED_RELAY_OPS.contains(&op) {
        return Err("unsupported_op");
    }

    let relay_id = validate_token(headers["relay_id"], "relay_id", 128).map_err(|_| "invalid_header_value")?;
    let from_machine = validate_segment(headers["from_machine"], "from_machine", 128).map_err(|_| "invalid_header_value")?;
    let to_machine = validate_segment(headers["to_machine"], "to_machine", 128).map_err(|_| "invalid_header_value")?;
    let in_reply_to = match headers.get("in_reply_to") {
        Some(&v) => Some(validate_token(v, "in_reply_to", 128).map_err(|_| "invalid_header_value")?),
        None => None,
    };
    let source = parse_endpoint(headers["source"]).map_err(|_| "invalid_header_value")?;

    let raw_recipients: Vec<&str> = headers["recipients"].split(',').collect();
    if raw_recipients.is_empty() {
        return Err("empty_recipients");
    }
    if raw_recipients.len() > MAX_RELAY_RECIPIENTS {
        return Err("too_many_recipients");
    }
    let mut recipients = Vec::with_capacity(raw_recipients.len());
    for item in raw_recipients {
        recipients.push(parse_endpoint(item.trim()).map_err(|_| "invalid_header_value")?);
    }

    static SHA_RE: OnceLock<Regex> = OnceLock::new();
    let sha_re = SHA_RE.get_or_init(|| Regex::new(r"^[a-f0-9]{64}$").unwrap());
    let body_sha256 = headers["body_sha256"];
    if !sha_re.is_match(body_sha256) {
        return Err("invalid_body_sha256");
    }

    let mut meta: Value = serde_json::from_str(headers["meta"]).map_err(|_| "invalid_meta_json")?;
    if !meta.is_object() {
        return Err("invalid_meta_object");
    }
    validate_meta_depth(&meta, 0).map_err(|_| "invalid_meta_object")?;
    if let Value::Object(ref mut map) = meta {
        match map.get("hop_count") {
            None => {
                map.insert("hop_count".to_string(), Value::from(1));
            }
            Some(Value::Number(n)) if n.as_i64().is_some_and(|v| v >= 1) => {}
            _ => return Err("invalid_meta_hop_count"),
        }
    }

    let mut decoded_body_lines = Vec::new();
    for &raw_line in &lines[sep_idx + 1..lines.len() - 1] {
        if raw_line == "|" || raw_line == "| " {
            decoded_body_lines.push("");
        } else if let Some(stripped) = raw_line.strip_prefix("| ") {
            decoded_body_lines.push(stripped);
        } else {
            return Err("invalid_body_line_prefix");
        }
    }
    let body = decoded_body_lines.join("\n");
    if compute_body_sha256(&body) != body_sha256 {
        return Err("body_sha256_mismatch");
    }

    let source_text = source.format();
    let recipients_text = recipients.iter().map(RelayEndpoint::format).collect();
    let _unique_check: HashSet<&str> = HashSet::new();

    Ok(DecodedRelayFrame {
        relay_id,
        op: op.to_string(),
        from_machine,
        to_machine,
        source,
        source_text,
        recipients,
        recipients_text,
        in_reply_to,
        body_sha256: body_sha256.to_string(),
        meta,
        body,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_trips_empty_and_multiline_frames_with_blank_lines_and_cq_budget() {
        let input = EncodeRelayInput {
            relay_id: Some("rly_test_01".to_string()),
            op: "message".to_string(),
            from_machine: "development".to_string(),
            to_machine: "training".to_string(),
            source: parse_endpoint("antigravity/c-1").unwrap(),
            recipients: vec![parse_endpoint("codex/desktop/c-2").unwrap()],
            in_reply_to: Some("rly_prev".to_string()),
            body: "line 1\n\nline 3 [CQ:at,qq=123]".to_string(),
            meta: serde_json::json!({ "request_id": "req-1" }),
        };
        let encoded = encode_relay_frame(&input, DEFAULT_MAX_FRAME_CHARS, true).unwrap();
        assert!(encoded.frame_text.contains("\n|\n| line 3"));
        assert!(encoded.cq_length > encoded.char_length);

        let decoded = decode_relay_frame(&encoded.frame_text, 16_384).unwrap();
        assert_eq!(decoded.relay_id, "rly_test_01");
        assert_eq!(decoded.body, input.body);
        assert_eq!(decoded.source_text, "antigravity/desktop/c-1");
        assert_eq!(decoded.meta["hop_count"], 1);
    }

    #[test]
    fn enforces_cq_expansion_budget_and_sha_tamper_detection() {
        let input = EncodeRelayInput {
            relay_id: Some("rly_cq".to_string()),
            op: "message".to_string(),
            from_machine: "dev".to_string(),
            to_machine: "train".to_string(),
            source: parse_endpoint("antigravity/desktop/s1").unwrap(),
            recipients: vec![parse_endpoint("codex/desktop/t1").unwrap()],
            in_reply_to: None,
            body: "[,&]".repeat(400),
            meta: serde_json::json!({}),
        };
        let err = encode_relay_frame(&input, DEFAULT_MAX_FRAME_CHARS, true).unwrap_err();
        assert!(matches!(err, RelayCodecError::FrameTooLarge { .. }));

        let ok_input = EncodeRelayInput {
            body: "hello".to_string(),
            ..input
        };
        let enc = encode_relay_frame(&ok_input, DEFAULT_MAX_FRAME_CHARS, true).unwrap();
        let tampered = enc.frame_text.replace("| hello", "| world");
        assert_eq!(decode_relay_frame(&tampered, 16_384).unwrap_err(), "body_sha256_mismatch");
    }
}
