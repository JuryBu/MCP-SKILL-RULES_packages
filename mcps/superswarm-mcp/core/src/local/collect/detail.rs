use super::{
    CacheRef, DEFAULT_BYTES,
    approval::ApprovalState,
    cancelled_release_reason, chars_prefix, excerpt, lease_remaining_sec, progress_percent,
    progress_summary, result_bytes, runtime, runtime_comparison,
    selection::{Hit, Snapshot},
    size, task_error, usage_view, verified_runtime,
};
use crate::App;
use crate::lifecycle::{GeminiParallelism, verified_value};
use anyhow::{Result, ensure};
use serde_json::{Value, json};

const SUMMARY_MIN_CHARS: usize = 320;
const SUMMARY_MAX_CHARS: usize = 360;
const SUMMARY_ARTIFACT_LIMIT: usize = 16;
const LEGACY_ARTIFACT_LIMIT: usize = 4;

#[cfg(test)]
mod checks;

fn compact_usage(record: &Value) -> Value {
    if record.is_null() {
        return Value::Null;
    }
    let mut usage = json!({});
    for key in [
        "wall_duration_ms",
        "claimed_duration_ms",
        "active_agent_seconds",
        "gateway_visible_bytes_in",
        "gateway_visible_bytes_out",
        "gateway_visible_tokens_floor",
        "artifact_total_bytes",
        "retry_count",
    ] {
        if let Some(value) = record.get(key) {
            usage[key] = value.clone();
        }
    }
    if record["cooldown_until"]
        .as_u64()
        .is_some_and(|until| until > 0)
    {
        usage["cooldown_until"] = record["cooldown_until"].clone();
    }
    if let Some(estimate) = record
        .get("estimated_cloud_tokens")
        .filter(|value| !value.is_null())
    {
        usage["estimated_cloud_tokens"] = json!({
            "method": estimate["method"], "value": estimate["value"],
        });
    }
    usage["provider_quota_observation"] = record
        .get("provider_quota_observation")
        .filter(|value| !value.is_null())
        .cloned()
        .unwrap_or_else(|| json!("unknown"));
    usage
}

fn remove_auto_placeholder(requested: &mut Value) {
    if let Some(object) = requested.as_object_mut() {
        object.remove("subagent_count");
        object.remove("requested_subagent_count");
    }
}

pub(super) fn task_metadata(
    app: &App,
    task: &Value,
    usage: &Value,
    summary: bool,
    at: u64,
) -> Value {
    let progress = progress_summary(task).map(|summary| excerpt(summary, 320, false));
    let iteration = &task["iteration"];
    let mut requested = runtime(&task["requested_runtime"]);
    let verified = verified_runtime(task);
    let (mismatch, verification) = runtime_comparison(task, &verified);
    let mut item = json!({
        "task_id": task["id"], "provider": task["provider"], "status": task["status"],
        "internal_phase": task["internal_phase"], "revision": task["revision"], "message_seq": task["message_seq"],
        "name": task["name"], "slot_alias": task["slot_alias"], "progress": progress, "percent": progress_percent(task),
        "last_activity_at": crate::lifecycle::last_activity_at(task),
        "idle_sec": crate::lifecycle::idle_sec(task, at),
        "lease_remaining_sec": lease_remaining_sec(task, at),
        "result_id": task["result_id"], "artifact_count": task["manifest"].as_array().map_or(0, Vec::len),
        "error": task_error(task),
    });
    if let Some(reason) = cancelled_release_reason(task) {
        item["release_reason"] = json!(reason);
    }
    if let Some(approval) = ApprovalState::from_task(task, at) {
        item["approval_state"] = approval.as_json();
    }
    let mut auto = false;
    if let Some(policy) = GeminiParallelism::from_record(task) {
        auto = matches!(policy, GeminiParallelism::Auto);
        if auto {
            remove_auto_placeholder(&mut requested);
        }
        item["gemini_parallelism"] = policy.as_json();
        item["subagent_limit_exceeded"] =
            json!(policy.limit_exceeded(verified_value(task, "subagent_count").as_u64()));
    }
    item["requested_runtime"] = requested;
    item["verified_runtime"] = runtime(&verified);
    item["runtime_mismatch"] = json!(mismatch);
    if let Some(object) = item.as_object_mut() {
        object.extend(verification);
    }
    if let Some(deadline) = crate::lifecycle::claim_deadline(app, task) {
        item["claim_deadline"] = json!(deadline);
    }
    if let Some(reroutes) = task["reroute_count"].as_u64().filter(|count| *count > 0) {
        item["reroute_count"] = json!(reroutes);
    }
    if let Some(recovered) = task["dot_first_report_reroutes"]
        .as_u64()
        .filter(|count| *count > 0)
    {
        item["dot_first_report_reroutes"] = json!(recovered);
    }
    if task["provider"] == "dot" && task["message_seq"].as_u64().unwrap_or(0) > 0 {
        let offered = task["delivered_steer_seq"].as_u64().unwrap_or(0);
        let confirmed = task["acknowledged_steer_seq"].as_u64().unwrap_or(0);
        item["steer_delivery"] = json!({"last_offered":offered,"last_acknowledged":confirmed,
            "confirmed":task["message_seq"].as_u64()==Some(confirmed)});
    }
    item["usage"] = if summary {
        compact_usage(usage)
    } else {
        usage_view(usage)
    };
    if summary && !usage.is_null() {
        item["usage_compact"] = json!(true);
    }
    if auto && let Some(requested) = item["usage"].get_mut("requested_runtime") {
        remove_auto_placeholder(requested);
    }
    if summary && iteration.is_null() {
        return item;
    }
    item["iteration"] = json!((!iteration.is_null()).then(|| json!({ "group_id": iteration["group_id"],
        "round_index": iteration["round_index"], "baseline_artifact_id": iteration["baseline_artifact_id"],
        "stop_condition": iteration["stop_condition"].as_str().map(|text| excerpt(text, 128, false)),
        "mark_as_best_criteria": iteration["mark_as_best_criteria"].as_str().map(|text| excerpt(text, 128, false)),
    })));
    item
}

