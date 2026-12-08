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
    let snapshot = manager.registry.scan(None);
    assert!(snapshot.fault.is_none());
    assert_eq!(snapshot.tasks["legacy-test"].owner(), "owner-current");
    manager
        .registry
        .tombstone(&current, now_epoch_ms())
        .unwrap();
    assert!(manager.registry.save(&current).is_err());
    assert!(manager.registry.scan(None).tasks.is_empty());

    legacy.id = "corrupt-authority".into();
    write_json_atomic(&path, &vec![legacy]).unwrap();
    fs::write(manager.registry.task_path("corrupt-authority"), b"\0\0").unwrap();
    let snapshot = manager.registry.scan(Some(now_epoch_ms()));
    assert!(snapshot.fault.is_some());
    assert!(!snapshot.tasks.contains_key("corrupt-authority"));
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
fn explicit_null_action_cannot_fall_through_to_launch() {
    assert!(LaunchParams::parse(json!({"action": null, "command": "echo never"})).is_err());
    assert!(LaunchParams::parse(json!(["status"])).is_err());
    assert!(LaunchParams::parse(json!({"action": "stop"})).is_err());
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
    manager.reap();
    let saved: LaunchTask = read_json(&manager.registry.task_path(&task.id)).unwrap();
    assert_eq!(saved.status, TaskStatus::Failed);
    assert_eq!(saved.exit_code, None);
    assert_eq!(manager.admission.snapshot().active_reserved_mb, 0);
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
