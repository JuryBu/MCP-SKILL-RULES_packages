use crate::{App, lifecycle, local, now, sha, text};
use anyhow::Result;
use base64::{Engine, engine::general_purpose::STANDARD};
use serde_json::{Value, json};

async fn setup() -> Result<(tempfile::TempDir, App)> {
    let root = tempfile::tempdir()?;
    let app = App::open(
        root.path(),
        json!({"logical_ingress_urls":["https://gateway.example.com"],"notify_enabled":false,"dot_unclaimed_timeout_sec":45}),
    )?;
    local::call(&app,"pool_manage",&json!({"action":"add_account","provider":"dot","principal_id":"worker","queue":"sample","models":["test-model"],"scopes":["work","read","subscribe"],"hard_cap":1,"soft_cap":1})).await?;
    Ok((root, app))
}

async fn post(app: &App) -> Result<String> {
    let receipt=local::call(app,"swarm_spawn",&json!({"provider":"dot","model":"test-model","prompt":"核对附件","notify_caller":{"host":"codex","conversation_id":"test-caller"}})).await?;
    Ok(text(&receipt, "task_id")?.to_owned())
}

fn worker(app: &App, method: &str, args: Value) -> Result<Value> {
    lifecycle::call(app, &json!({"principal_id":"worker"}), method, &args, 128)
}

fn change(app: &App, id: &str, mutate: impl FnOnce(&mut Value)) -> Result<()> {
    app.write(|tx| {
        let mut row = tx.require(&format!("task:{id}"))?;
        mutate(&mut row);
        tx.save_task(&row)
    })
}

async fn collect(app: &App, id: &str) -> Result<Value> {
    let reply = local::call(app, "swarm_collect", &json!({"task_ids":[id]})).await?;
    Ok(reply["tasks"][0].clone())
}

fn terminated_once(app: &App, id: &str) -> Result<()> {
    lifecycle::maintain(app)?;
    app.read(|tx| {
        assert!(tx.active_tasks()?.is_empty());
        assert_eq!(tx.scan("notice-due:")?.len(), 1);
        assert_eq!(tx.scan("usage:")?.len(), 1);
        let message = tx.require(&format!("notice:{id}"))?;
        assert_eq!(message["state"], "pending");
        assert_eq!(message["request"]["conversation_id"], "test-caller");
        Ok(())
    })
}

#[tokio::test]
async fn never_claimed_releases_capacity_without_redelivery() -> Result<()> {
    let (_root, app) = setup().await?;
    let id = post(&app).await?;
    let delayed = now() + 60_000;
    change(&app, &id, |task| {
        task["created_at"] = json!(now() - 120_000);
        task["available_at"] = json!(delayed);
        task["defer_notify"] = json!(true);
    })?;
    lifecycle::maintain(&app)?;
    assert_eq!(
        collect(&app, &id).await?["claim_deadline"],
        delayed + 45_000
    );
    change(&app, &id, |task| {
        task["available_at"] = json!(now() - 46_000)
    })?;
    assert!(worker(&app, "claim_task", json!({"task_id":id})).is_err());
    lifecycle::maintain(&app)?;
    let result = collect(&app, &id).await?;
    assert_eq!(result["error"]["code"], "DOT_UNCLAIMED");
    assert_eq!(result["status"], "expired");
    terminated_once(&app, &id)?;
    assert!(worker(&app, "claim_task", json!({"task_id":id})).is_err());
    assert_ne!(post(&app).await?, id);
    Ok(())
}

