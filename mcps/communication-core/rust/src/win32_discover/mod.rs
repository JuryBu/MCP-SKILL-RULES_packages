use std::collections::{BTreeSet, HashMap};
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

use clap::Args;
use regex::Regex;
use serde::Serialize;

#[derive(Debug, Clone, Args)]
pub struct DiscoverAgArgs {
    /// Full path to expected language_server.exe executable.
    #[arg(long)]
    pub executable_path: PathBuf,

    /// Optional daemon directory (reserved for parity with JS caller).
    #[arg(long)]
    pub daemon_dir: Option<PathBuf>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct DiscoveredProcess {
    pub pid: u32,
    pub csrf: Option<String>,
    pub created_ms: Option<i64>,
    pub ports: Vec<u16>,
    pub host_pid: Option<u32>,
    pub host_ports: Vec<u16>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TcpListenerEntry {
    pub port: u16,
    pub address: String,
    pub pid: u32,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProcessInspectEntry {
    pub pid: u32,
    pub executable: Option<String>,
    pub command: Option<String>,
    pub created_ms: Option<i64>,
    pub owner_sid: Option<String>,
}

/// Normalize a Windows path for case-insensitive comparison.
pub(crate) fn normalize_win_path(raw: &str) -> String {
    let trimmed = raw.trim();
    let (prefix, rest) = if let Some(unc) = trimmed
        .strip_prefix(r"\\?\UNC\")
        .or_else(|| trimmed.strip_prefix(r"\\?\unc\"))
    {
        (r"\\", unc)
    } else if let Some(verbatim) = trimmed.strip_prefix(r"\\?\") {
        ("", verbatim)
    } else if let Some(unc) = trimmed.strip_prefix(r"\\") {
        (r"\\", unc)
    } else {
        ("", trimmed)
    };
    let mut parts: Vec<String> = Vec::new();
    let replaced = rest.replace('/', r"\");
    for (idx, seg) in replaced.split('\\').enumerate() {
        if idx == 0 && prefix.is_empty() {
            parts.push(seg.to_lowercase());
            continue;
        }
        if seg.is_empty() || seg == "." {
            continue;
        }
        if seg == ".." {
            if parts.len() > 1 {
                parts.pop();
            }
            continue;
        }
        parts.push(seg.to_lowercase());
    }
    if prefix.is_empty() {
        parts.join(r"\")
    } else {
        format!("{prefix}{}", parts.join(r"\"))
    }
}

/// Derive `<root>\Antigravity.exe` from `<root>\resources\bin\language_server.exe`.
pub(crate) fn derive_host_executable(expected: &Path) -> Option<PathBuf> {
    let p1 = expected.parent()?;
    let p2 = p1.parent()?;
    let p3 = p2.parent()?;
    Some(p3.join("Antigravity.exe"))
}

/// Extract `--csrf_token=<val>` or `--csrf_token <val>` from a command line.
pub(crate) fn extract_csrf_token(command_line: &str) -> Option<String> {
    static CSRF_RE: OnceLock<Regex> = OnceLock::new();
    let re = CSRF_RE.get_or_init(|| {
        Regex::new(r"--csrf_token(?:=|\s+)([^\s]+)").expect("valid csrf regex")
    });
    let cap = re.captures(command_line)?;
    let raw = cap.get(1)?.as_str().trim_matches('"');
    if raw.is_empty() {
        None
    } else {
        Some(raw.to_string())
    }
}

/// Convert Windows FILETIME (100ns ticks since 1601-01-01 UTC) to Unix epoch milliseconds.
pub(crate) fn filetime_to_unix_ms(low: u32, high: u32) -> Option<i64> {
    const EPOCH_DIFF_100NS: u64 = 116_444_736_000_000_000;
    let ticks = ((high as u64) << 32) | (low as u64);
    let unix_100ns = ticks.checked_sub(EPOCH_DIFF_100NS)?;
    i64::try_from(unix_100ns / 10_000).ok()
}

/// Format Unix epoch milliseconds as ISO-8601 UTC string (`YYYY-MM-DDTHH:MM:SS.fffZ`).
pub(crate) fn unix_ms_to_iso(ms: i64) -> Option<String> {
    use chrono::{DateTime, SecondsFormat};
    let dt = DateTime::from_timestamp_millis(ms)?;
    Some(dt.to_rfc3339_opts(SecondsFormat::Millis, true))
}

#[cfg(windows)]
pub(crate) mod win32 {
    use super::*;
    use std::ffi::OsString;
    use std::mem::{offset_of, size_of, zeroed};
    use std::net::{Ipv4Addr, Ipv6Addr};
    use std::os::windows::ffi::OsStringExt;
    use std::ptr::{null_mut, read_unaligned};

    use windows_sys::Wdk::System::Threading::{NtQueryInformationProcess, ProcessBasicInformation};
    use windows_sys::Win32::Foundation::{
        CloseHandle, GetLastError, LocalFree, ERROR_INSUFFICIENT_BUFFER, FILETIME, HANDLE,
        INVALID_HANDLE_VALUE, NO_ERROR, UNICODE_STRING,
    };
    use windows_sys::Win32::NetworkManagement::IpHelper::{
        GetExtendedTcpTable, MIB_TCP6ROW_OWNER_PID, MIB_TCP6TABLE_OWNER_PID, MIB_TCPROW_OWNER_PID,
        MIB_TCPTABLE_OWNER_PID, TCP_TABLE_OWNER_PID_LISTENER,
    };
    use windows_sys::Win32::Networking::WinSock::{AF_INET, AF_INET6};
    use windows_sys::Win32::Security::Authorization::ConvertSidToStringSidW;
    use windows_sys::Win32::Security::{GetTokenInformation, TokenUser, TOKEN_QUERY, TOKEN_USER};
    use windows_sys::Win32::System::Diagnostics::Debug::ReadProcessMemory;
    use windows_sys::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W,
        TH32CS_SNAPPROCESS,
    };
    use windows_sys::Win32::System::SystemInformation::GetTickCount64;
    use windows_sys::Win32::System::Threading::{
        GetCurrentProcess, GetProcessTimes, OpenProcess, OpenProcessToken,
        QueryFullProcessImageNameW, PEB, PROCESS_BASIC_INFORMATION,
        PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_VM_READ, RTL_USER_PROCESS_PARAMETERS,
    };

    /// Windows 8.1+ `ProcessCommandLineInformation` (value 60): requires only
    /// `PROCESS_QUERY_LIMITED_INFORMATION` and handles both native and WoW64 processes cleanly.
    const PROCESS_COMMAND_LINE_INFORMATION: i32 = 60;
    const STATUS_INFO_LENGTH_MISMATCH: i32 = 0xC000_0004_u32 as i32;
    const STATUS_BUFFER_TOO_SMALL: i32 = 0xC000_0023_u32 as i32;
    const STATUS_BUFFER_OVERFLOW: i32 = 0x8000_0005_u32 as i32;

    pub(crate) struct OwnedHandle(HANDLE);

    impl OwnedHandle {
        pub(crate) fn from_raw(h: HANDLE) -> Option<Self> {
            if h.is_null() || h == INVALID_HANDLE_VALUE {
                None
            } else {
                Some(Self(h))
            }
        }

        pub(crate) fn raw(&self) -> HANDLE {
            self.0
        }
    }

    impl Drop for OwnedHandle {
        fn drop(&mut self) {
            unsafe {
                CloseHandle(self.0);
            }
        }
    }

    fn utf16_z_to_string(buf: &[u16]) -> String {
        let len = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
        OsString::from_wide(&buf[..len])
            .to_string_lossy()
            .into_owned()
    }

    pub(crate) fn query_image_path(handle: HANDLE) -> Option<String> {
        let mut cap: usize = 512;
        for _ in 0..4 {
            let mut buf = vec![0u16; cap];
            let mut size = cap as u32;
            let ok = unsafe { QueryFullProcessImageNameW(handle, 0, buf.as_mut_ptr(), &mut size) };
            if ok != 0 {
                let len = (size as usize).min(buf.len());
                return Some(OsString::from_wide(&buf[..len]).to_string_lossy().into_owned());
            }
            if unsafe { GetLastError() } != ERROR_INSUFFICIENT_BUFFER {
                return None;
            }
            cap *= 2;
        }
        None
    }

    pub(crate) fn query_created_ms(handle: HANDLE) -> Option<i64> {
        let mut creation: FILETIME = unsafe { zeroed() };
        let mut exit: FILETIME = unsafe { zeroed() };
        let mut kernel: FILETIME = unsafe { zeroed() };
        let mut user: FILETIME = unsafe { zeroed() };
        let ok = unsafe { GetProcessTimes(handle, &mut creation, &mut exit, &mut kernel, &mut user) };
        if ok == 0 {
            return None;
        }
        filetime_to_unix_ms(creation.dwLowDateTime, creation.dwHighDateTime)
    }

    /// Preferred path: `NtQueryInformationProcess(ProcessCommandLineInformation = 60)`.
    /// Uses properly aligned `Vec<u64>` backing buffer, requires only `PROCESS_QUERY_LIMITED_INFORMATION`.
    fn query_command_line_nt(handle: HANDLE) -> Option<String> {
        let mut byte_cap: usize = 4096;
        for _ in 0..3 {
            let word_len = (byte_cap + 7) / 8;
            let mut buf = vec![0u64; word_len];
            let mut ret_len: u32 = 0;
            let status = unsafe {
                NtQueryInformationProcess(
                    handle,
                    PROCESS_COMMAND_LINE_INFORMATION,
                    buf.as_mut_ptr() as *mut _,
                    (buf.len() * size_of::<u64>()) as u32,
                    &mut ret_len,
                )
            };
            if status >= 0 {
                let total_bytes = buf.len() * size_of::<u64>();
                if total_bytes < size_of::<UNICODE_STRING>() {
                    return None;
                }
                let us: UNICODE_STRING = unsafe { std::ptr::read(buf.as_ptr() as *const UNICODE_STRING) };
                let cmd_bytes = us.Length as usize;
                if cmd_bytes == 0 || cmd_bytes % 2 != 0 || us.Buffer.is_null() {
                    return None;
                }
                let buf_start = buf.as_ptr() as usize;
                let buf_end = buf_start.checked_add(total_bytes)?;
                let str_start = us.Buffer as usize;
                let str_end = str_start.checked_add(cmd_bytes)?;
                if str_start < buf_start || str_end > buf_end || (str_start % 2) != 0 {
                    return None;
                }
                let u16_count = cmd_bytes / 2;
                let mut u16s = Vec::with_capacity(u16_count);
                for i in 0..u16_count {
                    let ch = unsafe { read_unaligned((us.Buffer as *const u16).add(i)) };
                    u16s.push(ch);
                }
                return Some(String::from_utf16_lossy(&u16s));
            }
            if matches!(
                status,
                STATUS_INFO_LENGTH_MISMATCH | STATUS_BUFFER_TOO_SMALL | STATUS_BUFFER_OVERFLOW
            ) && ret_len > 0
                && (ret_len as usize) <= 131_072
            {
                byte_cap = (ret_len as usize).saturating_add(256);
                continue;
            }
            return None;
        }
        None
    }

    /// Fallback path via PEB `ReadProcessMemory` with exact full-read verification.
    fn query_command_line_peb(handle: HANDLE) -> Option<String> {
        let mut pbi: PROCESS_BASIC_INFORMATION = unsafe { zeroed() };
        let mut ret_len: u32 = 0;
        let status = unsafe {
            NtQueryInformationProcess(
                handle,
                ProcessBasicInformation,
                &mut pbi as *mut _ as *mut _,
                size_of::<PROCESS_BASIC_INFORMATION>() as u32,
                &mut ret_len,
            )
        };
        if status < 0 || pbi.PebBaseAddress.is_null() {
            return None;
        }

        let mut peb: PEB = unsafe { zeroed() };
        let mut read: usize = 0;
        let ok = unsafe {
            ReadProcessMemory(
                handle,
                pbi.PebBaseAddress as *const _,
                &mut peb as *mut _ as *mut _,
                size_of::<PEB>(),
                &mut read,
            )
        };
        if ok == 0 || read != size_of::<PEB>() || peb.ProcessParameters.is_null() {
            return None;
        }

        let mut params: RTL_USER_PROCESS_PARAMETERS = unsafe { zeroed() };
        read = 0;
        let ok = unsafe {
            ReadProcessMemory(
                handle,
                peb.ProcessParameters as *const _,
                &mut params as *mut _ as *mut _,
                size_of::<RTL_USER_PROCESS_PARAMETERS>(),
                &mut read,
            )
        };
        if ok == 0 || read != size_of::<RTL_USER_PROCESS_PARAMETERS>() {
            return None;
        }

        let byte_len = params.CommandLine.Length as usize;
        if byte_len == 0 || byte_len % 2 != 0 || params.CommandLine.Buffer.is_null() {
            return None;
        }
        let u16_len = byte_len / 2;
        let mut cmd_buf = vec![0u16; u16_len];
        read = 0;
        let ok = unsafe {
            ReadProcessMemory(
                handle,
                params.CommandLine.Buffer as *const _,
                cmd_buf.as_mut_ptr() as *mut _,
                byte_len,
                &mut read,
            )
        };
        if ok == 0 || read != byte_len {
            return None;
        }
        Some(String::from_utf16_lossy(&cmd_buf))
    }

    pub(crate) fn query_token_owner_sid(process_handle: HANDLE) -> Option<String> {
        let mut raw_token: HANDLE = null_mut();
        let ok = unsafe { OpenProcessToken(process_handle, TOKEN_QUERY, &mut raw_token) };
        if ok == 0 {
            return None;
        }
        let token = OwnedHandle::from_raw(raw_token)?;
        let mut needed: u32 = 0;
        unsafe {
            GetTokenInformation(token.raw(), TokenUser, null_mut(), 0, &mut needed);
        }
        if needed == 0 || needed > 65_536 || (needed as usize) < size_of::<TOKEN_USER>() {
            return None;
        }
        // Align to 8 bytes via Vec<u64> for TOKEN_USER (contains pointer/PSID).
        let word_count = ((needed as usize) + 7) / 8;
        let mut buf = vec![0u64; word_count];
        let mut returned: u32 = 0;
        let ok = unsafe {
            GetTokenInformation(
                token.raw(),
                TokenUser,
                buf.as_mut_ptr() as *mut _,
                (buf.len() * size_of::<u64>()) as u32,
                &mut returned,
            )
        };
        if ok == 0 || (returned as usize) < size_of::<TOKEN_USER>() {
            return None;
        }
        let token_user: TOKEN_USER = unsafe { std::ptr::read(buf.as_ptr() as *const TOKEN_USER) };
        let mut sid_ptr: *mut u16 = null_mut();
        let ok = unsafe { ConvertSidToStringSidW(token_user.User.Sid, &mut sid_ptr) };
        if ok == 0 || sid_ptr.is_null() {
            return None;
        }
        let sid_str = unsafe {
            let mut len = 0usize;
            while len < 1024 && *sid_ptr.add(len) != 0 {
                len += 1;
            }
            let slice = std::slice::from_raw_parts(sid_ptr, len);
            let s = String::from_utf16_lossy(slice);
            LocalFree(sid_ptr as *mut _);
            s
        };
        Some(sid_str)
    }

    pub(crate) fn current_user_sid() -> Option<String> {
        let current = unsafe { GetCurrentProcess() };
        query_token_owner_sid(current)
    }

    pub(crate) fn boot_time_unix_ms() -> i64 {
        let now_ms = chrono::Utc::now().timestamp_millis();
        let uptime_ms = unsafe { GetTickCount64() } as i64;
        now_ms.saturating_sub(uptime_ms)
    }

    pub(crate) fn inspect_process_by_pid(pid: u32) -> Option<ProcessInspectEntry> {
        let handle = OwnedHandle::from_raw(unsafe {
            OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid)
        })?;

        let executable = query_image_path(handle.raw());
        let created_ms = query_created_ms(handle.raw());
        let owner_sid = query_token_owner_sid(handle.raw());
        let command = query_command_line_nt(handle.raw()).or_else(|| {
            let vm_handle = OwnedHandle::from_raw(unsafe {
                OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_VM_READ, 0, pid)
            })?;
            query_command_line_peb(vm_handle.raw())
        });

        Some(ProcessInspectEntry {
            pid,
            executable,
            command,
            created_ms,
            owner_sid,
        })
    }

    pub(crate) fn try_list_tcp_listeners() -> Result<Vec<TcpListenerEntry>, String> {
        let mut out = Vec::new();
        collect_tcp4_listeners(&mut out)?;
        collect_tcp6_listeners(&mut out)?;
        Ok(out)
    }

    pub(crate) fn list_tcp_listeners() -> Vec<TcpListenerEntry> {
        let mut out = Vec::new();
        let _ = collect_tcp4_listeners(&mut out);
        let _ = collect_tcp6_listeners(&mut out);
        out
    }

    fn collect_tcp4_listeners(out: &mut Vec<TcpListenerEntry>) -> Result<(), String> {
        let mut size: u32 = 0;
        let rc = unsafe {
            GetExtendedTcpTable(
                null_mut(),
                &mut size,
                0,
                AF_INET as u32,
                TCP_TABLE_OWNER_PID_LISTENER,
                0,
            )
        };
        if rc != ERROR_INSUFFICIENT_BUFFER && rc != NO_ERROR {
            return Err(format!("GetExtendedTcpTable(AF_INET) probe failed: {rc}"));
        }
        if size == 0 {
            return Ok(());
        }
        let mut words = vec![0u32; ((size as usize).saturating_add(4096) + 3) / 4];
        for _ in 0..3 {
            let mut cap = (words.len() * size_of::<u32>()) as u32;
            let rc = unsafe {
                GetExtendedTcpTable(
                    words.as_mut_ptr() as *mut _,
                    &mut cap,
                    0,
                    AF_INET as u32,
                    TCP_TABLE_OWNER_PID_LISTENER,
                    0,
                )
            };
            if rc == NO_ERROR {
                let buf_bytes = words.len() * size_of::<u32>();
                let valid_bytes = (cap as usize).min(buf_bytes);
                let row_offset = offset_of!(MIB_TCPTABLE_OWNER_PID, table);
                if valid_bytes < row_offset {
                    return Ok(());
                }
                let count = unsafe { std::ptr::read(words.as_ptr()) } as usize;
                let max_count = (valid_bytes - row_offset) / size_of::<MIB_TCPROW_OWNER_PID>();
                if count > max_count {
                    return Err(format!(
                        "GetExtendedTcpTable(AF_INET) truncated: count={count} > max_count={max_count}"
                    ));
                }
                let safe_count = count;
                let base_bytes = unsafe { (words.as_ptr() as *const u8).add(row_offset) };
                for idx in 0..safe_count {
                    let row = unsafe {
                        read_unaligned(
                            base_bytes.add(idx * size_of::<MIB_TCPROW_OWNER_PID>())
                                as *const MIB_TCPROW_OWNER_PID,
                        )
                    };
                    let port = u16::from_be((row.dwLocalPort & 0xFFFF) as u16);
                    if port == 0 {
                        continue;
                    }
                    let addr = Ipv4Addr::from(row.dwLocalAddr.to_ne_bytes()).to_string();
                    out.push(TcpListenerEntry {
                        port,
                        address: addr,
                        pid: row.dwOwningPid,
                    });
                }
                return Ok(());
            }
            if rc == ERROR_INSUFFICIENT_BUFFER {
                let new_words = ((cap as usize).saturating_add(4096) + 3) / 4;
                words.resize(new_words, 0);
            } else {
                return Err(format!("GetExtendedTcpTable(AF_INET) failed: {rc}"));
            }
        }
        Err("GetExtendedTcpTable(AF_INET) buffer retries exhausted".to_string())
    }

    fn collect_tcp6_listeners(out: &mut Vec<TcpListenerEntry>) -> Result<(), String> {
        let mut size: u32 = 0;
        let rc = unsafe {
            GetExtendedTcpTable(
                null_mut(),
                &mut size,
                0,
                AF_INET6 as u32,
                TCP_TABLE_OWNER_PID_LISTENER,
                0,
            )
        };
        if rc != ERROR_INSUFFICIENT_BUFFER && rc != NO_ERROR {
            return Err(format!("GetExtendedTcpTable(AF_INET6) probe failed: {rc}"));
        }
        if size == 0 {
            return Ok(());
        }
        let mut words = vec![0u32; ((size as usize).saturating_add(4096) + 3) / 4];
        for _ in 0..3 {
            let mut cap = (words.len() * size_of::<u32>()) as u32;
            let rc = unsafe {
                GetExtendedTcpTable(
                    words.as_mut_ptr() as *mut _,
                    &mut cap,
                    0,
                    AF_INET6 as u32,
                    TCP_TABLE_OWNER_PID_LISTENER,
                    0,
                )
            };
            if rc == NO_ERROR {
                let buf_bytes = words.len() * size_of::<u32>();
                let valid_bytes = (cap as usize).min(buf_bytes);
                let row_offset = offset_of!(MIB_TCP6TABLE_OWNER_PID, table);
                if valid_bytes < row_offset {
                    return Ok(());
                }
                let count = unsafe { std::ptr::read(words.as_ptr()) } as usize;
                let max_count = (valid_bytes - row_offset) / size_of::<MIB_TCP6ROW_OWNER_PID>();
                if count > max_count {
                    return Err(format!(
                        "GetExtendedTcpTable(AF_INET6) truncated: count={count} > max_count={max_count}"
                    ));
                }
                let safe_count = count;
                let base_bytes = unsafe { (words.as_ptr() as *const u8).add(row_offset) };
                for idx in 0..safe_count {
                    let row = unsafe {
                        read_unaligned(
                            base_bytes.add(idx * size_of::<MIB_TCP6ROW_OWNER_PID>())
                                as *const MIB_TCP6ROW_OWNER_PID,
                        )
                    };
                    let port = u16::from_be((row.dwLocalPort & 0xFFFF) as u16);
                    if port == 0 {
                        continue;
                    }
                    let addr = Ipv6Addr::from(row.ucLocalAddr).to_string();
                    out.push(TcpListenerEntry {
                        port,
                        address: addr,
                        pid: row.dwOwningPid,
                    });
                }
                return Ok(());
            }
            if rc == ERROR_INSUFFICIENT_BUFFER {
                let new_words = ((cap as usize).saturating_add(4096) + 3) / 4;
                words.resize(new_words, 0);
            } else {
                return Err(format!("GetExtendedTcpTable(AF_INET6) failed: {rc}"));
            }
        }
        Err("GetExtendedTcpTable(AF_INET6) buffer retries exhausted".to_string())
    }

    pub(crate) fn discover_matching_processes(expected: &Path) -> Result<Vec<DiscoveredProcess>, String> {
        let exe_name = expected
            .file_name()
            .and_then(|s| s.to_str())
            .ok_or_else(|| "invalid executable_path".to_string())?
            .to_lowercase();
        let expected_norm = normalize_win_path(&expected.to_string_lossy());
        let host_norm = derive_host_executable(expected)
            .map(|p| normalize_win_path(&p.to_string_lossy()));

        let snap = OwnedHandle::from_raw(unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) })
            .ok_or_else(|| "CreateToolhelp32Snapshot failed".to_string())?;

        let mut candidates: Vec<(u32, u32)> = Vec::new();
        let mut entry: PROCESSENTRY32W = unsafe { zeroed() };
        entry.dwSize = size_of::<PROCESSENTRY32W>() as u32;
        if unsafe { Process32FirstW(snap.raw(), &mut entry) } != 0 {
            loop {
                let name = utf16_z_to_string(&entry.szExeFile).to_lowercase();
                if name == exe_name {
                    candidates.push((entry.th32ProcessID, entry.th32ParentProcessID));
                }
                if unsafe { Process32NextW(snap.raw(), &mut entry) } == 0 {
                    break;
                }
            }
        }
        drop(snap);

        if candidates.is_empty() {
            return Ok(Vec::new());
        }

        let mut ports_by_pid: HashMap<u32, BTreeSet<u16>> = HashMap::new();
        for listener in list_tcp_listeners() {
            ports_by_pid
                .entry(listener.pid)
                .or_default()
                .insert(listener.port);
        }

        let mut results = Vec::new();
        for (pid, ppid) in candidates {
            let Some(info) = inspect_process_by_pid(pid) else {
                continue;
            };
            let Some(ref actual_exe) = info.executable else {
                continue;
            };
            if normalize_win_path(actual_exe) != expected_norm {
                continue;
            }
            let csrf = info.command.as_deref().and_then(extract_csrf_token);
            let ports: Vec<u16> = ports_by_pid
                .get(&pid)
                .map(|s| s.iter().copied().collect())
                .unwrap_or_default();

            let mut host_pid: Option<u32> = None;
            let mut host_ports: Vec<u16> = Vec::new();
            if let Some(ref expected_host) = host_norm {
                if ppid > 0 {
                    if let Some(parent_handle) = OwnedHandle::from_raw(unsafe {
                        OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, ppid)
                    }) {
                        if let Some(parent_exe) = query_image_path(parent_handle.raw()) {
                            if normalize_win_path(&parent_exe) == *expected_host {
                                host_pid = Some(ppid);
                                host_ports = ports_by_pid
                                    .get(&ppid)
                                    .map(|s| s.iter().copied().collect())
                                    .unwrap_or_default();
                            }
                        }
                    }
                }
            }

            results.push(DiscoveredProcess {
                pid,
                csrf,
                created_ms: info.created_ms,
                ports,
                host_pid,
                host_ports,
            });
        }

        Ok(results)
    }
}

pub async fn run(args: DiscoverAgArgs) -> i32 {
    #[cfg(windows)]
    {
        match win32::discover_matching_processes(&args.executable_path) {
            Ok(items) => match serde_json::to_string(&items) {
                Ok(json) => {
                    println!("{json}");
                    0
                }
                Err(err) => {
                    eprintln!("discover-ag serialize error: {err}");
                    1
                }
            },
            Err(err) => {
                eprintln!("discover-ag error: {err}");
                1
            }
        }
    }
    #[cfg(not(windows))]
    {
        let _ = args;
        eprintln!("discover-ag is only supported on Windows");
        1
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_windows_paths_case_insensitively() {
        assert_eq!(
            normalize_win_path(r"C:/Users/Alice/AppData\Local\Programs\Antigravity\resources\bin\language_server.exe"),
            r"c:\users\alice\appdata\local\programs\antigravity\resources\bin\language_server.exe"
        );
        assert_eq!(
            normalize_win_path(r"\\?\C:\Foo\Bar\..\Baz\app.exe"),
            r"c:\foo\baz\app.exe"
        );
        assert_eq!(
            normalize_win_path(r"\\?\UNC\Server\Share\Dir\app.exe"),
            r"\\server\share\dir\app.exe"
        );
    }

    #[test]
    fn derives_host_executable_three_levels_up() {
        let ls = Path::new(r"C:\App\Programs\Antigravity\resources\bin\language_server.exe");
        let host = derive_host_executable(ls).unwrap();
        assert_eq!(
            normalize_win_path(&host.to_string_lossy()),
            r"c:\app\programs\antigravity\antigravity.exe"
        );
    }

    #[test]
    fn extracts_csrf_token_forms() {
        assert_eq!(
            extract_csrf_token(r#"ls.exe --csrf_token=abc-123_XY --port 80"#).as_deref(),
            Some("abc-123_XY")
        );
        assert_eq!(
            extract_csrf_token(r#"ls.exe --csrf_token "tok_999" --other 1"#).as_deref(),
            Some("tok_999")
        );
        assert_eq!(extract_csrf_token(r#"ls.exe --csrf_token "" --other 1"#), None);
        assert_eq!(extract_csrf_token(r#"ls.exe --port 80"#), None);
    }

    #[test]
    fn converts_filetime_to_unix_ms_accurately() {
        let epoch: u64 = 116_444_736_000_000_000;
        assert_eq!(filetime_to_unix_ms(epoch as u32, (epoch >> 32) as u32), Some(0));
        let t = epoch + 12_500_000;
        assert_eq!(filetime_to_unix_ms(t as u32, (t >> 32) as u32), Some(1250));
    }
}
