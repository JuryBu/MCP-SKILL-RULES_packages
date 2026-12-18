use super::*;
use serde_json::json;

const SLOT: &str = "usage-fixture-slot";
const RUNNER: &str = "usage-fixture-runner";
const QUEUE: &str = "usage-fixture-queue";

async fn json_reply(response: Response) -> Result<Value> {
    let status = response.status();
    let body = to_bytes(response.into_body(), 65_536).await?;
    ensure!(status == StatusCode::OK, "fixture reply {status}: {body:?}");
    Ok(serde_json::from_slice(&body)?)
}

struct RunnerFixture {
    router: Router,
    credential: String,
    generation: Value,
}

impl RunnerFixture {
    async fn start(app: &App) -> Result<Self> {
        local::call(
            app,
            "pool_manage",
            &json!({
                "action": "add_account", "principal_id": SLOT, "provider": "gemini_web",
                "queue": QUEUE, "scopes": ["read", "work"], "soft_cap": 3, "hard_cap": 3,
            }),
        )
        .await?;
        let pairing = local::call(
            app,
            "pool_manage",
            &json!({"action":"pair_runner","runner_id":RUNNER,"machine_role":"training","slots":[SLOT]}),
        )
        .await?;
        let mut fixture = Self {
            router: crate::runner::router().with_state(app.clone()),
            credential: text(&pairing, "runner_token")?.to_owned(),
            generation: Value::Null,
        };
        let registration = fixture
            .post(
                "register",
                json!({
                    "runner_id": RUNNER, "protocol_version": "0.2", "machine_role": "training",
                    "boot_instance_id": "usage-fixture-boot", "max_browser_pages": 1, "capabilities": {},
                    "slots": [{"slot_id":SLOT,"provider":"gemini_web","cdp_port":19230,"state":"ready"}],
                }),
            )
            .await?;
        assert_eq!(registration["early_close_verified"], true);
        fixture.generation = registration["session_gen"].clone();
        Ok(fixture)
    }

    async fn post(&self, path: &str, body: Value) -> Result<Value> {
        let request = Request::post(format!("/runner/v1/{path}"))
            .header(header::CONTENT_TYPE, "application/json")
            .header(header::AUTHORIZATION, format!("Bearer {}", self.credential))
            .header("x-runner-id", RUNNER)
            .body(Body::from(body.to_string()))?;
        json_reply(self.router.clone().oneshot(request).await?).await
    }

    async fn beat(&self, seq: u64, leases: Vec<Value>) -> Result<Value> {
        let pages = leases
            .iter()
            .filter(|lease| lease["page_open"] == true)
            .count();
        self.post(
            "heartbeat",
            json!({
                "session_gen": self.generation, "heartbeat_seq": seq,
                "avail_ram_mb": 4096, "mem_load_pct": 55, "admit_new_dispatch": true,
                "counters": {"browser_active_pages": pages},
                "slots": [{"slot_id":SLOT,"state": if pages > 0 {"busy"} else {"ready"}}],
                "active_leases": leases,
            }),
        )
        .await
    }

    async fn pull(&self, request_id: &str) -> Result<Value> {
        let reply = self
            .post(
                "pull_lease",
                json!({"runner_id":RUNNER,"session_gen":self.generation,"request_id":request_id,"wait_seconds":0}),
            )
            .await?;
        Ok(reply["lease"].clone())
    }

    async fn begin(&self, lease: &Value, operation: &Value) -> Result<()> {
        let permit = self
            .post(
                "begin_send",
                json!({
                    "runner_id":RUNNER, "session_gen":self.generation, "slot_id":SLOT,
                    "slot_fence_gen":lease["slot_fence_gen"], "task_id":lease["task_id"],
                    "lease_generation":lease["lease_generation"],"message_seq":lease["message_seq"],
                    "op_id":operation,
                }),
            )
            .await?;
        assert_eq!(permit["permit_granted"], true, "{permit}");
        Ok(())
    }
}

fn page_report(lease: &Value, open: bool) -> Value {
    json!({
        "task_id":lease["task_id"],"lease_generation":lease["lease_generation"],
        "slot_id":SLOT,"slot_fence_gen":lease["slot_fence_gen"],"page_open":open,"has_chat_url":true,
    })
}

fn worker(app: &App, method: &str, args: &Value) -> Result<Value> {
    crate::lifecycle::call(
        app,
        &json!({"principal_id": SLOT}),
        method,
        args,
        serde_json::to_vec(args)?.len() as u64,
    )
}

fn claim_args(lease: &Value) -> Value {
    json!({"task_id":lease["task_id"],"claim_token_hint":lease["claim_token_hint"]})
}

