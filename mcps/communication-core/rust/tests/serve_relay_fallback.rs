use std::{
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, AtomicUsize, Ordering},
        Arc, Mutex,
    },
    time::Duration,
};

use comm_core::serve::relay::ring_store::{RelayRingStore, SharedRelayRingStore};
use comm_core::serve::relay::{
    FallbackPolicy, FallbackRelayTransport, RelayAttachmentRef, RelayBackend,
    RelayDeliveryObservation, RelayError, RelayFuture, RelayInboundEvent, RelayPollKind,
    RelayResult, RelayRouteIdentity, RelaySendRequest, RelaySendResult,
};
use serde_json::{json, Value};
use tokio::sync::{broadcast, Notify};
use tokio_util::sync::CancellationToken;

struct Backend {
    online: AtomicBool,
    result: Mutex<Option<RelayError>>,
    verification: Mutex<RelayDeliveryObservation>,
    send_calls: AtomicUsize,
    bundle_calls: AtomicUsize,
    polls: AtomicUsize,
    bundle_polls: AtomicUsize,
    evictions: AtomicUsize,
    closes: AtomicUsize,
    pause: AtomicBool,
    notify: Notify,
    allow: Notify,
    poll_fails: AtomicBool,
    route_generation: AtomicUsize,
    receipt_store: Mutex<Option<SharedRelayRingStore>>,
    events: broadcast::Sender<RelayInboundEvent>,
}

impl Backend {
    fn new(online: bool, err: Option<RelayError>) -> Arc<Self> {
        let (events, _) = broadcast::channel(8);
        Arc::new(Self {
            online: AtomicBool::new(online),
            result: Mutex::new(err),
            verification: Mutex::new(RelayDeliveryObservation::Unknown),
            send_calls: AtomicUsize::new(0),
            bundle_calls: AtomicUsize::new(0),
            polls: AtomicUsize::new(0),
            bundle_polls: AtomicUsize::new(0),
            evictions: AtomicUsize::new(0),
            closes: AtomicUsize::new(0),
            pause: AtomicBool::new(false),
            notify: Notify::new(),
            allow: Notify::new(),
            poll_fails: AtomicBool::new(false),
            route_generation: AtomicUsize::new(1),
            receipt_store: Mutex::new(None),
            events,
        })
    }

    async fn answer(&self, input: &RelaySendRequest) -> RelayResult<RelaySendResult> {
        if self.pause.load(Ordering::SeqCst) {
            self.notify.notify_one();
            self.allow.notified().await;
        }
        if let Some(error) = self.result.lock().unwrap().clone() {
            return Err(error);
        }
        Ok(RelaySendResult {
            relay_id: format!("fixture-{}", input.dedupe_key),
            transport_mode: "cloud".into(),
            node_id: Some("fixture".into()),
            bundle_id: None,
        })
    }
}

