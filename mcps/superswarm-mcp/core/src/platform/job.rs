use anyhow::{Result, anyhow, bail, ensure};
use std::ffi::OsStr;
use std::fs::OpenOptions;
use std::marker::PhantomData;
use std::os::windows::ffi::OsStrExt;
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
use std::path::{Path, PathBuf};
use std::{env, mem, ptr};
use windows_sys::Win32::Foundation::{
    DUPLICATE_SAME_ACCESS, DuplicateHandle, HANDLE, INVALID_HANDLE_VALUE, WAIT_OBJECT_0,
};
use windows_sys::Win32::System::Console::{
    GetStdHandle, STD_ERROR_HANDLE, STD_HANDLE, STD_INPUT_HANDLE, STD_OUTPUT_HANDLE,
};
use windows_sys::Win32::System::JobObjects::{
    CreateJobObjectW, IsProcessInJob, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JobObjectExtendedLimitInformation,
    SetInformationJobObject,
};
use windows_sys::Win32::System::Threading::{
    CREATE_SUSPENDED, CreateProcessW, DeleteProcThreadAttributeList, EXTENDED_STARTUPINFO_PRESENT,
    GetCurrentProcess, GetExitCodeProcess, INFINITE, InitializeProcThreadAttributeList,
    LPPROC_THREAD_ATTRIBUTE_LIST, PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
    PROC_THREAD_ATTRIBUTE_JOB_LIST, PROCESS_INFORMATION, ResumeThread, STARTF_USESTDHANDLES,
    STARTUPINFOEXW, TerminateProcess, UpdateProcThreadAttribute, WaitForSingleObject,
};

struct Attributes<'handles> {
    storage: Vec<usize>,
    handles: PhantomData<&'handles [HANDLE]>,
}

impl<'handles> Attributes<'handles> {
    fn new(count: u32) -> Result<Self> {
        let mut length = 0;
        unsafe { InitializeProcThreadAttributeList(ptr::null_mut(), count, 0, &mut length) };
        ensure!(length != 0, "RUN_IN_JOB_ATTRIBUTES_FAILED");
        let mut storage = vec![0; length.div_ceil(mem::size_of::<usize>())];
        let initialized = unsafe {
            InitializeProcThreadAttributeList(storage.as_mut_ptr().cast(), count, 0, &mut length)
        };
        ensure!(initialized != 0, "RUN_IN_JOB_ATTRIBUTES_FAILED");
        Ok(Self {
            storage,
            handles: PhantomData,
        })
    }

    fn raw(&mut self) -> LPPROC_THREAD_ATTRIBUTE_LIST {
        self.storage.as_mut_ptr().cast()
    }

    fn set(&mut self, attribute: u32, handles: &'handles [HANDLE]) -> Result<()> {
        let updated = unsafe {
            UpdateProcThreadAttribute(
                self.raw(),
                0,
                attribute as usize,
                handles.as_ptr().cast(),
                mem::size_of_val(handles),
                ptr::null_mut(),
                ptr::null(),
            )
        };
        ensure!(updated != 0, "RUN_IN_JOB_ATTRIBUTES_FAILED");
        Ok(())
    }
}

impl Drop for Attributes<'_> {
    fn drop(&mut self) {
        unsafe { DeleteProcThreadAttributeList(self.raw()) };
    }
}

fn valid(handle: HANDLE) -> bool {
    !handle.is_null() && handle != INVALID_HANDLE_VALUE
}

fn kill_on_close_job() -> Result<OwnedHandle> {
    let handle = unsafe { CreateJobObjectW(ptr::null(), ptr::null()) };
    ensure!(valid(handle), "RUN_IN_JOB_CREATE_FAILED");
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
    ensure!(configured != 0, "RUN_IN_JOB_LIMITS_FAILED");
    Ok(job)
}

fn duplicate(handle: HANDLE) -> Result<OwnedHandle> {
    let process = unsafe { GetCurrentProcess() };
    let mut child_handle = ptr::null_mut();
    let duplicated = unsafe {
        DuplicateHandle(
            process,
            handle,
            process,
            &mut child_handle,
            0,
            1,
            DUPLICATE_SAME_ACCESS,
        )
    };
    ensure!(
        duplicated != 0 && valid(child_handle),
        "RUN_IN_JOB_STDIO_FAILED"
    );
    Ok(unsafe { OwnedHandle::from_raw_handle(child_handle) })
}

fn standard_handle(kind: STD_HANDLE) -> Result<OwnedHandle> {
    let handle = unsafe { GetStdHandle(kind) };
    if valid(handle) {
        return duplicate(handle);
    }
    let null_device = OpenOptions::new()
        .read(true)
        .write(true)
        .open("NUL")
        .map_err(|_| anyhow!("RUN_IN_JOB_STDIO_FAILED"))?;
    duplicate(null_device.as_raw_handle())
}

