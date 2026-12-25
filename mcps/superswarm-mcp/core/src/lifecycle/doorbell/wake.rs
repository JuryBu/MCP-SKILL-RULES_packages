use crate::{App, Tx, ident, now};
use anyhow::Result;
use serde_json::{Value, json};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

const DEFAULT_COOLDOWN_SEC: u64 = 12 * 3600;
const MIN_COOLDOWN_SEC: u64 = 3600;
const MAX_EXEC_TIMEOUT: Duration = Duration::from_secs(30);
const WAKE_KEY_PREFIX: &str = "dot_wake_last:";

#[derive(Clone, Debug)]
pub(crate) struct WakeCommand {
    pub(crate) slot: String,
    pub(crate) reason: String,
    pub(crate) program: String,
    pub(crate) args: Vec<String>,
}

fn wake_key(slot: &str) -> String {
    format!("{WAKE_KEY_PREFIX}{slot}")
}

pub(crate) fn claim_if_due(
    tx: &mut Tx<'_>,
    config: &Value,
    slot: &str,
    reason: &str,
    at: u64,
) -> Result<Option<WakeCommand>> {
    if !ident(slot) {
        return Ok(None);
    }
    let section = &config["dot_wake"];
    if section["enabled"] != true {
        return Ok(None);
    }
    let Some(program) = section["command"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        return Ok(None);
    };
    let allowed = section["slots"].as_array().is_some_and(|items| {
        items
            .iter()
            .any(|item| item.as_str() == Some(slot))
    });
    if !allowed {
        return Ok(None);
    }
    let cooldown_ms = section["cooldown_sec"]
        .as_u64()
        .unwrap_or(DEFAULT_COOLDOWN_SEC)
        .max(MIN_COOLDOWN_SEC)
        .saturating_mul(1000);
    let last_at = tx.get(&wake_key(slot))?.and_then(|v| v.as_u64()).unwrap_or(0);
    if last_at > 0 && at.saturating_sub(last_at) < cooldown_ms {
        return Ok(None);
    }
    tx.put(&wake_key(slot), &json!(at))?;
    let args = section["args"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .map(|arg| arg.replace("{slot}", slot).replace("{reason}", reason))
        .collect();
    Ok(Some(WakeCommand {
        slot: slot.to_owned(),
        reason: reason.to_owned(),
        program: program.to_owned(),
        args,
    }))
}

pub(crate) fn spawn_async(app: App, cmd: WakeCommand) {
    let Ok(handle) = tokio::runtime::Handle::try_current() else {
        return;
    };
    handle.spawn_blocking(move || {
        let started = Instant::now();
        let mut command = Command::new(&cmd.program);
        command
            .args(&cmd.args)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            command.creation_flags(CREATE_NO_WINDOW);
        }
        match command.spawn() {
            Ok(mut child) => loop {
                match child.try_wait() {
                    Ok(Some(status)) => {
                        let mut out_buf = String::new();
                        if let Some(stdout) = child.stdout.take() {
                            use std::io::Read;
                            let mut limited = stdout.take(256);
                            let _ = limited.read_to_string(&mut out_buf);
                        }
                        let summary: String = out_buf
                            .chars()
                            .map(|c| if c.is_control() { ' ' } else { c })
                            .take(120)
                            .collect();
                        let summary = summary.trim();
                        if status.success() {
                            let detail = if summary.is_empty() {
                                format!("reason={} ok", cmd.reason)
                            } else {
                                format!("reason={} ok {}", cmd.reason, summary)
                            };
                            app.dot_diag.record(
                                &cmd.slot,
                                "wake_triggered",
                                None,
                                Some(&detail),
                                now(),
                            );
                        } else {
                            let detail = if summary.is_empty() {
                                format!("reason={} exit={:?}", cmd.reason, status.code())
                            } else {
                                format!("reason={} exit={:?} {}", cmd.reason, status.code(), summary)
                            };
                            app.dot_diag.record(
                                &cmd.slot,
                                "wake_failed",
                                None,
                                Some(&detail),
                                now(),
                            );
                        }
                        break;
                    }
                    Ok(None) => {
                        if started.elapsed() >= MAX_EXEC_TIMEOUT {
                            let _ = child.kill();
                            let _ = child.wait();
                            app.dot_diag.record(
                                &cmd.slot,
                                "wake_failed",
                                None,
                                Some(&format!("reason={} timeout_30s", cmd.reason)),
                                now(),
                            );
                            break;
                        }
                        std::thread::sleep(Duration::from_millis(100));
                    }
                    Err(err) => {
                        app.dot_diag.record(
                            &cmd.slot,
                            "wake_failed",
                            None,
                            Some(&format!("wait_err={err}")),
                            now(),
                        );
                        break;
                    }
                }
            },
            Err(err) => {
                app.dot_diag.record(
                    &cmd.slot,
                    "wake_failed",
                    None,
                    Some(&format!("spawn_err={err}")),
                    now(),
                );
            }
        }
    });
}
