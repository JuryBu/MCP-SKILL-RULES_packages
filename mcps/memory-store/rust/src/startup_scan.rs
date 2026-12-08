use std::fs;
use std::path::Path;

use serde_json::Value;

const TERMINAL_SCHEDULER_STATES: &[&str] = &[
    "Succeeded",
    "Deferred",
    "FailedFinal",
    "Cancelled",
    "RepairRequired",
];

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StartupScanReport {
    pub needs_node_worker: bool,
    pub reasons: Vec<String>,
}

/// 冷启 0-Node 只读速扫（按生产实盘与 TS 权威存储三件套校准，fail-closed 且零误拉）：
/// 1. `record-recovery/admissions/*.admission.json`：仅缺对应权威 ledger 或 capsule 损坏时拉 Node；
/// 2. `record-recovery/record-scheduler-*.json`：校验 `schemaVersion`、`task.admission.state != "LedgerCreated"` 及终态；
/// 3. `record-scheduler-coordinator.snapshot.json`：校验 `schemaVersion==1` + `snapshot` 体、`repairRequired` 与 `activeClaims`；
/// 4. Provider 三件套（`record-provider-control.json` / `record-provider-control.initialized` / `provider-control-install/manifest.json`）：
///    全无视为首次运行（0-Node），残缺/损坏/非法标志/存在活跃或不确定或探针租约（含缺失 `breaker`）均 fail-closed 拉 Node；
/// 5. `tasks/*.json`（跳过 `*.corrupt.*`）：仅跳过带真实 `schedulerAdmission` 字段的投影（由权威 ledger 裁决）；
///    其余任何无 `schedulerAdmission` 的 `running`/`suspended`/`queued` 或损坏任务均拉 Node。
pub fn scan_startup_recovery_needs(data_root: &Path) -> StartupScanReport {
    let mut reasons = Vec::new();

    scan_record_admissions(data_root, &mut reasons);
    scan_record_scheduler_ledgers(data_root, &mut reasons);
    scan_coordinator_snapshot(data_root, &mut reasons);
    scan_provider_control(data_root, &mut reasons);
    scan_generic_tasks(data_root, &mut reasons);

    StartupScanReport {
        needs_node_worker: !reasons.is_empty(),
        reasons,
    }
}

pub fn scan_provider_control_issues(data_root: &Path) -> Vec<String> {
    let mut reasons = Vec::new();
    scan_provider_control(data_root, &mut reasons);
    reasons
}

fn scan_record_admissions(data_root: &Path, reasons: &mut Vec<String>) {
    let recovery_dir = data_root.join("record-recovery");
    let dir = recovery_dir.join("admissions");
    let Ok(entries) = fs::read_dir(&dir) else {
        return;
    };
    for entry in entries.flatten() {
        let Some(name) = entry.file_name().into_string().ok() else {
            continue;
        };
        let Some(task_id) = name.strip_suffix(".admission.json") else {
            continue;
        };
        let ledger_path = recovery_dir.join(format!("record-scheduler-{task_id}.json"));
        if !ledger_path.is_file() {
            reasons.push(format!("pending_record_admission_without_ledger:{name}"));
            return;
        }
        let path = entry.path();
        match fs::read_to_string(&path)
            .ok()
            .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
        {
            Some(Value::Object(_)) => {}
            _ => {
                reasons.push(format!("corrupt_record_admission:{name}"));
                return;
            }
        }
    }
}

