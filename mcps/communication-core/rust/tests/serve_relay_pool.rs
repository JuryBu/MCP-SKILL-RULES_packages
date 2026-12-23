use std::collections::{BTreeMap, VecDeque};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use comm_core::serve::relay::crypto::{
    decrypt_relay_payload, encrypt_relay_payload, sign_cluster_manifest,
};
use comm_core::serve::relay::node_conn::{NodeAuthConfig, NodeEndpoint};
use comm_core::serve::relay::pool::{
    CloudRelayPool, CloudRelayPoolConfig, CloudRelayPoolEvent, PoolConnector, PoolLink,
};
use comm_core::serve::relay::protocol::{frame_type, WireFrame};
use comm_core::serve::relay::range_sync::{
    compute_bucket_diff, run_range_sync, RangeSyncEvent, RangeSyncIo, RangeSyncOptions,
};
use comm_core::serve::relay::ring_store::{RelayRingStore, SharedRelayRingStore};
use comm_core::serve::relay::{RelayError, RelayFuture};
use serde_json::{json, Value};
use tokio::sync::{broadcast, Notify};
use tokio::time::{sleep, timeout};
use tokio_util::sync::CancellationToken;

const SECRET: &str = "m4-synthetic-pool-test-secret";
const LOCAL: &str = "M_fixture_local";
const REMOTE: &str = "M_fixture_remote";
const PEER: &str = "M_test_origin";
const DEFAULT_DEADLINE: Duration = Duration::from_secs(4);

fn current_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

fn ring() -> SharedRelayRingStore {
    RelayRingStore::open_in_memory().unwrap().into_shared()
}

fn envelope(id: &str, sender: &str, target: &str, now: i64) -> Value {
    let mut value = json!({
        "msg_id": id, "dedupe_key": format!("key-{id}"), "from_peer": sender,
        "from_machine": "synthetic-fixture", "origin_kind": "agent_peer",
        "target_entity": target, "created_at_ms": now, "ttl_sec": 604_800,
    });
    let data = serde_json::to_vec(&json!({"op": "message", "content": id})).unwrap();
    let encrypted = encrypt_relay_payload(SECRET, &value, &data, "none").unwrap();
    value
        .as_object_mut()
        .unwrap()
        .extend(encrypted.as_object().unwrap().clone());
    value
}

fn node(id: &str, port: u16, pin: &str, priority: i64) -> Value {
    json!({
        "node_id": id, "state": "ACTIVE", "priority": priority, "cert_sha256": pin,
        "endpoints": [{"host": "127.0.0.1", "port": port, "high_bandwidth": false}],
    })
}

fn manifest(epoch: i64, nodes: &[Value]) -> Value {
    sign_cluster_manifest(
        SECRET,
        &json!({
            "epoch": epoch, "nodes": nodes, "entities": {}, "tombstones": [],
        }),
    )
    .unwrap()
}

fn options(manifest: Value) -> CloudRelayPoolConfig {
    let mut auth = NodeAuthConfig::new(SECRET, LOCAL, "fixture_machine");
    auth.subscribed_entities = vec![LOCAL.into()];
    let mut config = CloudRelayPoolConfig::new(auth, Some(manifest));
    config.auto_range_sync = false;
    config.connect_timeout = Duration::from_millis(300);
    config.startup_wait = Duration::from_millis(500);
    config.heartbeat_interval = Duration::from_millis(50);
    config.heartbeat_timeout = Duration::from_millis(50);
    config.reconnect_min = Duration::from_millis(20);
    config.reconnect_max = Duration::from_millis(80);
    config.primary_probe_min = Duration::from_millis(20);
    config.primary_probe_max = Duration::from_millis(80);
    config.retire_grace = Duration::from_secs(2);
    config
}

async fn wait_until(mut condition: impl FnMut() -> bool) {
    timeout(DEFAULT_DEADLINE, async {
        while !condition() {
            sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .expect("fixture condition timed out");
}

async fn next_event(
    receiver: &mut broadcast::Receiver<CloudRelayPoolEvent>,
    predicate: impl Fn(&CloudRelayPoolEvent) -> bool,
) -> CloudRelayPoolEvent {
    timeout(DEFAULT_DEADLINE, async {
        loop {
            let event = receiver.recv().await.expect("pool event receiver");
            if predicate(&event) {
                return event;
            }
        }
    })
    .await
    .expect("expected pool event")
}

struct FixturePort {
    pin: String,
    server_name: Option<&'static str>,
    available: AtomicBool,
    fail_ping: AtomicBool,
    hold_send: AtomicBool,
    attempts: AtomicUsize,
    pings: AtomicUsize,
    rejects: Mutex<VecDeque<RelayError>>,
    sent: Mutex<Vec<Value>>,
    states: Mutex<Vec<Value>>,
    force_duplicate: Mutex<Option<String>>,
    send_entered: Notify,
    release_send: Notify,
    active: Mutex<Vec<Arc<FixtureLink>>>,
}

impl FixturePort {
    fn new(pin: &str, available: bool, server_name: Option<&'static str>) -> Arc<Self> {
        Arc::new(Self {
            pin: pin.to_owned(),
            server_name,
            available: AtomicBool::new(available),
            fail_ping: AtomicBool::new(false),
            hold_send: AtomicBool::new(false),
            attempts: AtomicUsize::new(0),
            pings: AtomicUsize::new(0),
            rejects: Mutex::new(VecDeque::new()),
            sent: Mutex::new(Vec::new()),
            states: Mutex::new(Vec::new()),
            force_duplicate: Mutex::new(None),
            send_entered: Notify::new(),
            release_send: Notify::new(),
            active: Mutex::new(Vec::new()),
        })
    }

    fn latest(&self) -> Arc<FixtureLink> {
        self.active
            .lock()
            .unwrap()
            .last()
            .expect("fixture session")
            .clone()
    }

    fn emit(&self, frame_type: u8, payload: &Value) {
        self.latest()
            .events
            .send(WireFrame {
                frame_type,
                payload: serde_json::to_vec(payload).unwrap(),
            })
            .expect("session subscription");
    }
}

struct FixtureConnector(BTreeMap<u16, Arc<FixturePort>>);

impl PoolConnector for FixtureConnector {
    fn connect<'call>(
        &'call self,
        endpoint: &'call NodeEndpoint,
        auth: &'call NodeAuthConfig,
        cancel: &'call CancellationToken,
    ) -> RelayFuture<'call, Arc<dyn PoolLink>> {
        Box::pin(async move {
            assert_eq!(auth.peer_id, LOCAL);
            assert!(auth.known_epoch > 0);
            assert!(auth.ping_interval.is_zero());
            let port = self.0.get(&endpoint.port).expect("fixture port").clone();
            port.attempts.fetch_add(1, Ordering::SeqCst);
            if !port.available.load(Ordering::SeqCst)
                || endpoint.cert_sha256 != port.pin
                || endpoint.server_name.as_deref() != port.server_name
            {
                return Err(
                    RelayError::new("CERT_PIN_MISMATCH", "synthetic pin failure").before_send(),
                );
            }
            if cancel.is_cancelled() {
                return Err(
                    RelayError::new("CANCELLED", "fixture connection cancelled").before_send()
                );
            }
            let (events, _) = broadcast::channel(32);
            let link = Arc::new(FixtureLink {
                id: endpoint.node_id.clone(),
                port: Arc::downgrade(&port),
                events,
                stop: CancellationToken::new(),
            });
            port.active.lock().unwrap().push(Arc::clone(&link));
            Ok(link as Arc<dyn PoolLink>)
        })
    }
}

struct FixtureLink {
    id: String,
    port: std::sync::Weak<FixturePort>,
    events: broadcast::Sender<WireFrame>,
    stop: CancellationToken,
}

impl PoolLink for FixtureLink {
    fn subscribe(&self) -> broadcast::Receiver<WireFrame> {
        self.events.subscribe()
    }

    fn is_authenticated(&self) -> bool {
        !self.stop.is_cancelled()
    }

    fn diagnostics(&self) -> Value {
        json!({"node_id": self.id, "state": "ACTIVE"})
    }

    fn ping<'call>(&'call self, _cancel: &'call CancellationToken) -> RelayFuture<'call, Value> {
        Box::pin(async move {
            let port = self.port.upgrade().unwrap();
            port.pings.fetch_add(1, Ordering::SeqCst);
            if port.fail_ping.load(Ordering::SeqCst) {
                return Err(RelayError::new("PING_TIMEOUT", "synthetic heartbeat loss"));
            }
            Ok(json!({"node_state": "ACTIVE", "free_bytes": 10_000_000}))
        })
    }

    fn close(&self) -> RelayFuture<'_, ()> {
        Box::pin(async move {
            self.stop.cancel();
            Ok(())
        })
    }
}

