use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Barrier;

use comm_core::serve::relay::ring_store::{
    EnvelopeListOptions, EnvelopeOrder, RelayEnvelopeRow, RelayRingStore, RingStoreLimits,
    BUCKET_MS, MAX_ENVELOPE_PAGE,
};
use rusqlite::Connection;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use uuid::Uuid;

const EPOCH: i64 = BUCKET_MS * 2;

fn envelope(id: &str, peer: &str, dedupe: &str, target: &str, created: i64) -> Value {
    json!({
        "msg_id": id, "from_peer": peer, "dedupe_key": dedupe, "target_entity": target,
        "created_at_ms": created, "plain_sha256": hex::encode(Sha256::digest(id.as_bytes())),
        "ciphertext_b64": "c3ludGhldGlj", "origin_kind": "agent_peer"
    })
}

fn update(
    id: &str,
    reporter: &str,
    target: &str,
    stage: i64,
    ack: i64,
    result: &str,
    when: i64,
) -> Value {
    json!({
        "msg_id": id, "reporter_peer": reporter, "target_entity": target, "from_peer": "peer-a",
        "stage": stage, "ack_seq": ack, "result": result, "updated_at_ms": when
    })
}

fn cursors(rows: &[RelayEnvelopeRow]) -> Vec<i64> {
    rows.iter().map(|row| row.local_cursor_seq).collect()
}

struct TestRing {
    dir: PathBuf,
    path: PathBuf,
}

impl TestRing {
    fn new() -> Self {
        let dir = std::env::temp_dir().join(format!("comm-core-serve-ring-{}", Uuid::new_v4()));
        std::fs::create_dir(&dir).unwrap();
        let path = dir.join("synthetic.sqlite");
        Self { dir, path }
    }
}

impl Drop for TestRing {
    fn drop(&mut self) {
        for file in [
            "synthetic.sqlite",
            "synthetic.sqlite-wal",
            "synthetic.sqlite-shm",
            "synthetic.sqlite-journal",
        ] {
            let _ = std::fs::remove_file(self.dir.join(file));
        }
        let _ = std::fs::remove_dir(&self.dir);
    }
}

#[test]
fn duplicate_id_and_peer_key_preserve_the_original_payload_digest_and_cursor() {
    let mut store = RelayRingStore::open_in_memory().unwrap();
    let original = envelope("original", "peer-a", "key", "P_target", EPOCH);
    assert!(store.put_envelope(&original, EPOCH).unwrap());
    let mut changed = original.clone();
    changed["plain_sha256"] = json!("other-hash");
    assert!(!store
        .put_envelope_with_logical_entity(&changed, EPOCH, Some(" dialog "))
        .unwrap());
    assert!(!store
        .put_envelope(
            &envelope("other-id", "peer-a", "key", "P_target", EPOCH),
            EPOCH
        )
        .unwrap());
    let independent = envelope("other-id", "peer-b", "key", "P_target", EPOCH);
    assert!(store.put_envelope(&independent, EPOCH).unwrap());
    let row = store.get_envelope_row("original").unwrap().unwrap();
    assert_eq!(row.envelope, original);
    assert_eq!(row.local_cursor_seq, 1);
    assert_eq!(row.logical_entity.as_deref(), Some("dialog"));
    assert_eq!(
        store
            .get_envelopes_by_ids(&[
                "other-id".into(),
                "missing".into(),
                "original".into(),
                "other-id".into()
            ])
            .unwrap(),
        vec![independent.clone(), original, independent]
    );
    assert_eq!(store.cursor_high_water().unwrap(), 2);
    assert!(store.delete_envelope("other-id").unwrap());
    assert!(store.delete_envelope("original").unwrap());
    assert!(store.set_meta_json("next_cursor_seq", &json!(1)).is_err());
    assert_eq!(store.cursor_high_water().unwrap(), 2);
    assert!(store
        .put_envelope(
            &envelope("after-gap", "peer-a", "key", "P_target", EPOCH),
            EPOCH
        )
        .unwrap());
    assert_eq!(
        cursors(&store.list_envelopes_after(0, 50).unwrap()),
        vec![3]
    );
}

