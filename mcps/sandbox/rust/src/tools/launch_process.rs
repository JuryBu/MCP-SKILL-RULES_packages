use super::launch_registry::{command_hash, LaunchTask, ProcessIdentity};
use std::io;
use std::{path::Path, process::Command};

const DOTNET_FILETIME_OFFSET: u64 = 504_911_232_000_000_000;
const TICKS_PER_MILLISECOND: u64 = 10_000;
const DOTNET_EPOCH_MS: u64 = 62_135_596_800_000;
const LEGACY_CREATION_TOLERANCE_MS: u64 = 60_000;

pub(super) enum Evidence {
    Verified(Process),
    Gone,
    Changed,
    Unknown,
}

pub(super) fn registry_start_id(ticks: u64) -> String {
    (ticks - ticks % 10).to_string()
}

pub(super) fn observe(task: &mut LaunchTask, for_stop: bool) -> Evidence {
    if task.pid == 0 {
        return Evidence::Unknown;
    }
    let process = match Process::open(task.pid, for_stop) {
        Ok(Some(process)) => process,
        Ok(None) => return Evidence::Gone,
        Err(_) => return Evidence::Unknown,
    };
    let Some(ticks) = process.creation_ticks() else {
        return Evidence::Unknown;
    };
    if let Some(identity) = &task.process_identity {
        if identity.pid != task.pid || identity.start_id.parse::<u64>().is_err() {
            return Evidence::Unknown;
        }
        if let Some(native) = &task.native_start_id {
            let Ok(native) = native.parse::<u64>() else {
                return Evidence::Unknown;
            };
            if registry_start_id(native) != identity.start_id {
                return Evidence::Unknown;
            }
            if native != ticks {
                return Evidence::Changed;
            }
        } else if registry_start_id(ticks) != identity.start_id {
            return Evidence::Changed;
        }
    } else {
        let Some(created_ms) = (ticks / TICKS_PER_MILLISECOND).checked_sub(DOTNET_EPOCH_MS) else {
            return Evidence::Unknown;
        };
        if task.started_at() == 0
            || created_ms.abs_diff(task.started_at()) > LEGACY_CREATION_TOLERANCE_MS
            || !process
                .command_args()
                .is_some_and(|args| matches_legacy_command(task, &args))
        {
            return Evidence::Unknown;
        }
        task.process_identity = Some(ProcessIdentity {
            pid: task.pid,
            start_id: registry_start_id(ticks),
        });
        task.native_start_id = Some(ticks.to_string());
    }
    match process.exited(0) {
        Ok(false) => Evidence::Verified(process),
        Ok(true) => Evidence::Gone,
        Err(_) => Evidence::Unknown,
    }
}

fn matches_legacy_command(task: &LaunchTask, args: &[String]) -> bool {
    use base64::Engine;
    use std::path::Path;

    let hash = command_hash(&task.command, &task.cwd);
    let marker = task
        .exit_marker_path
        .as_ref()
        .and_then(|path| path.file_name());
    let anchors = args.iter().skip(1).any(|argument| {
        let token = argument
            .split_once('=')
            .map_or(argument.as_str(), |(_, val)| val);
        token == hash || marker.is_some_and(|name| Path::new(token).file_name() == Some(name))
    });
    if anchors {
        return true;
    }
    let flag = |name| {
        args.windows(2)
            .find(|pair| pair[0] == name)
            .map(|pair| pair[1].as_str())
    };
    task.memory_metadata_path
        .as_deref()
        .is_some_and(|metadata| {
            flag("--metadata").map(Path::new) == Some(metadata)
                && flag("--cwd").map(Path::new) == Some(task.cwd.as_path())
                && flag("--shell-base64").is_some_and(|encoded| {
                    base64::engine::general_purpose::STANDARD
                        .decode(encoded)
                        .is_ok_and(|command| command == task.command.as_bytes())
                })
        })
}

#[cfg(windows)]
pub(super) use windows::{boot_started_at, configure_worker, start_bootstrap, Process};

