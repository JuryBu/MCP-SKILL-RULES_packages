use super::*;
use crate::test_app;

const PRIVATE: &str = "private_leak_tripwire";

fn id(ordinal: u64) -> String {
    format!("task_{ordinal:032x}")
}

fn sample(ordinal: u64, phase: &str) -> Value {
    json!({
        "id": id(ordinal), "internal_phase": phase, "provider":"gemini_web",
        "slot_id":PRIVATE, "queue":PRIVATE, "name":"核对摘要", "prompt":PRIVATE,
        "result":{"body":PRIVATE}, "revision":1, "created_at":17,
        "progress":{"percent":66,"summary":"已读取输入，正在核对结果","detail":PRIVATE},
        "error":{"code":PRIVATE,"detail":PRIVATE},
        "manifest":[{"path":PRIVATE,"sha256":PRIVATE}], "source":{"caller_conversation_id":PRIVATE},
        "runner_id":PRIVATE, "workspace_root":PRIVATE, "token":PRIVATE,
    })
}

fn labels(output: &Value, row: usize, column: usize) -> &Value {
    let index = output["rows"][row][column]
        .as_u64()
        .expect("dictionary key") as usize;
    &output["dictionary"][index]
}

fn ids(output: &Value) -> Vec<String> {
    output["rows"]
        .as_array()
        .expect("anonymous rows")
        .iter()
        .map(|row| row[0].as_str().expect("public task id").to_owned())
        .collect()
}

fn no_private_fields(output: &Value) {
    let body = output.to_string();
    let wire = json!({
        "content":[{"type":"text","text":body}],"structuredContent":output,
    })
    .to_string();
    assert!(!wire.contains(PRIVATE));
    for field in [
        "prompt",
        "result",
        "result_ref",
        "workspace_root",
        "token",
        "rel_path",
    ] {
        assert!(!wire.contains(&format!("\"{field}\"")));
    }
}

#[tokio::test]
async fn recent_and_active_show_only_aligned_dot_delivery_states() -> Result<()> {
    let (_dir, app) = test_app()?;
    app.write(|tx| {
        tx.ensure_slot_alias("dot", "notify")?;
        tx.ensure_slot_alias("gemini_web", PRIVATE)?;
        for ordinal in 1..=4 {
            let mut item = sample(ordinal, "claimed_by_model");
            if ordinal != 2 {
                item["slot_id"] = json!("notify");
                item["provider"] = json!("dot");
            }
            item["message_seq"] = json!(1);
            item["lease_generation"] = json!(1);
            item["steer_lease_generation"] = json!(1);
            item["delivered_steer_seq"] = json!(u64::from(ordinal < 4));
            item["acknowledged_steer_seq"] = json!(u64::from(ordinal == 1));
            item["steers"] = json!([{"message_seq":1,"prompt":PRIVATE}]);
            tx.save_task(&item)?;
        }
        Ok(())
    })?;
    for filter in ["active", "recent"] {
        let page = list(&app, &json!({"status_filter":filter}), 0).await?;
        assert_eq!(ids(&page), [id(4), id(3), id(2), id(1)]);
        assert_eq!(
            page["steer_delivery"],
            json!([{"state":"not_offered"},{"state":"offered_unconfirmed"},null,{"state":"confirmed"}])
        );
        assert_eq!(page["columns"].as_array().unwrap().len(), 13);
        no_private_fields(&page);
    }
    Ok(())
}

