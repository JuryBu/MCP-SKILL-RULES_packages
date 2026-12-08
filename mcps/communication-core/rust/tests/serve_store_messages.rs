use comm_core::serve::store::{
    encode_message_cursor, identity_key, ActivityScope, ActivityWindow, CoreStore, ProcessingAck,
    RelayAckOutcome, RelayAckRoute, ReplyRequiredQuery, StoreError, StoreIdentity, WaitFor,
};
use serde_json::{json, Value};

const CREATED: &str = "2026-12-08T00:00:00.000Z";
const STALLED: &str = "2026-12-08T00:15:00.000Z";

fn actor(machine: &str, host: &str, id: &str) -> StoreIdentity {
    StoreIdentity {
        machine_id: machine.into(),
        host: host.into(),
        surface: "desktop".into(),
        conversation_id: id.into(),
    }
}

fn records(
    id: &str,
    from: &StoreIdentity,
    to: &StoreIdentity,
    status: &str,
    options: Value,
) -> (Value, Value) {
    let target_key = identity_key(to).unwrap();
    let mut target = serde_json::to_value(to).unwrap();
    target["binding_generation"] = 2.into();
    let mut message = json!({
        "message_id":id, "source_key":identity_key(from).unwrap(), "target_key":target_key,
        "dedupe_key":format!("key-{id}"), "payload_hash":format!("hash-{id}"), "principal_id":"m1-test",
        "delivery_status":status, "created_at":CREATED,
        "envelope":{"caller":from,"target":target,"text":"示例","origin":{"kind":"agent_message"},"reply_required":true},
    });
    message
        .as_object_mut()
        .unwrap()
        .extend(options.as_object().unwrap().clone());
    let delivery = json!({
        "delivery_id":format!("delivery-{id}"),"message_id":id,"target_key":target_key,
        "status":status,"created_at":CREATED,"updated_at":CREATED,"target_snapshot":target,
    });
    (message, delivery)
}

#[test]
fn complete_stage_is_atomic_and_duplicate_content_never_allocates_a_new_delivery() {
    let mut store = CoreStore::open_in_memory().unwrap();
    let source = actor("development", "codex", "sender");
    let target = actor("development", "antigravity", "recipient");
    let (message, mut delivery) = records("original", &source, &target, "prepared", json!({}));
    delivery["attempt_count"] = (-1).into();
    assert!(store.stage_message(&message, &delivery).is_err());
    assert!(store.get_message("original").unwrap().is_none());
    assert_eq!(store.last_sequence("original").unwrap(), 0);
    delivery["attempt_count"] = 0.into();
    assert!(!store.stage_message(&message, &delivery).unwrap().duplicate);
    assert!(store.stage_message(&message, &delivery).unwrap().duplicate);
    let mut conflict = message.clone();
    conflict["payload_hash"] = "other".into();
    assert!(matches!(
        store.stage_message(&conflict, &delivery),
        Err(StoreError::Conflict("dedupe_conflict"))
    ));
    assert_eq!(store.list_deliveries(None, 10, None).unwrap().len(), 1);
    assert_eq!(store.last_sequence("original").unwrap(), 1);
    let result: Result<(), StoreError> = store.transaction(|store| {
        store.update_message("original", &json!({"processing":"done"}))?;
        Err(StoreError::Conflict("composite_write_failed"))
    });
    assert!(result.is_err());
    assert_eq!(
        store.get_message("original").unwrap().unwrap()["processing"],
        "pending"
    );
    assert!(store
        .transaction(|store| store.get_message("original"))
        .unwrap()
        .is_some());
    store.quick_check().unwrap();
}

