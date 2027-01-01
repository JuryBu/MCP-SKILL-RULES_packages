use super::{SendState, WakeCommand};
use std::time::Duration;

const EXEC_TIMEOUT: Duration = Duration::from_secs(30);

pub(super) fn execute(cmd: &WakeCommand) -> SendState {
    execute_with_timeout(cmd, EXEC_TIMEOUT)
}

#[cfg(windows)]
fn execute_with_timeout(cmd: &WakeCommand, timeout: Duration) -> SendState {
    windows::execute(cmd, timeout)
}

#[cfg(unix)]
fn execute_with_timeout(cmd: &WakeCommand, timeout: Duration) -> SendState {
    unix::execute(cmd, timeout)
}

#[cfg(not(any(windows, unix)))]
fn execute_with_timeout(_cmd: &WakeCommand, _timeout: Duration) -> SendState {
    SendState::NotSent
}

#[cfg(unix)]
mod unix;

#[cfg(any(windows, unix, test))]
mod receipt {
    use super::{SendState, WakeCommand};
    use serde::{Deserialize, Deserializer};

    pub(super) const MAX_BYTES: usize = 4096;

    #[derive(Deserialize)]
    struct Receipt {
        ok: bool,
        slot: String,
        #[serde(default, deserialize_with = "present_string")]
        send_state: Option<String>,
        #[serde(default, deserialize_with = "present_string")]
        status: Option<String>,
        #[serde(default, deserialize_with = "present_string")]
        attempt_id: Option<String>,
    }

    fn present_string<'de, Reader>(reader: Reader) -> Result<Option<String>, Reader::Error>
    where
        Reader: Deserializer<'de>,
    {
        String::deserialize(reader).map(Some)
    }

    pub(super) fn classify(cmd: &WakeCommand, exit_code: u32, stdout: &[u8]) -> SendState {
        if stdout.len() > MAX_BYTES {
            return SendState::Uncertain;
        }
        let Ok(line) = std::str::from_utf8(stdout) else {
            return SendState::Uncertain;
        };
        let line = line
            .strip_suffix("\r\n")
            .or_else(|| line.strip_suffix('\n'))
            .unwrap_or(line);
        if line.contains(['\r', '\n']) {
            return SendState::Uncertain;
        }
        let Ok(receipt) = serde_json::from_str::<Receipt>(line) else {
            return SendState::Uncertain;
        };
        if receipt.slot != cmd.slot {
            return SendState::Uncertain;
        }

        let status = receipt.status.as_deref();
        match (receipt.send_state.as_deref(), receipt.attempt_id.as_deref()) {
            (None, None) if exit_code == 0 && receipt.ok && status == Some("sent") => {
                SendState::Sent
            }
            (Some(state), Some(attempt_id))
                if !attempt_id.is_empty() && attempt_id == cmd.attempt_id =>
            {
                match (state, receipt.ok, exit_code) {
                    ("sent", true, 0) if status.is_none_or(|value| value == "sent") => {
                        SendState::Sent
                    }
                    ("not_sent", false, 2)
                        if status.is_none_or(|value| {
                            let value = value.trim();
                            !value.is_empty()
                                && !value.eq_ignore_ascii_case("sent")
                                && !value.eq_ignore_ascii_case("uncertain")
                        }) =>
                    {
                        SendState::NotSent
                    }
                    _ => SendState::Uncertain,
                }
            }
            _ => SendState::Uncertain,
        }
    }
}

#[cfg(windows)]
mod windows {
    use super::receipt::{self, MAX_BYTES};
    use super::{SendState, WakeCommand};
    use std::cmp::Ordering;
    use std::ffi::{OsStr, c_void};
    use std::fs::OpenOptions;
    use std::io::{PipeReader, Read, pipe};
    use std::marker::PhantomData;
    use std::os::windows::ffi::OsStrExt;
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
    use std::path::{Path, PathBuf};
    use std::time::{Duration, Instant};
    use std::{env, mem, ptr, thread};
    use windows_sys::Win32::Foundation::{
        DUPLICATE_SAME_ACCESS, DuplicateHandle, ERROR_BROKEN_PIPE, HANDLE, WAIT_OBJECT_0,
        WAIT_TIMEOUT,
    };
    use windows_sys::Win32::System::JobObjects::{
        CreateJobObjectW, IsProcessInJob, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        JOBOBJECT_BASIC_ACCOUNTING_INFORMATION, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
        JobObjectBasicAccountingInformation, JobObjectExtendedLimitInformation,
        QueryInformationJobObject, SetInformationJobObject,
    };
    use windows_sys::Win32::System::Threading::{
        CREATE_NO_WINDOW, CREATE_SUSPENDED, CREATE_UNICODE_ENVIRONMENT, CreateProcessW,
        DeleteProcThreadAttributeList, EXTENDED_STARTUPINFO_PRESENT, GetCurrentProcess,
        GetExitCodeProcess, InitializeProcThreadAttributeList, LPPROC_THREAD_ATTRIBUTE_LIST,
        PROC_THREAD_ATTRIBUTE_HANDLE_LIST, PROC_THREAD_ATTRIBUTE_JOB_LIST, PROCESS_INFORMATION,
        ResumeThread, STARTF_USESTDHANDLES, STARTUPINFOEXW, TerminateProcess,
        UpdateProcThreadAttribute, WaitForSingleObject,
    };

