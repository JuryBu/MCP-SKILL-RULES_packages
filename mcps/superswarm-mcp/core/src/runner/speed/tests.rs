use axum::{
    body::{Body, to_bytes},
    http::{Request, StatusCode},
};
use tower::ServiceExt;

use crate::{sha, test_app};

use super::super::{LeaseRef, Policy, router};
use super::*;

const START: u64 = 1_000_000;
const EXPIRES: u64 = START + 210_000;
const PROBE: &str = "smp_0123456789abcdef";
const RUNNER: &str = "runner-fixture";
const SLOT: &str = "gemini-1";
const OTHER: &str = "gemini-2";
const SECRET: &str = "fixture-only-credential";

struct Fixture {
    app: App,
    _directory: tempfile::TempDir,
    credentials: Credentials,
    policy: Policy,
}

impl Fixture {
    fn new(at: u64, pages: u64) -> Result<Self> {
        let (_directory, app) = test_app()?;
        let fixture = Self {
            app,
            _directory,
            credentials: Credentials {
                runner_id: RUNNER.to_owned(),
                digest: sha(SECRET),
            },
            policy: Policy {
                heartbeat_sec: 5,
                offline_sec: 20,
                lease_sec: 45,
                grace_sec: 240,
                max_pages: pages,
                early_close_verified: true,
            },
        };
        fixture.app.write(|tx| {
            tx.put(
                &format!("device:{RUNNER}"),
                &json!({
                    "hash": fixture.credentials.digest, "slots": [SLOT, OTHER],
                    "machine_role": "training", "enabled": true
                }),
            )?;
            for slot_id in [SLOT, OTHER] {
                tx.put(
                    &format!("acct:{slot_id}"),
                    &json!({
                        "principal_id": slot_id, "provider": "gemini_web", "queue": "fixture",
                        "scopes": ["work"], "enabled": true, "hard_cap": 1,
                        "models": ["4_carbon"], "consecutive_unclaimed": 3
                    }),
                )?;
            }
            tx.put(
                PENDING,
                &json!({
                    "probe_id": PROBE, "sample_id": PROBE, "slot_id": SLOT, "requested_model": "4_carbon",
                    "mode": "task", "prompt_profile": "high_entropy_zh_en_v1", "target_tokens": 3500,
                    "max_duration_sec": 180, "expires_at": at + 210_000, "created_at": at,
                    "sample_group_id": "grp_fixture", "sample_kind": "gemini_cdp_stream",
                    "purpose": "speed_sample", "sample_role": "single", "provider":"gemini_web"
                }),
            )
        })?;
        assert_eq!(fixture.register(at)?, 1);
        Ok(fixture)
    }

    fn register(&self, at: u64) -> Result<u64> {
        self.register_boot("boot", at)
    }

    fn register_boot(&self, boot_id: &str, at: u64) -> Result<u64> {
        self.register_with(boot_id, at, None)
    }

    fn register_with(&self, boot_id: &str, at: u64, capabilities: Option<Value>) -> Result<u64> {
        let mut capabilities = capabilities.unwrap_or_else(|| json!({}));
        capabilities["gemini_task_speed_v1"] = json!(true);
        self.register_raw(boot_id, at, Some(capabilities))
    }

    fn register_raw(&self, boot_id: &str, at: u64, capabilities: Option<Value>) -> Result<u64> {
        let mut request = json!({
            "runner_id": RUNNER, "machine_role": "training", "boot_instance_id": boot_id,
            "protocol_version": "0.2", "max_browser_pages": self.policy.max_pages,
            "slots": [
                {"slot_id": SLOT, "provider": "gemini_web", "state": "ready", "cdp_port": 19230},
                {"slot_id": OTHER, "provider": "gemini_web", "state": "ready", "cdp_port": 19231}
            ]
        });
        if let Some(capabilities) = capabilities {
            request["capabilities"] = capabilities;
        }
        let response = self.app.write(|tx| {
            presence::register(
                tx,
                &self.credentials,
                serde_json::from_value(request)?,
                &self.policy,
                at,
            )
        })?;
        Ok(response["session_gen"].as_u64().unwrap())
    }

    fn prepare_model(&self, model: &str, models: Value, effort: Option<&str>) -> Result<()> {
        self.app.write(|tx| {
            let account_key = format!("acct:{SLOT}");
            let mut account = tx.require(&account_key)?;
            if models.is_null() {
                account.as_object_mut().unwrap().remove("models");
            } else {
                account["models"] = models;
            }
            tx.put(&account_key, &account)?;
            let mut pending = tx.require(PENDING)?;
            pending["requested_model"] = json!(model);
            if let Some(effort) = effort {
                pending["requested_effort"] = json!(effort);
            }
            tx.put(PENDING, &pending)
        })
    }

    fn beat(
        &self,
        session: u64,
        seq: u64,
        at: u64,
        ram: u64,
        pages: u64,
        state: &str,
    ) -> Result<Value> {
        self.app.write(|tx| {
            presence::heartbeat(
                tx,
                &self.credentials,
                serde_json::from_value(json!({
                    "session_gen": session, "heartbeat_seq": seq, "avail_ram_mb": ram,
                    "mem_load_pct": 50, "admit_new_dispatch": true,
                    "counters": {"browser_active_pages": pages}, "active_leases": [],
                    "slots": [{"slot_id": SLOT, "state": state}, {"slot_id": OTHER, "state": "ready"}]
                }))?,
                &self.policy,
                at,
            )
        })
    }

    fn work(&self, task_id: &str, slot_id: &str, task_phase: &str, at: u64) -> Result<()> {
        self.app.write(|tx| {
            tx.save_task(&json!({
                "id": task_id, "provider": "gemini_web", "runner_id": RUNNER, "slot_id": slot_id,
                "mode": "task", "queue": "fixture", "internal_phase": task_phase, "slot_fence_gen": 3,
                "lease_generation": 5, "revision": 1, "message_seq": 0, "steers": [],
                "claimed_at": at - 120_000, "lease_expires_at": at + 180_000
            }))?;
            if task_phase == "claimed_by_model" {
                let mut slot = presence::Slot::load(tx, slot_id)?;
                slot.active_owner_runner_id = Some(RUNNER.to_owned());
                slot.slot_fence_gen = 3;
                slot.holds.push(presence::PageHold {
                    lease: LeaseRef { task_id: task_id.to_owned(), lease_generation: 5 },
                    has_chat_url: true,
                    page_open: false,
                    open_requested: false,
                    release_notice: None,
                    page_sequence: None,
                });
                slot.save(tx, slot_id)?;
            }
            Ok(())
        })
    }

