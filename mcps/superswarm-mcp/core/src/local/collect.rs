use super::{
    DEFAULT_BYTES, MAX_BATCH, excerpt, flag, optional_id, optional_text, required_id, size, task,
    task_ids, uint,
};
use crate::lifecycle::{compare_runtime, verified_value, visible_verification};
use crate::{App, Tx, active, now, phase, sha};
use anyhow::{Result, bail, ensure};
use serde_json::{Map, Value, json};
use std::{
    fs,
    io::{Read, Write},
    time::Duration,
};
use tokio::time::{Instant, sleep};

mod compact;
#[cfg(test)]
mod tests;

const USAGE_FIELDS: [&str; 20] = [
    "task_id",
    "status",
    "provider",
    "slot_id",
    "created_at",
    "claimed_at",
    "completed_at",
    "wall_duration_ms",
    "claimed_duration_ms",
    "active_agent_seconds",
    "gateway_visible_bytes_in",
    "gateway_visible_bytes_out",
    "gateway_visible_tokens_floor",
    "artifact_count",
    "artifact_total_bytes",
    "retry_count",
    "cooldown_until",
    "estimated_cloud_tokens",
    "provider_quota_observation",
    "usage_basis",
];

fn usage_view(record: &Value) -> Value {
    if record.is_null() {
        return Value::Null;
    }
    let mut result = json!({});
    for key in USAGE_FIELDS {
        if let Some(value) = record.get(key) {
            result[key] = value.clone();
        }
    }
    result["requested_runtime"] = runtime(&record["requested_runtime"]);
    let verified = verified_runtime(record);
    result["verified_runtime"] = runtime(&verified);
    if let Some(object) = result.as_object_mut() {
        object.extend(visible_verification(record, &verified));
    }
    if result["provider_quota_observation"].is_null() {
        result["provider_quota_observation"] = json!("unknown");
    }
    result
}

fn runtime(runtime: &Value) -> Value {
    if runtime.is_null() {
        return Value::Null;
    }
    let mut selected = json!({});
    for field in [
        "provider",
        "model",
        "mode",
        "effort",
        "requested_model",
        "requested_mode",
        "requested_effort",
        "verified_model",
        "verified_mode",
        "verified_effort",
    ] {
        if let Some(value) = runtime[field].as_str() {
            selected[field] = json!(excerpt(value, 80, false));
        }
    }
    for field in [
        "subagent_count",
        "requested_subagent_count",
        "verified_subagent_count",
    ] {
        if let Some(value) = runtime[field].as_u64() {
            selected[field] = json!(value);
        }
    }
    selected
}

fn verified_runtime(record: &Value) -> Value {
    let mut runtime = record["verified_runtime"].clone();
    if let Some(object) = runtime.as_object_mut() {
        for field in ["model", "mode", "effort", "subagent_count"] {
            let alias = format!("verified_{field}");
            let value = verified_value(record, field);
            if value.is_null() {
                object.remove(field);
                object.remove(&alias);
            } else {
                object.insert(field.to_owned(), value.clone());
                if let Some(alias_value) = object.get_mut(&alias) {
                    *alias_value = value.clone();
                }
            }
        }
    }
    runtime
}

fn runtime_comparison(task: &Value, verified: &Value) -> (Option<bool>, Map<String, Value>) {
    let comparison = json!({
        "requested_runtime": task["requested_runtime"], "verified_runtime": verified,
        "model": task["model"], "mode": task["mode"], "effort": task["effort"],
        "subagent_count": task["subagent_count"],
    });
    let (mismatch, fields) = compare_runtime(&comparison);
    let mut metadata = visible_verification(task, verified);
    if metadata.is_empty() {
        let source = if fields.is_empty() {
            "unverified"
        } else if task["verification_source"] == "runner_dom" {
            "runner_dom"
        } else {
            "unknown"
        };
        metadata.insert("verification_source".into(), json!(source));
        metadata.insert("verified_fields".into(), json!(fields));
    }
    (mismatch, metadata)
}

