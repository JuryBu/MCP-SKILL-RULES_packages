use anyhow::{Context, Result, bail, ensure};
use axum::{
    Json, Router,
    extract::State,
    http::{HeaderMap, HeaderValue, StatusCode, header},
    response::{IntoResponse, Response},
    routing::post,
};
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet},
    fs,
    io::{BufRead, BufReader, Write},
    path::Path,
    process::{Child, Command, Stdio},
    thread::JoinHandle,
    time::{Duration, Instant},
};
use superswarm_core::{App, platform, token};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, BufReader as AsyncBufReader},
    net::TcpListener,
    sync::{mpsc, oneshot},
    time::timeout,
};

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

fn named_request(id: &str, name: &str, args: Value) -> Value {
    let mut packet = request(name, args);
    packet["id"] = json!(id);
    packet
}

fn initialize() -> Value {
    json!({"id":"initialize","jsonrpc":"2.0","method":"initialize","params":{
        "protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"stdio-test","version":"1"}
    }})
}

fn initialized() -> Value {
    json!({"jsonrpc":"2.0","method":"notifications/initialized"})
}

fn read_reply(output: &mut impl BufRead) -> Result<Option<Value>> {
    let mut line = String::new();
    if output.read_line(&mut line)? == 0 {
        return Ok(None);
    }
    ensure!(line.ends_with('\n'), "未读到完整回包");
    Ok(Some(serde_json::from_str(&line)?))
}

fn send(input: &mut impl Write, packet: Value) -> Result<()> {
    writeln!(input, "{packet}")?;
    Ok(())
}

fn record_collect(replies: &mut HashMap<Value, Value>, packet: Value) -> Value {
    let id = packet["id"].clone();
    let data = packet["result"]["structuredContent"].clone();
    assert!(replies.insert(id.clone(), data).is_none());
    id
}