    fn submit(&self, report: &Value, at: u64) -> Result<bool> {
        let request = decode(report)?;
        self.app
            .write(|tx| apply(tx, &self.credentials, &request, at))
    }

    fn expire(&self, at: u64) -> Result<()> {
        self.app.write(|tx| sampling::expire(tx, at))
    }
}

fn example() -> Value {
    json!({
        "session_gen": 1, "probe_id": PROBE, "slot_id": SLOT, "requested_model": "4_carbon",
        "observed_model": "4_carbon", "mode": "task", "prompt_profile": "high_entropy_zh_en_v1",
        "outcome": "completed", "sample_quality": "ok", "skip_or_error_reason": null,
        "t_req_to_think_ms": 1420, "t_req_to_answer_ms": 8350, "t_10_90_ms": 48200,
        "t_total_ms": 62100, "render_lag_ms": 340, "first_chunk_chars": 42, "chunk_count": 118,
        "max_chunk_jump_ratio": 0.06, "ols_r2": 0.991, "answer_chars": 6420, "chars_cjk": 2100,
        "chars_ascii": 4120, "utf8_bytes": 11020, "tokenizer_version": "tok_est_v1", "est_tokens": 2700,
        "steady_cps": 106.556, "steady_est_tps": 44.813, "dup_ngram_ratio": 0.02, "observed_at": START + 62_100
    })
}

mod versions;

fn decode(value: &Value) -> Result<Report> {
    Report::decode(&serde_json::to_vec(value)?)
}

#[test]
fn completed_report_keeps_unobserved_timings_null() -> Result<()> {
    let mut sample = example();
    sample["t_req_to_think_ms"] = Value::Null;
    sample["render_lag_ms"] = Value::Null;
    let metrics = decode(&sample)?.metrics(3500, None);
    assert!(metrics["t_req_to_think_ms"].is_null());
    assert!(metrics["render_lag_ms"].is_null());
    assert_eq!(metrics["sample_quality"], "ok");
    sample["sample_quality"] = json!("bursty");
    assert_eq!(
        decode(&sample)?.metrics(3500, None)["sample_quality"],
        "bursty"
    );
    for key in ["t_req_to_answer_ms", "t_total_ms"] {
        let mut invalid = sample.clone();
        invalid[key] = Value::Null;
        assert!(decode(&invalid).is_err());
    }
    Ok(())
}

#[test]
fn short_output_precedes_bursty_and_accepts_an_unavailable_regression() -> Result<()> {
    for (tokens, target, quality) in [
        (17, 3500, "short_output"),
        (19, 3500, "short_output"),
        (199, 400, "short_output"),
        (200, 400, "bursty"),
        (1224, 3500, "short_output"),
        (1225, 3500, "bursty"),
        (1225, 3501, "bursty"),
    ] {
        let mut sample = example();
        sample["sample_quality"] = json!(quality);
        sample["chunk_count"] = json!(3);
        sample["answer_chars"] = json!(tokens * 4);
        sample["chars_cjk"] = json!(0);
        sample["chars_ascii"] = json!(tokens * 4);
        sample["utf8_bytes"] = json!(tokens * 4);
        sample["est_tokens"] = json!(tokens);
        for key in ["ols_r2", "t_10_90_ms", "steady_cps", "steady_est_tps"] {
            sample[key] = Value::Null;
        }
        assert_eq!(
            decode(&sample)?.metrics(target, None)["sample_quality"],
            quality
        );
        sample["sample_quality"] = json!("bursty");
        assert_eq!(
            decode(&sample)?.metrics(target, None)["sample_quality"],
            quality
        );
    }
    Ok(())
}

#[test]
fn report_requires_every_key_once_even_when_nullable() -> Result<()> {
    let original = example();
    assert_eq!(original.as_object().unwrap().len(), 29);
    decode(&original)?;
    let original_json = original.to_string();
    for (key, value) in original.as_object().unwrap() {
        let mut missing = original.clone();
        missing.as_object_mut().unwrap().remove(key);
        assert!(decode(&missing).is_err(), "missing {key}");
        let duplicate = format!("{{{key:?}:{value},{}", &original_json[1..]);
        assert!(
            Report::decode(duplicate.as_bytes()).is_err(),
            "duplicate {key}"
        );
    }
    for (key, value) in [
        ("extra_text", json!("not allowed")),
        ("observed_model", json!("free_form")),
        ("mode", json!("unsupported")),
        ("prompt_profile", json!("other")),
        ("tokenizer_version", json!("tok_est_v3")),
        ("sample_quality", json!("healthy")),
        ("skip_or_error_reason", json!("429")),
        ("t_total_ms", json!(-1)),
        ("dup_ngram_ratio", json!(1.1)),
        ("answer_chars", Value::Null),
    ] {
        let mut invalid = original.clone();
        invalid[key] = value;
        assert!(decode(&invalid).is_err(), "invalid {key}");
    }
    let mut skipped = original.clone();
    let safe_fields = decode(&original)?.metrics(3500, None);
    for key in safe_fields.as_object().unwrap().keys() {
        if !matches!(key.as_str(), "tokenizer_version" | "observed_at") {
            skipped[key.as_str()] = Value::Null;
        }
    }
    skipped["outcome"] = json!("skipped");
    skipped["sample_quality"] = json!("skipped");
    skipped["skip_or_error_reason"] = json!("slot_not_ready");
    let recorded = decode(&skipped)?.metrics(3500, None);
    assert_eq!(recorded["sample_quality"], "skipped");
    assert!(recorded["steady_est_tps"].is_null());
    Ok(())
}