#[tokio::test]
async fn active_includes_all_five_phases_and_recent_seek_survives_churn() -> Result<()> {
    let (_temp, app) = test_app()?;
    app.write(|tx| {
        tx.ensure_slot_alias("gemini_web", PRIVATE)?;
        for (ordinal, phase) in [
            (1, "completed"),
            (2, "queued"),
            (3, "lease_reserved"),
            (4, "send_permitted_unclaimed"),
            (5, "claimed_by_model"),
            (6, "unknown_needs_reconcile"),
        ] {
            tx.save_task(&sample(ordinal, phase))?;
        }
        Ok(())
    })?;
    let active = list(&app, &json!({}), 0).await?;
    assert_eq!(active["status_filter"], "active");
    assert_eq!(ids(&active), [id(6), id(5), id(4), id(3), id(2)]);
    assert_eq!(labels(&active, 0, 3), "failed");
    assert_eq!(labels(&active, 0, 4), "unknown_needs_reconcile");
    assert_eq!(labels(&active, 0, 11), "UNKNOWN_NEEDS_RECONCILE");
    assert_eq!(labels(&active, 0, 12), "gemini_slot_1");
    assert_eq!(active["columns"].as_array().expect("columns").len(), 13);
    assert_eq!(active["columns"][0], "task_id");
    assert_eq!(active["rows"][0][1], "核对摘要");
    assert_eq!(active["rows"][0][7], 1);
    assert_eq!(active["rows"][0][10], "发送结果待核，勿重发；阻塞同槽 1 单");
    assert_eq!(active["rows"][1][10], "已读取输入，正在核对结果");
    no_private_fields(&active);
    let projected = snapshot(&app, Filter::Active, None, 1, now(), None)?;
    assert!(projected[0].1.get("prompt").is_none());
    assert!(projected[0].1.get("result").is_none());
    assert!(projected[0].1.get("token").is_none());
    assert!(!projected[0].1.to_string().contains(PRIVATE));

    let recent = list(&app, &json!({"status_filter":"recent","cursor":0}), 0).await?;
    assert_eq!(ids(&recent), [id(6), id(5), id(4), id(3), id(2), id(1)]);
    no_private_fields(&recent);
    assert_eq!(recent["rows"][5][5], 100);
    assert_eq!(labels(&recent, 5, 12), "gemini_slot_1");
    let first = list(&app, &json!({"status_filter":"active","limit":2}), 0).await?;
    assert_eq!(first["next_cursor"], "a:00000000000000000005");

    app.write(|tx| {
        let mut done = tx.require(&format!("task:{}", id(6)))?;
        done["internal_phase"] = json!("failed");
        tx.save_task(&done)?;
        tx.save_task(&sample(7, "queued"))
    })?;
    let next = list(&app, &json!({"cursor":first["next_cursor"],"limit":2}), 0).await?;
    assert_eq!(ids(&next), [id(4), id(3)]);
    no_private_fields(&next);
    let end = list(&app, &json!({"cursor":next["next_cursor"],"limit":2}), 0).await?;
    assert_eq!(ids(&end), [id(2)]);
    assert!(end["next_cursor"].is_null());
    let recent = list(&app, &json!({"status_filter":"recent","limit":2}), 0).await?;
    assert_eq!(recent["next_cursor"], "r:00000000000000000006");
    let older = list(
        &app,
        &json!({
            "status_filter":"recent","cursor":recent["next_cursor"],"limit":2,
        }),
        0,
    )
    .await?;
    assert_eq!(ids(&older), [id(5), id(4)]);
    no_private_fields(&older);
    Ok(())
}

#[tokio::test]
async fn invalid_selectors_waits_and_cursors_do_not_fall_back_to_machine_browse() -> Result<()> {
    let (_temp, app) = test_app()?;
    app.write(|tx| tx.save_task(&sample(1, "completed")))?;
    for input in [
        json!({"iteration_group_id":null}),
        json!({"task_ids":null}),
        json!({"task_ids":[]}),
        json!({"task_ids":[id(1)]}),
        json!({"task_ids":PRIVATE}),
        json!({"selector_typo":PRIVATE}),
        json!({"status_filter":PRIVATE}),
        json!({"status_filter":null}),
        json!({"cursor":"r:00000000000000000001"}),
        json!({"status_filter":"recent","cursor":"a:00000000000000000001"}),
        json!({"cursor":"a:18446744073709551616"}),
        json!({"cursor":"a:00000000000000000000"}),
        json!({"cursor":"a:1"}),
        json!({"cursor":1}),
        json!({"wait_seconds":1}),
        json!({"artifact_cursor":1}),
        json!({"view":"full"}),
        json!({"view":"summary"}),
        json!({"view":"tail"}),
    ] {
        let error = list(&app, &input, 0).await.expect_err("must not list");
        assert!(error.to_string().starts_with("INVALID_ARGUMENT"));
        assert!(!error.to_string().contains(PRIVATE));
    }
    let empty = list(&app, &json!({"view":"compact","verify_checksums":true}), 0).await?;
    assert!(ids(&empty).is_empty());
    assert!(empty["next_cursor"].is_null());
    Ok(())
}

