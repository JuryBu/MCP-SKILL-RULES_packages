use super::*;
use crate::{App, test_app};
use std::cmp::Reverse;

fn snapshot(app: &App, period: &str, page: usize, provider: &str, stamp: u64) -> Result<Value> {
    app.read(|tx| {
        report(
            tx,
            period,
            page,
            provider,
            stamp,
            &Default::default(),
            &BTreeSet::new(),
        )
    })
}

#[test]
fn totals_keep_estimates_separate_from_missing_measurements() -> Result<()> {
    let (_directory, app) = test_app()?;
    let empty = snapshot(&app, "all", 0, "all", 0)?;
    assert_eq!(
        empty,
        json!({
            "total": 0, "page": 0, "pages": 0, "completed": 0, "failed": 0, "artifacts": null,
            "estimated_tokens": null, "measured_tasks": 0, "active_seconds": null,
            "timed_tasks": 0, "bytes_in": null, "bytes_out": null, "token_floor": null,
            "gemini_models": [], "rows": []
        })
    );
    app.write(|tx| {
        tx.put(
            "usage:estimated",
            &json!({
                "provider": "dot", "status": "completed", "created_at": 1_500, "completed_at": 5_000,
                "wall_duration_ms": 3_500, "claimed_duration_ms": 2_500, "active_agent_seconds": 2.5,
                "artifact_count": 0, "estimated_cloud_tokens": { "value": 8 },
                "gateway_visible_bytes_in": 20, "gateway_visible_bytes_out": 12,
                "gateway_visible_tokens_floor": 3, "provider_quota_observation": "unknown",
                "requested_runtime": { "model": "gpt-6.2-sol", "effort": "max", "subagent_count": 2 }
            }),
        )?;
        tx.put(
            "usage:unmeasured",
            &json!({
                "provider": "gemini_web", "status": "failed", "completed_at": 6_000,
                "artifact_count": 2, "estimated_cloud_tokens": {"value": null},
                "provider_quota_observation": {"remaining": 0, "limit": 2, "free_text": "夹具私密附注"},
                "verified_runtime": {"model": "4_neon", "subagent_count": 0}
            }),
        )
    })?;
    let combined = snapshot(&app, "all", 0, "all", 0)?;
    assert_eq!(combined["total"], 2);
    assert_eq!(combined["completed"], 1);
    assert_eq!(combined["failed"], 1);
    assert_eq!(combined["artifacts"], 2);
    assert_eq!(combined["estimated_tokens"], 8);
    assert_eq!(combined["measured_tasks"], 1);
    assert_eq!(combined["active_seconds"], 2.5);
    assert_eq!(combined["timed_tasks"], 1);
    assert_eq!(combined["bytes_in"], 20);
    assert_eq!(combined["bytes_out"], 12);
    assert_eq!(combined["token_floor"], 3);
    assert_eq!(combined["rows"][0]["model"], "4_neon");
    assert_eq!(combined["rows"][0]["subagent_count"], 0);
    assert_eq!(
        combined["rows"][0]["quota"],
        json!({
            "remaining": 0, "limit": 2, "observed_at": null, "reset_at": null
        })
    );
    assert_eq!(
        combined["rows"][1],
        json!({
            "id": &sha("estimated")[..10], "provider": "dot", "status": "completed", "account": null,
            "created_at": 1_500, "completed_at": 5_000, "duration_ms": 3_500, "claimed_ms": 2_500,
            "active_seconds": 2.5, "retries": null, "artifact_bytes": null, "mode": null,
            "claimed_at": null, "cooldown_until": null, "requested_count": 2,
            "requested_mode": null, "estimate_method": null, "reported_partial": 0,
            "model": null, "effort": null, "requested_model": "gpt-6.2-sol", "requested_effort": "max",
            "subagent_count": null, "artifacts": 0, "estimated_tokens": 8, "bytes_in": 20,
            "bytes_out": 12, "token_floor": 3, "quota": null, "reason": "正常完成"
        })
    );
    let unknown = snapshot(&app, "all", 0, "gemini_web", 0)?;
    assert_eq!(unknown["total"], 1);
    assert_eq!(unknown["measured_tasks"], 0);
    for name in [
        "estimated_tokens",
        "active_seconds",
        "bytes_in",
        "bytes_out",
    ] {
        assert_eq!(unknown[name], Value::Null);
    }
    for name in [
        "duration_ms",
        "claimed_ms",
        "estimated_tokens",
        "token_floor",
        "bytes_in",
        "bytes_out",
    ] {
        assert_eq!(unknown["rows"][0][name], Value::Null);
    }
    Ok(())
}