#[tokio::test]
async fn active_claim_survives_queue_limit_then_silence_preserves_file() -> Result<()> {
    let (_root, app) = setup().await?;
    let id = post(&app).await?;
    let granted = worker(&app, "claim_task", json!({"task_id":id}))?;
    let lease = &granted["lease_token"];
    let content = b"first draft";
    let common = json!({"task_id":id,"lease_token":lease,"rel_path":"draft.txt","file_id":"draft"});
    let mut part = common.clone();
    part["offset"] = json!(0);
    part["data_base64"] = json!(STANDARD.encode(content));
    part["chunk_sha256"] = json!(sha(content));
    worker(&app, "workspace_write_chunk", part)?;
    let mut complete = common;
    complete["total_bytes"] = json!(content.len());
    complete["file_sha256"] = json!(sha(content));
    worker(&app, "workspace_commit_artifact", complete)?;
    change(&app, &id, |task| {
        task["created_at"] = json!(now() - 3_600_000);
        task["lease_expires_at"] = json!(now() + 35_000);
    })?;
    lifecycle::maintain(&app)?;
    assert_eq!(collect(&app, &id).await?["status"], "running");
    for _ in 0..3 {
        change(&app, &id, |task| {
            task["last_reminder_at"] = json!(now() - 31_000)
        })?;
        lifecycle::maintain(&app)?;
    }
    let active = app.read(|tx| tx.require(&format!("task:{id}")))?;
    assert_eq!(active["reminders"], 2);
    assert_eq!(active["partial_present"], true);
    change(&app, &id, |task| {
        task["lease_expires_at"] = json!(now() - 1)
    })?;
    lifecycle::maintain(&app)?;
    let result = collect(&app, &id).await?;
    assert_eq!(result["status"], "expired");
    assert_eq!(result["error"]["code"], "LEASE_EXPIRED_WITH_ARTIFACTS");
    assert_eq!(result["manifest"][0]["sha256"], sha(content));
    assert_eq!(result["manifest"][0]["checksum_verified"], true);
    assert!(
        worker(
            &app,
            "complete_task",
            json!({"task_id":id,"lease_token":lease,"result":"未确认"})
        )
        .is_err()
    );
    terminated_once(&app, &id)?;
    assert_ne!(post(&app).await?, id);
    Ok(())
}

#[tokio::test]
async fn refused_or_blocked_reports_safe_handoff_and_does_not_requeue() -> Result<()> {
    for code in ["WORKER_REFUSED", "WORKER_BLOCKED"] {
        let (_root, app) = setup().await?;
        let id = post(&app).await?;
        let granted = worker(&app, "claim_task", json!({"task_id":id}))?;
        let lease = &granted["lease_token"];
        worker(
            &app,
            "report_progress",
            json!({"task_id":id,"lease_token":lease,"summary":"缺少输入文件，补充后可以继续"}),
        )?;
        let released = worker(
            &app,
            "release_task",
            json!({"task_id":id,"lease_token":lease,"error":{"code":code,"message":"private-error-detail"},"retry":true,"partial_artifacts":[{"note":"原文件已留存"}]}),
        )?;
        let result = collect(&app, &id).await?;
        assert_eq!(result["error"]["code"], code);
        if code == "WORKER_REFUSED" {
            assert_eq!(
                released["task"]["error"],
                json!({"code":"WORKER_REFUSED","reason_code":"WORKER_REFUSED","stage":"worker_release"})
            );
            assert_eq!(result["error"]["reason_code"], "WORKER_REFUSED");
            assert_eq!(result["error"]["stage"], "worker_release");
        }
        assert_eq!(result["progress"], "缺少输入文件，补充后可以继续");
        assert_eq!(
            result["reported_partial_artifacts"][0]["note"],
            "原文件已留存"
        );
        assert!(!result.to_string().contains("private-error-detail"));
        terminated_once(&app, &id)?;
        assert_ne!(post(&app).await?, id);
    }
    Ok(())
}

#[tokio::test]
async fn refusal_in_detail_cannot_requeue_a_transient_outer_code() -> Result<()> {
    let (_root, app) = setup().await?;
    let id = post(&app).await?;
    let grant = worker(&app, "claim_task", json!({"task_id":id}))?;
    let released = worker(
        &app,
        "release_task",
        json!({
            "task_id":id,"lease_token":grant["lease_token"],"retry":true,
            "error":{"code":"MODEL_UNAVAILABLE","reason_code":"WORKER_REFUSED"}
        }),
    )?;
    assert_eq!(released["task"]["internal_phase"], "failed");
    let result = collect(&app, &id).await?;
    let error = &result["error"];
    assert_eq!(error["code"], "WORKER_REFUSED");
    assert_eq!(error["reason_code"], "MODEL_UNAVAILABLE");
    assert_eq!(error["stage"], "worker_release");
    Ok(())
}