async fn panel_snapshot(panel: &Router, cookie: &str, proof: &str, path: &str) -> Result<Value> {
    let call = request(path, cookie, HOST, ORIGIN, proof, String::new())?;
    json_reply(panel.clone().oneshot(call).await?).await
}

#[tokio::test]
async fn panel_distinguishes_expired_deliverables_from_drafts_and_unclaimed_tasks() -> Result<()> {
    let (_directory, app) = crate::test_app()?;
    let stamp = now();
    let cases = [
        (
            "fixture-new",
            "LEASE_EXPIRED_WITH_ARTIFACTS",
            1,
            "租约到期（已有成品可取回）",
        ),
        (
            "fixture-old",
            "LEASE_EXPIRED",
            1,
            "租约到期（已有成品可取回）",
        ),
        ("fixture-draft-only", "LEASE_EXPIRED", 0, "领取后超时"),
        ("fixture-unclaimed", "DOT_UNCLAIMED", 0, "等待领取超时"),
    ];
    app.write(|tx| {
        for (id, code, count, _) in cases {
            let manifest = vec![json!({"rel_path": "fixture-private-deliverable.txt"}); count];
            tx.put(
                &format!("task:{id}"),
                &json!({
                    "internal_phase": "expired", "manifest": manifest,
                    "error": {"code": code, "message": "fixture-private-error"},
                    "partial_artifacts": [{"rel_path": "fixture-private-draft.txt"}],
                }),
            )?;
            tx.put(
                &format!("usage:{id}"),
                &json!({"status":"expired","provider":"dot","completed_at":stamp,"artifact_count":count}),
            )?;
        }
        Ok(())
    })?;
    let key = token();
    let proof = crate::uid("");
    let panel = router(app, 18912, &key);
    let code = issue(&signing_key(&key), stamp / 1000)?;
    let unlock = panel
        .clone()
        .oneshot(request("/ui/unlock", "", HOST, ORIGIN, &proof, code)?)
        .await?;
    assert_eq!(unlock.status(), StatusCode::NO_CONTENT);
    let cookie = unlock.headers()[header::SET_COOKIE]
        .to_str()?
        .split(';')
        .next()
        .context("cookie")?;
    let snapshot = panel_snapshot(&panel, cookie, &proof, DATA).await?;
    let rows = snapshot["history"]["rows"]
        .as_array()
        .context("panel history rows")?;
    assert_eq!(rows.len(), cases.len());
    for (id, _, count, reason) in cases {
        let alias = crate::sha(id);
        let row = rows
            .iter()
            .find(|row| row["id"] == &alias[..10])
            .context("panel record")?;
        assert_eq!(row["status"], "expired");
        assert_eq!(row["reason"], reason);
        assert_eq!(row["artifacts"], count as u64);
    }
    assert!(!snapshot.to_string().contains("fixture-private"));
    Ok(())
}

fn measured_size(frames: &[&Value]) -> Result<u64> {
    frames.iter().try_fold(0, |total, frame| {
        Ok(total + serde_json::to_vec(frame)?.len() as u64)
    })
}