fn scan_record_scheduler_ledgers(data_root: &Path, reasons: &mut Vec<String>) {
    let dir = data_root.join("record-recovery");
    let Ok(entries) = fs::read_dir(&dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let Some(name) = entry.file_name().into_string().ok() else {
            continue;
        };
        if !name.starts_with("record-scheduler-") || !name.ends_with(".json") {
            continue;
        }
        if name.contains(".corrupt.") {
            continue;
        }
        let raw = match fs::read_to_string(&path) {
            Ok(s) => s,
            Err(_) => {
                reasons.push(format!("unreadable_scheduler_ledger:{name}"));
                return;
            }
        };
        let val: Value = match serde_json::from_str(&raw) {
            Ok(v) => v,
            Err(_) => {
                reasons.push(format!("corrupt_scheduler_ledger:{name}"));
                return;
            }
        };
        let Some(obj) = val.as_object() else {
            reasons.push(format!("malformed_scheduler_ledger:{name}"));
            return;
        };
        if obj.get("schemaVersion").and_then(|v| v.as_u64()).is_none()
            && obj.get("task").is_some()
        {
            reasons.push(format!("missing_scheduler_ledger_schema_version:{name}"));
            return;
        }
        if obj
            .get("task")
            .and_then(|t| t.get("admission"))
            .and_then(|a| a.get("state"))
            .and_then(|s| s.as_str())
            == Some("LedgerCreated")
        {
            reasons.push(format!("unbound_scheduler_ledger:{name}"));
            return;
        }
        let state_str = obj
            .get("state")
            .and_then(|v| v.as_str())
            .or_else(|| {
                obj.get("task")
                    .and_then(|t| t.get("state"))
                    .and_then(|v| v.as_str())
            });
        match state_str {
            Some(st) if TERMINAL_SCHEDULER_STATES.contains(&st) => {}
            Some(st) => {
                reasons.push(format!("non_terminal_scheduler_ledger:{name}:{st}"));
                return;
            }
            None => {
                reasons.push(format!("malformed_scheduler_ledger:{name}"));
                return;
            }
        }
    }
}

fn scan_coordinator_snapshot(data_root: &Path, reasons: &mut Vec<String>) {
    let path = data_root.join("record-scheduler-coordinator.snapshot.json");
    if !path.exists() {
        return;
    }
    let raw = match fs::read_to_string(&path) {
        Ok(s) => s,
        Err(_) => {
            reasons.push("unreadable_coordinator_snapshot".to_string());
            return;
        }
    };
    let val: Value = match serde_json::from_str(&raw) {
        Ok(v) => v,
        Err(_) => {
            reasons.push("corrupt_coordinator_snapshot".to_string());
            return;
        }
    };
    let Some(obj) = val.as_object() else {
        reasons.push("malformed_coordinator_snapshot".to_string());
        return;
    };

    if obj.get("schemaVersion").and_then(|v| v.as_u64()) != Some(1) {
        reasons.push("unknown_coordinator_schema_version".to_string());
        return;
    }
    let Some(snapshot) = obj.get("snapshot").and_then(|v| v.as_object()) else {
        reasons.push("missing_coordinator_snapshot_body".to_string());
        return;
    };
    if snapshot.get("repairRequired").and_then(|v| v.as_bool()) == Some(true) {
        reasons.push("coordinator_repair_required".to_string());
        return;
    }
    let active_claim_count = snapshot
        .get("activeClaimCount")
        .and_then(|v| v.as_u64())
        .unwrap_or(0);
    if active_claim_count > 0 {
        reasons.push(format!("coordinator_active_claim_count:{active_claim_count}"));
        return;
    }
    if let Some(claims) = snapshot.get("activeClaims") {
        let has_claims = match claims {
            Value::Array(arr) => !arr.is_empty(),
            Value::Object(map) => !map.is_empty(),
            _ => true,
        };
        if has_claims {
            reasons.push("coordinator_active_claims".to_string());
        }
    }
}

