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
