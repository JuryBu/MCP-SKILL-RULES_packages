use comm_core::serve::store::{
    CoreStore, EventBoardTarget, EventDeliveryClaim, EventDeliveryLease, EventDeliveryOutcome,
    EventDeliveryPolicy, EventDeliveryResult, EventDeliverySettlement, EventDeliveryStatus,
    EventIdentity, EventInput, EventNotifyMode, EventProvider, EventRecordBatch,
    EventRecordBatchResult, EventSubscription, EventSubscriptionCreate, EventSubscriptionOptions,
    EventSubscriptionPatch, EventSubscriptionStatus, EventTarget, EventTime, StoreError,
    StoreResult,
};
use rusqlite::{params, Connection};
use serde_json::{json, Value};
use std::path::PathBuf;
use uuid::Uuid;

const START: i64 = 1_796_169_600_000;
const DAY: i64 = 86_400_000;

struct Fixture {
    root: PathBuf,
    path: PathBuf,
}

impl Fixture {
    fn new() -> Self {
        let root = std::env::temp_dir().join(format!("comm-core-serve-events-{}", Uuid::new_v4()));
        std::fs::create_dir(&root).unwrap();
        let path = root.join("events.sqlite");
        Self { root, path }
    }

    fn raw(&self) -> Connection {
        Connection::open(&self.path).unwrap()
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        for filename in [
            "events.sqlite",
            "events.sqlite-shm",
            "events.sqlite-wal",
            "events.sqlite-journal",
        ] {
            match std::fs::remove_file(self.root.join(filename)) {
                Ok(()) => {}
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(error) => panic!("failed to remove event fixture {filename}: {error}"),
            }
        }
        std::fs::remove_dir(&self.root).unwrap();
    }
}

fn identity(conversation_id: &str) -> EventIdentity {
    EventIdentity {
        machine_id: "event-test".into(),
        host: "codex".into(),
        surface: "desktop".into(),
        conversation_id: conversation_id.into(),
    }
}

fn conversation(id: &str) -> EventTarget {
    EventTarget::Conversation {
        identity: identity(id),
    }
}

fn board() -> EventTarget {
    EventTarget::Board {
        board: EventBoardTarget {
            machine_id: "event-test".into(),
            board_id: "b-event-test".into(),
        },
    }
}

fn subscription_input(alias: &str) -> EventSubscriptionCreate {
    EventSubscriptionCreate {
        owner: identity("owner"),
        owner_principal_id: None,
        alias: alias.into(),
        provider: EventProvider::LocalEvent,
        source: json!({"topic": "progress"}),
        source_key: "local:progress".into(),
        targets: vec![conversation("owner")],
        dedupe_key: None,
        cursor: None,
        next_poll_at: None,
        poll_state: None,
        max_subscriptions_per_owner: None,
        options: EventSubscriptionOptions::default(),
    }
}

fn event(id: &str) -> EventInput {
    EventInput {
        external_event_id: id.into(),
        topic: "progress".into(),
        title: "Progress".into(),
        summary: "A turn finished".into(),
        payload: json!({"progress": 50}),
        trace_id: Some("test-trace".into()),
        hop_count: 1,
        occurred_at: None,
    }
}

fn batch(sub: &EventSubscription, events: Vec<EventInput>) -> EventRecordBatch {
    EventRecordBatch {
        subscription_id: sub.subscription_id.clone(),
        expected_revision: sub.revision,
        events,
        ..Default::default()
    }
}

fn save(
    store: &mut CoreStore,
    sub: &EventSubscription,
    ids: &[&str],
    now: i64,
) -> EventRecordBatchResult {
    store
        .record_matched_events_and_advance_cursor(
            batch(sub, ids.iter().map(|id| event(id)).collect()),
            now,
        )
        .unwrap()
}

fn settle(
    store: &mut CoreStore,
    leases: Vec<EventDeliveryLease>,
    outcome: EventDeliveryOutcome,
    core_id: Option<&str>,
    now: i64,
) -> StoreResult<Vec<EventDeliveryResult>> {
    store.mark_event_delivery_results(
        EventDeliverySettlement {
            leases,
            outcome,
            core_message_id: core_id.map(str::to_owned),
            next_retry_at: None,
            error: None,
            permanent: false,
        },
        now,
    )
}

fn leases(claims: &[EventDeliveryClaim]) -> Vec<EventDeliveryLease> {
    claims.iter().map(|row| row.lease.clone()).collect()
}

fn count(connection: &Connection, query: &str) -> i64 {
    connection.query_row(query, [], |row| row.get(0)).unwrap()
}

