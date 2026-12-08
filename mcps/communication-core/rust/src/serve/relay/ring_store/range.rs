use std::collections::BTreeMap;

use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use super::{field_str, integer_or, list_tombstones, RelayResult, RelayRingStore};

#[derive(Default)]
struct Bucket {
    digest: [u8; 32],
    ids: Vec<String>,
}

impl RelayRingStore {
    pub fn get_range_summary(
        &self,
        entities: &[String],
        min_created_at_ms: i64,
    ) -> RelayResult<Value> {
        let entity_filter = if entities.is_empty() {
            None
        } else {
            Some(serde_json::to_string(entities)?)
        };
        let snapshot = self.connection.unchecked_transaction()?;
        let mut buckets = BTreeMap::<i64, Bucket>::new();
        let mut total_digest = [0; 32];
        let mut total_count = 0;
        {
            let mut statement = snapshot.prepare_cached(
                "SELECT msg_id, bucket_id, item_digest_blob FROM envelopes
                 WHERE created_at_ms >= ?2 AND (?1 IS NULL OR target_entity IN (SELECT value FROM json_each(?1)))
                 ORDER BY bucket_id ASC, msg_id ASC",
            )?;
            let mut rows = statement.query((&entity_filter, min_created_at_ms))?;
            while let Some(row) = rows.next()? {
                let digest: Vec<u8> = row.get(2)?;
                if digest.len() != 32 {
                    continue;
                }
                let bucket = buckets.entry(row.get(1)?).or_default();
                bucket.ids.push(row.get(0)?);
                xor_into(&mut bucket.digest, &digest);
                xor_into(&mut total_digest, &digest);
                total_count += 1;
            }
        }

        let mut states = Vec::new();
        let mut state_digest = [0; 32];
        {
            let mut statement = snapshot.prepare_cached(
                "SELECT raw_state_json FROM state_tracks WHERE updated_at_ms >= ?2
                 AND (?1 IS NULL OR target_entity IN (SELECT value FROM json_each(?1))
                     OR msg_id IN (SELECT msg_id FROM envelopes WHERE created_at_ms >= ?2
                        AND target_entity IN (SELECT value FROM json_each(?1))))
                 ORDER BY msg_id ASC, reporter_peer ASC",
            )?;
            let mut rows = statement.query((&entity_filter, min_created_at_ms))?;
            while let Some(row) = rows.next()? {
                let raw: String = row.get(0)?;
                if let Ok(state) = serde_json::from_str::<Value>(&raw) {
                    xor_into(&mut state_digest, &digest_state(&state));
                    states.push(state);
                }
            }
        }

        let tombstones = list_tombstones(&snapshot)?;
        snapshot.commit()?;
        let mut summaries = Vec::with_capacity(buckets.len());
        let mut ids_by_bucket = BTreeMap::new();
        for (bucket_id, bucket) in buckets {
            summaries.push(json!({"bucket_id": bucket_id, "count": bucket.ids.len(), "xor_hex": hex::encode(bucket.digest)}));
            ids_by_bucket.insert(bucket_id.to_string(), bucket.ids);
        }
        Ok(json!({
            "total_count": total_count,
            "total_xor_hex": hex::encode(total_digest),
            "state_xor_hex": hex::encode(state_digest),
            "states": states,
            "buckets": summaries,
            "bucketIdsMap": ids_by_bucket,
            "tombstones": tombstones,
        }))
    }
}

fn digest_state(state: &Value) -> [u8; 32] {
    let msg_id = field_str(state, "msg_id").unwrap_or("");
    let reporter = field_str(state, "reporter_peer").unwrap_or("");
    let stage = integer_or(state, "stage", 0).unwrap_or(0);
    let ack_seq = integer_or(state, "ack_seq", 0).unwrap_or(0);
    let result = field_str(state, "result").unwrap_or("");
    Sha256::digest(
        format!("CAT-STATE-DIGEST-V1|{msg_id}|{reporter}|{stage}|{ack_seq}|{result}").as_bytes(),
    )
    .into()
}

fn xor_into(target: &mut [u8; 32], digest: &[u8]) {
    for (byte, mask) in target.iter_mut().zip(digest) {
        *byte ^= mask;
    }
}
