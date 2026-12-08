use std::cmp::Ordering;
use std::io::Write;

use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use chacha20poly1305::{aead::AeadInPlace, ChaCha20Poly1305, KeyInit, Nonce};
use flate2::{write::DeflateEncoder, Compression, Decompress, FlushDecompress, Status};
use hmac::{Hmac, Mac};
use rand::{rngs::OsRng, RngCore};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use subtle::{Choice, ConstantTimeEq};

use super::protocol::{js_number, js_truthy, MAX_FRAME_PAYLOAD_BYTES};
use super::{RelayError, RelayResult};

const NONCE_BYTES: usize = 12;
const TAG_BYTES: usize = 16;
const SHA256_BYTES: usize = 32;
const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;
const AUTO_COMPRESSION_THRESHOLD: usize = 1024;

pub fn sha256_bytes(data: &[u8]) -> [u8; SHA256_BYTES] {
    Sha256::digest(data).into()
}

pub fn sha256_hex(data: &[u8]) -> String {
    hex::encode(sha256_bytes(data))
}

pub fn hmac_sha256_hex(secret: &[u8], message: &[u8]) -> String {
    let mut mac =
        <Hmac<Sha256> as Mac>::new_from_slice(secret).expect("HMAC-SHA256 accepts any key length");
    mac.update(message);
    hex::encode(mac.finalize().into_bytes())
}

pub fn timing_safe_equal_hex(left: &str, right: &str) -> bool {
    if left.is_empty() || left.len() != right.len() || left.len() % 2 != 0 {
        return false;
    }
    let mut equal = Choice::from(1);
    for (left, right) in left.bytes().zip(right.bytes()) {
        let left = left | 0x20;
        let right = right | 0x20;
        let valid_left = (left.wrapping_sub(b'0') <= 9) | (left.wrapping_sub(b'a') <= 5);
        let valid_right = (right.wrapping_sub(b'0') <= 9) | (right.wrapping_sub(b'a') <= 5);
        equal &= Choice::from(u8::from(valid_left & valid_right)) & left.ct_eq(&right);
    }
    bool::from(equal)
}

pub fn compute_auth_hmac(
    secret: &str,
    challenge: &str,
    peer_id: &str,
    machine_id: &str,
    role: &str,
    timestamp_ms: i64,
) -> String {
    let timestamp_ms = format_js_number(timestamp_ms as f64);
    let message = format!("CAT-AUTH-V1|{challenge}|{peer_id}|{machine_id}|{role}|{timestamp_ms}");
    hmac_sha256_hex(secret.as_bytes(), message.as_bytes())
}

pub fn verify_auth_hmac(
    secret: &str,
    challenge: &str,
    peer_id: &str,
    machine_id: &str,
    role: &str,
    timestamp_ms: i64,
    provided: &str,
) -> bool {
    let expected = compute_auth_hmac(secret, challenge, peer_id, machine_id, role, timestamp_ms);
    timing_safe_equal_hex(&expected, provided)
}

pub fn compute_health_auth_token(secret: &str) -> String {
    let mut hash = Sha256::new();
    hash.update(b"CAT-HEALTH|");
    hash.update(secret.as_bytes());
    hex::encode(hash.finalize())
}

pub fn derive_entity_aead_key(secret: &str, target_entity: &str) -> [u8; SHA256_BYTES] {
    let mut hash = Sha256::new();
    hash.update(b"CAT-AEAD-KEY-V1|");
    hash.update(secret.as_bytes());
    hash.update(b"|");
    hash.update(target_entity.as_bytes());
    hash.finalize().into()
}

pub fn derive_access_pin_token(entity_id: &str, pin: &str) -> String {
    let mut hash = Sha256::new();
    hash.update(b"CAT-PIN-V1|");
    hash.update(entity_id.as_bytes());
    hash.update(b"|");
    hash.update(pin.as_bytes());
    hex::encode(hash.finalize())
}