#[tokio::test]
async fn worker_release_classifies_permanent_failures_without_requeue() -> Result<()> {
    for (mut cause, code, reason, detail) in [
        (
            json!({"code":"MODEL_NOT_SUPPORTED"}),
            "TASK_FAILED",
            "MODEL_NOT_SUPPORTED",
            "不支持所选模型",
        ),
        (
            json!({"code":"TASK_FAILED","reason_code":"RUNTIME_MISMATCH"}),
            "TASK_FAILED",
            "RUNTIME_MISMATCH",
            "运行设置与请求不一致",
        ),
        (
            json!({"code":"WORKER_BLOCKED","reason_code":"EFFORT_UNSUPPORTED"}),
            "WORKER_BLOCKED",
            "EFFORT_UNSUPPORTED",
            "不支持所选推理强度",
        ),
        (
            json!({"code":"WORKER_REFUSED","reason_code":"EFFORT_UNSUPPORTED"}),
            "WORKER_REFUSED",
            "EFFORT_UNSUPPORTED",
            "不支持所选推理强度",
        ),
        (
            json!({"code":"MODEL_UNAVAILABLE","reason_code":"AUTH_FAILED"}),
            "TASK_FAILED",
            "AUTH_FAILED",
            "身份验证失败",
        ),
        (
            json!({"code":"PARTIAL_DELIVERY"}),
            "TASK_FAILED",
            "PARTIAL_DELIVERY",
            "只完成了部分交付",
        ),
        (
            json!({"code":"TASK_FAILED","reason_code":"PARTIAL_DELIVERY"}),
            "TASK_FAILED",
            "PARTIAL_DELIVERY",
            "只完成了部分交付",
        ),
        (
            json!({"code":"NEEDS_LOCAL_VERIFICATION"}),
            "TASK_FAILED",
            "NEEDS_LOCAL_VERIFICATION",
            "仍需在本机核验",
        ),
        (
            json!({"reason_code":"NEEDS_LOCAL_VERIFICATION"}),
            "TASK_FAILED",
            "NEEDS_LOCAL_VERIFICATION",
            "仍需在本机核验",
        ),
    ] {
        let (_root, app) = setup().await?;
        let id = post(&app).await?;
        let granted = worker(&app, "claim_task", json!({"task_id":id}))?;
        cause["message"] = json!("https://worker-private.invalid/error\u{200b}");
        let released = worker(
            &app,
            "release_task",
            json!({"task_id":id,"lease_token":granted["lease_token"],"retry":true,"error":cause}),
        )?;
        assert_eq!(released["task"]["internal_phase"], "failed");
        assert_eq!(
            released["task"]["error"],
            json!({"code":code,"reason_code":reason,"stage":"worker_release"})
        );
        let result = collect(&app, &id).await?;
        assert_eq!(result["status"], "failed");
        assert_eq!(result["artifact_count"], 0);
        assert_eq!(result["error"]["code"], code);
        assert_eq!(result["error"]["reason_code"], reason);
        assert_eq!(result["error"]["stage"], "worker_release");
        let message = text(&result["error"], "message")?;
        assert!(message.contains(detail));
        assert!(message.ends_with("未提交文件。"));
        assert!(!result.to_string().contains("worker-private"));
        app.read(|tx| {
            assert_eq!(tx.require("acct:worker")?["cooldown_until"], 0);
            let stored = tx.require(&format!("task:{id}"))?;
            assert!(stored["cooldown_until"].is_null());
            assert_eq!(stored["retry_count"].as_u64().unwrap_or_default(), 0);
            Ok(())
        })?;
        terminated_once(&app, &id)?;
        assert!(worker(&app, "claim_task", json!({"task_id":id})).is_err());
    }
    Ok(())
}