fn task_error(task: &Value) -> Value {
    if let Some(reason) = crate::lifecycle::StopReason::from_task(task) {
        let (code, message) = reason.description();
        return json!({"code":code,"message":message});
    }
    if phase(task) == "failed" && (task["error"]["code"] == 429 || task["error"] == "429") {
        return json!({"code":"ACCOUNT_COOLDOWN","message":"任务因账号限额结束。","cooldown_until":task["cooldown_until"]});
    }
    let known = task["error"]["code"]
        .as_str()
        .or_else(|| task["error"].as_str());
    let (code, message) = match (phase(task), known) {
        ("unknown_needs_reconcile", _) => ("UNKNOWN_NEEDS_RECONCILE", "发送结果待核，勿重发。"),
        ("cancelled", _) => ("TASK_CANCELLED", "任务已取消。"),
        ("expired", _) => ("LEASE_EXPIRED", "租约到期，已提交成果仍可取回。"),
        ("failed", Some("RATE_LIMITED" | "QUOTA_EXHAUSTED")) => {
            ("ACCOUNT_COOLDOWN", "任务因账号限额结束。")
        }
        ("failed", Some("ARTIFACT_CONFLICT")) => ("ARTIFACT_CONFLICT", "产物核对失败。"),
        ("failed", _) => ("TASK_FAILED", "执行失败，可查看已提交产物。"),
        _ => return Value::Null,
    };
    json!({ "code": code, "message": message })
}

#[derive(Default)]
pub(super) struct KnownTotal(Option<u128>);

impl KnownTotal {
    pub(super) fn add(&mut self, value: Option<u64>) {
        if let Some(value) = value {
            *self.0.get_or_insert(0) += u128::from(value);
        }
    }

    pub(super) fn value(&self) -> Option<u64> {
        self.0.and_then(|total| u64::try_from(total).ok())
    }
}

#[derive(Default)]
pub(super) struct UsageMeasures {
    pub(super) estimates: usize,
    pub(super) timed_tasks: usize,
    pub(super) estimated_tokens: KnownTotal,
    pub(super) bytes_in: KnownTotal,
    pub(super) bytes_out: KnownTotal,
    pub(super) token_floor: KnownTotal,
    claimed_millis: KnownTotal,
}

impl UsageMeasures {
    pub(super) fn record(&mut self, record: &Value) {
        let estimate = record["estimated_cloud_tokens"]["value"].as_u64();
        self.estimates += usize::from(estimate.is_some());
        self.estimated_tokens.add(estimate);
        let claimed_millis = record["claimed_duration_ms"].as_u64().or_else(|| {
            record["active_agent_seconds"]
                .as_f64()
                .filter(|seconds| *seconds >= 0.0)
                .map(|seconds| (seconds * 1000.0).round())
                .filter(|millis| (0.0..u64::MAX as f64).contains(millis))
                .map(|millis| millis as u64)
        });
        self.timed_tasks += usize::from(claimed_millis.is_some());
        self.claimed_millis.add(claimed_millis);
        self.bytes_in
            .add(record["gateway_visible_bytes_in"].as_u64());
        self.bytes_out
            .add(record["gateway_visible_bytes_out"].as_u64());
        self.token_floor
            .add(record["gateway_visible_tokens_floor"].as_u64());
    }

    pub(super) fn active_seconds(&self) -> Option<f64> {
        self.claimed_millis
            .value()
            .map(|millis| millis as f64 / 1000.0)
    }
}

#[derive(Default)]
struct ProviderTotals {
    records: usize,
    completed: usize,
    measures: UsageMeasures,
}

impl ProviderTotals {
    fn view(&self) -> Value {
        json!({
            "records": self.records,
            "completed": self.completed,
            "gateway_visible_tokens_floor": self.measures.token_floor.value(),
            "estimated_cloud_tokens": self.measures.estimated_tokens.value(),
            "estimates": self.measures.estimates,
            "active_agent_seconds": self.measures.active_seconds(),
            "timed_tasks": self.measures.timed_tasks,
            "provider_quota_observation": "unknown",
        })
    }
}

pub(super) fn usage_totals(tx: &Tx<'_>) -> Result<Value> {
    let mut cursor = "usage:".to_owned();
    let mut dot = ProviderTotals::default();
    let mut gemini = ProviderTotals::default();
    loop {
        let records = tx.page("usage:", &cursor, 32)?;
        if records.is_empty() {
            break;
        }
        for (key, record) in records {
            cursor = key;
            let counter = match record["provider"].as_str() {
                Some("dot") => &mut dot,
                Some("gemini_web") => &mut gemini,
                _ => continue,
            };
            counter.records += 1;
            counter.completed += usize::from(record["status"] == "completed");
            counter.measures.record(&record);
        }
    }
    Ok(json!({ "dot": dot.view(), "gemini_web": gemini.view() }))
}

