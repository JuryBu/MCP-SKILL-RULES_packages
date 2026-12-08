use crate::config::{Config, ToolError, ToolOutcome};
use chrono::DateTime;
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::ErrorKind;
use std::path::Path;

const STATE_SCHEMA_VERSION: u64 = 3;
const DEFAULT_WAKE_COOLDOWN_MS: u64 = 60_000;
const MINIMUM_WAKE_COOLDOWN_MS: u64 = 30_000;
const MAXIMUM_WAKE_COOLDOWN_MS: u64 = 120_000;
const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;

const PUBLIC_FIELDS: &[&str] = &[
    "taskId",
    "conversationId",
    "localRole",
    "sourceMachine",
    "targetMachine",
    "trustedPeerQq",
    "generation",
    "status",
    "lastSeenSeq",
    "lastAckedSeq",
    "lastSeenAt",
    "lastAckedAt",
    "wakeCooldownMs",
    "wakePending",
    "wakeSentAt",
    "wakeMessageSeq",
    "wakeMessageAt",
    "activeWakeId",
    "wakePromptSha256",
    "lastWakeAt",
    "ledgerInitialized",
    "pendingMessages",
    "activeWakes",
    "createdAt",
    "updatedAt",
];

enum StateLoad {
    Loaded(HashMap<String, Map<String, Value>>),
    FallbackToCold,
}

pub fn handle_napcat_task_list(cfg: &Config, args: &Value) -> ToolOutcome {
    let tasks_map = match load_v3_tasks(&cfg.task_registry_path) {
        StateLoad::Loaded(m) => m,
        StateLoad::FallbackToCold => return ToolOutcome::FallbackToCold,
    };

    let requested_status = if is_js_truthy(args.get("status")) {
        let s = match required_string(args.get("status"), "status", 32) {
            Ok(v) => v,
            Err(err) => return ToolOutcome::Error(err),
        };
        if s != "open" && s != "closed" {
            return ToolOutcome::Error(ToolError::new(
                "INVALID_ARGUMENT",
                "status 只能是 open 或 closed",
            ));
        }
        Some(s)
    } else {
        None
    };

    let requested_task_id = if is_js_truthy(args.get("task_id")) {
        match required_string(args.get("task_id"), "taskId", 512) {
            Ok(v) => Some(v),
            Err(err) => return ToolOutcome::Error(err),
        }
    } else {
        None
    };

    let mut matched: Vec<&Map<String, Value>> = tasks_map
        .values()
        .filter(|task| {
            requested_status
                .as_deref()
                .map(|st| task.get("status").and_then(Value::as_str) == Some(st))
                .unwrap_or(true)
        })
        .filter(|task| {
            requested_task_id
                .as_deref()
                .map(|id| task.get("taskId").and_then(Value::as_str) == Some(id))
                .unwrap_or(true)
        })
        .collect();

    matched.sort_by(|left, right| {
        let l = left.get("taskId").and_then(Value::as_str).unwrap_or("");
        let r = right.get("taskId").and_then(Value::as_str).unwrap_or("");
        l.encode_utf16().cmp(r.encode_utf16())
    });

    let public_tasks: Vec<Value> = matched.into_iter().map(clone_public_task).collect();
    ToolOutcome::Value(json!({
        "ok": true,
        "tasks": public_tasks,
    }))
}

pub fn handle_napcat_task_status(cfg: &Config, args: &Value) -> ToolOutcome {
    let normalized_task_id = match required_string(args.get("task_id"), "taskId", 512) {
        Ok(id) => id,
        Err(err) => return ToolOutcome::Error(err),
    };

    let tasks_map = match load_v3_tasks(&cfg.task_registry_path) {
        StateLoad::Loaded(m) => m,
        StateLoad::FallbackToCold => return ToolOutcome::FallbackToCold,
    };

    let task = tasks_map
        .get(&normalized_task_id)
        .map(clone_public_task)
        .unwrap_or(Value::Null);

    ToolOutcome::Value(json!({
        "ok": true,
        "task": task,
    }))
}

pub fn handle_napcat_task_router_status(cfg: &Config) -> ToolOutcome {
    let runtime = read_json_optional(&cfg.task_router_runtime_path);
    let lock = read_json_optional(&cfg.task_router_lock_path);

    let runtime_pid = runtime
        .as_ref()
        .and_then(|r| r.get("pid"))
        .and_then(parse_positive_pid);
    let lock_pid = lock
        .as_ref()
        .and_then(|l| l.get("pid"))
        .and_then(parse_positive_pid);
    let lock_started_at = lock.as_ref().and_then(|l| l.get("startedAt"));
    let runtime_started_at = runtime.as_ref().and_then(|r| r.get("startedAt"));

    let alive = match (runtime_pid, lock_pid) {
        (Some(rpid), Some(lpid))
            if rpid == lpid
                && is_js_truthy(lock_started_at)
                && lock_started_at == runtime_started_at =>
        {
            process_is_alive(rpid)
        }
        _ => false,
    };

    let state_val = if alive {
        runtime
            .as_ref()
            .and_then(|r| r.get("state"))
            .filter(|v| !v.is_null())
            .cloned()
            .unwrap_or_else(|| Value::String("running".to_string()))
    } else {
        Value::String("stopped".to_string())
    };

    ToolOutcome::Value(json!({
        "ok": true,
        "router": {
            "enabled": cfg.task_router_autostart,
            "alive": alive,
            "state": state_val,
            "runtime": runtime.unwrap_or(Value::Null),
            "lock": lock.unwrap_or(Value::Null),
            "paths": {
                "registry": cfg.task_registry_path.to_string_lossy(),
                "binding": cfg.binding_path.to_string_lossy(),
                "state": cfg.task_router_state_path.to_string_lossy(),
                "runtimeState": cfg.task_router_runtime_path.to_string_lossy(),
                "log": cfg.task_router_log_path.to_string_lossy(),
                "stopFile": cfg.task_router_stop_path.to_string_lossy(),
                "lock": cfg.task_router_lock_path.to_string_lossy(),
                "maintenance": cfg.task_router_maintenance_path.to_string_lossy(),
                "alert": cfg.task_router_alert_path.to_string_lossy(),
            },
            "intervalMs": cfg.task_router_interval_ms,
        }
    }))
}

