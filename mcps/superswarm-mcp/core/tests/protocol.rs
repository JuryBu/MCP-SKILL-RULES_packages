use anyhow::{Result, ensure};
use axum::{
    Router,
    body::{Body, to_bytes},
    http::{Request, StatusCode},
};
use base64::{Engine, engine::general_purpose::STANDARD};
use serde_json::{Value, json};
use superswarm_core::{App, gateway, now, sha, token};
use tower::ServiceExt;

const SLOT: &str = "dot-test";
const QUEUE: &str = "unit_queue";

fn config() -> Value {
    json!({"logical_ingress_urls":["https://gateway.example.com"],"notify_enabled":false,"allowed_origins":["https://approved.example.com"]})
}

fn setup() -> Result<(tempfile::TempDir, App, String)> {
    let root = tempfile::tempdir()?;
    let app = App::open(root.path(), config())?;
    let raw = token();
    app.write(|tx|{
        tx.put(&format!("acct:{SLOT}"),&json!({
            "principal_id":SLOT,"enabled":true,"provider":"dot","scopes":["subscribe","work","read"],
            "queue":QUEUE,"models":["test-model"],"soft_cap":2,"hard_cap":3,"cooldown_until":0
        }))?;
        tx.put(&format!("static:{}",sha(&raw)),&json!({"principal_id":SLOT}))
    })?;
    Ok((root, app, raw))
}

async fn invoke(
    router: &Router,
    path: &str,
    key: &str,
    body: Value,
) -> Result<(StatusCode, Value)> {
    let response = router
        .clone()
        .oneshot(
            Request::post(path)
                .header("authorization", format!("Bearer {key}"))
                .header("content-type", "application/json; charset=utf-8")
                .body(Body::from(serde_json::to_vec(&body)?))?,
        )
        .await?;
    let status = response.status();
    assert!(response.headers().contains_key("x-request-id"));
    let bytes = to_bytes(response.into_body(), 2 * 1024 * 1024).await?;
    Ok((
        status,
        if bytes.is_empty() {
            Value::Null
        } else {
            serde_json::from_slice(&bytes).unwrap_or_default()
        },
    ))
}

fn envelope(method: &str, params: Value) -> Value {
    json!({"jsonrpc":"2.0","id":1,"method":method,"params":params})
}

async fn call(router: &Router, local: bool, key: &str, name: &str, params: Value) -> Result<Value> {
    let path = if local { "/v1/mcp" } else { "/mcp" };
    let (status, result) = invoke(
        router,
        path,
        key,
        envelope("tools/call", json!({"name":name,"arguments":params})),
    )
    .await?;
    ensure!(
        status == StatusCode::OK && result["error"].is_null(),
        "调用失败: {status} {:?}",
        result["error"]
    );
    Ok(result["result"].clone())
}