#[test]
fn recomputes_unicode_estimate_and_classifies_quality_for_health() -> Result<()> {
    let metrics = decode(&example())?.metrics(3500, None);
    assert_eq!(metrics["est_tokens"], 2700);
    assert_eq!(metrics["steady_est_tps"], 44.813);
    assert_eq!(metrics["sample_quality"], "ok");
    for field in [
        "probe_id",
        "slot_id",
        "runner_id",
        "session_gen",
        "requested_model",
        "prompt_profile",
    ] {
        assert!(
            metrics.get(field).is_none(),
            "{field} must not enter metrics"
        );
    }
    for (field, value, expected) in [
        ("ols_r2", json!(0.949), "bursty"),
        ("max_chunk_jump_ratio", json!(0.301), "bursty"),
        ("chunk_count", json!(9), "bursty"),
        ("render_lag_ms", json!(1501), "render_lagged"),
        ("dup_ngram_ratio", json!(0.251), "ok"),
        ("est_tokens", json!(4380), "failed"),
        ("utf8_bytes", json!(10620), "failed"),
        ("observed_model", json!("4_neon"), "failed"),
        ("answer_chars", json!(10), "failed"),
        ("steady_est_tps", json!(0), "failed"),
        ("steady_est_tps", json!(448.13), "failed"),
        ("steady_est_tps", json!(44.814), "failed"),
        ("sample_quality", json!("truncated"), "truncated"),
    ] {
        let mut changed = example();
        changed[field] = value;
        assert_eq!(
            decode(&changed)?.metrics(3500, None)["sample_quality"],
            expected,
            "{field}"
        );
    }
    let mut burst = example();
    burst["sample_quality"] = json!("bursty");
    for field in ["ols_r2", "t_10_90_ms", "steady_est_tps", "steady_cps"] {
        burst[field] = Value::Null;
    }
    assert_eq!(
        decode(&burst)?.metrics(3500, None)["sample_quality"],
        "bursty"
    );
    burst["sample_quality"] = json!("ok");
    assert!(decode(&burst).is_err());
    let mut edges = example();
    edges["ols_r2"] = json!(0.95);
    edges["max_chunk_jump_ratio"] = json!(0.30);
    edges["chunk_count"] = json!(10);
    edges["render_lag_ms"] = json!(1500);
    edges["dup_ngram_ratio"] = json!(0.25);
    let report = decode(&edges)?;
    assert_eq!(report.metrics(7717, None)["sample_quality"], "ok");
    assert_eq!(report.metrics(7718, None)["sample_quality"], "short_output");
    Ok(())
}

#[test]
fn dispatch_translates_only_for_the_receiving_runner_and_preserves_pending() -> Result<()> {
    for (model, models, effort, v2_models, chat_effort, wire_model) in [
        (
            "carbon",
            json!(["4_carbon"]),
            None,
            false,
            false,
            Some("4_carbon"),
        ),
        ("4_neon", json!(["neon"]), None, true, false, Some("neon")),
        (
            "4_carbon",
            json!(["carbon"]),
            Some("high"),
            false,
            true,
            None,
        ),
        (
            "carbon",
            json!(["4_carbon"]),
            Some("medium"),
            true,
            false,
            None,
        ),
        ("helium", json!(["helium"]), None, false, true, None),
        ("helium", json!(["4_hydrogen"]), None, true, true, None),
        ("helium", json!(["helium"]), Some("low"), true, true, None),
        (
            "helium",
            json!(["helium"]),
            None,
            true,
            false,
            Some("helium"),
        ),
        (
            "4_hydrogen",
            json!(["4_hydrogen", "helium"]),
            None,
            true,
            true,
            None,
        ),
        ("carbon", Value::Null, None, true, true, None),
        ("carbon", json!([]), None, true, true, None),
    ] {
        let fixture = Fixture::new(START, 1)?;
        fixture.prepare_model(model, models, effort)?;
        let session = fixture.register_with(
            "capable-boot",
            START,
            Some(json!({"gemini_v2_models":v2_models,"gemini_chat_effort":chat_effort})),
        )?;
        let heartbeat = fixture.beat(session, 1, START + 1, 4608, 0, "ready")?;
        let pending = fixture.app.read(|tx| tx.require(PENDING))?;
        assert_eq!(pending["requested_model"], model);
        assert_eq!(pending["requested_effort"], json!(effort));
        if let Some(wire_model) = wire_model {
            let probe = &heartbeat["speed_probes"][0];
            assert_eq!(probe["requested_model"], wire_model);
            assert_eq!(probe["requested_effort"], json!(effort));
            assert_eq!(probe.get("requested_effort"), Some(&Value::Null));
            assert_eq!(probe["mode"], "task");
            assert_eq!(pending["dispatched_at"], START + 1);
        } else {
            assert!(
                heartbeat.get("speed_probes").is_none(),
                "{model}: {heartbeat}"
            );
            assert!(pending.get("dispatched_at").is_none());
        }
    }
    Ok(())
}

#[test]
fn historical_chat_nullable_effort_preserves_observations() -> Result<()> {
    let mut report = example();
    report["mode"] = json!("chat");
    for field in ["requested_effort", "observed_effort"] {
        for invalid in [json!("HIGH"), json!(""), json!(3)] {
            report[field] = invalid;
            assert!(decode(&report).is_err(), "{field}");
        }
        report[field] = Value::Null;
        decode(&report)?;
        let encoded = format!("{{{field:?}:null,{}", &report.to_string()[1..]);
        assert!(Report::decode(encoded.as_bytes()).is_err(), "{field}");
    }
    for outcome in ["failed", "timeout", "skipped"] {
        report["outcome"] = json!(outcome);
        report["requested_effort"] = json!("high");
        report["observed_effort"] = json!("high");
        let metrics = decode(&report)?.metrics(3500, Some("high"));
        assert_eq!(metrics["observed_effort"], "high");
        assert_ne!(metrics["sample_quality"], "ok");
        report["observed_effort"] = Value::Null;
        decode(&report)?;
        report.as_object_mut().unwrap().remove("observed_effort");
        decode(&report)?;
    }
    Ok(())
}

