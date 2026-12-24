use super::*;
use crate::{sampling::decision, test_app};

const START: u64 = 1_000_000;
const FINISH: u64 = START + 120_000;

fn original() -> Value {
    json!({
        "purpose":"speed_sample","provider":"gemini_web","sample_kind":"gemini_cdp_stream",
        "mode":"task","prompt_profile":"natural_prose_zh_v1","target_tokens":1500,
        "requested_model":"neon","requested_effort":null,"sample_group_id":"grp_first",
        "created_at":START,"dispatched_at":START+1,"short_turn_verify_supported":true,
        "concurrent_tasks":4,"max_duration_sec":240
    })
}

fn short() -> Value {
    json!({
        "provider":"gemini_web","model":"neon","mode":"task","requested_effort":null,
        "observed_model":"neon","observed_effort":null,"prompt_version":3,
        "outcome":"completed","sample_quality":"short_output","target_tokens":1500,
        "short_answer_class":"unclassified_short","nonce_matched":false,"answer_chars":24,
        "short_turn_verified":true,"text_regressed":false,"dispatch_stage":"stopped_settled",
        "stop_check_state":"stopped_confirmed","page_closed_confirmed":true,
        "finish_basis":"toolbar","skip_or_error_reason":null
    })
}

#[test]
fn ticket_window_is_half_open_and_rejections_do_not_spend_the_ticket() -> Result<()> {
    let (_dir, app) = test_app()?;
    let source = original();
    let mut record = short();
    app.write(|tx| decision::conclude(tx, &source, &mut record, FINISH))?;
    assert_eq!(record["retry_eligible"], true);
    assert_eq!(record["experience_valid"], false);
    assert_eq!(record["baseline_eligible"], false);
    let claim = |time| app.write(|tx| consume(tx, "grp_first", &source, time));
    for (elapsed, seconds) in [(0, 60), (1, 60), (59_999, 1)] {
        let error = claim(FINISH + elapsed)
            .unwrap_err()
            .downcast::<Cooldown>()?;
        assert_eq!(error.retry_after_sec, seconds);
    }
    claim(FINISH + 60_000)?;
    assert!(claim(FINISH + 60_001).is_err());
    Ok(())
}

#[test]
fn original_deadline_caps_every_retry_and_requires_a_usable_window() -> Result<()> {
    let (_dir, app) = test_app()?;
    let source = original();
    let expires = START + WINDOW_MS;
    app.write(|tx| {
        for finished in [START - 1, expires - COOLDOWN_MS, expires, expires + 1] {
            assert!(!issue(tx, &source, &short(), finished, true)?);
        }
        assert!(tx.get(TICKETS)?.is_none());
        assert!(issue(tx, &source, &short(), FINISH, true)?);
        for time in [expires, expires + 1] {
            assert!(consume(tx, "grp_first", &source, time).is_err());
        }
        consume(tx, "grp_first", &source, expires - 1)
    })
}

#[test]
fn chat_tickets_and_streak_do_not_cross_the_mode_boundary() -> Result<()> {
    let (_dir, app) = test_app()?;
    let source = original();
    app.write(|tx| {
        let tickets = json!({"grp_first":{
            "provider":"gemini_web","model":"neon","effort":null,"kind":"gemini_cdp_stream",
            "target":1500,"max_duration_sec":240,"expires_at":START+WINDOW_MS,
            "not_before_at":FINISH + COOLDOWN_MS
        }});
        for key in ["speed:retryable", "speed:retryable:v2"] {
            tx.put(key, &tickets)?;
            assert!(consume(tx, "grp_first", &source, FINISH + COOLDOWN_MS).is_err());
            assert_eq!(tx.require(key)?, tickets);
        }
        tx.put("speed:gemini:unknown_short_streak", &json!(2))?;
        let row = decide(tx, &source, short())?;
        assert_eq!(row["retry_eligible"], true);
        let mut chat = source.clone();
        chat["mode"] = json!("chat");
        assert!(consume(tx, "grp_first", &chat, FINISH + COOLDOWN_MS).is_err());
        consume(tx, "grp_first", &source, FINISH + COOLDOWN_MS)?;
        assert_eq!(tx.require("speed:gemini:unknown_short_streak")?, 2);
        Ok(())
    })
}

fn decide(tx: &mut Tx<'_>, source: &Value, mut record: Value) -> Result<Value> {
    decision::conclude(tx, source, &mut record, FINISH)?;
    Ok(record)
}