#[tokio::test]
async fn disjoint_surfaces_and_wire_protocol() -> Result<()> {
    let (_root, app, key) = setup()?;
    let public = gateway::public(app.clone());
    let management = gateway::private(app.clone(), key.clone());
    for path in [
        "/v1/status",
        "/v1%2fmcp",
        "/%76%31/mcp",
        "/ui/index",
        "/mcp/foo",
        "/mcp/",
        "/runner/v1/unknown",
    ] {
        assert_eq!(
            invoke(&public, path, &key, json!({})).await?.0,
            404,
            "{path}"
        );
    }
    let unauth = public
        .clone()
        .oneshot(Request::post("/mcp").body(Body::empty())?)
        .await?;
    assert_eq!(unauth.status(), 401);
    assert_eq!(
        unauth.headers()["www-authenticate"],
        "Bearer resource_metadata=\"https://gateway.example.com/.well-known/oauth-protected-resource\""
    );
    let preflight = public
        .clone()
        .oneshot(
            Request::builder()
                .method("OPTIONS")
                .uri("/mcp")
                .header("origin", "https://gateway.example.com")
                .body(Body::empty())?,
        )
        .await?;
    assert!(
        preflight.status().is_success()
            && preflight
                .headers()
                .contains_key("access-control-allow-methods")
    );
    for path in [
        "/mcp",
        "/oauth/register",
        "/oauth/token",
        "/oauth/revoke",
        "/.well-known/oauth-protected-resource",
    ] {
        let preflight = public
            .clone()
            .oneshot(
                Request::builder()
                    .method("OPTIONS")
                    .uri(path)
                    .header("origin", "https://client.example.com")
                    .body(Body::empty())?,
            )
            .await?;
        assert_eq!(preflight.status(), 204);
        assert_eq!(
            preflight.headers()["access-control-allow-origin"],
            "https://client.example.com"
        );
        assert!(
            !preflight
                .headers()
                .contains_key("access-control-allow-credentials")
        );
    }
    for (path, origin) in [
        ("/oauth/register", "null"),
        ("/oauth/token", "http://client.example.com"),
        ("/oauth/authorize", "https://client.example.com"),
        ("/oauth/authorize", "https://approved.example.com"),
    ] {
        let denied = public
            .clone()
            .oneshot(
                Request::post(path)
                    .header("origin", origin)
                    .body(Body::empty())?,
            )
            .await?;
        assert_eq!(denied.status(), 403);
    }
    let denial = public
        .clone()
        .oneshot(
            Request::post("/mcp")
                .header("origin", "https://untrusted.example.com")
                .body(Body::empty())?,
        )
        .await?;
    assert_eq!(denial.status(), 403);
    let origin = "https://approved.example.com";
    let accepted = public
        .clone()
        .oneshot(
            Request::post("/mcp")
                .header("origin", origin)
                .header("authorization", format!("Bearer {key}"))
                .header("content-type", "application/json")
                .body(Body::from(serde_json::to_vec(&envelope(
                    "ping",
                    json!({}),
                ))?))?,
        )
        .await?;
    assert_eq!(accepted.status(), 200);
    assert_eq!(accepted.headers()["access-control-allow-origin"], origin);
    let malformed = public
        .clone()
        .oneshot(
            Request::builder()
                .method("OPTIONS")
                .uri("/mcp")
                .header("origin", "null")
                .body(Body::empty())?,
        )
        .await?;
    assert_eq!(malformed.status(), 403);
    let (status, _) = invoke(
        &public,
        "/mcp",
        &key,
        json!({"jsonrpc":"2.0","method":"notifications/initialized"}),
    )
    .await?;
    assert_eq!(status, 202);
    let (_, ping) = invoke(
        &public,
        "/mcp",
        &key,
        json!({"jsonrpc":"2.0","id":null,"method":"ping"}),
    )
    .await?;
    assert_eq!(ping["result"], json!({}));
    let (_, discover) = invoke(
        &public,
        "/mcp",
        &key,
        envelope("server/discover", json!({"_meta":{"anything":true}})),
    )
    .await?;
    assert_eq!(discover["result"]["capabilities"]["events"], json!({}));
    let (_, init) = invoke(
        &public,
        "/mcp",
        &key,
        envelope(
            "initialize",
            json!({"protocolVersion":"other","clientInfo":{}}),
        ),
    )
    .await?;
    assert_eq!(init["result"]["protocolVersion"], "2025-06-18");
    assert_eq!(init["result"]["capabilities"]["events"], json!({}));
    for params in [
        json!({}),
        json!({"cursor":null,"_meta":{"arbitrary":"ignored"}}),
        json!({"cursor":""}),
    ] {
        let (_, catalog) = invoke(&public, "/mcp", &key, envelope("events/list", params)).await?;
        let events = catalog["result"]["events"].as_array().expect("事件清单");
        assert_eq!(events.len(), 2);
        for (event, name) in events.iter().zip(["task.available", "task.updated"]) {
            assert_eq!(event["name"], name);
            assert!(
                event["description"]
                    .as_str()
                    .is_some_and(|value| !value.is_empty())
            );
            assert_eq!(event["delivery"], json!(["webhook"]));
            assert_eq!(event["inputSchema"]["properties"]["queue"]["minLength"], 1);
            assert_eq!(event["inputSchema"]["additionalProperties"], false);
        }
    }
    for params in [
        json!({"cursor":false}),
        json!({"cursor":"unknown"}),
        json!({"_meta":[]}),
        json!({"queue":QUEUE}),
    ] {
        let (_, invalid) = invoke(&public, "/mcp", &key, envelope("events/list", params)).await?;
        assert_eq!(invalid["error"]["code"], -32602);
    }
    let (_, invalid) = invoke(
        &public,
        "/mcp",
        &key,
        envelope("tools/list", json!({"_meta":true})),
    )
    .await?;
    assert_eq!(invalid["error"]["code"], -32602);
    let (_, list) = invoke(&public, "/mcp", &key, envelope("tools/list", json!({}))).await?;
    let tools = list["result"]["tools"].as_array().unwrap();
    assert_eq!(tools.len(), 12);
    assert!(tools.iter().all(|tool| {
        tool["annotations"]
            .as_object()
            .is_some_and(|map| map.len() == 4)
    }));
    let remote = call(&public, false, &key, "claim_task", json!({})).await?;
    assert_eq!(remote["isError"], true);
    let local = call(
        &management,
        true,
        &key,
        "swarm_spawn",
        json!({"provider":"gemini_web","model":"4_neon","effort":"max","prompt":"检查"}),
    )
    .await?;
    assert_eq!(local["isError"], false);
    assert_eq!(
        local["structuredContent"]["error"]["code"],
        "EFFORT_UNSUPPORTED_FOR_PROVIDER"
    );
    assert_eq!(
        invoke(
            &public,
            "/mcp",
            &key,
            json!({"payload":"a".repeat(512*1024)})
        )
        .await?
        .0,
        413
    );
    Ok(())
}