#[test]
fn task_reports_never_accept_effort_or_close_a_different_mode() -> Result<()> {
    let fixture = Fixture::new(START, 1)?;
    fixture.beat(1, 1, START + 1, SAMPLE_RAM_MB, 0, "ready")?;
    let mut report = example();
    for field in ["requested_effort", "observed_effort"] {
        for value in [json!("low"), json!("high"), json!("")] {
            report[field] = value;
            assert!(decode(&report).is_err());
        }
        report[field] = Value::Null;
    }
    report["mode"] = json!("chat");
    assert!(!fixture.submit(&report, START + 62_100)?);
    report["mode"] = json!("task");
    assert!(fixture.submit(&report, START + 62_101)?);
    assert!(!fixture.submit(&report, START + 62_102)?);
    let record = fixture
        .app
        .read(|tx| tx.require(&format!("sample:{PROBE}")))?;
    assert_eq!(record["mode"], "task");
    assert_eq!(record["model"], "4_carbon");
    assert!(record["observed_effort"].is_null());
    assert_eq!(record["identity_status"], "verified");
    Ok(())
}

#[test]
fn task_speed_capability_is_explicit_and_rechecked_on_reconnect() -> Result<()> {
    for flag in [
        None,
        Some(json!("true")),
        Some(json!(false)),
        Some(json!(1)),
    ] {
        let fixture = Fixture::new(START, 1)?;
        let mut caps = json!({"gemini_speed_v2":true,"gemini_natural_prompt_v3":true});
        if let Some(value) = flag {
            caps["gemini_task_speed_v1"] = value;
        }
        let session = fixture.register_raw("boot", START + 1, Some(caps))?;
        let state = fixture
            .app
            .read(|tx| tx.require(&format!("runner:{RUNNER}")))?;
        assert_eq!(state["gemini_task_speed_v1"], false);
        let reply = fixture.beat(session, 1, START + 2, SAMPLE_RAM_MB, 0, "ready")?;
        assert!(reply.get("speed_probes").is_none());
        let next = fixture.register(START + 3)?;
        let reply = fixture.beat(next, 1, START + 4, SAMPLE_RAM_MB, 0, "ready")?;
        assert_eq!(reply["speed_probes"][0]["mode"], "task");
        assert!(
            fixture
                .beat(next, 2, START + 5, SAMPLE_RAM_MB, 0, "ready")?
                .get("speed_probes")
                .is_none()
        );
    }
    Ok(())
}

#[test]
fn pre_upgrade_chat_cannot_dispatch_or_record_but_close_can_release_the_original_slot() -> Result<()>
{
    let fixture = Fixture::new(START, 1)?;
    fixture.app.write(|tx| {
        let mut old = tx.require(PENDING)?;
        old["mode"] = json!("chat");
        tx.put(PENDING, &old)
    })?;
    let reply = fixture.beat(1, 1, START + 1, SAMPLE_RAM_MB, 0, "ready")?;
    assert!(reply.get("speed_probes").is_none());
    fixture.app.write(|tx| {
        let mut old = tx.require(PENDING)?;
        old["runner_id"] = json!(RUNNER);
        old["dispatched_at"] = json!(START + 2);
        old["session_gen"] = json!(1);
        tx.put(PENDING, &old)
    })?;
    let mut receipt = example();
    receipt["mode"] = json!("chat");
    assert!(!fixture.submit(&receipt, START + 62_100)?);
    assert!(fixture.app.read(|tx| tx.get(PENDING))?.is_some());
    receipt["page_closed_confirmed"] = json!(true);
    assert!(!fixture.submit(&receipt, START + 62_101)?);
    fixture.app.read(|tx| {
        assert!(tx.get(PENDING)?.is_none());
        assert!(tx.scan("sample:")?.is_empty());
        Ok(())
    })
}

#[test]
fn expired_chat_accepts_only_the_original_close_receipt_and_never_creates_a_sample() -> Result<()> {
    let fixture = Fixture::new(START, 1)?;
    fixture.app.write(|tx| {
        let mut old = tx.require(PENDING)?;
        old["mode"] = json!("chat");
        old["dispatched_at"] = json!(START + 1);
        old["runner_id"] = json!(RUNNER);
        old["session_gen"] = json!(1);
        tx.put(PENDING, &old)
    })?;
    fixture.beat(1, 1, EXPIRES - 1, SAMPLE_RAM_MB, 1, "busy")?;
    fixture.expire(EXPIRES)?;
    let mut receipt = example();
    receipt["page_closed_confirmed"] = json!(true);
    assert!(!fixture.submit(&receipt, EXPIRES + 1)?);
    receipt["mode"] = json!("chat");
    receipt["slot_id"] = json!(OTHER);
    assert!(!fixture.submit(&receipt, EXPIRES + 2)?);
    assert!(fixture.app.read(|tx| tx.get(PENDING))?.is_some());
    receipt["slot_id"] = json!(SLOT);
    assert!(!fixture.submit(&receipt, EXPIRES + 3)?);
    fixture.app.read(|tx| {
        assert!(tx.get(PENDING)?.is_none());
        assert!(tx.scan("sample:")?.is_empty());
        Ok(())
    })
}

#[test]
fn historical_hydrogen_receipt_needs_the_original_pending_and_keeps_its_label() -> Result<()> {
    let fixture = Fixture::new(START, 1)?;
    fixture.prepare_model("4_hydrogen", json!(["4_hydrogen"]), None)?;
    fixture.app.write(|tx| {
        let mut pending = tx.require(PENDING)?;
        pending["runner_id"] = json!(RUNNER);
        pending["session_gen"] = json!(1);
        pending["dispatched_at"] = json!(START + 1);
        tx.put(PENDING, &pending)
    })?;
    let mut report = example();
    report["requested_model"] = json!("helium");
    report["observed_model"] = json!("helium");
    assert!(!fixture.submit(&report, START + 62_100)?);
    report["requested_model"] = json!("4_hydrogen");
    report["observed_model"] = json!("4_hydrogen");
    assert!(fixture.submit(&report, START + 62_101)?);
    let record = fixture
        .app
        .read(|tx| tx.require(&format!("sample:{PROBE}")))?;
    assert_eq!(record["model"], "4_hydrogen");
    assert_eq!(record["sample_quality"], "ok");
    assert!(record["requested_effort"].is_null());
    assert!(record["observed_effort"].is_null());
    Ok(())
}

