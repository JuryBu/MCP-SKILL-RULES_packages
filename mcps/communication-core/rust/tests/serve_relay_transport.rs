use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use comm_core::serve::relay::crypto::encrypt_relay_payload;
use comm_core::serve::relay::node_conn::NodeAuthConfig;
use comm_core::serve::relay::pool::CloudRelayPoolConfig;
use comm_core::serve::relay::protocol::delivery_stage;
use comm_core::serve::relay::ring_store::{RelayRingStore, SharedRelayRingStore};
use comm_core::serve::relay::{
    deterministic_relay_id, CloudRelayTransport, CloudRelayTransportOptions,
    RelayDeliveryObservation, RelayInboundEvent, RelayPeerConfig, RelayPollKind,
};
use serde_json::{json, Value};
use tokio::time::{sleep, timeout};
use tokio_util::sync::CancellationToken;

const SECRET: &str = "m4-fixture-transport-secret";
const LOCAL: &str = "M_test_local";
const REMOTE: &str = "M_test_remote";
const CURSOR: &str = "core_transport_cursor_fixture-local";

struct Scratch(PathBuf);

impl Scratch {
    fn new() -> Self {
        let root =
            std::env::temp_dir().join(format!("comm-core-m4-transport-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&root).unwrap();
        Self(root)
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir(self.0.join("staging"));
        for suffix in ["ring.sqlite-wal", "ring.sqlite-shm", "ring.sqlite"] {
            let _ = std::fs::remove_file(self.0.join(suffix));
        }
        let _ = std::fs::remove_dir(&self.0);
    }
}

fn peer() -> RelayPeerConfig {
    RelayPeerConfig {
        machine_id: "fixture-remote".into(),
        peer_id: REMOTE.into(),
        sender_account: "fixture-account".into(),
        relay_key: "fixture-route".into(),
        group_id: "fixture-group".into(),
        route_generation: 3,
        channel: "cloud-relay".into(),
    }
}

async fn start(path: &Path, store: &SharedRelayRingStore) -> Arc<CloudRelayTransport> {
    let config =
        CloudRelayPoolConfig::new(NodeAuthConfig::new(SECRET, LOCAL, "fixture-local"), None);
    let options = CloudRelayTransportOptions::new(vec![peer()], path.join("staging"));
    CloudRelayTransport::start(config, store.clone(), options, None)
        .await
        .unwrap()
}

fn envelope(
    id: &str,
    from_peer: &str,
    from_machine: &str,
    target: &str,
    dedupe: &str,
    bundle: Value,
) -> Value {
    let mut wire = json!({
        "msg_id":id,"dedupe_key":dedupe,"from_peer":from_peer,"from_machine":from_machine,
        "target_entity":target,"origin_kind":"agent_peer","external_event_id":null,
        "created_at_ms":chrono::Utc::now().timestamp_millis(),"ttl_sec":7200,
        "backfill":false,"drain_handoff":false,
    });
    let payload = json!({
        "op":"message","source":"codex/desktop/fixture-source",
        "recipients":["codex/desktop/fixture-target"],"body":"first\r\nsecond",
        "in_reply_to":"prior-fixture","meta":{"reply_required":true},"bundle_ref":bundle,
    });
    let encoded = serde_json::to_vec(&payload).unwrap();
    let encrypted = encrypt_relay_payload(SECRET, &wire, &encoded, "auto").unwrap();
    wire.as_object_mut()
        .unwrap()
        .extend(encrypted.as_object().unwrap().clone());
    wire
}

fn write_envelope(ring: &SharedRelayRingStore, envelope: &Value) {
    ring.lock()
        .unwrap()
        .put_envelope(envelope, chrono::Utc::now().timestamp_millis())
        .unwrap();
}

fn cursor(ring: &SharedRelayRingStore) -> i64 {
    ring.lock()
        .unwrap()
        .get_meta_json(CURSOR)
        .unwrap()
        .and_then(|row| row["seq"].as_i64())
        .unwrap_or(0)
}

async fn read_frame(
    transport: &CloudRelayTransport,
    token: &CancellationToken,
    id: &str,
) -> RelayInboundEvent {
    timeout(Duration::from_secs(5), async {
        loop {
            if let Some(event) = transport
                .poll(RelayPollKind::Frames, token)
                .await
                .unwrap()
                .into_iter()
                .find(|event| event.relay_id == id)
            {
                return event;
            }
            sleep(Duration::from_millis(25)).await;
        }
    })
    .await
    .expect("expected relay event")
}

#[tokio::test]
async fn inbound_cursor_waits_for_durable_consumer_and_replays_after_restart() {
    let scratch = Scratch::new();
    let path = scratch.0.join("ring.sqlite");
    let ring = RelayRingStore::open(&path).unwrap().into_shared();
    let cancel = CancellationToken::new();
    write_envelope(
        &ring,
        &envelope(
            "first-message",
            REMOTE,
            "fixture-remote",
            LOCAL,
            "first",
            Value::Null,
        ),
    );
    write_envelope(
        &ring,
        &envelope(
            "second-message",
            REMOTE,
            "fixture-remote",
            LOCAL,
            "second",
            Value::Null,
        ),
    );
    write_envelope(
        &ring,
        &envelope(
            "wrong-sender-machine",
            REMOTE,
            "different",
            LOCAL,
            "don't relay",
            Value::Null,
        ),
    );
    let transport = start(&scratch.0, &ring).await;
    let second = read_frame(&transport, &cancel, "second-message").await;
    assert_eq!(second.original_route().unwrap().route_generation, 3);
    assert_eq!(second.frame["body"], "first\r\nsecond");
    assert_eq!(
        second.frame["body_sha256"],
        comm_core::serve::relay::crypto::sha256_hex(b"first\nsecond")
    );
    let mut unrelated = second.clone();
    unrelated.relay_id = "unauthorized-ack".into();
    assert_eq!(
        transport.acknowledge(&unrelated).await.unwrap_err().code,
        "relay_inbound_ack_mismatch"
    );
    transport.acknowledge(&second).await.unwrap();
    assert_eq!(cursor(&ring), 0);
    transport.close().await.unwrap();
    drop(transport);
    drop(ring);

    let ring = RelayRingStore::open(&path).unwrap().into_shared();
    let transport = start(&scratch.0, &ring).await;
    let first = read_frame(&transport, &cancel, "first-message").await;
    assert!(transport
        .poll(RelayPollKind::Frames, &cancel)
        .await
        .unwrap()
        .iter()
        .all(
            |event| event.relay_id != "wrong-sender-machine" && event.relay_id != "second-message"
        ));
    transport.acknowledge(&first).await.unwrap();
    assert_eq!(cursor(&ring), 3);
    transport.close().await.unwrap();
}

#[tokio::test]
async fn later_message_is_available_but_cannot_skip_an_unmaterialized_bundle() {
    let scratch = Scratch::new();
    let path = scratch.0.join("ring.sqlite");
    let ring = RelayRingStore::open(&path).unwrap().into_shared();
    let cancel = CancellationToken::new();
    write_envelope(
        &ring,
        &envelope(
            "awaiting-bundle",
            REMOTE,
            "fixture-remote",
            LOCAL,
            "bundle",
            json!({"bundle_id":"fixture-lan-bundle","bundle_sha256":"ab".repeat(32),"total_bytes":9,"transport":"lan_direct","node_id":null}),
        ),
    );
    write_envelope(
        &ring,
        &envelope(
            "later-text",
            REMOTE,
            "fixture-remote",
            LOCAL,
            "text",
            Value::Null,
        ),
    );
    let transport = start(&scratch.0, &ring).await;
    let later = read_frame(&transport, &cancel, "later-text").await;
    transport.acknowledge(&later).await.unwrap();
    assert_eq!(cursor(&ring), 0);
    assert!(transport
        .poll(RelayPollKind::Bundles, &cancel)
        .await
        .unwrap()
        .is_empty());
    assert_eq!(
        transport.diagnostics()["inbound"]["awaiting_attachments"],
        1
    );
    transport.close().await.unwrap();
    assert_eq!(cursor(&ring), 0);
    let transport = start(&scratch.0, &ring).await;
    timeout(Duration::from_secs(4), async {
        while transport.diagnostics()["inbound"]["awaiting_attachments"] != 1 {
            sleep(Duration::from_millis(25)).await;
        }
    })
    .await
    .unwrap();
    assert!(transport
        .poll(RelayPollKind::Frames, &cancel)
        .await
        .unwrap()
        .is_empty());
    transport.close().await.unwrap();
    assert!(
        !scratch.0.join("staging").exists()
            || std::fs::read_dir(scratch.0.join("staging"))
                .unwrap()
                .next()
                .is_none()
    );
    let _ = std::fs::remove_dir(scratch.0.join("staging"));
}

#[tokio::test]
async fn more_than_64_separated_confirms_survive_restart_while_early_bundle_is_pending() {
    let scratch = Scratch::new();
    let path = scratch.0.join("ring.sqlite");
    let ring = RelayRingStore::open(&path).unwrap().into_shared();
    let cancel = CancellationToken::new();
    write_envelope(
        &ring,
        &envelope(
            "early-bundle",
            REMOTE,
            "fixture-remote",
            LOCAL,
            "early-key",
            json!({"bundle_id":"early-bundle","bundle_sha256":"ab".repeat(32),"total_bytes":9,"transport":"lan_direct","node_id":null}),
        ),
    );
    for index in 0..70 {
        let inbound = format!("later-inbound-{index}");
        let outbound = format!("local-outbound-{index}");
        write_envelope(
            &ring,
            &envelope(
                &outbound,
                LOCAL,
                "fixture-local",
                REMOTE,
                &outbound,
                Value::Null,
            ),
        );
        write_envelope(
            &ring,
            &envelope(
                &inbound,
                REMOTE,
                "fixture-remote",
                LOCAL,
                &inbound,
                Value::Null,
            ),
        );
    }
    let high = ring.lock().unwrap().cursor_high_water().unwrap();
    let transport = start(&scratch.0, &ring).await;
    for index in 0..70 {
        let event = read_frame(&transport, &cancel, &format!("later-inbound-{index}")).await;
        transport.acknowledge(&event).await.unwrap();
    }
    assert_eq!(cursor(&ring), 0);
    transport.close().await.unwrap();
    drop(transport);
    drop(ring);

    let ring = RelayRingStore::open(&path).unwrap().into_shared();
    let transport = start(&scratch.0, &ring).await;
    timeout(Duration::from_secs(5), async {
        loop {
            assert!(transport
                .poll(RelayPollKind::Frames, &cancel)
                .await
                .unwrap()
                .is_empty());
            if transport.diagnostics()["inbound"]["scanned"].as_i64() == Some(high) {
                break;
            }
            sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(cursor(&ring), 0);
    assert_eq!(
        transport.diagnostics()["inbound"]["awaiting_attachments"],
        1
    );
    transport.close().await.unwrap();
}

#[tokio::test]
async fn confirmations_are_bound_to_the_original_outbound_and_processing_reporter() {
    let scratch = Scratch::new();
    let ring = RelayRingStore::open(&scratch.0.join("ring.sqlite"))
        .unwrap()
        .into_shared();
    let cancel = CancellationToken::new();
    let dedupe = "same-logical-send";
    let id = deterministic_relay_id("fixture-local", "fixture-remote", dedupe);
    write_envelope(
        &ring,
        &envelope(&id, LOCAL, "fixture-local", REMOTE, dedupe, Value::Null),
    );
    let now = chrono::Utc::now().timestamp_millis();
    {
        let mut ring = ring.lock().unwrap();
        for reporter in [
            format!("{REMOTE}#fixture-host-message"),
            format!("{REMOTE}#unrelated"),
        ] {
            ring.upsert_state_track(&json!({
                "msg_id":id,"from_peer":LOCAL,"target_entity":REMOTE,"reporter_peer":reporter,
                "stage":delivery_stage::PROCESSED,"ack_seq":2,"result":"done","updated_at_ms":now,
                "meta":{"local_message_id":"fixture-host-message","origin_message_id":"fixture-original"},
            })).unwrap();
        }
    }
    let transport = start(&scratch.0, &ring).await;
    assert_eq!(
        transport
            .verify("fixture-remote", dedupe, None, &cancel)
            .await
            .unwrap(),
        RelayDeliveryObservation::Accepted
    );
    assert_eq!(
        transport
            .verify("fixture-remote", "unrelated", Some(&id), &cancel)
            .await
            .unwrap(),
        RelayDeliveryObservation::Unknown
    );
    let ack = read_frame(&transport, &cancel, &format!("pack_{id}_2_done")).await;
    assert_eq!(ack.op, "processing_ack");
    assert_eq!(ack.frame["meta"]["processing"], "done");
    transport.acknowledge(&ack).await.unwrap();
    transport.close().await.unwrap();
    let transport = start(&scratch.0, &ring).await;
    sleep(Duration::from_millis(80)).await;
    assert!(transport
        .poll(RelayPollKind::Frames, &cancel)
        .await
        .unwrap()
        .is_empty());
    transport.close().await.unwrap();
}

#[tokio::test]
async fn a_lost_cloud_ack_can_reconcile_without_adding_a_replayable_envelope() {
    let scratch = Scratch::new();
    let ring = RelayRingStore::open(&scratch.0.join("ring.sqlite"))
        .unwrap()
        .into_shared();
    let cancel = CancellationToken::new();
    let dedupe = "fixture-ack-lost-after-send";
    let id = deterministic_relay_id("fixture-local", "fixture-remote", dedupe);
    ring.lock()
        .unwrap()
        .set_meta_json(
            &format!("rust_core_cloud_origin_v1:{id}"),
            &json!({
                "msg_id":id,"from_peer":LOCAL,"target_entity":REMOTE,"dedupe_key":dedupe,
            }),
        )
        .unwrap();
    let transport = start(&scratch.0, &ring).await;
    assert_eq!(
        transport
            .verify("fixture-remote", dedupe, Some(&id), &cancel)
            .await
            .unwrap(),
        RelayDeliveryObservation::Unknown
    );
    ring.lock()
        .unwrap()
        .upsert_state_track(&json!({
            "msg_id":id,"from_peer":LOCAL,"target_entity":REMOTE,"reporter_peer":"M_other_identity",
            "stage":delivery_stage::CORE_INGESTED,"ack_seq":7,
        }))
        .unwrap();
    assert_eq!(
        transport
            .verify("fixture-remote", dedupe, Some(&id), &cancel)
            .await
            .unwrap(),
        RelayDeliveryObservation::Unknown
    );
    ring.lock().unwrap().upsert_state_track(&json!({
        "msg_id":id,"from_peer":LOCAL,"target_entity":REMOTE,"reporter_peer":REMOTE,
        "stage":delivery_stage::CORE_INGESTED,"ack_seq":2,"meta":{"request_id":"fixture-original"},
    })).unwrap();
    let event = read_frame(&transport, &cancel, &format!("ack_{id}_s3_2")).await;
    assert_eq!(event.frame["in_reply_to"], id);
    assert_eq!(event.frame["meta"]["request_id"], "fixture-original");
    assert_eq!(
        transport
            .verify("fixture-remote", dedupe, Some(&id), &cancel)
            .await
            .unwrap(),
        RelayDeliveryObservation::Accepted
    );
    {
        let store = ring.lock().unwrap();
        assert!(store.get_envelope(&id).unwrap().is_none());
        assert!(store.list_envelopes_after(0, 4).unwrap().is_empty());
    }
    transport.acknowledge(&event).await.unwrap();
    transport.close().await.unwrap();
}

#[tokio::test]
async fn relay_transport_accepts_up_to_32_attachments_and_explains_overflow() {
    use comm_core::serve::relay::{RelayAttachmentRef, RelaySendRequest, MAX_RELAY_ATTACHMENTS};

    assert_eq!(MAX_RELAY_ATTACHMENTS, 32);
    let scratch = Scratch::new();
    let options = CloudRelayTransportOptions::new(vec![peer()], scratch.0.join("staging"));
    assert_eq!(options.limits.max_files, 32);

    // 1) Inbound BundleReference with 32 original_names is accepted into awaiting_attachments; 33 is rejected.
    let ring = RelayRingStore::open(&scratch.0.join("ring.sqlite"))
        .unwrap()
        .into_shared();
    let cancel = CancellationToken::new();
    let mut names32 = serde_json::Map::new();
    for i in 0..32 {
        names32.insert(format!("{i:02}__f{i}.txt"), json!(format!("f{i}.txt")));
    }
    let mut names33 = names32.clone();
    names33.insert("32__f32.txt".into(), json!("f32.txt"));

    write_envelope(
        &ring,
        &envelope(
            "bundle-32-files",
            REMOTE,
            "fixture-remote",
            LOCAL,
            "b32",
            json!({
                "bundle_id":"fixture-lan-32",
                "bundle_sha256":"ab".repeat(32),
                "total_bytes":512,
                "transport":"lan_direct",
                "node_id":null,
                "original_names": Value::Object(names32),
            }),
        ),
    );
    write_envelope(
        &ring,
        &envelope(
            "bundle-33-files",
            REMOTE,
            "fixture-remote",
            LOCAL,
            "b33",
            json!({
                "bundle_id":"fixture-lan-33",
                "bundle_sha256":"cd".repeat(32),
                "total_bytes":512,
                "transport":"lan_direct",
                "node_id":null,
                "original_names": Value::Object(names33),
            }),
        ),
    );
    let transport = start(&scratch.0, &ring).await;
    timeout(Duration::from_secs(4), async {
        while transport.diagnostics()["inbound"]["awaiting_attachments"] != 1 {
            sleep(Duration::from_millis(25)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(
        transport.diagnostics()["inbound"]["awaiting_attachments"],
        1,
        "exactly the 32-file bundle should be accepted while the 33-file bundle is rejected"
    );

    // 2) Outbound send_bundle with 33 attachments returns specific limit error before send.
    let mut req33 = RelaySendRequest {
        target_machine: "fixture-remote".into(),
        op: "message".into(),
        dedupe_key: "overflow-33".into(),
        source: "antigravity/desktop/source".into(),
        recipients: vec!["antigravity/desktop/target".into()],
        body: "overflow check".into(),
        in_reply_to: None,
        meta: Value::Null,
        attachments: Vec::new(),
    };
    for i in 0..33 {
        req33.attachments.push(RelayAttachmentRef {
            file_path: scratch.0.join(format!("f{i}.txt")),
            original_name: format!("f{i}.txt"),
        });
    }
    let err = transport.send_bundle(&req33, &cancel).await.unwrap_err();
    assert_eq!(err.code, "relay_invalid_request");
    assert!(err.known_unsent());
    assert!(
        err.message.contains("attachment count 33 exceeds limit (32)"),
        "unexpected error message: {}",
        err.message
    );
    transport.close().await.unwrap();
}