#[test]
fn subscription_json_and_alias_dedupe_are_owner_scoped() {
    let mut store = CoreStore::open_in_memory().unwrap();
    let mut input = subscription_input(" Progress-A ");
    input.dedupe_key = Some("same-request".into());
    input.owner_principal_id = Some("authorized-codex-host".into());
    input.options.delivery_policy = Some(EventDeliveryPolicy::WhenIdle);
    input.targets.extend([board(), conversation("owner")]);
    let initial = store
        .create_event_subscription(input.clone(), START)
        .unwrap();
    assert!(!initial.duplicate);
    let sub = initial.subscription;
    assert_eq!(sub.ttl_ms, None);
    assert_eq!(sub.alias_key, "progress-a");
    assert_eq!(sub.targets.len(), 2);
    input.alias = "unrelated-name-for-same-request".into();
    let retry = store
        .create_event_subscription(input.clone(), START + 1)
        .unwrap();
    assert_eq!(retry.subscription.subscription_id, sub.subscription_id);
    assert!(retry.duplicate);
    assert_eq!(serde_json::to_value(&retry).unwrap()["duplicate"], true);
    assert_eq!(
        serde_json::to_value(&retry).unwrap()["delivery_policy"],
        "when_idle"
    );
    assert_eq!(serde_json::to_value(&retry).unwrap()["match"], json!({}));
    assert!(matches!(
        store.create_event_subscription(subscription_input("PROGRESS-A"), START),
        Err(StoreError::Conflict("event_alias_conflict"))
    ));
    assert!(matches!(
        store.create_event_subscription(subscription_input("SUB-0123456789ABCDEF"), START),
        Err(StoreError::Invalid(_))
    ));

    input.owner = identity("other");
    input.alias = "progress-a".into();
    let other = store
        .create_event_subscription(input, START)
        .unwrap()
        .subscription;
    assert_ne!(other.subscription_id, sub.subscription_id);
    assert!(store
        .get_event_subscription(&other.owner_key, &sub.subscription_id)
        .unwrap()
        .is_none());
    assert!(store
        .update_event_subscription(
            &other.owner_key,
            &sub.subscription_id,
            EventSubscriptionPatch::default(),
            START
        )
        .unwrap()
        .is_none());
    assert!(!store
        .delete_event_subscription(&other.owner_key, &sub.subscription_id)
        .unwrap());

    let paused = store
        .update_event_subscription(
            &sub.owner_key,
            "PROGRESS-A",
            EventSubscriptionPatch {
                alias: Some("new progress".into()),
                expected_revision: Some(sub.revision),
                options: EventSubscriptionOptions {
                    status: Some(EventSubscriptionStatus::Paused),
                    ..Default::default()
                },
                ..Default::default()
            },
            START + 2,
        )
        .unwrap()
        .unwrap();
    assert_eq!(paused.subscription_id, sub.subscription_id);
    assert_eq!(paused.revision, sub.revision + 1);
    assert_eq!(paused.owner_principal_id, sub.owner_principal_id);
    assert!(store
        .list_event_subscriptions(
            &sub.owner_key,
            Some(EventSubscriptionStatus::Active),
            20,
            None
        )
        .unwrap()
        .subscriptions
        .is_empty());
    assert_eq!(
        store.list_active_event_subscriptions().unwrap(),
        vec![other]
    );
    assert!(matches!(
        store.update_event_subscription(
            &sub.owner_key,
            &sub.subscription_id,
            EventSubscriptionPatch {
                expected_revision: Some(sub.revision),
                ..Default::default()
            },
            START + 3
        ),
        Err(StoreError::Conflict("event_subscription_stale"))
    ));
}

#[test]
#[cfg(windows)]
fn windows_alias_keys_match_js_nfkc_and_case_folding() {
    let mut store = CoreStore::open_in_memory().unwrap();
    let row = store
        .create_event_subscription(subscription_input("进度Ａ Café ﬃ"), START)
        .unwrap()
        .subscription;
    assert_eq!(row.alias_key, "进度a café ffi");
    assert_eq!(
        store
            .get_event_subscription(&row.owner_key, "进度a Cafe\u{301} FFI")
            .unwrap()
            .unwrap()
            .subscription_id,
        row.subscription_id
    );
    assert!(matches!(
        store.create_event_subscription(subscription_input("进度a CAFÉ FFI"), START),
        Err(StoreError::Conflict("event_alias_conflict"))
    ));
}