#[tokio::test]
async fn worker_release_keeps_transient_retry_policy_and_fixed_reasons() -> Result<()> {
    for reason in [
        "MODEL_UNAVAILABLE",
        "SUBAGENT_START_FAILED",
        "LEASE_EXPIRED",
    ] {
        let (_root, app) = setup().await?;
        let id = post(&app).await?;
        let granted = worker(&app, "claim_task", json!({"task_id":id}))?;
        let queued = worker(
            &app,
            "release_task",
            json!({"task_id":id,"lease_token":granted["lease_token"],"retry":true,"error":{"code":reason}}),
        )?;
        assert_eq!(queued["task"]["internal_phase"], "queued");
        let fresh = worker(&app, "claim_task", json!({"task_id":id}))?;
        worker(
            &app,
            "release_task",
            json!({"task_id":id,"lease_token":fresh["lease_token"],"error":{"reason_code":reason}}),
        )?;
        let result = collect(&app, &id).await?;
        assert_eq!(result["status"], "failed");
        assert_eq!(result["error"]["code"], "TASK_FAILED");
        assert_eq!(result["error"]["reason_code"], reason);
        assert_eq!(result["error"]["stage"], "worker_release");
    }
    Ok(())
}

#[tokio::test]
async fn release_reason_alias_is_exact_bounded_and_does_not_infer_cooldown() -> Result<()> {
    for (cause, expected) in [
        (
            json!({"reason":"PARTIAL_DELIVERY"}),
            json!("PARTIAL_DELIVERY"),
        ),
        (
            json!({"reason":"NEEDS_LOCAL_VERIFICATION"}),
            json!("NEEDS_LOCAL_VERIFICATION"),
        ),
        (
            json!({"reason":"SUBAGENT_START_FAILED"}),
            json!("SUBAGENT_START_FAILED"),
        ),
        (
            json!({"reason":"PLATFORM_TRANSIENT"}),
            json!("PLATFORM_TRANSIENT"),
        ),
        (
            json!({"reason":"AUTH_FAILED","reason_code":"RUNTIME_MISMATCH"}),
            json!("RUNTIME_MISMATCH"),
        ),
        (
            json!({"reason":"AUTH_FAILED","reason_code":"not_public"}),
            Value::Null,
        ),
        (json!({"reason":"AUTH_FAILED not_public"}), Value::Null),
        (json!({"reason":{"detail":"not_public"}}), Value::Null),
    ] {
        let (_dir, app) = setup().await?;
        let id = post(&app).await?;
        let claimed = worker(&app, "claim_task", json!({"task_id":id}))?;
        let response = worker(
            &app,
            "release_task",
            json!({
                "task_id":id,"lease_token":claimed["lease_token"],"error":cause
            }),
        )?;
        assert_eq!(response["task"]["error"]["reason_code"], expected);
        let detail = collect(&app, &id).await?;
        assert_eq!(detail["error"]["reason_code"], expected);
        assert!(!detail.to_string().contains("not_public"));
        let summary = local::call(
            &app,
            "swarm_collect",
            &json!({"task_ids":[id],"view":"compact"}),
        )
        .await?;
        assert_eq!(summary["reason_codes"][0], expected);
        assert!(!summary.to_string().contains("not_public"));
        assert!(
            app.read(|tx| tx.require("acct:worker"))?["cooldown_until"]
                .as_u64()
                .unwrap_or(0)
                == 0
        );
    }
    Ok(())
}