fn load_v3_tasks(path: &Path) -> StateLoad {
    let raw = match fs::read_to_string(path) {
        Ok(s) => s,
        Err(e) if e.kind() == ErrorKind::NotFound => return StateLoad::Loaded(HashMap::new()),
        Err(e) => {
            eprintln!("[napcat-mcp] task-registry fallback to cold Node: read error ({e})");
            return StateLoad::FallbackToCold;
        }
    };

    let stripped = raw.strip_prefix('\u{FEFF}').unwrap_or(&raw);
    let root: Value = match serde_json::from_str(stripped) {
        Ok(v) => v,
        Err(_) => {
            eprintln!("[napcat-mcp] task-registry fallback to cold Node: invalid JSON");
            return StateLoad::FallbackToCold;
        }
    };

    let Some(root_obj) = root.as_object() else {
        eprintln!("[napcat-mcp] task-registry fallback to cold Node: root is not an object");
        return StateLoad::FallbackToCold;
    };
    if root_obj.get("schemaVersion").and_then(json_non_neg_safe_int) != Some(STATE_SCHEMA_VERSION) {
        eprintln!(
            "[napcat-mcp] task-registry fallback to cold Node: unsupported schemaVersion={:?}",
            root_obj.get("schemaVersion")
        );
        return StateLoad::FallbackToCold;
    }
    let Some(raw_tasks) = root_obj.get("tasks").and_then(Value::as_object) else {
        eprintln!("[napcat-mcp] task-registry fallback to cold Node: tasks is not an object");
        return StateLoad::FallbackToCold;
    };

    let mut out = HashMap::with_capacity(raw_tasks.len());
    for (task_id, raw_task) in raw_tasks {
        let Some(normalized) = normalize_and_validate_v3_task(task_id, raw_task) else {
            eprintln!("[napcat-mcp] task-registry fallback to cold Node: validation failed for a task entry");
            return StateLoad::FallbackToCold;
        };
        out.insert(task_id.clone(), normalized);
    }

    StateLoad::Loaded(out)
}

fn normalize_and_validate_v3_task(task_id: &str, raw_task: &Value) -> Option<Map<String, Value>> {
    let mut task = raw_task.as_object()?.clone();

    if !task.contains_key("wakeCooldownMs") {
        task.insert("wakeCooldownMs".into(), json!(DEFAULT_WAKE_COOLDOWN_MS));
    }
    if !task.contains_key("lastWakeAt") {
        let fallback = task.get("wakeSentAt").cloned().unwrap_or(Value::Null);
        task.insert("lastWakeAt".into(), fallback);
    }
    for nullable_field in [
        "lastSeenAt",
        "lastAckedAt",
        "wakeMessageSeq",
        "wakeMessageAt",
        "activeWakeId",
        "wakePromptSha256",
    ] {
        if !task.contains_key(nullable_field) {
            task.insert(nullable_field.into(), Value::Null);
        }
    }
    if !task.contains_key("ledgerInitialized") {
        task.insert("ledgerInitialized".into(), Value::Bool(true));
    }

    // In v3, messageLedger and wakeBatches must be arrays (otherwise fall back to cold Node migration).
    let ledger = task.get_mut("messageLedger")?.as_array_mut()?;
    for msg in ledger.iter_mut() {
        let obj = msg.as_object_mut()?;
        if !obj.contains_key("replyRequired") {
            obj.insert("replyRequired".into(), Value::Bool(false));
        }
        for field in ["expectedReply", "replyDeadlineAt", "nextCheckAt"] {
            if !obj.contains_key(field) {
                obj.insert(field.into(), Value::Null);
            }
        }
    }

    let batches = task.get_mut("wakeBatches")?.as_array_mut()?;
    for wake in batches.iter_mut() {
        let obj = wake.as_object_mut()?;
        let has_valid_superseded = obj
            .get("supersededMessageSeqs")
            .map(Value::is_array)
            .unwrap_or(false);
        if !has_valid_superseded {
            obj.insert("supersededMessageSeqs".into(), Value::Array(Vec::new()));
        }
    }

    refresh_legacy_wake_fields(&mut task)?;
    validate_stored_task(&task, task_id)?;
    Some(task)
}