pub(super) fn export_usage(app: &App, args: &Value) -> Result<Value> {
    let after = optional_id(args, "after")?;
    let provider = optional_text(args, "provider", 16)?;
    ensure!(
        provider.is_none_or(|provider| matches!(provider, "dot" | "gemini_web")),
        "INVALID_ARGUMENT provider 不支持"
    );
    let since = uint(args, "since", 0, 0, u64::MAX)?;
    let limit = uint(args, "limit", 8, 1, 32)? as usize;
    app.read(|tx| {
        let mut cursor = format!("usage:{}", after.unwrap_or_default());
        let mut rows = Vec::new();
        let mut used = 128usize;
        let mut previous = None;
        loop {
            let page = tx.page("usage:", &cursor, 32)?;
            if page.is_empty() {
                break;
            }
            for (key, record) in page {
                let matches = record["completed_at"].as_u64().unwrap_or_default() >= since
                    && provider.is_none_or(|choice| record["provider"] == choice);
                if matches {
                    let row = usage_view(&record);
                    let item_size = size(&row).saturating_add(1);
                    if rows.len() >= limit
                        || (!rows.is_empty() && used.saturating_add(item_size) > DEFAULT_BYTES)
                    {
                        return Ok(json!({ "ok": true, "records": rows, "next_cursor": previous }));
                    }
                    ensure!(
                        used.saturating_add(item_size) <= DEFAULT_BYTES,
                        "USAGE_RECORD_TOO_LARGE 用量记录超出安全响应预算"
                    );
                    rows.push(row);
                    used += item_size;
                    previous = Some(key[6..].to_owned());
                }
                cursor = key;
            }
        }
        Ok(json!({ "ok": true, "records": rows, "next_cursor": null }))
    })
}

struct Selection<'arg> {
    ids: Vec<&'arg str>,
    group: Option<&'arg str>,
    offset: usize,
    limit: usize,
}

struct Snapshot {
    tasks: Vec<(Value, Value)>,
    best: Value,
    more: bool,
}

fn best_key(group: &str) -> String {
    format!("iteration_best:{group}")
}

fn indexed_rounds(tx: &Tx<'_>, group: &str) -> Result<Vec<(u64, u64, String)>> {
    let prefix = format!("iteration:{group}:");
    let mut cursor = prefix.clone();
    let mut rows = Vec::new();
    loop {
        let page = tx.page(&prefix, &cursor, 32)?;
        if page.is_empty() {
            break;
        }
        for (key, _) in page {
            let id = &key[prefix.len()..];
            if let Some(task) = tx.get(&format!("task:{id}"))? {
                if let Some(round) = task["iteration"]["round_index"].as_u64() {
                    rows.push((
                        round,
                        task["created_at"].as_u64().unwrap_or_default(),
                        id.to_owned(),
                    ));
                }
            }
            cursor = key;
        }
    }
    rows.sort_unstable();
    Ok(rows)
}

impl Selection<'_> {
    fn snapshot(&self, app: &App, with_usage: bool) -> Result<Snapshot> {
        app.read(|tx| {
            let mut best = Value::Null;
            let selected = if let Some(group) = self.group {
                let rows = indexed_rounds(tx, group)?;
                ensure!(!rows.is_empty(), "ITERATION_GROUP_NOT_FOUND 迭代组没有记录");
                best = tx.get(&best_key(group))?.unwrap_or(Value::Null);
                rows.into_iter()
                    .skip(self.offset)
                    .take(self.limit + 1)
                    .map(|(_, _, id)| id)
                    .collect::<Vec<_>>()
            } else {
                self.ids
                    .iter()
                    .skip(self.offset)
                    .take(self.limit + 1)
                    .map(|id| (*id).to_owned())
                    .collect()
            };
            let more = selected.len() > self.limit;
            let mut records = Vec::with_capacity(self.limit.min(selected.len()));
            for id in selected.into_iter().take(self.limit) {
                let task = task(tx, &id)?;
                let usage = if with_usage {
                    tx.get(&format!("usage:{id}"))?.unwrap_or(Value::Null)
                } else {
                    Value::Null
                };
                records.push((task, usage));
            }
            Ok(Snapshot {
                tasks: records,
                best,
                more,
            })
        })
    }
}

