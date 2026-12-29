use comm_core::serve::engine::event_matcher::{
    diagnose_topic_near_miss, evaluate_match, match_topic_pattern, matches_allowed_emitters,
    validate_match_rule, EventMatchInput,
};
use comm_core::serve::engine::local_file_provider::{
    poll_local_file, poll_local_file_with_limit, seed_local_file,
};
use comm_core::serve::engine::{events::handle_events_tool, CoreEngine};
use comm_core::serve::store::{
    CoreStore, EventDeliveryPolicy, EventIdentity, EventInput, EventProvider, EventRecordBatch,
    EventSubscriptionCreate, EventSubscriptionOptions, EventTarget, StoreIdentity,
};
use serde_json::{json, Value};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use uuid::Uuid;

mod github_push;

const NOW: i64 = 1_797_600_000_000;

struct Fixture(PathBuf);

impl Fixture {
    fn new() -> Self {
        let path = std::env::temp_dir().join(format!("comm-core-watch-{}", Uuid::new_v4()));
        fs::create_dir(&path).unwrap();
        Self(path)
    }
    fn path(&self, name: &str) -> PathBuf {
        self.0.join(name)
    }
    fn source(&self, name: &str, format: &str) -> Value {
        json!({"format":format,"path":self.path(name)})
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        fs::remove_dir_all(&self.0).unwrap();
    }
}

fn append(path: &Path, bytes: &[u8]) {
    OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)
        .unwrap()
        .write_all(bytes)
        .unwrap();
}

fn matches(rule: &Value, event: &EventInput) -> bool {
    let input = EventMatchInput::new(&event.topic, &event.payload);
    evaluate_match(rule, &input, &json!({})).unwrap().matched
}

fn isolated_engine(fixture: &Fixture) -> std::sync::Arc<CoreEngine> {
    isolated_engine_with_routes(fixture, json!([]))
}

fn isolated_engine_with_routes(fixture: &Fixture, routes: Value) -> std::sync::Arc<CoreEngine> {
    let setup = json!({
        "local_machine_id":"synthetic-dev","adapters":[],"targets":[],"conversation_routes":routes,
        "adapter_mode":"mock",
        "principals":[{
            "id":"authorized-codex-host","token":"synthetic-fixture-0123456789",
            "identity":{"machine_id":"synthetic-dev","host":"codex","surface":"desktop","conversation_id":"*"},
            "caller_scope":{"machine_id":"synthetic-dev","host":"codex","surface":"desktop"},
            "allowed_target_scopes":[{"machine_id":"synthetic-dev","host":"codex","surface":"desktop"}],
            "origin_kinds":["agent_message"]
        }]
    });
    let deployment = json!({"events":{"enabled":true,"principalIds":["authorized-codex-host"]}});
    CoreEngine::build(
        CoreStore::open(&fixture.path("core.sqlite")).unwrap(),
        serde_json::from_value(setup).unwrap(),
        fixture.0.clone(),
        Some(serde_json::from_value(deployment).unwrap()),
    )
    .unwrap()
}

fn local_owner() -> StoreIdentity {
    StoreIdentity {
        machine_id: "synthetic-dev".to_string(),
        host: "codex".to_string(),
        surface: "desktop".to_string(),
        conversation_id: Uuid::new_v4().to_string(),
    }
}

#[test]
fn events_tool_seeds_filters_and_reopens_without_spurious_deliveries() {
    let fixture = Fixture::new();
    let owner = local_owner();
    let path = fixture.path("events.jsonl");
    let src = fixture.source("events.jsonl", "jsonl");
    append(&path, sandbox_line("old", "succeeded").as_bytes());
    let engine = isolated_engine(&fixture);
    let call =
        |args: Value| handle_events_tool(&engine, &engine.config.principals[0], &owner, &args);
    let malformed = call(
        json!({"action":"subscribe","provider":"local_file","alias":"bad","source":src,
            "match":{"conditions":[{"field":"payload.state","op":"typo","value":"DO_NOT_ECHO"}]}
        }),
    )
    .unwrap_err();
    assert_eq!(malformed.code, "invalid_input");
    assert!(!malformed.message.contains("DO_NOT_ECHO"));
    assert!(malformed.next_step.is_some());
    let details = malformed.details.unwrap();
    assert!(details.get("reason_code").is_none());
    assert!(details["rule_code"].is_string());
    assert_eq!(
        call(json!({"action":"list"})).unwrap()["subscriptions"],
        json!([])
    );
    let added = call(
        json!({"action":"subscribe","alias":"terminal","provider":"local_file","source":src,
            "match":{"conditions":[{"field":"payload.state","op":"eq","value":"succeeded"},
                {"field":"runId","op":"ne","value":"other"}]}
        }),
    )
    .unwrap();
    let id = added["subscription"]["subscription_id"].as_str().unwrap();
    let pull = json!({"action":"pull_now","subscription_id":id});
    for (run, status) in [("other", "succeeded"), ("mine", "waiting")] {
        append(&path, sandbox_line(run, status).as_bytes());
    }
    assert_eq!(call(pull.clone()).unwrap()["recorded_events"], 0);
    append(&path, sandbox_line("mine", "succeeded").as_bytes());
    assert_eq!(call(pull.clone()).unwrap()["queued_deliveries"], 1);
    drop(engine);
    let engine = isolated_engine(&fixture);
    let call = |args: Value| {
        handle_events_tool(&engine, &engine.config.principals[0], &owner, &args).unwrap()
    };
    append(&path, sandbox_line("mine", "succeeded").as_bytes());
    assert_eq!(call(pull)["queued_deliveries"], 0);
    let read = call(json!({"action":"read_events","subscription_id":id}));
    assert_eq!(read["events"].as_array().unwrap().len(), 1);
    assert_eq!(
        read["events"][0]["external_event_id"],
        "sandbox-run:mine:1:succeeded"
    );
    assert_eq!(read["events"][0]["payload"]["runId"], "mine");
}