fn refresh_legacy_wake_fields(task: &mut Map<String, Value>) -> Option<()> {
    let pending_seqs = pending_sequence_set(task);

    if let Some(batches) = task.get_mut("wakeBatches").and_then(Value::as_array_mut) {
        for wake in batches.iter_mut() {
            let obj = wake.as_object_mut()?;
            let eff = effective_wake_message_seqs(obj)?;
            if !eff.iter().any(|seq| pending_seqs.contains(seq)) {
                obj.insert("status".into(), Value::String("complete".to_string()));
            }
        }
    }

    let mut active_candidates: Vec<(i64, usize, &Map<String, Value>)> = Vec::new();
    if let Some(batches) = task.get("wakeBatches").and_then(Value::as_array) {
        for (idx, wake) in batches.iter().enumerate() {
            let obj = wake.as_object()?;
            if obj.get("status").and_then(Value::as_str) == Some("complete") {
                continue;
            }
            let eff = effective_wake_message_seqs(obj)?;
            if !eff.iter().any(|seq| pending_seqs.contains(seq)) {
                continue;
            }
            let lease_ms = obj
                .get("leaseStartedAt")
                .and_then(Value::as_str)
                .and_then(parse_rfc3339_ms)?;
            active_candidates.push((lease_ms, idx, obj));
        }
    }

    active_candidates.sort_by_key(|(ms, idx, _)| (*ms, *idx));
    let latest = active_candidates.last().map(|(_, _, obj)| *obj);

    let wake_pending = latest.is_some();
    let wake_sent_at = latest
        .and_then(|w| w.get("leaseStartedAt"))
        .cloned()
        .unwrap_or(Value::Null);
    let wake_message_seq = latest
        .and_then(|w| w.get("boundaryMessageSeq"))
        .cloned()
        .unwrap_or(Value::Null);
    let wake_message_at = latest
        .and_then(|w| w.get("boundaryMessageAt"))
        .cloned()
        .unwrap_or(Value::Null);
    let active_wake_id = latest
        .and_then(|w| w.get("wakeId"))
        .cloned()
        .unwrap_or(Value::Null);
    let wake_prompt_sha256 = latest
        .and_then(|w| w.get("promptSha256"))
        .cloned()
        .unwrap_or(Value::Null);

    task.insert("wakePending".into(), Value::Bool(wake_pending));
    task.insert("wakeSentAt".into(), wake_sent_at);
    task.insert("wakeMessageSeq".into(), wake_message_seq);
    task.insert("wakeMessageAt".into(), wake_message_at);
    task.insert("activeWakeId".into(), active_wake_id);
    task.insert("wakePromptSha256".into(), wake_prompt_sha256);
    Some(())
}