#[test]
fn meta_delete_key_range_is_inclusive_ordered_bounded_and_protects_cursor() {
    let mut store = RelayRingStore::open_in_memory().unwrap();
    let item = envelope("cursor", "peer-a", "key", "P_target", EPOCH);
    assert!(store.put_envelope(&item, EPOCH).unwrap());
    assert!(store.delete_envelope("cursor").unwrap());
    for key in [
        "receipt/a/02",
        "receipt/a/01",
        "receipt/a/03",
        "receipt/ab/01",
    ] {
        store.set_meta_json(key, &json!(true)).unwrap();
    }
    assert_eq!(
        store
            .delete_meta_key_range("receipt/a/01", "receipt/a/03", 0)
            .unwrap(),
        0
    );
    assert_eq!(
        store
            .delete_meta_key_range("receipt/a/03", "receipt/a/01", 2)
            .unwrap(),
        0
    );
    assert_eq!(
        store
            .delete_meta_key_range("receipt/a/01", "receipt/a/03", 1)
            .unwrap(),
        1
    );
    assert_eq!(store.get_meta_json("receipt/a/01").unwrap(), None);
    assert_eq!(
        store.get_meta_json("receipt/a/02").unwrap(),
        Some(json!(true))
    );
    assert_eq!(
        store
            .delete_meta_key_range("receipt/a/02", "receipt/a/03", 2)
            .unwrap(),
        2
    );
    assert_eq!(store.get_meta_json("receipt/a/03").unwrap(), None);
    assert!(store.delete_meta_json("receipt/ab/01").unwrap());
    assert!(!store.delete_meta_json("receipt/ab/01").unwrap());
    assert!(store.delete_meta_json("next_cursor_seq").is_err());
    assert_eq!(store.delete_meta_key_range("", "z", usize::MAX).unwrap(), 0);
    assert_eq!(store.cursor_high_water().unwrap(), 1);
}

#[test]
fn cursor_page_is_bounded_and_filters_keep_node_ordering() {
    let mut store = RelayRingStore::open_in_memory().unwrap();
    for counter in 1..=505 {
        let id = format!("m-{counter:03}");
        let target = match counter {
            502 => "L_catlink_rpc:internal",
            503 => "L_catlink_owner_sync",
            _ => "P_target",
        };
        let logical = match counter {
            504 => Some("sys:transfer_tombstone"),
            505 => Some("dialog"),
            _ => None,
        };
        let mut item = envelope(&id, "peer-a", &id, target, EPOCH);
        if counter == 501 {
            item["origin_kind"] = json!("system_control");
        }
        assert!(store
            .put_envelope_with_logical_entity(&item, EPOCH, logical)
            .unwrap());
    }
    let full = store.list_envelopes_after(0, usize::MAX).unwrap();
    assert_eq!(full.len(), MAX_ENVELOPE_PAGE);
    assert_eq!(
        cursors(&store.list_envelopes_after(500, 50).unwrap()),
        vec![501, 502, 503, 504, 505]
    );
    let latest = EnvelopeListOptions {
        limit: 2,
        latest: true,
        ..Default::default()
    };
    assert_eq!(
        cursors(&store.list_envelopes(latest).unwrap()),
        vec![504, 505]
    );
    let before = EnvelopeListOptions {
        before_cursor: Some(500),
        limit: 2,
        order: EnvelopeOrder::Desc,
        ..Default::default()
    };
    assert_eq!(
        cursors(&store.list_envelopes(before).unwrap()),
        vec![499, 498]
    );
    let replay = EnvelopeListOptions {
        since_cursor: 499,
        exclude_system_control: true,
        ..Default::default()
    };
    assert_eq!(
        cursors(&store.list_envelopes(replay).unwrap()),
        vec![500, 505]
    );
    let logical = EnvelopeListOptions {
        target_entity: Some("dialog"),
        match_logical_entity: true,
        ..Default::default()
    };
    assert_eq!(cursors(&store.list_envelopes(logical).unwrap()), vec![505]);
    assert!(store
        .list_envelopes(EnvelopeListOptions {
            unassigned_only: true,
            ..logical
        })
        .unwrap()
        .is_empty());
    assert!(store
        .has_older_envelopes(EnvelopeListOptions {
            before_cursor: Some(506),
            ..logical
        })
        .unwrap());
    assert!(!store
        .has_older_envelopes(EnvelopeListOptions {
            before_cursor: Some(505),
            ..logical
        })
        .unwrap());
}