pub(super) async fn collect(app: &App, args: &Value) -> Result<Value> {
    let group = optional_id(args, "iteration_group_id")?;
    let ids = if args["task_ids"].is_null() {
        Vec::new()
    } else {
        task_ids(args, "task_ids")?
    };
    ensure!(
        group.is_some() != !ids.is_empty(),
        "INVALID_ARGUMENT 须选择任务列表或一个迭代组"
    );
    let view = optional_text(args, "view", 12)?.unwrap_or("summary");
    ensure!(
        matches!(view, "compact" | "summary" | "tail" | "full"),
        "INVALID_ARGUMENT view 须为 compact、summary、tail 或 full"
    );
    let default_limit = if view == "compact" {
        MAX_BATCH as u64
    } else {
        8
    };
    let selection = Selection {
        ids,
        group,
        offset: uint(args, "cursor", 0, 0, 1_000_000)? as usize,
        limit: uint(args, "limit", default_limit, 1, MAX_BATCH as u64)? as usize,
    };
    let checks = flag(args, "verify_checksums", view != "compact")?;
    let artifact_offset = uint(args, "artifact_cursor", 0, 0, 1_000_000)? as usize;
    let wait = uint(args, "wait_seconds", 0, 0, 30)?;
    let deadline = Instant::now() + Duration::from_secs(wait);
    let snapshot = loop {
        let snapshot = selection.snapshot(app, view != "compact")?;
        let pending = snapshot
            .tasks
            .iter()
            .any(|(task, _)| active(task) && phase(task) != "unknown_needs_reconcile");
        let remaining = deadline.saturating_duration_since(Instant::now());
        if !pending || remaining.is_zero() {
            break snapshot;
        }
        sleep(remaining.min(Duration::from_millis(250))).await;
    };
    let app = app.clone();
    let view = view.to_owned();
    let group = group.map(str::to_owned);
    let offset = selection.offset;
    tokio::task::spawn_blocking(move || {
        render(
            &app,
            snapshot,
            &view,
            checks,
            artifact_offset,
            group,
            offset,
        )
    })
    .await
    .map_err(|_| anyhow::anyhow!("COLLECT_FAILED 本地结果读取中断"))?
}

fn fits_response(output: &Value, item: &Value, view: &str) -> bool {
    let combined = size(output).saturating_add(size(item)).saturating_add(2);
    if combined <= DEFAULT_BYTES.saturating_sub(48) {
        return true;
    }
    if view != "full" || combined > 4_600 {
        return false;
    }
    let escaped = size(&Value::String(output.to_string()))
        .saturating_add(size(&Value::String(item.to_string())));
    combined.saturating_add(escaped) + 256 <= 9_600
}

fn trim_previews(output: &Value, item: &mut Value, view: &str) {
    for limit in [160, 64, 16, 0] {
        if fits_response(output, item, view) {
            return;
        }
        for pointer in [
            "/progress",
            "/iteration/stop_condition",
            "/iteration/mark_as_best_criteria",
            "/result",
        ] {
            if pointer == "/result" && item["result_ref"].is_null() {
                continue;
            }
            if let Some(Value::String(value)) = item.pointer_mut(pointer) {
                *value = excerpt(value, limit, view == "tail" && pointer == "/result").to_owned();
            }
        }
    }
}

