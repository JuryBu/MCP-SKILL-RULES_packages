use super::launch_process::{configure_worker, registry_start_id};
use super::launch_registry::{read_json, write_json_atomic, ExitMarker, LaunchTask, TaskStatus};
use crate::win_job::{
    build_job_runner_args, get_process_creation_ticks, now_epoch_ms, read_job_metadata,
    run_job_runner_cli,
};
use serde::{Deserialize, Serialize};
use std::fs::{self, OpenOptions};
use std::io;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

const COMMIT_LIMIT: Duration = Duration::from_secs(10);
const COMMIT_POLL: Duration = Duration::from_millis(25);

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct WorkerSpec {
    pub registry_path: PathBuf,
    pub handshake_path: PathBuf,
    #[serde(flatten)]
    pub task: LaunchTask,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Handshake {
    pub launch_token: String,
    pub pid: Option<u32>,
    pub native_start_id: Option<String>,
    pub error: Option<String>,
}

pub(super) fn run_bootstrap(args: &[String]) -> i32 {
    let Some(path) = args.first().map(Path::new) else {
        return 125;
    };
    let Ok(spec) = read_json::<WorkerSpec>(path) else {
        return 125;
    };
    let Some(token) = &spec.task.launch_token else {
        return 125;
    };
    let spawned = (|| -> io::Result<()> {
        let stdout = OpenOptions::new()
            .append(true)
            .open(&spec.task.stdout_log)?;
        let stderr = OpenOptions::new()
            .append(true)
            .open(&spec.task.stderr_log)?;
        let mut worker = Command::new(std::env::current_exe()?);
        worker
            .arg("--launch-worker")
            .arg(path)
            .env_remove("SANDBOX_EPHEMERAL_JOB")
            .env("PYTHONUNBUFFERED", "1")
            .stdin(Stdio::null())
            .stdout(Stdio::from(stdout))
            .stderr(Stdio::from(stderr));
        configure_worker(&mut worker);
        worker.spawn()?;
        Ok(())
    })();
    match spawned {
        Ok(()) => 0,
        Err(error) => {
            let _ = write_json_atomic(
                &spec.handshake_path,
                &Handshake {
                    launch_token: token.clone(),
                    pid: None,
                    native_start_id: None,
                    error: Some(error.to_string()),
                },
            );
            124
        }
    }
}

pub(super) fn run_worker(args: &[String]) -> i32 {
    let Some(path) = args.first().map(Path::new) else {
        return 125;
    };
    let Ok(spec) = read_json::<WorkerSpec>(path) else {
        return 125;
    };
    let task = &spec.task;
    let (Some(token), Some(metadata), Some(marker), Some(control), Some(max_memory_mb)) = (
        &task.launch_token,
        &task.memory_metadata_path,
        &task.exit_marker_path,
        &task.native_control_path,
        task.max_memory_mb,
    ) else {
        return 125;
    };
    let pid = std::process::id();
    let ticks = get_process_creation_ticks(pid);
    let exact = ticks.map(|ticks| ticks.to_string());
    let ready = Handshake {
        launch_token: token.clone(),
        pid: Some(pid),
        native_start_id: exact.clone(),
        error: exact
            .is_none()
            .then(|| "cannot read worker creation time".into()),
    };
    if write_json_atomic(&spec.handshake_path, &ready).is_err() {
        return 124;
    }
    let Some(ticks) = ticks else {
        return 124;
    };
    let wire_id = registry_start_id(ticks);
    let deadline = Instant::now() + COMMIT_LIMIT;
    loop {
        if let Ok(record) = read_json::<LaunchTask>(&spec.registry_path) {
            if record.id == task.id
                && record.pid == pid
                && record.status == TaskStatus::Running
                && record.launch_token.as_ref() == Some(token)
                && record.owner_id == task.owner_id
                && record.native_start_id == exact
                && record
                    .process_identity
                    .is_some_and(|identity| identity.pid == pid && identity.start_id == wire_id)
            {
                break;
            }
        }
        if Instant::now() >= deadline {
            return 124;
        }
        std::thread::sleep(COMMIT_POLL);
    }

    let started_at = now_epoch_ms().max(task.started_at());
    let cancelled = fs::metadata(control).is_ok_and(|metadata| metadata.len() <= 64)
        && fs::read_to_string(control).is_ok_and(|data| data.trim() == "cancel");
    let (exit, memory, error) = if cancelled {
        (130, None, None)
    } else {
        let args = build_job_runner_args(
            max_memory_mb,
            metadata,
            Some(control),
            Some(&task.cwd),
            Some(&task.command),
            None,
        );
        let exit = run_job_runner_cli(&args[1..]);
        let memory = read_job_metadata(metadata).ok();
        let error = memory
            .as_ref()
            .and_then(|meta| meta.start_error_type.clone());
        (exit, memory, error)
    };
    let confirmed = cancelled || memory.as_ref().is_some_and(|meta| meta.terminal_confirmed);
    let stopped = cancelled || memory.as_ref().is_some_and(|meta| meta.cancel_requested);
    let report = ExitMarker {
        launch_token: Some(token.clone()),
        pid: Some(pid),
        done: true,
        exit_code: (confirmed && error.is_none()).then_some(if stopped {
            -1
        } else {
            i64::from(exit)
        }),
        signal: stopped.then(|| "stopped".into()),
        error: error.or_else(|| (!confirmed).then(|| "job cleanup unconfirmed".into())),
        started_at_ms: Some(started_at),
        finished_at_ms: Some(now_epoch_ms().max(started_at)),
        peak_memory_bytes: memory.as_ref().map(|meta| meta.peak_memory_bytes),
        memory_limit_hit: memory.as_ref().map(|meta| meta.memory_limit_hit),
    };
    if confirmed {
        if let Err(error) = write_json_atomic(marker, &report) {
            eprintln!("[sandbox launch] completion marker: {error}");
        }
    }
    exit
}

pub(super) fn control_path_for(task: &LaunchTask) -> Option<&Path> {
    let control = task.native_control_path.as_deref()?;
    let spec = read_json::<WorkerSpec>(task.spec_path.as_deref()?).ok()?;
    if task.native_start_id.is_some()
        && task.launch_token.is_some()
        && spec.task.id == task.id
        && spec.task.launch_token == task.launch_token
        && spec.task.owner_id == task.owner_id
        && spec.task.native_control_path.as_deref() == Some(control)
    {
        Some(control)
    } else {
        None
    }
}