#[test]
fn poll_revision_cas_and_shared_validator_respect_existing_subscriptions() {
    let fixture = Fixture::new();
    let mut store = CoreStore::open(&fixture.path).unwrap();
    let mut updater = CoreStore::open(&fixture.path).unwrap();
    let mut first_input = subscription_input("first");
    first_input.poll_state = Some(json!({"etag": "baseline"}));
    let first = store
        .create_event_subscription(first_input, START)
        .unwrap()
        .subscription;
    let mut second_input = subscription_input("second");
    second_input.poll_state = Some(json!({"etag": "new-subscription"}));
    let second = store
        .create_event_subscription(second_input, START)
        .unwrap()
        .subscription;
    let page = store
        .list_event_subscriptions(&first.owner_key, None, 1, None)
        .unwrap();
    let later = store
        .list_event_subscriptions(&first.owner_key, None, 1, page.next_cursor.as_deref())
        .unwrap();
    assert_eq!(page.subscriptions.len(), 1);
    assert_eq!(later.subscriptions.len(), 1);
    assert_ne!(
        page.subscriptions[0].subscription_id,
        later.subscriptions[0].subscription_id
    );
    assert!(later.next_cursor.is_none());
    assert_eq!(
        store.get_event_poll_state(&first.source_key).unwrap(),
        Some(json!({"etag": "baseline"}))
    );

    let paused = updater
        .update_event_subscription(
            &first.owner_key,
            &first.subscription_id,
            EventSubscriptionPatch {
                options: EventSubscriptionOptions {
                    status: Some(EventSubscriptionStatus::Paused),
                    ..Default::default()
                },
                ..Default::default()
            },
            START + 1,
        )
        .unwrap()
        .unwrap();
    let resumed = updater
        .update_event_subscription(
            &first.owner_key,
            &first.subscription_id,
            EventSubscriptionPatch {
                options: EventSubscriptionOptions {
                    status: Some(EventSubscriptionStatus::Active),
                    ..Default::default()
                },
                ..Default::default()
            },
            START + 2,
        )
        .unwrap()
        .unwrap();
    assert_ne!(paused.revision, resumed.revision);
    assert_eq!(resumed.next_poll_at, START + 2);
    let mut stale = batch(&first, vec![event("stale")]);
    stale.poll_state = Some(json!({"etag": "stale"}));
    stale.next_cursor = Some(json!({"index": 1}));
    assert!(
        store
            .record_matched_events_and_advance_cursor(stale, START + 3)
            .unwrap()
            .stale
    );
    assert!(!store
        .has_event_record(&first.subscription_id, "stale")
        .unwrap());
    assert!(!store
        .mark_event_poll_failure(
            &first.subscription_id,
            first.revision,
            None,
            None,
            START + 3
        )
        .unwrap());
    assert!(store
        .mark_event_poll_failure(
            &first.subscription_id,
            resumed.revision,
            Some(START + 40),
            Some("private stack"),
            START + 3
        )
        .unwrap());
    let failed = store
        .get_event_subscription_by_id(&first.subscription_id)
        .unwrap()
        .unwrap();
    assert_eq!(failed.last_error.as_deref(), Some("provider_poll_failed"));
    assert_eq!(failed.next_poll_at, START + 40);
    assert_eq!(failed.consecutive_errors, 1);
    save(&mut store, &resumed, &[], START + 4);
    assert_eq!(
        store
            .get_event_subscription_by_id(&first.subscription_id)
            .unwrap()
            .unwrap()
            .consecutive_errors,
        0
    );

    assert!(!store
        .delete_unused_event_poll_state(&first.source_key)
        .unwrap());
    assert!(store
        .delete_event_subscription(&first.owner_key, &first.subscription_id)
        .unwrap());
    assert_eq!(
        store.get_event_poll_state(&second.source_key).unwrap(),
        Some(json!({"etag": "baseline"}))
    );
    store
        .put_event_poll_state(
            &second.source_key,
            second.provider,
            &json!({"etag": "later"}),
            START + 5,
        )
        .unwrap();
    assert_eq!(
        store.get_event_poll_state(&second.source_key).unwrap(),
        Some(json!({"etag": "later"}))
    );
    assert!(store
        .delete_event_subscription(&second.owner_key, &second.subscription_id)
        .unwrap());
    assert!(store
        .get_event_poll_state(&second.source_key)
        .unwrap()
        .is_none());
    store
        .put_event_poll_state(
            "orphan",
            EventProvider::LocalEvent,
            &json!({"offset": 1}),
            START + 6,
        )
        .unwrap();
    assert!(store.delete_unused_event_poll_state("orphan").unwrap());
    assert!(store.get_event_poll_state("orphan").unwrap().is_none());
}

#[test]
fn sqlite_failure_rolls_back_records_deliveries_cursor_and_shared_poll_state() {
    let fixture = Fixture::new();
    let mut store = CoreStore::open(&fixture.path).unwrap();
    let raw = fixture.raw();
    let mut input = subscription_input("atomic");
    input.targets.push(board());
    let sub = store
        .create_event_subscription(input, START)
        .unwrap()
        .subscription;
    let mut saved = batch(&sub, vec![event("first"), event("first")]);
    saved.next_cursor = Some(json!({"page": 1}));
    saved.next_match_state = Some(json!({"crossed": true}));
    saved.poll_state = Some(json!({"etag": "one"}));
    saved.next_poll_at = Some(START + 5_000);
    raw.execute_batch(
        "CREATE TRIGGER event_test_abort BEFORE INSERT ON event_poll_state
         BEGIN SELECT RAISE(ABORT, 'synthetic event transaction failure'); END;",
    )
    .unwrap();
    assert!(matches!(
        store.record_matched_events_and_advance_cursor(saved.clone(), START + 1),
        Err(StoreError::Sqlite(_))
    ));
    assert_eq!(count(&raw, "SELECT count(*) FROM event_records"), 0);
    assert_eq!(count(&raw, "SELECT count(*) FROM event_deliveries"), 0);
    assert!(store
        .get_event_poll_state(&sub.source_key)
        .unwrap()
        .is_none());
    assert_eq!(
        store
            .get_event_subscription_by_id(&sub.subscription_id)
            .unwrap(),
        Some(sub.clone())
    );
    raw.execute_batch("DROP TRIGGER event_test_abort;").unwrap();
    let result = store
        .record_matched_events_and_advance_cursor(saved, START + 1)
        .unwrap();
    assert_eq!(result.recorded, 1);
    assert_eq!(result.deliveries, 2);
    assert_eq!(result.event_uids.unwrap().len(), 1);
    assert_eq!(save(&mut store, &sub, &["first"], START + 2).recorded, 0);
    let current = store
        .get_event_subscription_by_id(&sub.subscription_id)
        .unwrap()
        .unwrap();
    assert_eq!(current.cursor, json!({"page": 1}));
    assert_eq!(current.match_state, json!({"crossed": true}));
    assert_eq!(current.last_poll_at, Some(START + 1));
    assert_eq!(current.last_event_at, Some(START + 1));
    assert_eq!(current.trigger_count, 1);
    assert_eq!(
        store.get_event_poll_state(&sub.source_key).unwrap(),
        Some(json!({"etag": "one"}))
    );

    let mut excessive = event("large");
    excessive.payload = json!("你".repeat(6000));
    assert!(matches!(
        store.record_matched_events_and_advance_cursor(batch(&sub, vec![excessive]), START + 3),
        Err(StoreError::Invalid(_))
    ));
    assert!(matches!(
        store.record_matched_events_and_advance_cursor(
            batch(&sub, vec![event("internal:forgery")]),
            START + 3
        ),
        Err(StoreError::Invalid(_))
    ));
    assert_eq!(
        store
            .event_delivery_health(&sub.subscription_id)
            .unwrap()
            .pending_deliveries,
        2
    );
    assert_eq!(
        store
            .get_event_subscription_by_id(&sub.subscription_id)
            .unwrap()
            .unwrap()
            .cursor,
        current.cursor
    );
}

