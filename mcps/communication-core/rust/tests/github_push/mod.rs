use super::{isolated_engine, isolated_engine_with_routes, local_owner, Fixture};
use comm_core::serve::engine::events::{
    handle_events_tool, ingest_external_webhook_event, tick_events_once,
};
use comm_core::serve::engine::inbound_relay::ingest_relay_inbound_event;
use comm_core::serve::engine::messaging::dispatch_pending_once;
use comm_core::serve::relay::crypto::encrypt_relay_payload;
use comm_core::serve::relay::node_conn::NodeAuthConfig;
use comm_core::serve::relay::pool::CloudRelayPoolConfig;
use comm_core::serve::relay::ring_store::RelayRingStore;
use comm_core::serve::relay::{
    CloudRelayTransport, CloudRelayTransportOptions, RelayInboundEvent, RelayPeerConfig,
    RelayPollKind,
};
use comm_core::serve::store::{EventIdentity, EventProvider, EventSubscriptionCreate, EventTarget};
use serde_json::{json, Value};
use std::time::Duration;
use tokio_util::sync::CancellationToken;

fn subscription() -> Value {
    json!({
        "action":"subscribe", "provider":"github", "alias":"ci", "source":{"repo":"Example/Widgets"},
        "match":{"conditions":[
            {"field":"payload.action","op":"eq","value":"completed"},
            {"field":"payload.workflow_run.head_sha","op":"eq","value":"revision-a"},
            {"field":"payload.workflow_run.workflow_id","op":"eq","value":17},
            {"field":"payload.workflow_run.status","op":"eq","value":"completed"}
        ]},
        "max_triggers":1, "notify_mode":"silent"
    })
}

fn completed() -> Value {
    json!({
        "repository":{"full_name":"example/widgets"}, "action":"completed",
        "workflow_run":{"id":728,"workflow_id":17,"head_sha":"revision-a","name":"build",
            "status":"completed","conclusion":"failure","run_attempt":2}
    })
}

fn cloud_event(id: &str, event_body: &Value) -> RelayInboundEvent {
    let body = event_body.to_string();
    RelayInboundEvent {
        seq: 1,
        relay_id: id.into(),
        from_machine: "webhook:edge".into(),
        transport_mode: "cloud".into(),
        op: "external_event".into(),
        frame: json!({
            "op":"external_event", "source":"cloud/webhook/webhook:edge",
            "origin":{"kind":"external_event","channel":"cloud_relay","source_ref":id},
            "body":body, "payload":{"op":"external_event","source":"webhook/edge",
                "body":body,"recipients":["demo"], "meta":{"event_type":"workflow_run","content_type":"application/json"}},
            "meta":{"from_peer":"webhook:edge","target_entity":"demo","msg_id":id}
        }),
        attachments: Vec::new(),
        received_at: "2026-06-01T09:30:00Z".into(),
    }
}

#[test]
fn reception_is_unknown_until_observed_and_samples_never_prove_a_connection() {
    let fixture = Fixture::new();
    let engine = isolated_engine(&fixture);
    let owner = local_owner();
    let call = |args: Value| {
        handle_events_tool(&engine, &engine.config.principals[0], &owner, &args).unwrap()
    };
    let created = call(subscription());
    let read = call(json!({"action":"get","alias":"ci"}));
    let list = call(json!({"action":"list"}));
    let pull = call(json!({"action":"pull_now","alias":"ci"}));
    assert_eq!(pull["pulled"], false);
    for record in [
        &created["subscription"],
        &read["subscription"],
        &list["subscriptions"][0],
        &pull,
    ] {
        let info = &record["github_push"];
        assert_eq!(info["mode"], "push_only");
        assert_eq!(info["local_registered"], true);
        assert_eq!(info["polling_enabled"], false);
        assert!(info["delivery_hint"].as_str().unwrap().contains("静默"));
        assert_eq!(info["connection"], "unknown");
        assert!(info["last_match_at_ms"].is_null());
    }
    let mut payload = completed();
    let sample = |value: &Value| {
        call(json!({"action":"test_match","alias":"ci","topic":"test","payload":value}))
    };
    assert_eq!(sample(&payload)["matched"], true);
    payload["repository"]["full_name"] = json!("example/other");
    assert_eq!(sample(&payload)["matched"], false);
    let after = call(json!({"action":"get","alias":"ci"}));
    assert_eq!(after["subscription"]["trigger_count"], 0);
    assert_eq!(
        after["subscription"]["github_push"]["recent_events_checked"],
        0
    );
    assert!(after["recent_events"].as_array().unwrap().is_empty());
    assert_eq!(
        after["subscription"]["github_push"]["connection"],
        "unknown"
    );
}