pub fn derive_pin_verifier_hash(access_token: &str) -> String {
    let mut hash = Sha256::new();
    hash.update(b"CAT-VERIFY-V1|");
    hash.update(access_token.as_bytes());
    hex::encode(hash.finalize())
}

pub fn verify_access_token(access_token: &str, pin_verifier_hash: &str) -> bool {
    pin_verifier_hash.is_empty()
        || (!access_token.is_empty()
            && timing_safe_equal_hex(&derive_pin_verifier_hash(access_token), pin_verifier_hash))
}

fn is_safe_integer(number: f64) -> bool {
    number.abs() <= MAX_SAFE_INTEGER && number.fract() == 0.0
}

fn envelope_identity(envelope: &Value) -> RelayResult<(&str, Vec<u8>)> {
    let invalid = || RelayError::new("ENVELOPE_INVALID", "invalid envelope identity fields");
    let required = |key| {
        envelope
            .get(key)
            .and_then(Value::as_str)
            .ok_or_else(invalid)
    };
    let msg_id = required("msg_id")?;
    let from_peer = required("from_peer")?;
    let target_entity = required("target_entity")?;
    let origin_kind = required("origin_kind")?;
    let created_at_ms = envelope
        .get("created_at_ms")
        .and_then(Value::as_f64)
        .filter(|number| is_safe_integer(*number))
        .ok_or_else(invalid)? as i64;
    let aad =
        format!("CAT-ENV-V1|{msg_id}|{from_peer}|{target_entity}|{origin_kind}|{created_at_ms}");
    Ok((target_entity, aad.into_bytes()))
}

pub fn build_envelope_aad(envelope: &Value) -> RelayResult<Vec<u8>> {
    envelope_identity(envelope).map(|(_, aad)| aad)
}

fn unsupported_compression() -> RelayError {
    RelayError::new(
        "UNSUPPORTED_COMPRESSION",
        "unsupported relay compression algorithm",
    )
}

pub fn compress_payload(raw: &[u8], compression: &str) -> RelayResult<Vec<u8>> {
    match compression {
        "none" => Ok(raw.to_vec()),
        "lz4" => {
            if raw.len() > u32::MAX as usize {
                return Err(RelayError::new(
                    "LZ4_INPUT_TOO_LARGE",
                    "LZ4 input exceeds the size field",
                ));
            }
            if raw.is_empty() {
                return Ok(vec![0; 4]);
            }
            Ok(lz4_flex::block::compress_prepend_size(raw))
        }
        "deflate" => {
            let mut encoder = DeflateEncoder::new(Vec::new(), Compression::fast());
            encoder.write_all(raw)?;
            Ok(encoder.finish()?)
        }
        _ => Err(unsupported_compression()),
    }
}

fn check_plain_limit(bytes: usize, max_plain_bytes: usize) -> RelayResult<()> {
    if bytes > max_plain_bytes {
        return Err(RelayError::new(
            "PAYLOAD_TOO_LARGE",
            "relay plaintext exceeds the size limit",
        ));
    }
    Ok(())
}

fn decompress_lz4(compressed: &[u8], max_plain_bytes: usize) -> RelayResult<Vec<u8>> {
    let prefix = compressed.get(..4).ok_or_else(|| {
        RelayError::new("LZ4_TRUNCATED", "LZ4 payload has no complete size prefix")
    })?;
    let declared = u32::from_le_bytes([prefix[0], prefix[1], prefix[2], prefix[3]]) as usize;
    if declared > max_plain_bytes {
        return Err(RelayError::new(
            "LZ4_OUTPUT_TOO_LARGE",
            "declared LZ4 output exceeds the size limit",
        ));
    }
    let block = &compressed[4..];
    let corrupt = || RelayError::new("LZ4_CORRUPT_DATA", "invalid relay LZ4 block");
    if declared == 0 {
        return if block.is_empty() {
            Ok(Vec::new())
        } else {
            Err(corrupt())
        };
    }
    if block.is_empty() {
        return Err(RelayError::new(
            "LZ4_TRUNCATED",
            "truncated relay LZ4 block",
        ));
    }
    let mut output = Vec::new();
    output.try_reserve_exact(declared).map_err(|_| {
        RelayError::new(
            "LZ4_OUTPUT_TOO_LARGE",
            "unable to allocate bounded LZ4 output",
        )
    })?;
    output.resize(declared, 0);
    let decoded = lz4_flex::block::decompress_into(block, &mut output).map_err(|_| corrupt())?;
    if decoded != declared {
        return Err(RelayError::new(
            "LZ4_SIZE_MISMATCH",
            "decoded LZ4 length differs from its prefix",
        ));
    }
    Ok(output)
}