#[test]
fn test_match_explains_caller_identity_without_impersonating_the_emitter() {
    let fixture = Fixture::new();
    let engine = isolated_engine(&fixture);
    let owner = local_owner();
    let call = |args: Value| {
        handle_events_tool(&engine, &engine.config.principals[0], &owner, &args).unwrap()
    };
    let topic = "sandbox.launch.build.fixture";
    let emitter = "antigravity:sandbox-launch";
    let source = json!({"topic_pattern":topic,"allowed_emitters":[emitter]});
    let rule = json!({"conditions":[
        {"field":"callerHost","op":"eq","value":owner.host},
        {"field":"callerConversationId","op":"eq","value":owner.conversation_id}
    ]});
    let payload = json!({
        "callerHost":owner.host,"callerConversationId":owner.conversation_id,"emitter":emitter
    });
    let mut sample = json!({
        "action":"test_match","topic":topic,"source":source,"match":rule,"payload":payload
    });
    let denied = call(sample.clone());
    assert_eq!(denied["dry_run"], true);
    assert_eq!(denied["topic_matched"], true);
    assert_eq!(denied["rule_matched"], true);
    assert_eq!(denied["emitter_allowed"], false);
    assert_eq!(denied["matched"], false);
    let hint = denied["emitter_hint"].as_str().unwrap();
    assert!(hint.contains("当前调用者") && hint.contains("实际发射者"));
    assert!(hint.contains("保留 allowed_emitters"));

    call(json!({
        "action":"subscribe","alias":"launch","provider":"local_event",
        "source":source,"match":rule,"max_triggers":1
    }));
    let saved = call(json!({
        "action":"test_match","alias":"launch","topic":topic,"payload":payload
    }));
    assert_eq!(saved["emitter_hint"], hint);
    assert_eq!(saved["matched"], false);
    let listed = call(json!({"action":"list"}));
    assert_eq!(listed["subscriptions"][0]["trigger_count"], 0);
    assert_eq!(listed["subscriptions"][0]["pending_deliveries"], 0);

    sample["source"]["topic_pattern"] = json!("sandbox.launch.*");
    let both = call(sample.clone());
    assert_eq!(both["emitter_hint"], hint);
    assert!(both["near_miss_hint"].as_str().unwrap().contains("**"));

    sample["source"]["topic_pattern"] = json!(topic);
    sample["source"]["allowed_emitters"] = json!([format!("codex:{}", owner.conversation_id)]);
    let allowed = call(sample.clone());
    assert_eq!(allowed["matched"], true);
    assert!(allowed.get("emitter_hint").is_none());
    sample["payload"]["callerHost"] = json!("other");
    let mismatch = call(sample);
    assert_eq!(mismatch["matched"], false);
    assert!(mismatch.get("emitter_hint").is_none());
}

#[test]
fn events_tool_explains_single_star_and_honors_publisher_and_threshold_on_reset() {
    let fixture = Fixture::new();
    let engine = isolated_engine(&fixture);
    let owner = local_owner();
    let other = local_owner();
    let call = |who: &StoreIdentity, args: Value| {
        handle_events_tool(&engine, &engine.config.principals[0], who, &args).unwrap()
    };
    let producer = format!("codex:{}", owner.conversation_id);
    call(
        &owner,
        json!({"action":"subscribe","provider":"local_event","alias":"single","source":{"topic":"devin.blind.*","allowed_emitters":[producer]}}),
    );
    let sample = |pct| json!({"action":"emit","topic":"devin.blind.job.progress","title":"progress","payload":{"pct":pct,"emitter":producer}});
    let missed = call(&owner, sample(80));
    assert_eq!(missed["matched_subscriptions"], 0);
    assert!(missed["near_miss_hint"].as_str().unwrap().contains("**"));
    call(
        &owner,
        json!({"action":"subscribe","provider":"local_event","alias":"deep",
            "source":{"topic":"devin.blind.**","allowed_emitters":[producer]},
            "match":{"threshold":{"field":"payload.pct","op":"gte","value":80,"mode":"first_crossing","reset_below":true}}
        }),
    );
    assert_eq!(call(&other, sample(80))["matched_subscriptions"], 0);
    for (pct, want) in [(80, 1), (95, 0), (40, 0), (80, 1)] {
        assert_eq!(
            call(&owner, sample(pct))["queued_deliveries"],
            want,
            "{pct}"
        );
    }
}

#[test]
fn topic_wildcards_diagnose_depth_without_silently_broadening() {
    let pattern = "devin.blind.*";
    let topic = "devin.blind.job.completed";
    assert!(match_topic_pattern(pattern, "devin.blind.ok"));
    assert!(!match_topic_pattern(pattern, topic));
    assert!(match_topic_pattern("devin.blind.**", topic));
    assert!(diagnose_topic_near_miss(pattern, topic)
        .unwrap()
        .contains("**"));
    assert!(diagnose_topic_near_miss(pattern, "other.blind.job.completed").is_none());
    assert!(diagnose_topic_near_miss(pattern, "devin.blind.ok").is_none());
}

#[test]
fn strict_rule_validation_and_all_twelve_operators() {
    let payload = json!({"state":"succeeded","progress":81,"tags":["green","blue"],"nullish":null});
    let event = EventMatchInput::new("sandbox.run.succeeded", &payload);
    for (field, op, value) in [
        ("state", "eq", json!("succeeded")),
        ("payload.state", "ne", json!("waiting")),
        ("state", "in", json!(["succeeded", "failed"])),
        ("state", "not_in", json!(["waiting"])),
        ("payload.tags", "contains", json!("green")),
        ("payload.state", "starts_with", json!("succ")),
        ("progress", "gt", json!(80)),
        ("payload.progress", "gte", json!(81)),
        ("progress", "lt", json!(82)),
        ("progress", "lte", json!(81)),
        ("nullish", "exists", json!(false)),
        ("state", "regex", json!("^suc[a-z]+$")),
    ] {
        let rule =
            validate_match_rule(&json!({"conditions":[{"field":field,"op":op,"value":value}]}))
                .unwrap();
        assert!(
            evaluate_match(&rule, &event, &Value::Null).unwrap().matched,
            "{field} {op}"
        );
    }
    for bad in [
        json!({"condition":[]}),
        json!({"conditions":[{"op":"eq","value":1}]}),
        json!({"conditions":[{"field":"state","op":"eqx","value":"DONT_ECHO"}]}),
        json!({"conditions":[{"field":"__proto__.state","op":"eq","value":"x"}]}),
        json!({"conditions":[{"field":"state","op":"regex","value":"["}]}),
        json!({"conditions":[{"field":"state","op":"regex","value":"(a+)+"}]}),
        json!({"conditions":[{"field":"state","op":"gt","value":"1"}]}),
        json!({"threshold":{"field":"n","op":"gte","value":3,"mode":"step","step":0}}),
        json!({"topic":123}),
        json!({"ignore_authors":true}),
    ] {
        let err = validate_match_rule(&bad).unwrap_err();
        assert_eq!(err.code, "invalid_input", "{bad}");
        assert!(!err.message.contains("DONT_ECHO"));
    }
}

#[test]
fn bare_data_fields_and_explicit_payload_cannot_spoof_author_or_emitter() {
    let payload = json!({"title":"data","author":"impostor","emitter":"forged","state":"failed"});
    let mut event = EventMatchInput::new("test.task.done", &payload);
    event.author = Some("writer");
    event.emitter = Some("codex:fixture");
    event.title = Some("title");
    event.summary = Some("top only");
    let rule = json!({"conditions":[{"field":"title","op":"eq","value":"data"},{"field":"author","op":"eq","value":"writer"},{"field":"emitter","op":"eq","value":"codex:fixture"},{"field":"payload.summary","op":"exists","value":false}]});
    assert!(evaluate_match(&rule, &event, &Value::Null).unwrap().matched);
    let ignored = json!({"ignore_authors_by_topic":{"test.**":["impostor"]}});
    assert!(
        evaluate_match(&ignored, &event, &Value::Null)
            .unwrap()
            .matched
    );
    let imported = EventMatchInput::new(event.topic, &payload);
    assert!(
        !evaluate_match(&ignored, &imported, &Value::Null)
            .unwrap()
            .matched
    );
    let identity = json!({"conditions":[{"field":"author","op":"eq","value":"impostor"}]});
    assert!(
        !evaluate_match(&identity, &imported, &Value::Null)
            .unwrap()
            .matched
    );
    for ignore in [
        json!({"ignore_authors":["writer"]}),
        json!({"ignore_authors_by_topic":{"test.**":["writer"]}}),
    ] {
        assert!(
            !evaluate_match(&ignore, &event, &Value::Null)
                .unwrap()
                .matched
        );
    }
    let caller = StoreIdentity {
        machine_id: "example".into(),
        host: "codex".into(),
        surface: "desktop".into(),
        conversation_id: "fixture".into(),
    };
    assert!(matches_allowed_emitters(
        Some(&json!(["codex:*"])),
        Some(&caller),
        None
    ));
    assert!(!matches_allowed_emitters(
        Some(&json!(["codex:other"])),
        Some(&caller),
        Some("codex:other")
    ));
    assert!(!matches_allowed_emitters(
        Some(&json!([])),
        Some(&caller),
        None
    ));
}