#[test]
fn acknowledges_saved_generation_and_routes_receipt_without_resending_an_unknown_result() {
    let mut store = CoreStore::open_in_memory().unwrap();
    let source = actor("training", "codex", "sender");
    let target = actor("development", "antigravity", "recipient");
    let target_key = identity_key(&target).unwrap();
    let (message, delivery) = records(
        "incoming",
        &source,
        &target,
        "unknown",
        json!({"relay_inbound":true}),
    );
    store.stage_message(&message, &delivery).unwrap();
    let route = RelayAckRoute {
        local_message_id: "incoming".into(),
        origin_relay_id: "origin-relay".into(),
        origin_message_id: "origin-message".into(),
        from_machine: "training".into(),
        reply_relay_key: "local-fixture".into(),
        reply_group_id: "fixture-group".into(),
        reply_route_generation: 1,
        target_key: target_key.clone(),
    };
    store.bind_relay_inbound(&route).unwrap();
    assert_eq!(store.bind_relay_inbound(&route).unwrap(), route);
    let mut changed = route.clone();
    changed.origin_relay_id = "other".into();
    assert!(matches!(
        store.bind_relay_inbound(&changed),
        Err(StoreError::Conflict("relay_route_changed"))
    ));
    let ack = ProcessingAck {
        message_id: "incoming",
        recipient_key: &target_key,
        delivery_id: Some("delivery-incoming"),
        binding_generation: Some(2),
        processing: "done",
        note: Some("已处理"),
        model_observed_on_ack: true,
    };
    assert!(store
        .ack_processing(ProcessingAck {
            binding_generation: Some(1),
            ..ack.clone()
        })
        .is_err());
    assert!(store
        .ack_processing(ProcessingAck {
            recipient_key: "other",
            ..ack.clone()
        })
        .is_err());
    assert_eq!(
        store.get_delivery_for_message("incoming").unwrap().unwrap()["status"],
        "unknown"
    );
    assert_eq!(store.last_sequence("incoming").unwrap(), 1);
    assert!(store.ready_relay_acks(i64::MAX, 50).unwrap().is_empty());
    let result = store.ack_processing(ack.clone()).unwrap();
    assert_eq!(result.message["processing"], "done");
    assert_eq!(result.message["model_observed"], "observed");
    assert_eq!(result.delivery.unwrap()["status"], "accepted");
    assert!(store.ack_processing(ack.clone()).unwrap().duplicate);
    assert!(matches!(
        store.ack_processing(ProcessingAck {
            processing: "failed",
            ..ack
        }),
        Err(StoreError::Conflict("processing_conflict"))
    ));
    let entries = store.ready_relay_acks(i64::MAX, 50).unwrap();
    assert_eq!(entries.len(), 1);
    let event_id = entries[0]["event_id"].as_str().unwrap();
    assert_eq!(entries[0]["ack_seq"], 1);
    let now = chrono::Utc::now().timestamp_millis() + 1000;
    let claimed = store.claim_relay_ack(event_id, now).unwrap().unwrap();
    assert_eq!(claimed["attempt"], 1);
    assert_eq!(store.recover_relay_acks(now + 1).unwrap(), 1);
    assert!(store.claim_relay_ack(event_id, now + 2).unwrap().is_none());
    assert!(!store
        .settle_relay_ack(event_id, 1, RelayAckOutcome::FailedBeforeSend, now + 2)
        .unwrap());
    assert!(!store
        .settle_relay_ack(event_id, 2, RelayAckOutcome::Accepted, now + 2)
        .unwrap());
    assert!(store
        .settle_relay_ack(event_id, 1, RelayAckOutcome::Accepted, now + 2)
        .unwrap());
    assert_eq!(
        store.read_relay_ack(event_id).unwrap().unwrap()["state"],
        "sent"
    );
    let page = store
        .message_event_page("incoming", None, WaitFor::Processing, 10)
        .unwrap();
    assert!(page.matched);
    assert_eq!(
        page.events
            .iter()
            .map(|event| event.kind.as_str())
            .collect::<Vec<_>>(),
        ["message_created", "delivery", "processing"]
    );
}

#[test]
fn partial_delivery_is_not_silently_promoted_and_stale_settlement_does_not_overwrite_it() {
    let mut store = CoreStore::open_in_memory().unwrap();
    let source = actor("development", "codex", "sender");
    let target = actor("development", "antigravity", "recipient");
    let (message, mut delivery) = records("partial", &source, &target, "unknown", json!({}));
    delivery["attempt_count"] = 2.into();
    delivery["evidence"] = json!({"evidence":{"partial_delivery":true}});
    store.stage_message(&message, &delivery).unwrap();
    let receipt = store
        .ack_processing(ProcessingAck {
            message_id: "partial",
            recipient_key: &identity_key(&target).unwrap(),
            delivery_id: None,
            binding_generation: None,
            processing: "processing",
            note: None,
            model_observed_on_ack: false,
        })
        .unwrap();
    assert_eq!(receipt.delivery.unwrap()["status"], "unknown");
    assert_eq!(receipt.message["delivery_status"], "unknown");
    let patch = json!({"status":"prepared","updated_at":STALLED});
    assert!(store
        .commit_delivery_transition("delivery-partial", "unknown", 1, &patch, None)
        .unwrap()
        .is_none());
    assert!(matches!(
        store.commit_delivery_transition("delivery-partial", "unknown", 2, &patch, None),
        Err(StoreError::Conflict("delivery_may_have_sent"))
    ));
    assert_eq!(store.last_sequence("partial").unwrap(), 2);
}