#[test]
fn large_direct_push_matches_before_compaction_but_is_stored_within_budget() {
    let fixture = Fixture::new();
    let engine = isolated_engine(&fixture);
    let owner = local_owner();
    let call = |args: Value| {
        handle_events_tool(&engine, &engine.config.principals[0], &owner, &args).unwrap()
    };
    call(subscription());
    let mut payload = completed();
    payload["irrelevant"] = json!("测".repeat(9000));
    assert_eq!(
        ingest_external_webhook_event(&engine, "ci", "CI", "", "large-1", payload),
        1
    );
    let read = call(json!({"action":"get","alias":"ci"}));
    let event = &read["recent_events"][0]["payload"];
    assert!(serde_json::to_vec(event).unwrap().len() <= 16 * 1024);
    assert_eq!(event["truncated"], true);
    assert_eq!(event["action"], "completed");
    assert_eq!(event["workflow_run"], completed()["workflow_run"]);
    assert!(event.get("irrelevant").is_none());
    assert!(read["subscription"]["github_push"]["last_match_at_ms"].is_number());
    assert_eq!(read["subscription"]["github_push"]["connection"], "unknown");
    assert_eq!(
        read["subscription"]["github_push"]["recent_workflow_completion_received_at"],
        read["recent_events"][0]["created_at"]
    );
}

#[tokio::test]
async fn cloud_wrapper_matches_only_the_requested_run_and_does_not_consume_early() {
    let fixture = Fixture::new();
    let engine = isolated_engine(&fixture);
    let owner = local_owner();
    let call = |args: Value| {
        handle_events_tool(&engine, &engine.config.principals[0], &owner, &args).unwrap()
    };
    call(subscription());
    let mut payload = completed();
    payload["metadata"] = json!("x".repeat(22000));
    for (id, path, other) in [
        (
            "another-repo",
            "/repository/full_name",
            json!("other/widgets"),
        ),
        ("other-sha", "/workflow_run/head_sha", json!("revision-b")),
        ("other-workflow", "/workflow_run/workflow_id", json!(18)),
        ("running", "/workflow_run/status", json!("in_progress")),
    ] {
        let mut wrong = payload.clone();
        *wrong.pointer_mut(path).unwrap() = other;
        assert!(ingest_relay_inbound_event(&engine, cloud_event(id, &wrong)).await);
    }
    assert_eq!(
        call(json!({"action":"get","alias":"ci"}))["subscription"]["trigger_count"],
        0
    );
    for id in ["wanted", "wanted-again"] {
        assert!(ingest_relay_inbound_event(&engine, cloud_event(id, &payload)).await);
    }
    let result = call(json!({"action":"get","alias":"ci"}));
    assert_eq!(result["subscription"]["trigger_count"], 1);
    assert_eq!(result["recent_events"][0]["external_event_id"], "wanted");
    assert_eq!(
        result["recent_events"][0]["payload"]["workflow_run"]["conclusion"],
        "failure"
    );
}

