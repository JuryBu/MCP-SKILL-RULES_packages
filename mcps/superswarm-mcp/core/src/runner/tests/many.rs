use std::sync::Arc;

use anyhow::{Context, Result, ensure};
use axum::{
    Router,
    body::{Body, to_bytes},
    http::Request,
};
use serde_json::{Value, json};
use tower::ServiceExt;

use crate::{App, local, rpc, test_app, text};

use super::{SLOT, ledger_entry};

const RUNNER: &str = "many_runner_fixture";
const MODEL: &str = "4_carbon";

struct RunnerFixture {
    app: App,
    router: Router,
    runner_token: String,
    session_gen: u64,
}

impl RunnerFixture {
    async fn new(early_close_verified: bool) -> Result<(tempfile::TempDir, Self)> {
        let (directory, mut app) = test_app()?;
        Arc::make_mut(&mut app.config)["early_close_verified"] = json!(early_close_verified);
        local::call(
            &app,
            "pool_manage",
            &json!({
                "action": "add_account", "principal_id": SLOT, "provider": "gemini_web",
                "queue": "many_fixture", "scopes": ["read", "work"], "models": [MODEL],
                "soft_cap": 1, "hard_cap": 1,
            }),
        )
        .await?;
        let pairing = local::call(
            &app,
            "pool_manage",
            &json!({
                "action": "pair_runner", "runner_id": RUNNER, "machine_role": "training",
                "slots": [SLOT],
            }),
        )
        .await?;
        let mut fixture = Self {
            router: crate::runner::router().with_state(app.clone()),
            runner_token: text(&pairing, "runner_token")?.to_owned(),
            app,
            session_gen: 0,
        };
        let registered = fixture
            .post(
                "register",
                json!({
                    "runner_id": RUNNER, "machine_role": "training", "protocol_version": "0.2",
                    "boot_instance_id": "many_boot", "max_browser_pages": 2,
                    "slots": [{"slot_id": SLOT, "provider": "gemini_web", "cdp_port": 19230, "state": "ready"}],
                }),
            )
            .await?;
        assert_eq!(registered["early_close_verified"], early_close_verified);
        fixture.session_gen = registered["session_gen"].as_u64().context("应有会话代次")?;
        fixture.heartbeat(1, &[]).await?;
        Ok((directory, fixture))
    }

    async fn post(&self, action: &str, arguments: Value) -> Result<Value> {
        let request = Request::post(format!("/runner/v1/{action}"))
            .header("content-type", "application/json")
            .header("authorization", format!("Bearer {}", self.runner_token))
            .header("x-runner-id", RUNNER)
            .body(Body::from(serde_json::to_vec(&arguments)?))?;
        let response = self.router.clone().oneshot(request).await?;
        let status = response.status();
        let body = to_bytes(response.into_body(), 64 * 1024).await?;
        ensure!(
            status.is_success(),
            "执行器操作 {action} 返回 {status}: {}",
            String::from_utf8_lossy(&body)
        );
        Ok(serde_json::from_slice(&body)?)
    }

    async fn heartbeat(&self, sequence: u64, active_leases: &[Value]) -> Result<Value> {
        let open_pages = active_leases
            .iter()
            .filter(|report| report["page_open"] == true)
            .count();
        self.post(
            "heartbeat",
            json!({
                "session_gen": self.session_gen, "heartbeat_seq": sequence,
                "avail_ram_mb": 4096, "mem_load_pct": 55, "admit_new_dispatch": true,
                "counters": {"browser_active_pages": open_pages},
                "slots": [{"slot_id": SLOT, "state": "ready"}],
                "active_leases": active_leases,
            }),
        )
        .await
    }

    async fn set_capacity(&self, capacity: u64) -> Result<()> {
        let result = local::call(
            &self.app,
            "pool_manage",
            &json!({
                "action": "set_slot_caps", "principal_id": SLOT,
                "soft_cap": capacity, "hard_cap": capacity,
            }),
        )
        .await?;
        assert_eq!(result["ok"], true);
        assert_eq!(result["soft_cap"], capacity);
        assert_eq!(result["hard_cap"], capacity);
        Ok(())
    }

    async fn spawn_task(&self) -> Result<Value> {
        local::call(
            &self.app,
            "swarm_spawn",
            &json!({
                "provider": "gemini_web", "model": MODEL, "mode": "task", "prompt": "返回任务编号",
            }),
        )
        .await
    }