struct Detail<'task> {
    task: &'task Value,
    base: Value,
    result: Option<(String, CacheRef)>,
    partial: Option<(Vec<u8>, CacheRef)>,
    artifacts: Vec<Value>,
    artifact_offset: usize,
}

impl<'task> Detail<'task> {
    fn prepare(
        app: &App,
        hit: &'task Hit,
        summary: bool,
        artifact_offset: usize,
        at: u64,
    ) -> Result<Self> {
        let task = &hit.task;
        let mut base = task_metadata(app, task, &hit.usage, summary, at);
        if !task["notify_caller"].is_null() {
            let id = crate::text(task, "id")?;
            if let Some(status) = app.read(|tx| crate::notice::status(tx, id))? {
                base["notification"] = json!({"state":status["state"],"last_failure":status["last_failure"],
                    "dedupe_key":status["dedupe_key"],"receipt":status["receipt"]});
            }
        }
        if task["archived"] == true || task["archive_pending"] == true {
            base["artifact_directory"] = json!(crate::workspace::outbox_location(app, task)?);
        }
        let partial = if let Some(entries) = task["partial_artifacts"]
            .as_array()
            .filter(|items| !items.is_empty())
        {
            let content = serde_json::to_vec(entries)?;
            let reference = CacheRef::new(task, &content)?;
            base["partial_artifact_count"] = json!(entries.len());
            if content.len() <= 384 {
                base["reported_partial_artifacts"] = Value::Array(entries.clone());
            } else {
                base["reported_partial_artifacts_ref"] = reference.view();
            }
            Some((content, reference))
        } else {
            None
        };
        let result = if let Some(body) = result_bytes(task)? {
            let reference = CacheRef::new(task, body.as_bytes())?;
            Some((body, reference))
        } else {
            None
        };
        let max_artifacts = if summary {
            SUMMARY_ARTIFACT_LIMIT
        } else {
            LEGACY_ARTIFACT_LIMIT
        };
        let artifacts = task["manifest"].as_array().into_iter().flatten()
            .skip(artifact_offset).take(max_artifacts)
            .map(|item| json!({
                "artifact_id": item["artifact_id"], "rel_path": item["rel_path"], "sha256": item["sha256"],
                "total_bytes": item["total_bytes"], "target_root": item["target_root"], "mime_type": item["mime_type"],
                "checksum_verified": null,
            }))
            .collect();
        Ok(Self {
            task,
            base,
            result,
            partial,
            artifacts,
            artifact_offset,
        })
    }

    fn verify(&mut self, app: &App, strict: bool) -> Result<()> {
        let entries = self.task["manifest"].as_array().into_iter().flatten();
        for (index, entry) in entries.enumerate() {
            let visible = index
                .checked_sub(self.artifact_offset)
                .and_then(|offset| self.artifacts.get_mut(offset));
            let editable = !strict && entry["target_root"] == "workspace";
            if editable && visible.is_none() {
                continue;
            }
            let checked = crate::workspace::verify_artifact_entry(app, self.task, entry);
            match (checked, visible) {
                (Ok(()), Some(item)) => item["checksum_verified"] = json!(true),
                (Ok(()), None) => {}
                (Err(error), Some(item)) if editable => {
                    let status = match crate::rpc::error_code(&error).as_str() {
                        "ARTIFACT_CHECKSUM_MISMATCH" => "changed",
                        "WORKSPACE_NOT_FOUND" => "missing",
                        "WORKSPACE_IO_ERROR" | "WORKSPACE_OUT_OF_BOUNDS" | "FILE_TOO_LARGE" => {
                            "unavailable"
                        }
                        _ => return Err(error),
                    };
                    item["checksum_verified"] = json!(false);
                    item["checksum_status"] = json!(status);
                }
                (Err(error), _) => return Err(error),
            }
        }
        Ok(())
    }

