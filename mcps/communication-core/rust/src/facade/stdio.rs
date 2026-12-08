use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::{self, BufRead, Write};
use std::sync::{Arc, Mutex, MutexGuard};
use std::thread;
use std::time::Duration;
use tokio::sync::{mpsc, oneshot};
use tokio::task::JoinSet;
use tokio::time::timeout;
use tokio_util::sync::CancellationToken;

use super::http_client::{supported_protocol, LATEST_PROTOCOL};
use super::Facade;

const MAX_LINE: usize = 8 * 1_024 * 1_024;
const MAX_ACTIVE_CALLS: usize = 128;
const SHUTDOWN_GRACE: Duration = Duration::from_millis(450);

enum Frame {
    Json(Vec<u8>),
    Oversized,
}

fn read_frame(input: &mut impl BufRead) -> io::Result<Option<Frame>> {
    let mut bytes = Vec::new();
    let mut oversized = false;
    loop {
        let current = input.fill_buf()?;
        if current.is_empty() {
            return Ok(None);
        }
        let newline = current.iter().position(|byte| *byte == b'\n');
        let count = newline.unwrap_or(current.len());
        if !oversized {
            if bytes.len() + count > MAX_LINE {
                bytes.clear();
                oversized = true;
            } else {
                bytes.extend_from_slice(&current[..count]);
            }
        }
        input.consume(count + usize::from(newline.is_some()));
        if newline.is_some() {
            return Ok(Some(if oversized {
                Frame::Oversized
            } else {
                Frame::Json(bytes)
            }));
        }
    }
}

fn rpc_error(id: Option<&Value>, code: i64, message: &'static str) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "error": { "code": code, "message": message } })
}

fn rpc_success(id: &Value, result: Value) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "result": result })
}

fn rpc_id(value: &Value) -> Option<Value> {
    if value.is_string() {
        return Some(value.clone());
    }
    let number = value.as_f64()?;
    (number.fract() == 0.0 && number.abs() <= 9_007_199_254_740_991.0).then(|| json!(number as i64))
}

fn is_valid_params(message: &Value, method: &str) -> bool {
    let Some(params) = message.get("params") else {
        return true;
    };
    params.is_object()
        && params.get("_meta").is_none_or(|meta| {
            meta.is_object()
                && meta
                    .get("progressToken")
                    .is_none_or(|token| rpc_id(token).is_some())
                && meta
                    .get("io.modelcontextprotocol/related-task")
                    .is_none_or(|task| task.get("taskId").is_some_and(Value::is_string))
        })
        && (method != "tools/call"
            || params.get("task").is_none_or(|task| {
                task.is_object() && task.get("ttl").is_none_or(Value::is_number)
            }))
}

fn is_valid_request_shape(message: &Value) -> bool {
    message.as_object().is_some_and(|object| {
        object
            .keys()
            .all(|key| matches!(key.as_str(), "jsonrpc" | "id" | "method" | "params"))
    })
}

async fn emit(output: &mpsc::Sender<Value>, stop: &CancellationToken, response: Value) {
    tokio::select! {
        _ = stop.cancelled() => {}
        result = output.send(response) => if result.is_err() { stop.cancel(); },
    }
}

type InFlight = Arc<Mutex<HashMap<String, CancellationToken>>>;

fn in_flight(calls: &InFlight) -> MutexGuard<'_, HashMap<String, CancellationToken>> {
    calls
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

struct Running {
    key: String,
    calls: InFlight,
}

impl Drop for Running {
    fn drop(&mut self) {
        in_flight(&self.calls).remove(&self.key);
    }
}