#[test]
fn range_scope_state_order_and_tombstone_merge_match_node() {
    let mut store = RelayRingStore::open_in_memory().unwrap();
    let alpha = envelope("alpha", "peer-a", "alpha", "P_x", EPOCH);
    let beta = envelope("beta", "peer-a", "beta", "P_x", EPOCH - 1);
    let gamma = envelope("gamma", "peer-b", "gamma", "P_y", EPOCH + 1);
    for item in [&alpha, &beta, &gamma] {
        assert!(store.put_envelope(item, EPOCH).unwrap());
    }
    assert!(store
        .upsert_state_track(&update(
            "alpha",
            "reporter-b",
            "P_y",
            5,
            4,
            "processing",
            EPOCH
        ))
        .unwrap());
    assert!(!store
        .upsert_state_track(&update("alpha", "reporter-b", "P_y", 4, 99, "done", EPOCH))
        .unwrap());
    assert!(store
        .upsert_state_track(&update("alpha", "reporter-b", "P_y", 5, 4, "done", EPOCH))
        .unwrap());
    assert!(!store
        .upsert_state_track(&update("alpha", "reporter-b", "P_y", 5, 5, "failed", EPOCH))
        .unwrap());
    assert!(store
        .upsert_state_track(&update("orphan", "reporter-a", "P_x", 2, 0, "", EPOCH))
        .unwrap());
    assert!(store
        .upsert_state_track(&update(
            "old-orphan",
            "reporter-a",
            "P_x",
            2,
            0,
            "",
            EPOCH - 1
        ))
        .unwrap());
    assert!(store
        .upsert_state_track(&update("gamma", "reporter-a", "P_y", 2, 0, "", EPOCH))
        .unwrap());
    let summary = store
        .get_range_summary(&["P_x".into(), "P_x".into()], EPOCH)
        .unwrap();
    let alpha_digest = hex::encode(Sha256::digest(
        format!("alpha|{}", alpha["plain_sha256"].as_str().unwrap()).as_bytes(),
    ));
    let state_alpha = Sha256::digest(b"CAT-STATE-DIGEST-V1|alpha|reporter-b|5|4|done");
    let state_orphan = Sha256::digest(b"CAT-STATE-DIGEST-V1|orphan|reporter-a|2|0|");
    let state_xor: Vec<u8> = state_alpha
        .iter()
        .zip(state_orphan.iter())
        .map(|(left, right)| left ^ right)
        .collect();
    assert_eq!(summary["total_count"], 1);
    assert_eq!(summary["bucketIdsMap"], json!({"2": ["alpha"]}));
    assert_eq!(
        summary["buckets"],
        json!([{"bucket_id": 2, "count": 1, "xor_hex": alpha_digest}])
    );
    assert_eq!(summary["total_xor_hex"], alpha_digest);
    assert_eq!(summary["state_xor_hex"], hex::encode(state_xor));
    assert_eq!(summary["states"][0]["msg_id"], "alpha");
    assert_eq!(summary["states"][1]["msg_id"], "orphan");
    assert_eq!(
        store.list_outbound_target_entities("peer-a", 0).unwrap(),
        vec!["P_x"]
    );

    let result = store
        .merge_tombstones(&[
            json!({"kind": "msg", "target_id": "alpha", "deleted_at_ms": EPOCH + 2}),
            json!({"kind": "message", "target_id": "alpha", "deleted_at_ms": EPOCH + 1}),
            json!({"kind": "entity", "target_id": "P_y", "deleted_at_ms": EPOCH + 1}),
            json!({"kind": "unrecognized", "target_id": "beta"}),
        ])
        .unwrap();
    assert_eq!((result.merged, result.purged_envelopes), (3, 2));
    assert_eq!(
        store.list_tombstones().unwrap(),
        vec![
            json!({"kind": "entity", "target_id": "P_y", "deleted_at_ms": EPOCH + 1}),
            json!({"kind": "message", "target_id": "alpha", "deleted_at_ms": EPOCH + 2}),
        ]
    );
    assert!(store
        .get_states_for_messages(&["alpha".into(), "gamma".into()])
        .unwrap()
        .is_empty());
    assert!(!store.put_envelope(&alpha, EPOCH).unwrap());
    assert!(!store
        .upsert_state_track(&update("gamma", "reporter-a", "P_y", 5, 2, "done", EPOCH))
        .unwrap());
    assert_eq!(
        store.get_range_summary(&["P_y".into()], EPOCH).unwrap()["total_xor_hex"],
        "0".repeat(64)
    );
}