fn render(
    app: &App,
    snapshot: Snapshot,
    view: &str,
    checks: bool,
    artifact_offset: usize,
    group: Option<String>,
    offset: usize,
) -> Result<Value> {
    let at = now();
    if view == "compact" {
        let page = compact::render(&snapshot, group.as_deref(), offset, at)?;
        if checks {
            let count = page["rows"].as_array().map_or(0, Vec::len);
            for (task, _) in snapshot.tasks.iter().take(count) {
                if task["manifest"]
                    .as_array()
                    .is_some_and(|files| !files.is_empty())
                {
                    crate::workspace::verify_artifacts(app, task)?;
                }
            }
        }
        return Ok(page);
    }
    let mut output = json!({ "ok": true, "tasks": [], "next_cursor": null });
    if let Some(group) = group {
        output["iteration_group_id"] = json!(group);
        output["best_artifact_id"] = snapshot.best["best_artifact_id"].clone();
        output["best"] = snapshot.best;
    }
    let mut count = 0;
    let total = snapshot.tasks.len();
    for (task, usage) in snapshot.tasks {
        let mut item = task_view(app, &task, &usage, view, checks, artifact_offset, at)?;
        if !task["notify_caller"].is_null() {
            let id = crate::text(&task, "id")?;
            if let Some(status) = app.read(|tx| crate::notice::status(tx, id))? {
                item["notification"] = json!({"state":status["state"],"last_failure":status["last_failure"],
                    "dedupe_key":status["dedupe_key"],"receipt":status["receipt"]});
            }
        }
        if task["archived"] == true || task["archive_pending"] == true {
            item["artifact_directory"] = json!(crate::workspace::outbox_location(app, &task)?);
        }
        if count == 0 && !fits_response(&output, &item, view) {
            if let Some(full) = result_bytes(&task)? {
                item["result_ref"] = cache_result(app, &task, full.as_bytes())?;
                item["result"] = json!(excerpt(&full, 180, view == "tail"));
            }
            while !fits_response(&output, &item, view)
                && item["manifest"]
                    .as_array()
                    .is_some_and(|manifest| manifest.len() > 1)
            {
                let Some(removed) = item["manifest"].as_array_mut().and_then(Vec::pop) else {
                    break;
                };
                drop(removed);
                let emitted = item["manifest"].as_array().map_or(0, Vec::len);
                item["next_artifact_cursor"] = json!(artifact_offset + emitted);
            }
            trim_previews(&output, &mut item, view);
            if !fits_response(&output, &item, view) && item["reported_partial_artifacts"].is_array()
            {
                let partial = item["reported_partial_artifacts"].take();
                item["reported_partial_artifacts_ref"] =
                    cache_result(app, &task, &serde_json::to_vec(&partial)?)?;
            }
        }
        if !fits_response(&output, &item, view) {
            ensure!(
                count > 0,
                "COLLECT_RECORD_TOO_LARGE 单项结果超出安全响应预算"
            );
            break;
        }
        if let Some(items) = output["tasks"].as_array_mut() {
            items.push(item);
        }
        count += 1;
    }
    if snapshot.more || count < total {
        output["next_cursor"] = json!(offset + count);
    }
    Ok(output)
}

fn result_bytes(task: &Value) -> Result<Option<String>> {
    Ok(match &task["result"] {
        Value::Null => None,
        Value::String(body) => Some(body.clone()),
        result => Some(serde_json::to_string_pretty(result)?),
    })
}

fn progress_summary(task: &Value) -> Option<&str> {
    if phase(task) == "completed" {
        return None;
    }
    task["progress"]["summary"]
        .as_str()
        .or_else(|| task["progress_summary"].as_str())
}

fn progress_percent(task: &Value) -> Value {
    if phase(task) == "completed" {
        json!(100)
    } else {
        task["progress"]["percent"].clone()
    }
}

fn lease_remaining_sec(task: &Value, at: u64) -> Option<u64> {
    if phase(task) != "claimed_by_model" {
        return None;
    }
    task["lease_expires_at"]
        .as_u64()
        .map(|deadline| deadline.saturating_sub(at) / 1_000)
}