#[test]
fn thresholds_are_durable_and_independent_between_runs() {
    for (mode, expected) in [
        (
            "first_crossing",
            [false, true, false, true, false, false, true],
        ),
        ("every", [false, true, true, true, true, false, true]),
        ("step", [false, true, false, true, true, false, true]),
    ] {
        let mut threshold = json!({"field":"payload.pct","op":"gte","value":50,"mode":mode,"run_key_field":"run","reset_below":true});
        if mode == "step" {
            threshold["step"] = json!(10);
        }
        let rule = validate_match_rule(&json!({"threshold":threshold})).unwrap();
        let mut state = json!({});
        for ((run, pct), want) in [
            ("a", 49),
            ("a", 50),
            ("a", 58),
            ("b", 50),
            ("a", 65),
            ("a", 10),
            ("a", 50),
        ]
        .into_iter()
        .zip(expected)
        {
            let payload = json!({"run":run,"pct":pct});
            let result = evaluate_match(
                &rule,
                &EventMatchInput::new("run.progress", &payload),
                &state,
            )
            .unwrap();
            assert_eq!(result.matched, want, "{mode} {run} {pct}");
            state = serde_json::from_str(&result.next_state.to_string()).unwrap();
        }
    }
}

#[test]
fn descending_threshold_with_long_run_keys_stays_inside_store_budget() {
    let rule = validate_match_rule(&json!({"threshold":{"field":"remaining","op":"lte",
        "value":50,"mode":"step","step":5,"run_key_field":"job"}}))
    .unwrap();
    let mut state = json!({});
    for index in 0..40 {
        let name = format!("{}-{index}", "🐱".repeat(60));
        for (remaining, expected) in [(50, true), (49, false), (45, true)] {
            let payload = json!({"job":name,"remaining":remaining});
            let output =
                evaluate_match(&rule, &EventMatchInput::new("progress", &payload), &state).unwrap();
            assert_eq!(output.matched, expected);
            state = output.next_state;
        }
    }
    assert_eq!(state["threshold"]["runs"].as_object().unwrap().len(), 32);
    assert!(serde_json::to_vec(&state).unwrap().len() < 16 * 1024);
}

#[test]
fn devin_missing_at_subscribe_first_append_filter_and_half_line() {
    let fixture = Fixture::new();
    let path = fixture.path("pool/events.jsonl");
    let src = fixture.source("pool/events.jsonl", "jsonl");
    let cursor = seed_local_file(&src, &[], true).unwrap();
    assert_eq!(cursor["offset"], 0);
    fs::create_dir(path.parent().unwrap()).unwrap();
    let rule = validate_match_rule(&json!({"conditions":[
        {"field":"job_id","op":"eq","value":"a"},
        {"field":"payload.status","op":"in","value":["completed","failed","timeout","exhausted"]}
    ]}))
    .unwrap();
    for (job, status) in [("a", "failover"), ("b", "completed")] {
        let line = json!({"topic":"devin_pool.job","status":status,"job_id":job});
        append(&path, format!("{line}\n").as_bytes());
    }
    let last = format!(
        "{}\r\n",
        json!({"topic":"devin_pool.job","status":"completed","job_id":"a","summary":"DO_NOT_LEAK","name":"猫"})
    );
    let cut = last.find('猫').unwrap() + 1;
    append(&path, &last.as_bytes()[..cut]);
    let first = poll_local_file(&src, &cursor, &[], NOW).unwrap();
    assert_eq!(first.events.len(), 2);
    assert!(first.events.iter().all(|item| !matches(&rule, item)));
    append(&path, &last.as_bytes()[cut..]);
    let next = poll_local_file(&src, &first.next_cursor, &[], NOW + 1).unwrap();
    assert_eq!(next.events.len(), 1);
    assert_eq!(next.events[0].topic, "devin_pool.job");
    assert!(matches(&rule, &next.events[0]));
    assert!(!serde_json::to_string(&next.events)
        .unwrap()
        .contains("DO_NOT_LEAK"));
    assert!(poll_local_file(&src, &next.next_cursor, &[], NOW + 2)
        .unwrap()
        .events
        .is_empty());
}

fn sandbox_line(run: &str, status: &str) -> String {
    let row = json!({"schemaVersion":1,"eventType":format!("run.{status}"),"eventId":format!("sandbox-run:{run}:1:{status}"),
        "topic":format!("sandbox.run.{status}"),"traceId":run,"occurredAt":"2026-01-01T01:00:00Z",
        "payload":{"runId":run,"callerHost":"codex","callerConversationId":"owner","runEpoch":1,"state":status}});
    format!("{row}\n")
}