#[test]
fn gemini_model_totals_cover_all_pages_and_keep_unknown_separate_from_zero() -> Result<()> {
    let (_directory, app) = test_app()?;
    app.write(|tx| {
        for index in 0..35 {
            let model = match index {
                0..=30 => json!("4_carbon"),
                31 => json!("4_neon"),
                32 => json!("4_hydrogen"),
                33 => Value::Null,
                _ => json!("unapproved-model-fixture"),
            };
            let measured = (index < 33).then_some(u64::from(index != 32));
            tx.put(
                &format!("usage:aggregate_{index:02}"),
                &json!({
                    "provider": "gemini_web", "status": "completed", "completed_at": index,
                    "estimated_cloud_tokens": {"value": measured, "method": "estimated_v1"},
                    "gateway_visible_tokens_floor": measured,
                    "claimed_duration_ms": measured,
                    "requested_runtime": {"model": "4_carbon"},
                    "verified_runtime": {"model": model},
                }),
            )?;
        }
        Ok(())
    })?;
    let first = snapshot(&app, "all", 0, "gemini_web", 0)?;
    let second = snapshot(&app, "all", 1, "gemini_web", 0)?;
    assert_eq!(first["total"], 35);
    assert_eq!(first["measured_tasks"], 33);
    assert_eq!(first["estimated_tokens"], 32);
    assert_eq!(first["active_seconds"], 0.032);
    assert_eq!(second["gemini_models"], first["gemini_models"]);
    let models = first["gemini_models"].as_array().context("model totals")?;
    assert_eq!(models.len(), 4);
    assert_eq!(models[0]["model"], Value::Null);
    assert_eq!(models[0]["total"], 2);
    assert!(models[0]["estimated_tokens"].is_null());
    assert_eq!(models[1]["model"], "4_hydrogen");
    assert_eq!(models[1]["measured_tasks"], 1);
    assert_eq!(models[1]["estimated_tokens"], 0);
    assert_eq!(models[1]["active_seconds"], 0.0);
    assert_eq!(models[2]["model"], "carbon");
    assert_eq!(models[2]["total"], 31);
    assert_eq!(models[3]["model"], "neon");
    assert!(!first.to_string().contains("unapproved-model-fixture"));
    let status = crate::local::pool_status(&app)?;
    assert_eq!(
        status["usage"]["gemini_web"]["gateway_visible_tokens_floor"],
        32
    );
    assert_eq!(status["usage"]["gemini_web"]["estimated_cloud_tokens"], 32);
    assert!(status["usage"]["dot"]["gateway_visible_tokens_floor"].is_null());
    Ok(())
}

#[test]
fn orders_all_pages_by_completion_then_key_even_with_ties() -> Result<()> {
    let (_directory, app) = test_app()?;
    let mut expected = Vec::new();
    app.write(|tx| {
        for index in 0..107 {
            let id = format!("fixture_{index:03}");
            let stamp = 1_800_000_000_000_u64 + (index % 11) * 15_721;
            tx.put(
                &format!("usage:{id}"),
                &json!({"provider": "dot", "status": "completed", "completed_at": stamp}),
            )?;
            expected.push((Reverse(stamp), id));
        }
        Ok(())
    })?;
    expected.sort_unstable();
    for page in 0..=6 {
        let value = snapshot(&app, "all", page, "dot", 0)?;
        let rows = value["rows"].as_array().context("战绩行为空")?;
        assert_eq!(value["total"], 107);
        assert_eq!(value["pages"], 6);
        assert_eq!(value["page"], page);
        let wanted: Vec<_> = expected.iter().skip(page * 20).take(20).collect();
        assert_eq!(rows.len(), wanted.len());
        for (record, (Reverse(stamp), id)) in rows.iter().zip(wanted) {
            assert_eq!(record["completed_at"], *stamp);
            assert_eq!(record["id"], &sha(id)[..10]);
        }
    }
    assert_eq!(
        snapshot(&app, "all", usize::MAX, "all", 0)?["rows"],
        json!([])
    );
    Ok(())
}