fn scan_provider_control(data_root: &Path, reasons: &mut Vec<String>) {
    let control_path = data_root.join("record-provider-control.json");
    let marker_path = data_root.join("record-provider-control.initialized");
    let manifest_path = data_root
        .join("provider-control-install")
        .join("manifest.json");

    let has_control = control_path.exists();
    let has_marker = marker_path.exists();
    let has_manifest = manifest_path.exists();

    // 三件套全缺失 → 首次运行（未初始化），保持 0-Node，待首次写/模型调用按需初始化
    if !has_control && !has_marker && !has_manifest {
        return;
    }
    // 任一存在而其余缺失 → 对齐 provider-control-store.ts:1002-1014 属 repair-required，fail-closed 拉 Node
    if !has_control || !has_marker || !has_manifest {
        reasons.push(format!(
            "provider_control_triad_incomplete:control={has_control},marker={has_marker},manifest={has_manifest}"
        ));
        return;
    }

    // 校验 marker 与 manifest 为合法 JSON 对象
    for (label, path) in [("marker", &marker_path), ("manifest", &manifest_path)] {
        let ok = fs::read_to_string(path)
            .ok()
            .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
            .map(|v| v.is_object())
            .unwrap_or(false);
        if !ok {
            reasons.push(format!("corrupt_provider_control_{label}"));
            return;
        }
    }

    let raw = match fs::read_to_string(&control_path) {
        Ok(s) => s,
        Err(_) => {
            reasons.push("unreadable_provider_control".to_string());
            return;
        }
    };
    let val: Value = match serde_json::from_str(&raw) {
        Ok(v) => v,
        Err(_) => {
            reasons.push("corrupt_provider_control".to_string());
            return;
        }
    };
    let Some(obj) = val.as_object() else {
        reasons.push("malformed_provider_control".to_string());
        return;
    };

    if obj.get("schemaVersion").and_then(|v| v.as_u64()) != Some(2) {
        reasons.push("unknown_provider_control_schema_version".to_string());
        return;
    }
    if obj.get("kind").and_then(|v| v.as_str()) != Some("record-provider-control") {
        reasons.push("unexpected_provider_control_kind".to_string());
        return;
    }
    if obj.get("initialized").and_then(|v| v.as_bool()) != Some(true) {
        reasons.push("provider_control_uninitialized".to_string());
        return;
    }
    if obj.get("dispatchBlocked").and_then(|v| v.as_bool()) == Some(true) {
        reasons.push("provider_control_dispatch_blocked".to_string());
        return;
    }
    if obj.get("repairRequired").and_then(|v| v.as_bool()) == Some(true) {
        reasons.push("provider_control_repair_required".to_string());
        return;
    }

    let Some(Value::Object(pool_map)) = obj.get("pools") else {
        reasons.push("provider_control_missing_pools".to_string());
        return;
    };
    for (pool_name, pool_val) in pool_map {
        let Some(pool) = pool_val.as_object() else {
            reasons.push(format!("provider_pool_malformed:{pool_name}"));
            return;
        };
        let active_leases = pool
            .get("activeLeases")
            .and_then(|v| v.as_array())
            .map(|a| !a.is_empty())
            .unwrap_or(true);
        let uncertain_leases = pool
            .get("uncertainLeases")
            .and_then(|v| v.as_array())
            .map(|a| !a.is_empty())
            .unwrap_or(true);
        // breaker 缺失按 fail-closed 处理
        let Some(breaker) = pool.get("breaker").and_then(|b| b.as_object()) else {
            reasons.push(format!("provider_pool_missing_breaker:{pool_name}"));
            return;
        };
        let probe_lease = match breaker.get("probeLease") {
            Some(Value::Null) => false,
            _ => true,
        };
        if active_leases || uncertain_leases || probe_lease {
            reasons.push(format!("provider_pool_leases:{pool_name}"));
            return;
        }
    }
}