fn validate_stored_task(task: &Map<String, Value>, expected_task_id: &str) -> Option<()> {
    if task.get("taskId").and_then(Value::as_str) != Some(expected_task_id) {
        return None;
    }
    for field in ["taskId", "conversationId"] {
        let s = task.get(field)?.as_str()?;
        if s.trim().is_empty() {
            return None;
        }
    }
    for field in ["localRole", "sourceMachine", "targetMachine", "trustedPeerQq"] {
        let v = task.get(field)?;
        if !v.is_null() && !v.is_string() {
            return None;
        }
    }
    let generation = json_non_neg_safe_int(task.get("generation")?)?;
    if generation < 1 {
        return None;
    }
    match task.get("status")?.as_str()? {
        "open" | "closed" => {}
        _ => return None,
    }
    for field in ["lastSeenSeq", "lastAckedSeq"] {
        json_non_neg_safe_int(task.get(field)?)?;
    }
    for field in ["lastSeenAt", "lastAckedAt", "wakeMessageAt", "wakeSentAt", "lastWakeAt"] {
        let v = task.get(field)?;
        if !v.is_null() {
            parse_rfc3339_ms(v.as_str()?)?;
        }
    }
    let wake_msg_seq = task.get("wakeMessageSeq")?;
    if !wake_msg_seq.is_null() {
        json_non_neg_safe_int(wake_msg_seq)?;
    }
    for field in ["activeWakeId", "wakePromptSha256"] {
        let v = task.get(field)?;
        if !v.is_null() && v.as_str()?.trim().is_empty() {
            return None;
        }
    }
    let cooldown = json_non_neg_safe_int(task.get("wakeCooldownMs")?)?;
    if !(MINIMUM_WAKE_COOLDOWN_MS..=MAXIMUM_WAKE_COOLDOWN_MS).contains(&cooldown) {
        return None;
    }
    let wake_pending = task.get("wakePending")?.as_bool()?;
    if wake_pending && task.get("wakeSentAt")?.is_null() {
        return None;
    }
    task.get("ledgerInitialized")?.as_bool()?;

    let ledger = task.get("messageLedger")?.as_array()?;
    let mut seen_seqs = HashSet::with_capacity(ledger.len());
    for message in ledger {
        let obj = message.as_object()?;
        let seq = json_non_neg_safe_int(obj.get("messageSeq")?)?;
        if !seen_seqs.insert(seq) {
            return None;
        }
        parse_rfc3339_ms(obj.get("messageAt")?.as_str()?)?;
        match obj.get("status")?.as_str()? {
            "pending" | "acked" => {}
            _ => return None,
        }
        let last_reminded = obj.get("lastRemindedAt")?;
        if !last_reminded.is_null() {
            parse_rfc3339_ms(last_reminded.as_str()?)?;
        }
        let reply_required = obj.get("replyRequired")?.as_bool()?;
        let expected_reply = obj.get("expectedReply")?;
        let reply_deadline = obj.get("replyDeadlineAt")?;
        let next_check = obj.get("nextCheckAt")?;
        if reply_required {
            if expected_reply.as_str()?.trim().is_empty() {
                return None;
            }
        } else if !expected_reply.is_null() || !reply_deadline.is_null() || !next_check.is_null() {
            return None;
        }
        if !reply_deadline.is_null() {
            parse_rfc3339_ms(reply_deadline.as_str()?)?;
        }
        if !next_check.is_null() {
            parse_rfc3339_ms(next_check.as_str()?)?;
        }
    }

    let batches = task.get("wakeBatches")?.as_array()?;
    let mut seen_wake_ids = HashSet::with_capacity(batches.len());
    for wake in batches {
        let obj = wake.as_object()?;
        let wake_id = obj.get("wakeId")?.as_str()?;
        if wake_id.trim().is_empty() || !seen_wake_ids.insert(wake_id.to_string()) {
            return None;
        }
        let seqs_arr = obj.get("messageSeqs")?.as_array()?;
        if seqs_arr.is_empty() {
            return None;
        }
        let mut seq_set = HashSet::with_capacity(seqs_arr.len());
        for seq_val in seqs_arr {
            let seq = json_non_neg_safe_int(seq_val)?;
            seq_set.insert(seq);
        }
        let times_arr = obj.get("messageTimes")?.as_array()?;
        if times_arr.len() != seqs_arr.len() {
            return None;
        }
        for t in times_arr {
            parse_rfc3339_ms(t.as_str()?)?;
        }
        match obj.get("status")?.as_str()? {
            "leased" | "sent" | "complete" => {}
            _ => return None,
        }
        parse_rfc3339_ms(obj.get("leaseStartedAt")?.as_str()?)?;
        let sent_at = obj.get("sentAt")?;
        if !sent_at.is_null() {
            parse_rfc3339_ms(sent_at.as_str()?)?;
        }
        obj.get("acknowledgedSeqs")?.as_array()?;
        let superseded_arr = obj.get("supersededMessageSeqs")?.as_array()?;
        for sup in superseded_arr {
            let sup_seq = json_non_neg_safe_int(sup)?;
            if !seq_set.contains(&sup_seq) {
                return None;
            }
        }
    }

    parse_rfc3339_ms(task.get("createdAt")?.as_str()?)?;
    parse_rfc3339_ms(task.get("updatedAt")?.as_str()?)?;
    Some(())
}

fn pending_sequence_set(task: &Map<String, Value>) -> HashSet<u64> {
    let mut set = HashSet::new();
    if let Some(ledger) = task.get("messageLedger").and_then(Value::as_array) {
        for msg in ledger {
            if msg.get("status").and_then(Value::as_str) == Some("pending") {
                if let Some(seq) = msg.get("messageSeq").and_then(json_non_neg_safe_int) {
                    set.insert(seq);
                }
            }
        }
    }
    set
}

fn effective_wake_message_seqs(wake: &Map<String, Value>) -> Option<Vec<u64>> {
    let mut superseded = HashSet::new();
    if let Some(arr) = wake.get("supersededMessageSeqs").and_then(Value::as_array) {
        for item in arr {
            superseded.insert(json_non_neg_safe_int(item)?);
        }
    }
    let seqs = wake.get("messageSeqs")?.as_array()?;
    let mut out = Vec::with_capacity(seqs.len());
    for item in seqs {
        let seq = json_non_neg_safe_int(item)?;
        if !superseded.contains(&seq) {
            out.push(seq);
        }
    }
    Some(out)
}