#[test]
fn retains_only_static_labels_and_anonymizes_identifiers() -> Result<()> {
    let (_directory, app) = test_app()?;
    let task_id = "fixture_private_order";
    app.write(|tx| {
        tx.put(
            &format!("usage:{task_id}"),
            &json!({
                "provider": "dot", "status": "failed", "completed_at": 1,
                "task_id": task_id, "slot_id": "fixture_private_account", "event_id": "fixture_private_event",
                "verified_runtime": {"model": "gpt-6.2-sol.fixture.invalid", "effort": "fixture_private_effort"},
                "requested_runtime": {"model": "fixture private label", "effort": "high"},
                "provider_quota_observation": {"remaining": "fixture_private_quota"},
                "estimated_cloud_tokens": {"method": "fixture_private_method", "value": null}
            }),
        )?;
        tx.put(
            &format!("task:{task_id}"),
            &json!({
                "id": task_id, "internal_phase": "failed", "lease_token": "fixture_private_credential",
                "partial_artifacts": [{"note": "fixture_private_draft"}],
                "prompt": "fixture_private_prompt", "workspace": "C:/fixture_private_path",
                "error": {"code": "WORKER_REFUSED", "message": "fixture_private_error"}
            }),
        )?;
        tx.put(
            "usage:fixture_unknown_error",
            &json!({"provider": "dot", "status": "failed", "completed_at": 2}),
        )?;
        tx.put(
            "task:fixture_unknown_error",
            &json!({"internal_phase": "failed", "error": "fixture_private_bare_error"}),
        )
    })?;
    let result = snapshot(&app, "all", 0, "all", 0)?;
    assert_eq!(result["rows"][0]["reason"], "执行失败");
    let record = &result["rows"][1];
    assert_eq!(record["id"], &sha(task_id)[..10]);
    assert_eq!(record["reason"], "执行方拒绝任务");
    assert_eq!(record["requested_effort"], "high");
    for name in ["model", "effort", "requested_model", "quota"] {
        assert_eq!(record[name], Value::Null);
    }
    let serialized = result.to_string();
    assert_eq!(record["reported_partial"], 1);
    assert!(record["artifacts"].is_null());
    assert!(!serialized.contains("fixture"));
    assert!(!serialized.contains("WORKER_REFUSED"));
    assert!(!serialized.contains("C:/"));
    Ok(())
}

fn local_stamp(year: i32, month: u32, day: u32, hour: u32) -> u64 {
    Local
        .with_ymd_and_hms(year, month, day, hour, 0, 0)
        .earliest()
        .expect("测试日期须存在")
        .timestamp_millis() as u64
}

#[test]
fn filters_by_local_completion_day_monday_week_and_month() -> Result<()> {
    let (_directory, app) = test_app()?;
    let month_start = local_stamp(2026, 12, 1, 0);
    let monday = local_stamp(2026, 12, 7, 0);
    let day_start = local_stamp(2026, 12, 9, 0);
    let next_day = local_stamp(2026, 12, 10, 0);
    let next_week = local_stamp(2026, 12, 14, 0);
    let next_month = local_stamp(2027, 1, 1, 0);
    app.write(|tx| {
        for (index, stamp) in [
            month_start - 1,
            month_start,
            monday - 1,
            monday,
            day_start - 1,
            day_start,
            next_day - 1,
            next_day,
            next_week - 1,
            next_week,
            next_month - 1,
            next_month,
        ]
        .into_iter()
        .enumerate()
        {
            tx.put(
                &format!("usage:fixture_{index:02}"),
                &json!({
                    "provider": "dot", "status": "completed", "created_at": month_start - 10_000,
                    "completed_at": stamp
                }),
            )?;
        }
        Ok(())
    })?;
    let now = local_stamp(2026, 12, 9, 12);
    for (period, expected) in [
        ("day", vec![next_day - 1, day_start]),
        (
            "week",
            vec![
                next_week - 1,
                next_day,
                next_day - 1,
                day_start,
                day_start - 1,
                monday,
            ],
        ),
        (
            "month",
            vec![
                next_month - 1,
                next_week,
                next_week - 1,
                next_day,
                next_day - 1,
                day_start,
                day_start - 1,
                monday,
                monday - 1,
                month_start,
            ],
        ),
    ] {
        let view = snapshot(&app, period, 0, "all", now)?;
        let actual: Vec<_> = view["rows"]
            .as_array()
            .context("战绩行为空")?
            .iter()
            .filter_map(|entry| entry["completed_at"].as_u64())
            .collect();
        assert_eq!(actual, expected);
    }
    Ok(())
}