#[test]
fn inline_sample_and_stored_subscription_both_apply_the_repo_filter() {
    let fixture = Fixture::new();
    let engine = isolated_engine(&fixture);
    let owner = local_owner();
    let call =
        |args: Value| handle_events_tool(&engine, &engine.config.principals[0], &owner, &args);
    let mut sample = subscription();
    sample.as_object_mut().unwrap().remove("alias");
    sample["action"] = json!("test_match");
    sample["topic"] = json!("ci");
    sample["payload"] = completed();
    assert_eq!(call(sample.clone()).unwrap()["matched"], true);
    let mut ignored = sample.clone();
    ignored["match"]["ignore_authors"] = json!(["build-bot"]);
    ignored["payload"]["author"] = json!("build-bot");
    assert_eq!(call(ignored).unwrap()["matched"], false);
    sample["source"]["repo"] = json!("other/widgets");
    let mismatch = call(sample).unwrap();
    assert_eq!(mismatch["rule_matched"], true);
    assert_eq!(mismatch["repo_matched"], false);
    assert_eq!(mismatch["matched"], false);
    for bad in [
        json!({}),
        json!({"repo":false}),
        json!({"repo":" /repo"}),
        json!({"repo":"not-a-repo"}),
        json!({"repo":"demo/repo","events":["workflow_runs"]}),
        json!({"repo":"demo/repo","auth_profile":"NEVER_ECHO"}),
        json!({"repo":"demo/repo","token":"NEVER_ECHO"}),
    ] {
        let mut request = subscription();
        request["source"] = bad;
        let error = call(request).unwrap_err();
        assert_eq!(error.code, "invalid_input");
        assert!(!error.message.contains("NEVER_ECHO"));
    }
    assert!(call(json!({"action":"list"})).unwrap()["subscriptions"]
        .as_array()
        .unwrap()
        .is_empty());
    let mut polling = subscription();
    polling["poll_interval_sec"] = json!(60);
    assert_eq!(call(polling).unwrap_err().code, "invalid_input");
    call(subscription()).unwrap();
    assert_eq!(
        call(json!({"action":"update","alias":"ci","poll_interval_sec":60}))
            .unwrap_err()
            .code,
        "invalid_input"
    );
    let change = call(json!({"action":"update","alias":"ci","source":{"repo":"other/widgets"}}))
        .unwrap_err();
    assert_eq!(change.code, "invalid_input");
    let paused = call(json!({"action":"pause","alias":"ci"})).unwrap();
    assert_eq!(paused["subscription"]["status"], "paused");
    assert_eq!(
        paused["subscription"]["github_push"]["local_registered"],
        true
    );
}

#[test]
fn same_subscription_key_does_not_silently_reuse_other_ci_filters() {
    let fixture = Fixture::new();
    let engine = isolated_engine(&fixture);
    let owner = local_owner();
    let call =
        |args: Value| handle_events_tool(&engine, &engine.config.principals[0], &owner, &args);
    let mut request = subscription();
    request["dedupe_key"] = json!("same-key");
    request["ttl_ms"] = json!(40_000);
    request["coalesce_ms"] = json!(1000);
    request["digest_interval_ms"] = json!(10_000);
    let first = call(request.clone()).unwrap();
    let again = call(request.clone()).unwrap();
    assert_eq!(again["duplicate"], true);
    assert_eq!(
        again["subscription"]["subscription_id"],
        first["subscription"]["subscription_id"]
    );
    for path in ["/source/repo", "/match/conditions/1/value"] {
        let mut changed = request.clone();
        *changed.pointer_mut(path).unwrap() = json!("other/widgets");
        assert_eq!(call(changed).unwrap_err().code, "dedupe_conflict");
    }
    let mut other_policy = request.clone();
    other_policy["delivery_policy"] = json!("when_idle");
    assert_eq!(call(other_policy).unwrap_err().code, "dedupe_conflict");
    for key in ["ttl_ms", "coalesce_ms", "digest_interval_ms"] {
        let mut changed = request.clone();
        changed[key] = json!(25_000);
        assert_eq!(call(changed).unwrap_err().code, "dedupe_conflict");
    }
    for mode in [Some("instant"), Some("digest"), None] {
        let mut changed = request.clone();
        match mode {
            Some(mode) => changed["notify_mode"] = json!(mode),
            None => {
                changed.as_object_mut().unwrap().remove("notify_mode");
            }
        }
        assert_eq!(call(changed).unwrap_err().code, "dedupe_conflict");
    }
    let list = call(json!({"action":"list"})).unwrap();
    assert_eq!(list["subscriptions"].as_array().unwrap().len(), 1);
    assert_eq!(list["subscriptions"][0]["notify_mode"], "silent");
}

