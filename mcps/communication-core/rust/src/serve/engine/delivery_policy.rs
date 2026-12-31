//! Plan 22 delivery intent, `when_idle_mode` normalization, tri-state expiry validation,
//! and creation vs. current-envelope fingerprinting.
//!
//! Design invariants:
//! - `delivery_policy` stays 2-valued (`"next_model_boundary"` | `"when_idle"`) across SQLite
//!   tables, `:18631` Codex control proxy, and legacy cross-machine frames.
//! - `when_idle_mode` defaults to `"together"` (coalesced batch wake) when omitted on `"when_idle"`,
//!   and is rejected with `invalid_input` when attached to `"next_model_boundary"`.
//! - Creation `payload_hash` remains backward-compatible for `next_model_boundary` and default
//!   `when_idle` (`together`), while distinguishing explicit `when_idle` + `"sequential"`.

use chrono::{DateTime, Duration, SecondsFormat, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use crate::serve::engine::errors::EngineError;

pub const DEFAULT_EXPIRES_MS: i64 = 24 * 60 * 60 * 1000;
pub const EVENT_IDLE_MODE_INTERNAL_KEY: &str = "_cc_idle_mode_v1";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum IdleMode {
    Together,
    Sequential,
}

impl IdleMode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Together => "together",
            Self::Sequential => "sequential",
        }
    }

    pub fn parse_str(raw: &str) -> Option<Self> {
        match raw {
            "together" => Some(Self::Together),
            "sequential" => Some(Self::Sequential),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum DeliveryIntent {
    NextModelBoundary,
    WhenIdle(IdleMode),
}

impl DeliveryIntent {
    pub fn policy_str(self) -> &'static str {
        match self {
            Self::NextModelBoundary => "next_model_boundary",
            Self::WhenIdle(_) => "when_idle",
        }
    }

    pub fn idle_mode(self) -> Option<IdleMode> {
        match self {
            Self::NextModelBoundary => None,
            Self::WhenIdle(mode) => Some(mode),
        }
    }

    pub fn is_when_idle(self) -> bool {
        matches!(self, Self::WhenIdle(_))
    }

    pub fn is_when_idle_together(self) -> bool {
        matches!(self, Self::WhenIdle(IdleMode::Together))
    }

    pub fn is_when_idle_sequential(self) -> bool {
        matches!(self, Self::WhenIdle(IdleMode::Sequential))
    }
}

/// Parse and validate `(delivery_policy, when_idle_mode)` from user/tool input.
/// Rejects `when_idle_mode` on `next_model_boundary`, unknown enum values, non-string types,
/// and explicit `null` for `when_idle_mode`.
pub fn parse_delivery_intent(
    raw_policy: Option<&Value>,
    raw_mode: Option<&Value>,
) -> Result<DeliveryIntent, EngineError> {
    let policy = match raw_policy {
        None => "next_model_boundary",
        Some(Value::String(s)) => s.as_str(),
        Some(_) => {
            return Err(EngineError::invalid_input(
                "delivery_policy 必须是字符串（next_model_boundary 或 when_idle）",
            ))
        }
    };
    match policy {
        "next_model_boundary" => {
            if raw_mode.is_some() {
                return Err(EngineError::invalid_input(
                    "when_idle_mode 仅在 delivery_policy=\"when_idle\" 时允许传入",
                ));
            }
            Ok(DeliveryIntent::NextModelBoundary)
        }
        "when_idle" => {
            let mode = match raw_mode {
                None => IdleMode::Together,
                Some(Value::String(s)) => IdleMode::parse_str(s).ok_or_else(|| {
                    EngineError::invalid_input("when_idle_mode 仅支持 together 或 sequential")
                })?,
                Some(_) => {
                    return Err(EngineError::invalid_input(
                        "when_idle_mode 必须是字符串（together 或 sequential），不能为 null",
                    ))
                }
            };
            Ok(DeliveryIntent::WhenIdle(mode))
        }
        _ => Err(EngineError::invalid_input(
            "delivery_policy 仅支持 next_model_boundary 或 when_idle",
        )),
    }
}

/// Extract canonical `DeliveryIntent` from a stored `message.envelope` (or relay `meta`).
/// Missing `when_idle_mode` on `"when_idle"` defaults to `IdleMode::Together` so legacy queued
/// rows and un-restarted legacy facades automatically receive coalesced batch delivery.
pub fn intent_from_envelope(envelope: &Value) -> DeliveryIntent {
    let policy = envelope
        .get("delivery_policy")
        .and_then(Value::as_str)
        .unwrap_or("next_model_boundary");
    if policy != "when_idle" {
        return DeliveryIntent::NextModelBoundary;
    }
    let mode = envelope
        .get("when_idle_mode")
        .and_then(Value::as_str)
        .and_then(IdleMode::parse_str)
        .unwrap_or(IdleMode::Together);
    DeliveryIntent::WhenIdle(mode)
}

/// Parse optional `when_idle_mode` from cross-machine relay `meta` (strict: falls back to
/// `Together` only when missing or null; unknown string values degrade safely to `Together`).
pub fn idle_mode_from_relay_meta(meta: &Value) -> IdleMode {
    meta.get("when_idle_mode")
        .and_then(Value::as_str)
        .and_then(IdleMode::parse_str)
        .unwrap_or(IdleMode::Together)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ExpiryPatch {
    Keep,
    ClearToNever,
    SetTimestamp(String),
}

/// Validate and normalize tri-state `expires_at` input for send or edit operations.
pub fn parse_expiry_input(
    raw_field: Option<&Value>,
    intent: DeliveryIntent,
    origin_kind: &str,
    now: DateTime<Utc>,
    allow_omitted_keep: bool,
) -> Result<ExpiryPatch, EngineError> {
    let allow_null = intent.is_when_idle() || origin_kind == "external_event";
    match raw_field {
        None => {
            if allow_omitted_keep {
                Ok(ExpiryPatch::Keep)
            } else {
                let default_iso = (now + Duration::milliseconds(DEFAULT_EXPIRES_MS))
                    .to_rfc3339_opts(SecondsFormat::Millis, true);
                Ok(ExpiryPatch::SetTimestamp(default_iso))
            }
        }
        Some(Value::Null) => {
            if !allow_null {
                return Err(EngineError::invalid_input(
                    "仅 when_idle 或外部事件消息允许 expires_at=null（永不过期）",
                ));
            }
            Ok(ExpiryPatch::ClearToNever)
        }
        Some(Value::String(s)) => {
            let trimmed = s.trim();
            if trimmed.is_empty() {
                return Err(EngineError::invalid_input("expires_at 不能为空字符串"));
            }
            let parsed = DateTime::parse_from_rfc3339(trimmed)
                .map_err(|_| EngineError::invalid_input("expires_at 必须是合法 RFC3339 时间戳"))?;
            let utc = parsed.to_utc();
            if utc <= now {
                return Err(EngineError::invalid_input("expires_at 必须晚于当前时间"));
            }
            Ok(ExpiryPatch::SetTimestamp(
                utc.to_rfc3339_opts(SecondsFormat::Millis, true),
            ))
        }
        Some(_) => Err(EngineError::invalid_input(
            "expires_at 必须为 RFC3339 时间戳字符串或 null",
        )),
    }
}

/// Compute creation `payload_hash` backward-compatible with Plan 15..21.
/// - For `next_model_boundary` and `when_idle(together)` (default), matches the exact pre-Plan-22
///   JSON hash so legacy idempotent replays and existing tests remain bit-for-bit identical.
/// - For explicit `when_idle(sequential)`, includes `"when_idle_mode": "sequential"` so the same
///   `dedupe_key` cannot silently conflate `together` vs. `sequential`.
pub fn compute_creation_payload_hash(
    target_key: &str,
    text: &str,
    attachment_refs: &[String],
    intent: DeliveryIntent,
    in_reply_to: Option<&str>,
    reference_message_id: Option<&str>,
    cleanup_after_accepted: bool,
) -> String {
    let mut payload_fp = json!({
        "target_key": target_key,
        "text": text,
        "attachment_refs": attachment_refs,
        "delivery_policy": intent.policy_str(),
        "in_reply_to": in_reply_to,
    });
    if intent.is_when_idle_sequential() {
        payload_fp["when_idle_mode"] = json!("sequential");
    }
    if let Some(ref_id) = reference_message_id {
        payload_fp["reference_message_id"] = json!(ref_id);
    }
    if cleanup_after_accepted {
        payload_fp["cleanup_after_accepted"] = json!(true);
    }
    sha256_hex(payload_fp.to_string().as_bytes())
}

/// Compute current effective envelope digest (changes on every real `edit` of text, policy, mode,
/// or expiry; used for deterministic batch/singleton wire IDs and edit no-op detection).
pub fn compute_effective_envelope_hash(message: &Value) -> String {
    let env = &message["envelope"];
    let intent = intent_from_envelope(env);
    let fp = json!({
        "v": 2,
        "target_key": message.get("target_key").and_then(Value::as_str).unwrap_or(""),
        "text": env.get("text").and_then(Value::as_str).unwrap_or(""),
        "attachment_refs": env.get("attachment_refs").cloned().unwrap_or_else(|| json!([])),
        "delivery_policy": intent.policy_str(),
        "when_idle_mode": intent.idle_mode().map(IdleMode::as_str),
        "expires_at": env.get("expires_at").cloned().unwrap_or(Value::Null),
        "message_visibility": env.get("message_visibility").cloned().unwrap_or(Value::Null),
        "in_reply_to": env.get("in_reply_to").cloned().unwrap_or(Value::Null),
        "reference_message_id": env.get("reference_message_id").cloned().unwrap_or(Value::Null),
        "reply_required": env.get("reply_required").and_then(Value::as_bool).unwrap_or(false),
    });
    sha256_hex(fp.to_string().as_bytes())
}

/// Write or strip internal `_cc_idle_mode_v1` inside a target JSON object for zero-DDL event
/// subscription/delivery persistence (aligned with `_enqueued_principal_id`).
pub fn stamp_internal_event_idle_mode(target_json: &mut Value, mode: Option<IdleMode>) {
    if let Some(obj) = target_json.as_object_mut() {
        match mode {
            Some(IdleMode::Sequential) => {
                obj.insert(
                    EVENT_IDLE_MODE_INTERNAL_KEY.to_string(),
                    json!("sequential"),
                );
            }
            Some(IdleMode::Together) | None => {
                obj.remove(EVENT_IDLE_MODE_INTERNAL_KEY);
            }
        }
    }
}

/// Read internal `_cc_idle_mode_v1` from a stored event target JSON object.
pub fn read_internal_event_idle_mode(target_json: &Value) -> IdleMode {
    target_json
        .get(EVENT_IDLE_MODE_INTERNAL_KEY)
        .and_then(Value::as_str)
        .and_then(IdleMode::parse_str)
        .unwrap_or(IdleMode::Together)
}

/// Remove internal `_cc_idle_mode_v1` before exposing targets to clients or hashing user targets.
pub fn strip_internal_event_idle_mode(target_json: &mut Value) {
    if let Some(obj) = target_json.as_object_mut() {
        obj.remove(EVENT_IDLE_MODE_INTERNAL_KEY);
    }
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hex::encode(hasher.finalize())
}

/// RFC 4122 v5-shaped deterministic UUID derived from an arbitrary domain-separated seed.
pub fn deterministic_uuid_v5_like(seed: &[u8]) -> String {
    let digest = Sha256::digest(seed);
    let mut bytes = [0u8; 16];
    bytes.copy_from_slice(&digest[..16]);
    bytes[6] = (bytes[6] & 0x0f) | 0x50;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    uuid::Uuid::from_bytes(bytes).to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_a2_delivery_intents_and_rejects_invalid_combinations() {
        assert_eq!(
            parse_delivery_intent(None, None).unwrap(),
            DeliveryIntent::NextModelBoundary
        );
        assert_eq!(
            parse_delivery_intent(Some(&json!("when_idle")), None).unwrap(),
            DeliveryIntent::WhenIdle(IdleMode::Together)
        );
        assert_eq!(
            parse_delivery_intent(Some(&json!("when_idle")), Some(&json!("together"))).unwrap(),
            DeliveryIntent::WhenIdle(IdleMode::Together)
        );
        assert_eq!(
            parse_delivery_intent(Some(&json!("when_idle")), Some(&json!("sequential"))).unwrap(),
            DeliveryIntent::WhenIdle(IdleMode::Sequential)
        );
        // Mode attached to next_model_boundary must fail
        assert!(parse_delivery_intent(
            Some(&json!("next_model_boundary")),
            Some(&json!("together"))
        )
        .is_err());
        assert!(parse_delivery_intent(None, Some(&json!("sequential"))).is_err());
        // Explicit null or unknown mode must fail
        assert!(parse_delivery_intent(Some(&json!("when_idle")), Some(&Value::Null)).is_err());
        assert!(parse_delivery_intent(Some(&json!("when_idle")), Some(&json!("batch"))).is_err());
        assert!(parse_delivery_intent(Some(&json!("when_idle_sequential")), None).is_err());
    }

    #[test]
    fn creation_hash_matches_legacy_for_together_and_separates_sequential() {
        let h_default = compute_creation_payload_hash(
            "tk",
            "hello",
            &[],
            DeliveryIntent::WhenIdle(IdleMode::Together),
            None,
            None,
            false,
        );
        let h_legacy = sha256_hex(
            json!({
                "target_key": "tk",
                "text": "hello",
                "attachment_refs": [],
                "delivery_policy": "when_idle",
                "in_reply_to": null,
            })
            .to_string()
            .as_bytes(),
        );
        assert_eq!(h_default, h_legacy);

        let h_seq = compute_creation_payload_hash(
            "tk",
            "hello",
            &[],
            DeliveryIntent::WhenIdle(IdleMode::Sequential),
            None,
            None,
            false,
        );
        assert_ne!(h_default, h_seq);
    }

    #[test]
    fn expiry_validation_enforces_null_and_future_rules() {
        let now = Utc::now();
        let future = (now + Duration::minutes(10)).to_rfc3339();
        let past = (now - Duration::minutes(1)).to_rfc3339();

        assert_eq!(
            parse_expiry_input(
                Some(&Value::Null),
                DeliveryIntent::WhenIdle(IdleMode::Together),
                "agent_message",
                now,
                false
            )
            .unwrap(),
            ExpiryPatch::ClearToNever
        );
        assert!(parse_expiry_input(
            Some(&Value::Null),
            DeliveryIntent::NextModelBoundary,
            "agent_message",
            now,
            false
        )
        .is_err());
        assert!(parse_expiry_input(
            Some(&json!(past)),
            DeliveryIntent::WhenIdle(IdleMode::Together),
            "agent_message",
            now,
            false
        )
        .is_err());
        assert!(matches!(
            parse_expiry_input(
                Some(&json!(future)),
                DeliveryIntent::NextModelBoundary,
                "agent_message",
                now,
                false
            )
            .unwrap(),
            ExpiryPatch::SetTimestamp(_)
        ));
    }
}
