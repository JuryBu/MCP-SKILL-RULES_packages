use super::receipt::{self, MAX_BYTES};
use super::{SendState, WakeCommand};
use std::io::{ErrorKind, Read};
use std::os::fd::AsRawFd;
use std::os::unix::process::CommandExt;
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

pub(super) fn execute(cmd: &WakeCommand, timeout: Duration) -> SendState {
    let deadline = Instant::now() + timeout;
    let Ok(mut child) = Command::new(&cmd.program)
        .args(&cmd.args)
        .env("SUPERSWARM_WAKE_ATTEMPT_ID", &cmd.attempt_id)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .process_group(0)
        .spawn()
    else {
        return SendState::NotSent;
    };
    if let Some(state) = collect(&mut child, cmd, deadline) {
        return state;
    }
    if let Ok(group) = libc::pid_t::try_from(child.id())
        && group > 1
    {
        unsafe { libc::killpg(group, libc::SIGKILL) };
    }
    let _ = child.kill();
    let _ = child.wait();
    SendState::Uncertain
}

fn collect(child: &mut Child, cmd: &WakeCommand, deadline: Instant) -> Option<SendState> {
    let mut pipe = child.stdout.take()?;
    let fd = pipe.as_raw_fd();
    let flags = unsafe { libc::fcntl(fd, libc::F_GETFL) };
    if flags == -1 || unsafe { libc::fcntl(fd, libc::F_SETFL, flags | libc::O_NONBLOCK) } == -1 {
        return None;
    }
    let mut output = [0; MAX_BYTES + 1];
    let mut used = 0;
    let mut eof = false;
    while Instant::now() < deadline {
        if !eof {
            match pipe.read(&mut output[used..]) {
                Ok(0) => eof = true,
                Ok(count) => {
                    used += count;
                    if used > MAX_BYTES {
                        return None;
                    }
                    continue;
                }
                Err(err)
                    if matches!(err.kind(), ErrorKind::Interrupted | ErrorKind::WouldBlock) => {}
                Err(_) => return None,
            }
        }
        if eof && let Some(status) = child.try_wait().ok()? {
            let Some(code) = status.code().and_then(|number| u32::try_from(number).ok()) else {
                return Some(SendState::Uncertain);
            };
            return Some(receipt::classify(cmd, code, &output[..used]));
        }
        std::thread::sleep(
            Duration::from_millis(15).min(deadline.saturating_duration_since(Instant::now())),
        );
    }
    None
}