#[tokio::test]
async fn early_closed_tasks_are_counted_once_across_worker_calls_and_panel() -> Result<()> {
    let directory = tempfile::tempdir()?;
    let app = App::open(
        directory.path(),
        json!({
            "early_close_verified": true, "logical_ingress_urls": ["https://gateway.example.com"],
        }),
    )?;
    let runner = RunnerFixture::start(&app).await?;
    runner.beat(1, vec![]).await?;
    let key = token();
    let proof = crate::uid("");
    let panel = router(app.clone(), 18912, &key);
    let code = issue(&signing_key(&key), now() / 1000)?;
    let unlock = panel
        .clone()
        .oneshot(request("/ui/unlock", "", HOST, ORIGIN, &proof, code)?)
        .await?;
    assert_eq!(unlock.status(), StatusCode::NO_CONTENT);
    let cookie = unlock.headers()[header::SET_COOKIE]
        .to_str()?
        .split(';')
        .next()
        .context("cookie")?;

    let mut spawned = Vec::new();
    for model in ["4_carbon", "4_neon", "carbon"] {
        spawned.push(
            local::call(
                &app,
                "swarm_spawn",
                &json!({
                    "provider":"gemini_web","mode":"task","model":model,"prompt":"用量回归夹具",
                }),
            )
            .await?,
        );
    }
    let created_base = now() - 1000;
    app.write(|tx| {
        for (index, entry) in spawned.iter().enumerate() {
            let mut task = tx.require(&format!("task:{}", text(entry, "task_id")?))?;
            task["created_at"] = json!(created_base + index as u64);
            tx.save_task(&task)?;
        }
        Ok(())
    })?;
    let first = runner.pull("usage-first").await?;
    assert_eq!(first["task_id"], spawned[0]["task_id"]);
    runner.begin(&first, &json!("usage-first-op")).await?;
    let first_claim_args = claim_args(&first);
    let first_claim = worker(&app, "claim_task", &first_claim_args)?;
    let claimed_at = first_claim["task"]["claimed_at"]
        .as_u64()
        .context("first claim stamp")?;
    let early = runner.beat(2, vec![page_report(&first, true)]).await?;
    assert_eq!(
        early["release_pages"][0]["reason"],
        "early_close_after_claim"
    );
    runner.beat(3, vec![page_report(&first, false)]).await?;

    let second = runner.pull("usage-second").await?;
    assert_eq!(second["task_id"], spawned[1]["task_id"]);
    assert_eq!(second["slot_id"], first["slot_id"]);
    runner.begin(&second, &json!("usage-second-op")).await?;
    let second_claim = worker(&app, "claim_task", &claim_args(&second))?;
    runner
        .beat(
            4,
            vec![page_report(&first, false), page_report(&second, true)],
        )
        .await?;
    runner
        .beat(
            5,
            vec![page_report(&first, false), page_report(&second, false)],
        )
        .await?;

    let live_path = "/ui/snapshot?period=all&provider=gemini_web&page=0&live=true";
    let active = panel_snapshot(&panel, cookie, &proof, live_path).await?;
    let gemini = &active["providers"]["gemini_web"];
    assert_eq!(gemini["held_units"], 3);
    assert_eq!(gemini["cloud_in_flight"], 2);
    assert_eq!(gemini["queued"], 1);
    assert_eq!(gemini["browser_active_pages"], 0);
    assert_eq!(active["active"].as_array().map(Vec::len), Some(3));
    assert!(active.get("history").is_none());
    let before_terminal = panel_snapshot(&panel, cookie, &proof, DATA).await?;
    assert_eq!(before_terminal["history"]["total"], 0);
    assert!(before_terminal["history"]["active_seconds"].is_null());
    let status = local::call(&app, "pool_status", &json!({})).await?;
    let usage = &status["usage"]["gemini_web"];
    assert_eq!(usage["records"], 0);
    assert!(usage["estimated_cloud_tokens"].is_null());
    assert!(usage["gateway_visible_tokens_floor"].is_null());

    let steer = local::call(
        &app,
        "swarm_send",
        &json!({
            "task_id":first["task_id"],"message":"同一任务续聊，不另建记录",
            "delivery_mode":"reopen_page",
        }),
    )
    .await?;
    assert_eq!(steer["message_seq"], 1);
    let reopened = runner.pull("usage-reopen").await?;
    assert_eq!(reopened["task_id"], first["task_id"]);
    assert_eq!(reopened["lease_generation"], first["lease_generation"]);
    assert_eq!(reopened["action_kind"], "follow_up");
    assert_eq!(reopened["message_seq"], 1);
    runner.begin(&reopened, &steer["op_id"]).await?;
    runner
        .post(
            "report_progress",
            json!({
                "session_gen":runner.generation,"task_id":first["task_id"],
                "lease_generation":first["lease_generation"],"message_seq":1,
                "op_id":steer["op_id"],"stage":"prompt_sent_unconfirmed",
            }),
        )
        .await?;
    let progress_args = json!({
        "task_id":first["task_id"],"lease_token":first_claim["lease_token"],"summary":"续聊后继续",
        "verified_runtime":{"model":"4_carbon"},
    });
    let progress = worker(&app, "report_progress", &progress_args)?;
    let complete_args = json!({
        "task_id":first["task_id"],"lease_token":first_claim["lease_token"],"result":"fixture complete",
        "verified_runtime":{"mode":"task","effort":"high"},
    });
    let finished = worker(&app, "complete_task", &complete_args)?;
    let saved = app.read(|tx| tx.require(&format!("usage:{}", text(&first, "task_id")?)))?;
    assert_eq!(
        saved["verified_runtime"],
        json!({"model":"carbon","mode":"task"})
    );
    assert_eq!(worker(&app, "complete_task", &complete_args)?, finished);
    let mut conflict = complete_args.clone();
    conflict["result"] = json!("different result");
    assert!(
        worker(&app, "complete_task", &conflict)
            .unwrap_err()
            .to_string()
            .contains("RESULT_CONFLICT")
    );
    assert_eq!(
        app.read(|tx| tx.require(&format!("usage:{}", text(&first, "task_id")?)))?,
        saved
    );

    let completed_at = finished["task"]["completed_at"]
        .as_u64()
        .context("completion stamp")?;
    let created_at = finished["task"]["created_at"]
        .as_u64()
        .context("creation stamp")?;
    let bytes_in = measured_size(&[&first_claim_args, &progress_args, &complete_args])?;
    let bytes_out = measured_size(&[&first_claim, &progress, &finished])?;
    assert_eq!(saved["claimed_at"], claimed_at);
    assert_eq!(saved["claimed_duration_ms"], completed_at - claimed_at);
    assert_eq!(saved["wall_duration_ms"], completed_at - created_at);
    assert_eq!(saved["gateway_visible_bytes_in"], bytes_in);
    assert_eq!(saved["gateway_visible_bytes_out"], bytes_out);
    assert_eq!(saved["gateway_visible_tokens_floor"], 6);
    assert_eq!(
        saved["estimated_cloud_tokens"]["value"],
        (bytes_in + bytes_out).div_ceil(4).max(6)
    );

    let second_report = json!({
        "task_id":second["task_id"],"lease_token":second_claim["lease_token"],
        "summary":"即将退单","verified_runtime":{"model":"4_neon","mode":"task"},
    });
    worker(&app, "report_progress", &second_report)?;
    worker(
        &app,
        "release_task",
        &json!({
            "task_id":second["task_id"],"lease_token":second_claim["lease_token"],"error":{"code":"RATE_LIMITED"},
        }),
    )?;
    local::call(
        &app,
        "swarm_release",
        &json!({"task_ids":[spawned[2]["task_id"]]}),
    )
    .await?;

    let mut rows = Vec::new();
    let mut cursor = Value::Null;
    for _ in 0..=3 {
        let exported = local::call(
            &app,
            "pool_manage",
            &json!({
                "action":"export_usage","provider":"gemini_web","limit":1,"after":cursor,
            }),
        )
        .await?;
        rows.extend(
            exported["records"]
                .as_array()
                .context("exported rows")?
                .iter()
                .cloned(),
        );
        cursor = exported["next_cursor"].clone();
        if cursor.is_null() {
            break;
        }
    }
    assert!(cursor.is_null());
    assert_eq!(rows.len(), 3);
    let cancelled = rows
        .iter()
        .find(|row| row["status"] == "cancelled")
        .context("cancelled row")?;
    assert!(cancelled["claimed_duration_ms"].is_null());
    assert!(cancelled["estimated_cloud_tokens"]["value"].is_null());
    assert_eq!(cancelled["provider_quota_observation"], "unknown");
    let expected_tokens: u64 = rows
        .iter()
        .filter_map(|row| row["estimated_cloud_tokens"]["value"].as_u64())
        .sum();
    let expected_millis: u64 = rows
        .iter()
        .filter_map(|row| row["claimed_duration_ms"].as_u64())
        .sum();
    let status = local::call(&app, "pool_status", &json!({})).await?;
    let usage = &status["usage"]["gemini_web"];
    assert_eq!(usage["records"], 3);
    assert_eq!(usage["estimated_cloud_tokens"], expected_tokens);
    assert_eq!(usage["estimates"], 2);
    assert_eq!(
        usage["active_agent_seconds"],
        expected_millis as f64 / 1000.0
    );
    assert_eq!(usage["timed_tasks"], 2);

    let board = panel_snapshot(&panel, cookie, &proof, DATA).await?;
    assert_eq!(board["providers"]["gemini_web"]["held_units"], 0);
    let history = &board["history"];
    assert_eq!(history["total"], 3);
    assert_eq!(history["completed"], 1);
    assert_eq!(history["failed"], 1);
    assert_eq!(history["estimated_tokens"], expected_tokens);
    assert_eq!(history["active_seconds"], expected_millis as f64 / 1000.0);
    assert_eq!(history["token_floor"], 12);
    assert_eq!(history["timed_tasks"], 2);
    let models = history["gemini_models"]
        .as_array()
        .context("model totals")?;
    assert_eq!(models.len(), 3);
    assert_eq!(models[0]["model"], Value::Null);
    assert_eq!(models[0]["measured_tasks"], 0);
    assert!(models[0]["estimated_tokens"].is_null());
    assert_eq!(models[1]["model"], "carbon");
    assert_eq!(models[1]["completed"], 1);
    assert_eq!(models[2]["model"], "neon");
    assert_eq!(models[2]["failed"], 1);
    let history_rows = history["rows"].as_array().context("history rows")?;
    let failed = history_rows
        .iter()
        .find(|row| row["status"] == "failed")
        .context("failed row")?;
    assert_eq!(failed["reason"], "账号限额");
    assert_eq!(failed["quota"], Value::Null);
    Ok(())
}
