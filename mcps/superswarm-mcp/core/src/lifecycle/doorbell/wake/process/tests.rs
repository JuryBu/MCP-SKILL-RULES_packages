use super::receipt::{MAX_BYTES, classify};
use super::{SendState, WakeCommand};

const SLOT: &str = "mock_slot";
const ATTEMPT: &str = "mock_attempt";

fn command() -> WakeCommand {
    WakeCommand {
        program: String::new(),
        args: Vec::new(),
        reason: "isolated_test".into(),
        slot: SLOT.into(),
        attempt_id: ATTEMPT.into(),
    }
}

#[test]
fn accepts_only_the_confirmed_sent_and_not_sent_combinations() {
    let cmd = command();
    let sent = br#"{"ok":true,"slot":"mock_slot","attempt_id":"mock_attempt","send_state":"sent","status":"sent","identity":"fixture_only"}"#;
    let not_sent = br#"{"ok":false,"slot":"mock_slot","attempt_id":"mock_attempt","send_state":"not_sent","status":"live_identity_mismatch"}"#;
    let uncertain =
        br#"{"ok":false,"slot":"mock_slot","attempt_id":"mock_attempt","send_state":"uncertain"}"#;
    let legacy = br#"{"ok":true,"slot":"mock_slot","status":"sent"}"#;
    assert_eq!(classify(&cmd, 0, sent), SendState::Sent);
    assert_eq!(classify(&cmd, 2, not_sent), SendState::NotSent);
    assert_eq!(classify(&cmd, 3, uncertain), SendState::Uncertain);
    assert_eq!(classify(&cmd, 0, legacy), SendState::Sent);
    for code in [0, 1, 3] {
        assert_eq!(classify(&cmd, code, not_sent), SendState::Uncertain);
    }
    for code in [1, 2, 3, 0xc000_013a] {
        assert_eq!(classify(&cmd, code, sent), SendState::Uncertain);
        assert_eq!(classify(&cmd, code, legacy), SendState::Uncertain);
    }
}

#[test]
fn rejects_wrong_slot_wrong_attempt_and_conflicting_or_missing_fields() {
    let cmd = command();
    let cases = [
        (
            0,
            r#"{"ok":true,"slot":"MOCK_SLOT","attempt_id":"mock_attempt","send_state":"sent"}"#,
        ),
        (
            2,
            r#"{"ok":false,"slot":"mock_slot","attempt_id":"prior_attempt","send_state":"not_sent"}"#,
        ),
        (
            2,
            r#"{"ok":false,"slot":"mock_slot","send_state":"not_sent"}"#,
        ),
        (
            2,
            r#"{"ok":true,"slot":"mock_slot","attempt_id":"mock_attempt","send_state":"not_sent"}"#,
        ),
        (
            2,
            r#"{"ok":false,"slot":"mock_slot","attempt_id":"mock_attempt","send_state":"not_sent","status":"sent"}"#,
        ),
        (
            2,
            r#"{"ok":false,"slot":"mock_slot","attempt_id":"mock_attempt","send_state":"not_sent","status":"uncertain"}"#,
        ),
        (
            0,
            r#"{"ok":true,"slot":"mock_slot","attempt_id":"mock_attempt","send_state":"sent","status":"not_sent"}"#,
        ),
        (
            0,
            r#"{"ok":true,"slot":"mock_slot","status":"sent","attempt_id":"mock_attempt"}"#,
        ),
        (
            0,
            r#"{"ok":true,"slot":"mock_slot","status":"sent","attempt_id":null}"#,
        ),
        (
            0,
            r#"{"ok":true,"slot":"mock_slot","status":"sent","send_state":null}"#,
        ),
        (
            0,
            r#"{"ok":true,"slot":"mock_slot","status":"sent","ok":false}"#,
        ),
        (
            0,
            r#"{"ok":true,"slot":"wrong","slot":"mock_slot","status":"sent"}"#,
        ),
        (
            2,
            r#"{"ok":false,"slot":"mock_slot","status":"legacy_failure"}"#,
        ),
    ];
    for (code, value) in cases {
        assert_eq!(classify(&cmd, code, value.as_bytes()), SendState::Uncertain);
    }
}