#[tokio::test]
async fn old_unscoped_subscription_still_reads_the_envelope_and_does_not_certify_ci() {
    let fixture = Fixture::new();
    let engine = isolated_engine(&fixture);
    let owner = local_owner();
    let identity = EventIdentity {
        machine_id: owner.machine_id.clone(),
        host: owner.host.clone(),
        surface: owner.surface.clone(),
        conversation_id: owner.conversation_id.clone(),
    };
    let source = json!({"events":["workflow_runs"],"state":"all","per_page":5});
    engine.lock_store().create_event_subscription(EventSubscriptionCreate {
        owner: identity.clone(),
        owner_principal_id: Some(engine.config.principals[0].id.clone()),
        alias:"legacy".into(),
        provider: EventProvider::Github,
        source:source.clone(),
        source_key:"github:old".into(),
        targets:vec![EventTarget::Conversation { identity }],
        dedupe_key:None,
        cursor:None,
        next_poll_at:None,
        poll_state:None,
        max_subscriptions_per_owner:None,
        options:comm_core::serve::store::EventSubscriptionOptions{
            match_filter:Some(json!({"conditions":[{"field":"payload.source","op":"eq","value":"webhook/edge"}]})),
            ..Default::default()
        },
    }, super::NOW).unwrap();
    let call = |args: Value| {
        handle_events_tool(&engine, &engine.config.principals[0], &owner, &args).unwrap()
    };
    assert!(ingest_relay_inbound_event(&engine, cloud_event("old", &completed())).await);
    let read = call(json!({"action":"get","alias":"legacy"}));
    assert_eq!(read["subscription"]["source"], source);
    assert_eq!(
        read["recent_events"][0]["payload"]["source"],
        "webhook/edge"
    );
    let status = &read["subscription"]["github_push"];
    assert!(status["legacy_hint"].is_string());
    assert!(status["scope_hint"].is_string());
    assert!(status["last_match_at_ms"].is_number());
    assert!(status["recent_workflow_completion_received_at"].is_null());
    assert_eq!(status["connection"], "unknown");
}

#[tokio::test]
async fn published_example_filters_by_workflow_and_ignores_a_duplicate_delivery() {
    let fixture = Fixture::new();
    let engine = isolated_engine(&fixture);
    let owner = local_owner();
    let call = |args: Value| {
        handle_events_tool(&engine, &engine.config.principals[0], &owner, &args).unwrap()
    };
    let definitions: Value = serde_json::from_str(comm_core::facade::FACADE_CONTRACT_JSON).unwrap();
    let tool = definitions["tools"]
        .as_array()
        .unwrap()
        .iter()
        .find(|item| item["name"] == "communication_events")
        .unwrap();
    let info = &tool["definition"];
    assert!(info["description"].as_str().unwrap().contains("不主动拉取"));
    let example = info["inputSchema"]["properties"]["source"]["description"]
        .as_str()
        .unwrap();
    assert!(!example.contains("per_page"));
    let mut rule: Value =
        serde_json::Deserializer::from_str(example.split_once("match=").unwrap().1)
            .into_iter::<Value>()
            .next()
            .unwrap()
            .unwrap();
    for (alias, workflow) in [("lint", 17), ("build", 18)] {
        for clause in rule["conditions"].as_array_mut().unwrap() {
            match clause["field"].as_str().unwrap() {
                "payload.workflow_run.head_sha" => clause["value"] = json!("revision-a"),
                "payload.workflow_run.workflow_id" => clause["value"] = json!(workflow),
                _ => {}
            }
        }
        call(
            json!({"action":"subscribe","alias":alias,"provider":"github","source":{"repo":"example/widgets"},
            "match":rule,"notify_mode":"silent"}),
        );
    }
    let mut event = completed();
    event["event"] = json!("workflow_run");
    let mut wrong = cloud_event("not-workflow", &event);
    wrong.frame["payload"]["meta"]["event_type"] = json!("workflow_job");
    assert!(ingest_relay_inbound_event(&engine, wrong).await);
    let read = |alias: &str| call(json!({"action":"get","alias":alias}));
    assert_eq!(read("lint")["subscription"]["trigger_count"], 0);
    for _ in 0..2 {
        assert!(ingest_relay_inbound_event(&engine, cloud_event("first", &event)).await);
    }
    assert_eq!(read("lint")["subscription"]["trigger_count"], 1);
    assert_eq!(read("build")["subscription"]["trigger_count"], 0);
    event["workflow_run"]["workflow_id"] = json!(18);
    event["workflow_run"]["id"] = json!(729);
    event["workflow_run"]["conclusion"] = json!("success");
    assert!(ingest_relay_inbound_event(&engine, cloud_event("second", &event)).await);
    assert_eq!(read("build")["subscription"]["trigger_count"], 1);
}