#[test]
fn recurring_timer_coalesces_per_target_and_keeps_each_tick_in_history() {
    let mut store = CoreStore::open_in_memory().unwrap();
    let mut input = subscription_input("periodic");
    input.provider = EventProvider::Timer;
    input.source = json!({"kind": "cron", "expr": "*/30 * * * *"});
    input.targets.push(conversation("other"));
    input.options.delivery_policy = Some(EventDeliveryPolicy::WhenIdle);
    input.options.coalesce_ms = Some(0);
    let sub = store
        .create_event_subscription(input.clone(), START)
        .unwrap()
        .subscription;
    let first = save(&mut store, &sub, &["tick-one"], START);
    assert_eq!((first.deliveries, first.coalesced_pending), (2, Some(0)));
    let first_claim = store.claim_ready_event_deliveries(START, 16).unwrap();
    let ready = first_claim
        .iter()
        .find(|row| row.delivery.target == conversation("owner"))
        .unwrap();
    let busy = first_claim
        .iter()
        .find(|row| row.delivery.target == conversation("other"))
        .unwrap();
    settle(
        &mut store,
        vec![ready.lease.clone()],
        EventDeliveryOutcome::Accepted,
        Some("core-first"),
        START,
    )
    .unwrap();
    settle(
        &mut store,
        vec![busy.lease.clone()],
        EventDeliveryOutcome::Busy,
        None,
        START,
    )
    .unwrap();

    let mut later = batch(&sub, vec![event("tick-two"), event("tick-three")]);
    later.next_cursor = Some(json!({"scheduled": START + 50}));
    later.max_pending_per_sub = Some(2);
    let second = store
        .record_matched_events_and_advance_cursor(later, START + 50)
        .unwrap();
    assert_eq!(
        (second.recorded, second.deliveries, second.coalesced_pending),
        (2, 1, Some(3))
    );
    let next_claim = store.claim_ready_event_deliveries(START + 50, 16).unwrap();
    assert_eq!(next_claim.len(), 1);
    assert_eq!(next_claim[0].delivery.target, conversation("owner"));
    assert_eq!(next_claim[0].event.external_event_id, "tick-three");
    let fourth = save(&mut store, &sub, &["tick-four"], START + 60);
    assert_eq!(
        (fourth.recorded, fourth.deliveries, fourth.coalesced_pending),
        (1, 0, Some(2))
    );
    assert!(store
        .has_event_record(&sub.subscription_id, "tick-two")
        .unwrap());
    assert_eq!(
        store
            .get_event_subscription_by_id(&sub.subscription_id)
            .unwrap()
            .unwrap()
            .cursor,
        json!({"scheduled": START + 50})
    );

    input.alias = "one shot".into();
    input.source = json!({"kind": "once"});
    let once = store
        .create_event_subscription(input, START)
        .unwrap()
        .subscription;
    assert_eq!(
        save(&mut store, &once, &["one", "two"], START).deliveries,
        4
    );
}

#[test]
fn expired_periodic_delivery_does_not_hold_a_target_slot() {
    let mut store = CoreStore::open_in_memory().unwrap();
    let mut input = subscription_input("finite periodic");
    input.provider = EventProvider::Timer;
    input.source = json!({"kind": "cron", "expr": "*/30 * * * *"});
    input.options.delivery_policy = Some(EventDeliveryPolicy::WhenIdle);
    input.options.ttl_ms = Some(Some(1000));
    input.options.coalesce_ms = Some(0);
    let sub = store
        .create_event_subscription(input, START)
        .unwrap()
        .subscription;
    save(&mut store, &sub, &["expiring"], START);
    let mut next = batch(&sub, vec![event("fresh")]);
    next.max_pending_per_sub = Some(1);
    let next = store
        .record_matched_events_and_advance_cursor(next, START + 1000)
        .unwrap();
    assert_eq!((next.deliveries, next.coalesced_pending), (1, Some(0)));
    let claimed = store
        .claim_ready_event_deliveries(START + 1000, 16)
        .unwrap();
    assert_eq!(claimed.len(), 1);
    assert_eq!(claimed[0].event.external_event_id, "fresh");
    let issue = store
        .event_delivery_health(&sub.subscription_id)
        .unwrap()
        .last_delivery_issue
        .unwrap();
    assert_eq!(issue.last_error, "expired");
}