    fn set_artifacts(&self, item: &mut Value, count: usize) {
        let next = self.artifact_offset + count;
        item["manifest"] = json!(self.artifacts[..count]);
        item["next_artifact_cursor"] = json!(
            (next < self.base["artifact_count"].as_u64().unwrap_or_default() as usize)
                .then_some(next)
        );
    }

    fn set_partial_ref(&self, item: &mut Value) {
        if item["reported_partial_artifacts"].is_array()
            && let Some((_, reference)) = &self.partial
            && let Some(object) = item.as_object_mut()
        {
            object.remove("reported_partial_artifacts");
            object.insert(
                "reported_partial_artifacts_ref".to_owned(),
                reference.view(),
            );
        }
    }

    fn set_summary_result(&self, item: &mut Value, limit: usize, prefer_inline: bool) {
        if let Some((body, reference)) = &self.result {
            let preview = chars_prefix(body, limit);
            if prefer_inline && preview.len() == body.len() {
                if let Some(object) = item.as_object_mut() {
                    object.remove("result_ref");
                    object.remove("result_truncated");
                    object.remove("result_preview");
                    object.remove("result_read");
                }
                item["result"] = self.task["result"].clone();
            } else {
                super::body::preview(item, reference, preview, false);
            }
        }
    }

    fn choose_artifacts(&self, item: &mut Value, fits: &impl Fn(&Value) -> bool) -> bool {
        let minimum = usize::from(!self.artifacts.is_empty());
        for count in (minimum..=self.artifacts.len()).rev() {
            self.set_artifacts(item, count);
            if fits(item) {
                return true;
            }
        }
        false
    }

    fn summary(&self, first: bool, fits: &impl Fn(&Value) -> bool) -> Option<Value> {
        let mut item = self.base.clone();
        self.set_summary_result(&mut item, SUMMARY_MIN_CHARS, true);
        let mut packed = self.choose_artifacts(&mut item, fits);
        if !packed && !first {
            return None;
        }
        if !packed {
            for limit in [160, 64, 16, 0] {
                trim_previews(&mut item, limit, false, false);
                if self.choose_artifacts(&mut item, fits) {
                    packed = true;
                    break;
                }
            }
        }
        if !packed {
            self.set_partial_ref(&mut item);
            packed = self.choose_artifacts(&mut item, fits);
        }
        if !packed {
            self.set_summary_result(&mut item, 0, false);
            if !fits(&item) {
                trim_release_reason(&mut item);
            }
            if !fits(&item) {
                return None;
            }
            let mut min = 0;
            let mut max = SUMMARY_MIN_CHARS;
            while min < max {
                let middle = (min + max).div_ceil(2);
                self.set_summary_result(&mut item, middle, false);
                if fits(&item) {
                    min = middle;
                } else {
                    max = middle - 1;
                }
            }
            self.set_summary_result(&mut item, min, false);
            if !self.choose_artifacts(&mut item, fits) {
                return None;
            }
        }
        let mut expanded = item.clone();
        self.set_summary_result(&mut expanded, SUMMARY_MAX_CHARS, true);
        if fits(&expanded) {
            return Some(expanded);
        }
        let count = item["manifest"].as_array().map_or(0, Vec::len);
        if count > 8 {
            self.set_artifacts(&mut expanded, count - 1);
            if fits(&expanded) {
                return Some(expanded);
            }
        }
        Some(item)
    }

    fn legacy(&self, view: &str, first: bool, fits: &impl Fn(&Value) -> bool) -> Option<Value> {
        let mut item = self.base.clone();
        let tail = view == "tail";
        let mut count = self.artifacts.len();
        self.set_artifacts(&mut item, count);
        if let Some((body, reference)) = &self.result {
            let inline_limit = if tail { 384 } else { DEFAULT_BYTES };
            if body.len() > inline_limit || size(&self.task["result"]) > inline_limit {
                let preview = excerpt(body, inline_limit.min(512), tail);
                super::body::preview(&mut item, reference, preview, tail);
            } else {
                item["result"] = self.task["result"].clone();
            }
        }
        if first && !fits(&item) {
            if let Some((body, reference)) = &self.result {
                super::body::preview(&mut item, reference, excerpt(body, 180, tail), tail);
            }
            while count > 1 && !fits(&item) {
                count -= 1;
                self.set_artifacts(&mut item, count);
            }
            for limit in [160, 64, 16, 0] {
                if fits(&item) {
                    break;
                }
                trim_previews(&mut item, limit, true, tail);
            }
            if !fits(&item) {
                self.set_partial_ref(&mut item);
            }
            if !fits(&item) {
                trim_release_reason(&mut item);
            }
        }
        fits(&item).then_some(item)
    }