#[tokio::test]
async fn earlier_run_and_previous_attempt_cannot_consume_a_specific_rerun() {
    let fixture = Fixture::new();
    let engine = isolated_engine(&fixture);
    let owner = local_owner();
    let call = |args: Value| {
        handle_events_tool(&engine, &engine.config.principals[0], &owner, &args).unwrap()
    };
    let mut request = subscription();
    request["match"]["conditions"]
        .as_array_mut()
        .unwrap()
        .extend([
            json!({"field":"payload.event","op":"eq","value":"workflow_run"}),
            json!({"field":"payload.workflow_run.id","op":"eq","value":728}),
            json!({"field":"payload.workflow_run.run_attempt","op":"eq","value":2}),
        ]);
    call(request);
    for (event_id, run, attempt) in [("other-run", 727, 2), ("earlier-attempt", 728, 1)] {
        let mut body = completed();
        body["workflow_run"]["id"] = json!(run);
        body["workflow_run"]["run_attempt"] = json!(attempt);
        assert!(ingest_relay_inbound_event(&engine, cloud_event(event_id, &body)).await);
    }
    let read = || call(json!({"action":"get","alias":"ci"}));
    assert_eq!(read()["subscription"]["trigger_count"], 0);
    assert!(ingest_relay_inbound_event(&engine, cloud_event("rerun", &completed())).await);
    let result = read();
    assert_eq!(result["subscription"]["trigger_count"], 1);
    assert_eq!(result["recent_events"][0]["external_event_id"], "rerun");
    assert_eq!(
        result["subscription"]["github_push"]["recent_events_checked"],
        1
    );
}

#[tokio::test]
async fn custom_webhook_retains_wrapper_and_only_outer_hook_token_can_authorize_it() {
    let fixture = Fixture::new();
    let engine = isolated_engine(&fixture);
    let owner = local_owner();
    let call = |args: Value| {
        handle_events_tool(&engine, &engine.config.principals[0], &owner, &args).unwrap()
    };
    let mut request = subscription();
    request["match"]["conditions"]
        .as_array_mut()
        .unwrap()
        .push(json!({"field":"payload.event","op":"eq","value":"workflow_run"}));
    call(request);
    let general = call(
        json!({"action":"subscribe","provider":"webhook","alias":"general",
        "source":{"hook_token":"fixture-only"},"notify_mode":"silent",
        "match":{"conditions":[{"field":"payload.source","op":"eq","value":"webhook/edge"}]}}),
    );
    assert!(general["subscription"].get("github_push").is_none());
    let mut body = completed();
    body["hook_token"] = json!("fixture-only");
    body["event"] = json!("workflow_run");
    let mut wrong_header = cloud_event("wrong-type", &body);
    wrong_header.frame["payload"]["meta"]["event_type"] = json!("workflow_job");
    assert!(ingest_relay_inbound_event(&engine, wrong_header).await);
    let mut form = cloud_event("form", &body);
    form.frame["payload"]["meta"]["content_type"] = json!("application/x-www-form-urlencoded");
    assert!(ingest_relay_inbound_event(&engine, form).await);
    let mut broken = cloud_event("malformed", &body);
    broken.frame["payload"]["body"] = json!("not json");
    assert!(ingest_relay_inbound_event(&engine, broken).await);
    let mut structured = cloud_event("structured", &body);
    structured.frame["payload"]["repository"] = json!({"full_name":"other/repo"});
    assert!(ingest_relay_inbound_event(&engine, structured).await);
    for alias in ["ci", "general"] {
        assert_eq!(
            call(json!({"action":"get","alias":alias}))["subscription"]["trigger_count"],
            0
        );
    }
    body["event"] = json!("not-a-real-event-type");
    let mut actual = cloud_event("right-type", &body);
    actual.frame["payload"]["hook_token"] = json!("fixture-only");
    actual.frame["payload"]["summary"] = json!("ordinary summary");
    actual.frame["payload"]["meta"]["content_type"] = json!("Application/JSON; charset=utf-8");
    assert!(ingest_relay_inbound_event(&engine, actual).await);
    let ci = call(json!({"action":"get","alias":"ci"}));
    assert_eq!(ci["recent_events"][0]["payload"]["event"], "workflow_run");
    let hooks = call(json!({"action":"get","alias":"general"}));
    assert_eq!(
        hooks["recent_events"][0]["payload"]["source"],
        "webhook/edge"
    );
    assert_eq!(hooks["recent_events"][0]["summary"], "ordinary summary");
}