fn decompress_deflate(compressed: &[u8], max_plain_bytes: usize) -> RelayResult<Vec<u8>> {
    let corrupt = || {
        RelayError::new(
            "DEFLATE_CORRUPT_DATA",
            "invalid or incomplete raw DEFLATE stream",
        )
    };
    let mut decoder = Decompress::new(false);
    let mut scratch = [0; 8192];
    let mut output = Vec::new();
    loop {
        let consumed = decoder.total_in() as usize;
        let produced = decoder.total_out() as usize;
        let budget = (max_plain_bytes - output.len())
            .saturating_add(1)
            .min(scratch.len());
        let status = decoder
            .decompress(
                &compressed[consumed..],
                &mut scratch[..budget],
                FlushDecompress::None,
            )
            .map_err(|_| corrupt())?;
        let written = decoder.total_out() as usize - produced;
        check_plain_limit(output.len() + written, max_plain_bytes)?;
        output.extend_from_slice(&scratch[..written]);
        if status == Status::StreamEnd {
            return if decoder.total_in() as usize == compressed.len() {
                Ok(output)
            } else {
                Err(corrupt())
            };
        }
        if written == 0 && decoder.total_in() as usize == consumed {
            return Err(corrupt());
        }
    }
}

pub fn decompress_payload(
    compressed: &[u8],
    compression: &str,
    max_plain_bytes: usize,
) -> RelayResult<Vec<u8>> {
    match compression {
        "none" => {
            check_plain_limit(compressed.len(), max_plain_bytes)?;
            Ok(compressed.to_vec())
        }
        "lz4" => decompress_lz4(compressed, max_plain_bytes),
        "deflate" => decompress_deflate(compressed, max_plain_bytes),
        _ => Err(unsupported_compression()),
    }
}

pub fn encrypt_relay_payload(
    secret: &str,
    envelope: &Value,
    plain: &[u8],
    compression: &str,
) -> RelayResult<Value> {
    let (target_entity, aad) = envelope_identity(envelope)?;
    check_plain_limit(plain.len(), MAX_FRAME_PAYLOAD_BYTES)?;
    let (used_compression, mut encrypted) = match compression {
        "auto" if plain.len() >= AUTO_COMPRESSION_THRESHOLD => {
            let candidate = compress_payload(plain, "lz4")?;
            if candidate.len() < plain.len() {
                ("lz4", candidate)
            } else {
                ("none", plain.to_vec())
            }
        }
        "auto" | "none" | "" => ("none", plain.to_vec()),
        algorithm => (algorithm, compress_payload(plain, algorithm)?),
    };
    if (encrypted.len() + TAG_BYTES).div_ceil(3) * 4 > MAX_FRAME_PAYLOAD_BYTES {
        return Err(RelayError::new(
            "AEAD_CIPHERTEXT_TOO_LARGE",
            "encoded ciphertext exceeds the wire limit",
        ));
    }
    let mut nonce = [0; NONCE_BYTES];
    OsRng.try_fill_bytes(&mut nonce).map_err(|_| {
        RelayError::new("AEAD_NONCE_UNAVAILABLE", "unable to generate a relay nonce")
    })?;
    let cipher = ChaCha20Poly1305::new(&derive_entity_aead_key(secret, target_entity).into());
    cipher
        .encrypt_in_place(Nonce::from_slice(&nonce), &aad, &mut encrypted)
        .map_err(|_| RelayError::new("AEAD_ENCRYPT_FAILED", "unable to encrypt relay payload"))?;
    Ok(json!({
        "compression": used_compression,
        "nonce_hex": hex::encode(nonce),
        "ciphertext_b64": BASE64.encode(encrypted),
        "plain_sha256": sha256_hex(plain),
    }))
}