#[test]
fn explicit_probe_can_cool_once_from_late_rate_limit_without_observed_effort() -> Result<()> {
    let fixture = Fixture::new(START, 1)?;
    fixture.prepare_model("neon", json!(["4_neon"]), None)?;
    let session = fixture.register_with(
        "capable-boot",
        START,
        Some(json!({"gemini_v2_models":true,"gemini_chat_effort":true})),
    )?;
    fixture.beat(session, 1, START + 1, 4608, 0, "ready")?;
    fixture.expire(EXPIRES)?;
    let mut report = example();
    report["session_gen"] = json!(session);
    report["requested_model"] = json!("4_neon");
    report["observed_model"] = Value::Null;
    report["outcome"] = json!("failed");
    report["sample_quality"] = json!("failed");
    report["skip_or_error_reason"] = json!("rate_limited");
    assert!(!fixture.submit(&report, EXPIRES + 2)?);
    assert!(!fixture.submit(&report, EXPIRES + 3)?);
    fixture.app.read(|tx| {
        assert!(tx.scan("speed:late:")?.is_empty());
        let record = tx.require(&format!("sample:{PROBE}"))?;
        assert_eq!(record["outcome"], "timeout");
        assert!(record["requested_effort"].is_null());
        assert!(record["observed_effort"].is_null());
        assert_eq!(tx.scan("sample:")?.len(), 1);
        assert_eq!(
            tx.require(&format!("acct:{SLOT}"))?["cooldown_until"],
            EXPIRES + 2 + 300_000
        );
        Ok(())
    })
}

#[test]
fn same_slot_probe_requires_matching_closed_leases_and_spare_capacity() -> Result<()> {
    let fixture = Fixture::new(START, 1)?;
    fixture.work("running", SLOT, "claimed_by_model", START)?;
    let adjust = |hard: u64, end: u64, pending_message: bool| {
        fixture.app.write(|tx| {
            let mut account = tx.require(&format!("acct:{SLOT}"))?;
            account["hard_cap"] = json!(hard);
            tx.put(&format!("acct:{SLOT}"), &account)?;
            let mut task = tx.require("task:running")?;
            task["claimed_at"] = json!(START);
            task["lease_expires_at"] = json!(end);
            task["message_seq"] = json!(u64::from(pending_message));
            task["steers"] = if pending_message {
                json!([{"message_seq":1,"delivery_route":"pending_steers"}])
            } else {
                json!([])
            };
            tx.save_task(&task)
        })
    };
    let beat = |seq: u64, fence: u64, sequence: u64, page: bool| {
        fixture.app.write(|tx| {
            presence::heartbeat(tx, &fixture.credentials, serde_json::from_value(json!({
                "session_gen":1,"heartbeat_seq":seq,"avail_ram_mb":4608,"mem_load_pct":30,
                "admit_new_dispatch":true,"counters":{"browser_active_pages":u64::from(page)},
                "slots":[{"slot_id":SLOT,"state":"ready"},{"slot_id":OTHER,"state":"ready"}],
                "active_leases":[{"task_id":"running","slot_id":SLOT,"lease_generation":5,
                    "slot_fence_gen":fence,"message_seq":sequence,"page_open":page,"has_chat_url":true}]
            }))?, &fixture.policy, START + seq)
        })
    };
    adjust(1, START + 500_000, false)?;
    assert!(beat(1, 3, 0, false)?["speed_probes"].is_null());
    adjust(2, START + 30_000, false)?;
    assert!(beat(2, 3, 0, false)?["speed_probes"].is_null());
    adjust(2, START + 500_000, true)?;
    assert!(beat(3, 3, 0, false)?["speed_probes"].is_null());
    adjust(2, START + 500_000, false)?;
    assert!(beat(4, 2, 0, false)?["speed_probes"].is_null());
    assert!(beat(5, 3, 1, false)?["speed_probes"].is_null());
    assert!(beat(6, 3, 0, true)?["speed_probes"].is_null());
    assert!(fixture.beat(1, 7, START + 7, 4608, 0, "ready")?["speed_probes"].is_null());
    let dispatched = beat(8, 3, 0, false)?;
    assert_eq!(dispatched["speed_probes"][0]["probe_id"], PROBE);
    assert!(beat(9, 3, 0, false)?["speed_probes"].is_null());
    assert!(fixture.submit(&example(), START + 62_100)?);
    fixture.app.read(|tx| {
        assert!(tx.get(PENDING)?.is_none());
        assert_eq!(
            tx.require(&format!("sample:{PROBE}"))?["concurrent_tasks"],
            1
        );
        assert_eq!(phase(&tx.require("task:running")?), "claimed_by_model");
        assert_eq!(presence::Slot::load(tx, SLOT)?.holds.len(), 1);
        Ok(())
    })
}

#[test]
fn queued_dot_work_does_not_block_an_idle_gemini_probe() -> Result<()> {
    let fixture = Fixture::new(START, 1)?;
    fixture.app.write(|tx| {
        tx.save_task(&json!({
            "id":"queued_dot","provider":"dot","slot_id":"dot_slot_1","queue":"fixture",
            "internal_phase":"queued","revision":1,"lease_generation":0,"created_at":START
        }))?;
        Ok(())
    })?;
    let response = fixture.beat(1, 1, START + 1, 4608, 0, "ready")?;
    assert_eq!(response["speed_probes"][0]["slot_id"], SLOT);
    Ok(())
}