#[test]
fn recent_inbound_states_replay_only_matching_outbound_tracks_in_bounded_order() {
    let db = TestRing::new();
    let mut store = RelayRingStore::open(&db.path).unwrap();
    for (id, sender, target) in [
        ("out-a", "peer-a", "M_remote"),
        ("out-b", "peer-a", "M_remote"),
        ("inbound", "peer-b", "M_remote"),
        ("peer-sync", "peer-a", "L_catlink_owner_sync"),
    ] {
        assert!(store
            .put_envelope(&envelope(id, sender, id, target, EPOCH), EPOCH)
            .unwrap());
    }
    for (id, reporter, target, stage, sender) in [
        ("absent", "M_remote", "M_remote", 3, "peer-a"),
        ("inbound", "M_remote", "M_remote", 3, "peer-b"),
        ("out-a", "wrong-sender", "M_remote", 3, "peer-b"),
        ("out-a", "wrong-target", "M_else", 3, "peer-a"),
        ("out-a", "cloud-store", "M_remote", 1, "peer-a"),
        ("out-a", "machine-received", "M_remote", 2, "peer-a"),
        ("out-a", "peer-a", "M_remote", 4, "peer-a"),
        ("out-a", "peer-a#job", "M_remote", 5, "peer-a"),
        ("out-a", "peer-a:sync", "M_remote", 5, "peer-a"),
        ("out-a", " \t", "M_remote", 4, "peer-a"),
        ("out-a", "L_catlink_owner_sync", "M_remote", 4, "peer-a"),
        ("peer-sync", "M_remote", "L_catlink_owner_sync", 3, "peer-a"),
    ] {
        let mut state = update(id, reporter, target, stage, 1, "done", EPOCH + 10);
        state["from_peer"] = json!(sender);
        assert!(store.upsert_state_track(&state).unwrap());
    }
    for (id, reporter, stage, timestamp) in [
        ("out-b", "M_remote", 4, EPOCH),
        ("out-a", "M_remote#next", 5, EPOCH),
        ("out-a", "M_remote", 3, EPOCH),
        ("out-b", "M_remote#first", 5, EPOCH + 1),
    ] {
        assert!(store
            .upsert_state_track(&update(
                id, reporter, "M_remote", stage, 1, "done", timestamp
            ))
            .unwrap());
    }
    drop(store);
    let mut store = RelayRingStore::open(&db.path).unwrap();
    assert!(store
        .list_recent_inbound_states("peer-a", 0)
        .unwrap()
        .is_empty());
    let recent = store.list_recent_inbound_states("peer-a", 128).unwrap();
    let keys: Vec<_> = recent
        .iter()
        .map(|state| {
            (
                state["msg_id"].as_str().unwrap(),
                state["reporter_peer"].as_str().unwrap(),
            )
        })
        .collect();
    assert_eq!(
        keys,
        vec![
            ("out-b", "M_remote#first"),
            ("out-a", "M_remote"),
            ("out-a", "M_remote#next"),
            ("out-b", "M_remote"),
        ]
    );
    assert_eq!(
        store.list_recent_inbound_states("peer-a", 2).unwrap(),
        recent[..2]
    );
    for index in 0..130 {
        let reporter = format!("M_remote#job-{index:03}");
        assert!(store
            .upsert_state_track(&update(
                "out-b",
                &reporter,
                "M_remote",
                5,
                1,
                "done",
                EPOCH + 20 + index,
            ))
            .unwrap());
    }
    let capped = store
        .list_recent_inbound_states("peer-a", usize::MAX)
        .unwrap();
    assert_eq!(capped.len(), 128);
    assert_eq!(capped[0]["reporter_peer"], "M_remote#job-129");
    assert_eq!(capped[127]["reporter_peer"], "M_remote#job-002");
}