#[test]
fn oversized_unfinished_payload_cannot_consume_a_negative_filter_or_fake_the_hook_key() {
    let fixture = Fixture::new();
    let engine = isolated_engine(&fixture);
    let owner = local_owner();
    let call = |args: Value| {
        handle_events_tool(&engine, &engine.config.principals[0], &owner, &args).unwrap()
    };
    let mut request = subscription();
    request["match"] =
        json!({"conditions":[{"field":"workflow_run.status","op":"ne","value":"queued"}]});
    call(request);
    let prefix = "h".repeat(256);
    call(
        json!({"action":"subscribe","provider":"webhook","alias":"custom",
        "source":{"hook_token":prefix},"notify_mode":"silent"}),
    );
    let mut payload = completed();
    payload["padding"] = json!("x".repeat(18000));
    payload["hook_token"] = json!(format!("{prefix}-different"));
    payload["workflow_run"]["status"] = json!("queued");
    assert_eq!(
        ingest_external_webhook_event(&engine, "ci", "CI", "", "ignored", payload.clone()),
        0
    );
    payload["workflow_run"]["status"] = json!("completed");
    assert_eq!(
        ingest_external_webhook_event(&engine, "ci", "CI", "", "finished", payload),
        1
    );
    assert_eq!(
        call(json!({"action":"get","alias":"ci"}))["recent_events"][0]["external_event_id"],
        "finished"
    );
}

#[tokio::test]
async fn sqlite_failure_retries_same_frame_without_duplicating_successful_members() {
    let fixture = Fixture::new();
    let engine = isolated_engine(&fixture);
    let owner = local_owner();
    let call = |args: Value| {
        handle_events_tool(&engine, &engine.config.principals[0], &owner, &args).unwrap()
    };
    for alias in ["unavailable", "healthy"] {
        call(
            json!({"action":"subscribe","alias":alias,"provider":"github",
          "source":{"repo":"example/widgets"},"coalesce_ms":0}),
        );
    }
    let connection = rusqlite::Connection::open(fixture.path("core.sqlite")).unwrap();
    connection.execute_batch(
        "CREATE TRIGGER reject_one BEFORE INSERT ON event_records
         WHEN NEW.subscription_id IN (SELECT subscription_id FROM event_subscriptions WHERE alias='unavailable')
         BEGIN SELECT RAISE(ABORT,'isolated failure'); END;"
    ).unwrap();
    let event = cloud_event("retry-1", &completed());
    assert!(!ingest_relay_inbound_event(&engine, event.clone()).await);
    let read = |alias: &str| call(json!({"action":"get","alias":alias}));
    assert_eq!(read("healthy")["subscription"]["trigger_count"], 1);
    assert_eq!(read("unavailable")["subscription"]["trigger_count"], 0);
    connection
        .execute_batch("DROP TRIGGER reject_one;")
        .unwrap();
    assert!(ingest_relay_inbound_event(&engine, event.clone()).await);
    assert!(ingest_relay_inbound_event(&engine, event).await);
    for alias in ["unavailable", "healthy"] {
        let result = read(alias);
        assert_eq!(result["subscription"]["trigger_count"], 1);
        assert_eq!(result["recent_events"][0]["external_event_id"], "retry-1");
        assert_eq!(result["delivery_health"]["pending_deliveries"], 1);
    }
}

#[tokio::test]
async fn partial_retry_excludes_new_and_reconfigured_subscriptions_even_after_list_failure() {
    let fixture = Fixture::new();
    let engine = isolated_engine(&fixture);
    let owner = local_owner();
    let call = |args: Value| {
        handle_events_tool(&engine, &engine.config.principals[0], &owner, &args).unwrap()
    };
    let subscribe = |alias: &str| {
        let mut request = subscription();
        request["alias"] = json!(alias);
        call(request)
    };
    subscribe("retry");
    subscribe("reconfigured");
    let connection = rusqlite::Connection::open(fixture.path("core.sqlite")).unwrap();
    connection
        .execute_batch(
            "CREATE TRIGGER reject_all BEFORE INSERT ON event_records
         BEGIN SELECT RAISE(ABORT,'simulated write failure'); END;",
        )
        .unwrap();
    let frame = cloud_event("original-frame", &completed());
    assert!(!ingest_relay_inbound_event(&engine, frame.clone()).await);
    connection
        .execute_batch("DROP TRIGGER reject_all;")
        .unwrap();
    subscribe("new");
    call(json!({"action":"update","alias":"reconfigured","notify_mode":"instant"}));
    let hide = || {
        connection
            .execute_batch(
                "ALTER TABLE event_subscriptions RENAME TO fixture_temporarily_unavailable;",
            )
            .unwrap()
    };
    let restore = || {
        connection
            .execute_batch(
                "ALTER TABLE fixture_temporarily_unavailable RENAME TO event_subscriptions;",
            )
            .unwrap()
    };
    let next = cloud_event("new-frame", &completed());
    hide();
    assert!(!ingest_relay_inbound_event(&engine, frame.clone()).await);
    assert!(!ingest_relay_inbound_event(&engine, next.clone()).await);
    restore();
    assert!(ingest_relay_inbound_event(&engine, frame).await);
    let read = |alias: &str| call(json!({"action":"get","alias":alias}));
    assert_eq!(
        read("retry")["recent_events"][0]["external_event_id"],
        "original-frame"
    );
    for alias in ["new", "reconfigured"] {
        assert_eq!(read(alias)["subscription"]["trigger_count"], 0);
    }
    assert!(ingest_relay_inbound_event(&engine, next).await);
    for alias in ["new", "reconfigured"] {
        assert_eq!(
            read(alias)["recent_events"][0]["external_event_id"],
            "new-frame"
        );
    }
}

