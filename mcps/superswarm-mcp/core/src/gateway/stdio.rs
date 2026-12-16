use super::{LOCAL_MAX, forward};
use crate::rpc;
use anyhow::{Result, ensure};
use serde_json::{Value, json};
use std::{
    io::{BufRead, Read, Write},
    path::Path,
    time::Duration,
};
use tokio::{sync::mpsc, task::JoinSet};

const MAX_WAITERS: usize = 8;

fn read_frame(reader: &mut impl BufRead) -> Result<Vec<u8>> {
    let mut frame = Vec::new();
    let length = reader
        .take((LOCAL_MAX + 1) as u64)
        .read_until(b'\n', &mut frame)?;
    ensure!(length <= LOCAL_MAX, "调用超出本机输入上限。");
    Ok(frame)
}

fn input() -> Result<mpsc::Receiver<Result<Vec<u8>>>> {
    let (sender, receiver) = mpsc::channel(1);
    std::thread::Builder::new()
        .name("stdio-input".into())
        .spawn(move || {
            let mut reader = std::io::stdin().lock();
            loop {
                let frame = read_frame(&mut reader);
                if frame.as_ref().is_ok_and(Vec::is_empty) {
                    return;
                }
                let failed = frame.is_err();
                if sender.blocking_send(frame).is_err() || failed {
                    return;
                }
            }
        })?;
    Ok(receiver)
}

fn waiting_query(request: &Value) -> bool {
    request["jsonrpc"] == "2.0"
        && request["method"] == "tools/call"
        && request
            .get("id")
            .is_some_and(|id| id.is_string() || id.is_number() || id.is_null())
        && request["params"]["name"] == "swarm_collect"
        && request["params"]["arguments"]["wait_seconds"]
            .as_u64()
            .is_some_and(|seconds| (1..=30).contains(&seconds))
}

fn output(reply: Value) -> Result<()> {
    if !reply.is_null() {
        let mut stdout = std::io::stdout().lock();
        writeln!(stdout, "{reply}")?;
        stdout.flush()?;
    }
    Ok(())
}

async fn relay(client: &reqwest::Client, root: &Path, body: Vec<u8>, id: Option<Value>) -> Value {
    match forward(client, root, &root.join("state/control.json"), body).await {
        Ok(value) => value,
        Err(_) if id.is_none() => Value::Null,
        Err(_) => json!({"jsonrpc":"2.0","id":id,"error":{"code":-32000,
            "message":"本机服务不可用或回执丢失，请确认服务状态并按原编号查询，勿重复派单。"}}),
    }
}

pub(super) async fn run(root: &Path) -> Result<()> {
    let client = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(50))
        .build()?;
    let mut receiver = input()?;
    let mut waiting = JoinSet::<(usize, Value)>::new();
    let mut held_bytes = 0usize;
    let input_result = loop {
        let frame = tokio::select! {
            biased;
            Some(result) = waiting.join_next(), if !waiting.is_empty() => {
                let (bytes, reply) = result?;
                output(reply)?;
                held_bytes -= bytes;
                continue;
            }
            frame = receiver.recv() => match frame {
                Some(Ok(frame)) => frame,
                Some(Err(error)) => break Err(error),
                None => break Ok(()),
            }
        };
        if frame.iter().all(u8::is_ascii_whitespace) {
            continue;
        }
        let request = serde_json::from_slice::<Value>(&frame).unwrap_or_default();
        let background = waiting_query(&request);
        let id = request.get("id").cloned();
        drop(request);
        if !background {
            output(relay(&client, root, frame, id).await)?;
        } else if waiting.len() >= MAX_WAITERS || held_bytes + frame.len() > LOCAL_MAX {
            let error = rpc::tool_error(&anyhow::anyhow!("COLLECT_WAIT_BUSY"), false);
            output(json!({"jsonrpc":"2.0", "id":id, "result":error}))?;
        } else {
            let path = root.to_owned();
            let connection = client.clone();
            let bytes = frame.len();
            held_bytes += bytes;
            waiting.spawn(async move { (bytes, relay(&connection, &path, frame, id).await) });
        }
    };
    while let Some(result) = waiting.join_next().await {
        output(result?.1)?;
    }
    input_result
}