    fn persist(&self, app: &App, item: &Value) -> Result<()> {
        if !item["result_ref"].is_null()
            && let Some((body, reference)) = &self.result
        {
            reference.persist(app, body.as_bytes())?;
        }
        if !item["reported_partial_artifacts_ref"].is_null()
            && let Some((content, reference)) = &self.partial
        {
            reference.persist(app, content)?;
        }
        Ok(())
    }
}

fn trim_previews(item: &mut Value, limit: usize, include_referenced_result: bool, tail: bool) {
    let mut pointers = vec![
        "/progress",
        "/iteration/stop_condition",
        "/iteration/mark_as_best_criteria",
    ];
    if include_referenced_result && !item["result_ref"].is_null() {
        pointers.push("/result");
    }
    for pointer in pointers {
        if let Some(Value::String(value)) = item.pointer_mut(pointer) {
            *value = excerpt(value, limit, tail && pointer == "/result").to_owned();
        }
    }
    if include_referenced_result && !item["result_ref"].is_null() {
        item["result_truncated"] = json!(
            (item["result"].as_str().map_or(0, str::len) as u64)
                < item["result_ref"]["bytes"].as_u64().unwrap_or_default()
        );
    }
}

fn trim_release_reason(item: &mut Value) {
    if let Some(reason) = item["release_reason"].as_str()
        && reason.len() > 192
    {
        item["release_reason"] = json!(excerpt(reason, 192, false));
        item["release_reason_truncated"] = json!(true);
    }
}

fn fits_legacy(output: &Value, item: &Value, view: &str) -> bool {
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

fn push_item(output: &mut Value, item: Value) -> Result<()> {
    let rows = output
        .get_mut("tasks")
        .and_then(Value::as_array_mut)
        .ok_or_else(|| anyhow::anyhow!("COLLECT_FAILED 本地结果列表结构不合法"))?;
    rows.push(item);
    Ok(())
}

pub(super) fn render(
    app: &App,
    snapshot: &Snapshot,
    view: &str,
    checks: Option<bool>,
    artifact_offset: usize,
    at: u64,
    envelope: usize,
) -> Result<Value> {
    let summary = view == "summary";
    let mut output = json!({ "ok": true, "tasks": [], "next_cursor": null });
    if let Some(group) = &snapshot.group {
        output["iteration_group_id"] = json!(group);
        output["best_artifact_id"] = snapshot.best["best_artifact_id"].clone();
        output["best"] = snapshot.best.clone();
    }
    let mut returned_tasks = 0;
    for (index, entry) in snapshot.entries.iter().enumerate() {
        let mut candidate = output.clone();
        snapshot.page_metadata(&mut candidate, index + 1);
        if let Some(hit) = entry.hit() {
            let mut detail = Detail::prepare(app, hit, summary, artifact_offset, at)?;
            let fits = |item: &Value| {
                if !summary && !fits_legacy(&candidate, item, view) {
                    return false;
                }
                let mut page = candidate.clone();
                push_item(&mut page, item.clone()).is_ok()
                    && crate::rpc::fits_local(&page, envelope)
            };
            let first = returned_tasks == 0;
            let pack = |detail: &Detail<'_>| {
                if summary {
                    detail.summary(first, &fits)
                } else {
                    detail.legacy(view, first, &fits)
                }
            };
            let mut item = pack(&detail);
            if checks != Some(false)
                && let Some(row) = &mut item
            {
                detail.verify(app, checks == Some(true))?;
                let count = row["manifest"].as_array().map_or(0, Vec::len);
                detail.set_artifacts(row, count);
                if !fits(row) {
                    item = pack(&detail);
                }
            }
            let Some(item) = item else {
                ensure!(
                    index > 0,
                    "COLLECT_RECORD_TOO_LARGE 单项结果超出安全响应预算"
                );
                break;
            };
            detail.persist(app, &item)?;
            push_item(&mut candidate, item)?;
            returned_tasks += 1;
        } else if !crate::rpc::fits_local(&candidate, envelope) {
            ensure!(
                index > 0,
                "COLLECT_RECORD_TOO_LARGE 单项结果超出安全响应预算"
            );
            break;
        }
        output = candidate;
    }
    ensure!(
        crate::rpc::fits_local(&output, envelope),
        "COLLECT_RECORD_TOO_LARGE 单项结果超出安全响应预算"
    );
    Ok(output)
}
