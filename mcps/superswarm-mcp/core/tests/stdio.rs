use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use std::{
    fs,
    io::{BufRead, BufReader, Write},
    path::Path,
    process::{Child, Command, Stdio},
    time::{Duration, Instant},
};
use superswarm_core::token;

const CORE: &str = env!("CARGO_BIN_EXE_superswarm-core");

struct Owned(Child);

impl Drop for Owned {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

fn launch(root: &Path, mode: &str) -> Result<Owned> {
    Ok(Owned(
        Command::new(CORE)
            .env("SUPERSWARM_DATA_ROOT", root)
            .arg(mode)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()?,
    ))
}

fn start(root: &Path) -> Result<(Owned, String)> {
    let marker = root.join("state/control.json");
    let before = fs::read(&marker).ok();
    let start = Instant::now();
    let mut process = launch(root, "serve")?;
    while start.elapsed() < Duration::from_secs(10) {
        ensure!(process.0.try_wait()?.is_none(), "服务在就绪前退出");
        if let Ok(bytes) = fs::read(&marker) {
            if before.as_ref() != Some(&bytes) {
                let endpoint: Value = serde_json::from_slice(&bytes)?;
                return Ok((
                    process,
                    format!("http://127.0.0.1:{}/mcp", endpoint["gateway_port"]),
                ));
            }
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    bail!("服务没有在期限内启动")
}

fn request(name: &str, args: Value) -> Value {
    json!({"id":1,"jsonrpc":"2.0","method":"tools/call","params":{"name":name,"arguments":args}})
}

fn local(process: &mut Owned, name: &str, args: Value) -> Result<Value> {
    let input = process.0.stdin.as_mut().context("缺少输入")?;
    writeln!(input, "{}", request(name, args))?;
    input.flush()?;
    let mut output = String::new();
    let mut stream = BufReader::new(process.0.stdout.as_mut().context("缺少输出")?);
    stream.read_line(&mut output)?;
    let response: Value = serde_json::from_str(&output)?;
    let body = &response["result"]["structuredContent"];
    ensure!(
        response["error"].is_null() && body.is_object() && body["ok"] != false,
        "本地调用 {name} 失败：{} {}",
        body["error"]["code"],
        response["error"]["code"]
    );
    Ok(body.clone())
}

async fn remote(url: &str, key: &str, name: &str, args: Value) -> Result<Value> {
    let answer = reqwest::Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(8))
        .build()?
        .post(url)
        .bearer_auth(key)
        .json(&request(name, args))
        .send()
        .await?
        .error_for_status()?
        .json::<Value>()
        .await?;
    let result = &answer["result"];
    ensure!(
        result["isError"] == false,
        "{name} 失败：{}",
        result["structuredContent"]["error"]["code"]
    );
    Ok(result["structuredContent"].clone())
}

#[tokio::test]
async fn stdio_and_loopback_share_a_durable_completion() -> Result<()> {
    let directory = tempfile::tempdir()?;
    let root = directory.path();
    fs::write(
        root.join("config.toml"),
        "control_port = 0\ngateway_port = 0\nlogical_ingress_urls = [\"https://gateway.example.com\"]\n",
    )?;
    let (server, base) = start(root)?;
    let mut client = launch(root, "stdio")?;
    let key = token();
    local(
        &mut client,
        "pool_manage",
        json!({"action":"add_account","principal_id":"isolated","queue":"demo_queue","provider":"dot","models":["sample-model"],"scopes":["read","subscribe","work"],"static_token":key}),
    )?;
    let original = local(
        &mut client,
        "swarm_spawn",
        json!({"provider":"dot","model":"sample-model","prompt":"给出一个测试结果","idempotency_key":"fixed-request"}),
    )?;
    let id = original["task_id"].clone();
    let claim = remote(&base, &key, "claim_task", json!({"task_id":id})).await?;
    let completion =
        json!({"task_id":id,"lease_token":claim["lease_token"],"result":"完全隔离的回环交卷"});
    let result = remote(&base, &key, "complete_task", completion.clone()).await?;
    ensure!(result["result_id"].is_string(), "缺少结果编号");
    drop(server);
    let (_next, endpoint) = start(root)?;
    let second = remote(&endpoint, &key, "complete_task", completion).await?;
    assert_eq!(result["result_id"], second["result_id"]);
    let collected = local(&mut client, "swarm_collect", json!({"task_ids":[id]}))?;
    assert!(collected.to_string().contains("完全隔离的回环交卷"));
    Ok(())
}

#[test]
fn long_collects_do_not_block_the_next_query_or_write() -> Result<()> {
    let directory = tempfile::tempdir()?;
    let root = directory.path();
    fs::write(
        root.join("config.toml"),
        "control_port=0\ngateway_port=0\nlogical_ingress_urls=[\"https://gateway.example.com\"]\n",
    )?;
    let (_server, _) = start(root)?;
    let mut process = launch(root, "stdio")?;
    local(
        &mut process,
        "pool_manage",
        json!({
            "action":"add_account","principal_id":"isolated","queue":"waiting",
            "provider":"dot","models":["test-model"],"scopes":["read","work"]
        }),
    )?;
    let task = local(
        &mut process,
        "swarm_spawn",
        json!({
            "provider":"dot","model":"test-model","prompt":"测试是否排队"
        }),
    )?;
    let ids = json!([task["task_id"]]);
    let mut input = process.0.stdin.take().context("缺少输入")?;
    let mut output = BufReader::new(process.0.stdout.take().context("缺少输出")?);
    let started = Instant::now();
    for index in 0..9 {
        let mut slow = request(
            "swarm_collect",
            json!({"task_ids":ids,"wait_seconds":3,"view":"full"}),
        );
        slow["id"] = json!(index);
        writeln!(input, "{slow}")?;
    }
    writeln!(
        input,
        "{}",
        json!({"jsonrpc":"2.0","method":"notifications/initialized"})
    )?;
    for (label, operation, arguments) in [
        ("capacity", "pool_status", json!({})),
        (
            "query",
            "swarm_collect",
            json!({"task_ids":ids,"wait_seconds":0}),
        ),
        ("release", "swarm_release", json!({"task_ids":ids})),
        ("after", "swarm_collect", json!({"task_ids":ids})),
    ] {
        let mut immediate = request(operation, arguments);
        immediate["id"] = json!(label);
        writeln!(input, "{immediate}")?;
    }
    drop(input);
    let mut replies = std::collections::HashMap::new();
    for _ in 0..13 {
        let mut line = String::new();
        ensure!(output.read_line(&mut line)? > 0, "未读到完整回包");
        assert!(line.ends_with('\n'));
        let packet: Value = serde_json::from_str(&line)?;
        let id = packet["id"].clone();
        if id == "query" || id == "capacity" {
            assert!(started.elapsed() < Duration::from_secs(2));
        }
        let data = packet["result"]["structuredContent"].clone();
        assert!(replies.insert(id, data).is_none());
    }
    assert!(process.0.wait()?.success());
    assert_eq!(output.read_line(&mut String::new())?, 0);
    assert_eq!(replies[&json!(8)]["error"]["code"], "COLLECT_WAIT_BUSY");
    assert_eq!(replies[&json!(8)]["error"]["retryable"], true);
    assert_eq!(replies[&json!("capacity")]["ok"], true);
    assert_eq!(replies[&json!("query")]["tasks"][0]["status"], "queued");
    assert_eq!(replies[&json!("release")]["tasks"][0]["released"], true);
    assert_eq!(replies[&json!("after")]["tasks"][0]["status"], "cancelled");
    for index in 0..8 {
        assert_eq!(replies[&json!(index)]["tasks"][0]["status"], "cancelled");
    }
    let mut invalid = launch(root, "stdio")?;
    let mut input = invalid.0.stdin.take().context("缺少异常场景输入")?;
    let fresh = local(
        &mut launch(root, "stdio")?,
        "swarm_spawn",
        json!({
            "provider":"dot","model":"test-model","prompt":"先处理正常请求"
        }),
    )?;
    writeln!(
        input,
        "{}",
        request(
            "swarm_collect",
            json!({"task_ids":[fresh["task_id"]],"wait_seconds":1})
        )
    )?;
    input.write_all(&vec![b'x'; 4 * 1024 * 1024 + 1])?;
    drop(input);
    let mut reader = BufReader::new(invalid.0.stdout.take().context("缺少异常场景输出")?);
    let mut line = String::new();
    reader.read_line(&mut line)?;
    let received: Value = serde_json::from_str(&line)?;
    assert_eq!(
        received["result"]["structuredContent"]["tasks"][0]["task_id"],
        fresh["task_id"]
    );
    assert!(!invalid.0.wait()?.success());
    Ok(())
}