fn task_view(
    app: &App,
    task: &Value,
    usage: &Value,
    view: &str,
    checks: bool,
    artifact_offset: usize,
    at: u64,
) -> Result<Value> {
    let manifest = task["manifest"].as_array();
    if checks && manifest.is_some_and(|manifest| !manifest.is_empty()) {
        crate::workspace::verify_artifacts(app, task)?;
    }
    let count = manifest.map_or(0, Vec::len);
    let artifacts = manifest.into_iter().flatten().skip(artifact_offset).take(4).map(|item| {
        json!({ "artifact_id": item["artifact_id"], "rel_path": item["rel_path"], "sha256": item["sha256"],
            "total_bytes": item["total_bytes"], "target_root": item["target_root"], "mime_type": item["mime_type"],
            "checksum_verified": if checks { json!(true) } else { Value::Null } })
    }).collect::<Vec<_>>();
    let next_artifact = artifact_offset.saturating_add(artifacts.len());
    let progress = progress_summary(task).map(|summary| excerpt(summary, 320, false));
    let iteration = &task["iteration"];
    let requested = runtime(&task["requested_runtime"]);
    let verified = verified_runtime(task);
    let (mismatch, verification) = runtime_comparison(task, &verified);
    let mut item = json!({
        "task_id": task["id"], "provider": task["provider"], "status": task["status"],
        "internal_phase": task["internal_phase"], "revision": task["revision"], "message_seq": task["message_seq"],
        "name": task["name"], "progress": progress, "percent": progress_percent(task),
        "last_activity_at": crate::lifecycle::last_activity_at(task),
        "idle_sec": crate::lifecycle::idle_sec(task, at),
        "lease_remaining_sec": lease_remaining_sec(task, at),
        "result_id": task["result_id"], "manifest": artifacts, "artifact_count": count,
        "next_artifact_cursor": (next_artifact < count).then_some(next_artifact), "error": task_error(task),
    });
    item["requested_runtime"] = requested;
    item["verified_runtime"] = runtime(&verified);
    item["runtime_mismatch"] = json!(mismatch);
    if let Some(object) = item.as_object_mut() {
        object.extend(verification);
    }
    if let Some(deadline) = crate::lifecycle::claim_deadline(app, task) {
        item["claim_deadline"] = json!(deadline);
    }
    if task["provider"] == "dot" && task["message_seq"].as_u64().unwrap_or(0) > 0 {
        let offered = task["delivered_steer_seq"].as_u64().unwrap_or(0);
        let confirmed = task["acknowledged_steer_seq"].as_u64().unwrap_or(0);
        item["steer_delivery"] = json!({"last_offered":offered,"last_acknowledged":confirmed,
            "confirmed":task["message_seq"].as_u64()==Some(confirmed)});
    }
    item["usage"] = usage_view(usage);
    if let Some(partial) = task["partial_artifacts"]
        .as_array()
        .filter(|items| !items.is_empty())
    {
        item["partial_artifact_count"] = json!(partial.len());
        let reported = serde_json::to_vec(partial)?;
        if reported.len() <= 384 {
            item["reported_partial_artifacts"] = Value::Array(partial.clone());
        } else {
            item["reported_partial_artifacts_ref"] = cache_result(app, task, &reported)?;
        }
    }
    item["iteration"] = json!((!iteration.is_null()).then(|| json!({ "group_id": iteration["group_id"],
        "round_index": iteration["round_index"], "baseline_artifact_id": iteration["baseline_artifact_id"],
        "stop_condition": iteration["stop_condition"].as_str().map(|text| excerpt(text, 128, false)),
        "mark_as_best_criteria": iteration["mark_as_best_criteria"].as_str().map(|text| excerpt(text, 128, false)),
    })));
    if let Some(body) = result_bytes(task)? {
        let inline_limit = if view == "full" { DEFAULT_BYTES } else { 384 };
        if body.len() > inline_limit || size(&task["result"]) > inline_limit {
            item["result_ref"] = cache_result(app, task, body.as_bytes())?;
            item["result"] = json!(excerpt(&body, inline_limit.min(512), view == "tail"));
        } else {
            item["result"] = task["result"].clone();
        }
    }
    Ok(item)
}

fn cache_result(app: &App, task: &Value, content: &[u8]) -> Result<Value> {
    let task_id = required_id(task, "id")?;
    let digest = sha(content);
    let directory = app.root().join("events");
    let file_name = format!("result_{task_id}_{digest}.txt");
    let path = directory.join(&file_name);
    let metadata = fs::symlink_metadata(&directory)
        .map_err(|_| anyhow::anyhow!("RESULT_CACHE_UNAVAILABLE 本地结果目录不可读"))?;
    ensure!(
        metadata.is_dir() && !linked(&metadata),
        "RESULT_CACHE_UNAVAILABLE 本地结果目录不安全"
    );
    match fs::symlink_metadata(&path) {
        Ok(_) => same_cached(&path, content)?,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            let mut temporary = tempfile::NamedTempFile::new_in(&directory)
                .map_err(|_| anyhow::anyhow!("RESULT_CACHE_UNAVAILABLE 无法暂存完整结果"))?;
            temporary
                .write_all(content)
                .and_then(|_| temporary.as_file().sync_all())
                .map_err(|_| anyhow::anyhow!("RESULT_CACHE_UNAVAILABLE 无法保存完整结果"))?;
            match temporary.persist_noclobber(&path) {
                Ok(file) => crate::workspace::cache_created(app, &file_name, &file, content)?,
                Err(error) => {
                    ensure!(
                        error.error.kind() == std::io::ErrorKind::AlreadyExists,
                        "RESULT_CACHE_UNAVAILABLE 无法提交完整结果"
                    );
                    same_cached(&path, content)?;
                }
            }
        }
        Err(_) => bail!("RESULT_CACHE_UNAVAILABLE 无法检查结果缓存"),
    }
    Ok(
        json!({ "path": format!("events/{file_name}"), "relative_to": "data_root", "sha256": digest, "bytes": content.len() }),
    )
}