#[tokio::test]
async fn worker_release_unknown_reason_is_not_inferred_from_free_text() -> Result<()> {
    for (submitted, expected) in [
        (false, "执行方已退单，原因不详。未提交文件。"),
        (true, "执行方已退单，已提交的文件可取回。"),
    ] {
        let (_root, app) = setup().await?;
        let id = post(&app).await?;
        let granted = worker(&app, "claim_task", json!({"task_id":id}))?;
        let lease = &granted["lease_token"];
        let content = b"one proof";
        let common =
            json!({"task_id":id,"lease_token":lease,"rel_path":"proof.txt","file_id":"proof"});
        let mut chunk = common.clone();
        chunk["offset"] = json!(0);
        chunk["data_base64"] = json!(STANDARD.encode(content));
        chunk["chunk_sha256"] = json!(sha(content));
        worker(&app, "workspace_write_chunk", chunk)?;
        if submitted {
            let mut commit = common;
            commit["total_bytes"] = json!(content.len());
            commit["file_sha256"] = json!(sha(content));
            worker(&app, "workspace_commit_artifact", commit)?;
        }
        let response = worker(
            &app,
            "release_task",
            json!({
                "task_id":id,"lease_token":lease,
                "error":{
                    "code":"PARTIAL_DELIVERY\u{200b}",
                    "reason_code":"NEEDS_LOCAL_VERIFICATION https://private.invalid/",
                    "message":"PARTIAL_DELIVERY NEEDS_LOCAL_VERIFICATION AUTH_FAILED"
                },
                "partial_artifacts":[{"rel_path":"reported.txt"}]
            }),
        )?;
        assert_eq!(
            response["task"]["error"],
            json!({"code":"TASK_FAILED","stage":"worker_release"})
        );
        let result = collect(&app, &id).await?;
        assert_eq!(result["status"], "failed");
        assert_eq!(result["artifact_count"], u64::from(submitted));
        assert_eq!(
            result["error"],
            json!({"code":"TASK_FAILED","stage":"worker_release","message":expected})
        );
        if submitted {
            assert_eq!(result["manifest"][0]["sha256"], sha(content));
        }
        assert!(!result.to_string().contains("private.invalid"));
    }
    Ok(())
}

#[tokio::test]
async fn platform_transient_dot_release_uses_fixed_cooldown_without_requeueing() -> Result<()> {
    for (cause, remaining_ms) in [
        (json!("PLATFORM_TRANSIENT"), 0_u64),
        (
            json!({"code":"PLATFORM_TRANSIENT","message":"private transient detail"}),
            90_000,
        ),
        (
            json!({"code":"TASK_FAILED","reason_code":"PLATFORM_TRANSIENT"}),
            600_000,
        ),
        (json!({"reason_code":"PLATFORM_TRANSIENT"}), 0),
    ] {
        let (_root, app) = setup().await?;
        let id = post(&app).await?;
        let granted = worker(&app, "claim_task", json!({"task_id":id}))?;
        let at = now();
        app.write(|tx| {
            let mut account = tx.require("acct:worker")?;
            account["cooldown_until"] = json!(at + remaining_ms);
            if remaining_ms > 0 {
                account["cooldown_reason"] = json!("auto_unclaimed_cooldown");
            }
            tx.put("acct:worker", &account)
        })?;
        let released = lifecycle::call_with_clock(
            &app,
            &json!({"principal_id":"worker"}),
            "release_task",
            &json!({
                "task_id":id,"lease_token":granted["lease_token"],"error":cause,
                "retry":true,"delay_seconds":7200,"partial_artifacts":[]
            }),
            128,
            || at,
        )?;
        assert_eq!(released["task"]["internal_phase"], "failed");
        let safe_error = json!({
            "code":"TASK_FAILED","reason_code":"PLATFORM_TRANSIENT","stage":"worker_release"
        });
        assert_eq!(released["task"]["error"], safe_error);
        assert_eq!(
            worker(&app, "get_task", json!({"task_id":id}))?["task"]["error"],
            safe_error
        );
        app.read(|tx| {
            let cutoff = at + remaining_ms.max(240_000);
            let account = tx.require("acct:worker")?;
            let task = tx.require(&format!("task:{id}"))?;
            assert_eq!(account["cooldown_until"], cutoff);
            assert_eq!(task["cooldown_until"], cutoff);
            assert_eq!(task["retry_count"].as_u64().unwrap_or_default(), 0);
            if remaining_ms > 240_000 {
                assert_eq!(account["cooldown_reason"], "auto_unclaimed_cooldown");
            } else {
                assert!(account.get("cooldown_reason").is_none());
            }
            Ok(())
        })?;
        let result = collect(&app, &id).await?;
        assert_eq!(result["error"]["reason_code"], "PLATFORM_TRANSIENT");
        assert!(!result.to_string().contains("private transient detail"));
        terminated_once(&app, &id)?;
        assert!(worker(&app, "claim_task", json!({"task_id":id})).is_err());
    }
    Ok(())
}