pub fn decrypt_relay_payload(
    secret: &str,
    envelope: &Value,
    max_plain_bytes: usize,
) -> RelayResult<Vec<u8>> {
    let (target_entity, aad) = envelope_identity(envelope)?;
    let compression = match envelope.get("compression") {
        None => "none",
        Some(Value::String(value)) if matches!(value.as_str(), "none" | "lz4" | "deflate") => value,
        _ => return Err(unsupported_compression()),
    };
    let nonce_invalid = || {
        RelayError::new(
            "AEAD_NONCE_INVALID",
            "relay nonce must be 24 hex characters",
        )
    };
    let nonce_hex = envelope
        .get("nonce_hex")
        .and_then(Value::as_str)
        .ok_or_else(nonce_invalid)?;
    let mut nonce = [0; NONCE_BYTES];
    hex::decode_to_slice(nonce_hex, &mut nonce).map_err(|_| nonce_invalid())?;
    let expected_digest = envelope
        .get("plain_sha256")
        .and_then(Value::as_str)
        .filter(|digest| {
            digest.len() == SHA256_BYTES * 2 && digest.bytes().all(|byte| byte.is_ascii_hexdigit())
        })
        .ok_or_else(|| {
            RelayError::new(
                "PLAIN_SHA256_INVALID",
                "relay plaintext digest must be 64 hex characters",
            )
        })?;
    let ciphertext_invalid =
        || RelayError::new("AEAD_CIPHERTEXT_INVALID", "invalid relay base64 ciphertext");
    let ciphertext = envelope
        .get("ciphertext_b64")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .ok_or_else(ciphertext_invalid)?;
    if ciphertext.len() > MAX_FRAME_PAYLOAD_BYTES {
        return Err(RelayError::new(
            "AEAD_CIPHERTEXT_TOO_LARGE",
            "encoded ciphertext exceeds the wire limit",
        ));
    }
    let mut combined = BASE64
        .decode(ciphertext)
        .map_err(|_| ciphertext_invalid())?;
    if combined.len() < TAG_BYTES {
        return Err(RelayError::new(
            "AEAD_CIPHERTEXT_TRUNCATED",
            "ciphertext is shorter than the authentication tag",
        ));
    }
    let cipher = ChaCha20Poly1305::new(&derive_entity_aead_key(secret, target_entity).into());
    cipher
        .decrypt_in_place(Nonce::from_slice(&nonce), &aad, &mut combined)
        .map_err(|_| RelayError::new("AEAD_AUTH_FAILED", "relay payload authentication failed"))?;
    let raw = if compression == "none" {
        check_plain_limit(combined.len(), max_plain_bytes)?;
        combined
    } else {
        decompress_payload(&combined, compression, max_plain_bytes)?
    };
    if !timing_safe_equal_hex(&sha256_hex(&raw), expected_digest) {
        return Err(RelayError::new(
            "PLAIN_SHA256_MISMATCH",
            "relay plaintext digest does not match",
        ));
    }
    Ok(raw)
}

fn format_js_number(number: f64) -> String {
    if number.is_nan() {
        return "NaN".into();
    }
    if number == f64::INFINITY {
        return "Infinity".into();
    }
    if number == f64::NEG_INFINITY {
        return "-Infinity".into();
    }
    if number == 0.0 {
        return "0".into();
    }
    if (1e-6..1e21).contains(&number.abs()) {
        return number.to_string();
    }
    let formatted = format!("{number:e}");
    let (mantissa, exponent) = formatted.split_once('e').expect("lower exponential format");
    if exponent.starts_with('-') {
        formatted
    } else {
        format!("{mantissa}e+{exponent}")
    }
}