#[tokio::test]
async fn saturated_subscription_records_pressure_but_releases_shared_relay_slot() {
    let fixture = Fixture::new();
    let engine = isolated_engine(&fixture);
    let owner = local_owner();
    let call = |args: Value| {
        handle_events_tool(&engine, &engine.config.principals[0], &owner, &args).unwrap()
    };
    let create = |alias: &str| {
        call(
            json!({"action":"subscribe","alias":alias,"provider":"github",
          "source":{"repo":"example/widgets"},"delivery_policy":"when_idle","coalesce_ms":0}),
        )
    };
    let busy = create("busy");
    create("healthy");
    let events = (0..256)
        .map(|index| {
            serde_json::from_value(json!({
                "event_id":format!("synthetic-{index}"),"topic":"ci","title":"pending"
            }))
            .unwrap()
        })
        .collect();
    let batch = super::EventRecordBatch {
        subscription_id: busy["subscription"]["subscription_id"]
            .as_str()
            .unwrap()
            .to_owned(),
        expected_revision: busy["subscription"]["revision"].as_i64().unwrap(),
        events,
        ..Default::default()
    };
    let staged = engine
        .lock_store()
        .record_matched_events_and_advance_cursor(batch, chrono::Utc::now().timestamp_millis())
        .unwrap();
    assert_eq!(staged.deliveries, 256);
    assert!(ingest_relay_inbound_event(&engine, cloud_event("full", &completed())).await);
    let full = call(json!({"action":"get","alias":"busy"}));
    assert_eq!(full["subscription"]["last_error"], "event_backpressure");
    assert_eq!(full["subscription"]["trigger_count"], 256);
    let list = call(json!({"action":"list"}));
    let item = list["subscriptions"]
        .as_array()
        .unwrap()
        .iter()
        .find(|item| item["alias"] == "busy")
        .unwrap();
    assert_eq!(item["github_push"]["last_error"], "event_backpressure");
    let other = call(json!({"action":"get","alias":"healthy"}));
    assert_eq!(other["recent_events"][0]["external_event_id"], "full");
    assert_eq!(other["delivery_health"]["pending_deliveries"], 1);
    let connection = rusqlite::Connection::open(fixture.path("core.sqlite")).unwrap();
    connection.execute_batch(
        "CREATE TRIGGER fail_diagnostic BEFORE UPDATE OF consecutive_errors ON event_subscriptions
         WHEN OLD.alias = 'busy'
         BEGIN SELECT RAISE(ABORT,'NEVER_ECHO_FIXTURE_DETAIL'); END;"
    ).unwrap();
    assert!(ingest_relay_inbound_event(&engine, cloud_event("another", &completed())).await);
    let result = call(json!({"action":"get","alias":"healthy"}));
    assert_eq!(result["subscription"]["trigger_count"], 2);
    assert_eq!(result["delivery_health"]["pending_deliveries"], 2);
    let still_busy = call(json!({"action":"get","alias":"busy"}));
    assert_eq!(still_busy["subscription"]["trigger_count"], 256);
    assert_eq!(still_busy["subscription"]["consecutive_errors"], 1);
}

