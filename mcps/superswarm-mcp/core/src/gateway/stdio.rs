use super::{LOCAL_MAX, forward};
use crate::rpc;
use anyhow::{Result, ensure};
use serde_json::{Value, json};
use std::{
    collections::VecDeque,
    io::{BufRead, Read, Write},
    path::Path,
    sync::Arc,
    time::Duration,
};
use tokio::{sync::mpsc, task::JoinSet};

pub(super) mod control;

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

fn output(reply: Value) -> Result<()> {
    if !reply.is_null() {
        let mut stdout = std::io::stdout().lock();
        writeln!(stdout, "{reply}")?;
        stdout.flush()?;
    }
    Ok(())
}

#[derive(Debug)]
pub(super) struct UnconfirmedForward;

impl std::fmt::Display for UnconfirmedForward {
    fn fmt(&self, output: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        output.write_str("STDIO_FORWARD_UNCONFIRMED")
    }
}

fn relay_reply(result: Result<Option<Value>>, id: Option<Value>, uncertain_write: bool) -> Value {
    match result {
        Ok(value) => value.unwrap_or_default(),
        Err(_) if id.is_none() => Value::Null,
        Err(_) if uncertain_write => json!({"jsonrpc":"2.0","id":id,"error":{"code":-32000,
            "message":"写入回执丢失，本连接已停发后续写入。请按原编号核实结果，勿重复派单。",
            "data":{"code":"STDIO_WRITE_OUTCOME_UNKNOWN","forwarded":null}}}),
        Err(_) => json!({"jsonrpc":"2.0","id":id,"error":{"code":-32000,
            "message":"本机服务不可用或回执丢失，请确认服务状态并按原编号查询，勿重复派单。"}}),
    }
}