fn scan_generic_tasks(data_root: &Path, reasons: &mut Vec<String>) {
    let dir = data_root.join("tasks");
    let Ok(entries) = fs::read_dir(&dir) else {
        return;
    };
    for entry in entries.flatten() {
        let Some(name) = entry.file_name().into_string().ok() else {
            continue;
        };
        if !name.ends_with(".json") || name.contains(".corrupt.") {
            continue;
        }
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let raw = match fs::read_to_string(&path) {
            Ok(s) => s,
            Err(_) => {
                reasons.push(format!("unreadable_task:{name}"));
                return;
            }
        };
        let val: Value = match serde_json::from_str(&raw) {
            Ok(v) => v,
            Err(_) => {
                reasons.push(format!("corrupt_task:{name}"));
                return;
            }
        };
        let Some(obj) = val.as_object() else {
            reasons.push(format!("malformed_task:{name}"));
            return;
        };
        // 仅跳过真实带有 schedulerAdmission 的 scheduler 投影（对齐 background-tasks.ts:84 & 1958-1975）
        let has_scheduler_admission = obj
            .get("schedulerAdmission")
            .map(|v| v.is_object())
            .unwrap_or(false);
        if has_scheduler_admission {
            continue;
        }
        let status = obj.get("status").and_then(|v| v.as_str()).unwrap_or("");
        if matches!(status, "running" | "suspended" | "queued") {
            reasons.push(format!("active_generic_task:{name}:{status}"));
            return;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mk_temp_root() -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("ms-rust-scan-test-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn dirty_steady_production_state_keeps_zero_node() {
        let root = mk_temp_root();
        fs::create_dir_all(root.join("auto-summary-transactions").join("tx1")).unwrap();
        fs::write(
            root.join("auto-summary-transactions").join("tx1").join("active.json"),
            r#"{"phase":"complete"}"#,
        )
        .unwrap();
        fs::create_dir_all(root.join("tasks")).unwrap();
        fs::write(
            root.join("tasks").join("record-scheduler-old.json"),
            r#"{"id":"record-scheduler-old","kind":"record-update","status":"running","schedulerAdmission":{"taskId":"record-scheduler-old"}}"#,
        )
        .unwrap();
        fs::write(
            root.join("tasks").join("broken.json.corrupt.123"),
            "not-json",
        )
        .unwrap();
        fs::create_dir_all(root.join("record-recovery").join("admissions")).unwrap();
        fs::write(
            root.join("record-recovery").join("admissions").join("t1.admission.json"),
            r#"{"kind":"record-scheduler-admission-capsule","taskId":"t1"}"#,
        )
        .unwrap();
        fs::write(
            root.join("record-recovery").join("record-scheduler-t1.json"),
            r#"{"schemaVersion":2,"task":{"state":"RepairRequired","admission":{"state":"EnvelopeBound"}}}"#,
        )
        .unwrap();
        fs::write(
            root.join("record-recovery").join("record-scheduler-2.json"),
            r#"{"schemaVersion":2,"task":{"state":"Deferred","admission":{"state":"EnvelopeBound"}}}"#,
        )
        .unwrap();
        fs::write(
            root.join("record-scheduler-coordinator.snapshot.json"),
            r#"{"schemaVersion":1,"ownerLease":{"expiresAtMs":1},"snapshot":{"version":4,"activeClaims":[],"activeClaimCount":0,"repairRequired":false}}"#,
        )
        .unwrap();
        fs::write(
            root.join("record-provider-control.initialized"),
            r#"{"schemaVersion":1,"initializationId":"init-1"}"#,
        )
        .unwrap();
        fs::create_dir_all(root.join("provider-control-install")).unwrap();
        fs::write(
            root.join("provider-control-install").join("manifest.json"),
            r#"{"schemaVersion":1,"initializationId":"init-1"}"#,
        )
        .unwrap();
        fs::write(
            root.join("record-provider-control.json"),
            r#"{"schemaVersion":2,"kind":"record-provider-control","initialized":true,"dispatchBlocked":false,"repairRequired":false,"ownerLease":null,"pools":{"grok":{"activeLeases":[],"uncertainLeases":[],"breaker":{"probeLease":null}},"agy":{"activeLeases":[],"uncertainLeases":[],"breaker":{"probeLease":null}}}}"#,
        )
        .unwrap();

        let report = scan_startup_recovery_needs(&root);
        assert!(
            !report.needs_node_worker,
            "unexpected triggers: {:?}",
            report.reasons
        );
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn incomplete_provider_triad_or_legacy_running_record_triggers_node() {
        let root = mk_temp_root();
        // 只有 initialized marker 缺 control.json → 必须触发 repair
        fs::write(
            root.join("record-provider-control.initialized"),
            r#"{"schemaVersion":1}"#,
        )
        .unwrap();
        let report = scan_startup_recovery_needs(&root);
        assert!(report.needs_node_worker);
        assert!(report
            .reasons
            .iter()
            .any(|r| r.starts_with("provider_control_triad_incomplete")));
        let _ = fs::remove_dir_all(&root);

        // 无 schedulerAdmission 的旧 record-update running 任务必须触发结算
        let root2 = mk_temp_root();
        fs::create_dir_all(root2.join("tasks")).unwrap();
        fs::write(
            root2.join("tasks").join("legacy-record.json"),
            r#"{"id":"legacy-record","kind":"record-update","status":"running"}"#,
        )
        .unwrap();
        let report2 = scan_startup_recovery_needs(&root2);
        assert!(report2.needs_node_worker);
        let _ = fs::remove_dir_all(&root2);
    }
}
