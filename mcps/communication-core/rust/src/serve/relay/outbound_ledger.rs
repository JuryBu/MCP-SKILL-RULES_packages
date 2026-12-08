use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::crypto::sha256_hex;
use super::range_sync::{cloud_origin_meta_key, lock_ring};
use super::ring_store::{RelayRingStore, SharedRelayRingStore};
use super::{RelayError, RelayResult, RelaySendResult};

pub(super) type SendKey = (String, String);

#[derive(Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum Route {
    Primary,
    Fallback,
}

#[derive(Clone, Serialize, Deserialize)]
pub(super) struct RecordedSend {
    pub route: Route,
    pub digest: [u8; 32],
    pub result: Option<RelaySendResult>,
    pub reservation: String,
}

pub(super) struct OutboundLedger(SharedRelayRingStore);

impl OutboundLedger {
    pub(super) fn new(ring: SharedRelayRingStore) -> Self {
        Self(ring)
    }

    pub(super) fn ring(&self) -> SharedRelayRingStore {
        self.0.clone()
    }

    pub(super) fn read(&self, key: &SendKey) -> RelayResult<Option<RecordedSend>> {
        let storage_key = storage_key(key)?;
        let ring = lock_ring(&self.0).map_err(RelayError::unknown)?;
        parse_row(
            ring.get_meta_json(&storage_key)
                .map_err(RelayError::unknown)?,
        )
    }

    pub(super) fn write(&self, key: &SendKey, receipt: &RecordedSend) -> RelayResult<()> {
        let storage_key = storage_key(key)?;
        let mut ring = lock_ring(&self.0).map_err(RelayError::unknown)?;
        let previous = parse_row(
            ring.get_meta_json(&storage_key)
                .map_err(RelayError::unknown)?,
        )?;
        if previous.as_ref().is_some_and(|stored| {
            stored.reservation != receipt.reservation
                || stored.digest != receipt.digest
                || stored.result.is_some()
        }) {
            return Err(RelayError::new(
                "relay_outcome_unknown",
                "an existing relay disposition must be checked before redispatch",
            )
            .unknown());
        }
        ring.set_meta_json(&storage_key, &serde_json::to_value(receipt)?)
            .map_err(RelayError::unknown)
    }

    pub(super) fn clear_pending(&self, key: &SendKey, reservation: &str) -> RelayResult<bool> {
        let storage_key = storage_key(key)?;
        let mut ring = lock_ring(&self.0).map_err(RelayError::unknown)?;
        let stored = parse_row(
            ring.get_meta_json(&storage_key)
                .map_err(RelayError::unknown)?,
        )?;
        if let Some(stored) = stored {
            if stored.reservation != reservation || stored.result.is_some() {
                return Ok(false);
            }
            ring.delete_meta_json(&storage_key)
                .map_err(RelayError::unknown)?;
        }
        Ok(true)
    }
}

fn storage_key(key: &SendKey) -> RelayResult<String> {
    Ok(format!(
        "rust_core_outbound_v1:{}",
        sha256_hex(&serde_json::to_vec(key)?)
    ))
}

fn parse_row(value: Option<Value>) -> RelayResult<Option<RecordedSend>> {
    value
        .map(|raw| {
            serde_json::from_value(raw).map_err(|_| {
                RelayError::new(
                    "relay_outbound_ledger",
                    "an outbound relay disposition could not be read",
                )
                .unknown()
            })
        })
        .transpose()
}

pub(super) fn record_cloud_origin(ring: &mut RelayRingStore, envelope: &Value) -> RelayResult<()> {
    let relay_id = envelope["msg_id"]
        .as_str()
        .filter(|value| !value.is_empty())
        .ok_or_else(|| {
            RelayError::new(
                "ENVELOPE_INVALID",
                "an outbound relay disposition lacks its original id",
            )
            .before_send()
        })?;
    let origin = json!({
        "msg_id":relay_id,
        "from_peer":envelope["from_peer"],
        "target_entity":envelope["target_entity"],
        "dedupe_key":envelope["dedupe_key"],
    });
    let key = cloud_origin_meta_key(relay_id);
    if let Some(existing) = ring.get_meta_json(&key)? {
        if existing != origin {
            return Err(RelayError::new(
                "relay_dedupe_conflict",
                "outbound relay id belongs to a different origin",
            )
            .before_send());
        }
        return Ok(());
    }
    ring.set_meta_json(&key, &origin)
}

pub(super) fn forget_cloud_origin(ring: &mut RelayRingStore, relay_id: &str) -> RelayResult<()> {
    ring.delete_meta_json(&cloud_origin_meta_key(relay_id))?;
    Ok(())
}

pub(super) fn read_cloud_origin(
    ring: &RelayRingStore,
    relay_id: &str,
) -> RelayResult<Option<Value>> {
    if let Some(envelope) = ring.get_envelope(relay_id)? {
        return Ok(Some(envelope));
    }
    Ok(ring
        .get_meta_json(&cloud_origin_meta_key(relay_id))?
        .filter(|origin| {
            origin["msg_id"] == relay_id
                && origin["from_peer"]
                    .as_str()
                    .is_some_and(|value| !value.is_empty())
                && origin["target_entity"]
                    .as_str()
                    .is_some_and(|value| !value.is_empty())
                && origin["dedupe_key"]
                    .as_str()
                    .is_some_and(|value| !value.is_empty())
        }))
}