fn image_path(program: &str) -> Result<PathBuf> {
    ensure!(
        !program.is_empty() && !program.contains(['\0', '"']),
        "RUN_IN_JOB_USAGE"
    );
    let mut image = PathBuf::from(program);
    let bare_name = image.file_name() == Some(OsStr::new(program));
    if image.extension().is_none() {
        ensure!(image.set_extension("exe"), "RUN_IN_JOB_USAGE");
    }
    ensure!(
        image
            .extension()
            .and_then(OsStr::to_str)
            .is_some_and(|ext| ext.eq_ignore_ascii_case("exe") || ext.eq_ignore_ascii_case("com")),
        "RUN_IN_JOB_EXECUTABLE_REQUIRED 请指定可执行文件，包装器不会隐式调用命令解释器"
    );
    if !bare_name {
        let absolute =
            std::path::absolute(image).map_err(|_| anyhow!("RUN_IN_JOB_EXECUTABLE_MISSING"))?;
        ensure!(absolute.is_file(), "RUN_IN_JOB_EXECUTABLE_MISSING");
        return Ok(absolute);
    }
    let search_path = env::var_os("PATH").unwrap_or_default();
    env::split_paths(&search_path)
        .filter(|directory| directory.is_absolute())
        .map(|directory| directory.join(&image))
        .find(|candidate| candidate.is_file())
        .ok_or_else(|| anyhow!("RUN_IN_JOB_EXECUTABLE_MISSING"))
}

fn append_argument(command_line: &mut Vec<u16>, argument: &OsStr) {
    const SLASH: u16 = b'\\' as u16;
    const QUOTE: u16 = b'"' as u16;
    let quoted = argument.is_empty()
        || argument
            .encode_wide()
            .any(|unit| matches!(unit, 9 | 32 | QUOTE));
    if !quoted {
        command_line.extend(argument.encode_wide());
        return;
    }
    command_line.push(QUOTE);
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
        command_line.extend(std::iter::repeat_n(SLASH, count));
        command_line.push(unit);
        slashes = 0;
    }
    command_line.extend(std::iter::repeat_n(SLASH, slashes * 2));
    command_line.push(QUOTE);
}

fn spawn(job: &OwnedHandle, image: &Path, args: &[String]) -> Result<OwnedHandle> {
    let mut application: Vec<u16> = image.as_os_str().encode_wide().collect();
    application.push(0);
    let mut command_line = Vec::new();
    append_argument(&mut command_line, image.as_os_str());
    for arg in args {
        command_line.push(b' ' as u16);
        append_argument(&mut command_line, OsStr::new(arg));
    }
    ensure!(
        command_line.len() < 32767 && !command_line.contains(&0),
        "RUN_IN_JOB_ARGUMENT_INVALID"
    );
    command_line.push(0);

    let stdin = standard_handle(STD_INPUT_HANDLE)?;
    let stdout = standard_handle(STD_OUTPUT_HANDLE)?;
    let stderr = standard_handle(STD_ERROR_HANDLE)?;
    let jobs = [job.as_raw_handle()];
    let stdio = [
        stdin.as_raw_handle(),
        stdout.as_raw_handle(),
        stderr.as_raw_handle(),
    ];
    let mut attributes = Attributes::new(2)?;
    attributes.set(PROC_THREAD_ATTRIBUTE_JOB_LIST, &jobs)?;
    attributes.set(PROC_THREAD_ATTRIBUTE_HANDLE_LIST, &stdio)?;
    let mut startup = STARTUPINFOEXW::default();
    startup.StartupInfo.cb = mem::size_of_val(&startup) as u32;
    startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
    startup.StartupInfo.hStdInput = stdio[0];
    startup.StartupInfo.hStdOutput = stdio[1];
    startup.StartupInfo.hStdError = stdio[2];
    startup.lpAttributeList = attributes.raw();
    let mut info = PROCESS_INFORMATION::default();
    let created = unsafe {
        CreateProcessW(
            application.as_ptr(),
            command_line.as_mut_ptr(),
            ptr::null(),
            ptr::null(),
            1,
            CREATE_SUSPENDED | EXTENDED_STARTUPINFO_PRESENT,
            ptr::null(),
            ptr::null(),
            &startup.StartupInfo,
            &mut info,
        )
    };
    if created == 0 {
        let code = std::io::Error::last_os_error().raw_os_error().unwrap_or(0);
        bail!("RUN_IN_JOB_START_FAILED Windows 错误 {code}");
    }
    let process = unsafe { OwnedHandle::from_raw_handle(info.hProcess) };
    let thread = unsafe { OwnedHandle::from_raw_handle(info.hThread) };
    let mut inside = 0;
    let checked =
        unsafe { IsProcessInJob(process.as_raw_handle(), job.as_raw_handle(), &mut inside) };
    if checked == 0 || inside == 0 {
        unsafe {
            TerminateProcess(process.as_raw_handle(), 1);
            WaitForSingleObject(process.as_raw_handle(), 5000);
        }
        bail!("RUN_IN_JOB_ASSIGN_FAILED");
    }
    ensure!(
        unsafe { ResumeThread(thread.as_raw_handle()) } == 1,
        "RUN_IN_JOB_RESUME_FAILED"
    );
    Ok(process)
}

pub(super) fn run(program: &str, args: &[String]) -> Result<i32> {
    let image = image_path(program)?;
    let job = kill_on_close_job()?;
    let process = spawn(&job, &image, args)?;
    let waited = unsafe { WaitForSingleObject(process.as_raw_handle(), INFINITE) };
    ensure!(waited == WAIT_OBJECT_0, "RUN_IN_JOB_WAIT_FAILED");
    let mut status = 0;
    ensure!(
        unsafe { GetExitCodeProcess(process.as_raw_handle(), &mut status) } != 0,
        "RUN_IN_JOB_EXIT_CODE_FAILED"
    );
    drop(job);
    Ok(status as i32)
}

#[cfg(test)]
mod tests;