#[test]
fn sandbox_rotation_interleaving_restart_and_exactly_one_queued_delivery() {
    let fixture = Fixture::new();
    let path = fixture.path("events.jsonl");
    let db = fixture.path("events.sqlite");
    let source = fixture.source("events.jsonl", "jsonl");
    fs::write(&path, sandbox_line("a", "failed")).unwrap();
    let rule = validate_match_rule(&json!({"topic":"sandbox.run.*","conditions":[
        {"field":"callerHost","op":"eq","value":"codex"},
        {"field":"payload.callerConversationId","op":"eq","value":"owner"},
        {"field":"runId","op":"eq","value":"a"},
        {"field":"payload.state","op":"in","value":["succeeded","failed","cancelled"]}
    ]}))
    .unwrap();
    let mut store = CoreStore::open(&db).unwrap();
    let owner = EventIdentity {
        machine_id: "example".into(),
        host: "codex".into(),
        surface: "desktop".into(),
        conversation_id: "owner".into(),
    };
    let sub = store
        .create_event_subscription(
            EventSubscriptionCreate {
                owner: owner.clone(),
                owner_principal_id: None,
                alias: "isolated".into(),
                provider: EventProvider::LocalFile,
                source: source.clone(),
                source_key: "file:sandbox".into(),
                targets: vec![EventTarget::Conversation { identity: owner }],
                dedupe_key: None,
                cursor: Some(seed_local_file(&source, &[], true).unwrap()),
                next_poll_at: Some(NOW),
                poll_state: None,
                max_subscriptions_per_owner: None,
                options: EventSubscriptionOptions {
                    match_filter: Some(rule.clone()),
                    delivery_policy: Some(EventDeliveryPolicy::WhenIdle),
                    ..Default::default()
                },
            },
            NOW,
        )
        .unwrap()
        .subscription;
    for (run, status) in [("a", "waiting"), ("b", "succeeded"), ("a", "succeeded")] {
        append(&path, sandbox_line(run, status).as_bytes());
    }
    fs::rename(&path, fixture.path("events.1.jsonl")).unwrap();
    fs::write(&path, sandbox_line("a", "succeeded")).unwrap();
    let tail = poll_local_file(&source, &sub.cursor, &[], NOW).unwrap();
    assert!(tail.has_more);
    assert_eq!(tail.events.len(), 3);
    assert!(tail
        .events
        .iter()
        .all(|event| event.payload.get("payload").is_none()));
    let matched: Vec<_> = tail
        .events
        .into_iter()
        .filter(|ev| matches(&rule, ev))
        .collect();
    assert_eq!(matched.len(), 1);
    assert_eq!(matched[0].external_event_id, "sandbox-run:a:1:succeeded");
    let save = |events, cursor| EventRecordBatch {
        subscription_id: sub.subscription_id.clone(),
        expected_revision: sub.revision,
        events,
        next_cursor: Some(cursor),
        ..Default::default()
    };
    let saved = store
        .record_matched_events_and_advance_cursor(save(matched, tail.next_cursor), NOW)
        .unwrap();
    assert_eq!((saved.recorded, saved.deliveries), (1, 1));
    drop(store);
    let mut reopened = CoreStore::open_existing(&db).unwrap();
    let persisted = reopened
        .get_event_subscription_by_id(&sub.subscription_id)
        .unwrap()
        .unwrap();
    let replay = poll_local_file(&source, &persisted.cursor, &[], NOW + 1).unwrap();
    assert_eq!(replay.events.len(), 1);
    let result = reopened
        .record_matched_events_and_advance_cursor(save(replay.events, replay.next_cursor), NOW + 1)
        .unwrap();
    assert_eq!((result.recorded, result.deliveries), (0, 0));
    let claims = reopened
        .claim_ready_event_deliveries(NOW + 60_000, 16)
        .unwrap();
    assert_eq!(claims.len(), 1);
    assert_eq!(
        claims[0].event.external_event_id,
        "sandbox-run:a:1:succeeded"
    );
}

#[test]
fn seed_skips_history_and_partial_records_then_handles_bad_rows_and_long_pages() {
    let fixture = Fixture::new();
    let src = fixture.source("stream.jsonl", "jsonl");
    let path = fixture.path("stream.jsonl");
    fs::write(&path, b"{\"n\":1}\n{\"n\":").unwrap();
    let cold = seed_local_file(&src, &[], false).unwrap();
    assert_eq!(
        poll_local_file(&src, &cold, &[], NOW).unwrap().events.len(),
        1
    );
    let start = seed_local_file(&src, &[], true).unwrap();
    let mut writer = OpenOptions::new().append(true).open(&path).unwrap();
    writer.write_all(b"2}\r\n{bad}\n\xff\n").unwrap();
    writeln!(writer, "{}", json!({"too_big":"x".repeat(17*1024)})).unwrap();
    writer.write_all(&vec![b'x'; 540 * 1024]).unwrap();
    writer.write_all(b"\n{\"n\":3}\n{\"n\":4}\n").unwrap();
    writer.flush().unwrap();
    let batch = poll_local_file(&src, &start, &[], NOW + 1).unwrap();
    assert!(batch.has_more);
    assert_eq!(batch.skipped_lines, 4);
    assert!(batch.events.is_empty());
    let blocked = poll_local_file_with_limit(&src, &batch.next_cursor, &[], NOW + 2, 0).unwrap();
    assert!(blocked.events.is_empty());
    assert_eq!(blocked.next_cursor, batch.next_cursor);
    let page = poll_local_file_with_limit(&src, &batch.next_cursor, &[], NOW + 2, 1).unwrap();
    assert_eq!(page.events[0].payload["n"], 3);
    assert!(page.has_more);
    let restart: Value =
        serde_json::from_slice(&serde_json::to_vec(&page.next_cursor).unwrap()).unwrap();
    let rest = poll_local_file(&src, &restart, &[], NOW + 3).unwrap();
    assert_eq!(rest.events.len(), 1);
    assert_eq!(rest.events[0].payload["n"], 4);
    assert!(!rest.has_more);
    assert_eq!(rest.next_cursor["skipped_lines_total"], 4);
}

#[test]
fn legacy_mtime_only_source_gets_a_baseline_instead_of_replaying_old_jobs() {
    let fixture = Fixture::new();
    let src = fixture.source("stream.jsonl", "jsonl");
    let path = fixture.path("stream.jsonl");
    fs::write(&path, sandbox_line("previous", "succeeded")).unwrap();
    let start = poll_local_file(&src, &json!({"mtime_ms":NOW-500}), &[], NOW).unwrap();
    assert!(start.events.is_empty());
    append(&path, sandbox_line("fresh", "succeeded").as_bytes());
    let data = poll_local_file(&src, &start.next_cursor, &[], NOW + 1).unwrap();
    assert_eq!(data.events.len(), 1);
    assert_eq!(data.events[0].payload["runId"], "fresh");
}

#[test]
fn first_rotation_after_subscribing_to_a_missing_log_does_not_replay_prior_archive() {
    let fixture = Fixture::new();
    let src = fixture.source("events.jsonl", "jsonl");
    let path = fixture.path("events.jsonl");
    let archive = fixture.path("events.1.jsonl");
    fs::write(&archive, sandbox_line("previous", "succeeded")).unwrap();
    let before = seed_local_file(&src, &[], true).unwrap();
    let absent = poll_local_file(&src, &before, &[], NOW).unwrap();
    assert!(absent.events.is_empty());
    fs::write(&path, sandbox_line("initial", "succeeded")).unwrap();
    fs::rename(&archive, fixture.path("events.2.jsonl")).unwrap();
    fs::rename(&path, &archive).unwrap();
    fs::write(&path, sandbox_line("later", "waiting")).unwrap();
    let old = poll_local_file(&src, &absent.next_cursor, &[], NOW + 1).unwrap();
    assert_eq!(old.events.len(), 1);
    assert_eq!(old.events[0].payload["runId"], "initial");
    assert!(old.has_more);
    let new = poll_local_file(&src, &old.next_cursor, &[], NOW + 2).unwrap();
    assert_eq!(new.events.len(), 1);
    assert_eq!(new.events[0].payload["runId"], "later");
    assert!(poll_local_file(&src, &new.next_cursor, &[], NOW + 3)
        .unwrap()
        .events
        .is_empty());
}

