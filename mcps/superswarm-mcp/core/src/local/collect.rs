use super::{
    DEFAULT_BYTES, MAX_BATCH, excerpt, flag, optional_id, optional_text, required_id, size, task,
    uint,
};
use crate::lifecycle::{
    GeminiParallelism, StopReason, compare_runtime, verified_value, visible_verification,
};
use crate::runner::dispatch_failure_reason;
use crate::{App, Tx, active, now, phase, sha};
use anyhow::{Result, bail, ensure};
use serde_json::{Map, Value, json};
use std::{
    fs,
    io::{Read, Write},
    time::Duration,
};
use tokio::time::{Instant, sleep};

mod approval;
mod compact;
mod detail;
mod selection;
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
        "verification_source": task["verification_source"],
        "verification_field_sources": task["verification_field_sources"],
        "model": task["model"], "mode": task["mode"], "effort": task["effort"],
        "subagent_count": task["subagent_count"], "provider": task["provider"],
        "gemini_parallelism": task["gemini_parallelism"],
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

pub(super) fn task_error(task: &Value) -> Value {
    if phase(task) == "failed" && (task["error"]["code"] == 429 || task["error"] == "429") {
        return json!({"code":"ACCOUNT_COOLDOWN","message":"任务因账号限额结束。","cooldown_until":task["cooldown_until"]});
    }
    let known = task["error"]["code"]
        .as_str()
        .or_else(|| task["error"].as_str());
    let has_artifacts = StopReason::has_artifacts(task);
    let (code, message) = if let Some(reason) = StopReason::from_task(task) {
        match (reason, has_artifacts) {
            (StopReason::Refused, false) => {
                ("WORKER_REFUSED", "执行方拒绝了任务，已退回，未提交文件。")
            }
            (StopReason::Blocked, false) => {
                ("WORKER_BLOCKED", "执行方遇到阻塞，已退回，未提交文件。")
            }
            _ => reason.description(),
        }
    } else {
        match (phase(task), known) {
            ("unknown_needs_reconcile", _) => ("UNKNOWN_NEEDS_RECONCILE", "发送结果待核，勿重发。"),
            ("cancelled", _) => ("TASK_CANCELLED", "任务已取消。"),
            ("failed", Some("RATE_LIMITED" | "QUOTA_EXHAUSTED")) => {
                ("ACCOUNT_COOLDOWN", "任务因账号限额结束。")
            }
            ("failed", Some("ARTIFACT_CONFLICT")) => ("ARTIFACT_CONFLICT", "产物核对失败。"),
            ("failed", Some("MODEL_UNAVAILABLE"))
                if task["provider"] == "gemini_web"
                    && task["model"].as_str().is_some_and(crate::gemini::retired) =>
            {
                ("MODEL_UNAVAILABLE", crate::gemini::RETIRED_HINT)
            }
            ("failed", _) => ("TASK_FAILED", "执行失败。"),
            _ => return Value::Null,
        }
    };
    let mut error = json!({ "code": code, "message": message });
    if code == "UNKNOWN_NEEDS_RECONCILE" {
        error["send_state"] = json!("unknown");
        if let Some(count) = task["blocked_same_slot"]
            .as_u64()
            .filter(|&count| count > 0)
        {
            error["blocked_same_slot"] = json!(count);
            error["message"] = json!(format!("发送结果待核，勿重发；阻塞同槽 {count} 单。"));
        }
    } else if code == "TASK_FAILED" && has_confirmed_unsent_dispatch(task) {
        error["stage"] = json!("dispatch_failed");
        error["send_state"] = json!("not_sent");
        if let Some((reason_code, message)) =
            dispatch_failure_reason(&task["runner_progress"]["reason_code"])
        {
            error["reason_code"] = json!(reason_code);
            error["message"] = json!(message);
        } else {
            error["message"] = json!("派发失败，首条消息确认未发送到模型。");
        }
    } else if matches!(code, "TASK_FAILED" | "WORKER_BLOCKED" | "WORKER_REFUSED") {
        let cause = &task["error"];
        let files = if has_artifacts {
            "可查看已提交产物。"
        } else {
            "未提交文件。"
        };
        if let Some((reason_code, detail)) = StopReason::release_reason(cause) {
            error["stage"] = json!(StopReason::RELEASE_STAGE);
            error["reason_code"] = json!(reason_code);
            if reason_code != code {
                error["message"] = json!(format!("执行方退单：{detail}。{files}"));
            }
        } else if cause["stage"] == StopReason::RELEASE_STAGE {
            error["stage"] = json!(StopReason::RELEASE_STAGE);
            if code == "TASK_FAILED" {
                let submitted = task["manifest"]
                    .as_array()
                    .is_some_and(|items| !items.is_empty());
                error["message"] = json!(if submitted {
                    "执行方已退单，已提交的文件可取回。"
                } else {
                    "执行方已退单，原因不详。未提交文件。"
                });
            }
        } else if code == "TASK_FAILED" {
            error["message"] = json!(format!("执行失败，原因不详。{files}"));
        }
    }
    error
}