fn js_value_string(value: &Value) -> String {
    match value {
        Value::Null => "null".into(),
        Value::Bool(value) => value.to_string(),
        Value::String(value) => value.clone(),
        Value::Number(value) => format_js_number(value.as_f64().unwrap_or(f64::NAN)),
        Value::Array(values) => values
            .iter()
            .map(|value| {
                if value.is_null() {
                    String::new()
                } else {
                    js_value_string(value)
                }
            })
            .collect::<Vec<_>>()
            .join(","),
        Value::Object(_) => "[object Object]".into(),
    }
}

fn property_string(value: &Value, key: &str) -> String {
    value
        .get(key)
        .filter(|value| !value.is_null())
        .map(js_value_string)
        .unwrap_or_default()
}

fn compare_utf16(left: &str, right: &str) -> Ordering {
    left.encode_utf16().cmp(right.encode_utf16())
}

fn js_array_index(key: &str) -> Option<u32> {
    if key.is_empty()
        || (key.len() > 1 && key.starts_with('0'))
        || !key.bytes().all(|byte| byte.is_ascii_digit())
    {
        return None;
    }
    key.parse::<u32>().ok().filter(|index| *index != u32::MAX)
}

fn append_canonical_array<'value>(
    output: &mut String,
    values: impl IntoIterator<Item = &'value Value>,
) {
    output.push('[');
    for (index, value) in values.into_iter().enumerate() {
        if index != 0 {
            output.push(',');
        }
        append_canonical_json(output, value);
    }
    output.push(']');
}

fn append_canonical_json(output: &mut String, value: &Value) {
    match value {
        Value::Object(object) => {
            let mut entries = object
                .iter()
                .filter(|(key, _)| *key != "__proto__")
                .collect::<Vec<_>>();
            entries.sort_by(|(left, _), (right, _)| {
                match (js_array_index(left), js_array_index(right)) {
                    (Some(left), Some(right)) => left.cmp(&right),
                    (Some(_), None) => Ordering::Less,
                    (None, Some(_)) => Ordering::Greater,
                    (None, None) => compare_utf16(left, right),
                }
            });
            output.push('{');
            for (index, (key, value)) in entries.into_iter().enumerate() {
                if index != 0 {
                    output.push(',');
                }
                output.push_str(&serde_json::to_string(key).expect("JSON string serialization"));
                output.push(':');
                append_canonical_json(output, value);
            }
            output.push('}');
        }
        Value::Array(items) => append_canonical_array(output, items),
        Value::Number(number) => match number.as_f64().filter(|value| value.is_finite()) {
            Some(number) => output.push_str(&format_js_number(number)),
            None => output.push_str("null"),
        },
        primitive => output.push_str(&primitive.to_string()),
    }
}

fn tombstone_timestamp(tombstone: &Value) -> f64 {
    let number = js_number(tombstone.get("deleted_at_ms").or(Some(&Value::Null)));
    if number.is_nan() {
        0.0
    } else {
        number
    }
}

pub fn canonical_manifest_body(manifest: &Value) -> String {
    let mut nodes = manifest
        .get("nodes")
        .and_then(Value::as_array)
        .map(|nodes| nodes.iter().collect::<Vec<_>>())
        .unwrap_or_default();
    nodes.sort_by(|left, right| {
        compare_utf16(
            &property_string(left, "node_id"),
            &property_string(right, "node_id"),
        )
    });
    let mut tombstones = manifest
        .get("tombstones")
        .and_then(Value::as_array)
        .map(|items| items.iter().collect::<Vec<_>>())
        .unwrap_or_default();
    tombstones.sort_by(|left, right| {
        compare_utf16(
            &property_string(left, "kind"),
            &property_string(right, "kind"),
        )
        .then_with(|| {
            compare_utf16(
                &property_string(left, "target_id"),
                &property_string(right, "target_id"),
            )
        })
        .then_with(|| {
            tombstone_timestamp(left)
                .partial_cmp(&tombstone_timestamp(right))
                .unwrap_or(Ordering::Equal)
        })
    });

    let mut output = String::from("{\"entities\":");
    if let Some(entities) = manifest.get("entities").filter(|value| value.is_object()) {
        append_canonical_json(&mut output, entities);
    } else {
        output.push_str("{}");
    }
    output.push_str(",\"nodes\":");
    append_canonical_array(&mut output, nodes);
    output.push_str(",\"tombstones\":");
    append_canonical_array(&mut output, tombstones);
    output.push('}');
    output
}