fn local(process: &mut Owned, name: &str, args: Value) -> Result<Value> {
    let input = process.0.stdin.as_mut().context("缺少输入")?;
    writeln!(input, "{}", request(name, args))?;
    input.flush()?;
    let mut stream = BufReader::new(process.0.stdout.as_mut().context("缺少输出")?);
    let response = read_reply(&mut stream)?.context("未收到回包")?;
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
    send(&mut input, initialize())?;
    let handshake = read_reply(&mut output)?.context("缺少初始化回包")?;
    assert_eq!(handshake["result"]["protocolVersion"], "2025-06-18");
    send(&mut input, initialized())?;
    let started = Instant::now();
    for index in 0..9 {
        let mut slow = request(
            "swarm_collect",
            json!({"task_ids":ids,"wait_seconds":3,"view":"full"}),
        );
        slow["id"] = json!(index);
        writeln!(input, "{slow}")?;
    }
    send(
        &mut input,
        named_request("capacity", "pool_status", json!({})),
    )?;
    send(
        &mut input,
        named_request(
            "query",
            "swarm_collect",
            json!({"task_ids":ids,"wait_seconds":0}),
        ),
    )?;
    let mut replies = HashMap::new();
    let mut immediate = 0;
    while immediate < 2 {
        let packet = read_reply(&mut output)?.context("未收到查询回包")?;
        let id = record_collect(&mut replies, packet);
        if id == "capacity" || id == "query" {
            assert!(started.elapsed() < Duration::from_secs(2));
            immediate += 1;
        }
    }
    send(
        &mut input,
        named_request("release", "swarm_release", json!({"task_ids":ids})),
    )?;
    while !replies.contains_key(&json!("release")) {
        let packet = read_reply(&mut output)?.context("未收到释放回包")?;
        record_collect(&mut replies, packet);
    }
    send(
        &mut input,
        named_request("after", "swarm_collect", json!({"task_ids":ids})),
    )?;
    drop(input);
    while let Some(packet) = read_reply(&mut output)? {
        record_collect(&mut replies, packet);
    }
    assert_eq!(replies.len(), 13);
    assert!(process.0.wait()?.success());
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

type Call = (Value, oneshot::Sender<StatusCode>);
const LARGE_REPLY_BYTES: usize = 64 * 1024;

fn publish_marker(app: &App, key: &str, port: u16) -> Result<()> {
    fs::write(
        app.root().join("state/control.json"),
        serde_json::to_vec(&json!({
            "port": port,
            "secret": platform::seal(app, key.as_bytes())?,
        }))?,
    )?;
    Ok(())
}

fn capture_output(
    process: &mut Owned,
) -> Result<(mpsc::UnboundedReceiver<Result<Value>>, JoinHandle<()>)> {
    let mut output = BufReader::new(process.0.stdout.take().context("缺少输出")?);
    let (packets, replies) = mpsc::unbounded_channel();
    let reader = std::thread::Builder::new()
        .name("stdio-test-output".into())
        .spawn(move || {
            loop {
                match read_reply(&mut output) {
                    Ok(None) => break,
                    Ok(Some(packet)) => {
                        if packets.send(Ok(packet)).is_err() {
                            break;
                        }
                    }
                    Err(error) => {
                        let _ = packets.send(Err(error));
                        break;
                    }
                }
            }
        })?;
    Ok((replies, reader))
}

#[derive(Clone)]
struct ControlledEndpoint {
    authorization: HeaderValue,
    calls: mpsc::UnboundedSender<Call>,
}

async fn controlled_rpc(
    State(endpoint): State<ControlledEndpoint>,
    headers: HeaderMap,
    Json(request): Json<Value>,
) -> Response {
    if headers.get(header::AUTHORIZATION) != Some(&endpoint.authorization) {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    let (reply, pending) = oneshot::channel();
    if endpoint.calls.send((request.clone(), reply)).is_err() {
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    }
    match pending.await {
        Ok(StatusCode::OK) => {
            let result = if request["method"] == "initialize" {
                json!({"protocolVersion":"2025-06-18"})
            } else {
                let fill = request["id"]
                    .as_str()
                    .and_then(|id| id.chars().last())
                    .unwrap_or('x');
                json!({"frame":fill.to_string().repeat(LARGE_REPLY_BYTES)})
            };
            Json(json!({"jsonrpc":"2.0","id":request["id"],"result":result})).into_response()
        }
        Ok(status) => status.into_response(),
        Err(_) => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    }
}

async fn observed(calls: &mut mpsc::UnboundedReceiver<Call>) -> Result<Call> {
    timeout(Duration::from_secs(6), calls.recv())
        .await
        .context("未在期限内转发到隔离回环")?
        .context("隔离回环已关闭")
}

async fn check_no_call(calls: &mut mpsc::UnboundedReceiver<Call>) {
    assert!(
        timeout(Duration::from_millis(150), calls.recv())
            .await
            .is_err()
    );
}

fn respond(reply: oneshot::Sender<StatusCode>, status: StatusCode) -> Result<()> {
    reply
        .send(status)
        .map_err(|_| anyhow::anyhow!("回环请求已断开"))
}

fn verify_reply(seen: &mut HashSet<String>, reply: Value) -> Result<()> {
    let id = reply["id"].as_str().context("缺少回包编号")?;
    assert!(seen.insert(id.to_owned()), "重复回包：{id}");
    match id {
        "initialize" => assert_eq!(reply["result"]["protocolVersion"], "2025-06-18"),
        "write-two" => assert_eq!(reply["error"]["code"], -32000),
        "query-overflow" => {
            assert_eq!(reply["error"]["data"]["code"], "STDIO_READ_BUSY");
            assert_eq!(reply["error"]["data"]["forwarded"], false);
        }
        _ => {
            let frame = reply["result"]["frame"].as_str().context("缺少大回包")?;
            assert_eq!(frame.len(), LARGE_REPLY_BYTES);
            let fill = id.chars().last().context("回包编号为空")?;
            assert!(frame.chars().all(|character| character == fill));
        }
    }
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn handshakes_gate_work_then_reads_pass_fifo_writes_and_eof_drains() -> Result<()> {
    let directory = tempfile::tempdir()?;
    let root = directory.path();
    let app = App::open(root, json!({}))?;
    let key = token();
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    publish_marker(&app, &key, listener.local_addr()?.port())?;
    let (observations, mut calls) = mpsc::unbounded_channel();
    let endpoint = ControlledEndpoint {
        authorization: HeaderValue::from_str(&format!("Bearer {key}"))?,
        calls: observations,
    };
    let server = tokio::spawn(async move {
        axum::serve(
            listener,
            Router::new()
                .route("/v1/mcp", post(controlled_rpc))
                .with_state(endpoint),
        )
        .await
    });

    let mut process = launch(root, "stdio")?;
    let mut input = process.0.stdin.take().context("缺少输入")?;
    let (mut replies, reader) = capture_output(&mut process)?;
    for packet in [
        initialize(),
        named_request("before", "swarm_collect", json!({"wait_seconds": 3})),
        named_request("still-before", "pool_status", json!({})),
        initialized(),
        named_request("write-one", "swarm_spawn", json!({})),
        named_request(
            "write-two",
            "pool_manage",
            json!({"action":"set_account_state"}),
        ),
        named_request("query-one", "pool_status", json!({})),
        named_request("query-two", "swarm_collect", json!({})),
        named_request(
            "query-three",
            "pool_manage",
            json!({"action":"list_accounts"}),
        ),
        named_request("query-four", "pool_status", json!({})),
        named_request("query-overflow", "pool_status", json!({})),
        named_request("write-three", "swarm_send", json!({})),
    ] {
        send(&mut input, packet)?;
    }
    drop(input);

    for id in ["initialize", "before", "still-before"] {
        let (request, reply) = observed(&mut calls).await?;
        assert_eq!(request["id"], id);
        check_no_call(&mut calls).await;
        respond(reply, StatusCode::OK)?;
    }
    let (notification, reply) = observed(&mut calls).await?;
    assert_eq!(notification["method"], "notifications/initialized");
    assert!(notification.get("id").is_none());
    check_no_call(&mut calls).await;
    respond(reply, StatusCode::ACCEPTED)?;

    let queries = ["query-one", "query-two", "query-three", "query-four"];
    let mut concurrent = HashMap::new();
    for _ in 0..=queries.len() {
        let (request, reply) = observed(&mut calls).await?;
        let id = request["id"].as_str().context("缺少回环请求编号")?;
        assert!(id == "write-one" || queries.contains(&id));
        assert!(concurrent.insert(id.to_owned(), reply).is_none());
    }
    let mut seen = HashSet::new();
    while !seen.contains("query-overflow") {
        let reply = timeout(Duration::from_secs(6), replies.recv())
            .await?
            .context("四条查询仍在途时缺少超额回包")??;
        verify_reply(&mut seen, reply)?;
    }
    for query in queries {
        respond(
            concurrent.remove(query).context("查询未并发到达")?,
            StatusCode::OK,
        )?;
    }
    while !queries.iter().all(|query| seen.contains(*query)) {
        let reply = timeout(Duration::from_secs(6), replies.recv())
            .await?
            .context("首笔写入未完成时缺少查询回包")??;
        verify_reply(&mut seen, reply)?;
        assert!(!seen.contains("write-one"), "首笔写入尚未放行");
    }
    check_no_call(&mut calls).await;
    respond(
        concurrent.remove("write-one").context("缺少首个写请求")?,
        StatusCode::OK,
    )?;

    let (request, reply) = observed(&mut calls).await?;
    assert_eq!(request["id"], "write-two");
    check_no_call(&mut calls).await;
    respond(reply, StatusCode::UNAUTHORIZED)?;
    let (request, reply) = observed(&mut calls).await?;
    assert_eq!(request["id"], "write-three");
    respond(reply, StatusCode::OK)?;

    while let Some(reply) = timeout(Duration::from_secs(6), replies.recv()).await? {
        verify_reply(&mut seen, reply?)?;
    }
    assert_eq!(seen.len(), 11);
    assert!(process.0.wait()?.success());
    assert!(calls.try_recv().is_err());
    reader
        .join()
        .map_err(|_| anyhow::anyhow!("回包读取线程异常退出"))?;
    server.abort();
    let _ = server.await;
    Ok(())
}

async fn take_request(listener: &TcpListener) -> Result<(tokio::net::TcpStream, Value)> {
    let (stream, _) = listener.accept().await?;
    let mut stream = AsyncBufReader::new(stream);
    let mut length = None;
    loop {
        let mut line = String::new();
        ensure!(stream.read_line(&mut line).await? > 0, "回环请求头不完整");
        if line == "\r\n" {
            break;
        }
        if let Some((name, value)) = line.split_once(':')
            && name.eq_ignore_ascii_case("content-length")
        {
            length = Some(value.trim().parse()?);
        }
    }
    let mut body = vec![0; length.context("缺少回环请求长度")?];
    stream.read_exact(&mut body).await?;
    Ok((stream.into_inner(), serde_json::from_slice(&body)?))
}

#[tokio::test]
async fn lost_write_reply_is_not_replayed_and_blocks_later_writes_but_not_reads() -> Result<()> {
    use tokio::io::AsyncWriteExt;

    let directory = tempfile::tempdir()?;
    let app = App::open(directory.path(), json!({}))?;
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    publish_marker(&app, &token(), listener.local_addr()?.port())?;
    let mut process = launch(app.root(), "stdio")?;
    let mut input = process.0.stdin.take().context("缺少输入")?;
    let (mut replies, reader) = capture_output(&mut process)?;
    for packet in [
        named_request("sent", "swarm_spawn", json!({})),
        named_request("not-sent", "swarm_send", json!({})),
        named_request("check", "swarm_collect", json!({})),
    ] {
        send(&mut input, packet)?;
    }
    drop(input);

    let (connection, request) = timeout(Duration::from_secs(6), take_request(&listener)).await??;
    assert_eq!(request["id"], "sent");
    drop(connection);
    let (mut connection, request) =
        timeout(Duration::from_secs(6), take_request(&listener)).await??;
    assert_eq!(request["id"], "check");
    let reply = json!({"jsonrpc":"2.0","id":"check","result":{"checked":true}}).to_string();
    let response = format!(
        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{reply}",
        reply.len()
    );
    connection.write_all(response.as_bytes()).await?;
    connection.shutdown().await?;

    let mut packets = Vec::new();
    while let Some(reply) = timeout(Duration::from_secs(6), replies.recv()).await? {
        packets.push(reply?);
    }
    assert_eq!(packets.len(), 3);
    assert_eq!(packets[0]["id"], "sent");
    assert_eq!(
        packets[0]["error"]["data"]["code"],
        "STDIO_WRITE_OUTCOME_UNKNOWN"
    );
    assert_eq!(packets[1]["id"], "not-sent");
    assert_eq!(packets[1]["error"]["data"]["forwarded"], false);
    assert_eq!(packets[2]["id"], "check");
    assert_eq!(packets[2]["result"]["checked"], true);
    assert!(process.0.wait()?.success());
    assert!(
        timeout(Duration::from_millis(150), listener.accept())
            .await
            .is_err()
    );
    reader
        .join()
        .map_err(|_| anyhow::anyhow!("回包读取线程异常退出"))?;
    Ok(())
}