impl RangeSyncIo for FixtureLink {
    fn request<'call>(
        &'call self,
        req: &'call Value,
        _cancel: &'call CancellationToken,
    ) -> RelayFuture<'call, Value> {
        Box::pin(async move {
            Ok(
                json!({"phase": "done", "in_sync": true, "server_state_xor_hex": req["state_xor_hex"]}),
            )
        })
    }

    fn envelope<'call>(
        &'call self,
        env: &'call Value,
        cancel: &'call CancellationToken,
    ) -> RelayFuture<'call, Value> {
        Box::pin(async move {
            let port = self.port.upgrade().unwrap();
            port.sent.lock().unwrap().push(env.clone());
            if let Some(error) = port.rejects.lock().unwrap().pop_front() {
                return Err(error);
            }
            if port.hold_send.load(Ordering::SeqCst) {
                port.send_entered.notify_one();
                tokio::select! {
                    _ = port.release_send.notified() => {}
                    _ = self.stop.cancelled() => return Err(RelayError::new("CONNECTION_CLOSED", "fixture link retired before receipt").unknown()),
                    _ = cancel.cancelled() => return Err(RelayError::new("CANCELLED", "fixture cancelled after write").unknown()),
                }
            }
            let existing = port.force_duplicate.lock().unwrap().take();
            Ok(json!({
                "status": if existing.is_some() { "DUPLICATE" } else { "CLOUD_STORED" },
                "msg_id": existing.map_or_else(|| env["msg_id"].clone(), Value::String),
                "dedupe_key": env["dedupe_key"], "node_seq": 1,
            }))
        })
    }

    fn state<'call>(
        &'call self,
        state: &'call Value,
        _cancel: &'call CancellationToken,
    ) -> RelayFuture<'call, ()> {
        Box::pin(async move {
            self.port
                .upgrade()
                .unwrap()
                .states
                .lock()
                .unwrap()
                .push(state.clone());
            Ok(())
        })
    }
}

fn processed(id: &str, from: &str, target: &str, reporter: &str) -> Value {
    json!({
        "msg_id": id, "from_peer": from, "target_entity": target, "reporter_peer": reporter,
        "stage": 5, "ack_seq": 1, "result": "done", "note": null,
        "meta": {"local_message_id": "row-7"}, "updated_at_ms": current_ms(),
    })
}