#[test]
fn dispatch_defers_for_business_and_never_replays_across_sessions() -> Result<()> {
    let fixture = Fixture::new(START, 1)?;
    fixture.work("queued", OTHER, "queued", START)?;
    assert!(fixture.beat(1, 1, START + 1, 4608, 0, "ready")?["speed_probes"].is_null());
    fixture.work("queued", OTHER, "cancelled", START)?;
    for (seq, ram, pages, state) in [
        (2, 4607, 0, "ready"),
        (3, 4608, 1, "ready"),
        (4, 4608, 0, "busy"),
    ] {
        assert!(fixture.beat(1, seq, START + seq, ram, pages, state)?["speed_probes"].is_null());
    }
    let probes = fixture.beat(1, 5, START + 5, 4608, 0, "ready")?["speed_probes"].clone();
    assert_eq!(
        probes,
        json!([{
            "probe_id": PROBE, "slot_id": SLOT, "requested_model": "4_carbon", "mode": "task", "requested_effort": null,
            "prompt_profile": "high_entropy_zh_en_v1", "target_tokens": 3500,
            "max_duration_sec": 180, "expires_at": START + 210_000, "diagnostics_v2": true,
            "short_turn_verify_supported": true
        }])
    );
    let pending = fixture.app.read(|tx| tx.require(PENDING))?;
    assert_eq!(pending["runner_id"], RUNNER);
    assert_eq!(pending["session_gen"], 1);
    assert_eq!(pending["dispatched_at"], START + 5);
    assert!(fixture.beat(1, 5, START + 6, 4608, 0, "ready")?["speed_probes"].is_null());
    assert!(fixture.beat(1, 6, START + 7, 4608, 0, "ready")?["speed_probes"].is_null());
    assert_eq!(fixture.register(START + 8)?, 2);
    assert!(fixture.beat(2, 1, START + 9, 4608, 0, "ready")?["speed_probes"].is_null());
    assert!(!fixture.submit(&example(), START + 10)?);
    assert_eq!(fixture.app.read(|tx| tx.require(PENDING))?, pending);
    let mut current = example();
    current["session_gen"] = json!(2);
    assert!(fixture.submit(&current, START + 62_100)?);
    assert!(!fixture.submit(&current, START + 62_101)?);
    assert_eq!(fixture.app.read(|tx| tx.scan("sample:"))?.len(), 1);
    Ok(())
}

#[test]
fn unconfirmed_close_blocks_home_slot_across_reconnect() -> Result<()> {
    let fixture = Fixture::new(START, 1)?;
    fixture.beat(1, 1, START + 1, 4608, 0, "ready")?;
    let mut report = example();
    report["page_closed_confirmed"] = json!(false);
    assert!(fixture.submit(&report, START + 62_100)?);
    assert!(!fixture.submit(&report, START + 62_101)?);
    assert_eq!(fixture.register(START + 62_102)?, 2);
    fixture.beat(2, 1, START + 62_103, 4608, 0, "busy")?;
    fixture.app.read(|tx| {
        assert!(reservation(tx)?.unwrap().matches_slot(SLOT));
        let record = tx.require(&format!("sample:{PROBE}"))?;
        assert_eq!(record["retry_eligible"], false);
        assert_eq!(record["released"], false);
        assert_eq!(record["terminal_reason"], "page_close_unconfirmed");
        Ok(())
    })?;
    fixture.beat(2, 2, START + 62_104, 4608, 0, "ready")?;
    fixture.expire(EXPIRES + 10)?;
    assert!(fixture.app.read(|tx| reservation(tx))?.is_some());
    report["page_closed_confirmed"] = json!(true);
    assert!(!fixture.submit(&report, EXPIRES + 12)?);
    report["session_gen"] = json!(2);
    report["slot_id"] = json!(OTHER);
    assert!(!fixture.submit(&report, EXPIRES + 13)?);
    assert!(fixture.app.read(|tx| reservation(tx))?.is_some());
    report["slot_id"] = json!(SLOT);
    assert!(!fixture.submit(&report, EXPIRES + 14)?);
    assert!(!fixture.submit(&report, EXPIRES + 15)?);
    assert_eq!(fixture.app.read(|tx| tx.scan("sample:"))?.len(), 1);
    assert!(fixture.app.read(|tx| reservation(tx))?.is_none());
    Ok(())
}

#[test]
fn new_boot_frees_unconfirmed_reservation_without_rewriting_the_attempt() -> Result<()> {
    let fixture = Fixture::new(START, 1)?;
    fixture.beat(1, 1, START + 1, 4608, 0, "ready")?;
    let mut report = example();
    report["page_closed_confirmed"] = json!(false);
    assert!(fixture.submit(&report, START + 62_100)?);
    let saved = fixture.app.read(|tx| tx.scan("sample:"))?;
    assert_eq!(saved.len(), 1);
    assert_eq!(fixture.register_boot("new-boot", START + 62_101)?, 2);
    assert!(fixture.app.read(|tx| reservation(tx))?.is_none());
    report["page_closed_confirmed"] = json!(true);
    report["session_gen"] = json!(2);
    assert!(!fixture.submit(&report, START + 62_102)?);
    assert_eq!(fixture.app.read(|tx| tx.scan("sample:"))?, saved);
    Ok(())
}

#[test]
fn close_quarantine_has_a_deadline_even_if_busy_or_from_a_legacy_ledger() -> Result<()> {
    for legacy in [false, true] {
        let fixture = Fixture::new(START, 1)?;
        fixture.beat(1, 1, START + 1, 4608, 0, "ready")?;
        let mut report = example();
        report["page_closed_confirmed"] = json!(false);
        let sent = START + 62_100;
        assert!(fixture.submit(&report, sent)?);
        let until = fixture.app.write(|tx| {
            let mut held = tx.require(PENDING)?;
            assert_eq!(held["expires_at"], sent + 900_000);
            if legacy {
                held.as_object_mut().unwrap().remove("close_pending_at");
                held["expires_at"] = json!(u64::MAX);
                tx.put(PENDING, &held)?;
                Ok(held["dispatched_at"].as_u64().unwrap() + 900_000)
            } else {
                Ok(sent + 900_000)
            }
        })?;
        fixture.beat(1, 2, until - 2, 4608, 1, "busy")?;
        fixture.expire(until - 1)?;
        assert!(fixture.app.read(|tx| reservation(tx))?.is_some());
        fixture.expire(until)?;
        assert!(fixture.app.read(|tx| reservation(tx))?.is_none());
        assert!(!fixture.submit(&report, until + 1)?);
        assert_eq!(fixture.app.read(|tx| tx.scan("sample:"))?.len(), 1);
        assert!(
            fixture
                .app
                .read(|tx| tx.scan("speed:retryable"))?
                .is_empty()
        );
    }
    Ok(())
}