fn same_cached(path: &std::path::Path, content: &[u8]) -> Result<()> {
    let checked = || -> std::io::Result<bool> {
        let metadata = fs::symlink_metadata(path)?;
        if !metadata.is_file() || linked(&metadata) || metadata.len() != content.len() as u64 {
            return Ok(false);
        }
        let mut saved = Vec::with_capacity(content.len());
        fs::File::open(path)?
            .take(content.len() as u64 + 1)
            .read_to_end(&mut saved)?;
        Ok(saved == content)
    };
    ensure!(
        checked().unwrap_or(false),
        "RESULT_CACHE_CONFLICT 本地结果缓存与账本不一致"
    );
    Ok(())
}

fn linked(metadata: &fs::Metadata) -> bool {
    if metadata.file_type().is_symlink() {
        return true;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        metadata.file_attributes() & 0x400 != 0
    }
    #[cfg(not(windows))]
    {
        false
    }
}

pub(super) fn mark_best(app: &App, args: &Value) -> Result<Value> {
    let group = optional_id(args, "iteration_group_id")?
        .or(optional_id(args, "group_id")?)
        .ok_or_else(|| anyhow::anyhow!("INVALID_ARGUMENT 须提供迭代组标识"))?;
    let provided_task = optional_id(args, "task_id")?;
    let artifact = optional_id(args, "artifact_id")?
        .or(optional_id(args, "best_artifact_id")?)
        .ok_or_else(|| anyhow::anyhow!("INVALID_ARGUMENT 须提供最佳产物标识"))?;
    let reason = optional_text(args, "reason", 512)?.map(|reason| excerpt(reason, 192, false));
    let (mut selected, entry) = app.read(|tx| {
        let ids = if let Some(id) = provided_task {
            vec![id.to_owned()]
        } else {
            indexed_rounds(tx, group)?
                .into_iter()
                .map(|(_, _, id)| id)
                .collect()
        };
        for id in ids {
            let task = task(tx, &id)?;
            if task["iteration"]["group_id"] != group {
                continue;
            }
            let Some(entry) = task["manifest"]
                .as_array()
                .into_iter()
                .flatten()
                .find(|entry| entry["artifact_id"] == artifact)
                .cloned()
            else {
                continue;
            };
            ensure!(
                entry["target_root"].is_null() || entry["target_root"] == "outbox",
                "ARTIFACT_NOT_IMMUTABLE 最佳版本须指向不可变交付产物"
            );
            ensure!(
                entry["sha256"]
                    .as_str()
                    .is_some_and(|digest| digest.len() == 64
                        && digest.bytes().all(|byte| byte.is_ascii_hexdigit())),
                "ARTIFACT_CONFLICT 产物没有已提交的 SHA-256"
            );
            return Ok((task, entry));
        }
        bail!("ARTIFACT_NOT_FOUND 迭代组内没有这个已提交产物");
    })?;
    selected["manifest"] = json!([entry]);
    crate::workspace::verify_artifacts(app, &selected)?;
    let id = required_id(&selected, "id")?;
    app.write(|tx| {
        let task = task(tx, id)?;
        ensure!(task["iteration"]["group_id"] == group && task["manifest"].as_array()
            .is_some_and(|manifest| manifest.contains(&entry)),
            "ARTIFACT_CONFLICT 核对期间产物记录发生变化");
        let key = best_key(group);
        if let Some(best) = tx.get(&key)? {
            if best["task_id"] == id && best["best_artifact_id"] == artifact
                && best["sha256"] == entry["sha256"] && best["reason"].as_str() == reason {
                return Ok(json!({ "ok": true, "best": best }));
            }
        }
        let best = json!({ "group_id": group, "task_id": id, "best_artifact_id": artifact,
            "round_index": task["iteration"]["round_index"], "sha256": entry["sha256"], "marked_at": now(),
            "reason": reason,
        });
        tx.put(&key, &best)?;
        Ok(json!({ "ok": true, "best": best }))
    })
}