#[tokio::test]
async fn known_unsent_can_change_nodes_but_unknown_and_policy_rejections_do_not() {
    let first = FixturePort::new(&"a".repeat(64), true, None);
    let second = FixturePort::new(&"b".repeat(64), true, None);
    let nodes = vec![
        node("first", 180, &first.pin, 100),
        node("second", 181, &second.pin, 0),
    ];
    let ring = ring();
    let connector = Arc::new(FixtureConnector(BTreeMap::from([
        (180, first.clone()),
        (181, second.clone()),
    ])));
    let pool =
        CloudRelayPool::start_with_connector(options(manifest(1, &nodes)), ring.clone(), connector)
            .await
            .unwrap();
    wait_until(|| pool.authenticated_node_ids().len() == 2).await;
    let token = CancellationToken::new();
    first.rejects.lock().unwrap().push_back(
        RelayError::new("CONNECTION_CLOSED", "socket closed before write").before_send(),
    );
    let known = envelope("known", LOCAL, REMOTE, current_ms());
    let receipt = pool
        .publish_envelope_via(&known, Some("first"), &token)
        .await
        .unwrap();
    assert_eq!(receipt.node_id, "second");
    assert_eq!(&*first.sent.lock().unwrap(), &[known.clone()]);
    assert_eq!(&*second.sent.lock().unwrap(), &[known.clone()]);
    assert_eq!(
        ring.lock().unwrap().get_envelope("known").unwrap(),
        Some(known)
    );

    first
        .rejects
        .lock()
        .unwrap()
        .push_back(RelayError::new("REQUEST_TIMEOUT", "no reply after write").unknown());
    let uncertain = envelope("unknown", LOCAL, REMOTE, current_ms());
    let error = pool
        .publish_envelope_via(&uncertain, Some("first"), &token)
        .await
        .unwrap_err();
    assert!(error.outcome_unknown);
    assert_eq!(error.request_sent, Some(true));
    assert!(!error.cloud_fallback_exhausted);
    assert_eq!(second.sent.lock().unwrap().len(), 1);
    assert!(ring
        .lock()
        .unwrap()
        .get_envelope("unknown")
        .unwrap()
        .is_none());

    first
        .rejects
        .lock()
        .unwrap()
        .push_back(RelayError::new("ACCESS_PIN_REQUIRED", "synthetic access denial").before_send());
    let denied = envelope("denied", LOCAL, REMOTE, current_ms());
    assert_eq!(
        pool.publish_envelope_via(&denied, Some("first"), &token)
            .await
            .unwrap_err()
            .code,
        "ACCESS_PIN_REQUIRED"
    );
    assert_eq!(second.sent.lock().unwrap().len(), 1);

    *first.force_duplicate.lock().unwrap() = Some("already-accepted-id".to_owned());
    let duplicated = envelope("duplicate-variant", LOCAL, REMOTE, current_ms());
    let receipt = pool
        .publish_envelope_via(&duplicated, Some("first"), &token)
        .await
        .unwrap();
    assert_eq!(receipt.ack["msg_id"], "already-accepted-id");
    assert_eq!(receipt.ack["status"], "DUPLICATE");
    assert!(ring
        .lock()
        .unwrap()
        .get_envelope("duplicate-variant")
        .unwrap()
        .is_none());

    let mut local = processed(
        "inbound-for-local-ack",
        PEER,
        LOCAL,
        &format!("{LOCAL}#row-7"),
    );
    pool.send_state_update(&local, &token).await.unwrap();
    assert_eq!(
        first.states.lock().unwrap().len() + second.states.lock().unwrap().len(),
        1
    );
    local["stage"] = json!(4);
    assert_eq!(
        pool.send_state_update(&local, &token)
            .await
            .unwrap_err()
            .code,
        "STATE_TRACK_INVALID"
    );
    local["stage"] = json!(5);
    local["reporter_peer"] = json!(format!("{LOCAL}#../row-7"));
    assert_eq!(
        pool.send_state_update(&local, &token)
            .await
            .unwrap_err()
            .code,
        "STATE_TRACK_INVALID"
    );
    local["reporter_peer"] = json!(format!("{REMOTE}#row-7"));
    assert_eq!(
        pool.send_state_update(&local, &token)
            .await
            .unwrap_err()
            .code,
        "STATE_TRACK_INVALID"
    );

    let mut events = pool.subscribe();
    let spoof = processed("known", LOCAL, REMOTE, &format!("{LOCAL}#row-7"));
    first.emit(frame_type::STATE_TRACK_UPDATE, &spoof);
    let genuine = processed("known", LOCAL, REMOTE, &format!("{REMOTE}#row-7"));
    first.emit(frame_type::STATE_TRACK_UPDATE, &genuine);
    next_event(
        &mut events,
        |event| matches!(event, CloudRelayPoolEvent::State { state, .. } if state == &genuine),
    )
    .await;
    let tracks = ring
        .lock()
        .unwrap()
        .get_states_for_message("known")
        .unwrap();
    assert!(tracks.contains(&genuine));
    assert!(!tracks.contains(&spoof));

    let recovered = processed("unknown", LOCAL, REMOTE, &format!("{REMOTE}#row-7"));
    let origin_key = "rust_core_cloud_origin_v1:unknown";
    let assert_no_recovery = |store: &SharedRelayRingStore| {
        let store = store.lock().unwrap();
        assert!(store.get_states_for_message("unknown").unwrap().is_empty());
        assert!(store.get_envelope("unknown").unwrap().is_none());
    };
    first.emit(frame_type::STATE_TRACK_UPDATE, &recovered);
    first.emit(frame_type::PEER_PRESENCE, &json!({"fixture": "no-marker"}));
    next_event(&mut events, |event| {
        matches!(event, CloudRelayPoolEvent::PeerPresence { presence, .. }
        if presence["fixture"] == "no-marker")
    })
    .await;
    assert_no_recovery(&ring);

    let mut origin = json!({"msg_id": "unknown", "from_peer": LOCAL, "target_entity": LOCAL, "dedupe_key": "key-unknown"});
    ring.lock()
        .unwrap()
        .set_meta_json(origin_key, &origin)
        .unwrap();
    first.emit(frame_type::STATE_TRACK_UPDATE, &recovered);
    first.emit(
        frame_type::PEER_PRESENCE,
        &json!({"fixture": "wrong-marker"}),
    );
    next_event(&mut events, |event| {
        matches!(event, CloudRelayPoolEvent::PeerPresence { presence, .. }
        if presence["fixture"] == "wrong-marker")
    })
    .await;
    assert_no_recovery(&ring);

    origin["target_entity"] = json!(REMOTE);
    ring.lock()
        .unwrap()
        .set_meta_json(origin_key, &origin)
        .unwrap();
    assert_no_recovery(&ring);
    let mut cloud_only = recovered.clone();
    cloud_only["stage"] = json!(1);
    cloud_only["reporter_peer"] = json!("first");
    first.emit(frame_type::STATE_TRACK_UPDATE, &cloud_only);
    first.emit(frame_type::PEER_PRESENCE, &json!({"fixture": "cloud-only"}));
    next_event(&mut events, |event| {
        matches!(event, CloudRelayPoolEvent::PeerPresence { presence, .. }
        if presence["fixture"] == "cloud-only")
    })
    .await;
    assert_no_recovery(&ring);

    first.emit(frame_type::STATE_TRACK_UPDATE, &recovered);
    next_event(&mut events, |event| {
        matches!(event, CloudRelayPoolEvent::State { state, .. }
        if state == &recovered)
    })
    .await;
    assert_eq!(
        ring.lock()
            .unwrap()
            .get_states_for_message("unknown")
            .unwrap(),
        vec![recovered]
    );
    assert!(ring
        .lock()
        .unwrap()
        .get_envelope("unknown")
        .unwrap()
        .is_none());
    assert_eq!(second.sent.lock().unwrap().len(), 1);

    let mut control = envelope("control", PEER, LOCAL, current_ms());
    control["origin_kind"] = json!("system_control");
    let sealed =
        encrypt_relay_payload(SECRET, &control, br#"{"op":"lan_announce"}"#, "none").unwrap();
    control
        .as_object_mut()
        .unwrap()
        .extend(sealed.as_object().unwrap().clone());
    first.emit(frame_type::RELAY_ENVELOPE, &control);
    let ephemeral = next_event(&mut events, |event| {
        matches!(event,
            CloudRelayPoolEvent::Envelope { message, .. } if message.envelope["msg_id"] == "control"
        )
    })
    .await;
    assert!(
        matches!(ephemeral, CloudRelayPoolEvent::Envelope { message, .. }
        if message.local_cursor_seq == 0 && message.envelope["from_peer"] == PEER
            && message.payload["op"] == "lan_announce")
    );
    assert!(ring
        .lock()
        .unwrap()
        .get_envelope("control")
        .unwrap()
        .is_none());
    pool.close().await.unwrap();
}

#[tokio::test]
async fn promotion_keeps_in_flight_fallback_and_only_signed_topology_replaces_routes() {
    let pin = "c".repeat(64);
    let fallback = FixturePort::new(&pin, true, None);
    let primary = FixturePort::new(&pin, false, Some("relay.fixture"));
    let rejected_override = FixturePort::new(&"d".repeat(64), true, None);
    let descriptions = vec![node("node", 80, &pin, 100)];
    let first = manifest(1, &descriptions);
    let mut config = options(first.clone());
    config.endpoint_overrides = vec![
        json!({"node_id": "absent", "endpoints": [{"host":"127.0.0.1","port": 9000}]}),
        json!({"node_id": "node", "cert_sha256": pin, "endpoints": [
            {"host":"127.0.0.1","port":443,"high_bandwidth":true,"servername":"relay.fixture"}
        ]}),
    ];
    let connector = Arc::new(FixtureConnector(BTreeMap::from([
        (80, fallback.clone()),
        (443, primary.clone()),
        (9000, rejected_override.clone()),
    ])));
    let ring = ring();
    let pool = CloudRelayPool::start_with_connector(config, ring.clone(), connector)
        .await
        .unwrap();
    let mut events = pool.subscribe();
    let fallback_link = fallback.latest();
    assert_eq!(pool.status()["nodes"][0]["port"], 80);
    assert_eq!(pool.status()["nodes"][0]["on_fallback_endpoint"], true);
    wait_until(|| primary.attempts.load(Ordering::SeqCst) >= 2).await;
    assert!(pool.healthy());
    assert!(fallback_link.is_authenticated());
    assert_eq!(rejected_override.attempts.load(Ordering::SeqCst), 0);

    let misleading = manifest(99, &[]);
    fallback.emit(
        frame_type::PEER_PRESENCE,
        &json!({"peer_id": REMOTE, "manifest": misleading}),
    );
    next_event(&mut events, |event| {
        matches!(event, CloudRelayPoolEvent::PeerPresence { .. })
    })
    .await;
    assert_eq!(pool.status()["epoch"], 1);
    let mut invalid = manifest(100, &[]);
    invalid["signature_hmac"] = json!("0".repeat(64));
    fallback.emit(frame_type::TOPOLOGY_UPDATE, &invalid);
    next_event(&mut events, |event| matches!(event, CloudRelayPoolEvent::Warning { code, .. } if code == "MANIFEST_SIGNATURE_INVALID")).await;
    assert_eq!(pool.status()["epoch"], 1);
    assert_eq!(ring.lock().unwrap().load_manifest().unwrap(), Some(first));
    assert!(pool.apply_manifest(&invalid).is_err());

    let next = manifest(2, &descriptions);
    fallback.emit(frame_type::TOPOLOGY_UPDATE, &next);
    next_event(&mut events, |event| {
        matches!(event, CloudRelayPoolEvent::Topology { epoch: 2 })
    })
    .await;
    assert_eq!(ring.lock().unwrap().load_manifest().unwrap(), Some(next));
    assert!(fallback_link.is_authenticated());

    fallback.hold_send.store(true, Ordering::SeqCst);
    let active_pool = pool.clone();
    let send = tokio::spawn(async move {
        active_pool
            .publish_envelope(
                &envelope("in-flight", LOCAL, REMOTE, current_ms()),
                &CancellationToken::new(),
            )
            .await
    });
    timeout(DEFAULT_DEADLINE, fallback.send_entered.notified())
        .await
        .unwrap();
    primary.available.store(true, Ordering::SeqCst);
    let promoted = next_event(&mut events, |event| {
        matches!(event, CloudRelayPoolEvent::EndpointPromoted { .. })
    })
    .await;
    assert!(matches!(
        promoted,
        CloudRelayPoolEvent::EndpointPromoted {
            from_port: 80,
            to_port: 443,
            ..
        }
    ));
    assert_eq!(pool.status()["nodes"][0]["port"], 443);
    assert!(fallback_link.is_authenticated());
    pool.publish_envelope(
        &envelope("after-promotion", LOCAL, REMOTE, current_ms()),
        &CancellationToken::new(),
    )
    .await
    .unwrap();
    assert_eq!(primary.sent.lock().unwrap().len(), 1);
    assert!(fallback_link.is_authenticated());
    fallback.release_send.notify_one();
    assert_eq!(
        timeout(DEFAULT_DEADLINE, send)
            .await
            .unwrap()
            .unwrap()
            .unwrap()
            .ack["msg_id"],
        "in-flight"
    );
    wait_until(|| !fallback_link.is_authenticated()).await;
    while let Ok(event) = events.try_recv() {
        assert!(!matches!(
            event,
            CloudRelayPoolEvent::NodeDisconnected { .. }
        ));
    }

    primary.available.store(false, Ordering::SeqCst);
    primary.fail_ping.store(true, Ordering::SeqCst);
    next_event(&mut events, |event| {
        matches!(event, CloudRelayPoolEvent::NodeDisconnected { .. })
    })
    .await;
    wait_until(|| pool.status()["nodes"][0]["port"] == 80).await;
    assert!(pool.healthy());
    pool.close().await.unwrap();
    assert!(!fallback.latest().is_authenticated());
}

#[tokio::test]
async fn idle_node_in_signed_topology_is_skipped_and_disconnected() {
    let pin_a = "1".repeat(64);
    let pin_b = "2".repeat(64);
    let pin_idle = "3".repeat(64);
    let port_a = FixturePort::new(&pin_a, true, None);
    let port_b = FixturePort::new(&pin_b, true, None);
    let port_idle = FixturePort::new(&pin_idle, true, None);

    let mut idle_initial = node("node-idle-init", 445, &pin_idle, 50);
    idle_initial["state"] = json!("IDLE");
    let first = manifest(
        1,
        &[
            node("node-a", 443, &pin_a, 100),
            node("node-b", 444, &pin_b, 90),
            idle_initial,
        ],
    );
    let connector = Arc::new(FixtureConnector(BTreeMap::from([
        (443, port_a.clone()),
        (444, port_b.clone()),
        (445, port_idle.clone()),
    ])));
    let ring = ring();
    let pool = CloudRelayPool::start_with_connector(options(first), ring, connector)
        .await
        .unwrap();
    let mut events = pool.subscribe();
    wait_until(|| {
        pool.status()["nodes"]
            .as_array()
            .is_some_and(|nodes| nodes.len() == 2)
            && port_a.attempts.load(Ordering::SeqCst) >= 1
            && port_b.attempts.load(Ordering::SeqCst) >= 1
    })
    .await;
    assert_eq!(
        port_idle.attempts.load(Ordering::SeqCst),
        0,
        "IDLE node in bootstrap manifest must never be dialed"
    );
    let b_link = port_b.latest();
    assert!(b_link.is_authenticated());

    // Transition node-b to DRAINING first: must remain in topology.
    let mut b_draining = node("node-b", 444, &pin_b, 90);
    b_draining["state"] = json!("DRAINING");
    let draining_manifest = manifest(2, &[node("node-a", 443, &pin_a, 100), b_draining]);
    pool.apply_manifest(&draining_manifest).unwrap();
    next_event(&mut events, |event| {
        matches!(event, CloudRelayPoolEvent::Topology { epoch: 2 })
    })
    .await;
    assert_eq!(pool.status()["nodes"].as_array().unwrap().len(), 2);
    assert!(b_link.is_authenticated());

    // Transition node-b to IDLE (cat-relay-server drain_node final state): must disconnect in one step!
    let mut b_idle = node("node-b", 444, &pin_b, 90);
    b_idle["state"] = json!("IDLE");
    let idle_manifest = manifest(3, &[node("node-a", 443, &pin_a, 100), b_idle]);
    pool.apply_manifest(&idle_manifest).unwrap();
    next_event(&mut events, |event| {
        matches!(event, CloudRelayPoolEvent::Topology { epoch: 3 })
    })
    .await;
    wait_until(|| !b_link.is_authenticated()).await;
    let status = pool.status();
    let remaining: Vec<&str> = status["nodes"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|n| n["node_id"].as_str())
        .collect();
    assert_eq!(remaining, vec!["node-a"]);
    assert_eq!(port_idle.attempts.load(Ordering::SeqCst), 0);

    // Re-activating node-b from IDLE -> ACTIVE must reconnect cleanly.
    let reactivated_manifest = manifest(
        4,
        &[
            node("node-a", 443, &pin_a, 100),
            node("node-b", 444, &pin_b, 90),
        ],
    );
    pool.apply_manifest(&reactivated_manifest).unwrap();
    next_event(&mut events, |event| {
        matches!(event, CloudRelayPoolEvent::Topology { epoch: 4 })
    })
    .await;
    wait_until(|| {
        pool.status()["nodes"]
            .as_array()
            .is_some_and(|nodes| nodes.len() == 2)
            && port_b.latest().is_authenticated()
    })
    .await;

    pool.close().await.unwrap();
}

struct RangeScript {
    summary: Value,
    inbound: BTreeMap<String, Value>,
    inbound_states: Vec<Value>,
    calls: Mutex<Vec<Value>>,
    pushed: Mutex<Vec<Value>>,
    states: Mutex<Vec<Value>>,
}

impl RangeSyncIo for RangeScript {
    fn request<'call>(
        &'call self,
        request: &'call Value,
        _cancel: &'call CancellationToken,
    ) -> RelayFuture<'call, Value> {
        Box::pin(async move {
            self.calls.lock().unwrap().push(request.clone());
            match request["phase"].as_str().unwrap() {
                "summary" if request["entities"] == json!([LOCAL]) => Ok(self.summary.clone()),
                "summary" => {
                    assert_eq!(request["entities"], json!([REMOTE]));
                    let bucket = self.summary["diff_buckets"]
                        .as_object()
                        .unwrap()
                        .keys()
                        .next()
                        .unwrap();
                    Ok(
                        json!({"phase":"diff", "diff_buckets": { (bucket): ["unsubscribed-remote"] }}),
                    )
                }
                "fetch" => {
                    let want: Vec<String> =
                        serde_json::from_value(request["want_msg_ids"].clone()).unwrap();
                    assert_eq!(request["want_states_for"], request["want_msg_ids"]);
                    let mut envelopes: Vec<_> =
                        want.iter().map(|id| self.inbound[id].clone()).collect();
                    envelopes.push(envelope("unsolicited", PEER, LOCAL, current_ms()));
                    let states: Vec<_> = self
                        .inbound_states
                        .iter()
                        .filter(|state| want.iter().any(|id| state["msg_id"] == *id))
                        .cloned()
                        .collect();
                    Ok(json!({"phase": "fetch", "envelopes": envelopes, "state_updates": states}))
                }
                _ => panic!("unexpected request"),
            }
        })
    }

    fn envelope<'call>(
        &'call self,
        value: &'call Value,
        _cancel: &'call CancellationToken,
    ) -> RelayFuture<'call, Value> {
        Box::pin(async move {
            self.pushed.lock().unwrap().push(value.clone());
            Ok(json!({"status": "CLOUD_STORED", "msg_id": value["msg_id"]}))
        })
    }

    fn state<'call>(
        &'call self,
        state: &'call Value,
        _cancel: &'call CancellationToken,
    ) -> RelayFuture<'call, ()> {
        Box::pin(async move {
            self.states.lock().unwrap().push(state.clone());
            Ok(())
        })
    }
}