#[test]
fn exact_inbound_confirmation_preserves_new_versions_and_survives_reopen() {
    let db = TestRing::new();
    let item = envelope("orig|\"key", "peer-a", "key", "M_remote", EPOCH);
    let id = item["msg_id"].as_str().unwrap();
    let reporter = "M_remote#local-42";
    let mut first = update(id, reporter, "M_remote", 5, 7, "processing", EPOCH);
    first["meta"]["local_message_id"] = json!("local-42");
    let mut next = first.clone();
    next["result"] = json!("done");
    next["updated_at_ms"] = json!(EPOCH + 1);
    let receipt_key = format!("rust_core_state_v1:{}", json!(["peer-a", id, reporter]));
    {
        let mut store = RelayRingStore::open(&db.path).unwrap();
        assert!(store.put_envelope(&item, EPOCH).unwrap());
        assert!(store.upsert_state_track(&first).unwrap());
        let listed = store.list_unconsumed_inbound_states("peer-a", 1).unwrap();
        assert_eq!(listed[0]["result"], "processing");
        assert!(store.confirm_inbound_state("peer-a", &listed[0]).unwrap());
        assert_eq!(
            store.get_meta_json(&receipt_key).unwrap(),
            Some(json!([5, 7, "processing"]))
        );
    }
    {
        let mut store = RelayRingStore::open(&db.path).unwrap();
        assert!(store
            .list_unconsumed_inbound_states("peer-a", 128)
            .unwrap()
            .is_empty());
        assert!(store.upsert_state_track(&next).unwrap());
        assert!(!store.confirm_inbound_state("peer-a", &first).unwrap());
        let listed = store.list_unconsumed_inbound_states("peer-a", 128).unwrap();
        assert_eq!(listed[0]["result"], "done");
        assert!(store.confirm_inbound_state("peer-a", &listed[0]).unwrap());
        assert!(!store.confirm_inbound_state("peer-a", &first).unwrap());
        assert_eq!(
            store.get_meta_json(&receipt_key).unwrap(),
            Some(json!([5, 7, "done"]))
        );
    }
    let mut store = RelayRingStore::open(&db.path).unwrap();
    assert!(store
        .list_unconsumed_inbound_states("peer-a", 128)
        .unwrap()
        .is_empty());
    assert!(store.delete_envelope(id).unwrap());
    assert_eq!(
        store
            .prune_orphan_inbound_state_receipts("peer-a", 128)
            .unwrap(),
        0
    );
    assert!(store.get_meta_json(&receipt_key).unwrap().is_some());
    assert!(store.put_envelope(&item, EPOCH).unwrap());
    assert!(store.upsert_state_track(&next).unwrap());
    assert!(store
        .list_unconsumed_inbound_states("peer-a", 128)
        .unwrap()
        .is_empty());
    store
        .merge_tombstones(&[json!({"kind":"message", "target_id":id, "deleted_at_ms":EPOCH + 2})])
        .unwrap();
    assert_eq!(
        store
            .prune_orphan_inbound_state_receipts("peer-b", 128)
            .unwrap(),
        0
    );
    assert_eq!(
        store
            .prune_orphan_inbound_state_receipts("peer-a", 1)
            .unwrap(),
        1
    );
    assert!(store.get_meta_json(&receipt_key).unwrap().is_none());
    drop(store);
    let mut reopened = RelayRingStore::open(&db.path).unwrap();
    assert!(!reopened.put_envelope(&item, EPOCH).unwrap());
    assert!(!reopened.upsert_state_track(&next).unwrap());
    assert!(reopened
        .list_unconsumed_inbound_states("peer-a", 128)
        .unwrap()
        .is_empty());
}

#[test]
fn consumed_inbound_tracks_and_bad_reporters_do_not_hide_older_pending_states() {
    let mut store = RelayRingStore::open_in_memory().unwrap();
    let item = envelope("original", "peer-a", "key", "M_remote", EPOCH);
    assert!(store.put_envelope(&item, EPOCH).unwrap());
    assert!(store
        .upsert_state_track(&update("original", "M_remote", "M_remote", 3, 1, "", EPOCH,))
        .unwrap());
    for index in 0..130 {
        let suffix = format!("valid-{index:03}");
        let reporter = format!("M_remote#{suffix}");
        let mut state = update("original", &reporter, "M_remote", 5, 1, "done", EPOCH + 1);
        state["meta"]["local_message_id"] = json!(suffix);
        assert!(store.upsert_state_track(&state).unwrap());
        assert!(store.confirm_inbound_state("peer-a", &state).unwrap());
        let invalid_reporter = format!("M_remote#bad-{index:03}");
        let mut invalid = update(
            "original",
            &invalid_reporter,
            "M_remote",
            5,
            1,
            "done",
            EPOCH + 2,
        );
        invalid["meta"]["local_message_id"] = json!("wrong-message");
        assert!(store.upsert_state_track(&invalid).unwrap());
        assert!(!store.confirm_inbound_state("peer-a", &invalid).unwrap());
    }
    let forged = update("original", "M_other", "M_remote", 5, 1, "done", EPOCH + 3);
    assert!(store.upsert_state_track(&forged).unwrap());
    assert!(!store.confirm_inbound_state("peer-a", &forged).unwrap());
    let current = store.list_unconsumed_inbound_states("peer-a", 128).unwrap();
    assert_eq!(current.len(), 1);
    assert_eq!(current[0]["reporter_peer"], "M_remote");
    assert_eq!(current[0]["stage"], 3);
}

