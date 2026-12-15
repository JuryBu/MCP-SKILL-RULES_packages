use super::*;
use std::process::{Child, Command, Stdio};
use std::thread;
use std::time::{Duration, Instant};
use windows_sys::Win32::Foundation::WAIT_TIMEOUT;
use windows_sys::Win32::System::Threading::{OpenProcess, PROCESS_SYNCHRONIZE};

const FIXTURE_DIR: &str = "SUPERSWARM_TEST_JOB_DIR";
const WRAPPER: &str = "platform::job::tests::fixture_wrapper";
const RUNNER: &str = "platform::job::tests::fixture_runner";
const DESCENDANT: &str = "platform::job::tests::fixture_descendant";

fn quote(argument: &str) -> String {
    let mut result = Vec::new();
    append_argument(&mut result, OsStr::new(argument));
    String::from_utf16(&result).unwrap()
}

#[test]
fn quotes_whitespace_unicode_empty_arguments_and_backslashes() {
    assert_eq!(quote(""), r#""""#);
    assert_eq!(quote("普通"), "普通");
    assert_eq!(quote("两 个"), r#""两 个""#);
    assert_eq!(quote(r#"path with space\"#), r#""path with space\\""#);
    assert_eq!(quote(r#"a\"b"#), r#""a\\\"b""#);
}

#[test]
fn returns_exit_code_from_the_child() -> Result<()> {
    let system = env::var_os("SystemRoot").ok_or_else(|| anyhow!("TEST_SYSTEM_ROOT_MISSING"))?;
    let path = PathBuf::from(system).join("System32/cmd.exe");
    let image = path
        .to_str()
        .ok_or_else(|| anyhow!("TEST_PROGRAM_PATH_INVALID"))?;
    let args = ["run-in-job", "--", image, "/D", "/C", "exit", "/B", "37"].map(str::to_owned);
    assert_eq!(super::super::cli(Path::new("\0"), &args)?, 37);
    Ok(())
}

fn fixture_args(test: &str) -> [String; 3] {
    [
        "--ignored".to_owned(),
        "--exact".to_owned(),
        test.to_owned(),
    ]
}

struct ChildCleanup(Child);

impl Drop for ChildCleanup {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

fn process_handle(pid: u32) -> Result<OwnedHandle> {
    let raw = unsafe { OpenProcess(PROCESS_SYNCHRONIZE, 0, pid) };
    ensure!(valid(raw), "TEST_PROCESS_HANDLE_FAILED");
    Ok(unsafe { OwnedHandle::from_raw_handle(raw) })
}

fn wait_for_members(wrapper: &mut Child, marker: &Path) -> Result<[OwnedHandle; 2]> {
    let deadline = Instant::now() + Duration::from_secs(10);
    while Instant::now() < deadline {
        if let Ok(contents) = std::fs::read_to_string(marker)
            && contents.ends_with('\n')
        {
            let mut ids = contents.lines();
            let runner = ids.next().and_then(|value| value.parse::<u32>().ok());
            let descendant = ids.next().and_then(|value| value.parse::<u32>().ok());
            if let (Some(runner), Some(descendant)) = (runner, descendant) {
                return Ok([process_handle(runner)?, process_handle(descendant)?]);
            }
        }
        ensure!(
            wrapper.try_wait()?.is_none(),
            "TEST_WRAPPER_EXITED_BEFORE_READY"
        );
        thread::sleep(Duration::from_millis(20));
    }
    bail!("TEST_JOB_START_TIMEOUT");
}

#[test]
fn force_killing_wrapper_terminates_the_runner_and_its_descendant() -> Result<()> {
    let temporary = tempfile::tempdir()?;
    let mut launcher = Command::new(env::current_exe()?);
    launcher
        .args(fixture_args(WRAPPER))
        .env(FIXTURE_DIR, temporary.path())
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    let mut wrapper = ChildCleanup(launcher.spawn()?);
    let members = wait_for_members(&mut wrapper.0, &temporary.path().join("members"))?;
    for handle in &members {
        assert_eq!(
            unsafe { WaitForSingleObject(handle.as_raw_handle(), 0) },
            WAIT_TIMEOUT
        );
    }
    wrapper.0.kill()?;
    wrapper.0.wait()?;
    for handle in &members {
        assert_eq!(
            unsafe { WaitForSingleObject(handle.as_raw_handle(), 5000) },
            WAIT_OBJECT_0
        );
    }
    Ok(())
}

#[test]
#[ignore]
fn fixture_wrapper() -> Result<()> {
    if env::var_os(FIXTURE_DIR).is_none() {
        return Ok(());
    }
    let current = env::current_exe()?;
    let image = current
        .to_str()
        .ok_or_else(|| anyhow!("TEST_PROGRAM_PATH_INVALID"))?;
    run(image, &fixture_args(RUNNER))?;
    Ok(())
}

#[test]
#[ignore]
fn fixture_runner() -> Result<()> {
    let Some(directory) = env::var_os(FIXTURE_DIR) else {
        return Ok(());
    };
    let mut child = ChildCleanup(
        Command::new(env::current_exe()?)
            .args(fixture_args(DESCENDANT))
            .spawn()?,
    );
    let runner = std::process::id();
    let descendant = child.0.id();
    std::fs::write(
        PathBuf::from(directory).join("members"),
        format!("{runner}\n{descendant}\n"),
    )?;
    child.0.wait()?;
    Ok(())
}

#[test]
#[ignore]
fn fixture_descendant() {
    if env::var_os(FIXTURE_DIR).is_some() {
        thread::sleep(Duration::from_secs(20));
    }
}