fn blocked_write(id: Option<Value>) -> Value {
    match id {
        Some(id) => json!({"jsonrpc":"2.0","id":id,"error":{"code":-32000,
            "message":"前一笔写入结果待核，本次未转发。核实后重新连接以恢复写入。",
            "data":{"code":"STDIO_WRITE_BLOCKED","forwarded":false}}}),
        None => Value::Null,
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Lane {
    Serial,
    Query,
    Waiting,
}

impl Lane {
    fn limit(self) -> usize {
        match self {
            Self::Serial => 16,
            Self::Query => 4,
            Self::Waiting => 8,
        }
    }

    fn busy(self, id: Option<Value>) -> Value {
        let Some(id) = id else {
            return Value::Null;
        };
        let (code, message) = match self {
            Self::Waiting => {
                let error = rpc::tool_error(&anyhow::anyhow!("COLLECT_WAIT_BUSY"), false);
                return json!({"jsonrpc":"2.0","id":id,"result":error});
            }
            Self::Serial => ("STDIO_WRITE_BUSY", "本机串行队列已满，本次未转发。"),
            Self::Query => ("STDIO_READ_BUSY", "本机查询通道已满，本次未转发。"),
        };
        json!({"jsonrpc":"2.0","id":id,"error":{"code":-32000,"message":message,
            "data":{"code":code,"forwarded":false}}})
    }
}

fn lane(request: &Value) -> Lane {
    let params = &request["params"];
    let args = &params["arguments"];
    match request["method"].as_str() {
        Some("ping" | "tools/list" | "server/discover") => Lane::Query,
        Some("tools/call") => match params["name"].as_str() {
            Some("swarm_collect")
                if args["wait_seconds"]
                    .as_u64()
                    .is_some_and(|seconds| (1..=30).contains(&seconds)) =>
            {
                Lane::Waiting
            }
            Some("pool_status" | "swarm_collect") => Lane::Query,
            Some("pool_manage")
                if matches!(
                    args["action"].as_str(),
                    Some("list_accounts" | "list_runners" | "export_usage")
                ) =>
            {
                Lane::Query
            }
            _ => Lane::Serial,
        },
        _ => Lane::Serial,
    }
}

#[derive(Default)]
enum Handshake {
    #[default]
    Pending,
    AwaitingNotification,
    Ready,
}

struct Frame {
    body: Vec<u8>,
    id: Option<Value>,
    may_write: bool,
}

#[derive(Default)]
struct Usage {
    frames: usize,
    bytes: usize,
}

type Completion = (Lane, usize, Value, bool);

struct Scheduler {
    client: reqwest::Client,
    control: Arc<control::ControlCache>,
    active: JoinSet<Completion>,
    pending: VecDeque<Frame>,
    usage: [Usage; 3],
    serial_active: bool,
    write_blocked: bool,
}

impl Scheduler {
    fn submit(&mut self, lane: Lane, frame: Frame) -> Result<()> {
        if self.write_blocked && frame.may_write {
            return output(blocked_write(frame.id));
        }
        let usage = &mut self.usage[lane as usize];
        if usage.frames == lane.limit() || usage.bytes + frame.body.len() > LOCAL_MAX {
            return output(lane.busy(frame.id));
        }
        usage.frames += 1;
        usage.bytes += frame.body.len();
        if lane == Lane::Serial && self.serial_active {
            self.pending.push_back(frame);
        } else {
            self.start(lane, frame);
        }
        Ok(())
    }

    fn start(&mut self, lane: Lane, frame: Frame) {
        if lane == Lane::Serial {
            self.serial_active = true;
        }
        let client = self.client.clone();
        let control = Arc::clone(&self.control);
        self.active.spawn(async move {
            let bytes = frame.body.len();
            let result = forward(&client, &control, frame.body).await;
            let uncertain_write = frame.may_write
                && result
                    .as_ref()
                    .is_err_and(|error| error.is::<UnconfirmedForward>());
            let reply = relay_reply(result, frame.id, uncertain_write);
            (lane, bytes, reply, uncertain_write)
        });
    }

    fn release(&mut self, lane: Lane, bytes: usize) {
        let usage = &mut self.usage[lane as usize];
        usage.frames -= 1;
        usage.bytes -= bytes;
    }

    fn finish(&mut self, (lane, bytes, reply, uncertain_write): Completion) -> Result<()> {
        self.release(lane, bytes);
        self.write_blocked |= uncertain_write;
        output(reply)?;
        if lane == Lane::Serial {
            self.serial_active = false;
            while let Some(next) = self.pending.pop_front() {
                if self.write_blocked && next.may_write {
                    self.release(lane, next.body.len());
                    output(blocked_write(next.id))?;
                } else {
                    self.start(lane, next);
                    break;
                }
            }
        }
        Ok(())
    }

    async fn drain(&mut self) -> Result<()> {
        while let Some(completed) = self.active.join_next().await {
            self.finish(completed?)?;
        }
        Ok(())
    }
}

pub(super) async fn run(root: &Path) -> Result<()> {
    let client = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .retry(reqwest::retry::never())
        .timeout(Duration::from_secs(90))
        .build()?;
    let mut scheduler = Scheduler {
        client,
        control: Arc::new(control::ControlCache::new(root)),
        active: JoinSet::new(),
        pending: VecDeque::new(),
        usage: Default::default(),
        serial_active: false,
        write_blocked: false,
    };
    let mut receiver = input()?;
    let mut handshake = Handshake::default();
    let input_result = loop {
        let body = tokio::select! {
            biased;
            Some(completed) = scheduler.active.join_next(), if !scheduler.active.is_empty() => {
                scheduler.finish(completed?)?;
                continue;
            }
            frame = receiver.recv() => match frame {
                Some(Ok(frame)) => frame,
                Some(Err(error)) => break Err(error),
                None => break Ok(()),
            }
        };
        if body.iter().all(u8::is_ascii_whitespace) {
            continue;
        }
        let request = serde_json::from_slice::<Value>(&body).unwrap_or_default();
        if let Some(error) = crate::rpc::oversized_collect_id(&request) {
            output(error)?;
            continue;
        }
        let id = request.get("id").cloned();
        let valid_id = id
            .as_ref()
            .is_some_and(|id| id.is_string() || id.is_number() || id.is_null());
        let rpc = request["jsonrpc"] == "2.0";
        let initialize = rpc && valid_id && request["method"] == "initialize";
        let initialized = rpc && id.is_none() && request["method"] == "notifications/initialized";
        let operation = if rpc && valid_id {
            lane(&request)
        } else {
            Lane::Serial
        };
        let lane = if matches!(handshake, Handshake::Ready) {
            operation
        } else {
            Lane::Serial
        };
        drop(request);
        if initialize || initialized {
            scheduler.drain().await?;
            let response = forward(&scheduler.client, &scheduler.control, body).await;
            if initialize {
                handshake = if response.as_ref().is_ok_and(|reply| {
                    reply.as_ref().is_some_and(|reply| {
                        reply.get("id") == id.as_ref()
                            && reply["result"]["protocolVersion"].is_string()
                    })
                }) {
                    Handshake::AwaitingNotification
                } else {
                    Handshake::Pending
                };
            } else if matches!(handshake, Handshake::AwaitingNotification)
                && matches!(response, Ok(None))
            {
                handshake = Handshake::Ready;
            }
            output(relay_reply(response, id, false))?;
        } else {
            scheduler.submit(
                lane,
                Frame {
                    body,
                    id,
                    may_write: rpc && valid_id && operation == Lane::Serial,
                },
            )?;
        }
    };
    scheduler.drain().await?;
    input_result
}