pub(super) async fn serve(facade: Arc<Facade>) -> i32 {
    let (arrived, mut input) = mpsc::channel(4);
    if thread::Builder::new()
        .name("facade-stdin".into())
        .spawn(move || {
            let source = io::stdin();
            let mut source = source.lock();
            while let Ok(Some(frame)) = read_frame(&mut source) {
                if arrived.blocking_send(frame).is_err() {
                    break;
                }
            }
        })
        .is_err()
    {
        eprintln!("communication-core facade startup failed");
        return 1;
    }
    let (output, mut outgoing) = mpsc::channel::<Value>(8);
    let (flushed, flushed_signal) = oneshot::channel();
    let stop = CancellationToken::new();
    let writer_stop = stop.clone();
    if thread::Builder::new()
        .name("facade-stdout".into())
        .spawn(move || {
            let sink = io::stdout();
            let mut sink = sink.lock();
            while let Some(message) = outgoing.blocking_recv() {
                if serde_json::to_writer(&mut sink, &message).is_err()
                    || sink.write_all(b"\n").is_err()
                    || sink.flush().is_err()
                {
                    writer_stop.cancel();
                    break;
                }
            }
            let _ = flushed.send(());
        })
        .is_err()
    {
        eprintln!("communication-core facade startup failed");
        return 1;
    }
    let signal_stop = stop.clone();
    let signal = tokio::spawn(async move {
        if tokio::signal::ctrl_c().await.is_ok() {
            signal_stop.cancel();
        }
    });
    let active: InFlight = Arc::default();
    let mut pending = JoinSet::new();
    loop {
        let frame = tokio::select! {
            _ = stop.cancelled() => break,
            _ = pending.join_next(), if !pending.is_empty() => continue,
            item = input.recv() => match item { Some(item) => item, None => break },
        };
        let Frame::Json(bytes) = frame else {
            emit(
                &output,
                &stop,
                rpc_error(None, -32600, "Request exceeds facade input limit"),
            )
            .await;
            continue;
        };
        if bytes.iter().all(u8::is_ascii_whitespace) {
            continue;
        }
        let request: Value = match serde_json::from_slice(&bytes) {
            Ok(request) => request,
            Err(_) => {
                emit(&output, &stop, rpc_error(None, -32700, "Parse error")).await;
                continue;
            }
        };
        if request.get("jsonrpc").and_then(Value::as_str) != Some("2.0") {
            emit(&output, &stop, rpc_error(None, -32600, "Invalid Request")).await;
            continue;
        }
        let Some(method) = request.get("method").and_then(Value::as_str) else {
            if !(request.get("id").is_some()
                && (request.get("result").is_some() || request.get("error").is_some()))
            {
                emit(&output, &stop, rpc_error(None, -32600, "Invalid Request")).await;
            }
            continue;
        };
        if !is_valid_request_shape(&request) {
            emit(&output, &stop, rpc_error(None, -32600, "Invalid Request")).await;
            continue;
        }
        let Some(request_id) = request.get("id") else {
            if method == "notifications/cancelled"
                && is_valid_params(&request, method)
                && request
                    .pointer("/params/reason")
                    .is_none_or(Value::is_string)
            {
                if let Some(id) = request.pointer("/params/requestId").and_then(rpc_id) {
                    if let Some(entry) = in_flight(&active).get(&id.to_string()) {
                        entry.cancel();
                    }
                }
            }
            continue;
        };
        let Some(id) = rpc_id(request_id) else {
            emit(&output, &stop, rpc_error(None, -32600, "Invalid Request")).await;
            continue;
        };
        if !is_valid_params(&request, method) {
            emit(
                &output,
                &stop,
                rpc_error(Some(&id), -32602, "Invalid params"),
            )
            .await;
            continue;
        }
        let key = id.to_string();
        let duplicate = in_flight(&active).contains_key(&key);
        if duplicate {
            emit(
                &output,
                &stop,
                rpc_error(None, -32600, "Duplicate active request ID"),
            )
            .await;
            continue;
        }
        let response = match method {
            "initialize" => initialize(&facade, &request, &id),
            "ping" => rpc_success(&id, json!({})),
            "tools/list" => rpc_success(&id, json!({ "tools": facade.catalog.definitions() })),
            "tools/call" => {
                let ready = request
                    .pointer("/params/name")
                    .and_then(Value::as_str)
                    .filter(|_| {
                        request
                            .pointer("/params/arguments")
                            .is_none_or(Value::is_object)
                    });
                if ready.is_none() {
                    rpc_error(Some(&id), -32602, "Invalid params")
                } else if in_flight(&active).len() >= MAX_ACTIVE_CALLS {
                    rpc_error(Some(&id), -32603, "Facade has too many active requests")
                } else {
                    let cancel = facade.lifetime.child_token();
                    in_flight(&active).insert(key.clone(), cancel.clone());
                    let owned = Running {
                        key,
                        calls: Arc::clone(&active),
                    };
                    let facade = Arc::clone(&facade);
                    let output = output.clone();
                    let stop = stop.clone();
                    pending.spawn(async move {
                        let _owned = owned;
                        let name = request
                            .pointer("/params/name")
                            .and_then(Value::as_str)
                            .unwrap_or_default();
                        let result = facade
                            .call_tool(name, request.pointer("/params/arguments"), &cancel)
                            .await;
                        if !cancel.is_cancelled() {
                            emit(&output, &stop, rpc_success(&id, result)).await;
                        }
                    });
                    continue;
                }
            }
            _ => rpc_error(Some(&id), -32601, "Method not found"),
        };
        emit(&output, &stop, response).await;
    }
    facade.lifetime.cancel();
    signal.abort();
    drop(input);
    drop(output);
    if timeout(SHUTDOWN_GRACE, async {
        while pending.join_next().await.is_some() {}
        let _ = flushed_signal.await;
    })
    .await
    .is_err()
    {
        pending.abort_all();
    }
    0
}

fn initialize(facade: &Facade, request: &Value, id: &Value) -> Value {
    let version = request
        .pointer("/params/protocolVersion")
        .and_then(Value::as_str);
    if version.is_none()
        || !request
            .pointer("/params/capabilities")
            .is_some_and(Value::is_object)
        || request
            .pointer("/params/clientInfo/name")
            .and_then(Value::as_str)
            .is_none()
        || request
            .pointer("/params/clientInfo/version")
            .and_then(Value::as_str)
            .is_none()
    {
        return rpc_error(Some(id), -32602, "Invalid params");
    }
    rpc_success(
        id,
        json!({
            "protocolVersion": version.filter(|value| supported_protocol(value)).unwrap_or(LATEST_PROTOCOL),
            "capabilities": { "tools": {} },
            "serverInfo": facade.catalog.server_info(),
            "instructions": facade.catalog.instructions(),
        }),
    )
}