#[tokio::test]
async fn explicit_checks_verify_only_the_returned_page_not_the_lookahead() -> Result<()> {
    let (_temp, app) = test_app()?;
    let mut clean = sample(2, "queued");
    clean["manifest"] = json!([]);
    app.write(|tx| {
        tx.save_task(&sample(1, "queued"))?;
        tx.save_task(&clean)
    })?;
    let mut args = json!({"limit":1,"verify_checksums":true});
    let first = list(&app, &args, 0).await?;
    assert_eq!(ids(&first), [id(2)]);
    args["cursor"] = first["next_cursor"].clone();
    assert!(list(&app, &args, 0).await.is_err());
    args["verify_checksums"] = json!(false);
    assert_eq!(ids(&list(&app, &args, 0).await?), [id(1)]);
    Ok(())
}

#[tokio::test]
async fn active_and_recent_use_only_the_safe_approval_preview() -> Result<()> {
    let (_temp, app) = test_app()?;
    let at = now();
    app.write(|tx| {
        for (ordinal, phase, outcome, kind, generation, deadline) in [
            (1, "claimed_by_model", "waiting_approval", Some("other_confirmation"), 5, at + 120_000),
            (2, "claimed_by_model", "auto_approved", Some("sandbox_run_command"), 5, at + 120_000),
            (3, "claimed_by_model", "clear", None, 5, at + 120_000),
            (4, "claimed_by_model", "waiting_approval", Some("sandbox_run_command"), 4, at + 120_000),
            (5, "claimed_by_model", "waiting_approval", Some("sandbox_run_command"), 5, at),
            (6, "completed", "waiting_approval", Some("sandbox_run_command"), 5, at + 120_000),
        ] {
            let mut task = sample(ordinal, phase);
            task["mode"] = json!("task");
            task["lease_generation"] = json!(5);
            task["lease_expires_at"] = json!(deadline);
            task["progress"]["at"] = json!(at - 2_000);
            task["runner_approval"] = json!({
                "outcome":outcome,"approval_kind":kind,"lease_generation":generation,"at":at - 1_000,
                "detail":PRIVATE,"path":PRIVATE,"url":PRIVATE,"command":PRIVATE,
            });
            tx.save_task(&task)?;
        }
        Ok(())
    })?;
    let envelope = crate::rpc::local_envelope(&json!("列表 \"页\" \\ ".repeat(16)));
    let active = list(&app, &json!({}), envelope).await?;
    let recent = list(&app, &json!({"status_filter":"recent"}), envelope).await?;
    assert!(!ids(&active).contains(&id(6)));
    assert!(ids(&recent).contains(&id(6)));
    for page in [&active, &recent] {
        assert!(crate::rpc::fits_local(page, envelope));
        no_private_fields(page);
        assert!(!page.to_string().contains("runner_approval"));
        assert!(!page.to_string().contains("approval_state"));
        let listed = ids(page);
        for (ordinal, expected) in [
            (1, "等待网页人工确认"),
            (2, "已自动放行云端沙箱运行命令确认"),
            (3, "已读取输入，正在核对结果"),
            (4, "已读取输入，正在核对结果"),
            (5, "已读取输入，正在核对结果"),
        ] {
            let task_id = id(ordinal);
            let row = listed
                .iter()
                .position(|listed_id| listed_id == &task_id)
                .unwrap();
            assert_eq!(page["rows"][row][10], expected);
        }
    }
    let completed = id(6);
    let done = ids(&recent)
        .iter()
        .position(|listed_id| listed_id == &completed)
        .unwrap();
    assert!(recent["rows"][done][10].is_null());
    Ok(())
}