#[test]
fn open_writer_rotation_and_restart_keep_both_tails_separate() {
    let fixture = Fixture::new();
    let src = fixture.source("stream.jsonl", "jsonl");
    let path = fixture.path("stream.jsonl");
    let mut writer = OpenOptions::new()
        .create_new(true)
        .append(true)
        .open(&path)
        .unwrap();
    let seed = seed_local_file(&src, &[], true).unwrap();
    writer.write_all(b"{\"row\":1}\n").unwrap();
    writer.flush().unwrap();
    let one = poll_local_file(&src, &seed, &[], NOW).unwrap();
    assert_eq!(one.events[0].payload["row"], 1);
    writer.write_all(b"{\"row\":2}\n{\"row\":").unwrap();
    writer.flush().unwrap();
    fs::rename(&path, fixture.path("stream.1.jsonl")).unwrap();
    fs::write(&path, b"{\"row\":3}\n").unwrap();
    let tail = poll_local_file(&src, &one.next_cursor, &[], NOW + 1).unwrap();
    assert!(tail.has_more);
    assert_eq!(tail.events[0].payload["row"], 2);
    let restart = serde_json::from_str(&tail.next_cursor.to_string()).unwrap();
    let new = poll_local_file(&src, &restart, &[], NOW + 2).unwrap();
    assert_eq!(new.events.len(), 1);
    assert_eq!(new.events[0].payload["row"], 3);
    assert_ne!(
        new.events[0].external_event_id,
        one.events[0].external_event_id
    );
    assert!(poll_local_file(&src, &new.next_cursor, &[], NOW + 3)
        .unwrap()
        .events
        .is_empty());
}

#[test]
fn truncation_with_immediate_regrowth_and_same_name_replacement() {
    let fixture = Fixture::new();
    let src = fixture.source("plain.txt", "text_lines");
    let path = fixture.path("plain.txt");
    fs::write(&path, "old\n").unwrap();
    let seed = seed_local_file(&src, &[], true).unwrap();
    fs::write(&path, "\u{feff}new longer\r\n").unwrap();
    let one = poll_local_file(&src, &seed, &[], NOW).unwrap();
    assert_eq!(one.events[0].payload["text"], "new longer");
    fs::rename(&path, fixture.path("other.txt")).unwrap();
    fs::write(&path, "\u{feff}new longer\r\n").unwrap();
    let two = poll_local_file(&src, &one.next_cursor, &[], NOW).unwrap();
    assert_eq!(two.events.len(), 1);
    assert_ne!(
        two.events[0].external_event_id,
        one.events[0].external_event_id
    );
    fs::write(&path, "z\n").unwrap();
    let last = poll_local_file(&src, &two.next_cursor, &[], NOW).unwrap();
    assert_eq!(last.events[0].payload["line"], "z");
}

#[test]
fn json_large_snapshot_matches_full_data_but_only_persists_a_bounded_record() {
    let fixture = Fixture::new();
    let source = fixture.source("accept_done.json", "json");
    let path = fixture.path("accept_done.json");
    let owner = local_owner();
    let engine = isolated_engine(&fixture);
    let call = |args: Value| {
        handle_events_tool(&engine, &engine.config.principals[0], &owner, &args).unwrap()
    };
    let created = call(json!({
        "action":"subscribe","alias":"snapshot","provider":"local_file","source":source,
        "match":{"conditions":[{"field":"payload.wave82_dual.result.state","op":"eq","value":"done"}]}
    }));
    let id = created["subscription"]["subscription_id"].as_str().unwrap();
    let pull = json!({"action":"pull_now","subscription_id":id});
    let mut row = json!({
        "wave82_dual":{"data":"","result":{"state":"done"}},
        "status":"ready","progress":100,"other":""
    });
    let nested_size = serde_json::to_vec(&row["wave82_dual"]).unwrap().len();
    row["wave82_dual"]["data"] = json!("x".repeat(20_942 - nested_size));
    row["other"] = json!("y".repeat(25_739 - serde_json::to_vec(&row).unwrap().len()));
    let mut bytes = serde_json::to_vec(&row).unwrap();
    assert_eq!(bytes.len(), 25_739);
    bytes.resize(28_833, b' ');
    fs::write(&path, bytes).unwrap();

    let poll = poll_local_file(&source, &Value::Null, &[], NOW).unwrap();
    assert_eq!(poll.events.len(), 1);
    let payload = &poll.events[0].payload;
    assert_eq!(payload["status"], "ready");
    assert_eq!(payload["progress"], 100);
    assert_eq!(payload["_payload_truncated"], true);
    assert_eq!(payload["_original_bytes"], 25_739);
    assert!(serde_json::to_vec(payload).unwrap().len() <= 16_384);
    assert_eq!(call(pull.clone())["queued_deliveries"], 1);
    let history = call(json!({"action":"read_events","subscription_id":id}));
    assert_eq!(history["events"][0]["payload"], *payload);
    assert_eq!(call(pull.clone())["recorded_events"], 0);
    drop(engine);
    let reopened = isolated_engine(&fixture);
    let again =
        handle_events_tool(&reopened, &reopened.config.principals[0], &owner, &pull).unwrap();
    assert_eq!(again["queued_deliveries"], 0);
}

#[test]
fn json_record_budget_is_compact_utf8_bytes_and_never_changes_small_snapshots() {
    let fixture = Fixture::new();
    let source = fixture.source("size.json", "json");
    let path = fixture.path("size.json");
    for bytes in [16_384, 16_385, 1_048_576] {
        let mut row = json!({"state":"完整","message":"𐍈\n\"","pad":""});
        row["pad"] = json!("x".repeat(bytes - serde_json::to_vec(&row).unwrap().len()));
        let raw = serde_json::to_vec(&row).unwrap();
        assert_eq!(raw.len(), bytes);
        fs::write(&path, raw).unwrap();
        let poll = poll_local_file(&source, &Value::Null, &[], NOW).unwrap();
        let payload = &poll.events[0].payload;
        assert!(serde_json::to_vec(payload).unwrap().len() <= 16_384);
        if bytes == 16_384 {
            assert_eq!(*payload, row);
        } else {
            assert_eq!(payload["_original_bytes"], bytes);
            assert_eq!(payload["state"], "完整");
            assert_eq!(payload["message"], row["message"]);
            assert!(payload.get("_metadata_only").is_none());
        }
        let seed = seed_local_file(&source, &[], true).unwrap();
        assert!(poll_local_file(&source, &seed, &[], NOW)
            .unwrap()
            .events
            .is_empty());
    }

    let mut wide = json!({"state":"done","_payload_truncated":false,"_original_bytes":0});
    for index in 0..800 {
        wide[format!("键\"{index}")] = json!("汉字\\\n".repeat(20));
    }
    let bytes = serde_json::to_vec(&wide).unwrap();
    fs::write(&path, &bytes).unwrap();
    let poll = poll_local_file(&source, &Value::Null, &[], NOW).unwrap();
    let payload = &poll.events[0].payload;
    assert_eq!(payload["state"], "done");
    assert_eq!(payload["_payload_truncated"], true);
    assert_eq!(payload["_original_bytes"], bytes.len());
    assert!(serde_json::to_vec(payload).unwrap().len() <= 16_384);
}