#[tokio::test]
async fn steer_messages_are_new_only_and_cooldown_keeps_partial_work() -> Result<()> {
    let (_root, app, key) = setup()?;
    let control = token();
    let management = gateway::private(app.clone(), control.clone());
    let public = gateway::public(app.clone());
    let request = json!({"provider":"dot","model":"test-model","prompt":"检查补充消息"});
    let spawn = call(&management, true, &control, "swarm_spawn", request.clone()).await?;
    let id = spawn["structuredContent"]["task_id"].clone();
    let claim = call(&public, false, &key, "claim_task", json!({"task_id":id})).await?;
    let token = &claim["structuredContent"]["lease_token"];
    let steer = json!({"task_id":id,"message":"请补充依据","idempotency_key":"one-steer"});
    let sent = call(&management, true, &control, "swarm_send", steer.clone()).await?;
    assert_eq!(
        sent,
        call(&management, true, &control, "swarm_send", steer).await?
    );
    let heartbeat = json!({"task_id":id,"lease_token":token,"lease_seconds":null});
    let reply = call(&public, false, &key, "heartbeat_task", heartbeat.clone()).await?;
    assert_eq!(reply["structuredContent"]["task"]["id"], id);
    assert_eq!(
        reply["structuredContent"]["pending_steers"][0]["message_seq"],
        1
    );
    let reply = call(&public, false, &key, "heartbeat_task", heartbeat).await?;
    assert_eq!(reply["structuredContent"]["pending_steers"], json!([]));
    let recovery = call(
        &public,
        false,
        &key,
        "heartbeat_task",
        json!({"task_id":id,"lease_token":token,"steers_after":0}),
    )
    .await?;
    assert_eq!(
        recovery["structuredContent"]["pending_steers"][0]["op_id"],
        sent["structuredContent"]["op_id"]
    );
    let invalid = call(
        &public,
        false,
        &key,
        "heartbeat_task",
        json!({"task_id":id,"lease_token":token,"ack_steer_seq":2}),
    )
    .await?;
    assert_eq!(invalid["isError"], true);
    let seen = call(
        &public,
        false,
        &key,
        "report_progress",
        json!({"task_id":id,"lease_token":token,"summary":"已收到，工作停止在输出阶段","ack_steer_seq":1,
        "verified_runtime":{"model":"unknown","effort":"unknown","subagent_count":"unknown"}}),
    )
    .await?;
    assert_eq!(seen["structuredContent"]["pending_steers"], json!([]));
    let failed = call(
        &public,
        false,
        &key,
        "release_task",
        json!({"task_id":id,"lease_token":token,
        "error":{"code":429},"partial_artifacts":[{"note":"保留原件"}]}),
    )
    .await?;
    assert_eq!(failed["structuredContent"]["task"]["status"], "failed");
    let stored = app.read(|tx| tx.require(&format!("task:{}", id.as_str().unwrap())))?;
    assert_eq!(stored["partial_artifacts"][0]["note"], "保留原件");
    let collected = call(
        &management,
        true,
        &control,
        "swarm_collect",
        json!({"task_ids":[id]}),
    )
    .await?;
    let view = &collected["structuredContent"]["tasks"][0];
    assert_eq!(view["error"]["code"], "ACCOUNT_COOLDOWN");
    assert_eq!(view["progress"], "已收到，工作停止在输出阶段");
    assert!(stored["runtime_mismatch"].is_null());
    assert!(view["runtime_mismatch"].is_null());
    assert_eq!(view["verified_fields"], json!([]));
    assert_eq!(view["verification_source"], "unverified");
    assert_eq!(view["reported_partial_artifacts"][0]["note"], "保留原件");
    assert_eq!(view["artifact_count"], 0);
    assert_eq!(view["steer_delivery"]["confirmed"], true);
    let blocked = call(&management, true, &control, "swarm_spawn", request).await?;
    assert_eq!(
        blocked["structuredContent"]["error"]["code"],
        "ACCOUNT_COOLDOWN"
    );
    Ok(())
}