    async fn pull(&self, request_id: &str) -> Result<Value> {
        self.post(
            "pull_lease",
            json!({"session_gen": self.session_gen, "request_id": request_id, "wait_ms": 0}),
        )
        .await?
        .get("lease")
        .cloned()
        .context("拉取响应缺少 lease")
    }

    async fn model_call(&self, name: &str, arguments: Value) -> Result<Value> {
        let principal = json!({"principal_id": SLOT, "scopes": ["read", "work"]});
        let request = serde_json::to_vec(&json!({
            "jsonrpc": "2.0", "id": 1, "method": "tools/call",
            "params": {"name": name, "arguments": arguments},
        }))?;
        let reply = rpc::process(&self.app, Some(&principal), &request)
            .await
            .context("模型调用没有返回")?;
        ensure!(
            reply["result"]["isError"] == false,
            "模型操作 {name} 失败: {reply}"
        );
        Ok(reply["result"]["structuredContent"].clone())
    }

    async fn begin_and_claim(&self, assignment: &Value) -> Result<Value> {
        let local_report = ledger_entry(assignment, true, true);
        let begun = self
            .post(
                "begin_send",
                json!({
                    "runner_id": RUNNER, "session_gen": self.session_gen,
                    "slot_id": assignment["slot_id"], "slot_fence_gen": assignment["slot_fence_gen"],
                    "task_id": assignment["task_id"], "lease_generation": assignment["lease_generation"],
                    "message_seq": assignment["message_seq"], "op_id": local_report["op_id"],
                }),
            )
            .await?;
        assert_eq!(begun["permit_granted"], true, "{begun}");
        let claimed = self
            .model_call(
                "claim_task",
                json!({
                    "task_id": assignment["task_id"], "claim_token_hint": assignment["claim_token_hint"],
                }),
            )
            .await?;
        assert_eq!(claimed["lease_generation"], assignment["lease_generation"]);
        assert_eq!(claimed["task"]["status"], "running");
        Ok(claimed)
    }

    async fn complete(&self, assignment: &Value, claimed: &Value) -> Result<()> {
        let completed = self
            .model_call(
                "complete_task",
                json!({
                    "task_id": assignment["task_id"], "lease_token": claimed["lease_token"],
                    "result": {"summary": "已交卷"},
                }),
            )
            .await?;
        assert_eq!(completed["task"]["task_id"], assignment["task_id"]);
        assert_eq!(completed["task"]["status"], "completed");
        Ok(())
    }

    async fn assert_load(&self, held_units: u64, cloud_in_flight: u64) -> Result<()> {
        let pool = local::call(&self.app, "pool_status", &json!({"include_usage": false})).await?;
        let gemini = &pool["providers"]["gemini_web"];
        assert_eq!(gemini["held_units"], held_units, "{gemini}");
        assert_eq!(gemini["cloud_in_flight"], cloud_in_flight, "{gemini}");
        Ok(())
    }
}

fn assert_early_close(heartbeat: &Value, assignment: &Value) {
    let releases = heartbeat["release_pages"]
        .as_array()
        .expect("应有关闭页指令列表");
    assert_eq!(releases.len(), 1, "{releases:?}");
    let release = &releases[0];
    assert_eq!(release["reason"], "early_close_after_claim");
    for field in ["task_id", "slot_id", "lease_generation"] {
        assert_eq!(release[field], assignment[field], "{release}");
    }
}