#[tokio::test]
async fn recent_worker_returns_surface_safe_final_hints_without_changing_status() -> Result<()> {
    let (_temp, app) = test_app()?;
    for (ordinal, code, detail, submitted, label, preview) in [
        (
            1,
            json!("TASK_FAILED"),
            json!(PRIVATE),
            true,
            "TASK_FAILED",
            "执行方已退单（末次进度：已读取输入，正在核对结果），已提交的文件可取回。",
        ),
        (
            2,
            json!("TASK_FAILED"),
            json!("PARTIAL_DELIVERY\u{200b}"),
            false,
            "TASK_FAILED",
            "执行方已退单（末次进度：已读取输入，正在核对结果）。未提交文件。",
        ),
        (
            3,
            json!("TASK_FAILED"),
            json!("NEEDS_LOCAL_VERIFICATION"),
            true,
            "TASK_FAILED",
            "执行方退单：仍需在本机核验。可查看已提交产物。",
        ),
        (
            4,
            json!("WORKER_BLOCKED"),
            json!("PARTIAL_DELIVERY"),
            false,
            "WORKER_BLOCKED",
            "执行方遇到阻塞，已退回，未提交文件。",
        ),
        (
            6,
            json!("WORKER_REFUSED"),
            json!("EFFORT_UNSUPPORTED"),
            false,
            "WORKER_REFUSED",
            "执行方退单：执行端不支持所选推理强度。未提交文件。",
        ),
        (
            5,
            json!(429),
            json!("PARTIAL_DELIVERY"),
            false,
            "ACCOUNT_COOLDOWN",
            "已读取输入，正在核对结果",
        ),
    ] {
        let mut task = sample(ordinal, "failed");
        if !submitted {
            task["manifest"] = json!([]);
            task["partial_artifacts"] = json!([{"rel_path":PRIVATE}]);
        }
        task["error"] = json!({
            "code":code, "reason_code":detail, "stage":"worker_release", "message":PRIVATE,
        });
        app.write(|tx| tx.save_task(&task))?;
        let recent = list(&app, &json!({"status_filter":"recent","limit":1}), 0).await?;
        assert_eq!(ids(&recent), [id(ordinal)]);
        assert_eq!(labels(&recent, 0, 3), "failed");
        assert_eq!(recent["rows"][0][7], u64::from(submitted));
        assert_eq!(recent["rows"][0][10], preview);
        assert_eq!(labels(&recent, 0, 11), label);
        no_private_fields(&recent);
        assert!(!recent.to_string().contains('\u{200b}'));
    }
    Ok(())
}

#[tokio::test]
async fn packing_advances_by_the_last_emitted_sequence() -> Result<()> {
    let (_temp, app) = test_app()?;
    for ordinal in 1..=3 {
        app.write(|tx| tx.save_task(&sample(ordinal, "queued")))?;
    }
    let mut envelope = 0;
    let mut too_large = 9600;
    while too_large - envelope > 1 {
        let middle = (envelope + too_large) / 2;
        if list(&app, &json!({}), middle).await.is_ok() {
            envelope = middle;
        } else {
            too_large = middle;
        }
    }
    let first = list(&app, &json!({}), envelope).await?;
    assert_eq!(ids(&first), [id(3)]);
    assert_eq!(first["next_cursor"], "a:00000000000000000003");
    assert!(crate::rpc::fits_local(&first, envelope));
    let second = list(&app, &json!({"cursor":first["next_cursor"]}), envelope).await?;
    assert_eq!(ids(&second), [id(2)]);
    let last = list(&app, &json!({"cursor":second["next_cursor"]}), envelope).await?;
    assert_eq!(ids(&last), [id(1)]);
    assert!(last["next_cursor"].is_null());
    let error = list(&app, &json!({}), 9600).await.expect_err("no row fits");
    assert!(error.to_string().starts_with("COLLECT_RECORD_TOO_LARGE"));
    Ok(())
}