#[test]
fn ttl_and_capacity_keep_distinct_state_pruning_rules() {
    let limits = RingStoreLimits {
        max_entries: 2,
        max_bytes: 64 * 1024,
        ttl_ms: 10,
    };
    let mut store = RelayRingStore::open_in_memory_with_limits(limits).unwrap();
    let old = envelope("ttl", "peer-a", "ttl", "P_target", 90);
    assert!(store.put_envelope(&old, 100).unwrap());
    assert!(store
        .upsert_state_track(&update("ttl", "fresh", "P_target", 3, 0, "", 100))
        .unwrap());
    assert!(store
        .upsert_state_track(&update("ttl", "stale", "P_target", 3, 0, "", 90))
        .unwrap());
    assert_eq!(store.prune(101).unwrap().removed, 1);
    assert_eq!(
        store.get_states_for_message("ttl").unwrap()[0]["reporter_peer"],
        "fresh"
    );

    for id in ["inserted-first", "inserted-second", "inserted-third"] {
        assert!(store
            .put_envelope(&envelope(id, "peer-a", id, "P_target", 103), 103)
            .unwrap());
        assert!(store
            .upsert_state_track(&update(id, "r", "P_target", 3, 0, "", 103))
            .unwrap());
    }
    assert_eq!(
        cursors(&store.list_envelopes_after(0, 50).unwrap()),
        vec![3, 4]
    );
    assert!(store
        .get_states_for_message("inserted-first")
        .unwrap()
        .is_empty());
    let item = envelope("bytes", "peer-a", "bytes", "P_target", 103);
    let mut tiny = RelayRingStore::open_in_memory_with_limits(RingStoreLimits {
        max_bytes: serde_json::to_vec(&item).unwrap().len() as i64 - 1,
        ..limits
    })
    .unwrap();
    assert!(tiny.put_envelope(&item, 103).unwrap());
    assert!(tiny.get_envelope("bytes").unwrap().is_none());
    assert_eq!(tiny.cursor_high_water().unwrap(), 1);
}

#[test]
fn failed_insert_and_tombstone_transaction_leave_original_data_and_high_water() {
    let db = TestRing::new();
    let mut store = RelayRingStore::open_with_limits(
        &db.path,
        RingStoreLimits {
            max_entries: 1,
            ..Default::default()
        },
    )
    .unwrap();
    let original = envelope("keep", "peer-a", "keep", "P_target", EPOCH);
    assert!(store.put_envelope(&original, EPOCH).unwrap());
    let fault = Connection::open(&db.path).unwrap();
    fault
        .execute_batch(
            "CREATE TRIGGER refuse_old_delete BEFORE DELETE ON envelopes
         WHEN OLD.msg_id = 'keep' BEGIN SELECT RAISE(ABORT, 'synthetic write error'); END;",
        )
        .unwrap();
    let next = envelope("new", "peer-a", "new", "P_target", EPOCH);
    let error = store.put_envelope(&next, EPOCH).unwrap_err();
    assert!(!error.message.contains("synthetic write error"));
    let batch = [
        json!({"kind":"message", "target_id":"absent", "deleted_at_ms":EPOCH}),
        json!({"kind":"message", "target_id":"keep", "deleted_at_ms":EPOCH}),
    ];
    assert!(store.merge_tombstones(&batch).is_err());
    assert_eq!(store.cursor_high_water().unwrap(), 1);
    assert_eq!(store.get_envelope("keep").unwrap(), Some(original));
    assert!(store.get_envelope("new").unwrap().is_none());
    assert!(store.list_tombstones().unwrap().is_empty());
    fault
        .execute_batch("DROP TRIGGER refuse_old_delete")
        .unwrap();
    assert!(store.put_envelope(&next, EPOCH).unwrap());
    assert_eq!(
        cursors(&store.list_envelopes_after(0, 50).unwrap()),
        vec![2]
    );
}