#[tokio::test]
async fn platform_transient_release_never_cools_a_task_with_output() -> Result<()> {
    for output in [
        "committed",
        "staged",
        "reported",
        "previously_reported",
        "count_only",
    ] {
        let (_root, app) = setup().await?;
        let id = post(&app).await?;
        let granted = worker(&app, "claim_task", json!({"task_id":id}))?;
        let lease = &granted["lease_token"];
        let mut args = json!({
            "task_id":id,"lease_token":lease,"retry":true,"error":{"code":"PLATFORM_TRANSIENT"}
        });
        match output {
            "committed" | "staged" => {
                let content = b"draft";
                let common = json!({"task_id":id,"lease_token":lease,"rel_path":"draft.txt","file_id":"draft"});
                let mut chunk = common.clone();
                chunk["offset"] = json!(0);
                chunk["data_base64"] = json!(STANDARD.encode(content));
                chunk["chunk_sha256"] = json!(sha(content));
                worker(&app, "workspace_write_chunk", chunk)?;
                if output == "committed" {
                    let mut commit = common;
                    commit["total_bytes"] = json!(content.len());
                    commit["file_sha256"] = json!(sha(content));
                    worker(&app, "workspace_commit_artifact", commit)?;
                }
            }
            "reported" => args["partial_artifacts"] = json!([{"rel_path":"draft.txt"}]),
            "previously_reported" => {
                change(&app, &id, |task| {
                    task["partial_artifacts"] = json!([{"rel_path":"draft.txt"}]);
                })?;
                args["partial_artifacts"] = json!([]);
            }
            "count_only" => change(&app, &id, |task| task["artifact_count"] = json!(1))?,
            _ => unreachable!(),
        }
        let released = worker(&app, "release_task", args)?;
        assert_eq!(released["task"]["internal_phase"], "failed", "{output}");
        assert_eq!(
            released["task"]["error"]["reason_code"],
            "PLATFORM_TRANSIENT"
        );
        app.read(|tx| {
            assert_eq!(tx.require("acct:worker")?["cooldown_until"], 0, "{output}");
            let task = tx.require(&format!("task:{id}"))?;
            assert!(task["cooldown_until"].is_null(), "{output}");
            assert_eq!(task["retry_count"].as_u64().unwrap_or_default(), 0);
            Ok(())
        })?;
    }
    Ok(())
}