#[test]
fn approvals_have_priority_and_respect_the_sampling_slot_and_page() -> Result<()> {
    let fixture = Fixture::new(START, 2)?;
    fixture.work("other-approval", OTHER, "claimed_by_model", START)?;
    let first = fixture.beat(1, 1, START + 1, 4608, 0, "ready")?;
    assert_eq!(first["approval_probes"][0]["slot_id"], OTHER);
    assert!(first["speed_probes"].is_null());
    let second = fixture.beat(1, 2, START + 2, 4608, 0, "ready")?;
    assert!(second["approval_probes"].is_null());
    assert!(second["speed_probes"].is_null());

    let fixture = Fixture::new(START, 1)?;
    assert_eq!(
        fixture.beat(1, 1, START + 1, 4608, 0, "ready")?["speed_probes"][0]["probe_id"],
        PROBE
    );
    fixture.work("other-approval", OTHER, "claimed_by_model", START)?;
    assert!(fixture.beat(1, 2, START + 2, 4608, 0, "ready")?["approval_probes"].is_null());

    let fixture = Fixture::new(START, 2)?;
    assert_eq!(
        fixture.beat(1, 1, START + 1, 4608, 0, "ready")?["speed_probes"][0]["probe_id"],
        PROBE
    );
    fixture.work("same-slot-approval", SLOT, "claimed_by_model", START)?;
    assert!(fixture.beat(1, 2, START + 2, 4608, 0, "ready")?["approval_probes"].is_null());
    Ok(())
}

#[test]
fn only_current_pending_can_apply_and_rate_limit_does_not_replay() -> Result<()> {
    let fixture = Fixture::new(START, 1)?;
    assert!(!fixture.submit(&example(), START + 1)?);
    fixture.beat(1, 1, START + 2, 4608, 0, "ready")?;
    let mut report = example();
    report["outcome"] = json!("failed");
    report["sample_quality"] = json!("failed");
    report["skip_or_error_reason"] = json!("rate_limited");
    report["requested_model"] = json!("4_neon");
    assert!(!fixture.submit(&report, START + 63_000)?);
    report["requested_model"] = json!("4_carbon");
    assert!(fixture.submit(&report, START + 64_000)?);
    assert!(!fixture.submit(&report, START + 65_000)?);
    fixture.app.read(|tx| {
        assert!(tx.get(PENDING)?.is_none());
        assert_eq!(tx.scan("sample:")?.len(), 1);
        assert!(tx.scan("usage:")?.is_empty());
        let account = tx.require(&format!("acct:{SLOT}"))?;
        assert_eq!(account["consecutive_unclaimed"], 3);
        assert_eq!(account["cooldown_until"], START + 364_000);
        Ok(())
    })?;
    let expired = Fixture::new(START, 1)?;
    expired.beat(1, 1, START + 2, 4608, 0, "ready")?;
    expired.beat(1, 2, EXPIRES - 1, 4608, 1, "busy")?;
    assert!(!expired.submit(&example(), START + 210_000)?);
    assert!(!expired.submit(&report, START + 210_000)?);
    assert!(!expired.submit(&report, START + 211_000)?);
    expired.beat(1, 3, START + 212_000, 4608, 1, "ready")?;
    expired.app.read(|tx| {
        assert_eq!(tx.require(PENDING)?["timed_out"], true);
        let rows = tx.scan("sample:")?;
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].1["outcome"], "timeout");
        let account = tx.require(&format!("acct:{SLOT}"))?;
        assert_eq!(account["cooldown_until"], START + 510_000);
        Ok(())
    })?;
    expired.beat(1, 4, START + 213_000, 4608, 0, "ready")?;
    assert!(expired.app.read(|tx| tx.get(PENDING))?.is_some());
    expired.beat(1, 5, START + 214_000, 4608, 1, "busy")?;
    expired.beat(1, 6, START + 215_000, 4608, 0, "ready")?;
    assert!(expired.app.read(|tx| tx.get(PENDING))?.is_some());
    expired.beat(1, 7, START + 216_000, 4608, 0, "ready")?;
    assert!(expired.app.read(|tx| tx.get(PENDING))?.is_none());
    Ok(())
}

#[test]
fn only_reports_with_diagnostics_require_a_close_field() -> Result<()> {
    for diagnostic in [false, true] {
        let fixture = Fixture::new(START, 1)?;
        fixture.beat(1, 1, START + 1, 4608, 0, "ready")?;
        let mut report = example();
        if diagnostic {
            report["prompt_version"] = json!(2);
        }
        assert!(fixture.submit(&report, START + 62_100)?);
        assert_eq!(
            fixture.app.read(|tx| reservation(tx))?.is_some(),
            diagnostic
        );
        if diagnostic {
            report["page_closed_confirmed"] = json!(true);
            assert!(!fixture.submit(&report, START + 62_101)?);
            assert!(fixture.app.read(|tx| reservation(tx))?.is_none());
        }
    }
    Ok(())
}

#[test]
fn offline_at_expiry_releases_slot_without_losing_same_session_late_rate_limit() -> Result<()> {
    let fixture = Fixture::new(START, 1)?;
    fixture.beat(1, 1, START + 1, 4608, 0, "ready")?;
    fixture.expire(EXPIRES - 1)?;
    assert!(fixture.app.read(|tx| tx.get(PENDING))?.is_some());
    fixture.expire(EXPIRES)?;
    fixture.expire(EXPIRES + 1)?;
    fixture.app.read(|tx| {
        assert!(reservation(tx)?.is_none());
        assert!(tx.get(PENDING)?.is_none());
        assert_eq!(tx.scan("speed:late:")?.len(), 1);
        assert_eq!(tx.scan("sample:")?.len(), 1);
        Ok(())
    })?;

    let mut report = example();
    report["outcome"] = json!("failed");
    report["sample_quality"] = json!("failed");
    report["skip_or_error_reason"] = json!("rate_limited");
    assert!(!fixture.submit(&report, EXPIRES + 2)?);
    assert!(!fixture.submit(&report, EXPIRES + 3)?);
    fixture.app.read(|tx| {
        assert!(tx.scan("speed:late:")?.is_empty());
        assert_eq!(tx.scan("sample:")?.len(), 1);
        assert_eq!(
            tx.require(&format!("acct:{SLOT}"))?["cooldown_until"],
            EXPIRES + 2 + 300_000
        );
        Ok(())
    })
}