#[test]
fn regression_matrix_never_promotes_unknown_short_to_valid_or_loosens_other_kinds() -> Result<()> {
    let (_dir, app) = test_app()?;
    app.write(|tx| {
        for (key, value) in [
            ("purpose", json!("business")),
            ("provider", json!("dot")),
            ("provider", Value::Null),
            ("sample_kind", json!("dot_result_long")),
            ("mode", json!("chat")),
            ("requested_effort", json!("high")),
            ("prompt_profile", json!("custom")),
            ("target_tokens", json!(1499)),
            ("short_turn_verify_supported", json!(false)),
            ("dispatched_at", Value::Null),
            ("retry_of_group_id", json!("grp_parent")),
        ] {
            reset(tx)?;
            let mut source = original();
            source[key] = value;
            let row = decide(tx, &source, short())?;
            assert_eq!(row["retry_eligible"], false, "{key}");
        }
        for (key, value) in [
            ("outcome", json!("failed")),
            ("prompt_version", json!(1)),
            ("prompt_version", json!(2)),
            ("observed_model", json!("helium")),
            ("observed_model", Value::Null),
            ("observed_effort", json!("high")),
            ("requested_effort", json!("low")),
            ("mode", json!("chat")),
            ("short_answer_class", json!("policy_refusal")),
            ("short_answer_class", json!("auth_required")),
            ("short_answer_class", json!("rate_limited")),
            ("short_answer_class", json!("none")),
            ("skip_or_error_reason", json!("network_error")),
            ("skip_or_error_reason", json!("rate_limited")),
            ("skip_or_error_reason", json!("auth_required")),
            ("sample_quality", json!("truncated")),
            ("sample_quality", json!("low_entropy")),
            ("sample_quality", json!("dom_throttled")),
            ("sample_quality", json!("timing_inconsistent")),
            ("nonce_matched", json!(true)),
            ("nonce_matched", Value::Null),
            ("answer_chars", json!(0)),
            ("answer_chars", json!(161)),
            ("answer_chars", Value::Null),
            ("short_turn_verified", json!(false)),
            ("short_turn_verified", Value::Null),
            ("text_regressed", json!(true)),
            ("text_regressed", Value::Null),
            ("dispatch_stage", json!("send_uncertain")),
            ("stop_check_state", json!("still_generating")),
            ("stop_check_state", json!("probe_timeout_unknown")),
            ("page_closed_confirmed", json!(false)),
            ("page_closed_confirmed", Value::Null),
            ("finish_basis", json!("truncated")),
            ("finish_basis", json!("unknown")),
            ("pair_pending", json!(true)),
        ] {
            reset(tx)?;
            let mut record = short();
            record[key] = value;
            let row = decide(tx, &original(), record)?;
            assert_eq!(row["retry_eligible"], false, "{key}");
            assert_eq!(row["experience_valid"], false, "{key}");
        }
        assert!(tx.get(TICKETS)?.is_none());
        for (length, basis) in [
            (1, "toolbar"),
            (160, "stop_and_stable"),
            (24, "network_and_stable"),
        ] {
            reset(tx)?;
            let mut record = short();
            record["answer_chars"] = json!(length);
            record["finish_basis"] = json!(basis);
            let row = decide(tx, &original(), record)?;
            assert_eq!(row["terminal_reason"], "unclassified_short");
            assert_eq!(row["retry_eligible"], true);
            assert_eq!(row["experience_valid"], false);
            assert_eq!(row["baseline_eligible"], false);
        }
        Ok(())
    })
}

fn success() -> Value {
    let mut record = short();
    record["short_answer_class"] = json!("none");
    record["nonce_matched"] = json!(true);
    record["short_turn_verified"] = json!(false);
    record["sample_quality"] = json!("ok");
    record["answer_chars"] = json!(2000);
    record["steady_est_tps"] = json!(101.0);
    record
}

#[test]
fn streak_survives_reopen_distinguishes_retries_and_cancels_unspent_short_tickets() -> Result<()> {
    let (dir, app) = test_app()?;
    let mut child = original();
    child["sample_group_id"] = json!("grp_child");
    child["retry_of_group_id"] = json!("grp_first");
    app.write(|tx| {
        let row = decide(tx, &original(), short())?;
        assert_eq!(row["retry_eligible"], true);
        Ok(())
    })?;
    drop(app);
    let app = crate::App::open(
        dir.path(),
        json!({"logical_ingress_urls":["https://gateway.example.com"]}),
    )?;
    app.write(|tx| {
        assert_eq!(tx.require(SHORT_STREAK)?, 1);
        let mut second = original();
        second["sample_group_id"] = json!("grp_other");
        second["requested_model"] = json!("carbon");
        let mut other = short();
        other["model"] = json!("carbon");
        other["observed_model"] = json!("carbon");
        let row = decide(tx, &second, other)?;
        assert_eq!(row["retry_eligible"], false);
        assert_eq!(
            row["retry_suppressed_reason"],
            "consecutive_unclassified_short"
        );
        assert!(consume(tx, "grp_first", &original(), FINISH + COOLDOWN_MS).is_err());
        assert_eq!(decide(tx, &second, success())?["experience_valid"], true);
        assert!(tx.get(SHORT_STREAK)?.is_none());
        assert!(consume(tx, "grp_first", &original(), FINISH + COOLDOWN_MS).is_err());
        let mut fresh = original();
        fresh["sample_group_id"] = json!("grp_fresh");
        assert_eq!(decide(tx, &fresh, short())?["retry_eligible"], true);
        consume(tx, "grp_fresh", &fresh, FINISH + COOLDOWN_MS)?;
        child["retry_of_group_id"] = json!("grp_fresh");
        let retry = decide(tx, &child, short())?;
        assert_eq!(retry["retry_eligible"], false);
        assert!(retry["retry_suppressed_reason"].is_null());
        assert_eq!(tx.require(SHORT_STREAK)?, 1);
        assert_eq!(decide(tx, &child, success())?["experience_valid"], true);
        assert!(tx.get(SHORT_STREAK)?.is_none());
        Ok(())
    })
}

#[test]
fn missing_capture_counts_as_incident_but_not_a_ticket_and_dot_does_not_clear_it() -> Result<()> {
    let (_dir, app) = test_app()?;
    app.write(|tx| {
        let mut missing = short();
        missing
            .as_object_mut()
            .unwrap()
            .remove("short_turn_verified");
        assert_eq!(decide(tx, &original(), missing)?["retry_eligible"], false);
        let mut dot = success();
        dot["provider"] = json!("dot");
        dot["marginal_tps"] = json!(35.0);
        dot["prompt_version"] = json!(3);
        decide(tx, &original(), dot)?;
        assert_eq!(tx.require(SHORT_STREAK)?, 1);
        let mut next = original();
        next["sample_group_id"] = json!("grp_second");
        assert_eq!(decide(tx, &next, short())?["retry_eligible"], false);
        assert_eq!(tx.require(SHORT_STREAK)?, 2);
        Ok(())
    })
}