#[test]
fn when_idle_retry_and_recovery_keep_frozen_batch_and_reject_old_attempts() {
    let fixture = Fixture::new();
    let mut active = CoreStore::open(&fixture.path).unwrap();
    let mut input = subscription_input("idle");
    input.options.delivery_policy = Some(EventDeliveryPolicy::WhenIdle);
    let sub = active
        .create_event_subscription(input, START)
        .unwrap()
        .subscription;
    save(&mut active, &sub, &["one"], START);
    save(&mut active, &sub, &["two"], START + 2000);
    assert!(active
        .claim_ready_event_deliveries(START + 3999, 16)
        .unwrap()
        .is_empty());
    let first = active
        .claim_ready_event_deliveries(START + 4000, 16)
        .unwrap();
    assert_eq!(first.len(), 2);
    assert!(first
        .iter()
        .all(|row| row.lease.batch_key == first[0].lease.batch_key
            && row.delivery.expires_at.is_none()));
    let first_json = serde_json::to_value(&first[0]).unwrap();
    assert_eq!(first_json["status"], "delivering");
    assert_eq!(first_json["attempt_count"], 1);
    assert!(first_json.get("target_json").is_none());
    let pending = active
        .mark_event_delivery_results(
            EventDeliverySettlement {
                leases: leases(&first),
                outcome: EventDeliveryOutcome::Busy,
                core_message_id: Some("original-core-message".into()),
                next_retry_at: Some(START + 7000),
                error: Some("private debug text".into()),
                permanent: false,
            },
            START + 4000,
        )
        .unwrap();
    assert!(pending
        .iter()
        .all(|result| result.status == EventDeliveryStatus::Pending
            && result.next_retry_at == START + 7000));
    assert_eq!(
        active
            .event_delivery_health(&sub.subscription_id)
            .unwrap()
            .last_delivery_issue
            .unwrap()
            .last_error,
        "delivery_busy"
    );
    assert!(active
        .claim_ready_event_deliveries(START + 6999, 16)
        .unwrap()
        .is_empty());
    save(&mut active, &sub, &["later"], START + 4100);

    let restart_at = START + DAY * 4;
    let before_crash = active.claim_ready_event_deliveries(restart_at, 1).unwrap();
    assert_eq!(before_crash.len(), 2);
    assert!(before_crash.iter().all(|row| row.lease.attempt_count == 2));
    drop(active);
    let mut active = CoreStore::open(&fixture.path).unwrap();
    assert_eq!(
        active
            .recover_interrupted_event_deliveries(restart_at)
            .unwrap(),
        2
    );
    assert!(settle(
        &mut active,
        leases(&before_crash),
        EventDeliveryOutcome::Accepted,
        None,
        restart_at
    )
    .unwrap()
    .is_empty());
    let after_crash = active.claim_ready_event_deliveries(restart_at, 1).unwrap();
    assert_eq!(after_crash.len(), 2);
    for (page, prior) in after_crash.iter().zip(&first) {
        assert_eq!(page.lease.delivery_uid, prior.lease.delivery_uid);
        assert_eq!(page.lease.batch_key, prior.lease.batch_key);
        assert_eq!(page.lease.attempt_count, 3);
        assert_eq!(
            page.delivery.core_message_id.as_deref(),
            Some("original-core-message")
        );
        assert!(!page.reconcile_only(restart_at));
    }
    assert!(settle(
        &mut active,
        leases(&before_crash),
        EventDeliveryOutcome::Accepted,
        Some("stale"),
        restart_at
    )
    .unwrap()
    .is_empty());
    let pending = settle(
        &mut active,
        leases(&after_crash),
        EventDeliveryOutcome::Expired,
        None,
        restart_at,
    )
    .unwrap();
    assert!(pending
        .iter()
        .all(|row| row.status == EventDeliveryStatus::Pending
            && row.next_retry_at == restart_at + 4000));
    let ready: Vec<_> = active
        .claim_ready_event_deliveries(restart_at + 4000, 16)
        .unwrap()
        .into_iter()
        .filter(|row| row.lease.batch_key == first[0].lease.batch_key)
        .collect();
    assert_eq!(ready.len(), 2);
    assert!(settle(
        &mut active,
        leases(&ready),
        EventDeliveryOutcome::Accepted,
        None,
        restart_at + 4000
    )
    .unwrap()
    .iter()
    .all(|row| row.status == EventDeliveryStatus::Accepted
        && row.core_message_id.as_deref() == Some("original-core-message")));
}

#[test]
fn two_connections_cannot_claim_the_same_delivery() {
    let fixture = Fixture::new();
    let mut first = CoreStore::open(&fixture.path).unwrap();
    let mut second = CoreStore::open(&fixture.path).unwrap();
    let sub = first
        .create_event_subscription(subscription_input("contended claim"), START)
        .unwrap()
        .subscription;
    save(&mut first, &sub, &["one", "two"], START);
    let barrier = std::sync::Barrier::new(2);
    let (first_result, second_result) = std::thread::scope(|scope| {
        let first_claim = scope.spawn(|| {
            barrier.wait();
            first.claim_ready_event_deliveries(START + 4000, 16)
        });
        let second_claim = scope.spawn(|| {
            barrier.wait();
            second.claim_ready_event_deliveries(START + 4000, 16)
        });
        (
            first_claim.join().unwrap().unwrap(),
            second_claim.join().unwrap().unwrap(),
        )
    });
    assert_eq!(first_result.len() + second_result.len(), 2);
    assert!(first_result.is_empty() || second_result.is_empty());
    assert!(first_result
        .iter()
        .chain(&second_result)
        .all(|row| row.lease.attempt_count == 1));
}

#[test]
fn finite_expiry_skips_unsent_rows_and_reconciles_already_frozen_batches() {
    let mut store = CoreStore::open_in_memory().unwrap();
    let mut input = subscription_input("short ttl");
    input.options.delivery_policy = Some(EventDeliveryPolicy::WhenIdle);
    input.options.ttl_ms = Some(Some(1000));
    let short = store
        .create_event_subscription(input.clone(), START)
        .unwrap()
        .subscription;
    save(&mut store, &short, &["unbatched-expiry"], START);
    assert!(store
        .claim_ready_event_deliveries(START + 4000, 16)
        .unwrap()
        .is_empty());
    let health = store.event_delivery_health(&short.subscription_id).unwrap();
    assert_eq!(health.pending_deliveries, 0);
    assert_eq!(health.last_delivery_issue.unwrap().last_error, "expired");

    input.alias = "finite".into();
    input.options.ttl_ms = Some(Some(8000));
    let finite = store
        .create_event_subscription(input, START)
        .unwrap()
        .subscription;
    save(&mut store, &finite, &["first"], START);
    save(&mut store, &finite, &["second"], START + 1000);
    let claimed = store
        .claim_ready_event_deliveries(START + 4000, 16)
        .unwrap();
    assert_eq!(claimed.len(), 2);
    assert!(claimed
        .iter()
        .all(|row| row.delivery.expires_at == Some(START + 8000)));
    settle(
        &mut store,
        leases(&claimed),
        EventDeliveryOutcome::Busy,
        Some("pending-core-message"),
        START + 4000,
    )
    .unwrap();
    let reconcile = store
        .claim_ready_event_deliveries(START + 8000, 16)
        .unwrap();
    assert_eq!(reconcile.len(), 2);
    assert!(reconcile
        .iter()
        .all(|row| row.reconcile_only(START + 8000)
            && row.lease.batch_key == claimed[0].lease.batch_key));
    let done = settle(
        &mut store,
        leases(&reconcile),
        EventDeliveryOutcome::Retry,
        None,
        START + 8000,
    )
    .unwrap();
    assert!(done
        .iter()
        .all(|row| row.status == EventDeliveryStatus::Expired));
}

