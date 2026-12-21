mod browse;
mod collect;
pub(crate) mod dashboard;
mod manage;
pub(crate) mod pool;
pub(crate) mod reroute;
mod schema;
pub(crate) mod tasks;

#[cfg(test)]
mod attachment_test;
#[cfg(test)]
mod tests;

use crate::{App, Tx, ident, sha, text};
use anyhow::{Result, bail, ensure};
use serde_json::{Value, json};
use std::collections::BTreeSet;

pub(crate) use manage::caps_error;
pub(crate) use pool::validate_dot_effort;

const DEFAULT_BYTES: usize = 3_800;
const MAX_BATCH: usize = 16;

pub fn tools() -> Value {
    schema::tools()
}

pub fn pool_status(app: &App) -> Result<Value> {
    pool::status(app, true, true)
}

pub(crate) async fn call_with_budget(
    app: &App,
    name: &str,
    args: &Value,
    envelope: usize,
) -> Result<Value> {
    if name == "swarm_collect" {
        ensure!(args.is_object(), "INVALID_ARGUMENT 参数必须是对象");
        collect::collect_with_budget(app, args, envelope).await
    } else {
        call(app, name, args).await
    }
}

pub async fn call(app: &App, name: &str, args: &Value) -> Result<Value> {
    ensure!(args.is_object(), "INVALID_ARGUMENT 参数必须是对象");
    match name {
        "pool_status" => blocking(app, args, pool_status_tool).await,
        "swarm_spawn" => blocking(app, args, tasks::spawn).await,
        "swarm_send" => blocking(app, args, tasks::send).await,
        "swarm_collect" => collect::collect(app, args).await,
        "swarm_release" => blocking(app, args, tasks::release).await,
        "pool_manage" => manage::manage(app, args).await,
        _ => bail!("UNKNOWN_TOOL 未知本地工具"),
    }
}

fn pool_status_tool(app: &App, args: &Value) -> Result<Value> {
    pool::status(
        app,
        flag(args, "include_usage", true)?,
        flag(args, "include_slots", false)?,
    )
}

async fn blocking(
    app: &App,
    args: &Value,
    run: fn(&App, &Value) -> Result<Value>,
) -> Result<Value> {
    let app = app.clone();
    let args = args.clone();
    tokio::task::spawn_blocking(move || run(&app, &args))
        .await
        .map_err(|_| anyhow::anyhow!("LOCAL_OPERATION_FAILED 本地操作中断"))?
}

fn optional_text<'arg>(
    args: &'arg Value,
    key: &str,
    max_bytes: usize,
) -> Result<Option<&'arg str>> {
    match args.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(value)) if !value.trim().is_empty() && value.len() <= max_bytes => {
            Ok(Some(value))
        }
        _ => bail!("INVALID_ARGUMENT {key} 必须是非空字符串且不超过 {max_bytes} 字节"),
    }
}

fn required_id<'arg>(args: &'arg Value, key: &str) -> Result<&'arg str> {
    let value = text(args, key)?;
    ensure!(ident(value), "INVALID_ARGUMENT {key} 标识不合法");
    Ok(value)
}

fn optional_id<'arg>(args: &'arg Value, key: &str) -> Result<Option<&'arg str>> {
    let value = optional_text(args, key, 96)?;
    ensure!(value.is_none_or(ident), "INVALID_ARGUMENT {key} 标识不合法");
    Ok(value)
}

fn uint(args: &Value, key: &str, default: u64, min: u64, max: u64) -> Result<u64> {
    let value = match args.get(key) {
        None | Some(Value::Null) => default,
        Some(value) => value
            .as_u64()
            .ok_or_else(|| anyhow::anyhow!("INVALID_ARGUMENT {key} 必须是非负整数"))?,
    };
    ensure!(
        (min..=max).contains(&value),
        "INVALID_ARGUMENT {key} 超出范围"
    );
    Ok(value)
}

fn flag(args: &Value, key: &str, default: bool) -> Result<bool> {
    match args.get(key) {
        None | Some(Value::Null) => Ok(default),
        Some(value) => value
            .as_bool()
            .ok_or_else(|| anyhow::anyhow!("INVALID_ARGUMENT {key} 必须是布尔值")),
    }
}

fn task_ids<'arg>(args: &'arg Value, key: &str) -> Result<Vec<&'arg str>> {
    let list = args[key]
        .as_array()
        .ok_or_else(|| anyhow::anyhow!("INVALID_ARGUMENT {key} 必须是数组"))?;
    ensure!(
        (1..=MAX_BATCH).contains(&list.len()),
        "INVALID_ARGUMENT {key} 须包含 1 至 {MAX_BATCH} 个标识"
    );
    let mut unique = BTreeSet::new();
    let mut ids = Vec::with_capacity(list.len());
    for item in list {
        let id = item
            .as_str()
            .filter(|id| ident(id))
            .ok_or_else(|| anyhow::anyhow!("INVALID_ARGUMENT {key} 存在不合法标识"))?;
        ensure!(unique.insert(id), "INVALID_ARGUMENT {key} 存在重复标识");
        ids.push(id);
    }
    Ok(ids)
}

fn task(tx: &Tx<'_>, id: &str) -> Result<Value> {
    tx.get(&format!("task:{id}"))?
        .filter(|task| !crate::sampling::is_sample(task))
        .ok_or_else(|| anyhow::anyhow!("TASK_NOT_FOUND 任务不存在"))
}

fn revise(task: &mut Value) -> Result<()> {
    let revision = task["revision"].as_u64().unwrap_or_default();
    task["revision"] = json!(
        revision
            .checked_add(1)
            .ok_or_else(|| anyhow::anyhow!("REVISION_EXHAUSTED 任务版本已达上限"))?
    );
    Ok(())
}

fn idempotency(args: &Value, operation: &str) -> Result<Option<(String, String)>> {
    let Some(key) = optional_text(args, "idempotency_key", 160)? else {
        return Ok(None);
    };
    let mut request = args.clone();
    if let Some(object) = request.as_object_mut() {
        object.remove("idempotency_key");
    }
    Ok(Some((
        format!("idem:local:{operation}:{}", sha(key)),
        sha(serde_json::to_vec(&request)?),
    )))
}

fn replay(tx: &Tx<'_>, key: Option<&(String, String)>) -> Result<Option<Value>> {
    let Some((key, fingerprint)) = key else {
        return Ok(None);
    };
    let Some(record) = tx.get(key)? else {
        return Ok(None);
    };
    ensure!(
        record["fingerprint"].as_str() == Some(fingerprint.as_str()),
        "IDEMPOTENCY_CONFLICT 同一个幂等键已用于不同请求"
    );
    Ok(Some(record["response"].clone()))
}

fn remember(tx: &mut Tx<'_>, key: Option<&(String, String)>, response: &Value) -> Result<()> {
    if let Some((key, fingerprint)) = key {
        tx.put(
            key,
            &json!({ "fingerprint": fingerprint, "response": response }),
        )?;
    }
    Ok(())
}

fn size(value: &Value) -> usize {
    serde_json::to_vec(value).map_or(usize::MAX, |bytes| bytes.len())
}

fn excerpt(value: &str, max_bytes: usize, tail: bool) -> &str {
    if value.len() <= max_bytes {
        value
    } else if tail {
        &value[value.ceil_char_boundary(value.len() - max_bytes)..]
    } else {
        &value[..value.floor_char_boundary(max_bytes)]
    }
}