#[test]
fn interrupted_dispatch_remains_query_only_unless_the_original_adapter_proves_it_was_unsent() {
    let mut store = CoreStore::open_in_memory().unwrap();
    let source = actor("development", "antigravity", "sender");
    let target = actor("development", "codex", "recipient");
    let (message, mut delivery) =
        records("interrupted", &source, &target, "dispatching", json!({}));
    delivery["attempt_count"] = 1.into();
    store.stage_message(&message, &delivery).unwrap();
    assert_eq!(
        store.recover_interrupted_deliveries(STALLED, 100).unwrap(),
        1
    );
    assert_eq!(
        store.recover_interrupted_deliveries(STALLED, 100).unwrap(),
        0
    );
    assert_eq!(
        store.get_message("interrupted").unwrap().unwrap()["delivery_status"],
        "unknown"
    );
    let page = store
        .message_event_page("interrupted", None, WaitFor::Delivery, 10)
        .unwrap();
    assert!(page.matched);
    assert_eq!(
        page.events.last().unwrap().data["error"]["code"],
        "interrupted"
    );
    let prepared = json!({"status":"prepared","updated_at":STALLED, "evidence":{"evidence":{
        "kind":"receipt","operation":"query","request_sent":false,
    }}});
    assert!(store
        .commit_delivery_transition(
            "delivery-interrupted",
            "unknown",
            1,
            &prepared,
            Some("busy")
        )
        .unwrap()
        .is_some());
}

#[test]
fn reverse_address_reply_updates_the_original_cursor_only_once() {
    let mut store = CoreStore::open_in_memory().unwrap();
    let source = actor("development", "codex", "sender");
    let target = actor("training", "antigravity", "recipient");
    let (message, delivery) = records("original", &source, &target, "accepted", json!({}));
    store.stage_message(&message, &delivery).unwrap();
    let (mut reply, delivery) = records("reply", &target, &source, "prepared", json!({}));
    reply["envelope"]["in_reply_to"] = "original".into();
    let mut foreign = reply.clone();
    foreign["source_key"] = "another identity".into();
    assert!(matches!(
        store.stage_message(&foreign, &delivery),
        Err(StoreError::Conflict("invalid_reply"))
    ));
    let first = store
        .message_event_page("original", None, WaitFor::Reply, 1)
        .unwrap();
    assert!(!first.matched);
    store.stage_message(&reply, &delivery).unwrap();
    assert!(store.stage_message(&reply, &delivery).unwrap().duplicate);
    let page = store
        .message_event_page("original", Some(&first.next_cursor), WaitFor::Reply, 2)
        .unwrap();
    assert!(page.matched);
    assert_eq!(page.events.len(), 1);
    assert_eq!(page.events[0].data["message_id"], "reply");
    assert!(store
        .message_event_page("reply", Some(&first.next_cursor), WaitFor::Any, 10)
        .is_err());
    let future = encode_message_cursor("original", 3).unwrap();
    assert!(store
        .message_event_page("original", Some(&future), WaitFor::Any, 10)
        .is_err());
}