#[tokio::test]
async fn range_diff_is_bounded_verifies_bytes_and_reconciles_states_and_tombstones() {
    let ring = ring();
    let now = current_ms();
    let bucket = (now / 21_600_000).to_string();
    let local_messages = [
        envelope("backfill", PEER, LOCAL, now),
        envelope("tombstoned", PEER, LOCAL, now),
        envelope("outbound", LOCAL, REMOTE, now),
        envelope("wrong-author", PEER, REMOTE, now),
    ];
    let mut locally_tracked = processed("backfill", PEER, LOCAL, &format!("{LOCAL}#row-7"));
    locally_tracked["updated_at_ms"] = json!(now);
    let mut outbound_state = processed("outbound", LOCAL, REMOTE, &format!("{REMOTE}#row-7"));
    outbound_state["updated_at_ms"] = json!(now);
    {
        let mut store = ring.lock().unwrap();
        for item in &local_messages {
            assert!(store.put_envelope(item, now).unwrap());
        }
        assert!(store.upsert_state_track(&locally_tracked).unwrap());
        assert!(store.upsert_state_track(&outbound_state).unwrap());
        let ids = json!({ (bucket.clone()): ["backfill", "unchanged"] });
        let remote = json!({ (bucket.clone()): ["unchanged", "remote"] });
        let diff = compute_bucket_diff(&ids, &remote, &store).unwrap();
        assert_eq!(diff.client_missing_ids, ["remote"]);
        assert_eq!(diff.cloud_missing_ids, ["backfill"]);
        assert!(compute_bucket_diff(&ids, &json!({ (bucket.clone()): null }), &store).is_err());
    }
    let mut inbound: BTreeMap<_, _> = (0..34)
        .map(|index| {
            let id = format!("inbound-{index:02}");
            (id.clone(), envelope(&id, PEER, LOCAL, now))
        })
        .collect();
    inbound.insert(
        "wrong-target".into(),
        envelope("wrong-target", PEER, REMOTE, now),
    );
    let mut corrupt = envelope("bad-aead", PEER, LOCAL, now);
    corrupt["ciphertext_b64"] = json!("AAAA");
    inbound.insert("bad-aead".into(), corrupt);
    let cloud_state = json!({
        "msg_id": "inbound-00", "from_peer": PEER, "target_entity": LOCAL,
        "reporter_peer": "cloud-fixture", "stage": 1, "ack_seq": 1, "updated_at_ms": now,
        "note": null, "result": null, "meta": {},
    });
    let mut ids: Vec<_> = inbound.keys().cloned().collect();
    ids.push("tombstoned".into());
    let script = RangeScript {
        summary: json!({
            "phase": "diff", "in_sync": false, "diff_buckets": { (bucket): ids },
            "server_state_xor_hex": "0".repeat(64),
            "tombstones": [{"kind":"message","target_id":"tombstoned","deleted_at_ms":now}],
        }),
        inbound,
        inbound_states: vec![cloud_state.clone()],
        calls: Mutex::new(Vec::new()),
        pushed: Mutex::new(Vec::new()),
        states: Mutex::new(Vec::new()),
    };
    let entities = [LOCAL.to_owned()];
    let mut opts = RangeSyncOptions::new(&entities, LOCAL, "cloud-fixture");
    opts.now_ms = now;
    let mut events = Vec::new();
    let report = run_range_sync(
        &script,
        &ring,
        &opts,
        &CancellationToken::new(),
        &|item| {
            let bytes = decrypt_relay_payload(SECRET, item, 1024)?;
            Ok(serde_json::from_slice(&bytes)?)
        },
        |event| events.push(event),
    )
    .await
    .unwrap();
    assert_eq!(report.fetched_envelopes, 34);
    assert_eq!(report.fetched_states, 1);
    assert_eq!(report.backfilled_envelopes, 2);
    assert_eq!(report.backfilled_states, 2);
    assert_eq!(report.tombstones_merged, 1);
    assert!(!report.in_sync);
    assert_eq!(
        events
            .iter()
            .filter(|event| matches!(event, RangeSyncEvent::Envelope(_)))
            .count(),
        34
    );
    let pushed = script.pushed.lock().unwrap();
    assert_eq!(
        pushed
            .iter()
            .map(|item| item["msg_id"].as_str().unwrap())
            .collect::<Vec<_>>(),
        ["backfill", "outbound"]
    );
    assert!(pushed.iter().all(|item| item["backfill"] == true));
    let calls = script.calls.lock().unwrap();
    assert_eq!(calls[0]["phase"], "summary");
    assert_eq!(calls[1]["want_msg_ids"].as_array().unwrap().len(), 32);
    assert_eq!(calls[2]["want_msg_ids"].as_array().unwrap().len(), 4);
    assert_eq!(calls[3]["phase"], "summary");
    assert!(calls[0].get("bucketIdsMap").is_none());
    let store = ring.lock().unwrap();
    for id in [
        "tombstoned",
        "bad-aead",
        "wrong-target",
        "unsolicited",
        "unsubscribed-remote",
    ] {
        assert!(store.get_envelope(id).unwrap().is_none(), "{id}");
    }
    assert!(store
        .get_states_for_message("inbound-00")
        .unwrap()
        .contains(&cloud_state));
    assert!(store.is_tombstoned("tombstoned", LOCAL).unwrap());
}