#[test]
fn independent_writers_allocate_a_single_cursor_for_the_same_dedupe_key() {
    let db = TestRing::new();
    let mut first = RelayRingStore::open(&db.path).unwrap();
    let mut second = RelayRingStore::open(&db.path).unwrap();
    let barrier = Barrier::new(2);
    std::thread::scope(|threads| {
        let one = threads.spawn(|| {
            barrier.wait();
            first
                .put_envelope(&envelope("one", "peer", "shared", "P_target", EPOCH), EPOCH)
                .unwrap()
        });
        let two = threads.spawn(|| {
            barrier.wait();
            second
                .put_envelope(&envelope("two", "peer", "shared", "P_target", EPOCH), EPOCH)
                .unwrap()
        });
        assert_ne!(one.join().unwrap(), two.join().unwrap());
    });
    assert_eq!(first.cursor_high_water().unwrap(), 1);
    assert_eq!(
        cursors(&second.list_envelopes_after(0, 50).unwrap()),
        vec![1]
    );
}

const NODE_ROUND_TRIP: &str = r#"
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
const [mode, modulePath, dbPath, time] = process.argv.slice(1);
const { RelayRingStore } = await import(pathToFileURL(modulePath).href);
const epoch = Number(time);
const item = (msg_id, dedupe_key, created_at_ms) => ({
  msg_id, dedupe_key, created_at_ms, from_peer: 'node-peer', target_entity: 'P_rust',
  origin_kind: 'agent_peer', plain_sha256: '7'.repeat(64), ciphertext_b64: 'c3ludGhldGlj',
});
const ring = new RelayRingStore(dbPath);
const summary = () => {
  const { bucketIdsMap, ...wire } = ring.getRangeSummary({ entities: ['P_rust'], minCreatedAtMs: epoch });
  return { ...wire, bucketIdsMap: Object.fromEntries(bucketIdsMap) };
};
let result;
if (mode === 'write') {
  assert.equal(ring.putEnvelope(item('node-a', 'shared', epoch), epoch, { logicalEntity: 'dialog' }).localCursorSeq, 1);
  assert.equal(ring.putEnvelope(item('node-b', 'secondary', epoch + 21600000), epoch).localCursorSeq, 2);
  assert.equal(ring.upsertStateTrack({msg_id:'node-a', reporter_peer:'node-peer', target_entity:'P_else',
    from_peer:'node-peer', stage:5, ack_seq:1, result:'processing', updated_at_ms:epoch}).updated, true);
  ring.addTombstone({kind:'entity', target_id:'P_gone', deleted_at_ms:epoch});
  ring.setMetaJson('synthetic-meta', { marker: 'node' });
  ring.saveManifest({epoch: 17, nodes: []});
  result = { summary: summary() };
} else if (mode === 'read') {
  assert.equal(ring.getEnvelope('rust-c').localCursorSeq, 3);
  assert.equal(ring.getEnvelope('rust-c').logicalEntity, 'rust-dialog');
  assert.equal(ring.getEnvelope('node-a').envelope.plain_sha256, '7'.repeat(64));
  assert.equal(ring.getStatesForMessage('node-a')[0].result, 'done');
  assert.deepEqual(ring.getMetaJson('synthetic-meta'), { marker: 'rust' });
  assert.equal(ring.loadManifest().epoch, 18);
  assert.equal(ring.getConversationPref('synthetic-pref').read_cursor_seq, 9);
  result = { summary: summary() };
  assert.equal(ring.mergeTombstones([{kind:'message', target_id:'rust-c', deleted_at_ms:epoch+1}]).purgedEnvelopes, 1);
  assert.equal(ring.putEnvelope(item('node-d', 'new', epoch + 1), epoch).localCursorSeq, 4);
} else {
  assert.equal(ring.getEnvelope('rust-schema').localCursorSeq, 1);
  assert.equal(ring.getConversationPref('legacy-pref').read_cursor_seq, 8);
  assert.equal(ring.getUploadCacheEntry('legacy-upload').scope, 'upload');
  result = { summary: summary() };
}
ring.close();
const db = new DatabaseSync(dbPath);
if (mode === 'write') {
  db.exec("INSERT INTO conversation_prefs(entity_id,read_cursor_seq,updated_at_ms) VALUES('synthetic-pref',9,10);" +
          "CREATE TABLE preserved_sequence (seq INTEGER PRIMARY KEY AUTOINCREMENT, payload TEXT);" +
          "INSERT INTO preserved_sequence(payload) VALUES ('synthetic'); DELETE FROM preserved_sequence;");
} else if (mode === 'read') {
  assert.equal(db.prepare("INSERT INTO preserved_sequence(payload) VALUES ('synthetic-resumed')").run().lastInsertRowid, 2);
}
db.close();
console.log(JSON.stringify(result));
"#;