fn has_confirmed_unsent_dispatch(task: &Value) -> bool {
    let progress = &task["runner_progress"];
    let operation = &task["runner_gates"]["0"];
    let generation = task["lease_generation"].as_u64();
    task["provider"] == "gemini_web"
        && task["runner_last_dispatch_seq"] == 0
        && progress["message_seq"] == 0
        && progress["stage"] == "dispatch_failed"
        && generation.is_some()
        && progress["unsent_lease_generation"].as_u64() == generation
        && operation["route"] == "new_chat"
        && operation["stage"] == "dispatch_failed"
        && operation["send_permitted_at"].is_null()
        && task["send_permitted_at"].is_null()
        && task["claimed_at"].is_null()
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

use selection::{Selection, best_key, indexed_rounds};

pub(super) fn browse_page(
    tasks: Vec<(u64, Value)>,
    filter: &str,
    prefix: &str,
    limit: usize,
    at: u64,
    envelope: usize,
) -> Result<Value> {
    let (page, _) = compact::pack(
        tasks.len().min(limit),
        at,
        envelope,
        |consumed| tasks[..consumed].iter().map(|(_, task)| task).collect(),
        |page, consumed| {
            page["status_filter"] = json!(filter);
            page["next_cursor"] = json!(
                consumed
                    .checked_sub(1)
                    .filter(|_| consumed < tasks.len())
                    .map(|index| format!("{prefix}{:020}", tasks[index].0))
            );
        },
    )?;
    Ok(page)
}

pub(super) async fn collect(app: &App, args: &Value) -> Result<Value> {
    collect_with_budget(app, args, crate::rpc::local_envelope(&json!(1))).await
}

pub(super) async fn collect_with_budget(app: &App, args: &Value, envelope: usize) -> Result<Value> {
    if args["task_ids"].is_null() && args["iteration_group_id"].is_null() {
        return super::browse::list(app, args, envelope).await;
    }
    ensure!(
        args.get("status_filter").is_none(),
        "INVALID_ARGUMENT status_filter 不能与 task_ids 或 iteration_group_id 同用"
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
    let selection = Selection::parse(args, default_limit)?;
    let checks = if args["verify_checksums"].is_null() {
        None
    } else {
        Some(flag(args, "verify_checksums", false)?)
    };
    let artifact_offset = uint(args, "artifact_cursor", 0, 0, 1_000_000)? as usize;
    let wait = uint(args, "wait_seconds", 0, 0, 30)?;
    let deadline = Instant::now() + Duration::from_secs(wait);
    let snapshot = loop {
        let snapshot = selection.snapshot(app, view != "compact")?;
        let pending = snapshot
            .hits()
            .any(|hit| active(&hit.task) && phase(&hit.task) != "unknown_needs_reconcile");
        let remaining = deadline.saturating_duration_since(Instant::now());
        if !pending || remaining.is_zero() {
            break snapshot;
        }
        sleep(remaining.min(Duration::from_millis(250))).await;
    };
    let app = app.clone();
    let view = view.to_owned();
    tokio::task::spawn_blocking(move || {
        let at = now();
        if view == "compact" {
            let (page, consumed) = compact::render(&snapshot, at, envelope)?;
            if checks == Some(true) {
                for hit in snapshot.entries[..consumed]
                    .iter()
                    .filter_map(selection::Entry::hit)
                {
                    verify_manifest(&app, &hit.task)?;
                }
            }
            return Ok(page);
        }
        detail::render(
            &app,
            &snapshot,
            &view,
            checks,
            artifact_offset,
            at,
            envelope,
        )
    })
    .await
    .map_err(|_| anyhow::anyhow!("COLLECT_FAILED 本地结果读取中断"))?
}

pub(super) fn verify_manifest(app: &App, task: &Value) -> Result<()> {
    if task["manifest"]
        .as_array()
        .is_some_and(|files| !files.is_empty())
    {
        crate::workspace::verify_artifacts(app, task)?;
    }
    Ok(())
}

fn chars_prefix(value: &str, limit: usize) -> &str {
    let end = value
        .char_indices()
        .nth(limit)
        .map_or(value.len(), |(index, _)| index);
    &value[..end]
}

fn gemini_parallelism(task: &Value) -> Option<Value> {
    GeminiParallelism::from_record(task).map(GeminiParallelism::as_json)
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

fn cancelled_release_reason(task: &Value) -> Option<&str> {
    (phase(task) == "cancelled")
        .then(|| task["release_reason"].as_str())
        .flatten()
}

pub(super) fn progress_preview(task: &Value, at: u64) -> Option<&str> {
    if phase(task) == "unknown_needs_reconcile"
        && let Some(hint) = task["blocked_hint"].as_str()
    {
        return Some(hint);
    }
    if let Some(reason @ StopReason::LeaseExpiredWithArtifacts) = StopReason::from_task(task) {
        return Some(reason.description().1);
    }
    let progress = progress_summary(task);
    if let Some(hint) =
        approval::ApprovalState::from_task(task, at).and_then(|state| state.preview(task, progress))
    {
        return Some(hint);
    }
    progress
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

struct CacheRef {
    file_name: String,
    digest: String,
    length: usize,
}

impl CacheRef {
    fn new(task: &Value, content: &[u8]) -> Result<Self> {
        let task_id = required_id(task, "id")?;
        let digest = sha(content);
        let file_name = format!("result_{task_id}_{digest}.txt");
        Ok(Self {
            file_name,
            digest,
            length: content.len(),
        })
    }

    fn view(&self) -> Value {
        json!({
            "path": format!("events/{}", self.file_name), "relative_to": "data_root",
            "sha256": self.digest, "bytes": self.length,
        })
    }

    fn persist(&self, app: &App, content: &[u8]) -> Result<()> {
        let directory = app.root().join("events");
        let path = directory.join(&self.file_name);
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
                    Ok(file) => {
                        crate::workspace::cache_created(app, &self.file_name, &file, content)?
                    }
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
        Ok(())
    }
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
                entry.get("target_root").is_none_or(|root| root == "outbox"),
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