#[test]
fn accepts_at_most_4096_bytes_and_only_one_utf8_line() {
    let cmd = command();
    let prefix = r#"{"ok":true,"slot":"mock_slot","status":"sent","extra":""#;
    let suffix = "\"}\r\n";
    let extra = "a".repeat(MAX_BYTES - prefix.len() - suffix.len());
    let mut exact = format!("{prefix}{extra}{suffix}").into_bytes();
    assert_eq!(exact.len(), MAX_BYTES);
    assert_eq!(classify(&cmd, 0, &exact), SendState::Sent);
    exact.insert(prefix.len(), b'a');
    assert_eq!(classify(&cmd, 0, &exact), SendState::Uncertain);

    for invalid in [
        br#"{"ok":true,"slot":"mock_slot","status":"sent"}{}"#.as_slice(),
        b"{\"ok\":true,\"slot\":\"mock_slot\",\"status\":\"sent\"}\n\n",
        b"{\n\"ok\":true,\"slot\":\"mock_slot\",\"status\":\"sent\"}",
        b"{\"ok\":true,\"slot\":\"mock_slot\",\"status\":\"sent\",\"extra\":\"\xff\"}",
        b"",
    ] {
        assert_eq!(classify(&cmd, 0, invalid), SendState::Uncertain);
    }
}

#[cfg(windows)]
mod windows {
    use super::super::execute_with_timeout;
    use super::super::windows::ATTEMPT_ENV;
    use super::{SLOT, SendState, WakeCommand, command};
    use std::fs;
    use std::io::{Write, stdout};
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
    use std::os::windows::process::CommandExt;
    use std::path::{Path, PathBuf};
    use std::process::{Command, Stdio};
    use std::time::{Duration, Instant};
    use std::{env, process, thread};
    use windows_sys::Win32::Foundation::{ERROR_INVALID_PARAMETER, WAIT_OBJECT_0};
    use windows_sys::Win32::System::Threading::{
        CREATE_NO_WINDOW, OpenProcess, PROCESS_SYNCHRONIZE, WaitForSingleObject,
    };

    const FIXTURE_PREFIX: &str = "wake_process_fixture";
    const PRIMARY: &str = "lifecycle::doorbell::wake::process::tests::windows::primary_fixture";
    const DESCENDANT: &str =
        "lifecycle::doorbell::wake::process::tests::windows::descendant_fixture";
    const ROUND_TIMEOUT: Duration = Duration::from_secs(3);
    const FIXTURE_LIFETIME: Duration = Duration::from_secs(15);

    fn fixture_command(directory: &Path, mode: &str) -> WakeCommand {
        fs::write(directory.join("armed"), FIXTURE_PREFIX).unwrap();
        WakeCommand {
            program: env::current_exe()
                .unwrap()
                .into_os_string()
                .into_string()
                .unwrap(),
            args: vec!["--ignored".into(), "--exact".into(), PRIMARY.into()],
            attempt_id: format!("{FIXTURE_PREFIX}|{mode}|{}", directory.display()),
            ..command()
        }
    }

    fn fixture_context() -> Option<(String, PathBuf, String)> {
        let attempt_id = env::var(ATTEMPT_ENV).ok()?;
        let (prefix, rest) = attempt_id.split_once('|')?;
        let (mode, directory) = rest.split_once('|')?;
        if prefix != FIXTURE_PREFIX {
            return None;
        }
        let directory = PathBuf::from(directory);
        if !directory.is_absolute()
            || fs::read_to_string(directory.join("armed")).ok()?.as_str() != FIXTURE_PREFIX
        {
            return None;
        }
        Some((mode.to_owned(), directory, attempt_id))
    }

    #[test]
    fn proves_not_sent_if_executable_never_started() {
        let directory = tempfile::tempdir().unwrap();
        let mut cmd = fixture_command(directory.path(), "oversized");
        cmd.program = directory
            .path()
            .join("never_created.exe")
            .into_os_string()
            .into_string()
            .unwrap();
        assert_eq!(
            execute_with_timeout(&cmd, ROUND_TIMEOUT),
            SendState::NotSent
        );
        assert!(!directory.path().join("started").exists());
    }