#[tokio::test]
async fn queued_image_and_commit_survive_restart() -> Result<()> {
    let (root, app, key) = setup()?;
    let control = token();
    let source = tempfile::tempdir()?;
    let image = source.path().join("pattern.png");
    let mut picture = image::RgbImage::new(32, 32);
    picture.put_pixel(6, 11, image::Rgb([38, 104, 207]));
    picture.save(&image)?;
    let submit = json!({"provider":"dot","model":"test-model","effort":"max","prompt":"请查看图像并交回结果文件",
        "attachments":[image],"idempotency_key":"smoke-one"});
    let management = gateway::private(app.clone(), control.clone());
    let public = gateway::public(app.clone());
    let receipt = call(&management, true, &control, "swarm_spawn", submit.clone()).await?;
    let original = &receipt["structuredContent"]["task_id"];
    ensure!(original.is_string(), "派单失败：{receipt}");
    let repeated = call(&management, true, &control, "swarm_spawn", submit).await?;
    assert_eq!(repeated["structuredContent"]["task_id"], *original);
    let wrong = call(&public, false, &key, "list_tasks", json!({"queue":SLOT})).await?;
    assert_eq!(wrong["isError"], true);
    let pending = call(
        &public,
        false,
        &key,
        "list_tasks",
        json!({"queue":QUEUE,"status":"queued"}),
    )
    .await?;
    assert_eq!(pending["structuredContent"]["tasks"][0]["id"], *original);
    let claim = call(
        &public,
        false,
        &key,
        "claim_task",
        json!({"task_id":original}),
    )
    .await?;
    let granted = &claim["structuredContent"];
    let policy = &granted["workspace_policy"];
    assert_eq!(policy["applies_to"], "workspace");
    assert_eq!(policy["access"], "none");
    assert_eq!(policy["inbox"]["access"], "ro");
    assert_eq!(policy["outbox"]["writable"], true);
    assert_eq!(policy["outbox"]["target_root"], "outbox");
    assert_eq!(policy["outbox"]["write_once"], true);
    assert!(
        policy["description"]
            .as_str()
            .is_some_and(|note| note.contains("outbox"))
    );
    assert_eq!(
        granted["task"]["payload"]["prompt"],
        "请查看图像并交回结果文件"
    );
    let lease = &granted["lease_token"];
    let read=call(&public,false,&key,"workspace_read_image",json!({
        "task_id":original,"lease_token":lease,"root":"inbox","rel_path":granted["inbox_manifest"][0]["rel_path"]
    })).await?;
    assert_eq!(read["content"][1]["type"], "image", "{read}");
    let data = STANDARD.decode(read["content"][1]["data"].as_str().unwrap())?;
    assert_eq!(image::load_from_memory(&data)?.width(), 32);
    let bytes = b"delivered";
    let mut payload = json!({"task_id":original,"lease_token":lease,"file_id":"file_output","rel_path":"answer.txt",
        "offset":0,"chunk_sha256":sha(bytes),"data_base64":STANDARD.encode(bytes)});
    for root in ["inbox", "workspace"] {
        let mut denied = payload.clone();
        denied["target_root"] = json!(root);
        assert_eq!(
            call(&public, false, &key, "workspace_write_chunk", denied).await?["isError"],
            true
        );
    }
    payload["target_root"] = policy["outbox"]["target_root"].clone();
    let chunk = call(
        &public,
        false,
        &key,
        "workspace_write_chunk",
        payload.clone(),
    )
    .await?;
    assert_eq!(chunk["isError"], false, "{chunk}");
    for field in ["offset", "chunk_sha256", "data_base64"] {
        payload.as_object_mut().unwrap().remove(field);
    }
    payload["total_bytes"] = json!(bytes.len());
    payload["file_sha256"] = json!(sha(bytes));
    let committed = call(&public, false, &key, "workspace_commit_artifact", payload).await?;
    assert_eq!(committed["isError"], false, "{committed}");
    let finish = json!({"task_id":original,"lease_token":lease,"result":"已交卷","verified_runtime":{"model":"test-model","effort":"high"}});
    let result = call(&public, false, &key, "complete_task", finish.clone()).await?;
    let result_id = &result["structuredContent"]["result_id"];
    ensure!(result_id.is_string(), "{result}");
    drop(public);
    drop(management);
    drop(app);
    let recovered = App::open(root.path(), config())?;
    let public = gateway::public(recovered.clone());
    let repeated = call(&public, false, &key, "complete_task", finish.clone()).await?;
    assert_eq!(repeated["structuredContent"]["result_id"], *result_id);
    let mut conflict = finish;
    conflict["result"] = json!("不得覆盖");
    assert_eq!(
        call(&public, false, &key, "complete_task", conflict).await?["structuredContent"]["error"]
            ["code"],
        "RESULT_CONFLICT"
    );
    let task = recovered.read(|tx| {
        assert_eq!(tx.scan("usage:")?.len(), 1);
        assert!(tx.active_tasks()?.is_empty());
        tx.require(&format!("task:{}", original.as_str().unwrap()))
    })?;
    assert_eq!(task["runtime_mismatch"], true);
    assert_eq!(task["manifest"][0]["sha256"], sha(bytes));
    let content = std::fs::read(
        root.path()
            .join("workspaces")
            .join(original.as_str().unwrap())
            .join("outbox/answer.txt"),
    )?;
    assert_eq!(content, bytes);
    let collection = call(
        &gateway::private(recovered, control.clone()),
        true,
        &control,
        "swarm_collect",
        json!({"task_ids":[original],"verify_checksums":true}),
    )
    .await?;
    assert_ne!(collection["structuredContent"]["ok"], false, "{collection}");
    drop(public);
    let task_id = original.as_str().unwrap();
    for (action, folder) in [("archive-task", "archives"), ("restore-task", "workspaces")] {
        if action == "restore-task" {
            std::fs::rename(
                root.path().join("workspaces").join(task_id),
                root.path().join("saved-inputs"),
            )?;
        }
        let status = std::process::Command::new(env!("CARGO_BIN_EXE_superswarm-core"))
            .env("SUPERSWARM_DATA_ROOT", root.path())
            .args([action, task_id])
            .status()?;
        assert!(status.success());
        assert_eq!(
            std::fs::read(
                root.path()
                    .join(folder)
                    .join(task_id)
                    .join("outbox/answer.txt")
            )?,
            bytes
        );
        let app = App::open(root.path(), config())?;
        let pulled = superswarm_core::local::call(
            &app,
            "swarm_collect",
            &json!({"task_ids":[task_id],"verify_checksums":true}),
        )
        .await?;
        assert_eq!(pulled["tasks"][0]["result_id"], *result_id);
        let key = format!("task:{task_id}");
        let stable = app.read(|tx| tx.require(&key))?;
        drop(app);
        for originally_archived in [false, true] {
            let mut interrupted = stable.clone();
            interrupted["archive_pending"] = json!(true);
            interrupted["archived"] = json!(originally_archived);
            let writer = App::open(root.path(), config())?;
            writer.write(|tx| tx.put(&key, &interrupted))?;
            drop(writer);
            let reader = App::open(root.path(), config())?;
            for checks in [false, true] {
                let view = superswarm_core::local::call(
                    &reader,
                    "swarm_collect",
                    &json!({"task_ids":[task_id],"verify_checksums":checks}),
                )
                .await?;
                let item = &view["tasks"][0];
                assert_eq!(
                    item["artifact_directory"],
                    format!("{folder}/{task_id}/outbox")
                );
                let location = item["artifact_directory"].as_str().expect("成品相对目录");
                let file = root.path().join(location).join("answer.txt");
                assert_eq!(sha(std::fs::read(file)?), item["manifest"][0]["sha256"]);
                assert_eq!(item["result_id"], *result_id);
            }
            reader.write(|tx| tx.put(&key, &stable))?;
        }
    }
    Ok(())
}