#[test]
fn json_above_one_mib_streams_validated_metadata_and_never_matches_unknown_body_fields() {
    use sha2::{Digest, Sha256};
    let fixture = Fixture::new();
    let path = fixture.path("large.json");
    let source = fixture.source("large.json", "json");
    let owner = local_owner();
    let engine = isolated_engine(&fixture);
    let call = |args: Value| {
        handle_events_tool(&engine, &engine.config.principals[0], &owner, &args).unwrap()
    };
    let created = call(json!({
        "action":"subscribe","alias":"body","provider":"local_file","source":source,
        "max_triggers":1,"match":{"conditions":[{"field":"payload.ok","op":"exists","value":false}]}
    }));
    let id = created["subscription"]["subscription_id"].as_str().unwrap();
    let pull = json!({"action":"pull_now","subscription_id":id});
    let ignored = call(json!({
        "action":"subscribe","alias":"ignored","provider":"local_file","source":source,
        "match":{"ignore_authors":["ci"]}
    }));
    let mut bytes = b"\xef\xbb\xbf{\"author\":\"ci\",\"ok\":true,\"pad\":\"".to_vec();
    bytes.resize(65_535, b'a');
    bytes.extend_from_slice("跨".as_bytes());
    bytes.resize(131_067, b'b');
    bytes.extend_from_slice(br"\uD83D\uDE00\\uD800");
    bytes.resize(1_048_575, b'b');
    bytes.extend_from_slice(b"\"}");
    assert_eq!(bytes.len(), 1_048_577);
    fs::write(&path, &bytes).unwrap();
    let first = poll_local_file(&source, &Value::Null, &[], NOW).unwrap();
    assert_eq!(first.events.len(), 1);
    let metadata = &first.events[0].payload;
    assert_eq!(metadata["_metadata_only"], true);
    assert_eq!(metadata["bytes"], bytes.len());
    assert_eq!(metadata["sha256"], hex::encode(Sha256::digest(&bytes)));
    assert!(metadata.get("pad").is_none());
    assert!(poll_local_file(&source, &first.next_cursor, &[], NOW + 1)
        .unwrap()
        .events
        .is_empty());
    assert_eq!(call(pull.clone())["recorded_events"], 0);
    let row = engine
        .lock_store()
        .get_event_subscription_by_id(id)
        .unwrap()
        .unwrap();
    assert_eq!(row.trigger_count, 0);
    assert_eq!(row.cursor, first.next_cursor);
    let filtered = call(json!({
        "action":"pull_now","subscription_id":ignored["subscription"]["subscription_id"]
    }));
    assert_eq!(filtered["recorded_events"], 0);

    bytes[100] = b'z';
    fs::write(&path, &bytes).unwrap();
    let changed = poll_local_file(&source, &first.next_cursor, &[], NOW + 2).unwrap();
    assert_eq!(changed.events.len(), 1);
    assert_ne!(
        changed.events[0].external_event_id,
        first.events[0].external_event_id
    );
    for corrupt in ["unicode", "utf8", "partial"] {
        let mut bad = bytes.clone();
        match corrupt {
            "unicode" => bad[131_073..131_079].copy_from_slice(br"\u0020"),
            "utf8" => bad[70_000] = 0xff,
            _ => {
                bad.pop();
                bad.extend_from_slice(b"  ");
            }
        }
        fs::write(&path, bad).unwrap();
        assert_eq!(
            poll_local_file(&source, &first.next_cursor, &[], NOW + 3)
                .unwrap_err()
                .code,
            "file_json_incomplete"
        );
    }
    fs::write(&path, br#"{"state":"done"}"#).unwrap();
    assert_eq!(call(pull)["queued_deliveries"], 1);
}

#[tokio::test]
async fn json_incomplete_retries_back_off_without_consuming_cursor_or_trigger() {
    use comm_core::serve::engine::events::tick_events_once;

    let fixture = Fixture::new();
    let source = fixture.source("writing.json", "json");
    let path = fixture.path("writing.json");
    let owner = local_owner();
    let engine = isolated_engine(&fixture);
    let call = |args: Value| {
        handle_events_tool(&engine, &engine.config.principals[0], &owner, &args).unwrap()
    };
    let created = call(json!({
        "action":"subscribe","provider":"local_file","alias":"writing","source":source,
        "notify_mode":"silent","poll_interval_sec":5
    }));
    let id = created["subscription"]["subscription_id"].as_str().unwrap();
    let read = || {
        engine
            .lock_store()
            .get_event_subscription_by_id(id)
            .unwrap()
            .unwrap()
    };
    let initial = read().cursor;
    let conn = rusqlite::Connection::open(fixture.path("core.sqlite")).unwrap();
    fs::write(&path, br#"{"state":"#).unwrap();
    let partial = seed_local_file(&source, &[], true).unwrap();
    assert!(partial.get("content_hash").is_none());
    for (attempt, delay) in [5_000, 5_000, 10_000, 20_000, 40_000, 60_000, 60_000]
        .into_iter()
        .enumerate()
    {
        conn.execute(
            "UPDATE event_subscriptions SET next_poll_at=1 WHERE subscription_id=?",
            [id],
        )
        .unwrap();
        let before = chrono::Utc::now().timestamp_millis();
        tick_events_once(&engine).await;
        let after = chrono::Utc::now().timestamp_millis();
        let sub = read();
        assert_eq!(sub.last_error.as_deref(), Some("file_json_incomplete"));
        assert_eq!(sub.consecutive_errors, attempt as i64 + 1);
        assert!((before + delay..=after + delay).contains(&sub.next_poll_at));
        assert_eq!(sub.cursor, initial);
        assert_eq!(sub.trigger_count, 0);
    }
    fs::write(&path, br#"{"state":"done"}"#).unwrap();
    assert_eq!(
        call(json!({"action":"pull_now","subscription_id":id}))["recorded_events"],
        1
    );
    let sub = read();
    assert_eq!(sub.consecutive_errors, 0);
    assert!(sub.last_error.is_none());
    assert_ne!(sub.cursor, initial);
    conn.execute(
        "UPDATE event_subscriptions SET next_poll_at=1, poll_interval_ms=120000, consecutive_errors=2 WHERE subscription_id=?",
        [id],
    )
    .unwrap();
    fs::write(&path, b"{").unwrap();
    let before = chrono::Utc::now().timestamp_millis();
    tick_events_once(&engine).await;
    assert!(read().next_poll_at >= before + 120_000);
}

#[test]
fn local_event_emit_still_rejects_payload_above_sixteen_kib() {
    let fixture = Fixture::new();
    let engine = isolated_engine(&fixture);
    let owner = local_owner();
    let emit = |size| {
        let input = json!({
            "action":"emit","topic":"test.direct","title":"direct",
            "payload":{"pad":"x".repeat(size - 10usize)}
        });
        assert_eq!(serde_json::to_vec(&input["payload"]).unwrap().len(), size);
        handle_events_tool(&engine, &engine.config.principals[0], &owner, &input)
    };
    assert!(emit(16_384usize).is_ok());
    assert_eq!(emit(16_385usize).unwrap_err().code, "invalid_input");
}

#[test]
fn json_snapshot_and_legacy_modified_do_not_miss_first_change() {
    let fixture = Fixture::new();
    let mut src = fixture.source("data.json", "json");
    let path = fixture.path("data.json");
    let legacy = json!({"path":path});
    let cursor = seed_local_file(&legacy, &[], true).unwrap();
    fs::write(&path, r#"{"done":false}"#).unwrap();
    let first = poll_local_file(&legacy, &cursor, &[], NOW).unwrap();
    assert_eq!(first.events[0].topic, "local_file.modified");
    assert!(poll_local_file(&legacy, &first.next_cursor, &[], NOW + 1)
        .unwrap()
        .events
        .is_empty());
    src["topic"] = json!("file.complete");
    let seed = seed_local_file(&src, &[], true).unwrap();
    assert!(poll_local_file(&src, &seed, &[], NOW)
        .unwrap()
        .events
        .is_empty());
    fs::write(&path, "{\"done\":").unwrap();
    assert!(poll_local_file(&src, &seed, &[], NOW).is_err());
    fs::write(&path, r#"{"done":true}"#).unwrap();
    let done = poll_local_file(&src, &seed, &[], NOW + 1).unwrap();
    assert_eq!(done.events[0].topic, "file.complete");
    assert_eq!(done.events[0].payload["done"], true);
    let cold = seed_local_file(&src, &[], false).unwrap();
    assert_eq!(
        poll_local_file(&src, &cold, &[], NOW + 2)
            .unwrap()
            .events
            .len(),
        1
    );
}

#[test]
fn directory_only_reports_eligible_new_or_changed_regular_files_once() {
    let fixture = Fixture::new();
    let dir = fixture.path("inbox");
    let src = fixture.source("inbox", "dir_new_files");
    fs::create_dir_all(dir.join("subdir")).unwrap();
    fs::write(dir.join("before"), "1").unwrap();
    let seed = seed_local_file(&src, std::slice::from_ref(&fixture.0), true).unwrap();
    fs::write(dir.join("token.private.json"), "never").unwrap();
    for index in 0..20 {
        fs::write(dir.join(format!("after-{index}")), "ok").unwrap();
    }
    let first = poll_local_file(&src, &seed, &[], NOW).unwrap();
    assert_eq!(first.events.len(), 16);
    assert!(first.has_more);
    let rest = poll_local_file(&src, &first.next_cursor, &[], NOW + 1).unwrap();
    assert_eq!(rest.events.len(), 4);
    assert!(first
        .events
        .iter()
        .chain(&rest.events)
        .all(|item| item.payload["filename"]
            .as_str()
            .unwrap()
            .starts_with("after-")));
    assert!(poll_local_file(&src, &rest.next_cursor, &[], NOW + 2)
        .unwrap()
        .events
        .is_empty());
    fs::write(dir.join("before"), "1234").unwrap();
    assert_eq!(
        poll_local_file(&src, &rest.next_cursor, &[], NOW + 3)
            .unwrap()
            .events[0]
            .payload["filename"],
        "before"
    );
}

#[test]
fn unconfigured_roots_allow_local_but_not_sensitive_aliases_or_remote_paths() {
    let fixture = Fixture::new();
    let allowed = fixture.path("allowed");
    fs::create_dir(&allowed).unwrap();
    let src = fixture.source("future.jsonl", "jsonl");
    assert!(seed_local_file(&src, &[], true).is_ok());
    let denied = seed_local_file(&src, std::slice::from_ref(&allowed), true).unwrap_err();
    assert_eq!(denied.code, "forbidden");
    assert!(!denied.message.contains("future.jsonl"));
    let inside = fixture.source("allowed/next/item.jsonl", "jsonl");
    assert!(seed_local_file(&inside, std::slice::from_ref(&allowed), true).is_ok());
    for name in [
        ".env",
        "auth.json",
        ".ssh/config",
        "credentials.toml",
        "cache.sqlite",
        "cache.sqlite3-journal",
        "state.vscdb",
        "state.vscdb-wal",
        "cache.db-shm",
        "other.private.json",
        "log:stream",
        "blocked/../file",
    ] {
        assert_eq!(
            seed_local_file(&fixture.source(name, "jsonl"), &[], true)
                .unwrap_err()
                .code,
            "forbidden",
            "{name}"
        );
    }
    for name in [
        r"\\server\share\logs",
        r"\\.\pipe\foo",
        "//server/path",
        r"\\?\C:\foo",
    ] {
        assert_eq!(
            seed_local_file(&json!({"path":name}), &[], true)
                .unwrap_err()
                .code,
            "forbidden"
        );
    }
    for bad in [
        json!({"path":fixture.path("ok"),"format":"JSONX"}),
        json!({"path":fixture.path("ok"),"encoding":"legacy"}),
        json!({"path":"relative.json"}),
    ] {
        assert_eq!(
            seed_local_file(&bad, &[], true).unwrap_err().code,
            "invalid_input"
        );
    }
    let start = seed_local_file(&src, &[], true).unwrap();
    fs::write(fixture.path(".env"), "synthetic").unwrap();
    fs::hard_link(fixture.path(".env"), fixture.path("future.jsonl")).unwrap();
    assert!(poll_local_file(&src, &start, &[], NOW).is_err());
}

#[cfg(windows)]
#[test]
fn windows_aliases_and_writer_lock_retry_use_original_offset() {
    use std::os::windows::fs::OpenOptionsExt;
    let fixture = Fixture::new();
    let src = fixture.source("stream.txt", "text_lines");
    let path = fixture.path("stream.txt");
    let start = seed_local_file(&src, &[], true).unwrap();
    let mut locked = OpenOptions::new()
        .create_new(true)
        .write(true)
        .share_mode(0)
        .open(&path)
        .unwrap();
    locked.write_all(b"one\n").unwrap();
    assert!(poll_local_file(&src, &start, &[], NOW).is_err());
    drop(locked);
    assert_eq!(
        poll_local_file(&src, &start, &[], NOW + 1).unwrap().events[0].payload["line"],
        "one"
    );
    for prefix in ["%TEMP%", "%TMP%", "%USERPROFILE%", "~"] {
        let source =
            json!({"path":format!("{prefix}/comm-core-test-{}/wait.jsonl",Uuid::new_v4())});
        assert!(seed_local_file(&source, &[], true).is_ok(), "{prefix}");
    }
}

#[test]
fn oversized_json_metadata_fail_closed_guards_and_empty_match() {
    let fixture = Fixture::new();
    let source = fixture.source("big-guard.json", "json");
    let mut fixed_topic_source = source.clone();
    fixed_topic_source["topic"] = json!("fixed.big");
    let path = fixture.path("big-guard.json");
    let owner = local_owner();
    let engine = isolated_engine(&fixture);
    let call = |args: Value| {
        handle_events_tool(&engine, &engine.config.principals[0], &owner, &args).unwrap()
    };

    let blocked_rules = [
        ("bytes-collision", json!({"conditions":[{"field":"bytes","op":"gt","value":1000}]})),
        ("sha-collision", json!({"conditions":[{"field":"sha256","op":"ne","value":"expected"}]})),
        ("bytes-threshold", json!({"threshold":{"field":"payload.bytes","op":"gte","value":1000,"mode":"first_crossing"}})),
        ("bare-title", json!({"conditions":[{"field":"title","op":"ne","value":"skip"}]})),
        ("bare-summary", json!({"conditions":[{"field":"summary","op":"ne","value":"ignore"}]})),
        ("bare-payload", json!({"conditions":[{"field":"payload","op":"exists","value":true}]})),
        ("ignore-by-topic", json!({"ignore_authors_by_topic":{"devin_pool.*":["ci"]}})),
        ("implicit-topic", json!({"topic":"local_file.json"})),
    ];
    let mut blocked_ids = Vec::new();
    for (alias, rule) in blocked_rules {
        let sub = call(json!({
            "action":"subscribe","alias":alias,"provider":"local_file","source":source,"match":rule
        }));
        blocked_ids.push((
            alias,
            sub["subscription"]["subscription_id"].as_str().unwrap().to_owned(),
        ));
    }
    let empty_sub = call(json!({
        "action":"subscribe","alias":"empty-ok","provider":"local_file","source":source,"match":{}
    }));
    let empty_id = empty_sub["subscription"]["subscription_id"].as_str().unwrap().to_owned();
    let explicit_meta_sub = call(json!({
        "action":"subscribe","alias":"explicit-meta","provider":"local_file","source":fixed_topic_source,
        "match":{"topic":"fixed.big","conditions":[{"field":"payload._metadata_only","op":"eq","value":true}]}
    }));
    let explicit_meta_id = explicit_meta_sub["subscription"]["subscription_id"]
        .as_str()
        .unwrap()
        .to_owned();

    let mut big = br#"{"author":"ci","topic":"devin_pool.job","title":"skip","summary":"ignore","bytes":0,"sha256":"expected","pad":""#.to_vec();
    big.resize(1_048_575, b'x');
    big.extend_from_slice(b"\"}");
    assert!(big.len() > 1_048_576);
    fs::write(&path, &big).unwrap();

    for (alias, sub_id) in &blocked_ids {
        let res = call(json!({"action":"pull_now","subscription_id":sub_id}));
        assert_eq!(res["recorded_events"], 0, "fail-closed blocked rule {alias} must not fire");
        let row = engine
            .lock_store()
            .get_event_subscription_by_id(sub_id)
            .unwrap()
            .unwrap();
        assert_eq!(row.trigger_count, 0, "rule {alias} trigger_count");
        assert_eq!(row.match_state, json!({}), "rule {alias} must not pollute match_state");
    }

    let fired = call(json!({"action":"pull_now","subscription_id":&empty_id}));
    assert_eq!(fired["recorded_events"], 1);
    assert_eq!(fired["queued_deliveries"], 1);
    assert_eq!(
        call(json!({"action":"pull_now","subscription_id":&empty_id}))["recorded_events"],
        0
    );

    let meta_fired = call(json!({"action":"pull_now","subscription_id":&explicit_meta_id}));
    assert_eq!(meta_fired["recorded_events"], 1);
    assert_eq!(meta_fired["queued_deliveries"], 1);

    // Trailing garbage after >1 MiB valid JSON must fail closed with file_json_incomplete
    let mut trailing = big.clone();
    trailing.extend_from_slice(b" trailing");
    fs::write(&path, &trailing).unwrap();
    assert_eq!(
        poll_local_file(&source, &Value::Null, &[], NOW).unwrap_err().code,
        "file_json_incomplete"
    );
}

#[tokio::test]
async fn oversized_json_hard_cap_and_settled_signature_fast_path() {
    use comm_core::serve::engine::events::tick_events_once;
    use std::time::{Duration, SystemTime};

    let fixture = Fixture::new();
    let source = fixture.source("huge.json", "json");
    let path = fixture.path("huge.json");
    let owner = local_owner();
    let engine = isolated_engine(&fixture);
    let call = |args: Value| {
        handle_events_tool(&engine, &engine.config.principals[0], &owner, &args).unwrap()
    };
    let created = call(json!({
        "action":"subscribe","provider":"local_file","alias":"huge","source":source,
        "notify_mode":"silent","poll_interval_sec":5
    }));
    let id = created["subscription"]["subscription_id"].as_str().unwrap().to_owned();

    // 1) > 16 MiB file must be rejected immediately with file_too_large and enter backoff
    {
        let file = OpenOptions::new().create(true).write(true).truncate(true).open(&path).unwrap();
        file.set_len(16 * 1024 * 1024 + 64).unwrap();
    }
    assert_eq!(
        poll_local_file(&source, &Value::Null, &[], NOW).unwrap_err().code,
        "file_too_large"
    );
    let conn = rusqlite::Connection::open(fixture.path("core.sqlite")).unwrap();
    conn.execute("UPDATE event_subscriptions SET next_poll_at=1 WHERE subscription_id=?", [&id]).unwrap();
    tick_events_once(&engine).await;
    let sub = engine.lock_store().get_event_subscription_by_id(&id).unwrap().unwrap();
    assert_eq!(sub.last_error.as_deref(), Some("file_too_large"));
    assert_eq!(sub.consecutive_errors, 1);

    // 2) Settled (>2s old) >1 MiB file records signature in cursor and skips re-scan until rewritten
    let mut big = br#"{"pad":""#.to_vec();
    big.resize(1_048_575, b'a');
    big.extend_from_slice(b"\"}");
    fs::write(&path, &big).unwrap();
    let old_time = SystemTime::now() - Duration::from_secs(10);
    OpenOptions::new().write(true).open(&path).unwrap().set_modified(old_time).unwrap();

    let first = poll_local_file(&source, &Value::Null, &[], NOW).unwrap();
    assert_eq!(first.events.len(), 1);
    assert!(first.next_cursor["signature"].as_str().is_some());
    let fast = poll_local_file(&source, &first.next_cursor, &[], NOW + 1).unwrap();
    assert!(fast.events.is_empty());
    assert_eq!(fast.next_cursor, first.next_cursor);

    // Rewriting with fresh mtime immediately invalidates signature and emits new event
    big[20] = b'b';
    fs::write(&path, &big).unwrap();
    let updated = poll_local_file(&source, &fast.next_cursor, &[], NOW + 2).unwrap();
    assert_eq!(updated.events.len(), 1);
    assert_ne!(updated.next_cursor["content_hash"], first.next_cursor["content_hash"]);
}

#[test]
fn compact_json_payload_preserves_slot_and_error_code_under_wide_keys() {
    let fixture = Fixture::new();
    let source = fixture.source("wide-slot.json", "json");
    let path = fixture.path("wide-slot.json");
    let mut obj = serde_json::Map::new();
    for i in 0..450 {
        obj.insert(format!("a_{i:04}"), json!("v".repeat(48)));
    }
    obj.insert("slot".to_owned(), json!("slot-a"));
    obj.insert("errorCode".to_owned(), json!("E_TIMEOUT"));
    obj.insert("huge".to_owned(), json!("z".repeat(20_000)));
    fs::write(&path, serde_json::to_vec(&Value::Object(obj)).unwrap()).unwrap();

    let polled = poll_local_file(&source, &Value::Null, &[], NOW).unwrap();
    assert_eq!(polled.events.len(), 1);
    let payload = &polled.events[0].payload;
    assert!(serde_json::to_vec(payload).unwrap().len() <= 16_384);
    assert_eq!(payload["_payload_truncated"], true);
    assert_eq!(payload["slot"], "slot-a");
    assert_eq!(payload["errorCode"], "E_TIMEOUT");
}