#[test]
fn settlement_cannot_replace_core_id_or_partially_commit_after_conflict() {
    let mut store = CoreStore::open_in_memory().unwrap();
    let sub = store
        .create_event_subscription(subscription_input("atomic settlement"), START)
        .unwrap()
        .subscription;
    save(&mut store, &sub, &["one", "two"], START);
    let claimed = store
        .claim_ready_event_deliveries(START + 4000, 16)
        .unwrap();
    assert_eq!(claimed.len(), 2);
    settle(
        &mut store,
        vec![claimed[1].lease.clone()],
        EventDeliveryOutcome::Retry,
        Some("second-message"),
        START + 4000,
    )
    .unwrap();
    assert!(store
        .claim_ready_event_deliveries(START + 5000, 16)
        .unwrap()
        .is_empty());
    settle(
        &mut store,
        vec![claimed[0].lease.clone()],
        EventDeliveryOutcome::Retry,
        Some("first-message"),
        START + 4000,
    )
    .unwrap();
    let retry = store
        .claim_ready_event_deliveries(START + 5000, 16)
        .unwrap();
    assert_eq!(retry.len(), 2);
    assert!(matches!(
        settle(
            &mut store,
            leases(&retry),
            EventDeliveryOutcome::Accepted,
            Some("first-message"),
            START + 5000
        ),
        Err(StoreError::Conflict("event_delivery_inconsistent"))
    ));
    assert_eq!(
        settle(
            &mut store,
            leases(&retry),
            EventDeliveryOutcome::Accepted,
            None,
            START + 5000
        )
        .unwrap()
        .len(),
        2
    );
}

#[test]
fn backpressure_does_not_advance_idle_cursor_but_ordinary_delivery_keeps_overflow_summary() {
    let mut store = CoreStore::open_in_memory().unwrap();
    let mut input = subscription_input("idle pressure");
    input.options.delivery_policy = Some(EventDeliveryPolicy::WhenIdle);
    let idle = store
        .create_event_subscription(input, START)
        .unwrap()
        .subscription;
    let mut accepted = batch(&idle, vec![event("one"), event("two")]);
    accepted.next_cursor = Some(json!({"index": 2}));
    accepted.poll_state = Some(json!({"etag": "original"}));
    accepted.max_pending_per_sub = Some(2);
    store
        .record_matched_events_and_advance_cursor(accepted.clone(), START)
        .unwrap();
    accepted.next_cursor = Some(json!({"index": 3}));
    accepted.poll_state = Some(json!({"etag": "not-written"}));
    accepted.events = vec![event("three")];
    assert!(matches!(
        store.record_matched_events_and_advance_cursor(accepted, START + 1),
        Err(StoreError::Conflict("event_backpressure"))
    ));
    assert_eq!(
        store
            .get_event_subscription_by_id(&idle.subscription_id)
            .unwrap()
            .unwrap()
            .cursor,
        json!({"index": 2})
    );
    assert_eq!(
        store.get_event_poll_state(&idle.source_key).unwrap(),
        Some(json!({"etag": "original"}))
    );
    assert!(!store
        .has_event_record(&idle.subscription_id, "three")
        .unwrap());

    let ordinary = store
        .create_event_subscription(subscription_input("ordinary pressure"), START)
        .unwrap()
        .subscription;
    let mut overflow = batch(
        &ordinary,
        ["one", "two", "three", "four"]
            .into_iter()
            .map(event)
            .collect(),
    );
    overflow.max_pending_per_sub = Some(2);
    let result = store
        .record_matched_events_and_advance_cursor(overflow, START)
        .unwrap();
    assert_eq!(
        (result.recorded, result.deliveries, result.overflow),
        (4, 2, 3)
    );
    let rows = store
        .claim_ready_event_deliveries(START + 4000, 16)
        .unwrap();
    let summary = rows
        .iter()
        .find(|row| row.event.topic == "event_queue_overflow")
        .unwrap();
    assert_eq!(summary.event.payload, json!({"count": 3}));
    assert!(store
        .has_event_record(&ordinary.subscription_id, "four")
        .unwrap());
}