    #[test]
    fn oversized_output_cannot_stall_the_pipe() {
        let directory = tempfile::tempdir().unwrap();
        let cmd = fixture_command(directory.path(), "oversized");
        let began = Instant::now();
        let deadline = Duration::from_secs(10);
        assert_eq!(execute_with_timeout(&cmd, deadline), SendState::Uncertain);
        assert!(directory.path().join("started").exists());
        assert!(began.elapsed() < deadline);
    }

    #[test]
    fn written_receipt_without_exit_times_out_and_stops_the_tree() {
        assert_tree_timeout("hold_parent");
    }

    #[test]
    fn exited_parent_with_a_descendant_holding_stdout_stays_bounded() {
        assert_tree_timeout("exit_parent");
    }

    fn assert_tree_timeout(mode: &str) {
        let directory = tempfile::tempdir().unwrap();
        let cmd = fixture_command(directory.path(), mode);
        let began = Instant::now();
        assert_eq!(
            execute_with_timeout(&cmd, ROUND_TIMEOUT),
            SendState::Uncertain
        );
        let elapsed = began.elapsed();
        assert!(elapsed >= ROUND_TIMEOUT && elapsed < ROUND_TIMEOUT + Duration::from_secs(3));
        let ids = fs::read_to_string(directory.path().join("members")).unwrap();
        let ids = ids
            .split_whitespace()
            .map(|id| id.parse::<u32>().unwrap())
            .collect::<Vec<_>>();
        assert_eq!(ids.len(), 2);
        assert!(directory.path().join("descendant_started").exists());
        for pid in ids {
            assert_stopped(pid);
        }
    }

    fn assert_stopped(pid: u32) {
        let handle = unsafe { OpenProcess(PROCESS_SYNCHRONIZE, 0, pid) };
        if handle.is_null() {
            assert_eq!(
                std::io::Error::last_os_error().raw_os_error(),
                Some(ERROR_INVALID_PARAMETER as i32)
            );
        } else {
            let handle = unsafe { OwnedHandle::from_raw_handle(handle) };
            assert_eq!(
                unsafe { WaitForSingleObject(handle.as_raw_handle(), 2000) },
                WAIT_OBJECT_0
            );
        }
    }

    #[test]
    #[ignore = "started by the wake process tests"]
    fn primary_fixture() {
        let Some((mode, directory, attempt_id)) = fixture_context() else {
            return;
        };
        if mode == "oversized" {
            fs::write(directory.join("started"), process::id().to_string()).unwrap();
            let _ = stdout().lock().write_all(&[b'a'; 64 * 1024]);
            thread::sleep(FIXTURE_LIFETIME);
            return;
        }
        assert!(matches!(mode.as_str(), "hold_parent" | "exit_parent"));
        let descendant = Command::new(env::current_exe().unwrap())
            .args(["--ignored", "--exact", DESCENDANT])
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .stdout(Stdio::inherit())
            .creation_flags(CREATE_NO_WINDOW)
            .spawn()
            .unwrap();
        let receipt = serde_json::json!({
            "ok": false,
            "slot": SLOT,
            "attempt_id": attempt_id,
            "send_state": "not_sent",
        });
        writeln!(stdout().lock(), "{receipt}").unwrap();
        fs::write(
            directory.join("members"),
            format!("{}\n{}\n", process::id(), descendant.id()),
        )
        .unwrap();
        if mode == "exit_parent" {
            process::exit(2);
        }
        thread::sleep(FIXTURE_LIFETIME);
    }

    #[test]
    #[ignore = "started by the wake process tests"]
    fn descendant_fixture() {
        let Some((_mode, directory, _attempt_id)) = fixture_context() else {
            return;
        };
        fs::write(directory.join("descendant_started"), "").unwrap();
        thread::sleep(FIXTURE_LIFETIME);
    }
}