#[tokio::test]
async fn platform_transient_requires_an_unambiguous_structured_reason() -> Result<()> {
    for (cause, code, reason) in [
        (
            json!({"code":"AUTH_FAILED","reason_code":"PLATFORM_TRANSIENT"}),
            "TASK_FAILED",
            json!("AUTH_FAILED"),
        ),
        (
            json!({"code":"PLATFORM_TRANSIENT","reason_code":"MODEL_UNAVAILABLE"}),
            "TASK_FAILED",
            json!("MODEL_UNAVAILABLE"),
        ),
        (
            json!({"code":"PLATFORM_TRANSIENT","reason_code":"PARTIAL_DELIVERY"}),
            "TASK_FAILED",
            json!("PARTIAL_DELIVERY"),
        ),
        (
            json!({"code":"NEEDS_LOCAL_VERIFICATION","reason_code":"PLATFORM_TRANSIENT"}),
            "TASK_FAILED",
            json!("NEEDS_LOCAL_VERIFICATION"),
        ),
        (
            json!({"code":"WORKER_REFUSED","reason_code":"PLATFORM_TRANSIENT"}),
            "WORKER_REFUSED",
            json!("PLATFORM_TRANSIENT"),
        ),
        (
            json!({"code":"ARTIFACT_CONFLICT","reason_code":"PLATFORM_TRANSIENT"}),
            "ARTIFACT_CONFLICT",
            Value::Null,
        ),
        (
            json!({"code":"OTHER","reason_code":"PLATFORM_TRANSIENT"}),
            "TASK_FAILED",
            Value::Null,
        ),
        (
            json!({"code":"PLATFORM_TRANSIENT\u{200b}","message":"PLATFORM_TRANSIENT"}),
            "TASK_FAILED",
            Value::Null,
        ),
    ] {
        let (_root, app) = setup().await?;
        let id = post(&app).await?;
        let granted = worker(&app, "claim_task", json!({"task_id":id}))?;
        let retry =
            cause["code"] == "PLATFORM_TRANSIENT" || cause["reason_code"] == "PLATFORM_TRANSIENT";
        let released = worker(
            &app,
            "release_task",
            json!({"task_id":id,"lease_token":granted["lease_token"],"error":cause,"retry":retry}),
        )?;
        assert_eq!(released["task"]["internal_phase"], "failed");
        assert_eq!(released["task"]["error"]["code"], code);
        assert_eq!(released["task"]["error"]["reason_code"], reason);
        app.read(|tx| {
            assert_eq!(tx.require("acct:worker")?["cooldown_until"], 0);
            Ok(())
        })?;
    }
    Ok(())
}

#[test]
fn platform_transient_does_not_cool_dot_samples_or_gemini() -> Result<()> {
    for provider in ["dot", "gemini_web"] {
        let (_root, app) = crate::test_app()?;
        let sample = provider == "dot";
        let at = now();
        let id = if sample {
            "smp_isolated_release"
        } else {
            "gemini-isolated-release"
        };
        let mut task = json!({
            "id":id,"provider":provider,"slot_id":"worker","queue":"sample",
            "internal_phase":if sample {"queued"} else {"send_permitted_unclaimed"},
            "created_at":at,"available_at":at,"revision":1,"message_seq":0,"manifest":[],
            "lease_generation":u64::from(!sample),"claim_token_hint":"hint"
        });
        if sample {
            task["purpose"] = json!("speed_sample");
            task["sample_id"] = json!(id);
            task["sample_group_id"] = json!("release-tests");
            task["sample_kind"] = json!("dot_progress_diff");
            task["sample_role"] = json!("single");
            task["sample_order"] = json!("SL");
            task["target_tokens"] = json!(6000);
            task["model"] = json!("test-model");
        }
        app.write(|tx| {
            tx.put(
                "acct:worker",
                &json!({
                    "principal_id":"worker","queue":"sample","enabled":true,"provider":provider,
                    "cooldown_until":0
                }),
            )?;
            tx.save_task(&task)
        })?;
        let granted = worker(
            &app,
            "claim_task",
            json!({"task_id":id,"claim_token_hint":"hint"}),
        )?;
        let released = worker(
            &app,
            "release_task",
            json!({"task_id":id,"lease_token":granted["lease_token"],"error":"PLATFORM_TRANSIENT","retry":true}),
        )?;
        assert_eq!(released["task"]["internal_phase"], "failed", "{provider}");
        assert_eq!(
            released["task"]["error"]["code"],
            if sample {
                "SAMPLE_FAILED"
            } else {
                "TASK_FAILED"
            }
        );
        if sample {
            assert!(released["task"]["error"].get("reason_code").is_none());
        } else {
            assert_eq!(
                released["task"]["error"]["reason_code"],
                "PLATFORM_TRANSIENT"
            );
        }
        app.read(|tx| {
            assert_eq!(
                tx.require("acct:worker")?["cooldown_until"],
                0,
                "{provider}"
            );
            assert!(tx.active_tasks()?.is_empty());
            if sample {
                assert!(tx.scan("usage:")?.is_empty());
                assert!(tx.scan("notice-due:")?.is_empty());
            }
            Ok(())
        })?;
    }
    Ok(())
}
