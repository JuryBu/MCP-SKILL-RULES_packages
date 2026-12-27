use super::*;
use crate::admission::AdmissionLimits;
#[cfg(windows)]
use std::os::windows::process::CommandExt;
#[cfg(windows)]
use windows_sys::Win32::System::Threading::CREATE_NO_WINDOW;

struct TestDirectory(PathBuf);

impl TestDirectory {
    fn new() -> Self {
        let root =
            std::env::temp_dir().join(format!("sandbox-launch-unit-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&root).unwrap();
        Self(root)
    }
}

impl Drop for TestDirectory {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn manager(root: &Path) -> Arc<LaunchManager> {
    let admission = AdmissionController::new(AdmissionLimits::from_env());
    let leases = ManagedLeaseRegistry::new(Arc::clone(&admission));
    Arc::new(LaunchManager::with_registry(
        SandboxConfig::from_env(),
        admission,
        leases,
        Registry::new(root.to_owned()),
    ))
}

fn sample(root: &Path, id: &str, owner: &str) -> LaunchTask {
    let mut task = make_spec(
        &Registry::new(root.to_owned()),
        "echo launch-test-payload",
        root.to_owned(),
        root.to_owned(),
        owner.to_owned(),
        128,
        24,
        None,
        None,
    )
    .task;
    task.id = id.to_owned();
    task
}

#[test]
fn per_task_file_shadows_legacy_and_tombstone_rejects_resurrection() {
    let root = TestDirectory::new();
    let manager = manager(&root.0);
    let path = root.0.join("registry.json");
    let mut legacy = sample(&root.0, "legacy-test", "owner-old");
    let mut current = legacy.clone();
    current.owner_id = Some("owner-current".into());
    current.status = TaskStatus::Done;
    current.exit_code = Some(0);
    write_json_atomic(&path, &vec![legacy.clone()]).unwrap();
    manager.registry.save(&current).unwrap();
    assert!(manager.registry.save(&legacy).is_err());
    let mut scanned = Vec::new();
    let snapshot = manager.registry.scan(None, |task, _| scanned.push(task));
    assert!(snapshot.fault.is_none());
    assert_eq!(scanned.len(), 1);
    assert_eq!(scanned[0].owner(), "owner-current");
    manager
        .registry
        .tombstone(&current, now_epoch_ms())
        .unwrap();
    assert!(manager.registry.save(&current).is_err());
    scanned.clear();
    manager.registry.scan(None, |task, _| scanned.push(task));
    assert!(scanned.is_empty());

    legacy.id = "corrupt-authority".into();
    write_json_atomic(&path, &vec![legacy]).unwrap();
    fs::write(manager.registry.task_path("corrupt-authority"), b"\0\0").unwrap();
    let snapshot = manager
        .registry
        .scan(Some(now_epoch_ms()), |task, _| scanned.push(task));
    assert!(snapshot.fault.is_some());
    assert!(scanned.is_empty());
}

#[tokio::test]
async fn finished_index_preserves_list_status_and_owner_cleanup() {
    let root = TestDirectory::new();
    let manager = manager(&root.0);
    let mut current = sample(&root.0, "current", "owner-alpha");
    current.command = "你好👋".repeat(30);
    current.stdout_log = root.0.join("current.stdout.log");
    fs::write(&current.stdout_log, "真实日志\n").unwrap();
    current.status = TaskStatus::Done;
    current.exit_code = Some(0);
    current.finished_at_ms = Some(current.start_time + 90_000);
    manager.registry.save(&current).unwrap();

    let mut old = current.clone();
    old.id = "legacy-old".into();
    old.stdout_log = root.0.join("legacy-old.stdout.log");
    fs::write(&old.stdout_log, "旧版日志\n").unwrap();
    let mut second = old.clone();
    second.id = "legacy-second".into();
    second.stdout_log = root.0.join("legacy-second.stdout.log");
    write_json_atomic(
        &root.0.join("registry.json"),
        &[old.clone(), second.clone()],
    )
    .unwrap();
    manager.reap();

    assert!(manager
        .state
        .lock()
        .tasks
        .values()
        .all(|entry| matches!(entry, IndexedEntry::Finished(_))));
    assert_eq!(manager.overview_stats().total_tasks, 3);
    assert_eq!(manager.overview_stats().running_tasks, 0);
    assert_eq!(manager.state.lock().owners.len(), 1);
    let reply = manager.list("owner-alpha".into()).await;
    let listed = reply.structured.unwrap();
    assert_eq!(listed["tasks"].as_array().unwrap().len(), 3);
    assert_eq!(listed["tasks"][0]["taskId"], "current");
    assert_eq!(listed["tasks"][0]["commandPreview"], "你好👋".repeat(20));
    assert!(reply.text.contains("1m 30s"));

    assert!(matches!(
        manager.inspect(&old.id, "owner-beta"),
        Err(out) if out.text.contains("launch_owner_mismatch")
    ));
    let status = manager
        .status(old.id.clone(), "owner-alpha".into(), Duration::ZERO, 2)
        .await;
    assert!(status.text.contains("旧版日志"));
    assert!(matches!(
        manager.begin_stop(&current.id, "owner-alpha"),
        Err(out) if out.text.contains("已结束")
    ));
    let denied = manager
        .clean(Some(current.id.clone()), "owner-beta".into())
        .await;
    assert_eq!(denied.structured.unwrap()["cleaned"], 0);
    assert!(current.stdout_log.is_file());

    let cleaned = manager.clean(None, "owner-alpha".into()).await;
    assert_eq!(cleaned.structured.unwrap()["cleaned"], 3);
    assert!(!current.stdout_log.exists());
    assert!(!old.stdout_log.exists());
    assert!(manager.state.lock().owners.is_empty());
    let checked = manager
        .registry
        .scan(None, |record, _| panic!("revived {}", record.id));
    assert!(checked.fault.is_none());
    assert!(root.0.join("registry.json").is_file());
}

#[tokio::test]
async fn finished_record_replaced_on_disk_is_not_cleaned() {
    let root = TestDirectory::new();
    let manager = manager(&root.0);
    let mut original = sample(&root.0, "replaced", "owner-alpha");
    original.stdout_log = root.0.join("replaced.stdout.log");
    original.status = TaskStatus::Done;
    original.exit_code = Some(0);
    fs::write(&original.stdout_log, "original").unwrap();
    manager.registry.save(&original).unwrap();
    manager.reap();

    let mut altered = original.clone();
    fs::create_dir(root.0.join("different")).unwrap();
    altered.stdout_log = root.0.join("different/replaced.stdout.log");
    fs::write(&altered.stdout_log, "unrelated").unwrap();
    write_json_atomic(&manager.registry.task_path(&original.id), &altered).unwrap();
    assert!(matches!(
        manager.inspect(&original.id, "owner-alpha"),
        Err(out) if out.text.contains("launch_registry_read_failed")
    ));
    let cleaned = manager
        .clean(Some(original.id.clone()), "owner-alpha".into())
        .await;
    assert_eq!(cleaned.structured.unwrap()["cleaned"], 0);
    assert!(altered.stdout_log.is_file());
    assert!(original.stdout_log.is_file());
    assert!(manager.registry.task_path(&original.id).is_file());
}

#[test]
fn exit_marker_requires_token_pid_and_coherent_timestamps() {
    let root = TestDirectory::new();
    let mut task = sample(&root.0, "signed-marker", "owner-alpha");
    task.pid = 1234;
    let at = task.started_at();
    let path = task.exit_marker_path.as_ref().unwrap();
    let good = json!({
        "done": true, "pid": task.pid, "launchToken": task.launch_token,
        "startedAtMs": at, "finishedAtMs": at + 1, "exitCode": 0
    });
    for (key, invalid) in [
        ("done", json!(false)),
        ("pid", json!(task.pid + 1)),
        ("launchToken", json!("other-token")),
        ("startedAtMs", json!(at - 1)),
        ("finishedAtMs", json!(at + 4)),
        ("memoryLimitHit", json!(true)),
    ] {
        let mut bad = good.clone();
        bad[key] = invalid;
        write_json_atomic(path, &bad).unwrap();
        assert!(ExitMarker::read(&task, at + 2).is_none(), "{key}");
    }
    write_json_atomic(path, &good).unwrap();
    assert_eq!(ExitMarker::read(&task, at + 2).unwrap().exit_code, Some(0));
}

#[test]
fn memory_fields_use_the_existing_node_wire_spelling() {
    let input = LaunchParams::parse(json!({
        "maxMemoryMB": 128,
        "memoryRequestMB": 24
    }))
    .unwrap();
    assert_eq!(input.max_memory_mb, Some(128));
    assert_eq!(input.memory_request_mb, Some(24));
    let root = TestDirectory::new();
    let mut task = sample(&root.0, "wire-names", "owner-alpha");
    task.peak_memory_mb = Some(57);
    let wire = serde_json::to_value(task).unwrap();
    assert_eq!(wire["reservationMB"], 24);
    assert_eq!(wire["maxMemoryMB"], 128);
    assert_eq!(wire["peakMemoryMB"], 57);
    assert!(wire.get("reservationMb").is_none());
    let decoded: LaunchTask = serde_json::from_value(wire).unwrap();
    assert_eq!(decoded.reservation(), 24);
}

#[test]
fn null_action_treated_as_omitted_and_invalid_actions_rejected() {
    let parsed = LaunchParams::parse(json!({"action": null, "command": "echo ok"})).unwrap();
    assert!(parsed.action.is_none());
    assert!(LaunchParams::parse(json!(["status"])).is_err());
    assert!(LaunchParams::parse(json!({"action": "stop"})).is_err());
    assert!(LaunchParams::parse(json!({"action": 123})).is_err());
    assert!(LaunchParams::parse(json!({"command": "echo ok"})).is_ok());
}

#[cfg(windows)]
#[test]
fn legacy_unknown_is_adopted_and_untouched_by_other_owner() {
    let root = TestDirectory::new();
    let manager = manager(&root.0);
    let mut task = sample(&root.0, "legacy-unknown", "owner-alpha");
    task.pid = std::process::id();
    task.launch_token = None;
    task.native_control_path = None;
    write_json_atomic(&root.0.join("registry.json"), &vec![task.clone()]).unwrap();
    assert!(manager.admission.snapshot().recovery_pending);
    manager.reap();
    let overview = manager.overview_stats();
    assert!(overview.recovery_done);
    assert_eq!(overview.running_tasks, 1);
    assert_eq!(manager.admission.snapshot().active_reserved_mb, 24);
    let saved: LaunchTask = read_json(&manager.registry.task_path(&task.id)).unwrap();
    assert_eq!(saved.owner(), "owner-alpha");
    assert_eq!(saved.status, TaskStatus::Running);
    assert!(saved.process_identity.is_none());
    assert!(saved.status_reason.unwrap().contains("保留任务"));
    assert!(matches!(
        manager.begin_stop(&task.id, "owner-beta"),
        Err(out) if out.text.contains("不属于当前 owner")
    ));
    assert!(matches!(
        manager.begin_stop(&task.id, "owner-alpha"),
        Err(out) if out.text.contains("未发送终止")
    ));
    assert_eq!(manager.admission.snapshot().active_reserved_mb, 24);
}

#[cfg(windows)]
#[test]
fn disappeared_runner_keeps_lease_for_marker_grace() {
    let root = TestDirectory::new();
    let manager = manager(&root.0);
    let mut task = sample(&root.0, "gone-with-grace", "owner-alpha");
    task.pid = u32::MAX;
    manager.registry.save(&task).unwrap();
    let retry = manager.reap();
    assert!(retry <= Duration::from_millis(MARKER_GRACE_MS));
    assert_eq!(manager.admission.snapshot().active_reserved_mb, 24);
    let saved: LaunchTask = read_json(&manager.registry.task_path(&task.id)).unwrap();
    assert_eq!(saved.status, TaskStatus::Running);
    assert!(saved.missing_pid_since_ms.is_some());
    std::thread::sleep(Duration::from_millis(MARKER_GRACE_MS + 30));
    let destination = manager.registry.task_path(&task.id);
    let backup = root.0.join("before-exit.json");
    fs::rename(&destination, &backup).unwrap();
    fs::create_dir(&destination).unwrap();
    manager.reap();
    assert_eq!(manager.admission.snapshot().active_reserved_mb, 24);
    assert!(matches!(
        manager.state.lock().tasks.get(&task.id),
        Some(IndexedEntry::Full(entry)) if entry.dirty && entry.record.status == TaskStatus::Failed
    ));
    fs::remove_dir(&destination).unwrap();
    fs::rename(&backup, &destination).unwrap();
    manager.reap();
    let saved: LaunchTask = read_json(&manager.registry.task_path(&task.id)).unwrap();
    assert_eq!(saved.status, TaskStatus::Failed);
    assert_eq!(saved.exit_code, None);
    assert_eq!(manager.admission.snapshot().active_reserved_mb, 0);
    assert!(matches!(
        manager.state.lock().tasks.get(&task.id),
        Some(IndexedEntry::Finished(_))
    ));
}

#[cfg(windows)]
#[test]
fn verified_stop_uses_the_child_handle_and_preserves_owner() {
    use std::process::{Child, Command, Stdio};
    struct OwnChild(Child);
    impl Drop for OwnChild {
        fn drop(&mut self) {
            let _ = self.0.kill();
            let _ = self.0.wait();
        }
    }
    let mut command = Command::new("powershell.exe");
    command.creation_flags(CREATE_NO_WINDOW);
    let mut child = OwnChild(
        command
            .args([
                "-NoProfile",
                "-NonInteractive",
                "-Command",
                "Start-Sleep -Seconds 8",
            ])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap(),
    );
    let root = TestDirectory::new();
    let manager = manager(&root.0);
    let mut task = sample(&root.0, "verified-child", "owner-alpha");
    task.pid = child.0.id();
    let ticks = crate::win_job::get_process_creation_ticks(task.pid).unwrap();
    task.process_identity = Some(ProcessIdentity {
        pid: task.pid,
        start_id: registry_start_id(ticks),
    });
    task.native_start_id = Some(ticks.to_string());
    task.native_control_path = None;
    manager.registry.save(&task).unwrap();
    manager.reap();
    assert!(manager.begin_stop(&task.id, "owner-beta").is_err());
    assert!(child.0.try_wait().unwrap().is_none());
    assert!(manager.begin_stop(&task.id, "owner-alpha").is_ok());
    child.0.wait().unwrap();
    manager.reap();
    assert_eq!(manager.admission.snapshot().active_reserved_mb, 24);
    std::thread::sleep(Duration::from_millis(MARKER_GRACE_MS + 30));
    manager.reap();
    let saved: LaunchTask = read_json(&manager.registry.task_path(&task.id)).unwrap();
    assert_eq!(saved.status, TaskStatus::Failed);
    assert_eq!(saved.exit_code, Some(-1));
    assert_eq!(saved.owner(), "owner-alpha");
    assert!(child.0.try_wait().unwrap().is_some());
}

#[cfg(windows)]
#[test]
fn legacy_identity_migrates_only_with_matching_time_and_marker_argument() {
    use std::process::{Command, Stdio};
    let root = TestDirectory::new();
    let mut task = sample(&root.0, "legacy-evidence", "owner-alpha");
    let marker = task.exit_marker_path.as_ref().unwrap();
    let mut command = Command::new("powershell.exe");
    command.creation_flags(CREATE_NO_WINDOW);
    let mut child = command
        .args([
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            "& { param($marker) Start-Sleep -Seconds 8 }",
        ])
        .arg(marker)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    task.pid = child.id();
    let mut stale = task.clone();
    stale.created_at_ms = Some(task.started_at() - 90_000);
    let stale_result = observe(&mut stale, false);
    let current_result = observe(&mut task, false);
    let _ = child.kill();
    let _ = child.wait();
    assert!(matches!(stale_result, Evidence::Unknown));
    assert!(stale.process_identity.is_none());
    assert!(matches!(current_result, Evidence::Verified(_)));
    assert!(task.process_identity.is_some());
    assert!(task.native_start_id.is_some());
}

#[test]
fn bounded_tail_preserves_utf8_chars_across_the_window() {
    let root = TestDirectory::new();
    let path = root.0.join("tail.log");
    let expected = "尾部🙂".repeat(5_000);
    fs::write(
        &path,
        format!("{}\nlast-line\n{expected}\n", "老行🙂\n".repeat(80_000)),
    )
    .unwrap();
    let tail = launch_log_tail(&path, 2);
    assert!(tail.ends_with(&format!("last-line\n{expected}")));
}

#[cfg(windows)]
fn set_file_times_100ns(path: &Path, ctime_100ns: u64, mtime_100ns: u64) {
    use std::os::windows::ffi::OsStrExt;
    use std::ptr::null;
    use windows_sys::Win32::Foundation::{CloseHandle, FILETIME, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::Storage::FileSystem::{
        CreateFileW, SetFileTime, FILE_SHARE_DELETE, FILE_SHARE_READ, FILE_SHARE_WRITE,
        FILE_WRITE_ATTRIBUTES, OPEN_EXISTING,
    };
    let wide: Vec<u16> = path.as_os_str().encode_wide().chain([0]).collect();
    let handle = unsafe {
        CreateFileW(
            wide.as_ptr(),
            FILE_WRITE_ATTRIBUTES,
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
            null(),
            OPEN_EXISTING,
            0,
            std::ptr::null_mut(),
        )
    };
    assert_ne!(handle, INVALID_HANDLE_VALUE, "open for SetFileTime failed");
    let to_ft = |t: u64| FILETIME {
        dwLowDateTime: t as u32,
        dwHighDateTime: (t >> 32) as u32,
    };
    let ct = to_ft(ctime_100ns);
    let mt = to_ft(mtime_100ns);
    let ok = unsafe { SetFileTime(handle, &ct, null(), &mt) };
    unsafe { CloseHandle(handle) };
    assert_ne!(ok, 0, "SetFileTime failed");
}

#[cfg(windows)]
fn set_file_preboot(path: &Path, boot_ms: u64, offset_ms_before_boot: u64) -> (u64, u64) {
    const WIN_EPOCH: u64 = 116_444_736_000_000_000;
    let target_ms = boot_ms.saturating_sub(offset_ms_before_boot);
    let ft = WIN_EPOCH + target_ms * 10_000;
    set_file_times_100ns(path, ft, ft);
    (ft, ft)
}

fn manager_with_boot(root: &Path, boot_ms: Option<u64>) -> Arc<LaunchManager> {
    let admission = AdmissionController::new(AdmissionLimits::from_env());
    let leases = ManagedLeaseRegistry::new(Arc::clone(&admission));
    Arc::new(LaunchManager::with_registry_and_boot(
        SandboxConfig::from_env(),
        admission,
        leases,
        Registry::new(root.to_owned()),
        boot_ms,
    ))
}

#[test]
fn reap_scan_runs_outside_state_lock_so_overview_never_blocks() {
    let root = TestDirectory::new();
    let reg = Registry::new(root.0.clone());
    for i in 0..800 {
        let mut task = sample(&root.0, &format!("bulk-{i:04}"), "owner-bulk");
        task.status = TaskStatus::Done;
        task.exit_code = Some(0);
        task.finished_at_ms = Some(task.start_time + 1_000);
        reg.save(&task).unwrap();
    }
    let mgr = manager_with_boot(&root.0, None);
    let mgr_bg = Arc::clone(&mgr);
    let handle = std::thread::spawn(move || {
        mgr_bg.reap();
    });
    let mut max_overview = Duration::ZERO;
    while !handle.is_finished() {
        let started = Instant::now();
        let _ = mgr.overview_stats();
        max_overview = max_overview.max(started.elapsed());
        std::thread::sleep(Duration::from_millis(2));
    }
    handle.join().unwrap();
    let stats = mgr.overview_stats();
    assert!(stats.recovery_done);
    assert_eq!(stats.total_tasks, 800);
    assert!(
        max_overview < Duration::from_millis(150),
        "overview_stats blocked for {max_overview:?} during bulk scan"
    );
}

#[cfg(windows)]
#[tokio::test]
async fn preboot_cache_accelerates_finished_and_guards_reload_new_and_legacy_tombstone() {
    let root = TestDirectory::new();
    let boot_ms = now_epoch_ms().saturating_sub(30_000);
    let reg = Registry::new(root.0.clone());

    // 1. 构造 120 条开机前已完成任务 + 1 条开机前 tombstone（带同 ID 旧 registry.json 行） + 1 条开机前全零记录
    for i in 0..120 {
        let mut task = sample(&root.0, &format!("preboot-done-{i:03}"), "owner-alpha");
        task.status = TaskStatus::Done;
        task.exit_code = Some(0);
        task.finished_at_ms = Some(task.start_time + 5_000);
        reg.save(&task).unwrap();
        set_file_preboot(&reg.task_path(&task.id), boot_ms, 180_000);
    }
    let mut legacy_tomb = sample(&root.0, "preboot-tomb", "owner-alpha");
    legacy_tomb.status = TaskStatus::Done;
    legacy_tomb.exit_code = Some(0);
    write_json_atomic(&root.0.join("registry.json"), &[legacy_tomb.clone()]).unwrap();
    reg.save(&legacy_tomb).unwrap();
    reg.tombstone(&legacy_tomb, boot_ms - 180_000).unwrap();
    set_file_preboot(&reg.task_path(&legacy_tomb.id), boot_ms, 180_000);

    let zero_path = root.0.join("tasks").join("preboot-zero.json");
    fs::write(&zero_path, b"\0\0\0\0").unwrap();
    set_file_preboot(&zero_path, boot_ms, 180_000);

    // 2. 构造 1 条开机后新任务（绝不进缓存）
    let mut postboot = sample(&root.0, "postboot-done", "owner-beta");
    postboot.status = TaskStatus::Done;
    postboot.exit_code = Some(0);
    reg.save(&postboot).unwrap();

    // 首扫：无缓存全量实读，自动生成派生缓存
    let mgr1 = manager_with_boot(&root.0, Some(boot_ms));
    mgr1.reap();
    assert_eq!(mgr1.last_scan_cache_hits.load(Ordering::Relaxed), 0);
    assert_eq!(mgr1.overview_stats().total_tasks, 121);
    assert_eq!(mgr1.overview_stats().legacy_zero_records, 1);
    assert!(reg.scan_cache_path().is_file());

    // 模拟重载瞬间新增一个开机后任务
    let mut reload_new = sample(&root.0, "reload-new", "owner-gamma");
    reload_new.status = TaskStatus::Done;
    reload_new.exit_code = Some(0);
    reg.save(&reload_new).unwrap();

    // 二扫：122 个开机前项（120 done + 1 tombstone + 1 zero）全命中缓存；2 个开机后任务强制实读；tombstone 阻断旧行复活
    let mgr2 = manager_with_boot(&root.0, Some(boot_ms));
    mgr2.reap();
    assert_eq!(mgr2.last_scan_cache_hits.load(Ordering::Relaxed), 122);
    assert_eq!(mgr2.overview_stats().total_tasks, 122);
    assert_eq!(mgr2.overview_stats().legacy_zero_records, 1);
    assert!(mgr2.inspect("preboot-tomb", "owner-alpha").is_err());
    assert!(mgr2.inspect("reload-new", "owner-gamma").is_ok());
    assert!(mgr2.verify_all_pending_cache().is_none());

    // 合法 clean 已缓存开机前任务不会触发后台验真假误报
    let mgr3 = manager_with_boot(&root.0, Some(boot_ms));
    mgr3.reap();
    let cleaned = mgr3
        .clean(Some("preboot-done-000".into()), "owner-alpha".into())
        .await;
    assert_eq!(cleaned.structured.unwrap()["cleaned"], 1);
    assert!(mgr3.verify_all_pending_cache().is_none());
    assert!(mgr3.overview_stats().recovery_done);

    // boot_started=None 时 100% 禁用缓存走全量实读
    let mgr_no_boot = manager_with_boot(&root.0, None);
    mgr_no_boot.reap();
    assert_eq!(mgr_no_boot.last_scan_cache_hits.load(Ordering::Relaxed), 0);
}

#[cfg(windows)]
#[tokio::test]
async fn tampered_cache_cannot_forge_ownership_or_delete_task() {
    let root = TestDirectory::new();
    let boot_ms = now_epoch_ms().saturating_sub(30_000);
    let reg = Registry::new(root.0.clone());

    let mut task = sample(&root.0, "owned-secret", "owner-alpha");
    task.stdout_log = root.0.join("owned-secret.stdout.log");
    fs::write(&task.stdout_log, "alpha-only-log\n").unwrap();
    task.status = TaskStatus::Done;
    task.exit_code = Some(0);
    reg.save(&task).unwrap();
    set_file_preboot(&reg.task_path(&task.id), boot_ms, 180_000);

    let mgr1 = manager_with_boot(&root.0, Some(boot_ms));
    mgr1.reap();

    // 恶意篡改派生缓存中的 owner 为 owner-beta
    let cache_raw = fs::read_to_string(reg.scan_cache_path()).unwrap();
    let forged = cache_raw.replace("owner-alpha", "owner-beta");
    assert_ne!(cache_raw, forged);
    fs::write(reg.scan_cache_path(), forged).unwrap();

    let mgr2 = manager_with_boot(&root.0, Some(boot_ms));
    mgr2.reap();
    assert_eq!(mgr2.last_scan_cache_hits.load(Ordering::Relaxed), 1);

    // 1. inspect 与 clean 实读原文件后必按真实 owner 拒绝越权访问与删除
    assert!(matches!(
        mgr2.inspect(&task.id, "owner-beta"),
        Err(out) if out.text.contains("launch_owner_mismatch")
    ));
    let clean_attempt = mgr2.clean(Some(task.id.clone()), "owner-beta".into()).await;
    assert_eq!(clean_attempt.structured.unwrap()["cleaned"], 0);
    assert!(task.stdout_log.is_file());

    // 2. 后台无锁验真检出缓存篡改并作废缓存，下一拍无缓存重扫彻底纠正归属
    let mismatch = mgr2.verify_all_pending_cache();
    assert!(mismatch.is_some());
    assert!(!reg.scan_cache_path().exists());
    assert!(!mgr2.overview_stats().recovery_done);
    mgr2.reap();
    assert!(mgr2.overview_stats().recovery_done);
    assert!(mgr2.inspect(&task.id, "owner-alpha").is_ok());
    assert!(mgr2.inspect(&task.id, "owner-beta").is_err());
}

#[cfg(windows)]
#[tokio::test]
async fn same_size_same_timestamp_tamper_is_caught_by_load_and_background_verify() {
    let root = TestDirectory::new();
    let boot_ms = now_epoch_ms().saturating_sub(30_000);
    let reg = Registry::new(root.0.clone());

    let mut task = sample(&root.0, "same-size-stamp", "owner-alpha");
    task.command = "echo AAAA".into();
    task.stdout_log = root.0.join("same-size-stamp.stdout.log");
    fs::write(&task.stdout_log, "keep-me\n").unwrap();
    task.status = TaskStatus::Done;
    task.exit_code = Some(0);
    reg.save(&task).unwrap();
    let task_file = reg.task_path(&task.id);
    let (ct, mt) = set_file_preboot(&task_file, boot_ms, 180_000);

    let mgr1 = manager_with_boot(&root.0, Some(boot_ms));
    mgr1.reap();

    // 原地等长覆写文件内容，并精确回拨完全相同的 100ns ctime/mtime
    let original_bytes = fs::read(&task_file).unwrap();
    let tampered_str = String::from_utf8(original_bytes.clone())
        .unwrap()
        .replace("echo AAAA", "echo BBBB");
    assert_eq!(tampered_str.len(), original_bytes.len());
    fs::write(&task_file, tampered_str.as_bytes()).unwrap();
    set_file_times_100ns(&task_file, ct, mt);

    let mgr2 = manager_with_boot(&root.0, Some(boot_ms));
    mgr2.reap();
    assert_eq!(mgr2.last_scan_cache_hits.load(Ordering::Relaxed), 1);

    // 1. 任何实读/清理立即因原文件字节 SHA-256 漂移而拦截，绝不误删日志
    assert!(matches!(
        mgr2.inspect(&task.id, "owner-alpha"),
        Err(out) if out.text.contains("launch_registry_read_failed")
    ));
    let cleaned = mgr2.clean(Some(task.id.clone()), "owner-alpha".into()).await;
    assert_eq!(cleaned.structured.unwrap()["cleaned"], 0);
    assert!(task.stdout_log.is_file());

    // 2. 后台无锁验真也立即揪出同大小同时间戳篡改并作废缓存
    assert!(mgr2.verify_all_pending_cache().is_some());
    assert!(!reg.scan_cache_path().exists());
}

#[cfg(windows)]
#[test]
fn corrupt_or_running_scan_cache_is_ignored_and_rebuilt_safely() {
    let root = TestDirectory::new();
    let boot_ms = now_epoch_ms().saturating_sub(30_000);
    let reg = Registry::new(root.0.clone());

    let mut task = sample(&root.0, "safe-rebuild", "owner-alpha");
    task.status = TaskStatus::Done;
    task.exit_code = Some(0);
    reg.save(&task).unwrap();
    set_file_preboot(&reg.task_path(&task.id), boot_ms, 180_000);

    // 写入损坏 JSON 缓存
    fs::write(reg.scan_cache_path(), "{broken json").unwrap();
    let mgr = manager_with_boot(&root.0, Some(boot_ms));
    mgr.reap();
    assert!(mgr.overview_stats().recovery_done);
    assert_eq!(mgr.overview_stats().total_tasks, 1);
    assert_eq!(mgr.last_scan_cache_hits.load(Ordering::Relaxed), 0);

    // 写入含非法 Running 状态与错误版本的缓存，同样被严格忽略
    let bad_cache = json!({
        "version": 1,
        "entries": [{
            "fileName": "safe-rebuild.json",
            "size": fs::metadata(reg.task_path(&task.id)).unwrap().len(),
            "ctime100ns": 1,
            "mtime100ns": 1,
            "kind": {
                "kind": "finished",
                "id": "safe-rebuild",
                "owner": "owner-alpha",
                "preview": "echo",
                "duration": null,
                "status": "running",
                "pid": 1,
                "fingerprintHex": "0".repeat(64)
            }
        }]
    });
    fs::write(reg.scan_cache_path(), bad_cache.to_string()).unwrap();
    let mgr2 = manager_with_boot(&root.0, Some(boot_ms));
    mgr2.reap();
    assert!(mgr2.overview_stats().recovery_done);
    assert_eq!(mgr2.last_scan_cache_hits.load(Ordering::Relaxed), 0);
}

#[cfg(windows)]
#[tokio::test]
async fn cache_mismatch_trips_session_circuit_breaker_preventing_hot_spin() {
    let root = TestDirectory::new();
    let boot_ms = now_epoch_ms().saturating_sub(30_000);
    let reg = Registry::new(root.0.clone());

    let mut task = sample(&root.0, "circuit-break", "owner-alpha");
    task.command = "echo 1111".into();
    task.status = TaskStatus::Done;
    task.exit_code = Some(0);
    reg.save(&task).unwrap();
    let task_file = reg.task_path(&task.id);
    let (ct, mt) = set_file_preboot(&task_file, boot_ms, 180_000);

    let mgr1 = manager_with_boot(&root.0, Some(boot_ms));
    mgr1.reap();
    let saved_cache_bytes = fs::read(reg.scan_cache_path()).unwrap();

    // 等长原地篡改并回拨同时间戳
    let orig = fs::read_to_string(&task_file).unwrap();
    let tampered = orig.replace("echo 1111", "echo 2222");
    assert_eq!(orig.len(), tampered.len());
    fs::write(&task_file, tampered.as_bytes()).unwrap();
    set_file_times_100ns(&task_file, ct, mt);

    let mgr2 = manager_with_boot(&root.0, Some(boot_ms));
    mgr2.reap();
    assert_eq!(mgr2.last_scan_cache_hits.load(Ordering::Relaxed), 1);
    assert!(mgr2.verify_all_pending_cache().is_some());
    assert!(mgr2.cache_disabled.load(Ordering::Acquire));

    // 即使旧缓存文件删失败仍留在盘上（模拟共享锁无法删除），熔断器也保证下一次 reap 100% 走无缓存全量实读且不再写缓存
    fs::write(reg.scan_cache_path(), &saved_cache_bytes).unwrap();
    mgr2.reap();
    assert_eq!(mgr2.last_scan_cache_hits.load(Ordering::Relaxed), 0);
    assert!(mgr2.overview_stats().recovery_done);
    assert!(mgr2.pending_verify.lock().is_empty());
}

#[cfg(windows)]
#[tokio::test]
async fn failed_clean_does_not_suppress_background_verification() {
    let root = TestDirectory::new();
    let boot_ms = now_epoch_ms().saturating_sub(30_000);
    let reg = Registry::new(root.0.clone());

    let mut task = sample(&root.0, "failed-clean", "owner-alpha");
    task.command = "echo XXXX".into();
    task.status = TaskStatus::Done;
    task.exit_code = Some(0);
    reg.save(&task).unwrap();
    let task_file = reg.task_path(&task.id);
    let (ct, mt) = set_file_preboot(&task_file, boot_ms, 180_000);

    let mgr1 = manager_with_boot(&root.0, Some(boot_ms));
    mgr1.reap();

    let mgr2 = manager_with_boot(&root.0, Some(boot_ms));
    mgr2.reap();
    assert_eq!(mgr2.last_scan_cache_hits.load(Ordering::Relaxed), 1);

    // 篡改文件但保留相同大小与时间戳 → clean 实读必然因指纹不符而失败（且绝不推进 dirty_seq）
    let orig = fs::read_to_string(&task_file).unwrap();
    let tampered = orig.replace("echo XXXX", "echo YYYY");
    assert_eq!(orig.len(), tampered.len());
    fs::write(&task_file, tampered.as_bytes()).unwrap();
    set_file_times_100ns(&task_file, ct, mt);

    let failed = mgr2.clean(Some(task.id.clone()), "owner-alpha".into()).await;
    assert_eq!(failed.structured.unwrap()["cleaned"], 0);
    assert!(mgr2.dirty_seq.lock().is_empty());
    assert!(mgr2.in_flight_mutations.lock().is_empty());

    // 后台验真绝不可因为失败的 clean 而跳过该文件，必须精准检出篡改
    assert!(mgr2.verify_all_pending_cache().is_some());
}

#[test]
fn terminal_event_owner_redaction_and_single_pass_template_interpolation() {
    let root = TestDirectory::new();
    let mut task = sample(&root.0, "tmpl-task-1", r"C:\Users\Alice\secret\owner");
    task.status = TaskStatus::Done;
    task.exit_code = Some(0);
    let cfg = launch_events::parse_and_validate_config(Some(json!({
        "enabled": true,
        "topic": "sandbox.launch.tmpl-check",
        "traceId": "trace-001",
    })))
    .unwrap()
    .unwrap();
    let outcome = launch_events::derive_task_outcome(&task);
    let (event_id, topic, trace_id, title, summary, payload) = launch_events::build_envelope_for_test(
        &task,
        &cfg,
        outcome,
        1_000,
        2_500,
        Some(42),
        false,
        Some(0),
        None,
    );
    assert_eq!(event_id, "sandbox-launch:tmpl-task-1");
    assert_eq!(topic, "sandbox.launch.tmpl-check");
    assert_eq!(trace_id, "trace-001");
    let owner_out = payload["ownerId"].as_str().unwrap();
    assert!(owner_out.starts_with("redacted:"), "sensitive owner must be redacted: {owner_out}");
    assert!(!owner_out.contains("Alice"));
    assert_eq!(payload["traceId"], "trace-001");
    assert!(payload.get("cwd").is_none());
    assert!(payload.get("command").is_none());

    // 验证单遍扫描：若 payloadJson 字面含 {taskId} / {ownerId}，绝不做二次展开
    let fake_payload_json = r#"{"literal":"{taskId}-{ownerId}"}"#;
    let rendered = launch_events::interpolate_template_for_test(
        "--payload={payloadJson} --id={taskId}",
        &event_id,
        &topic,
        &trace_id,
        &title,
        &summary,
        fake_payload_json,
        &task,
        outcome,
    );
    assert_eq!(
        rendered,
        r#"--payload={"literal":"{taskId}-{ownerId}"} --id=tmpl-task-1"#
    );
}

#[cfg(windows)]
#[test]
fn terminal_event_timeout_kills_grandchild_inheriting_stdout_within_deadline() {
    let root = TestDirectory::new();
    let project_cwd = root.0.join("project");
    fs::create_dir_all(&project_cwd).unwrap();
    let comspec = std::env::var("COMSPEC").unwrap_or_else(|_| r"C:\Windows\System32\cmd.exe".to_owned());
    let cmd_path = PathBuf::from(&comspec);
    let args = vec![
        "/C".to_owned(),
        // 拉起真正继承 stdout 且存活 29s 的孙进程（ping），父 cmd 立刻退出，验证单截止时间 + Job 树强杀返回 emitter_timeout
        r#"start /B "" C:\Windows\System32\PING.EXE -n 30 127.0.0.1 & echo partial"#.to_owned(),
    ];
    let env = launch_events::minimal_hook_env_for_test(None);
    let started = Instant::now();
    let res = launch_events::run_command_with_timeout_for_test(
        &cmd_path,
        &args,
        &env,
        600,
        Some(&project_cwd),
    );
    let elapsed = started.elapsed();
    assert!(
        elapsed < Duration::from_secs(3),
        "grandchild inheriting stdout must not hang past deadline; elapsed={elapsed:?}"
    );
    assert_eq!(
        res,
        Err("emitter_timeout"),
        "grandchild holding stdout past deadline must return emitter_timeout, never Ok"
    );
}

#[tokio::test]
async fn terminal_event_rejects_invalid_config_or_sink_before_spawn() {
    let root = TestDirectory::new();
    let mgr = manager(&root.0);
    mgr.reap();

    let missing_enabled = mgr
        .handle(
            json!({
                "action": "start",
                "command": "echo hi",
                "cwd": root.0.to_string_lossy(),
                "onTerminalEvent": { "topic": null }
            }),
            "owner-alpha",
        )
        .await;
    assert_eq!(
        missing_enabled.structured.as_ref().unwrap()["error"]["code"],
        "invalid_launch_arguments"
    );

    let unknown_sink = mgr
        .handle(
            json!({
                "action": "start",
                "command": "echo hi",
                "cwd": root.0.to_string_lossy(),
                "onTerminalEvent": { "enabled": true, "sink": "nonexistent_sink_xyz" }
            }),
            "owner-alpha",
        )
        .await;
    assert_eq!(
        unknown_sink.structured.as_ref().unwrap()["error"]["code"],
        "invalid_launch_event_sink"
    );
    assert_eq!(mgr.overview_stats().total_tasks, 0);
}

#[cfg(windows)]
#[tokio::test]
async fn terminal_event_reap_waits_for_live_worker_then_absorbs_receipt_or_fallbacks_once() {
    let root = TestDirectory::new();
    let project_cwd = root.0.join("project-secret-dir");
    let hook_dir = root.0.join("hooks");
    fs::create_dir_all(&project_cwd).unwrap();
    fs::create_dir_all(&hook_dir).unwrap();

    // Case A：活 worker 绝不抢发；worker 退后若服务端 events/<id>.event.json 已结案则直接吸收零双发
    let mut alive_child = std::process::Command::new("powershell.exe")
        .args(["-NoProfile", "-Command", "Start-Sleep -Seconds 20"])
        .creation_flags(CREATE_NO_WINDOW)
        .spawn()
        .unwrap();
    let alive_pid = alive_child.id();
    let alive_ticks = crate::win_job::get_process_creation_ticks(alive_pid).unwrap();

    let mgr = manager(&root.0);
    let mut task_a = sample(&root.0, "live-worker-no-dup", "owner-alpha");
    task_a.cwd = project_cwd.clone();
    task_a.pid = alive_pid;
    task_a.native_start_id = Some(alive_ticks.to_string());
    task_a.process_identity = Some(ProcessIdentity {
        pid: alive_pid,
        start_id: registry_start_id(alive_ticks),
    });
    task_a.status = TaskStatus::Done;
    task_a.exit_code = Some(0);
    task_a.finished_at_ms = Some(now_epoch_ms());
    task_a.terminal_event = launch_events::parse_and_validate_config(Some(json!({
        "enabled": true,
        "topic": "sandbox.launch.case-a",
        "sink": "test_hook",
    })))
    .unwrap();
    task_a.terminal_event_delivery = Some(launch_events::TerminalEventDelivery {
        event_id: launch_events::stable_event_id(&task_a.id),
        state: launch_events::DeliveryState::Pending,
        attempts: 0,
        topic: Some("sandbox.launch.case-a".into()),
        last_attempt_at_ms: None,
        emitted_at_ms: None,
        evaluated_subscriptions: None,
        matched_subscriptions: None,
        queued_deliveries: None,
        skipped_backpressure: None,
        last_error_code: None,
        emitter_source: Some("hook_config".into()),
    });
    mgr.registry.save(&task_a).unwrap();

    let (_sleep, pending_while_alive) = mgr.reap_step();
    assert!(
        pending_while_alive.is_empty(),
        "live worker must not be preempted by manager fallback"
    );
    assert!(matches!(
        mgr.state.lock().tasks.get(&task_a.id),
        Some(IndexedEntry::Full(_))
    ));

    // 模拟 worker 在退出前把服务端回执写盘并退出
    let receipt_a = launch_events::TerminalEventDelivery {
        event_id: launch_events::stable_event_id(&task_a.id),
        state: launch_events::DeliveryState::Accepted,
        attempts: 1,
        topic: Some("sandbox.launch.case-a".into()),
        last_attempt_at_ms: Some(now_epoch_ms()),
        emitted_at_ms: Some(now_epoch_ms()),
        evaluated_subscriptions: Some(1),
        matched_subscriptions: Some(1),
        queued_deliveries: Some(1),
        skipped_backpressure: Some(0),
        last_error_code: None,
        emitter_source: Some("hook_config".into()),
    };
    launch_events::write_receipt_file(
        &mgr.registry.event_receipt_path(&task_a.id),
        task_a.launch_token.as_deref(),
        &receipt_a,
    );
    let _ = alive_child.kill();
    let _ = alive_child.wait();

    let (_sleep2, pending_after_receipt) = mgr.reap_step();
    assert!(
        pending_after_receipt.is_empty(),
        "settled worker receipt must be absorbed without fallback re-emit"
    );
    let (_sleep3, _) = mgr.reap_step();
    assert!(matches!(
        mgr.state.lock().tasks.get(&task_a.id),
        Some(IndexedEntry::Finished(_))
    ));

    // Case B：worker 崩溃退出且无服务端回执 → manager 单飞补发恰好 1 次，且不泄露 cwd/command
    let capture_file = hook_dir.join("captured.txt");
    let hook_script = hook_dir.join("mock_hook.ps1");
    fs::write(
        &hook_script,
        format!(
            "param($eid, $payload)\n[System.IO.File]::AppendAllText('{}', \"$eid $payload`n\", [System.Text.UTF8Encoding]::new($false))\nWrite-Output ('{{\"event_id\":\"' + $eid + '\",\"evaluated_subscriptions\":1,\"matched_subscriptions\":1,\"queued_deliveries\":1,\"skipped_backpressure\":0}}')\n",
            capture_file.display().to_string().replace('\'', "''")
        ),
    )
    .unwrap();
    let ps_exe = PathBuf::from(
        std::env::var("SystemRoot").unwrap_or_else(|_| r"C:\Windows".to_owned()),
    )
    .join(r"System32\WindowsPowerShell\v1.0\powershell.exe");
    let hook_cfg = json!({
        "sinks": {
            "test_hook": {
                "type": "command",
                "command": ps_exe,
                "args": [
                    "-NoProfile",
                    "-ExecutionPolicy",
                    "Bypass",
                    "-File",
                    hook_script,
                    "{eventId}",
                    "{payloadJson}"
                ],
                "timeoutMs": 4000
            }
        }
    });
    fs::write(root.0.join("event-hooks.json"), hook_cfg.to_string()).unwrap();

    let mut task_b = sample(&root.0, "crashed-worker-fallback", "owner-alpha");
    task_b.cwd = project_cwd.clone();
    task_b.command = "super-secret-cmd --token=TOPSECRET123".into();
    task_b.pid = alive_pid; // 已退出的真实 PID
    task_b.native_start_id = Some(alive_ticks.to_string());
    task_b.process_identity = Some(ProcessIdentity {
        pid: alive_pid,
        start_id: registry_start_id(alive_ticks),
    });
    task_b.status = TaskStatus::Failed;
    task_b.exit_code = None;
    task_b.status_reason = Some("PID 已退出，未取得有效完成标记".into());
    task_b.finished_at_ms = Some(now_epoch_ms());
    task_b.terminal_event = launch_events::parse_and_validate_config(Some(json!({
        "enabled": true,
        "topic": "sandbox.launch.case-b",
        "sink": "test_hook",
        "traceId": "trace-case-b",
    })))
    .unwrap();
    task_b.terminal_event_delivery = Some(launch_events::TerminalEventDelivery {
        event_id: launch_events::stable_event_id(&task_b.id),
        state: launch_events::DeliveryState::Pending,
        attempts: 0,
        topic: Some("sandbox.launch.case-b".into()),
        last_attempt_at_ms: None,
        emitted_at_ms: None,
        evaluated_subscriptions: None,
        matched_subscriptions: None,
        queued_deliveries: None,
        skipped_backpressure: None,
        last_error_code: None,
        emitter_source: Some("hook_config".into()),
    });
    mgr.registry.save(&task_b).unwrap();

    // 重新触发冷扫描 + 补发
    let mgr_reloaded = manager(&root.0);
    mgr_reloaded.reap();
    let captured = fs::read_to_string(&capture_file).unwrap();
    let lines: Vec<&str> = captured.lines().filter(|l| !l.trim().is_empty()).collect();
    assert_eq!(lines.len(), 1, "fallback must fire exactly once");
    assert!(lines[0].contains("sandbox-launch:crashed-worker-fallback"));
    assert!(lines[0].contains("trace-case-b"));
    assert!(lines[0].contains("worker_exited_without_marker"));
    assert!(!lines[0].contains("project-secret-dir"), "cwd must never leak");
    assert!(!lines[0].contains("TOPSECRET123"), "command must never leak");

    // 再次 reap 不得重发
    mgr_reloaded.reap();
    let captured_after = fs::read_to_string(&capture_file).unwrap();
    assert_eq!(
        captured_after.lines().filter(|l| !l.trim().is_empty()).count(),
        1
    );
    let saved_receipt = launch_events::read_receipt_file(mgr_reloaded.registry.root(), &task_b).unwrap();
    assert_eq!(saved_receipt.state, launch_events::DeliveryState::Accepted);
    assert_eq!(saved_receipt.attempts, 1);
}

#[tokio::test]
async fn terminal_event_clean_defers_pending_delivery_and_cleans_after_settled() {
    let root = TestDirectory::new();
    let boot_ms = now_epoch_ms().saturating_sub(30_000);
    let mgr = manager_with_boot(&root.0, Some(boot_ms));

    let mut task = sample(&root.0, "pending-clean-guard", "owner-alpha");
    task.status = TaskStatus::Done;
    task.exit_code = Some(0);
    task.finished_at_ms = Some(now_epoch_ms());
    task.stdout_log = root.0.join("pending-clean-guard.stdout.log");
    fs::write(&task.stdout_log, "keep-me\n").unwrap();
    task.terminal_event = launch_events::parse_and_validate_config(Some(json!({
        "enabled": true,
        "topic": "sandbox.launch.clean-guard",
    })))
    .unwrap();
    task.terminal_event_delivery = Some(launch_events::TerminalEventDelivery {
        event_id: launch_events::stable_event_id(&task.id),
        state: launch_events::DeliveryState::Backpressure,
        attempts: 1,
        topic: Some("sandbox.launch.clean-guard".into()),
        last_attempt_at_ms: Some(now_epoch_ms()),
        emitted_at_ms: None,
        evaluated_subscriptions: Some(1),
        matched_subscriptions: Some(0),
        queued_deliveries: Some(0),
        skipped_backpressure: Some(1),
        last_error_code: Some("event_backpressure".into()),
        emitter_source: Some("native_comm_core".into()),
    });
    mgr.registry.save(&task).unwrap();
    let task_file = mgr.registry.task_path(&task.id);
    #[cfg(windows)]
    set_file_preboot(&task_file, boot_ms, 180_000);

    // 待发事件的任务不可压入扫描缓存，恢复后保留在 Full
    mgr.reap_step();
    assert!(matches!(
        mgr.state.lock().tasks.get(&task.id),
        Some(IndexedEntry::Full(_))
    ));
    assert_eq!(mgr.last_scan_cache_hits.load(Ordering::Relaxed), 0);

    // 清理必须保护待发凭据
    let deferred = mgr.clean(Some(task.id.clone()), "owner-alpha".into()).await;
    let st = deferred.structured.unwrap();
    assert_eq!(st["cleaned"], 0);
    assert_eq!(st["deferredPendingEvents"], 1);
    assert!(task.stdout_log.is_file());

    // 结案后可正常连同服务端 events/<id>.event.json 一并清理
    let settled = launch_events::TerminalEventDelivery {
        event_id: launch_events::stable_event_id(&task.id),
        state: launch_events::DeliveryState::Accepted,
        attempts: 2,
        topic: Some("sandbox.launch.clean-guard".into()),
        last_attempt_at_ms: Some(now_epoch_ms()),
        emitted_at_ms: Some(now_epoch_ms()),
        evaluated_subscriptions: Some(1),
        matched_subscriptions: Some(1),
        queued_deliveries: Some(1),
        skipped_backpressure: Some(0),
        last_error_code: None,
        emitter_source: Some("native_comm_core".into()),
    };
    let receipt_path = mgr.registry.event_receipt_path(&task.id);
    launch_events::write_receipt_file(&receipt_path, task.launch_token.as_deref(), &settled);
    assert!(receipt_path.is_file());

    let cleaned = mgr.clean(Some(task.id.clone()), "owner-alpha".into()).await;
    let st2 = cleaned.structured.unwrap();
    assert_eq!(st2["cleaned"], 1);
    assert_eq!(st2["deferredPendingEvents"], 0);
    assert!(!task.stdout_log.exists());
    assert!(!receipt_path.exists());
}

#[test]
fn terminal_event_backpressure_retry_backoff_and_max_attempts_settlement() {
    let root = TestDirectory::new();
    let mut task = sample(&root.0, "retry-budget", "owner-alpha");
    task.status = TaskStatus::Done;
    task.exit_code = Some(0);
    task.terminal_event = launch_events::parse_and_validate_config(Some(json!({
        "enabled": true,
    })))
    .unwrap();
    let base = 100_000u64;
    task.terminal_event_delivery = Some(launch_events::TerminalEventDelivery {
        event_id: launch_events::stable_event_id(&task.id),
        state: launch_events::DeliveryState::Backpressure,
        attempts: 1,
        topic: Some("sandbox.launch.done".into()),
        last_attempt_at_ms: Some(base),
        emitted_at_ms: None,
        evaluated_subscriptions: Some(1),
        matched_subscriptions: Some(0),
        queued_deliveries: Some(0),
        skipped_backpressure: Some(1),
        last_error_code: Some("event_backpressure".into()),
        emitter_source: Some("native_comm_core".into()),
    });
    assert!(launch_events::needs_delivery(&task));
    assert_eq!(launch_events::retry_due_in_ms(&task, base + 500), Some(1_500));
    assert_eq!(launch_events::retry_due_in_ms(&task, base + 2_000), Some(0));

    // attempts 达 MAX_DELIVERY_ATTEMPTS (3) 后停止重试结案
    task.terminal_event_delivery.as_mut().unwrap().attempts = launch_events::MAX_DELIVERY_ATTEMPTS;
    assert!(!launch_events::needs_delivery(&task));
    assert_eq!(launch_events::retry_due_in_ms(&task, base + 60_000), None);
}

#[tokio::test]
async fn terminal_event_background_reaper_does_not_hot_spin_during_backoff() {
    let root = TestDirectory::new();
    let mgr = manager(&root.0);
    let mut task = sample(&root.0, "no-hot-spin", "owner-alpha");
    task.status = TaskStatus::Done;
    task.exit_code = Some(0);
    task.finished_at_ms = Some(now_epoch_ms());
    task.terminal_event = launch_events::parse_and_validate_config(Some(json!({
        "enabled": true,
        "topic": "sandbox.launch.no-spin",
    })))
    .unwrap();
    task.terminal_event_delivery = Some(launch_events::TerminalEventDelivery {
        event_id: launch_events::stable_event_id(&task.id),
        state: launch_events::DeliveryState::Backpressure,
        attempts: 1,
        topic: Some("sandbox.launch.no-spin".into()),
        last_attempt_at_ms: Some(now_epoch_ms()),
        emitted_at_ms: None,
        evaluated_subscriptions: Some(1),
        matched_subscriptions: Some(0),
        queued_deliveries: Some(0),
        skipped_backpressure: Some(1),
        last_error_code: Some("event_backpressure".into()),
        emitter_source: Some("native_comm_core".into()),
    });
    mgr.registry.save(&task).unwrap();

    mgr.start_background_reaper();
    tokio::time::sleep(Duration::from_millis(450)).await;
    let cycles = mgr.reap_cycles.load(Ordering::Relaxed);
    mgr.shutdown().await;
    assert!(
        cycles <= 3,
        "background reaper must sleep during 2s backoff rather than hot-spinning; cycles={cycles}"
    );
}

#[test]
fn classify_emit_receipt_handles_comm_core_error_details_mismatch_and_null_result() {
    let eid = "sandbox-launch:task-42";
    // 1) 真实 comm-core event_emit_partial_failure (exit=1 + error.details + queued=1)
    let partial_ok = br#"{"ok":false,"error":{"code":"event_emit_partial_failure","details":{"event_id":"sandbox-launch:task-42","evaluated_subscriptions":2,"matched_subscriptions":2,"queued_deliveries":1,"skipped_backpressure":0,"failed_subscriptions":1}}}"#;
    let (st, eval, matched, queued, _, err) =
        launch_events::classify_emit_receipt(1, partial_ok, eid, true);
    assert_eq!(st, launch_events::DeliveryState::Accepted);
    assert_eq!((eval, matched, queued), (Some(2), Some(2), Some(1)));
    assert_eq!(err, Some("partial_subscription_delivery_failed"));

    // 2) 真实 comm-core 全部订阅失败 (exit=1 + error.details + queued=0 + failed=1)
    let all_fail = br#"{"ok":false,"error":{"code":"event_emit_partial_failure","details":{"event_id":"sandbox-launch:task-42","evaluated_subscriptions":1,"matched_subscriptions":1,"queued_deliveries":0,"skipped_backpressure":0,"failed_subscriptions":1}}}"#;
    let (st2, .., err2) = launch_events::classify_emit_receipt(1, all_fail, eid, true);
    assert_eq!(st2, launch_events::DeliveryState::Failed);
    assert_eq!(err2, Some("subscription_delivery_failed"));

    // 3) 错号 backpressure 必须先拒 event_id_mismatch，绝不伪造 Backpressure
    let forged_bp = br#"{"event_id":"sandbox-launch:WRONG","skipped_backpressure":2}"#;
    let (st3, .., err3) = launch_events::classify_emit_receipt(0, forged_bp, eid, true);
    assert_eq!(st3, launch_events::DeliveryState::Failed);
    assert_eq!(err3, Some("receipt_event_id_mismatch"));

    // 4) "result": null 不得吞掉顶层合法回执
    let null_res = br#"{"result":null,"event_id":"sandbox-launch:task-42","evaluated_subscriptions":1,"matched_subscriptions":1,"queued_deliveries":1,"skipped_backpressure":0}"#;
    let (st4, .., err4) = launch_events::classify_emit_receipt(0, null_res, eid, true);
    assert_eq!(st4, launch_events::DeliveryState::Accepted);
    assert_eq!(err4, None);

    // 5) 非严格 CommandHook 返回 ok:false 绝不滑落判 Accepted
    let hook_err = br#"{"ok":false,"error":{"code":"auth_failed"}}"#;
    let (st5, .., err5) = launch_events::classify_emit_receipt(0, hook_err, eid, false);
    assert_eq!(st5, launch_events::DeliveryState::Failed);
    assert_eq!(err5, Some("emitter_reported_error"));
}

#[cfg(windows)]
#[test]
fn minimal_hook_env_preserves_windows_mixed_case_vars() {
    let env = launch_events::minimal_hook_env_for_test(None);
    let keys_lower: Vec<String> = env.keys().map(|k| k.to_ascii_lowercase()).collect();
    assert!(keys_lower.contains(&"systemroot".to_owned()));
    assert!(keys_lower.contains(&"windir".to_owned()));
    assert!(keys_lower.contains(&"systemdrive".to_owned()));
    assert!(keys_lower.contains(&"userprofile".to_owned()));
}