#[tokio::test]
async fn real_relay_projection_to_mock_conversation_preserves_failure_without_copying_body() {
    let fixture = Fixture::new();
    let owner = local_owner();
    let engine = isolated_engine_with_routes(
        &fixture,
        json!([{
            "machine_id":"synthetic-dev","host":"codex","surface":"desktop","adapter_id":"codex-local-control",
            "capabilities":{"next_model_boundary":true,"when_idle":true}
        }]),
    );
    let mut request = subscription();
    request["notify_mode"] = json!("instant");
    request["coalesce_ms"] = json!(0);
    let created =
        handle_events_tool(&engine, &engine.config.principals[0], &owner, &request).unwrap();
    let id = created["subscription"]["subscription_id"].as_str().unwrap();
    let ring = RelayRingStore::open(&fixture.path("ring.sqlite"))
        .unwrap()
        .into_shared();
    let secret = "fixture-only-for-event-projection";
    let config =
        CloudRelayPoolConfig::new(NodeAuthConfig::new(secret, "M_demo", "synthetic-dev"), None);
    let peer = RelayPeerConfig {
        machine_id: "fixture-remote".into(),
        peer_id: "M_peer".into(),
        sender_account: "fixture-account".into(),
        relay_key: "fixture-route".into(),
        group_id: "fixture-group".into(),
        route_generation: 1,
        channel: "cloud-relay".into(),
    };
    let options = CloudRelayTransportOptions::new(vec![peer], fixture.path("staging"));
    let relay = CloudRelayTransport::start(config, ring.clone(), options, None)
        .await
        .unwrap();
    let now = chrono::Utc::now().timestamp_millis();
    let mut body = completed();
    body["commit_message"] = json!("DO_NOT_RENDER_COMMIT_TEXT");
    let mut plain = cloud_event("projected", &body).frame["payload"].clone();
    plain["meta"]["sealed_v3"] = json!(true);
    plain["recipients"] = json!(["M_demo"]);
    let mut wire = json!({
        "msg_id":"projected","dedupe_key":"projected-one","from_peer":"webhook:edge",
        "from_machine":"edge","target_entity":"M_demo","origin_kind":"external_event",
        "external_event_id":"incoming-1","created_at_ms":now,"ttl_sec":300,"backfill":false,"drain_handoff":false
    });
    let sealed =
        encrypt_relay_payload(secret, &wire, &serde_json::to_vec(&plain).unwrap(), "auto").unwrap();
    wire.as_object_mut()
        .unwrap()
        .extend(sealed.as_object().unwrap().clone());
    ring.lock().unwrap().put_envelope(&wire, now).unwrap();
    let stop = CancellationToken::new();
    let event = tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            if let Some(event) = relay
                .poll(RelayPollKind::Frames, &stop)
                .await
                .unwrap()
                .pop()
            {
                break event;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    })
    .await
    .unwrap();
    assert!(ingest_relay_inbound_event(&engine, event.clone()).await);
    assert!(ingest_relay_inbound_event(&engine, event.clone()).await);
    let cursor = || {
        ring.lock()
            .unwrap()
            .get_meta_json("core_transport_cursor_synthetic-dev")
            .unwrap()
            .and_then(|record| record["seq"].as_u64())
            .unwrap_or(0)
    };
    assert!(event.seq > 0);
    assert_eq!(cursor(), 0);
    relay.acknowledge(&event).await.unwrap();
    assert_eq!(cursor(), event.seq);
    relay.close().await.unwrap();
    assert_eq!(
        engine
            .lock_store()
            .event_delivery_health(id)
            .unwrap()
            .pending_deliveries,
        1
    );
    let dispatch = async {
        loop {
            dispatch_pending_once(&engine).await;
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    };
    tokio::select! {
        _ = tick_events_once(&engine) => {},
        _ = dispatch => unreachable!(),
    }
    let store = engine.lock_store();
    let accepted = store.list_deliveries(Some(&["accepted"]), 5, None).unwrap();
    assert_eq!(accepted.len(), 1);
    assert_eq!(
        accepted[0]["target_key"],
        comm_core::serve::store::identity_key(&owner).unwrap()
    );
    let message = store
        .get_message(accepted[0]["message_id"].as_str().unwrap())
        .unwrap()
        .unwrap();
    let text = message["envelope"]["text"].as_str().unwrap();
    assert!(text.contains("[EXTERNAL_EVENT provider=github"));
    assert!(text.contains("failure"));
    assert!(!text.contains("DO_NOT_RENDER_COMMIT_TEXT"));
}