#[test]
fn pages_do_not_repeat_the_last_active_item() -> Result<()> {
    let (_root, app, _key) = setup()?;
    app.write(|tx|{
        for offset in 0..33 {
            tx.save_task(&json!({"id":format!("case_{offset:02}"),"slot_id":SLOT,"queue":QUEUE,"provider":"dot","revision":1,"internal_phase":"queued"}))?;
            if offset==0{
                assert!(tx.page("active:","active:case_00",32)?.is_empty());
            }
        }
        let first=tx.page("active:","active:",32)?;
        assert_eq!(first.len(),32);
        let second=tx.page("active:",&first[31].0,32)?;
        assert_eq!(second.len(),1);
        assert_eq!(second[0].0,"active:case_32");
        assert!(tx.page("active:",&second[0].0,32)?.is_empty());
        Ok(())
    })
}

#[test]
fn rolled_back_task_never_appears_in_queue() -> Result<()> {
    let (_root, app, _key) = setup()?;
    let outcome:Result<()>=app.write(|tx|{
        tx.save_task(&json!({"id":"cancel_me","slot_id":SLOT,"provider":"dot","internal_phase":"queued","revision":1,"created_at":now()}))?;
        anyhow::bail!("INJECTED_FAILURE")
    });
    assert!(outcome.is_err());
    app.read(|tx| {
        for prefix in ["active:", "task:", "queue:", "usage:"] {
            assert!(tx.scan(prefix)?.is_empty());
        }
        Ok(())
    })
}