    pub(super) const ATTEMPT_ENV: &str = "SUPERSWARM_WAKE_ATTEMPT_ID";
    const CHECK_INTERVAL: Duration = Duration::from_millis(15);

    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn PeekNamedPipe(
            pipe: HANDLE,
            buffer: *mut c_void,
            size: u32,
            bytes_read: *mut u32,
            bytes_available: *mut u32,
            bytes_left_in_message: *mut u32,
        ) -> i32;
        fn CompareStringOrdinal(
            left: *const u16,
            left_len: i32,
            right: *const u16,
            right_len: i32,
            ignore_case: i32,
        ) -> i32;
    }

    pub(super) fn execute(cmd: &WakeCommand, timeout: Duration) -> SendState {
        let deadline = Instant::now() + timeout;
        let Some(mut child) = SuspendedChild::create(cmd, deadline) else {
            return SendState::NotSent;
        };
        if Instant::now() >= deadline {
            return SendState::NotSent;
        }
        if unsafe { ResumeThread(child.primary_thread.as_raw_handle()) } != 1 {
            return SendState::Uncertain;
        }

        child.collect(cmd, deadline).unwrap_or(SendState::Uncertain)
    }

    struct SuspendedChild {
        job: OwnedHandle,
        process: OwnedHandle,
        primary_thread: OwnedHandle,
        stdout: PipeReader,
    }

    impl SuspendedChild {
        fn create(cmd: &WakeCommand, deadline: Instant) -> Option<Self> {
            if Instant::now() >= deadline {
                return None;
            }
            let image = image_path(&cmd.program)?;
            let mut command_line = command_line(&image, &cmd.args)?;
            let environment = environment_block(&cmd.attempt_id)?;
            let application: Vec<u16> = image.as_os_str().encode_wide().chain([0]).collect();
            let job = kill_on_close_job()?;
            let (stdout, writer) = pipe().ok()?;
            let child_stdout = inheritable(writer.as_raw_handle())?;
            drop(writer);
            let null = OpenOptions::new().read(true).write(true).open("NUL").ok()?;
            let child_null = inheritable(null.as_raw_handle())?;
            let jobs = [job.as_raw_handle()];
            let handles = [child_null.as_raw_handle(), child_stdout.as_raw_handle()];
            let mut attributes = Attributes::new(2)?;
            attributes.set(PROC_THREAD_ATTRIBUTE_JOB_LIST, &jobs)?;
            attributes.set(PROC_THREAD_ATTRIBUTE_HANDLE_LIST, &handles)?;
            let mut startup = STARTUPINFOEXW::default();
            startup.StartupInfo.cb = mem::size_of_val(&startup) as u32;
            startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
            startup.StartupInfo.hStdInput = handles[0];
            startup.StartupInfo.hStdError = handles[0];
            startup.StartupInfo.hStdOutput = handles[1];
            startup.lpAttributeList = attributes.raw();
            let mut info = PROCESS_INFORMATION::default();
            if Instant::now() >= deadline {
                return None;
            }
            let created = unsafe {
                CreateProcessW(
                    application.as_ptr(),
                    command_line.as_mut_ptr(),
                    ptr::null(),
                    ptr::null(),
                    1,
                    CREATE_SUSPENDED
                        | CREATE_NO_WINDOW
                        | CREATE_UNICODE_ENVIRONMENT
                        | EXTENDED_STARTUPINFO_PRESENT,
                    environment.as_ptr().cast(),
                    ptr::null(),
                    &startup.StartupInfo,
                    &mut info,
                )
            };
            if created == 0 {
                return None;
            }
            let process = unsafe { OwnedHandle::from_raw_handle(info.hProcess) };
            let primary_thread = unsafe { OwnedHandle::from_raw_handle(info.hThread) };
            let mut inside = 0;
            if unsafe { IsProcessInJob(process.as_raw_handle(), job.as_raw_handle(), &mut inside) }
                == 0
                || inside == 0
            {
                unsafe { TerminateProcess(process.as_raw_handle(), 1) };
                return None;
            }
            Some(Self {
                job,
                process,
                primary_thread,
                stdout,
            })
        }

        fn collect(&mut self, cmd: &WakeCommand, deadline: Instant) -> Option<SendState> {
            let mut output = [0; MAX_BYTES];
            let mut used = 0;
            let mut eof = false;
            while Instant::now() < deadline {
                if !eof {
                    match available(&self.stdout)? {
                        PipeState::Available(0) => {}
                        PipeState::Available(count) if count <= output.len() - used => {
                            self.stdout
                                .read_exact(&mut output[used..used + count])
                                .ok()?;
                            used += count;
                        }
                        PipeState::Available(_) => return None,
                        PipeState::Eof => eof = true,
                    }
                }
                let exited = match unsafe { WaitForSingleObject(self.process.as_raw_handle(), 0) } {
                    WAIT_OBJECT_0 => true,
                    WAIT_TIMEOUT => false,
                    _ => return None,
                };
                if exited && eof && job_is_empty(&self.job)? {
                    let mut code = 0;
                    if unsafe { GetExitCodeProcess(self.process.as_raw_handle(), &mut code) } == 0
                        || Instant::now() >= deadline
                    {
                        return None;
                    }
                    return Some(receipt::classify(cmd, code, &output[..used]));
                }
                thread::sleep(
                    CHECK_INTERVAL.min(deadline.saturating_duration_since(Instant::now())),
                );
            }
            None
        }
    }

    enum PipeState {
        Available(usize),
        Eof,
    }

    fn available(stdout: &PipeReader) -> Option<PipeState> {
        let mut count = 0;
        let peeked = unsafe {
            PeekNamedPipe(
                stdout.as_raw_handle(),
                ptr::null_mut(),
                0,
                ptr::null_mut(),
                &mut count,
                ptr::null_mut(),
            )
        };
        if peeked != 0 {
            Some(PipeState::Available(count as usize))
        } else if std::io::Error::last_os_error().raw_os_error() == Some(ERROR_BROKEN_PIPE as i32) {
            Some(PipeState::Eof)
        } else {
            None
        }
    }

    fn kill_on_close_job() -> Option<OwnedHandle> {
        let handle = unsafe { CreateJobObjectW(ptr::null(), ptr::null()) };
        if handle.is_null() {
            return None;
        }
        let job = unsafe { OwnedHandle::from_raw_handle(handle) };
        let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        let configured = unsafe {
            SetInformationJobObject(
                job.as_raw_handle(),
                JobObjectExtendedLimitInformation,
                ptr::from_ref(&limits).cast(),
                mem::size_of_val(&limits) as u32,
            )
        };
        (configured != 0).then_some(job)
    }

    fn job_is_empty(job: &OwnedHandle) -> Option<bool> {
        let mut accounting = JOBOBJECT_BASIC_ACCOUNTING_INFORMATION::default();
        let queried = unsafe {
            QueryInformationJobObject(
                job.as_raw_handle(),
                JobObjectBasicAccountingInformation,
                ptr::from_mut(&mut accounting).cast(),
                mem::size_of_val(&accounting) as u32,
                ptr::null_mut(),
            )
        };
        (queried != 0).then_some(accounting.ActiveProcesses == 0)
    }

    fn inheritable(handle: HANDLE) -> Option<OwnedHandle> {
        let process = unsafe { GetCurrentProcess() };
        let mut duplicate = ptr::null_mut();
        let duplicated = unsafe {
            DuplicateHandle(
                process,
                handle,
                process,
                &mut duplicate,
                0,
                1,
                DUPLICATE_SAME_ACCESS,
            )
        };
        if duplicated == 0 {
            return None;
        }
        Some(unsafe { OwnedHandle::from_raw_handle(duplicate) })
    }

    struct Attributes<'handles> {
        storage: Vec<usize>,
        handles: PhantomData<&'handles [HANDLE]>,
    }

    impl<'handles> Attributes<'handles> {
        fn new(count: u32) -> Option<Self> {
            let mut length = 0;
            unsafe { InitializeProcThreadAttributeList(ptr::null_mut(), count, 0, &mut length) };
            if length == 0 {
                return None;
            }
            let mut storage = vec![0; length.div_ceil(mem::size_of::<usize>())];
            let initialized = unsafe {
                InitializeProcThreadAttributeList(
                    storage.as_mut_ptr().cast(),
                    count,
                    0,
                    &mut length,
                )
            };
            (initialized != 0).then(|| Self {
                storage,
                handles: PhantomData,
            })
        }

        fn raw(&mut self) -> LPPROC_THREAD_ATTRIBUTE_LIST {
            self.storage.as_mut_ptr().cast()
        }

        fn set(&mut self, key: u32, handles: &'handles [HANDLE]) -> Option<()> {
            let updated = unsafe {
                UpdateProcThreadAttribute(
                    self.raw(),
                    0,
                    key as usize,
                    handles.as_ptr().cast(),
                    mem::size_of_val(handles),
                    ptr::null_mut(),
                    ptr::null_mut(),
                )
            };
            (updated != 0).then_some(())
        }
    }

    impl Drop for Attributes<'_> {
        fn drop(&mut self) {
            unsafe { DeleteProcThreadAttributeList(self.raw()) };
        }
    }

    fn image_path(program: &str) -> Option<PathBuf> {
        if program.is_empty() || program.contains(['\0', '"']) {
            return None;
        }
        let mut image = PathBuf::from(program);
        let bare_name = image.file_name() == Some(OsStr::new(program));
        if image.extension().is_none() && !image.set_extension("exe") {
            return None;
        }
        let extension = image.extension()?.to_str()?;
        if !extension.eq_ignore_ascii_case("exe") && !extension.eq_ignore_ascii_case("com") {
            return None;
        }
        if !bare_name {
            let absolute = std::path::absolute(image).ok()?;
            return absolute.is_file().then_some(absolute);
        }
        env::split_paths(&env::var_os("PATH").unwrap_or_default())
            .filter(|directory| directory.is_absolute())
            .map(|directory| directory.join(&image))
            .find(|candidate| candidate.is_file())
    }

    fn command_line(image: &Path, args: &[String]) -> Option<Vec<u16>> {
        let mut command = Vec::new();
        append_argument(&mut command, image.as_os_str());
        for argument in args {
            command.push(b' ' as u16);
            append_argument(&mut command, OsStr::new(argument));
        }
        if command.len() >= 32767 || command.contains(&0) {
            return None;
        }
        command.push(0);
        Some(command)
    }

    fn append_argument(command: &mut Vec<u16>, argument: &OsStr) {
        const SLASH: u16 = b'\\' as u16;
        const QUOTE: u16 = b'"' as u16;
        let quoted = argument.is_empty()
            || argument
                .encode_wide()
                .any(|unit| matches!(unit, 9 | 32 | QUOTE));
        if !quoted {
            command.extend(argument.encode_wide());
            return;
        }
        command.push(QUOTE);
        let mut slashes = 0;
        for unit in argument.encode_wide() {
            if unit == SLASH {
                slashes += 1;
                continue;
            }
            let count = if unit == QUOTE {
                slashes * 2 + 1
            } else {
                slashes
            };
            command.extend(std::iter::repeat_n(SLASH, count));
            command.push(unit);
            slashes = 0;
        }
        command.extend(std::iter::repeat_n(SLASH, slashes * 2));
        command.push(QUOTE);
    }

    fn environment_block(attempt_id: &str) -> Option<Vec<u16>> {
        if attempt_id.is_empty() || attempt_id.contains('\0') {
            return None;
        }
        let key = ATTEMPT_ENV.encode_utf16().collect::<Vec<_>>();
        let mut entries = env::vars_os()
            .filter_map(|(name, value)| {
                let name = name.encode_wide().collect::<Vec<_>>();
                (compare_names(&name, &key) != Ordering::Equal)
                    .then(|| (name, value.encode_wide().collect::<Vec<_>>()))
            })
            .collect::<Vec<_>>();
        entries.push((key, attempt_id.encode_utf16().collect()));
        entries.sort_unstable_by(|(left, _), (right, _)| compare_names(left, right));
        let mut block = Vec::new();
        for (name, value) in entries {
            block.extend(name);
            block.push(b'=' as u16);
            block.extend(value);
            block.push(0);
        }
        block.push(0);
        Some(block)
    }

    fn compare_names(left: &[u16], right: &[u16]) -> Ordering {
        match unsafe {
            CompareStringOrdinal(
                left.as_ptr(),
                left.len() as i32,
                right.as_ptr(),
                right.len() as i32,
                1,
            )
        } {
            1 => Ordering::Less,
            2 => Ordering::Equal,
            3 => Ordering::Greater,
            _ => left.cmp(right),
        }
    }
}

#[cfg(test)]
mod tests;