impl RelayBackend for Backend {
    fn send<'call>(
        &'call self,
        request: &'call RelaySendRequest,
        _cancel: &'call CancellationToken,
    ) -> RelayFuture<'call, RelaySendResult> {
        Box::pin(async move {
            self.send_calls.fetch_add(1, Ordering::SeqCst);
            self.answer(request).await
        })
    }

    fn send_bundle<'call>(
        &'call self,
        request: &'call RelaySendRequest,
        _cancel: &'call CancellationToken,
    ) -> RelayFuture<'call, RelaySendResult> {
        Box::pin(async move {
            self.bundle_calls.fetch_add(1, Ordering::SeqCst);
            self.answer(request).await
        })
    }

    fn verify<'call>(
        &'call self,
        _target: &'call str,
        _dedupe: &'call str,
        _id: Option<&'call str>,
        _cancel: &'call CancellationToken,
    ) -> RelayFuture<'call, RelayDeliveryObservation> {
        Box::pin(async { Ok(self.verification.lock().unwrap().clone()) })
    }

    fn evict_unsent<'call>(
        &'call self,
        _target: &'call str,
        _dedupe: &'call str,
    ) -> RelayFuture<'call, ()> {
        Box::pin(async {
            self.evictions.fetch_add(1, Ordering::SeqCst);
            Ok(())
        })
    }

    fn poll<'call>(
        &'call self,
        kind: RelayPollKind,
        _cancel: &'call CancellationToken,
    ) -> RelayFuture<'call, Vec<RelayInboundEvent>> {
        Box::pin(async move {
            match kind {
                RelayPollKind::Frames => &self.polls,
                RelayPollKind::Bundles => &self.bundle_polls,
            }
            .fetch_add(1, Ordering::SeqCst);
            if self.poll_fails.load(Ordering::SeqCst) {
                return Err(RelayError::new("fixture_poll_failed", "test failure"));
            }
            Ok(Vec::new())
        })
    }
    fn subscribe(&self) -> Option<broadcast::Receiver<RelayInboundEvent>> {
        Some(self.events.subscribe())
    }
    fn configured_route(&self, target_machine: &str) -> Option<RelayRouteIdentity> {
        Some(RelayRouteIdentity {
            machine_id: target_machine.into(),
            peer_id: "M_fixture".into(),
            sender_account: "fixture-qq".into(),
            relay_key: "fixture-relay".into(),
            group_id: "fixture-group".into(),
            route_generation: self.route_generation.load(Ordering::SeqCst) as i64,
        })
    }
    fn receipt_store(&self) -> Option<SharedRelayRingStore> {
        self.receipt_store.lock().unwrap().clone()
    }
    fn healthy(&self) -> bool {
        self.online.load(Ordering::SeqCst)
    }
    fn diagnostics(&self) -> Value {
        json!({"online":self.healthy()})
    }
    fn close(&self) -> RelayFuture<'_, ()> {
        Box::pin(async {
            self.closes.fetch_add(1, Ordering::SeqCst);
            Ok(())
        })
    }
}

fn request(key: &str, op: &str) -> RelaySendRequest {
    RelaySendRequest {
        target_machine: "fixture-training".into(),
        op: op.into(),
        dedupe_key: key.into(),
        source: "codex/desktop/fixture".into(),
        recipients: vec![json!("antigravity/desktop/peer")],
        in_reply_to: None,
        body: "测试".into(),
        meta: json!({}),
        attachments: Vec::new(),
    }
}