#[test]
fn reply_monitor_preserves_its_watermark_and_never_counts_qq_system_or_self_messages() {
    let mut store = CoreStore::open_in_memory().unwrap();
    let source = actor("development", "codex", "sender");
    let target = actor("development", "antigravity", "recipient");
    let qq = actor("development", "qq", "group");
    for (id, from, to, options) in [
        ("waiting", &source, &target, json!({})),
        ("self", &source, &source, json!({})),
        ("qq", &source, &qq, json!({})),
        (
            "internal",
            &source,
            &target,
            json!({"principal_id":"system:m1"}),
        ),
    ] {
        let (message, delivery) = records(id, from, to, "accepted", options);
        store.stage_message(&message, &delivery).unwrap();
    }
    let now = chrono::DateTime::parse_from_rfc3339(STALLED)
        .unwrap()
        .timestamp_millis();
    let mut query = ReplyRequiredQuery::since(CREATED);
    query.accepted_before = Some(CREATED);
    query.done_before = Some(CREATED);
    query.local_machine_id = Some("development");
    let candidates = store.list_reply_required_candidates(query).unwrap();
    assert_eq!(
        candidates
            .iter()
            .map(|candidate| candidate.message_id.as_str())
            .collect::<Vec<_>>(),
        ["waiting"]
    );
    let activity = store
        .summarize_consumption_activity(
            ActivityScope::Host {
                machine_id: "development",
                host: "antigravity",
                surface: "desktop",
            },
            ActivityWindow::at(now),
        )
        .unwrap();
    assert_eq!(activity.pending_reply_required_count, 1);
    assert_eq!(activity.stalled_reply_required_count, 1);
    assert_eq!(activity.unprocessed_accepted_count, 1);
    let overdue = store.open_reply_overdue_store();
    assert_eq!(overdue.ensure_enabled_since_at(CREATED).unwrap(), CREATED);
    assert_eq!(overdue.ensure_enabled_since_at(STALLED).unwrap(), CREATED);
    assert!(overdue
        .record_alert(
            "waiting",
            "unanswered_timeout",
            STALLED,
            "alert-id",
            "accepted_unprocessed"
        )
        .unwrap());
    assert!(!overdue
        .record_alert(
            "waiting",
            "unanswered_timeout",
            STALLED,
            "other-id",
            "accepted_unprocessed"
        )
        .unwrap());
    assert!(store
        .list_reply_required_candidates(query)
        .unwrap()
        .is_empty());
}

#[test]
fn directory_generation_and_relay_dispatch_never_overwrite_a_different_lifecycle() {
    let mut store = CoreStore::open_in_memory().unwrap();
    let mut binding = serde_json::to_value(actor("development", "codex", "conversation")).unwrap();
    binding["binding_id"] = "binding".into();
    binding["binding_generation"] = 1.into();
    assert_eq!(
        store.put_binding(&binding, 0).unwrap()["binding_generation"],
        1
    );
    assert_eq!(
        store.put_binding(&binding, 1).unwrap()["binding_generation"],
        1
    );
    binding["adapter_id"] = "updated".into();
    assert!(matches!(
        store.put_binding(&binding, 0),
        Err(StoreError::Conflict("binding_changed"))
    ));
    assert_eq!(
        store.put_binding(&binding, 1).unwrap()["binding_generation"],
        2
    );
    assert_eq!(
        store.list_bindings(1, None).unwrap()[0]["adapter_id"],
        "updated"
    );

    let record = json!({"window_key":"window","generation":1});
    assert_eq!(
        store
            .put_channel_binding(&record, "owner", 0, false)
            .unwrap()["generation"],
        1
    );
    assert!(store
        .put_channel_binding(&record, "intruder", 1, true)
        .is_err());
    assert_eq!(
        store
            .delete_channel_binding("window", "owner", 1)
            .unwrap()
            .unwrap()["generation"],
        2
    );
    assert_eq!(
        store
            .put_channel_binding(&record, "other-owner", 2, true)
            .unwrap()["generation"],
        3
    );
    assert!(store
        .list_channel_bindings("owner", 100, None)
        .unwrap()
        .is_empty());
    assert_eq!(
        store
            .put_channel_ingress_state("window", &json!({"next":12}))
            .unwrap()["window_key"],
        "window"
    );
    assert!(store
        .put_channel_ingress_state("window", &json!({"window_key":"other","next":13}))
        .is_err());
    assert_eq!(
        store.get_channel_ingress_state("window").unwrap().unwrap()["next"],
        12
    );

    let request = json!({"request_id":"relay-original","parts":[{"sha256":"fixture"}]});
    store.stage_relay_dispatch(&request).unwrap();
    assert_eq!(
        store
            .claim_relay_dispatch("relay-original")
            .unwrap()
            .unwrap()["phase"],
        "submitting"
    );
    assert_eq!(store.recover_relay_dispatches().unwrap(), 1);
    assert!(store
        .claim_relay_dispatch("relay-original")
        .unwrap()
        .is_none());
    let mut resend = request.clone();
    resend["phase"] = "prepared".into();
    assert!(store
        .update_relay_dispatch("relay-original", "unknown", &resend)
        .is_err());
    let mut confirmed = request;
    confirmed["phase"] = "relayed".into();
    assert!(store
        .update_relay_dispatch("relay-original", "submitting", &confirmed)
        .unwrap()
        .is_none());
    assert_eq!(
        store
            .update_relay_dispatch("relay-original", "unknown", &confirmed)
            .unwrap()
            .unwrap()["phase"],
        "relayed"
    );
}