fn node_check(mode: &str, path: &Path) -> Value {
    let node_ring =
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../../cloud-relay/src/ring-store.mjs");
    let output = Command::new("node")
        .args(["--input-type=module", "--eval", NODE_ROUND_TRIP, mode])
        .arg(node_ring)
        .arg(path)
        .arg(EPOCH.to_string())
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "Node ring check failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    serde_json::from_slice(&output.stdout).unwrap()
}

#[test]
fn node_rust_node_round_trip_preserves_wire_summary_and_catalogs() {
    let db = TestRing::new();
    let initial = node_check("write", &db.path);
    let target = ["P_rust".into()];
    let expected_after_rust = {
        let mut store = RelayRingStore::open(&db.path).unwrap();
        assert_eq!(
            store.get_range_summary(&target, EPOCH).unwrap(),
            initial["summary"]
        );
        assert_eq!(
            store
                .get_envelope_row("node-a")
                .unwrap()
                .unwrap()
                .logical_entity
                .as_deref(),
            Some("dialog")
        );
        assert_eq!(
            store.get_meta_json("synthetic-meta").unwrap(),
            Some(json!({"marker":"node"}))
        );
        assert!(!store
            .put_envelope(
                &envelope("no-owner", "node-peer", "shared", "P_rust", EPOCH),
                EPOCH
            )
            .unwrap());
        assert!(store.delete_envelope("node-b").unwrap());
        assert!(store
            .put_envelope_with_logical_entity(
                &envelope("rust-c", "rust-peer", "new-key", "P_rust", EPOCH + 1),
                EPOCH + 1,
                Some("rust-dialog"),
            )
            .unwrap());
        assert!(store
            .upsert_state_track(&update(
                "node-a",
                "node-peer",
                "P_else",
                5,
                1,
                "done",
                EPOCH + 1
            ))
            .unwrap());
        store
            .set_meta_json("synthetic-meta", &json!({"marker":"rust"}))
            .unwrap();
        assert!(!store.save_manifest(&json!({"epoch":16})).unwrap());
        assert!(store.save_manifest(&json!({"epoch":18})).unwrap());
        store.get_range_summary(&target, EPOCH).unwrap()
    };
    assert_eq!(node_check("read", &db.path)["summary"], expected_after_rust);
    let reopened = RelayRingStore::open(&db.path).unwrap().into_shared();
    let store = reopened.lock().unwrap();
    assert!(store.is_tombstoned("rust-c", "P_rust").unwrap());
    assert_eq!(
        cursors(&store.list_envelopes_after(0, 50).unwrap()),
        vec![1, 4]
    );
}

#[test]
fn rust_created_legacy_shape_migrates_without_losing_rows_and_reopens_in_node() {
    let db = TestRing::new();
    let item = envelope("rust-schema", "peer-a", "key", "P_rust", EPOCH);
    {
        let mut store = RelayRingStore::open(&db.path).unwrap();
        assert!(store.put_envelope(&item, EPOCH).unwrap());
    }
    {
        let connection = Connection::open(&db.path).unwrap();
        connection.execute_batch(
            "INSERT INTO conversation_prefs(entity_id,read_cursor_seq,updated_at_ms) VALUES('legacy-pref',8,10);
             INSERT INTO upload_cache_entries(file_id,name,mime_type,bytes,sha256,file_path,created_at_ms,last_used_ms)
               VALUES('legacy-upload','synthetic-name','application/octet-stream',1,'synthetic-sha','synthetic-file',1,2);
             DROP INDEX idx_envelopes_logical_cursor;
             DROP INDEX idx_upload_cache_scope_lru;
             ALTER TABLE envelopes DROP COLUMN logical_entity;
             ALTER TABLE upload_cache_entries DROP COLUMN scope;
             ALTER TABLE conversation_prefs DROP COLUMN read_until_ts_ms;
             ALTER TABLE conversation_prefs DROP COLUMN read_msg_id;",
        ).unwrap();
    }
    let expected = {
        let store = RelayRingStore::open(&db.path).unwrap();
        let row = store.get_envelope_row("rust-schema").unwrap().unwrap();
        assert_eq!(row.envelope, item);
        assert_eq!(row.local_cursor_seq, 1);
        assert_eq!(row.logical_entity, None);
        store.get_range_summary(&["P_rust".into()], EPOCH).unwrap()
    };
    assert_eq!(node_check("legacy", &db.path)["summary"], expected);
}