#[test]
fn timed_out_live_page_survives_same_boot_registration_but_not_disconnect() -> Result<()> {
    let fixture = Fixture::new(START, 1)?;
    fixture.beat(1, 1, START + 1, 4608, 0, "ready")?;
    assert_eq!(fixture.register(EXPIRES - 2)?, 2);
    fixture.beat(2, 1, EXPIRES - 1, 4608, 1, "busy")?;
    fixture.expire(EXPIRES)?;
    fixture.beat(2, 2, EXPIRES + 1, 4608, 1, "ready")?;
    let offline_at = EXPIRES + 1 + fixture.policy.offline_sec * 1000;
    fixture.expire(offline_at - 1)?;
    fixture.app.read(|tx| {
        assert_eq!(tx.require(PENDING)?["timed_out"], true);
        let runner = Runner::load(tx, RUNNER)?.unwrap();
        assert!(reservation(tx)?.unwrap().reserves_page(&runner));
        Ok(())
    })?;
    fixture.expire(offline_at)?;
    fixture.app.read(|tx| {
        assert!(tx.get(PENDING)?.is_none());
        assert_eq!(tx.scan("sample:")?.len(), 1);
        Ok(())
    })
}

#[test]
fn a_new_boot_resets_the_page_count_and_settles_the_probe_once() -> Result<()> {
    for boot_at in [EXPIRES - 1, EXPIRES + 1] {
        let fixture = Fixture::new(START, 1)?;
        fixture.beat(1, 1, START + 1, 4608, 0, "ready")?;
        fixture.beat(1, 2, EXPIRES - 2, 4608, 1, "busy")?;
        if boot_at > EXPIRES {
            fixture.expire(EXPIRES)?;
            assert!(fixture.app.read(|tx| tx.get(PENDING))?.is_some());
        }
        assert_eq!(fixture.register_boot("new-boot", boot_at)?, 2);
        fixture.expire(EXPIRES.max(boot_at))?;
        let mut late = example();
        late["outcome"] = json!("failed");
        late["sample_quality"] = json!("failed");
        late["skip_or_error_reason"] = json!("rate_limited");
        assert!(!fixture.submit(&late, EXPIRES + 2)?);
        late["session_gen"] = json!(2);
        assert!(!fixture.submit(&late, EXPIRES + 3)?);
        fixture.app.read(|tx| {
            let runner = Runner::load(tx, RUNNER)?.unwrap();
            assert_eq!(runner.counters.browser_active_pages, 0);
            assert!(tx.get(PENDING)?.is_none());
            assert_eq!(tx.scan("sample:")?.len(), 1);
            let record = tx.require(&format!("sample:{PROBE}"))?;
            assert_eq!(
                record["skip_or_error_reason"],
                if boot_at > EXPIRES {
                    "probe_expired"
                } else {
                    "runner_restarted"
                }
            );
            assert!(tx.require(&format!("acct:{SLOT}"))?["cooldown_until"].is_null());
            Ok(())
        })?;
        fixture.work("business-after-reboot", SLOT, "claimed_by_model", EXPIRES)?;
        let heartbeat = fixture.beat(2, 1, EXPIRES + 4, 4608, 0, "ready")?;
        assert_eq!(heartbeat["approval_probes"][0]["slot_id"], SLOT);
    }
    Ok(())
}

#[test]
fn does_not_start_a_probe_without_time_for_the_page_and_teardown() -> Result<()> {
    let fixture = Fixture::new(START, 1)?;
    let result = fixture.beat(1, 1, START + 26_000, 4608, 0, "ready")?;
    assert!(result["speed_probes"].is_null());
    fixture.app.write(|tx| {
        sampling::expire(tx, START + 210_000)?;
        assert!(tx.get(PENDING)?.is_none());
        assert!(tx.scan("speed:late:")?.is_empty());
        Ok(())
    })
}

#[tokio::test]
async fn route_checks_bearer_and_exactly_one_matching_reference() -> Result<()> {
    let at = now();
    let fixture = Fixture::new(at, 1)?;
    fixture.beat(1, 1, at, 4608, 0, "ready")?;
    let service = router().with_state(fixture.app.clone());
    let mut report = example();
    report["observed_at"] = json!(at);
    for (credential, references, expected, applied) in [
        ("wrong-fixture", vec![PROBE], StatusCode::UNAUTHORIZED, None),
        (SECRET, vec![], StatusCode::BAD_REQUEST, None),
        (SECRET, vec!["smp_abcdef"], StatusCode::BAD_REQUEST, None),
        (SECRET, vec![PROBE, PROBE], StatusCode::BAD_REQUEST, None),
        (SECRET, vec![PROBE], StatusCode::OK, Some(true)),
        (SECRET, vec![PROBE], StatusCode::OK, Some(false)),
    ] {
        let mut request = Request::post("/runner/v1/sample_report")
            .header(header::AUTHORIZATION, format!("Bearer {credential}"))
            .header(header::CONTENT_TYPE, "application/json")
            .header("x-runner-id", RUNNER);
        for reference in references {
            request = request.header("x-sample-ref", reference);
        }
        let response = service
            .clone()
            .oneshot(request.body(Body::from(report.to_string()))?)
            .await?;
        assert_eq!(response.status(), expected);
        if let Some(applied) = applied {
            let body: Value = serde_json::from_slice(&to_bytes(response.into_body(), 4096).await?)?;
            assert_eq!(body, json!({"ok": true, "applied": applied}));
        }
    }
    Ok(())
}