#[cfg(windows)]
mod windows {
    use super::*;
    use std::os::windows::{ffi::OsStrExt, process::CommandExt};
    use std::ptr::{null, null_mut};
    use windows_sys::Win32::Foundation::{
        CloseHandle, GetLastError, LocalFree, ERROR_INVALID_PARAMETER, FILETIME, HANDLE,
        WAIT_OBJECT_0, WAIT_TIMEOUT,
    };
    use windows_sys::Win32::System::SystemInformation::GetTickCount64;
    use windows_sys::Win32::System::Threading::{
        CreateProcessW, GetExitCodeProcess, GetProcessId, GetProcessTimes, OpenProcess,
        TerminateProcess, WaitForSingleObject, CREATE_NEW_PROCESS_GROUP, CREATE_NO_WINDOW,
        DETACHED_PROCESS, PROCESS_INFORMATION, PROCESS_QUERY_LIMITED_INFORMATION,
        PROCESS_SYNCHRONIZE, PROCESS_TERMINATE, STARTUPINFOW,
    };

    #[repr(C)]
    struct UnicodeString {
        length: u16,
        maximum_length: u16,
        buffer: *const u16,
    }

    #[link(name = "ntdll")]
    extern "system" {
        fn NtQueryInformationProcess(
            process: HANDLE,
            class: u32,
            information: *mut std::ffi::c_void,
            size: u32,
            returned: *mut u32,
        ) -> i32;
    }

    #[link(name = "shell32")]
    extern "system" {
        fn CommandLineToArgvW(command: *const u16, count: *mut i32) -> *mut *mut u16;
    }

    pub(crate) struct Process(HANDLE);

    impl Drop for Process {
        fn drop(&mut self) {
            unsafe { CloseHandle(self.0) };
        }
    }

    impl Process {
        pub(super) fn open(pid: u32, for_stop: bool) -> io::Result<Option<Self>> {
            if pid == 0 {
                return Ok(None);
            }
            let mut access = PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE;
            if for_stop {
                access |= PROCESS_TERMINATE;
            }
            let handle = unsafe { OpenProcess(access, 0, pid) };
            if handle.is_null() {
                let code = unsafe { GetLastError() };
                return if code == ERROR_INVALID_PARAMETER {
                    Ok(None)
                } else {
                    Err(io::Error::from_raw_os_error(code as i32))
                };
            }
            let process = Self(handle);
            if unsafe { GetProcessId(handle) } != pid {
                return Err(io::Error::other(
                    "opened handle does not name the requested PID",
                ));
            }
            Ok((!process.exited(0)?).then_some(process))
        }

        pub(super) fn creation_ticks(&self) -> Option<u64> {
            unsafe {
                let mut created: FILETIME = std::mem::zeroed();
                let mut exited = created;
                let mut kernel = created;
                let mut user = created;
                if GetProcessTimes(self.0, &mut created, &mut exited, &mut kernel, &mut user) == 0 {
                    return None;
                }
                let filetime =
                    (u64::from(created.dwHighDateTime) << 32) | u64::from(created.dwLowDateTime);
                filetime.checked_add(DOTNET_FILETIME_OFFSET)
            }
        }

        pub(in super::super) fn exited(&self, wait_ms: u32) -> io::Result<bool> {
            match unsafe { WaitForSingleObject(self.0, wait_ms) } {
                WAIT_OBJECT_0 => Ok(true),
                WAIT_TIMEOUT => Ok(false),
                _ => Err(io::Error::last_os_error()),
            }
        }

        pub(in super::super) fn startup_exit_ok(&self) -> io::Result<Option<bool>> {
            if !self.exited(0)? {
                return Ok(None);
            }
            let mut exit_code = 0;
            if unsafe { GetExitCodeProcess(self.0, &mut exit_code) } == 0 {
                return Err(io::Error::last_os_error());
            }
            Ok(Some(exit_code == 0))
        }

        pub(in super::super) fn terminate(&self) -> io::Result<bool> {
            if self.exited(0)? {
                return Ok(false);
            }
            if unsafe { TerminateProcess(self.0, 1) } != 0 {
                return Ok(true);
            }
            let error = io::Error::last_os_error();
            if self.exited(0)? {
                Ok(false)
            } else {
                Err(error)
            }
        }