fn clone_public_task(task: &Map<String, Value>) -> Value {
    let mut pending_seqs = HashSet::new();
    let pending_messages: Vec<Value> = task
        .get("messageLedger")
        .and_then(Value::as_array)
        .map(|ledger| {
            ledger
                .iter()
                .filter(|m| m.get("status").and_then(Value::as_str) == Some("pending"))
                .map(|m| {
                    if let Some(seq) = m.get("messageSeq").and_then(json_non_neg_safe_int) {
                        pending_seqs.insert(seq);
                    }
                    let mut entry = Map::new();
                    entry.insert(
                        "messageSeq".into(),
                        m.get("messageSeq").cloned().unwrap_or(Value::Null),
                    );
                    entry.insert(
                        "messageAt".into(),
                        m.get("messageAt").cloned().unwrap_or(Value::Null),
                    );
                    entry.insert(
                        "lastRemindedAt".into(),
                        m.get("lastRemindedAt").cloned().unwrap_or(Value::Null),
                    );
                    if m.get("replyRequired").and_then(Value::as_bool) == Some(true) {
                        entry.insert("replyRequired".into(), Value::Bool(true));
                        entry.insert(
                            "expectedReply".into(),
                            m.get("expectedReply").cloned().unwrap_or(Value::Null),
                        );
                        entry.insert(
                            "replyDeadlineAt".into(),
                            m.get("replyDeadlineAt").cloned().unwrap_or(Value::Null),
                        );
                        entry.insert(
                            "nextCheckAt".into(),
                            m.get("nextCheckAt").cloned().unwrap_or(Value::Null),
                        );
                    }
                    Value::Object(entry)
                })
                .collect()
        })
        .unwrap_or_default();

    let active_wakes: Vec<Value> = task
        .get("wakeBatches")
        .and_then(Value::as_array)
        .map(|batches| {
            batches
                .iter()
                .filter_map(|w| {
                    let obj = w.as_object()?;
                    if obj.get("status").and_then(Value::as_str) == Some("complete") {
                        return None;
                    }
                    let eff: Vec<Value> = effective_wake_message_seqs(obj)
                        .unwrap_or_default()
                        .into_iter()
                        .filter(|seq| pending_seqs.contains(seq))
                        .map(|seq| json!(seq))
                        .collect();
                    if eff.is_empty() {
                        return None;
                    }
                    Some(json!({
                        "wakeId": obj.get("wakeId").cloned().unwrap_or(Value::Null),
                        "messageSeqs": eff,
                        "leaseStartedAt": obj.get("leaseStartedAt").cloned().unwrap_or(Value::Null),
                        "sentAt": obj.get("sentAt").cloned().unwrap_or(Value::Null),
                        "status": obj.get("status").cloned().unwrap_or(Value::Null),
                        "legacy": is_js_truthy(obj.get("legacy")),
                    }))
                })
                .collect()
        })
        .unwrap_or_default();

    let mut pending_opt = Some(pending_messages);
    let mut wakes_opt = Some(active_wakes);
    let mut result = Map::new();
    for &field in PUBLIC_FIELDS {
        if field == "pendingMessages" {
            result.insert(field.into(), Value::Array(pending_opt.take().unwrap_or_default()));
        } else if field == "activeWakes" {
            result.insert(field.into(), Value::Array(wakes_opt.take().unwrap_or_default()));
        } else {
            result.insert(field.into(), task.get(field).cloned().unwrap_or(Value::Null));
        }
    }
    Value::Object(result)
}

fn read_json_optional(path: &Path) -> Option<Value> {
    let raw = fs::read_to_string(path).ok()?;
    let stripped = raw.strip_prefix('\u{FEFF}').unwrap_or(&raw);
    serde_json::from_str(stripped).ok()
}

fn parse_positive_pid(val: &Value) -> Option<u32> {
    match val {
        Value::Number(n) => {
            if let Some(u) = n.as_u64() {
                if u > 0 && u <= (u32::MAX as u64) {
                    return Some(u as u32);
                }
            } else if let Some(f) = n.as_f64() {
                if f.is_finite() && f.fract() == 0.0 && f > 0.0 && f <= (u32::MAX as f64) {
                    return Some(f as u32);
                }
            }
            None
        }
        Value::String(s) => {
            let trimmed = s.trim();
            if trimmed.is_empty() {
                return None;
            }
            let f: f64 = trimmed.parse().ok()?;
            if f.is_finite() && f.fract() == 0.0 && f > 0.0 && f <= (u32::MAX as f64) {
                Some(f as u32)
            } else {
                None
            }
        }
        _ => None,
    }
}

#[cfg(windows)]
fn process_is_alive(pid: u32) -> bool {
    use windows_sys::Win32::Foundation::{CloseHandle, GetLastError, ERROR_ACCESS_DENIED};
    use windows_sys::Win32::System::Threading::{
        GetExitCodeProcess, OpenProcess, WaitForSingleObject, PROCESS_QUERY_LIMITED_INFORMATION,
    };

    const STILL_ACTIVE: u32 = 259;
    const SYNCHRONIZE_RIGHT: u32 = 0x0010_0000;
    const WAIT_TIMEOUT_CODE: u32 = 0x0000_0102;

    if pid == 0 {
        return false;
    }
    unsafe {
        let mut has_sync = true;
        let mut handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE_RIGHT, 0, pid);
        if handle.is_null() {
            if GetLastError() == ERROR_ACCESS_DENIED {
                has_sync = false;
                handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
                if handle.is_null() {
                    return GetLastError() == ERROR_ACCESS_DENIED;
                }
            } else {
                return false;
            }
        }
        let mut exit_code: u32 = 0;
        let ok = GetExitCodeProcess(handle, &mut exit_code);
        let alive = if ok != 0 && exit_code == STILL_ACTIVE {
            if has_sync {
                WaitForSingleObject(handle, 0) == WAIT_TIMEOUT_CODE
            } else {
                true
            }
        } else {
            false
        };
        CloseHandle(handle);
        alive
    }
}

#[cfg(not(windows))]
fn process_is_alive(pid: u32) -> bool {
    if pid == 0 {
        return false;
    }
    Path::new(&format!("/proc/{pid}")).exists()
}

fn parse_rfc3339_ms(s: &str) -> Option<i64> {
    DateTime::parse_from_rfc3339(s)
        .ok()
        .map(|dt| dt.timestamp_millis())
}