#[tokio::test]
async fn same_account_reuses_only_confirmed_closed_page_and_releases_cloud_units_one_at_a_time()
-> Result<()> {
    let (_directory, fixture) = RunnerFixture::new(true).await?;
    let first_task = fixture.spawn_task().await?;
    let first = fixture.pull("pull_first").await?;
    assert_eq!(first["task_id"], first_task["task_id"]);
    assert_eq!(first["mode"], "task");

    let unavailable = fixture
        .spawn_task()
        .await
        .expect_err("原容量为一，不能再接单");
    assert_eq!(
        unavailable.to_string().split_whitespace().next(),
        Some("NO_FREE_SLOTS")
    );
    fixture.set_capacity(2).await?;
    let second_task = fixture.spawn_task().await?;
    let first_claim = fixture.begin_and_claim(&first).await?;
    assert!(
        fixture
            .pull("blocked_while_page_requested")
            .await?
            .is_null()
    );

    let first_open = ledger_entry(&first, true, true);
    let instruction = fixture.heartbeat(2, &[first_open]).await?;
    assert_early_close(&instruction, &first);
    assert!(
        fixture
            .pull("blocked_while_page_still_open")
            .await?
            .is_null()
    );

    let first_closed = ledger_entry(&first, false, true);
    let acknowledged = fixture
        .heartbeat(3, std::slice::from_ref(&first_closed))
        .await?;
    assert_eq!(acknowledged["release_pages"], json!([]));
    fixture.assert_load(2, 1).await?;
    let second = fixture.pull("pull_after_first_closed").await?;
    assert_eq!(second["task_id"], second_task["task_id"]);
    assert_eq!(second["slot_id"], first["slot_id"]);
    assert_eq!(second["mode"], "task");

    let second_claim = fixture.begin_and_claim(&second).await?;
    let second_open = ledger_entry(&second, true, true);
    let instruction = fixture
        .heartbeat(4, &[first_closed.clone(), second_open])
        .await?;
    assert_early_close(&instruction, &second);
    let second_closed = ledger_entry(&second, false, true);
    let acknowledged = fixture
        .heartbeat(5, &[first_closed.clone(), second_closed.clone()])
        .await?;
    assert_eq!(acknowledged["release_pages"], json!([]));
    fixture.assert_load(2, 2).await?;

    let unavailable = fixture
        .spawn_task()
        .await
        .expect_err("两单关页后仍占两个云端名额");
    assert_eq!(
        unavailable.to_string().split_whitespace().next(),
        Some("NO_FREE_SLOTS")
    );
    fixture.complete(&first, &first_claim).await?;
    fixture.assert_load(1, 1).await?;
    for heartbeat in [
        fixture
            .heartbeat(6, &[first_closed, second_closed.clone()])
            .await?,
        fixture
            .heartbeat(7, std::slice::from_ref(&second_closed))
            .await?,
    ] {
        let releases = heartbeat["release_pages"]
            .as_array()
            .context("应有关闭页指令列表")?;
        assert!(
            releases
                .iter()
                .all(|release| release["task_id"] == first["task_id"]),
            "第一单交卷不能释放第二单：{releases:?}"
        );
    }
    fixture.complete(&second, &second_claim).await?;
    fixture.assert_load(0, 0).await?;
    fixture.heartbeat(8, &[second_closed]).await?;
    fixture.heartbeat(9, &[]).await?;
    fixture.set_capacity(1).await?;
    let successor = fixture.spawn_task().await?;
    assert_eq!(
        fixture.pull("pull_after_both_completed").await?["task_id"],
        successor["task_id"]
    );
    Ok(())
}

#[tokio::test]
async fn heartbeat_processes_the_last_report_at_thirty_and_above_the_old_limit() -> Result<()> {
    let (_directory, fixture) = RunnerFixture::new(true).await?;
    for (sequence, count) in [(2, 30), (3, 41)] {
        let last_report = format!("reported_{count}");
        let reports = (1..=count)
            .map(|index| {
                json!({
                    "task_id": format!("reported_{index}"), "slot_id": SLOT,
                    "lease_generation": 1, "page_open": index == count, "has_chat_url": true,
                })
            })
            .collect::<Vec<_>>();
        let response = fixture.heartbeat(sequence, &reports).await?;
        assert_eq!(response["ok"], true);
        let releases = response["release_pages"]
            .as_array()
            .context("应有关闭页指令列表")?;
        assert!(
            releases.iter().any(|release| {
                release["task_id"] == last_report && release["reason"] == "stale_generation"
            }),
            "应处理并关闭第 {count} 条心跳记录中上报的旧页面"
        );
    }
    Ok(())
}

#[tokio::test]
async fn claimed_page_is_not_released_when_early_close_is_disabled() -> Result<()> {
    let (_directory, fixture) = RunnerFixture::new(false).await?;
    let spawned = fixture.spawn_task().await?;
    let assignment = fixture.pull("pull_without_early_close").await?;
    assert_eq!(assignment["task_id"], spawned["task_id"]);
    fixture.begin_and_claim(&assignment).await?;
    let heartbeat = fixture
        .heartbeat(2, &[ledger_entry(&assignment, true, true)])
        .await?;
    assert_eq!(heartbeat["release_pages"], json!([]));
    fixture.assert_load(1, 1).await?;
    Ok(())
}