        pub(super) fn command_args(&self) -> Option<Vec<String>> {
            const PROCESS_COMMAND_LINE_INFORMATION: u32 = 60;
            let mut bytes = 0u32;
            unsafe {
                NtQueryInformationProcess(
                    self.0,
                    PROCESS_COMMAND_LINE_INFORMATION,
                    null_mut(),
                    0,
                    &mut bytes,
                );
                let header = std::mem::size_of::<UnicodeString>();
                if !(header..=128 * 1024).contains(&(bytes as usize)) {
                    return None;
                }
                let mut data =
                    vec![0usize; (bytes as usize).div_ceil(std::mem::size_of::<usize>())];
                let mut returned = 0;
                if NtQueryInformationProcess(
                    self.0,
                    PROCESS_COMMAND_LINE_INFORMATION,
                    data.as_mut_ptr().cast(),
                    bytes,
                    &mut returned,
                ) < 0
                {
                    return None;
                }
                let value = &*data.as_ptr().cast::<UnicodeString>();
                let start = data.as_ptr() as usize;
                let address = value.buffer as usize;
                let length = value.length as usize;
                if length == 0
                    || length % 2 != 0
                    || address % 2 != 0
                    || address < start + header
                    || address.checked_add(length)? > start + bytes as usize
                {
                    return None;
                }
                let command = std::slice::from_raw_parts(value.buffer, length / 2);
                if command.contains(&0) {
                    return None;
                }
                let mut terminated = command.to_vec();
                terminated.push(0);
                let mut count = 0;
                let argv = CommandLineToArgvW(terminated.as_ptr(), &mut count);
                if argv.is_null() {
                    return None;
                }
                let mut args = Vec::new();
                for index in 0..count {
                    let arg = *argv.add(index as usize);
                    let size = (0..=command.len()).find(|offset| *arg.add(*offset) == 0);
                    if let Some(size) = size {
                        args.push(String::from_utf16_lossy(std::slice::from_raw_parts(
                            arg, size,
                        )));
                    }
                }
                LocalFree(argv.cast());
                (args.len() == count as usize).then_some(args)
            }
        }
    }

    pub(crate) fn boot_started_at() -> Option<u64> {
        crate::win_job::now_epoch_ms().checked_sub(unsafe { GetTickCount64() })
    }

    pub(crate) fn start_bootstrap(spec_path: &Path) -> io::Result<Process> {
        let executable = std::env::current_exe()?;
        let executable_wide: Vec<u16> = executable.as_os_str().encode_wide().chain([0]).collect();
        let mut command_line: Vec<u16> = ['"' as u16]
            .into_iter()
            .chain(executable.as_os_str().encode_wide())
            .chain("\" --launch-bootstrap \"".encode_utf16())
            .chain(spec_path.as_os_str().encode_wide())
            .chain(['"' as u16, 0])
            .collect();
        let mut startup: STARTUPINFOW = unsafe { std::mem::zeroed() };
        startup.cb = std::mem::size_of::<STARTUPINFOW>() as u32;
        let mut process: PROCESS_INFORMATION = unsafe { std::mem::zeroed() };
        let started = unsafe {
            CreateProcessW(
                executable_wide.as_ptr(),
                command_line.as_mut_ptr(),
                null(),
                null(),
                0,
                CREATE_NO_WINDOW,
                null(),
                null(),
                &startup,
                &mut process,
            )
        };
        if started == 0 {
            return Err(io::Error::last_os_error());
        }
        unsafe { CloseHandle(process.hThread) };
        Ok(Process(process.hProcess))
    }

    pub(crate) fn configure_worker(command: &mut Command) {
        command.creation_flags(DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP);
    }
}

#[cfg(not(windows))]
pub(super) struct Process;

#[cfg(not(windows))]
impl Process {
    fn open(_pid: u32, _for_stop: bool) -> io::Result<Option<Self>> {
        Err(io::Error::from(io::ErrorKind::Unsupported))
    }

    fn creation_ticks(&self) -> Option<u64> {
        None
    }

    fn command_args(&self) -> Option<Vec<String>> {
        None
    }

    pub(super) fn exited(&self, _wait_ms: u32) -> io::Result<bool> {
        Err(io::Error::from(io::ErrorKind::Unsupported))
    }
    pub(super) fn startup_exit_ok(&self) -> io::Result<Option<bool>> {
        Err(io::Error::from(io::ErrorKind::Unsupported))
    }

    pub(super) fn terminate(&self) -> io::Result<bool> {
        Err(io::Error::from(io::ErrorKind::Unsupported))
    }
}

#[cfg(not(windows))]
pub(super) fn boot_started_at() -> Option<u64> {
    None
}

#[cfg(not(windows))]
pub(super) fn start_bootstrap(_spec_path: &Path) -> io::Result<Process> {
    Err(io::Error::from(io::ErrorKind::Unsupported))
}

#[cfg(not(windows))]
pub(super) fn configure_worker(_command: &mut Command) {}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn node_start_id_uses_cim_microsecond_precision() {
        assert_eq!(
            registry_start_id(639_323_265_876_799_091),
            "639323265876799090"
        );
    }
}