fn json_non_neg_safe_int(val: &Value) -> Option<u64> {
    let n = val.as_number()?;
    if let Some(u) = n.as_u64() {
        if u <= MAX_SAFE_INTEGER {
            return Some(u);
        }
    } else if let Some(i) = n.as_i64() {
        if i >= 0 && (i as u64) <= MAX_SAFE_INTEGER {
            return Some(i as u64);
        }
    } else if let Some(f) = n.as_f64() {
        if f.is_finite() && f >= 0.0 && f.fract() == 0.0 && f <= (MAX_SAFE_INTEGER as f64) {
            return Some(f as u64);
        }
    }
    None
}

fn is_js_truthy(val: Option<&Value>) -> bool {
    match val {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        Some(Value::Number(n)) => n.as_f64().map(|f| f != 0.0 && !f.is_nan()).unwrap_or(false),
        Some(Value::String(s)) => !s.is_empty(),
        Some(Value::Array(_)) | Some(Value::Object(_)) => true,
    }
}

fn required_string(value: Option<&Value>, name: &str, maximum: usize) -> Result<String, ToolError> {
    let raw = match value {
        None | Some(Value::Null) => {
            return Err(ToolError::new(
                "INVALID_ARGUMENT",
                format!("{name} 不能为空"),
            ));
        }
        Some(Value::String(s)) => s.clone(),
        Some(Value::Number(n)) => n.to_string(),
        Some(Value::Bool(b)) => b.to_string(),
        Some(other) => other.to_string(),
    };
    let normalized = raw.trim().to_string();
    if normalized.is_empty() {
        return Err(ToolError::new(
            "INVALID_ARGUMENT",
            format!("{name} 不能为空"),
        ));
    }
    if normalized.encode_utf16().count() > maximum {
        return Err(ToolError::new(
            "INVALID_ARGUMENT",
            format!("{name} 不能超过 {maximum} 个字符"),
        ));
    }
    Ok(normalized)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    fn temp_test_dir(prefix: &str) -> PathBuf {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "napcat-task-readonly-test-{prefix}-{}-{nanos}",
            std::process::id()
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn make_test_config(root: &Path) -> Config {
        let state_dir = root.join("state");
        fs::create_dir_all(&state_dir).unwrap();
        Config {
            root_dir: root.to_path_buf(),
            index_mjs_path: root.join("src").join("index.mjs"),
            binding_path: root.join("binding.json"),
            state_path: state_dir.join("dedupe.json"),
            task_registry_path: state_dir.join("task-registry.json"),
            task_router_state_path: state_dir.join("dedupe.json"),
            control_state_path: state_dir.join("control-state.json"),
            supervisor_runtime_path: state_dir.join("supervisor-runtime.json"),
            task_router_runtime_path: state_dir.join("task-router-runtime.json"),
            task_router_log_path: state_dir.join("task-router.jsonl"),
            task_router_stop_path: state_dir.join("task-router.stop"),
            task_router_lock_path: state_dir.join("task-router.lock"),
            task_router_maintenance_path: state_dir.join("task-router.maintenance.json"),
            task_router_alert_path: state_dir.join("automation-alert.json"),
            task_router_interval_ms: 30_000,
            task_router_autostart: true,
            base_url: "http://127.0.0.1:3010".to_string(),
            access_token: "test-token".to_string(),
            allow_empty_token: false,
            timeout_ms: 5_000,
            file_upload_timeout_ms: 120_000,
            file_download_timeout_ms: 120_000,
            relay_trusted_core_enabled: false,
            cold_idle_ms: 15_000,
            node_exe: PathBuf::from("node"),
        }
    }

    fn sample_v3_registry() -> Value {
        json!({
            "schemaVersion": 3,
            "tasks": {
                "task-b": {
                    "taskId": "task-b",
                    "conversationId": "conv-b",
                    "localRole": "development",
                    "sourceMachine": "development",
                    "targetMachine": "training",
                    "trustedPeerQq": "200002",
                    "generation": 2,
                    "status": "closed",
                    "lastSeenSeq": 10,
                    "lastAckedSeq": 10,
                    "lastSeenAt": "2026-08-12T10:00:00.000Z",
                    "lastAckedAt": "2026-08-12T10:01:00.000Z",
                    "wakeCooldownMs": 60000,
                    "wakePending": false,
                    "wakeSentAt": null,
                    "wakeMessageSeq": null,
                    "wakeMessageAt": null,
                    "activeWakeId": null,
                    "wakePromptSha256": null,
                    "lastWakeAt": null,
                    "ledgerInitialized": true,
                    "messageLedger": [
                        {
                            "messageSeq": 10,
                            "messageAt": "2026-08-12T10:00:00.000Z",
                            "status": "acked",
                            "lastRemindedAt": null,
                            "replyRequired": false,
                            "expectedReply": null,
                            "replyDeadlineAt": null,
                            "nextCheckAt": null
                        }
                    ],
                    "wakeBatches": [],
                    "createdAt": "2026-08-12T09:00:00.000Z",
                    "updatedAt": "2026-08-12T10:01:00.000Z"
                },
                "task-a": {
                    "taskId": "task-a",
                    "conversationId": "conv-a",
                    "localRole": "development",
                    "sourceMachine": "training",
                    "targetMachine": "development",
                    "trustedPeerQq": "200002",
                    "generation": 1,
                    "status": "open",
                    "lastSeenSeq": 202,
                    "lastAckedSeq": 199,
                    "lastSeenAt": "2026-08-12T11:02:00.000Z",
                    "lastAckedAt": "2026-08-12T10:50:00.000Z",
                    "wakeCooldownMs": 90000,
                    "wakePending": true,
                    "wakeSentAt": "2026-08-12T11:02:05.000Z",
                    "wakeMessageSeq": 202,
                    "wakeMessageAt": "2026-08-12T11:02:00.000Z",
                    "activeWakeId": "wake-2",
                    "wakePromptSha256": "abc123",
                    "lastWakeAt": "2026-08-12T11:02:05.000Z",
                    "ledgerInitialized": true,
                    "messageLedger": [
                        {
                            "messageSeq": 199,
                            "messageAt": "2026-08-12T10:50:00.000Z",
                            "status": "acked",
                            "lastRemindedAt": null,
                            "replyRequired": false,
                            "expectedReply": null,
                            "replyDeadlineAt": null,
                            "nextCheckAt": null
                        },
                        {
                            "messageSeq": 201,
                            "messageAt": "2026-08-12T11:01:00.000Z",
                            "status": "pending",
                            "lastRemindedAt": "2026-08-12T11:02:05.000Z",
                            "replyRequired": false,
                            "expectedReply": null,
                            "replyDeadlineAt": null,
                            "nextCheckAt": null
                        },
                        {
                            "messageSeq": 202,
                            "messageAt": "2026-08-12T11:02:00.000Z",
                            "status": "pending",
                            "lastRemindedAt": "2026-08-12T11:02:05.000Z",
                            "replyRequired": true,
                            "expectedReply": "DONE_OK",
                            "replyDeadlineAt": "2026-08-12T12:00:00.000Z",
                            "nextCheckAt": "2026-08-12T11:30:00.000Z"
                        }
                    ],
                    "wakeBatches": [
                        {
                            "wakeId": "wake-1",
                            "messageSeqs": [201],
                            "messageTimes": ["2026-08-12T11:01:00.000Z"],
                            "boundaryMessageSeq": 201,
                            "boundaryMessageAt": "2026-08-12T11:01:00.000Z",
                            "leaseStartedAt": "2026-08-12T11:01:05.000Z",
                            "sentAt": "2026-08-12T11:01:05.000Z",
                            "promptSha256": "old111",
                            "status": "sent",
                            "acknowledgedSeqs": [],
                            "supersededMessageSeqs": [201],
                            "legacy": false
                        },
                        {
                            "wakeId": "wake-2",
                            "messageSeqs": [201, 202],
                            "messageTimes": ["2026-08-12T11:01:00.000Z", "2026-08-12T11:02:00.000Z"],
                            "boundaryMessageSeq": 202,
                            "boundaryMessageAt": "2026-08-12T11:02:00.000Z",
                            "leaseStartedAt": "2026-08-12T11:02:05.000Z",
                            "sentAt": "2026-08-12T11:02:05.000Z",
                            "promptSha256": "abc123",
                            "status": "sent",
                            "acknowledgedSeqs": [],
                            "supersededMessageSeqs": [],
                            "legacy": false
                        }
                    ],
                    "createdAt": "2026-08-12T10:40:00.000Z",
                    "updatedAt": "2026-08-12T11:02:05.000Z"
                }
            }
        })
    }

    #[test]
    fn test_task_list_and_status_when_registry_missing() {
        let dir = temp_test_dir("missing");
        let cfg = make_test_config(&dir);

        let ToolOutcome::Value(listed) = handle_napcat_task_list(&cfg, &json!({})) else {
            panic!("expected Value");
        };
        assert_eq!(listed, json!({ "ok": true, "tasks": [] }));

        let ToolOutcome::Value(st) =
            handle_napcat_task_status(&cfg, &json!({ "task_id": "nonexistent" }))
        else {
            panic!("expected Value");
        };
        assert_eq!(st, json!({ "ok": true, "task": null }));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_task_list_sorting_filtering_and_all_25_public_fields() {
        let dir = temp_test_dir("v3-full");
        let cfg = make_test_config(&dir);
        fs::write(
            &cfg.task_registry_path,
            serde_json::to_string_pretty(&sample_v3_registry()).unwrap(),
        )
        .unwrap();

        // All tasks sorted ascending by taskId
        let ToolOutcome::Value(all) = handle_napcat_task_list(&cfg, &json!({})) else {
            panic!("expected Value");
        };
        assert_eq!(all["ok"], true);
        let tasks = all["tasks"].as_array().unwrap();
        assert_eq!(tasks.len(), 2);
        assert_eq!(tasks[0]["taskId"], "task-a");
        assert_eq!(tasks[1]["taskId"], "task-b");

        // Verify exact 25 PUBLIC_FIELDS on task-a
        let obj_a = tasks[0].as_object().unwrap();
        assert_eq!(obj_a.len(), PUBLIC_FIELDS.len());
        assert_eq!(PUBLIC_FIELDS.len(), 25);
        for &field in PUBLIC_FIELDS {
            assert!(obj_a.contains_key(field), "missing field {field}");
        }

        // Verify pendingMessages (replyRequired omitted when false, present when true)
        let pending = obj_a["pendingMessages"].as_array().unwrap();
        assert_eq!(pending.len(), 2);
        assert_eq!(pending[0]["messageSeq"], 201);
        assert!(pending[0].get("replyRequired").is_none());
        assert_eq!(pending[1]["messageSeq"], 202);
        assert_eq!(pending[1]["replyRequired"], true);
        assert_eq!(pending[1]["expectedReply"], "DONE_OK");

        // Verify activeWakes excludes fully superseded wake-1 and keeps wake-2
        let wakes = obj_a["activeWakes"].as_array().unwrap();
        assert_eq!(wakes.len(), 1);
        assert_eq!(wakes[0]["wakeId"], "wake-2");
        assert_eq!(wakes[0]["messageSeqs"], json!([201, 202]));
        assert_eq!(wakes[0]["legacy"], false);

        // Filter by status = closed
        let ToolOutcome::Value(closed) =
            handle_napcat_task_list(&cfg, &json!({ "status": "closed" }))
        else {
            panic!("expected Value");
        };
        assert_eq!(closed["tasks"].as_array().unwrap().len(), 1);
        assert_eq!(closed["tasks"][0]["taskId"], "task-b");

        // Status lookup for single task
        let ToolOutcome::Value(single) =
            handle_napcat_task_status(&cfg, &json!({ "task_id": " task-a " }))
        else {
            panic!("expected Value");
        };
        assert_eq!(single["ok"], true);
        assert_eq!(single["task"]["taskId"], "task-a");

        // Invalid status & empty task_id validation
        let ToolOutcome::Error(bad_status) =
            handle_napcat_task_list(&cfg, &json!({ "status": "paused" }))
        else {
            panic!("expected Error");
        };
        assert_eq!(bad_status.code, "INVALID_ARGUMENT");

        let ToolOutcome::Error(empty_id) =
            handle_napcat_task_status(&cfg, &json!({ "task_id": "   " }))
        else {
            panic!("expected Error");
        };
        assert_eq!(empty_id.code, "INVALID_ARGUMENT");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_task_registry_legacy_or_corrupt_falls_back_to_cold() {
        let dir = temp_test_dir("fallback");
        let cfg = make_test_config(&dir);

        // Schema v2 -> FallbackToCold
        fs::write(
            &cfg.task_registry_path,
            json!({ "schemaVersion": 2, "tasks": {} }).to_string(),
        )
        .unwrap();
        assert!(matches!(
            handle_napcat_task_list(&cfg, &json!({})),
            ToolOutcome::FallbackToCold
        ));
        assert!(matches!(
            handle_napcat_task_status(&cfg, &json!({ "task_id": "x" })),
            ToolOutcome::FallbackToCold
        ));

        // Corrupt JSON -> FallbackToCold
        fs::write(&cfg.task_registry_path, "{broken").unwrap();
        assert!(matches!(
            handle_napcat_task_list(&cfg, &json!({})),
            ToolOutcome::FallbackToCold
        ));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_task_router_status_alive_and_stopped() {
        let dir = temp_test_dir("router-status");
        let cfg = make_test_config(&dir);

        // Missing runtime/lock -> stopped
        let ToolOutcome::Value(stopped) = handle_napcat_task_router_status(&cfg) else {
            panic!("expected Value");
        };
        assert_eq!(stopped["ok"], true);
        assert_eq!(stopped["router"]["enabled"], true);
        assert_eq!(stopped["router"]["alive"], false);
        assert_eq!(stopped["router"]["state"], "stopped");
        assert_eq!(stopped["router"]["runtime"], Value::Null);
        assert_eq!(stopped["router"]["lock"], Value::Null);
        assert_eq!(stopped["router"]["intervalMs"], 30_000);
        let paths = stopped["router"]["paths"].as_object().unwrap();
        for key in [
            "registry",
            "binding",
            "state",
            "runtimeState",
            "log",
            "stopFile",
            "lock",
            "maintenance",
            "alert",
        ] {
            assert!(paths.contains_key(key), "missing path key {key}");
        }

        // Matching current live PID + startedAt -> alive = true
        let pid = std::process::id();
        let started_at = "2026-12-08T13:00:00.000Z";
        fs::write(
            &cfg.task_router_runtime_path,
            json!({ "pid": pid, "state": "watching", "startedAt": started_at }).to_string(),
        )
        .unwrap();
        fs::write(
            &cfg.task_router_lock_path,
            json!({ "pid": pid, "startedAt": started_at }).to_string(),
        )
        .unwrap();
        let ToolOutcome::Value(live) = handle_napcat_task_router_status(&cfg) else {
            panic!("expected Value");
        };
        assert_eq!(live["router"]["alive"], true);
        assert_eq!(live["router"]["state"], "watching");

        // Mismatched startedAt -> alive = false
        fs::write(
            &cfg.task_router_lock_path,
            json!({ "pid": pid, "startedAt": "2026-12-08T12:00:00.000Z" }).to_string(),
        )
        .unwrap();
        let ToolOutcome::Value(stale) = handle_napcat_task_router_status(&cfg) else {
            panic!("expected Value");
        };
        assert_eq!(stale["router"]["alive"], false);
        assert_eq!(stale["router"]["state"], "stopped");

        assert!(process_is_alive(pid));
        assert!(!process_is_alive(0));
        assert!(!process_is_alive(u32::MAX - 3));

        let _ = fs::remove_dir_all(&dir);
    }
}