pub fn compute_manifest_hmac(secret: &str, epoch: i64, manifest: &Value) -> String {
    let body;
    let canonical = match manifest.as_str() {
        Some(canonical) => canonical,
        None => {
            body = canonical_manifest_body(manifest);
            &body
        }
    };
    let epoch = format_js_number(epoch as f64);
    let message = format!("CAT-MANIFEST-V1|{epoch}|{canonical}");
    hmac_sha256_hex(secret.as_bytes(), message.as_bytes())
}

fn manifest_epoch(manifest: &Value) -> Option<i64> {
    manifest
        .get("epoch")
        .and_then(Value::as_f64)
        .filter(|number| *number >= 0.0 && is_safe_integer(*number))
        .map(|number| number as i64)
}

pub fn sign_cluster_manifest(secret: &str, manifest: &Value) -> RelayResult<Value> {
    let epoch = manifest_epoch(manifest).ok_or_else(|| {
        RelayError::new(
            "MANIFEST_EPOCH_INVALID",
            "manifest epoch is not a nonnegative safe integer",
        )
    })?;
    let mut signed = manifest.clone();
    signed["signature_hmac"] = Value::String(compute_manifest_hmac(secret, epoch, manifest));
    Ok(signed)
}

pub fn verify_cluster_manifest(secret: &str, manifest: &Value) -> bool {
    let Some(epoch) = manifest_epoch(manifest) else {
        return false;
    };
    let Some(signature) = manifest.get("signature_hmac").and_then(Value::as_str) else {
        return false;
    };
    signature.len() == SHA256_BYTES * 2
        && timing_safe_equal_hex(&compute_manifest_hmac(secret, epoch, manifest), signature)
}

pub fn compute_item_digest_bytes(msg_id: &str, plain_sha256: &str) -> [u8; SHA256_BYTES] {
    let mut hash = Sha256::new();
    hash.update(msg_id.as_bytes());
    hash.update(b"|");
    hash.update(plain_sha256.as_bytes());
    hash.finalize().into()
}

pub fn compute_item_digest_hex(msg_id: &str, plain_sha256: &str) -> String {
    hex::encode(compute_item_digest_bytes(msg_id, plain_sha256))
}

pub fn compute_state_digest_bytes(state: &Value) -> [u8; SHA256_BYTES] {
    let msg_id = property_string(state, "msg_id");
    let reporter_peer = property_string(state, "reporter_peer");
    let stage = format_js_number(js_number(state.get("stage").or(Some(&Value::Null))));
    let ack_seq = format_js_number(js_number(state.get("ack_seq").or(Some(&Value::Null))));
    let result = state
        .get("result")
        .filter(|value| js_truthy(value))
        .map(js_value_string)
        .unwrap_or_default();
    sha256_bytes(
        format!("CAT-STATE-DIGEST-V1|{msg_id}|{reporter_peer}|{stage}|{ack_seq}|{result}")
            .as_bytes(),
    )
}

pub fn xor_digest_into(target: &mut [u8; SHA256_BYTES], item: &[u8; SHA256_BYTES]) {
    for (target, item) in target.iter_mut().zip(item) {
        *target ^= *item;
    }
}

pub fn xor_digests_hex(digests: &[&str]) -> RelayResult<String> {
    let mut total = [0; SHA256_BYTES];
    for digest in digests {
        let mut bytes = [0; SHA256_BYTES];
        hex::decode_to_slice(digest, &mut bytes).map_err(|_| {
            RelayError::new(
                "DIGEST_LENGTH_INVALID",
                "ring digest must be 64 hex characters",
            )
        })?;
        xor_digest_into(&mut total, &bytes);
    }
    Ok(hex::encode(total))
}