#[tokio::test]
async fn an_uncertain_send_still_fences_fallback_after_reopening_sqlite() {
    let root = std::env::temp_dir().join(format!("m4-outbound-restart-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir(&root).unwrap();
    let db = root.join("ring.sqlite");
    let token = CancellationToken::new();
    let input = request("unknown-across-restart", "message");
    {
        let primary = Backend::new(
            true,
            Some(RelayError::new("request_timeout", "fixture reply absent").unknown()),
        );
        *primary.receipt_store.lock().unwrap() =
            Some(RelayRingStore::open(&db).unwrap().into_shared());
        let qq = Backend::new(true, None);
        let router = FallbackRelayTransport::new(primary.clone(), Some(qq.clone()));
        assert!(
            router
                .send(&input, &token)
                .await
                .unwrap_err()
                .outcome_unknown
        );
        assert_eq!(primary.send_calls.load(Ordering::SeqCst), 1);
        assert_eq!(qq.send_calls.load(Ordering::SeqCst), 0);
        router.close().await.unwrap();
    }
    {
        let primary = Backend::new(false, None);
        *primary.receipt_store.lock().unwrap() =
            Some(RelayRingStore::open(&db).unwrap().into_shared());
        let qq = Backend::new(true, None);
        let router = FallbackRelayTransport::new(primary.clone(), Some(qq.clone()));
        let error = router.send(&input, &token).await.unwrap_err();
        assert_eq!(error.code, "relay_outcome_unknown");
        assert!(error.outcome_unknown);
        assert_eq!(primary.send_calls.load(Ordering::SeqCst), 0);
        assert_eq!(qq.send_calls.load(Ordering::SeqCst), 0);
        let mut changed = input.clone();
        changed.body.push('新');
        assert_eq!(
            router.send(&changed, &token).await.unwrap_err().code,
            "relay_dedupe_conflict"
        );
        *primary.verification.lock().unwrap() = RelayDeliveryObservation::KnownUnsent;
        *qq.verification.lock().unwrap() = RelayDeliveryObservation::KnownUnsent;
        assert_eq!(
            router
                .verify(&input.target_machine, &input.dedupe_key, None, &token)
                .await
                .unwrap(),
            RelayDeliveryObservation::KnownUnsent
        );
        let accepted = router.send(&input, &token).await.unwrap();
        assert_eq!(accepted.transport_mode, "qq_fallback");
        assert_eq!(qq.send_calls.load(Ordering::SeqCst), 1);
        router.close().await.unwrap();
    }
    {
        let primary = Backend::new(false, None);
        *primary.receipt_store.lock().unwrap() =
            Some(RelayRingStore::open(&db).unwrap().into_shared());
        let qq = Backend::new(true, None);
        let router = FallbackRelayTransport::new(primary, Some(qq.clone()));
        assert_eq!(
            router.send(&input, &token).await.unwrap().transport_mode,
            "qq_fallback"
        );
        assert_eq!(qq.send_calls.load(Ordering::SeqCst), 0);
        router.close().await.unwrap();
    }
    std::fs::remove_file(db).unwrap();
    std::fs::remove_dir(root).unwrap();
}

#[tokio::test]
async fn bound_reply_does_not_cross_a_rotated_fallback_route() {
    let primary = Backend::new(false, None);
    let qq = Backend::new(true, None);
    qq.route_generation.store(2, Ordering::SeqCst);
    let router = FallbackRelayTransport::new(primary.clone(), Some(qq.clone()));
    let token = CancellationToken::new();
    let input = request("bound-receipt", "processing_ack");
    let route = primary.configured_route(&input.target_machine).unwrap();
    let error = router
        .send_for_route(&input, &route, false, &token)
        .await
        .unwrap_err();
    assert_eq!(error.code, "relay_route_changed");
    assert!(error.known_unsent());
    assert_eq!(qq.send_calls.load(Ordering::SeqCst), 0);
    qq.route_generation.store(1, Ordering::SeqCst);
    let receipt = router
        .send_for_route(&input, &route, false, &token)
        .await
        .unwrap();
    assert_eq!(receipt.transport_mode, "qq_fallback");
    assert_eq!(qq.send_calls.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn cloud_authorization_denial_is_not_a_path_change_signal() {
    let primary = Backend::new(
        true,
        Some(RelayError::new("ACCESS_PIN_REQUIRED", "fixture access missing").before_send()),
    );
    let qq = Backend::new(true, None);
    let router = FallbackRelayTransport::new(primary.clone(), Some(qq.clone()));
    let error = router
        .send(
            &request("policy-refusal", "message"),
            &CancellationToken::new(),
        )
        .await
        .unwrap_err();
    assert_eq!(error.code, "ACCESS_PIN_REQUIRED");
    assert!(error.known_unsent());
    assert!(!error.cloud_fallback_exhausted);
    assert_eq!(qq.send_calls.load(Ordering::SeqCst), 0);
}

#[tokio::test]
async fn known_unsent_handoff_evicts_primary_and_duplicate_returns_original() {
    let primary = Backend::new(
        true,
        Some(RelayError::new("NOT_AUTHENTICATED", "test node inactive").before_send()),
    );
    let qq = Backend::new(true, None);
    let router = FallbackRelayTransport::new(primary.clone(), Some(qq.clone()));
    let token = CancellationToken::new();
    let mut input = request("safe", "message");
    let result = router.send(&input, &token).await.unwrap();
    assert_eq!(result.transport_mode, "qq_fallback");
    assert_eq!(primary.evictions.load(Ordering::SeqCst), 1);
    assert_eq!(
        router.send(&input, &token).await.unwrap().relay_id,
        result.relay_id
    );
    input.body.push('!');
    assert_eq!(
        router.send(&input, &token).await.unwrap_err().code,
        "relay_dedupe_conflict"
    );
    assert_eq!(primary.send_calls.load(Ordering::SeqCst), 1);
    assert_eq!(qq.send_calls.load(Ordering::SeqCst), 1);
    assert_eq!(
        router
            .verify(
                &input.target_machine,
                &input.dedupe_key,
                Some(&result.relay_id),
                &token
            )
            .await
            .unwrap(),
        RelayDeliveryObservation::Accepted
    );
}

#[tokio::test]
async fn unknown_message_never_jumps_channels_even_if_repeated_when_primary_is_offline() {
    let primary = Backend::new(
        true,
        Some(RelayError::new("CONNECTION_CLOSED", "test closed after write").unknown()),
    );
    let qq = Backend::new(true, None);
    let router = FallbackRelayTransport::new(primary.clone(), Some(qq.clone()));
    let token = CancellationToken::new();
    let input = request("uncertain", "message");
    let first = router.send(&input, &token).await.unwrap_err();
    assert!(
        first.outcome_unknown
            && first.request_sent == Some(true)
            && !first.cloud_fallback_exhausted
    );
    primary.online.store(false, Ordering::SeqCst);
    assert!(
        router
            .send(&input, &token)
            .await
            .unwrap_err()
            .outcome_unknown
    );
    assert_eq!(qq.send_calls.load(Ordering::SeqCst), 0);
    assert_eq!(primary.evictions.load(Ordering::SeqCst), 0);
    assert_eq!(
        router
            .verify(&input.target_machine, &input.dedupe_key, None, &token)
            .await
            .unwrap(),
        RelayDeliveryObservation::Unknown
    );
    *primary.verification.lock().unwrap() = RelayDeliveryObservation::Accepted;
    assert_eq!(
        router
            .verify(&input.target_machine, &input.dedupe_key, None, &token)
            .await
            .unwrap(),
        RelayDeliveryObservation::Accepted
    );
}

#[tokio::test]
async fn idempotent_read_can_fall_back_without_losing_prior_cloud_uncertainty() {
    let primary = Backend::new(
        true,
        Some(RelayError::new("CONNECTION_CLOSED", "test ambiguous").unknown()),
    );
    let qq = Backend::new(
        true,
        Some(RelayError::new("ONEBOT_NETWORK_ERROR", "not sent").before_send()),
    );
    let router = FallbackRelayTransport::new(primary.clone(), Some(qq.clone()));
    let token = CancellationToken::new();
    let error = router
        .send(&request("lookup", "status_query"), &token)
        .await
        .unwrap_err();
    assert!(error.cloud_fallback_exhausted && error.outcome_unknown);
    assert_eq!(error.cloud_error_code.as_deref(), Some("CONNECTION_CLOSED"));
    assert_eq!(
        error.fallback_error_code.as_deref(),
        Some("ONEBOT_NETWORK_ERROR")
    );
    assert_eq!(qq.send_calls.load(Ordering::SeqCst), 1);
    assert_eq!(primary.evictions.load(Ordering::SeqCst), 0);
}

#[tokio::test]
async fn repeated_caller_while_in_flight_and_dropped_task_cannot_create_second_send() {
    let primary = Backend::new(true, None);
    primary.pause.store(true, Ordering::SeqCst);
    let qq = Backend::new(true, None);
    let router = Arc::new(FallbackRelayTransport::new(
        primary.clone(),
        Some(qq.clone()),
    ));
    let worker = router.clone();
    let handle = tokio::spawn(async move {
        worker
            .send(
                &request("single-flight", "message"),
                &CancellationToken::new(),
            )
            .await
    });
    tokio::time::timeout(Duration::from_secs(1), primary.notify.notified())
        .await
        .unwrap();
    let duplicate = router
        .send(
            &request("single-flight", "message"),
            &CancellationToken::new(),
        )
        .await
        .unwrap_err();
    assert_eq!(duplicate.code, "relay_outcome_unknown");
    assert!(duplicate.outcome_unknown);
    handle.abort();
    assert!(handle.await.unwrap_err().is_cancelled());
    primary.online.store(false, Ordering::SeqCst);
    assert!(
        router
            .send(
                &request("single-flight", "message"),
                &CancellationToken::new()
            )
            .await
            .unwrap_err()
            .outcome_unknown
    );
    assert_eq!(qq.send_calls.load(Ordering::SeqCst), 0);
    router.close().await.unwrap();
}

#[tokio::test]
async fn overlong_qq_frame_can_upgrade_without_marking_dual_channel_failure() {
    let primary = Backend::new(false, None);
    let qq = Backend::new(true, None);
    let router = FallbackRelayTransport::new(primary.clone(), Some(qq.clone()));
    let token = CancellationToken::new();
    let mut input = request("large-text", "message");
    input.body = "界".repeat(2200);
    let error = router.send(&input, &token).await.unwrap_err();
    assert_eq!(error.code, "relay_frame_too_large");
    assert!(error.known_unsent() && error.via_cloud_fallback && !error.cloud_fallback_exhausted);
    assert_eq!(qq.send_calls.load(Ordering::SeqCst), 0);
    assert_eq!(
        router
            .send_bundle(&input, &token)
            .await
            .unwrap()
            .transport_mode,
        "qq_fallback"
    );
    assert_eq!(qq.bundle_calls.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn poll_uses_independent_intervals_and_does_not_clear_backoff_when_health_changes() {
    let primary = Backend::new(false, None);
    let qq = Backend::new(true, None);
    let config = FallbackPolicy {
        idle_frames: Duration::from_secs(3),
        idle_bundles: Duration::from_secs(4),
        degraded_frames: Duration::from_millis(20),
        degraded_bundles: Duration::from_millis(35),
        error_backoff_base: Duration::from_millis(140),
        error_backoff_max: Duration::from_secs(1),
        idle_jitter: 0.0,
        degraded_jitter: 0.0,
        ..FallbackPolicy::default()
    };
    let router =
        FallbackRelayTransport::with_policy(primary.clone(), Some(qq.clone()), config).unwrap();
    let token = CancellationToken::new();
    qq.poll_fails.store(true, Ordering::SeqCst);
    router.poll(RelayPollKind::Frames, &token).await.unwrap();
    qq.poll_fails.store(false, Ordering::SeqCst);
    router.poll(RelayPollKind::Bundles, &token).await.unwrap();
    primary.online.store(true, Ordering::SeqCst);
    router.poll(RelayPollKind::Frames, &token).await.unwrap();
    tokio::time::sleep(Duration::from_millis(45)).await;
    primary.online.store(false, Ordering::SeqCst);
    router.poll(RelayPollKind::Bundles, &token).await.unwrap();
    router.poll(RelayPollKind::Frames, &token).await.unwrap();
    assert_eq!(qq.polls.load(Ordering::SeqCst), 1);
    assert_eq!(qq.bundle_polls.load(Ordering::SeqCst), 2);
    tokio::time::sleep(Duration::from_millis(140)).await;
    router.poll(RelayPollKind::Frames, &token).await.unwrap();
    assert_eq!(qq.polls.load(Ordering::SeqCst), 2);
}

#[tokio::test]
async fn push_deduplicates_copies_and_close_drains_each_backend_once() {
    let primary = Backend::new(true, None);
    let qq = Backend::new(true, None);
    let router = Arc::new(FallbackRelayTransport::new(
        primary.clone(),
        Some(qq.clone()),
    ));
    let mut incoming = router.subscribe();
    router.start_inbound().unwrap();
    router.start_inbound().unwrap();
    let event = RelayInboundEvent {
        seq: 1,
        relay_id: "received-once".into(),
        from_machine: "fixture-training".into(),
        transport_mode: "cloud".into(),
        op: "message".into(),
        frame: json!({"fixture":true}),
        attachments: Vec::new(),
        received_at: "2026-12-08T00:00:00Z".into(),
    };
    primary.events.send(event.clone()).unwrap();
    qq.events.send(event).unwrap();
    assert_eq!(
        tokio::time::timeout(Duration::from_secs(1), incoming.recv())
            .await
            .unwrap()
            .unwrap()
            .relay_id,
        "received-once"
    );
    assert!(
        tokio::time::timeout(Duration::from_millis(50), incoming.recv())
            .await
            .is_err()
    );
    assert_eq!(router.diagnostics()["inbound_duplicates"], 1);
    router.close().await.unwrap();
    router.close().await.unwrap();
    assert_eq!(primary.closes.load(Ordering::SeqCst), 1);
    assert_eq!(qq.closes.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn an_outside_path_never_reaches_either_backend() {
    let primary = Backend::new(true, None);
    let qq = Backend::new(true, None);
    let router = FallbackRelayTransport::new(primary.clone(), Some(qq.clone()));
    let mut input = request("outside-root", "message");
    input.attachments.push(RelayAttachmentRef {
        file_path: PathBuf::from("out-of-scope"),
        original_name: "test".into(),
    });
    let error = router
        .send(&input, &CancellationToken::new())
        .await
        .unwrap_err();
    assert_eq!(error.code, "INVALID_ATTACHMENT");
    assert!(error.known_unsent());
    assert_eq!(primary.bundle_calls.load(Ordering::SeqCst), 0);
    assert_eq!(qq.bundle_calls.load(Ordering::SeqCst), 0);
}

#[tokio::test]
async fn fallback_router_allows_21_and_32_attachments_and_explains_33_overflow() {
    let dir = std::env::temp_dir().join(format!(
        "comm-core-fallback-32-{}",
        uuid::Uuid::new_v4()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    let mut files = Vec::new();
    for i in 0..33 {
        let p = dir.join(format!("part_{i:02}.txt"));
        std::fs::write(&p, format!("payload-{i}")).unwrap();
        files.push(RelayAttachmentRef {
            file_path: p,
            original_name: format!("part_{i:02}.txt"),
        });
    }

    let primary = Backend::new(true, None);
    let qq = Backend::new(true, None);
    let router = FallbackRelayTransport::new(primary.clone(), Some(qq.clone()));
    let token = CancellationToken::new();

    // 21 attachments (exact incident count) and 32 attachments (schema maxItems) both route cleanly.
    for (idx, count) in [21usize, 32usize].into_iter().enumerate() {
        let mut req = request(&format!("ok-batch-{count}"), "message");
        req.attachments = files[..count].to_vec();
        let res = router.send_bundle(&req, &token).await.unwrap();
        assert_eq!(res.transport_mode, "cloud");
        assert_eq!(primary.bundle_calls.load(Ordering::SeqCst), idx + 1);
    }

    // 33 attachments fail before send with explicit attachment count limit reason.
    let mut req33 = request("overflow-33", "message");
    req33.attachments = files.clone();
    let err = router.send_bundle(&req33, &token).await.unwrap_err();
    assert_eq!(err.code, "relay_invalid_request");
    assert!(err.known_unsent());
    assert!(
        err.message.contains("attachment count 33 exceeds limit (32)"),
        "unexpected error message: {}",
        err.message
    );
    assert_eq!(primary.bundle_calls.load(Ordering::SeqCst), 2);
    assert_eq!(qq.bundle_calls.load(Ordering::SeqCst), 0);

    let _ = std::fs::remove_dir_all(&dir);
}