#[test]
fn retention_keeps_live_delivery_and_pages_only_the_requested_owner_and_subscription() {
    let fixture = Fixture::new();
    let mut store = CoreStore::open(&fixture.path).unwrap();
    let raw = fixture.raw();
    let sub = store
        .create_event_subscription(subscription_input("retention"), START)
        .unwrap()
        .subscription;
    save(&mut store, &sub, &["kept-live-event"], START);
    let silent = store
        .update_event_subscription(
            &sub.owner_key,
            &sub.subscription_id,
            EventSubscriptionPatch {
                options: EventSubscriptionOptions {
                    notify_mode: Some(EventNotifyMode::Silent),
                    ..Default::default()
                },
                ..Default::default()
            },
            START,
        )
        .unwrap()
        .unwrap();
    for index in 0..3 {
        let events = (0..180)
            .map(|item| event(&format!("event-{index}-{item}")))
            .collect();
        assert_eq!(
            store
                .record_matched_events_and_advance_cursor(batch(&silent, events), START)
                .unwrap()
                .deliveries,
            0
        );
    }
    assert_eq!(count(&raw, "SELECT count(*) FROM event_records"), 500);
    assert!(store
        .has_event_record(&sub.subscription_id, "kept-live-event")
        .unwrap());
    assert!(store
        .list_recent_events(
            &identity("other").key().unwrap(),
            &sub.subscription_id,
            4,
            None
        )
        .unwrap()
        .is_none());
    let first = store
        .list_recent_events(&sub.owner_key, &sub.subscription_id, 4, None)
        .unwrap()
        .unwrap();
    let second = store
        .list_recent_events(
            &sub.owner_key,
            &sub.subscription_id,
            4,
            first.next_cursor.as_deref(),
        )
        .unwrap()
        .unwrap();
    assert_eq!((first.events.len(), second.events.len()), (4, 4));
    assert!(first.events.iter().all(|row| !second
        .events
        .iter()
        .any(|other| row.event_uid == other.event_uid)));
    let unrelated = store
        .create_event_subscription(subscription_input("different sub"), START)
        .unwrap()
        .subscription;
    assert!(matches!(
        store.list_recent_events(
            &sub.owner_key,
            &unrelated.subscription_id,
            4,
            first.next_cursor.as_deref()
        ),
        Err(StoreError::Invalid("invalid_cursor"))
    ));
    assert!(store
        .delete_event_subscription(&sub.owner_key, &sub.subscription_id)
        .unwrap());
    assert_eq!(count(&raw, "SELECT count(*) FROM event_records"), 0);
    assert_eq!(count(&raw, "SELECT count(*) FROM event_deliveries"), 0);
    assert!(store
        .get_event_subscription_by_id(&unrelated.subscription_id)
        .unwrap()
        .is_some());
}

#[test]
fn legacy_subscription_without_owner_principal_survives_open_and_preserves_config() {
    let fixture = Fixture::new();
    drop(CoreStore::open(&fixture.path).unwrap());
    let legacy = fixture.raw();
    let owner_key = identity("owner").key().unwrap();
    let subscription_id = "sub-0123456789abcdef";
    legacy
        .execute_batch("ALTER TABLE event_subscriptions DROP COLUMN owner_principal_id;")
        .unwrap();
    legacy.execute(
        "INSERT INTO event_subscriptions
          (subscription_id,owner_key,owner_json,alias,alias_key,provider,source_json,source_key,match_json,match_state_json,
           targets_json,cursor_json,delivery_policy,status,next_poll_at,created_at,updated_at) VALUES
          (?,?,?,'Legacy','legacy','local_event','{\"topic\":\"legacy\"}','local:legacy','{}','{\"matched\":true}',?,
           '{\"offset\":4}','when_idle','active',?,'2026-12-02T00:00:00.000Z','2026-12-02T00:00:00.000Z')",
        params![subscription_id, owner_key, serde_json::to_string(&identity("owner")).unwrap(),
            serde_json::to_string(&vec![conversation("owner")]).unwrap(), START],
    ).unwrap();
    drop(legacy);

    let mut store = CoreStore::open(&fixture.path).unwrap();
    let legacy = store
        .get_event_subscription(&owner_key, "LEGACY")
        .unwrap()
        .unwrap();
    assert_eq!(legacy.subscription_id, subscription_id);
    assert_eq!(legacy.owner_principal_id, None);
    assert_eq!(legacy.cursor, json!({"offset": 4}));
    assert_eq!(legacy.ttl_ms, None);
    let assigned = store
        .update_event_subscription(
            &owner_key,
            subscription_id,
            EventSubscriptionPatch {
                owner_principal_id: Some(Some("authorized-codex-host".into())),
                ..Default::default()
            },
            START + 1,
        )
        .unwrap()
        .unwrap();
    assert_eq!(assigned.match_state, json!({"matched": true}));
    assert_eq!(
        assigned.owner_principal_id.as_deref(),
        Some("authorized-codex-host")
    );
    let patch: EventSubscriptionPatch = serde_json::from_value::<EventSubscriptionPatch>(json!({
        "owner_principal_id": null, "match": null, "delivery_policy": "next_model_boundary"
    }))
    .unwrap();
    let changed = store
        .update_event_subscription(&owner_key, subscription_id, patch, START + 2)
        .unwrap()
        .unwrap();
    assert_eq!(changed.owner_principal_id, None);
    assert_eq!(changed.match_state, json!({}));
    assert_eq!(changed.ttl_ms, Some(DAY));
    let null_override: EventSubscriptionPatch =
        serde_json::from_value(json!({"ttl_ms": null})).unwrap();
    let updated = store
        .update_event_subscription(&owner_key, subscription_id, null_override, START + 3)
        .unwrap()
        .unwrap();
    assert_eq!(updated.ttl_ms, None);
    assert_eq!(updated.cursor, legacy.cursor);
    let json: Value = serde_json::to_value(&updated).unwrap();
    assert!(json.get("owner_json").is_none());
    assert_eq!(json["owner"]["conversation_id"], "owner");
}