#[tokio::test]
async fn node_loopback_uses_native_wire_crypto_and_verified_chunked_bundles() {
    use std::io;
    use std::path::{Path, PathBuf};
    use std::process::Stdio;

    use comm_core::serve::relay::crypto::sha256_hex;
    use comm_core::serve::relay::node_conn::{BundleDownloadRequest, BundleUploadRequest};
    use comm_core::serve::relay::{
        CloudRelayTransport, CloudRelayTransportOptions, RelayDeliveryObservation, RelayPeerConfig,
        RelayPollKind, RelaySendRequest,
    };
    use tokio::io::{AsyncBufReadExt, BufReader};
    use tokio::process::Command;

    struct TempFiles(PathBuf);
    impl Drop for TempFiles {
        fn drop(&mut self) {
            for file in ["bundle-input.bin", "bundle-output.bin", "bad-output.bin"] {
                let _ = std::fs::remove_file(self.0.join(file));
            }
            let _ = std::fs::remove_dir(self.0.join("transport-staging"));
            let _ = std::fs::remove_dir(&self.0);
        }
    }

    let executable = if cfg!(windows) { "node.exe" } else { "node" };
    let node_path = std::env::var_os("PATH")
        .and_then(|path| {
            std::env::split_paths(&path)
                .map(|dir| dir.join(executable))
                .find(|candidate| candidate.is_file())
        })
        .unwrap_or_else(|| PathBuf::from(executable));
    let mut command = Command::new(node_path);
    command
        .args(["--input-type=module", "--eval", LOOPBACK_NODE])
        .current_dir(Path::new(env!("CARGO_MANIFEST_DIR")).join("../../cloud-relay"))
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .kill_on_drop(true)
        .env_clear();
    #[cfg(windows)]
    if let Some(root) = std::env::var_os("SystemRoot") {
        command.env("SystemRoot", root);
    }
    let mut child = match command.spawn() {
        Ok(child) => child,
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            panic!("Node executable is required to run the relay wire-parity fixture")
        }
        Err(error) => panic!("Node loopback fixture could not start: {error}"),
    };
    let mut lines = BufReader::new(child.stdout.take().unwrap()).lines();
    let fixture: Value = serde_json::from_str(
        &timeout(DEFAULT_DEADLINE, lines.next_line())
            .await
            .unwrap()
            .unwrap()
            .expect("Node fixture readiness"),
    )
    .unwrap();
    let port = u16::try_from(fixture["port"].as_u64().unwrap()).unwrap();
    let node_id = "node-loopback";
    let bootstrap = manifest(
        1,
        &[node(node_id, port, fixture["pin"].as_str().unwrap(), 100)],
    );
    let mut config = options(bootstrap.clone());
    config.connect_timeout = Duration::from_secs(3);
    config.startup_wait = Duration::from_secs(3);
    config.heartbeat_timeout = Duration::from_millis(500);
    config.auto_range_sync = true;
    let ring = ring();
    let pool = CloudRelayPool::start(config, ring.clone()).await.unwrap();
    let token = CancellationToken::new();
    let mut events = pool.subscribe();

    let inbound = next_event(&mut events, |event| matches!(event,
        CloudRelayPoolEvent::Envelope { message, .. } if message.envelope["msg_id"] == "from-node"
    )).await;
    let CloudRelayPoolEvent::Envelope { message, .. } = inbound else {
        unreachable!()
    };
    assert_eq!(message.payload["content"], "encrypted-by-node");
    assert!(message.local_cursor_seq > 0);
    assert_eq!(pool.status()["epoch"], 2);
    assert!(ring
        .lock()
        .unwrap()
        .get_envelope("from-node")
        .unwrap()
        .is_some());
    let stored = pool
        .publish_envelope(&envelope("from-rust", LOCAL, REMOTE, current_ms()), &token)
        .await
        .unwrap();
    assert_eq!(stored.node_id, node_id);
    assert_eq!(stored.ack["status"], "CLOUD_STORED");

    let temp =
        TempFiles(std::env::temp_dir().join(format!("relay-pool-test-{}", uuid::Uuid::new_v4())));
    std::fs::create_dir(&temp.0).unwrap();
    let input = temp.0.join("bundle-input.bin");
    let output = temp.0.join("bundle-output.bin");
    let data: Vec<_> = (0..262_301).map(|index| (index % 251) as u8).collect();
    std::fs::write(&input, &data).unwrap();
    let hash = sha256_hex(&data);
    let bundle_id = "synthetic-m4-bundle";
    let mut upload = BundleUploadRequest::new(bundle_id, &input, &hash, data.len() as u64, REMOTE);
    upload.timeout = Some(DEFAULT_DEADLINE);
    let uploaded = pool
        .upload_bundle(&upload, Some(node_id), &token)
        .await
        .unwrap();
    assert_eq!(uploaded.node_id, node_id);
    assert_eq!(uploaded.ack["bundle_id"], bundle_id);
    assert!(uploaded.ack["fixture_chunk_count"].as_u64().unwrap() >= 2);

    let mut bad = BundleDownloadRequest::new(
        bundle_id,
        temp.0.join("bad-output.bin"),
        "ab".repeat(32),
        data.len() as u64,
    );
    bad.timeout = Some(DEFAULT_DEADLINE);
    assert_eq!(
        pool.download_bundle(&bad, Some(node_id), &token)
            .await
            .unwrap_err()
            .code,
        "BUNDLE_SHA256_MISMATCH"
    );
    assert!(!bad.out_file_path.exists());
    wait_until(|| pool.healthy() && pool.status()["nodes"][0]["ewma_rtt_ms"].is_number()).await;
    let mut download = BundleDownloadRequest::new(bundle_id, &output, &hash, data.len() as u64);
    download.timeout = Some(DEFAULT_DEADLINE);
    let received = pool
        .download_bundle(&download, Some(node_id), &token)
        .await
        .unwrap();
    assert_eq!(received.node_id, node_id);
    assert_eq!(received.bundle_id, bundle_id);
    assert_eq!(received.total_bytes, data.len() as u64);
    assert_eq!(received.sha256, hash);
    assert_eq!(std::fs::read(output).unwrap(), data);
    assert_eq!(std::fs::read_dir(&temp.0).unwrap().count(), 2);
    pool.release_bundle(bundle_id, node_id, &token)
        .await
        .unwrap();
    assert_eq!(
        timeout(DEFAULT_DEADLINE, lines.next_line())
            .await
            .unwrap()
            .unwrap()
            .unwrap(),
        "released"
    );
    pool.close().await.unwrap();
    let mut transport_config = options(bootstrap);
    transport_config.connect_timeout = Duration::from_secs(3);
    transport_config.startup_wait = Duration::from_secs(3);
    transport_config.heartbeat_timeout = Duration::from_millis(500);
    transport_config.auth.request_timeout = Duration::from_secs(1);
    let transport_ring = RelayRingStore::open_in_memory().unwrap().into_shared();
    let transport = CloudRelayTransport::start(
        transport_config,
        transport_ring.clone(),
        CloudRelayTransportOptions::new(
            vec![RelayPeerConfig {
                machine_id: "fixture-remote".into(),
                peer_id: REMOTE.into(),
                sender_account: "synthetic-sender".into(),
                relay_key: "synthetic-board".into(),
                group_id: "synthetic-group".into(),
                route_generation: 1,
                channel: "cloud-relay".into(),
            }],
            temp.0.join("transport-staging"),
        ),
        None,
    )
    .await
    .unwrap();
    let inbound = timeout(DEFAULT_DEADLINE, async {
        loop {
            let messages = transport.poll(RelayPollKind::Frames, &token).await.unwrap();
            if let Some(item) = messages
                .into_iter()
                .find(|event| event.relay_id == "agent-from-node")
            {
                break item;
            }
            sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .expect("public relay must project the Node agent envelope");
    assert_eq!(inbound.from_machine, "fixture-remote");
    assert_eq!(inbound.transport_mode, "cloud");
    assert_eq!(inbound.op, "message");
    assert_eq!(
        inbound.frame["source"],
        "antigravity/desktop/fixture-source"
    );
    assert_eq!(inbound.frame["body"], "public transport inbound");
    assert_eq!(
        inbound.frame["recipients"],
        json!(["codex/desktop/fixture-target"])
    );
    let route = inbound
        .original_route()
        .expect("registered original cloud route");
    assert_eq!(route.machine_id, "fixture-remote");
    assert_eq!(route.peer_id, REMOTE);
    assert_eq!(route.sender_account, "synthetic-sender");
    assert_eq!(route.relay_key, "synthetic-board");
    assert_eq!(route.group_id, "synthetic-group");
    assert_eq!(route.route_generation, 1);
    transport.acknowledge(&inbound).await.unwrap();
    let cursor = transport_ring
        .lock()
        .unwrap()
        .get_meta_json("core_transport_cursor_fixture_machine")
        .unwrap()
        .expect("persisted inbox cursor");
    assert_eq!(cursor["seq"].as_u64(), Some(inbound.seq));
    let request = RelaySendRequest {
        target_machine: "fixture-remote".into(),
        op: "message".into(),
        dedupe_key: "fixture-public-send".into(),
        source: "codex/desktop/fixture-target".into(),
        recipients: vec![json!("antigravity/desktop/fixture-source")],
        in_reply_to: None,
        body: "public transport outbound".into(),
        meta: json!({"fixture": true}),
        attachments: Vec::new(),
    };
    let sent = transport.send(&request, &token).await.unwrap();
    assert_eq!(sent.transport_mode, "cloud");
    assert_eq!(sent.node_id.as_deref(), Some(node_id));
    assert_eq!(sent.bundle_id, None);
    assert_eq!(
        transport
            .verify(
                &request.target_machine,
                &request.dedupe_key,
                Some(&sent.relay_id),
                &token
            )
            .await
            .unwrap(),
        RelayDeliveryObservation::Accepted,
    );
    let mut ackless = request;
    ackless.dedupe_key = "fixture-public-no-ack".into();
    ackless.body = "node received without sender ack".into();
    let uncertain = transport.send(&ackless, &token).await.unwrap_err();
    assert!(uncertain.outcome_unknown);
    assert_eq!(
        transport
            .verify(&ackless.target_machine, &ackless.dedupe_key, None, &token)
            .await
            .unwrap(),
        RelayDeliveryObservation::Accepted,
    );
    transport.close().await.unwrap();
    child.kill().await.unwrap();
    let temp_root = temp.0.clone();
    drop(temp);
    assert!(!temp_root.exists(), "fixture staging was not fully cleaned");
}

const LOOPBACK_NODE: &str = r#"
import * as crypto from "node:crypto";
import tls from "node:tls";
import assert from "node:assert/strict";
import {
  BUNDLE_CHUNK_BYTES, FRAME_TYPES as F, PROTOCOL_VERSION, WIRE_PREFACE, WireFrameDecoder,
  decodeHybridFramePayload, decodeJsonFramePayload, encodeHybridFrame, encodeJsonFrame,
} from "./src/protocol.mjs";
import {
  decryptRelayPayload, encryptRelayPayload, sha256Hex, signClusterManifest, verifyAuthHmac,
} from "./src/crypto.mjs";

const secret = "m4-synthetic-pool-test-secret";
const nodeId = "node-loopback";
const peer = "M_fixture_local";
const target = "M_fixture_remote";

function tag(kind, ...parts) {
  const body = Buffer.concat(parts);
  let rest = body.length;
  const length = [];
  while (rest > 0) {
    length.unshift(rest & 255);
    rest >>>= 8;
  }
  return Buffer.concat([
    Buffer.from(body.length < 128 ? [kind, body.length] : [kind, 0x80 | length.length, ...length]),
    body,
  ]);
}

const pair = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
const signatureAlgorithm = Buffer.from("300a06082a8648ce3d040302", "hex");
const name = tag(0x30, tag(0x31, tag(0x30, Buffer.from("0603550403", "hex"), tag(0x0c, Buffer.from(nodeId)))));
const validity = tag(0x30, tag(0x17, Buffer.from("250101000000Z")), tag(0x17, Buffer.from("350101000000Z")));
const tbs = tag(0x30, Buffer.from("a003020102020101", "hex"), signatureAlgorithm, name, validity, name,
  pair.publicKey.export({ type: "spki", format: "der" }));
const der = tag(0x30, tbs, signatureAlgorithm, tag(0x03, Buffer.from([0]), crypto.sign("sha256", tbs, pair.privateKey)));
const cert = "-----BEGIN CERTIFICATE-----\n" + der.toString("base64").match(/.{1,64}/g).join("\n") + "\n-----END CERTIFICATE-----\n";
const key = pair.privateKey.export({ type: "pkcs8", format: "pem" });
const pin = sha256Hex(der);
const bundles = new Map();
let acknowledgedWithoutSenderReceipt = 0;

const server = tls.createServer({ key, cert }, socket => {
  const challenge = crypto.randomBytes(16).toString("hex");
  const decoder = new WireFrameDecoder();
  let prefix = Buffer.alloc(0);
  let prefaced = false;
  let authenticated = false;
  let delivered = false;
  const respond = (type, payload) => socket.write(encodeJsonFrame(type, payload));
  socket.on("error", () => {});
  socket.on("data", data => {
    if (!prefaced) {
      prefix = Buffer.concat([prefix, data]);
      if (prefix.length < WIRE_PREFACE.length) return;
      assert.deepEqual(prefix.subarray(0, WIRE_PREFACE.length), WIRE_PREFACE);
      data = prefix.subarray(WIRE_PREFACE.length);
      prefix = null;
      prefaced = true;
      respond(F.SERVER_HELLO, { protocol: PROTOCOL_VERSION, challenge, node_id: nodeId, node_state: "ACTIVE" });
    }
    for (const frame of decoder.push(data)) {
      if (frame.frameType === F.BUNDLE_CHUNK) {
        assert.equal(authenticated, true);
        const part = decodeHybridFramePayload(frame.payload);
        const bundle = bundles.get(part.header.bundle_id);
        assert.equal(part.header.offset, bundle.length);
        bundle.length += part.data.length;
        bundle.chunks.push(part.data);
        continue;
      }
      const body = decodeJsonFramePayload(frame.payload);
      if (!authenticated) {
        assert.equal(frame.frameType, F.CLIENT_AUTH);
        assert.equal(body.peer_id, peer);
        assert.ok(body.known_epoch === 1 || body.known_epoch === 2);
        assert.equal(verifyAuthHmac(secret, { ...body, challenge }, body.hmac), true);
        authenticated = true;
        const manifest = signClusterManifest(secret, {
          epoch: 2, entities: {}, tombstones: [],
          nodes: [{ node_id: nodeId, cert_sha256: pin, state: "ACTIVE", priority: 100, endpoints: [
            { host: "127.0.0.1", port: server.address().port, high_bandwidth: false },
          ]}],
        });
        respond(F.AUTH_OK, { ok: true, node_id: nodeId, node_state: "ACTIVE", epoch: 2, manifest });
        continue;
      }
      switch (frame.frameType) {
        case F.PING: {
          respond(F.PONG, { seq: body.seq, client_ts_ms: body.client_ts_ms,
            server_ts_ms: Date.now(), node_state: "ACTIVE", free_bytes: 5000000 });
          if (!delivered) {
            delivered = true;
            const env = { msg_id: "from-node", from_peer: "M_test_origin", from_machine: "synthetic-fixture",
              target_entity: peer, dedupe_key: "key-from-node", origin_kind: "agent_peer",
              created_at_ms: Date.now(), ttl_sec: 604800 };
            const enc = encryptRelayPayload({ ...env, clusterSecret: secret, payload: { content: "encrypted-by-node" } });
            respond(F.RELAY_ENVELOPE, { ...env, ...enc });
            const agentEnvelope = { ...env, msg_id: "agent-from-node", dedupe_key: "key-agent-from-node",
              from_peer: target, from_machine: "fixture-remote" };
            const agentPayload = { op: "message", source: "antigravity/desktop/fixture-source",
              recipients: ["codex/desktop/fixture-target"], body: "public transport inbound", meta: { fixture: true } };
            const agentCiphertext = encryptRelayPayload({ ...agentEnvelope, clusterSecret: secret, payload: agentPayload });
            respond(F.RELAY_ENVELOPE, { ...agentEnvelope, ...agentCiphertext });
          }
          break;
        }
        case F.RANGE_SYNC_REQ:
          respond(F.RANGE_SYNC_RES, { req_id: body.req_id, phase: "done", in_sync: true, server_state_xor_hex: body.state_xor_hex });
          break;
        case F.STATE_TRACK_UPDATE:
          assert.equal(body.reporter_peer, peer);
          assert.equal(body.stage, 2);
          break;
        case F.RELAY_ENVELOPE: {
          const payload = decryptRelayPayload({ clusterSecret: secret, envelope: body, parseJson: true }).payload;
          if (body.dedupe_key === "fixture-public-no-ack") {
            assert.equal(++acknowledgedWithoutSenderReceipt, 1);
            assert.equal(body.target_entity, target);
            assert.equal(payload.body, "node received without sender ack");
            respond(F.STATE_TRACK_UPDATE, {
              msg_id: body.msg_id, from_peer: peer, target_entity: target, reporter_peer: target,
              stage: 3, ack_seq: 1, result: null, updated_at_ms: Date.now(), meta: { request_id: "fixture-public-no-ack" },
            });
            break;
          } else if (body.msg_id === "from-rust") {
            assert.equal(payload.content, "from-rust");
          } else {
            assert.equal(body.dedupe_key, "fixture-public-send");
            assert.equal(body.target_entity, target);
            assert.equal(payload.op, "message");
            assert.equal(payload.body, "public transport outbound");
            assert.equal(payload.bundle_ref, null);
            assert.deepEqual(payload.recipients, ["antigravity/desktop/fixture-source"]);
          }
          respond(F.ENVELOPE_ACK, { req_id: body.req_id, status: "CLOUD_STORED", msg_id: body.msg_id,
            dedupe_key: body.dedupe_key, node_seq: 1, stored_at_ms: Date.now() });
          break;
        }
        case F.BUNDLE_UPLOAD_INIT: {
          assert.equal(body.target_entity, target);
          bundles.set(body.bundle_id, { hash: body.bundle_sha256, expected: body.total_bytes, chunks: [], length: 0 });
          respond(F.BUNDLE_COMPLETE, { req_id: body.req_id, bundle_id: body.bundle_id, status: "READY_TO_STREAM" });
          break;
        }
        case F.BUNDLE_COMPLETE: {
          const bundle = bundles.get(body.bundle_id);
          assert.equal(body.finish, true);
          const stored = Buffer.concat(bundle.chunks);
          assert.equal(stored.length, bundle.expected);
          assert.equal(sha256Hex(stored), bundle.hash);
          bundle.stored = stored;
          respond(F.BUNDLE_COMPLETE, { req_id: body.req_id, bundle_id: body.bundle_id, status: "STORED",
            total_bytes: stored.length, bundle_sha256: bundle.hash, fixture_chunk_count: bundle.chunks.length });
          break;
        }
        case F.BUNDLE_DOWNLOAD_REQ: {
          const data = bundles.get(body.bundle_id).stored;
          for (let offset = 0; offset < data.length; offset += BUNDLE_CHUNK_BYTES) {
            const end = Math.min(offset + BUNDLE_CHUNK_BYTES, data.length);
            socket.write(encodeHybridFrame(F.BUNDLE_DOWNLOAD_RES, {
              req_id: body.req_id, bundle_id: body.bundle_id, total_bytes: data.length, offset, eof: end === data.length,
            }, data.subarray(offset, end)));
          }
          break;
        }
        case F.BUNDLE_RELEASE_ACK:
          assert.equal(body.receiver_peer, peer);
          assert.equal(bundles.delete(body.bundle_id), true);
          console.log("released");
          break;
        default:
          throw new Error("unexpected synthetic relay frame");
      }
    }
  });
});
await new Promise((resolve, reject) => {
  server.once("error", reject);
  server.listen(0, "127.0.0.1", resolve);
});
console.log(JSON.stringify({ port: server.address().port, pin }));
"#;