#[test]
fn recurring_timer_anchors_on_time_ttl_to_nominal_schedule_and_preserves_misfire_ttl() {
    let fixture = Fixture::new();
    let mut store = CoreStore::open(&fixture.path).unwrap();
    let mut input = subscription_input("cron-30m-ttl");
    input.provider = EventProvider::Timer;
    input.source = json!({"kind": "cron", "expr": "*/30 * * * *"});
    input.options = EventSubscriptionOptions {
        delivery_policy: Some(EventDeliveryPolicy::WhenIdle),
        ttl_ms: Some(Some(30 * 60_000)),
        ..Default::default()
    };
    let sub = store.create_event_subscription(input, START).unwrap().subscription;
    let sched1 = START + 60_000;
    let sched2 = sched1 + 30 * 60_000;

    // 1) Cycle 1 fires 460ms late after nominal schedule -> expires_at anchors to sched1 + 30m (= sched2).
    let mut ev1 = event("timer:cycle-1");
    ev1.occurred_at = Some(EventTime::UnixMillis(sched1));
    let r1 = store
        .record_matched_events_and_advance_cursor(batch(&sub, vec![ev1]), sched1 + 460)
        .unwrap();
    assert_eq!(r1.deliveries, 1);

    // 2) Cycle 2 fires 317ms after sched2 (143ms earlier than sched1+460+30m) -> cycle 1 MUST expire
    //    and cycle 2 MUST enqueue cleanly instead of being falsely suppressed!
    let mut ev2 = event("timer:cycle-2");
    ev2.occurred_at = Some(EventTime::UnixMillis(sched2));
    let r2 = store
        .record_matched_events_and_advance_cursor(batch(&sub, vec![ev2]), sched2 + 317)
        .unwrap();
    assert_eq!(r2.deliveries, 1, "cycle 2 must not be suppressed by 143ms jitter");
    assert_eq!(r2.coalesced_pending, Some(0));

    // 3) Misfire recovery (>60s late after offline gap) MUST still anchor TTL to now_ms (not expire immediately).
    let misfire_sched = sched2 + 30 * 60_000;
    let misfire_now = misfire_sched + 2 * 60 * 60_000;
    let mut ev3 = event("timer:misfire");
    ev3.occurred_at = Some(EventTime::UnixMillis(misfire_sched));
    let r3 = store
        .record_matched_events_and_advance_cursor(batch(&sub, vec![ev3]), misfire_now)
        .unwrap();
    assert_eq!(r3.deliveries, 1);
    let claims = store.claim_ready_event_deliveries(misfire_now + 10_000, 8).unwrap();
    assert_eq!(claims.len(), 1, "misfire delivery must remain live for full TTL from now_ms");
    assert_eq!(claims[0].delivery.expires_at, Some(misfire_now + 30 * 60_000));

    // 4) Short TTL with coalesce_ms where `occ + ttl <= due` MUST fall back to `now_ms + ttl`
    //    (never creating a stillborn delivery that expires before it becomes claimable).
    let mut short_in = subscription_input("cron-short-ttl-coalesce");
    short_in.provider = EventProvider::Timer;
    short_in.source = json!({"kind": "interval", "interval_sec": 10});
    short_in.options = EventSubscriptionOptions {
        delivery_policy: Some(EventDeliveryPolicy::WhenIdle),
        coalesce_ms: Some(4_000),
        ttl_ms: Some(Some(5_000)),
        ..Default::default()
    };
    let short_sub = store
        .create_event_subscription(short_in, START)
        .unwrap()
        .subscription;
    let short_sched = START + 10_000;
    let short_now = short_sched + 2_000; // due = short_now + 4_000 = short_sched + 6_000 > short_sched + 5_000
    let mut ev4 = event("timer:short-coalesce");
    ev4.occurred_at = Some(EventTime::UnixMillis(short_sched));
    let r4 = store
        .record_matched_events_and_advance_cursor(batch(&short_sub, vec![ev4]), short_now)
        .unwrap();
    assert_eq!(r4.deliveries, 1);
    let claims4 = store
        .claim_ready_event_deliveries(short_now + 4_100, 8)
        .unwrap();
    assert_eq!(
        claims4.len(),
        1,
        "short TTL with coalesce_ms must not produce a stillborn delivery"
    );
    assert_eq!(claims4[0].delivery.expires_at, Some(short_now + 5_000));

    // 5) Clock step-back (`occ > now_ms`) MUST fall back to `now_ms + ttl`.
    let mut stepback_in = subscription_input("cron-clock-stepback");
    stepback_in.provider = EventProvider::Timer;
    stepback_in.source = json!({"kind": "interval", "interval_sec": 10});
    stepback_in.options = EventSubscriptionOptions {
        delivery_policy: Some(EventDeliveryPolicy::WhenIdle),
        coalesce_ms: Some(4_000),
        ttl_ms: Some(Some(5_000)),
        ..Default::default()
    };
    let stepback_sub = store
        .create_event_subscription(stepback_in, START)
        .unwrap()
        .subscription;
    let mut ev5 = event("timer:clock-stepback");
    let future_occ = short_now + 100_000;
    let stepback_now = future_occ - 500;
    ev5.occurred_at = Some(EventTime::UnixMillis(future_occ));
    let r5 = store
        .record_matched_events_and_advance_cursor(batch(&stepback_sub, vec![ev5]), stepback_now)
        .unwrap();
    assert_eq!(r5.deliveries, 1);
    let claims5 = store
        .claim_ready_event_deliveries(stepback_now + 4_100, 8)
        .unwrap();
    assert_eq!(claims5.len(), 1);
    assert_eq!(claims5[0].delivery.expires_at, Some(stepback_now + 5_000));
}
