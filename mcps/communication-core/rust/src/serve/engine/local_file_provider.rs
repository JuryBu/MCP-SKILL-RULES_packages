use std::collections::BTreeSet;
use std::fs::{self, File, Metadata, OpenOptions};
use std::io::{self, BufReader, Read, Seek, SeekFrom};
use std::path::{Component, Path, PathBuf};
use std::time::UNIX_EPOCH;

use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use super::auth::{
    expand_local_path_shortcuts, has_control_chars, is_remote_or_network_drive,
    is_reparse_or_symlink_meta, is_sensitive_path, sha256_hex,
};
use super::errors::EngineError;
use crate::serve::store::{EventInput, EventTime, MAX_EVENT_PAYLOAD_BYTES as MAX_PAYLOAD};

const MAX_READ: usize = 512 * 1024;
const MAX_LINE: usize = 32 * 1024;
const MAX_JSON: usize = 1024 * 1024;
const MAX_OVERSIZED_JSON: u64 = 16 * 1024 * 1024;
const OVERSIZED_STATIC_SIGNATURE_MIN_AGE_NS: u128 = 2_000_000_000;
const MAX_EVENTS: usize = 200;
const MAX_DIRECTORY: usize = 2000;
const ANCHOR: usize = 128;

#[derive(Debug, Default)]
pub struct LocalFilePoll {
    pub events: Vec<EventInput>,
    pub next_cursor: Value,
    pub skipped_lines: usize,
    pub has_more: bool,
}

struct Source<'source> {
    path: PathBuf,
    format: &'source str,
    topic: Option<&'source str>,
}

impl<'source> Source<'source> {
    fn parse(input: &'source Value) -> Result<Self, EngineError> {
        let fields = input
            .as_object()
            .ok_or_else(|| invalid("local_file.source 须为对象"))?;
        if fields.keys().any(|key| {
            !matches!(
                key.as_str(),
                "path" | "format" | "encoding" | "topic" | "max_triggers"
            )
        }) {
            return Err(invalid(
                "local_file.source 只支持 path、format、encoding、topic 和 max_triggers",
            ));
        }
        let path = input["path"]
            .as_str()
            .ok_or_else(|| invalid("请填写 local_file.source.path"))?;
        let format = match fields.get("format") {
            None => "modified",
            Some(Value::String(name))
                if matches!(
                    name.as_str(),
                    "modified" | "jsonl" | "json" | "text_lines" | "dir_new_files"
                ) =>
            {
                name
            }
            _ => {
                return Err(invalid(
                    "source.format 请选择 modified、jsonl、json、text_lines 或 dir_new_files",
                ))
            }
        };
        if let Some(enc) = fields.get("encoding") {
            if !enc.as_str().is_some_and(|name| {
                name.eq_ignore_ascii_case("utf8") || name.eq_ignore_ascii_case("utf-8")
            }) {
                return Err(invalid("source.encoding 仅支持 UTF-8"));
            }
        }
        let topic = match fields.get("topic") {
            None | Some(Value::Null) => None,
            Some(Value::String(name)) if name.is_empty() => None,
            Some(Value::String(name)) if valid_label(name.trim(), 128) => Some(name.trim()),
            _ => return Err(invalid("source.topic 请用非空短文本，最多 128 字节")),
        };
        Ok(Self {
            path: expand_path(path)?,
            format,
            topic,
        })
    }

    fn topic(&self) -> String {
        self.topic
            .map(str::to_owned)
            .unwrap_or_else(|| format!("local_file.{}", self.format))
    }

    fn rotated_log(&self) -> Option<PathBuf> {
        (self.format == "jsonl" && self.path.extension()?.eq_ignore_ascii_case("jsonl"))
            .then(|| self.path.with_extension("1.jsonl"))
    }
}

fn invalid(message: &'static str) -> EngineError {
    EngineError::invalid_input(message)
}

fn unsafe_path() -> EngineError {
    EngineError::forbidden(
        "只能监听本机常规文件或目录，不能使用设备、网络路径或链接；请选实际本地路径",
    )
    .with_reason_code("symlink_not_allowed")
}

fn sensitive() -> EngineError {
    EngineError::forbidden("不能监听凭据、数据库或私有配置，请改用不含敏感内容的事件文件")
        .with_reason_code("sensitive_path_blocked")
}

fn io_failure(err: io::Error) -> EngineError {
    if matches!(
        err.kind(),
        io::ErrorKind::WouldBlock | io::ErrorKind::Interrupted
    ) || (cfg!(windows) && matches!(err.raw_os_error(), Some(32 | 33)))
    {
        EngineError::new("file_locked", "文件正被占用，本次没有推进读取位置")
    } else {
        EngineError::new(
            "file_read_failed",
            "无法读取事件文件，请检查文件类型及本机读取权限",
        )
    }
}

fn valid_label(text: &str, limit: usize) -> bool {
    !text.trim().is_empty() && text.len() <= limit && !has_control_chars(text)
}

fn expand_path(raw: &str) -> Result<PathBuf, EngineError> {
    if !valid_label(raw, 4096) || raw.trim() != raw {
        return Err(invalid(
            "source.path 请填写本地路径，不含首尾空白或控制字符",
        ));
    }
    let expanded = expand_local_path_shortcuts(raw);
    if expanded.starts_with(r"\\")
        || expanded.starts_with("//")
        || expanded.starts_with(r"\/")
        || expanded.starts_with(r"/\")
    {
        return Err(network_path());
    }
    let path = PathBuf::from(expanded);
    if !path.is_absolute() {
        return Err(invalid(
            "source.path 必须是本地绝对路径，或以 ~/、%USERPROFILE%、%TEMP%、%TMP% 开头",
        ));
    }
    Ok(path)
}

fn network_path() -> EngineError {
    EngineError::forbidden("不能监听网络共享、映射盘或设备，请改用本地普通文件")
        .with_reason_code("unc_or_device_path_blocked")
}

fn check_component(name: &std::ffi::OsStr) -> Result<(), EngineError> {
    let name = name.to_str().ok_or_else(unsafe_path)?;
    let base = name
        .split('.')
        .next()
        .unwrap_or("")
        .trim_end()
        .to_ascii_uppercase();
    if name.contains(':')
        || has_control_chars(name)
        || name.ends_with([' ', '.'])
        || matches!(
            base.as_str(),
            "CON" | "NUL" | "PRN" | "AUX" | "CONIN$" | "CONOUT$"
        )
        || base
            .strip_prefix("LPT")
            .or_else(|| base.strip_prefix("COM"))
            .is_some_and(|tail| {
                tail.len() == 1 && tail.as_bytes()[0].is_ascii_digit()
                    || matches!(tail, "¹" | "²" | "³")
            })
    {
        return Err(unsafe_path());
    }
    if is_sensitive_path(Path::new(name)) {
        return Err(sensitive());
    }
    Ok(())
}

fn validate_resolved(
    path: &Path,
    roots: &[PathBuf],
    blocked_roots: &[PathBuf],
) -> Result<(), EngineError> {
    if is_remote_or_network_drive(path) {
        return Err(network_path());
    }
    for part in path.components() {
        match part {
            Component::Normal(name) => check_component(name)?,
            Component::ParentDir => return Err(unsafe_path()),
            _ => {}
        }
    }
    if is_sensitive_path(path) {
        return Err(sensitive());
    }
    let norm_for_prefix = |p: &Path| -> String {
        let s = p.to_string_lossy();
        let stripped = s.strip_prefix(r"\\?\").unwrap_or(&s);
        #[cfg(windows)]
        {
            stripped.replace('/', "\\").to_ascii_lowercase()
        }
        #[cfg(not(windows))]
        {
            stripped.to_string()
        }
    };
    let path_norm = norm_for_prefix(path);
    for blocked in blocked_roots {
        let resolved_blocked = fs::canonicalize(blocked).ok().or_else(|| {
            let parent = blocked.parent()?;
            let name = blocked.file_name()?;
            fs::canonicalize(parent).ok().map(|p| p.join(name))
        });
        let blocked_norm = norm_for_prefix(resolved_blocked.as_deref().unwrap_or(blocked));
        let sep = if cfg!(windows) { '\\' } else { '/' };
        let hit = path_norm == blocked_norm
            || path_norm
                .strip_prefix(&blocked_norm)
                .is_some_and(|rest| rest.starts_with(sep));
        if hit {
            return Err(
                EngineError::forbidden("不允许监听交流核心内部状态或交流板私有存储目录")
                    .with_reason_code("private_storage_blocked"),
            );
        }
    }
    if !roots.is_empty()
        && !roots
            .iter()
            .any(|root| fs::canonicalize(root).is_ok_and(|allowed| path.starts_with(allowed)))
    {
        return Err(EngineError::forbidden(
            "此部署限定了文件监听范围，请在允许的工作目录内选择普通事件文件",
        )
        .with_reason_code("path_not_in_allowed_roots"));
    }
    Ok(())
}

fn inspect(
    path: &Path,
    roots: &[PathBuf],
    blocked_roots: &[PathBuf],
) -> Result<Option<PathBuf>, EngineError> {
    if is_remote_or_network_drive(path) {
        return Err(network_path());
    }
    let mut current = PathBuf::new();
    let mut resolved: Option<PathBuf> = None;
    for part in path.components() {
        current.push(part.as_os_str());
        match part {
            Component::ParentDir => return Err(unsafe_path()),
            Component::Normal(name) => check_component(name)?,
            _ => continue,
        }
        if let Some(ref mut missing) = resolved {
            missing.push(part.as_os_str());
            continue;
        }
        match fs::symlink_metadata(&current) {
            Ok(meta) if is_reparse_or_symlink_meta(&meta) || !(meta.is_dir() || meta.is_file()) => {
                return Err(unsafe_path())
            }
            Ok(_) => {}
            Err(err) if err.kind() == io::ErrorKind::NotFound => {
                let parent = current.parent().ok_or_else(unsafe_path)?;
                resolved = Some(fs::canonicalize(parent).map_err(io_failure)?.join(part));
            }
            Err(err) => return Err(io_failure(err)),
        }
    }
    if let Some(missing) = resolved {
        validate_resolved(&missing, roots, blocked_roots)?;
        return Ok(None);
    }
    let canonical = fs::canonicalize(path).map_err(io_failure)?;
    validate_resolved(&canonical, roots, blocked_roots)?;
    Ok(Some(canonical))
}

#[cfg(windows)]
mod windows {
    use super::*;
    use std::ffi::{c_void, OsString};
    use std::os::windows::ffi::OsStringExt;
    use std::os::windows::io::AsRawHandle;

    #[repr(C)]
    struct FileInfo {
        attributes: u32,
        creation: [u32; 2],
        accessed: [u32; 2],
        written: [u32; 2],
        volume: u32,
        size_high: u32,
        size_low: u32,
        links: u32,
        index_high: u32,
        index_low: u32,
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn GetFileInformationByHandle(handle: *mut c_void, info: *mut FileInfo) -> i32;
        fn GetFinalPathNameByHandleW(
            handle: *mut c_void,
            name: *mut u16,
            size: u32,
            flags: u32,
        ) -> u32;
    }

    pub(super) fn identity(
        file: &File,
        expected: &Path,
        meta: &Metadata,
    ) -> Result<String, EngineError> {
        let handle = file.as_raw_handle();
        let mut info = std::mem::MaybeUninit::<FileInfo>::uninit();
        if unsafe { GetFileInformationByHandle(handle, info.as_mut_ptr()) } == 0 {
            return Err(io_failure(io::Error::last_os_error()));
        }
        let info = unsafe { info.assume_init() };
        if meta.is_file() && info.links != 1 {
            return Err(unsafe_path());
        }
        let mut buffer = vec![0u16; expected.as_os_str().len() + 1];
        let length = unsafe {
            GetFinalPathNameByHandleW(handle, buffer.as_mut_ptr(), buffer.len() as u32, 0)
        } as usize;
        if length == 0
            || length >= buffer.len()
            || PathBuf::from(OsString::from_wide(&buffer[..length])) != expected
        {
            return Err(unsafe_path());
        }
        Ok(format!(
            "{:x}-{:x}-{:x}-{:x}-{:x}",
            info.volume, info.index_high, info.index_low, info.creation[1], info.creation[0]
        ))
    }
}

struct Opened {
    file: File,
    id: String,
    size: u64,
    mtime_ns: u128,
}

impl Opened {
    fn open(
        path: &Path,
        roots: &[PathBuf],
        blocked_roots: &[PathBuf],
        directory: bool,
    ) -> Result<Option<Self>, EngineError> {
        let Some(canonical) = inspect(path, roots, blocked_roots)? else {
            return Ok(None);
        };
        let mut options = OpenOptions::new();
        options.read(true);
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            options.custom_flags(0x00200000 | 0x02000000);
            if directory {
                options.share_mode(3);
            }
        }
        let file = match options.open(&canonical) {
            Ok(file) => file,
            Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(err) => return Err(io_failure(err)),
        };
        let meta = file.metadata().map_err(io_failure)?;
        if is_reparse_or_symlink_meta(&meta) {
            return Err(unsafe_path());
        }
        if !(if directory {
            meta.is_dir()
        } else {
            meta.is_file()
        }) {
            return Err(invalid(
                "source.format 与实际类型不符，监控目录请用 dir_new_files",
            ));
        }
        #[cfg(windows)]
        let id = windows::identity(&file, &canonical, &meta)?;
        #[cfg(unix)]
        let id = {
            use std::os::unix::fs::MetadataExt;
            let current = fs::symlink_metadata(&canonical).map_err(io_failure)?;
            if (meta.is_file() && meta.nlink() != 1)
                || current.dev() != meta.dev()
                || current.ino() != meta.ino()
            {
                return Err(unsafe_path());
            }
            format!("{}-{}", meta.dev(), meta.ino())
        };
        #[cfg(not(any(windows, unix)))]
        let id = return Err(unsafe_path());
        if inspect(path, roots, blocked_roots)?.as_ref() != Some(&canonical) {
            return Err(unsafe_path());
        }
        let mtime_ns = meta
            .modified()
            .map_err(io_failure)?
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        Ok(Some(Self {
            file,
            id,
            size: meta.len(),
            mtime_ns,
        }))
    }

    fn signature(&self) -> String {
        format!("{}:{}:{}", self.id, self.size, self.mtime_ns)
    }

    fn read_at(&mut self, offset: u64, bytes: usize) -> Result<Vec<u8>, EngineError> {
        self.file
            .seek(SeekFrom::Start(offset))
            .map_err(io_failure)?;
        let mut bytes = vec![0; bytes];
        self.file.read_exact(&mut bytes).map_err(io_failure)?;
        Ok(bytes)
    }

    fn anchor(&mut self, offset: u64) -> Result<String, EngineError> {
        let start = offset.saturating_sub(ANCHOR as u64);
        Ok(sha256_hex(&self.read_at(start, (offset - start) as usize)?))
    }

    fn verify_consumed(&mut self, offset: u64, consumed: &[u8]) -> Result<String, EngineError> {
        let next = offset + consumed.len() as u64;
        let start = next.saturating_sub(ANCHOR as u64);
        let bytes = self.read_at(start, (next - start) as usize)?;
        if !bytes.ends_with(&consumed[consumed.len().saturating_sub(ANCHOR)..]) {
            return Err(EngineError::new(
                "file_changed",
                "读取时文件已改写，保留原读取位置，下轮重新检查",
            ));
        }
        Ok(sha256_hex(&bytes))
    }
}

fn generation(cursor: &Value) -> u64 {
    cursor["generation"].as_u64().unwrap_or(0)
}

fn plain_event(id: String, topic: String, payload: Value, now_ms: i64) -> EventInput {
    EventInput {
        external_event_id: id,
        topic,
        title: "本地文件有更新".to_owned(),
        summary: String::new(),
        payload,
        trace_id: None,
        hop_count: 0,
        occurred_at: Some(EventTime::UnixMillis(now_ms)),
    }
}

fn field_text<'data>(data: &'data Value, key: &str, limit: usize) -> Option<&'data str> {
    data.get(key)?
        .as_str()
        .filter(|value| valid_label(value, limit) && value.trim() == *value)
}

fn json_event(
    source: &Source<'_>,
    row: Value,
    fallback_id: String,
    now_ms: i64,
) -> Option<EventInput> {
    let mut event = plain_event(fallback_id, source.topic(), Value::Null, now_ms);
    let sandbox = row["schemaVersion"].as_u64() == Some(1)
        && field_text(&row, "eventType", 128).is_some_and(|name| name.starts_with("run."))
        && row["payload"].is_object()
        && field_text(&row["payload"], "runId", 256).is_some()
        && field_text(&row["payload"], "state", 64).is_some();
    let devin =
        row["topic"] == "devin_pool.job" && row["job_id"].is_string() && row["status"].is_string();
    if sandbox || devin {
        if let Some(topic) = field_text(&row, "topic", 256) {
            event.topic = source.topic.unwrap_or(topic).to_owned();
        }
        if let Some(time) = field_text(&row, if sandbox { "occurredAt" } else { "ts" }, 64)
            .and_then(|value| chrono::DateTime::parse_from_rfc3339(value).ok())
        {
            event.occurred_at = Some(EventTime::UnixMillis(time.timestamp_millis()));
        }
    }
    let state = if sandbox {
        let id = field_text(&row, "eventId", 512)?;
        if id.starts_with("internal:") {
            return None;
        }
        event.external_event_id = id.to_owned();
        event.trace_id = field_text(&row, "traceId", 256).map(str::to_owned);
        event.payload = row["payload"].clone();
        event.title = "Sandbox 任务状态更新".to_owned();
        field_text(&event.payload, "state", 64)
    } else {
        if let Some(explicit_id) = field_text(&row, "event_id", 512)
            .or_else(|| field_text(&row, "eventId", 512))
            .filter(|id| !id.starts_with("internal:"))
        {
            event.external_event_id = explicit_id.to_owned();
        }
        event.payload = if row.is_object() {
            row
        } else {
            json!({"value":row})
        };
        if devin {
            let map = event.payload.as_object_mut()?;
            map.remove("summary");
            map.remove("out");
            event.title = "Devin 任务状态更新".to_owned();
            field_text(&event.payload, "status", 64)
        } else {
            None
        }
    };
    if let Some(status) = state.filter(|name| {
        name.bytes()
            .all(|ch| ch.is_ascii_alphanumeric() || ch == b'_')
    }) {
        event.summary = format!("状态：{status}");
    }
    Some(event)
}

fn line_event(
    source: &Source<'_>,
    bytes: &[u8],
    epoch: u64,
    start: u64,
    now_ms: i64,
) -> Option<EventInput> {
    let text = std::str::from_utf8(bytes.strip_suffix(b"\r").unwrap_or(bytes))
        .ok()?
        .trim_start_matches('\u{feff}');
    let id = format!("{}:g{epoch}:{start}", source.format);
    if source.format == "jsonl" {
        let event = json_event(source, serde_json::from_str(text).ok()?, id, now_ms)?;
        return (serde_json::to_vec(&event.payload).ok()?.len() <= MAX_PAYLOAD).then_some(event);
    }
    let payload = json!({"line":text, "text":text.trim(), "offset":start, "generation":epoch, "path":source.path});
    if serde_json::to_vec(&payload).ok()?.len() > MAX_PAYLOAD {
        return None;
    }
    Some(plain_event(id, source.topic(), payload, now_ms))
}

fn seed_lines(opened: &mut Opened) -> Result<Value, EngineError> {
    let end = opened.size;
    let partial = end > 0 && opened.read_at(end - 1, 1)?[0] != b'\n';
    Ok(json!({"file_id":opened.id,"offset":end,"generation":1,
        "anchor":opened.anchor(end)?,"discard_tail":partial}))
}

fn read_lines(
    source: &Source<'_>,
    opened: &mut Opened,
    cursor: &Value,
    now_ms: i64,
    limit: usize,
) -> Result<LocalFilePoll, EngineError> {
    let old_offset = cursor["offset"].as_u64().unwrap_or(0);
    let continued = cursor["file_id"] == opened.id
        && old_offset <= opened.size
        && cursor["anchor"] == opened.anchor(old_offset)?;
    let epoch = if continued {
        generation(cursor)
    } else {
        generation(cursor).saturating_add(1)
    };
    let offset = if continued { old_offset } else { 0 };
    let mut discarding = continued && cursor["discard_tail"].as_bool().unwrap_or(false);
    let count = (opened.size - offset).min(MAX_READ as u64) as usize;
    let bytes = opened.read_at(offset, count)?;
    let mut result = LocalFilePoll::default();
    let mut start = 0;
    while start < bytes.len() && result.events.len() < limit {
        let rest = &bytes[start..];
        let Some(index) = rest.iter().position(|byte| *byte == b'\n') else {
            if discarding || rest.len() > MAX_LINE {
                if !discarding {
                    result.skipped_lines += 1;
                }
                discarding = true;
                start = count;
            }
            break;
        };
        let line = &rest[..index];
        if discarding {
            discarding = false;
        } else if line.len() > MAX_LINE {
            result.skipped_lines += 1;
        } else if !line.iter().all(u8::is_ascii_whitespace) {
            match line_event(source, line, epoch, offset + start as u64, now_ms) {
                Some(event) => result.events.push(event),
                None => result.skipped_lines += 1,
            }
        }
        start += index + 1;
    }
    let next = offset + start as u64;
    let anchor = opened.verify_consumed(offset, &bytes[..start])?;
    if continued && cursor["anchor"] != opened.anchor(old_offset)? {
        return Err(EngineError::new(
            "file_changed",
            "读取时文件已改写，保留原读取位置，下轮重新检查",
        ));
    }
    result.has_more = offset + (count as u64) < opened.size || bytes[start..].contains(&b'\n');
    let skipped = cursor["skipped_lines_total"]
        .as_u64()
        .unwrap_or(0)
        .saturating_add(result.skipped_lines as u64);
    result.next_cursor = json!({"file_id":opened.id, "generation":epoch,"offset":next,"anchor":anchor,
        "discard_tail":discarding,"partial_bytes":count-start,"skipped_lines_total":skipped});
    Ok(result)
}

pub(super) enum JsonMatchPayload {
    Stored,
    Full(Value),
    MetadataOnly,
}

fn compact_json_payload(payload: &Value, bytes: usize) -> Result<Value, EngineError> {
    const PRIORITY: &[&str] = &[
        "state",
        "status",
        "done",
        "ok",
        "success",
        "progress",
        "result",
        "exit_code",
        "exitCode",
        "slot",
        "errorCode",
        "runId",
        "run_id",
        "job_id",
        "jobId",
        "event_id",
        "eventId",
        "id",
        "topic",
    ];
    let fields = payload.as_object().ok_or_else(incomplete_json)?;
    let mut shape = serde_json::Map::new();
    for (name, value) in fields {
        if shape.len() == 16 {
            break;
        }
        if !valid_label(name, 96) {
            continue;
        }
        let info = match value {
            Value::Object(map) => json!({"type":"object","keys":map.len()}),
            Value::Array(items) => json!({"type":"array","items":items.len()}),
            Value::String(text) if text.len() > 512 => json!({"type":"string","bytes":text.len()}),
            _ => continue,
        };
        shape.insert(name.clone(), info);
    }
    let mut summary = json!({
        "_payload_truncated": true,
        "_original_bytes": bytes,
        "_field_count": fields.len(),
        "_structure": shape
    });
    let encoded_len = |value: &Value| {
        serde_json::to_vec(value)
            .map(|data| data.len())
            .map_err(|_| incomplete_json())
    };
    let mut remaining = MAX_PAYLOAD.saturating_sub(encoded_len(&summary)?);
    for name in PRIORITY
        .iter()
        .copied()
        .chain(fields.keys().map(String::as_str))
    {
        if remaining < 5 {
            break;
        }
        if !valid_label(name, 128) || summary.get(name).is_some() {
            continue;
        }
        let Some(value) = fields.get(name) else {
            continue;
        };
        if value.is_object() || value.is_array() || value.as_str().is_some_and(|v| v.len() > 512) {
            continue;
        }
        let cost = encoded_len(&json!(name))? + encoded_len(value)? + 2;
        if cost <= remaining && cost <= 1024 {
            summary[name] = value.clone();
            remaining -= cost;
        }
    }
    Ok(summary)
}

fn incomplete_json() -> EngineError {
    EngineError::new(
        "file_json_incomplete",
        "JSON 尚未写完整或格式有误，保留原读取位置，写完后将重新检查",
    )
}

fn json_too_large() -> EngineError {
    EngineError::new(
        "file_too_large",
        "JSON 文件超过 16 MiB 流式校验上限，已跳过读取并进入退避；请缩小文件或改用 format=\"modified\"",
    )
}

struct SnapshotStream<'file> {
    input: io::Take<&'file mut File>,
    digest: Sha256,
    utf8: Vec<u8>,
}

fn validated_unicode_prefix(bytes: &[u8]) -> io::Result<usize> {
    let mut rest = bytes;
    while let Some(offset) = rest.iter().position(|byte| *byte == b'\\') {
        rest = &rest[offset..];
        if rest.len() < 2 || (rest[1] == b'u' && rest.len() < 6) {
            return Ok(bytes.len() - rest.len());
        }
        if !rest.starts_with(br"\u") {
            rest = &rest[2..];
            continue;
        }
        let surrogate = |escape: &[u8]| {
            escape.starts_with(br"\u") && matches!(escape[2], b'd' | b'D')
        };
        if surrogate(rest) && matches!(rest[3], b'8' | b'9' | b'a' | b'A' | b'b' | b'B') {
            if rest.len() < 12 {
                return Ok(bytes.len() - rest.len());
            }
            if !surrogate(&rest[6..]) || !matches!(rest[9], b'c'..=b'f' | b'C'..=b'F') {
                return Err(io::ErrorKind::InvalidData.into());
            }
            rest = &rest[12..];
        } else if surrogate(rest) && matches!(rest[3], b'c'..=b'f' | b'C'..=b'F') {
            return Err(io::ErrorKind::InvalidData.into());
        } else {
            rest = &rest[6..];
        }
    }
    Ok(bytes.len())
}

impl Read for SnapshotStream<'_> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        let count = self.input.read(buf)?;
        let chunk = &buf[..count];
        self.utf8.extend_from_slice(chunk);
        let valid = match std::str::from_utf8(&self.utf8) {
            Ok(_) => self.utf8.len(),
            Err(err) if err.error_len().is_none() => err.valid_up_to(),
            Err(_) => return Err(io::ErrorKind::InvalidData.into()),
        };
        let consumed = validated_unicode_prefix(&self.utf8[..valid])?;
        self.utf8.drain(..consumed);
        if count == 0 && !self.utf8.is_empty() {
            return Err(io::ErrorKind::InvalidData.into());
        }
        self.digest.update(chunk);
        Ok(count)
    }
}

fn oversized_json_hash(opened: &mut Opened) -> Result<String, EngineError> {
    opened.file.seek(SeekFrom::Start(0)).map_err(io_failure)?;
    let mut stream = SnapshotStream {
        input: (&mut opened.file).take(opened.size),
        digest: Sha256::new(),
        utf8: Vec::new(),
    };
    let mut header = [0u8; 3];
    let mut header_len = 0usize;
    while header_len < header.len() {
        let count = stream.read(&mut header[header_len..]).map_err(|err| {
            if err.kind() == io::ErrorKind::InvalidData {
                incomplete_json()
            } else {
                io_failure(err)
            }
        })?;
        if count == 0 {
            break;
        }
        header_len += count;
    }
    let prefix: &[u8] = if header_len == 3 && header == *b"\xef\xbb\xbf" {
        &[]
    } else {
        &header[..header_len]
    };
    let reader = BufReader::with_capacity(64 * 1024, io::Cursor::new(prefix).chain(&mut stream));
    serde_json::from_reader::<_, serde::de::IgnoredAny>(reader).map_err(|err| {
        match err.io_error_kind() {
            None | Some(io::ErrorKind::InvalidData) => incomplete_json(),
            Some(kind) => io_failure(kind.into()),
        }
    })?;
    if stream.input.limit() != 0 {
        return Err(incomplete_json());
    }
    Ok(hex::encode(stream.digest.finalize()))
}

fn read_json(
    source: &Source<'_>,
    opened: &mut Opened,
    cursor: &Value,
    now_ms: i64,
    seed: bool,
    matching: &mut JsonMatchPayload,
) -> Result<LocalFilePoll, EngineError> {
    let mut raw = Vec::new();
    let oversized = opened.size > MAX_JSON as u64;
    if oversized && opened.size > MAX_OVERSIZED_JSON {
        return Err(json_too_large());
    }
    let signature = oversized.then(|| opened.signature());
    if let Some(sig) = signature.as_deref() {
        let now_ns = std::time::SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        let settled = now_ns.saturating_sub(opened.mtime_ns) >= OVERSIZED_STATIC_SIGNATURE_MIN_AGE_NS;
        if !seed
            && settled
            && cursor["signature"].as_str() == Some(sig)
            && cursor["content_hash"].is_string()
        {
            return Ok(LocalFilePoll {
                next_cursor: cursor.clone(),
                ..Default::default()
            });
        }
    }
    let hash = if oversized {
        oversized_json_hash(opened)?
    } else {
        raw = opened.read_at(0, opened.size as usize)?;
        sha256_hex(&raw)
    };
    let after = opened.file.metadata().map_err(io_failure)?;
    let modified = after
        .modified()
        .map_err(io_failure)?
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    if after.len() != opened.size || modified != opened.mtime_ns {
        return Err(EngineError::new(
            "file_changed",
            "读取时文件已改写，保留原读取位置",
        ));
    }
    let old = cursor["content_hash"] == hash;
    let epoch = generation(cursor).saturating_add(u64::from(!old));
    let next_cursor = match signature {
        Some(sig) => json!({"generation":epoch,"content_hash":hash,"signature":sig}),
        None => json!({"generation":epoch,"content_hash":hash}),
    };
    let mut result = LocalFilePoll {
        next_cursor,
        ..Default::default()
    };
    if old || (seed && oversized) {
        return Ok(result);
    }
    let id = format!("json:g{epoch}:{}", &hash[..16]);
    if oversized {
        let mut event = plain_event(
            id,
            source.topic(),
            json!({"_metadata_only":true,"_payload_truncated":true,"_original_bytes":opened.size,
                "bytes":opened.size,"sha256":hash}),
            now_ms,
        );
        event.summary = "JSON 文件超过 1 MiB，仅记录大小与内容摘要，未解析业务字段".to_owned();
        *matching = JsonMatchPayload::MetadataOnly;
        result.events.push(event);
        return Ok(result);
    }
    let row = serde_json::from_slice(raw.strip_prefix(b"\xef\xbb\xbf").unwrap_or(&raw))
        .map_err(|_| incomplete_json())?;
    if seed {
        return Ok(result);
    }
    let mut event = json_event(source, row, id, now_ms)
        .ok_or_else(|| invalid("JSON 事件标识无效，请检查事件格式"))?;
    let bytes = serde_json::to_vec(&event.payload)
        .map_err(|_| incomplete_json())?
        .len();
    if bytes > MAX_PAYLOAD {
        let summary = compact_json_payload(&event.payload, bytes)?;
        *matching = JsonMatchPayload::Full(std::mem::replace(&mut event.payload, summary));
    }
    result.events.push(event);
    Ok(result)
}

fn read_modified(
    source: &Source<'_>,
    opened: &Opened,
    cursor: &Value,
    now_ms: i64,
    seed: bool,
) -> LocalFilePoll {
    let signature = opened.signature();
    let millis = (opened.mtime_ns / 1_000_000) as u64;
    let old = cursor["signature"] == signature
        || (cursor.get("signature").is_none() && cursor["mtime_ms"] == millis);
    let epoch = generation(cursor).saturating_add(u64::from(!old));
    let mut result = LocalFilePoll {
        next_cursor: json!({"signature":signature,"mtime_ms":millis,"generation":epoch}),
        ..Default::default()
    };
    if !seed && !old {
        let id = format!("file:g{epoch}:{}", &sha256_hex(signature.as_bytes())[..24]);
        result.events.push(plain_event(
            id,
            source.topic(),
            json!({"path":source.path,"bytes":opened.size,"mtime_ms":millis}),
            now_ms,
        ));
    }
    result
}

fn read_directory(
    source: &Source<'_>,
    roots: &[PathBuf],
    blocked_roots: &[PathBuf],
    cursor: &Value,
    now_ms: i64,
    seed: bool,
    limit: usize,
) -> Result<LocalFilePoll, EngineError> {
    let old: BTreeSet<&str> = cursor["seen"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .collect();
    let mut entries = Vec::new();
    for (index, item) in fs::read_dir(&source.path).map_err(io_failure)?.enumerate() {
        if index >= MAX_DIRECTORY {
            return Err(invalid("监听目录超过 2000 项，请选择更具体的子目录"));
        }
        let item = item.map_err(io_failure)?;
        let name = item.file_name();
        if check_component(&name).is_err() {
            continue;
        }
        let path = item.path();
        let meta = match fs::symlink_metadata(&path) {
            Ok(meta) => meta,
            Err(err) if err.kind() == io::ErrorKind::NotFound => continue,
            Err(err) => return Err(io_failure(err)),
        };
        if !meta.is_file() || is_reparse_or_symlink_meta(&meta) {
            continue;
        }
        let file = match Opened::open(&path, roots, blocked_roots, false) {
            Ok(Some(file)) => file,
            Ok(None) => continue,
            Err(err) if err.code == "forbidden" => continue,
            Err(err) => return Err(err),
        };
        let filename = name.to_string_lossy().into_owned();
        let token =
            sha256_hex(format!("{}:{}", filename, file.signature()).as_bytes())[..24].to_owned();
        entries.push((file.mtime_ns, filename, token, file.size));
    }
    entries.sort_unstable();
    let mut seen = BTreeSet::new();
    let mut result = LocalFilePoll::default();
    for (ns, filename, token, size) in entries {
        if !seed && !old.contains(token.as_str()) {
            if result.events.len() >= limit {
                result.has_more = true;
                continue;
            }
            let payload = json!({"filename":filename,"full_path":source.path.join(&filename),"size":size,"mtime_ms":(ns/1_000_000) as u64});
            result.events.push(plain_event(
                format!("dir:{token}"),
                source.topic(),
                payload,
                now_ms,
            ));
        }
        seen.insert(token);
    }
    result.next_cursor = json!({"seen":seen});
    Ok(result)
}

pub fn seed_local_file(
    source: &Value,
    allowed_roots: &[PathBuf],
    seed_existing: bool,
) -> Result<Value, EngineError> {
    seed_local_file_with_blocked(source, allowed_roots, &[], seed_existing)
}

pub fn seed_local_file_with_blocked(
    source: &Value,
    allowed_roots: &[PathBuf],
    blocked_roots: &[PathBuf],
    seed_existing: bool,
) -> Result<Value, EngineError> {
    initial_cursor(
        &Source::parse(source)?,
        allowed_roots,
        blocked_roots,
        seed_existing,
    )
}

fn initial_cursor(
    source: &Source<'_>,
    allowed_roots: &[PathBuf],
    blocked_roots: &[PathBuf],
    seed_existing: bool,
) -> Result<Value, EngineError> {
    let Some(mut opened) = Opened::open(
        &source.path,
        allowed_roots,
        blocked_roots,
        source.format == "dir_new_files",
    )?
    else {
        let mut cursor = json!({"generation":0,"offset":0,"missing":true});
        if let Some(archive) = source.rotated_log() {
            let baseline = Opened::open(&archive, allowed_roots, blocked_roots, false)?;
            cursor["initial_archive_id"] = json!(baseline.map(|file| file.id));
        }
        return Ok(cursor);
    };
    if !seed_existing {
        return Ok(json!({"generation":0,"offset":0}));
    }
    match source.format {
        "jsonl" | "text_lines" => seed_lines(&mut opened),
        "json" => match read_json(
            source,
            &mut opened,
            &Value::Null,
            0,
            true,
            &mut JsonMatchPayload::Stored,
        ) {
            Ok(baseline) => Ok(baseline.next_cursor),
            Err(err) if matches!(err.code.as_str(), "file_json_incomplete" | "file_changed") => {
                Ok(json!({"generation":0}))
            }
            Err(err) => Err(err),
        },
        "dir_new_files" => {
            Ok(
                read_directory(
                    source,
                    allowed_roots,
                    blocked_roots,
                    &Value::Null,
                    0,
                    true,
                    MAX_EVENTS,
                )?
                .next_cursor,
            )
        }
        _ => Ok(read_modified(source, &opened, &Value::Null, 0, true).next_cursor),
    }
}

pub fn poll_local_file(
    source: &Value,
    cursor: &Value,
    allowed_roots: &[PathBuf],
    now_ms: i64,
) -> Result<LocalFilePoll, EngineError> {
    poll_local_file_with_options(source, cursor, allowed_roots, &[], now_ms, 16)
}

pub fn poll_local_file_with_limit(
    source: &Value,
    cursor: &Value,
    allowed_roots: &[PathBuf],
    now_ms: i64,
    limit: usize,
) -> Result<LocalFilePoll, EngineError> {
    poll_local_file_with_options(source, cursor, allowed_roots, &[], now_ms, limit)
}

pub fn poll_local_file_with_options(
    source: &Value,
    cursor: &Value,
    allowed_roots: &[PathBuf],
    blocked_roots: &[PathBuf],
    now_ms: i64,
    limit: usize,
) -> Result<LocalFilePoll, EngineError> {
    poll_local_file_for_matching(
        source,
        cursor,
        allowed_roots,
        blocked_roots,
        now_ms,
        limit,
        &mut JsonMatchPayload::Stored,
    )
}

pub(super) fn poll_local_file_for_matching(
    source: &Value,
    cursor: &Value,
    allowed_roots: &[PathBuf],
    blocked_roots: &[PathBuf],
    now_ms: i64,
    limit: usize,
    matching: &mut JsonMatchPayload,
) -> Result<LocalFilePoll, EngineError> {
    *matching = JsonMatchPayload::Stored;
    let source = Source::parse(source)?;
    if limit == 0 {
        return Ok(LocalFilePoll {
            next_cursor: cursor.clone(),
            ..Default::default()
        });
    }
    if source.format != "modified"
        && cursor.as_object().is_some_and(|fields| fields.len() == 1)
        && cursor["mtime_ms"].is_number()
    {
        return Ok(LocalFilePoll {
            next_cursor: initial_cursor(&source, allowed_roots, blocked_roots, true)?,
            ..Default::default()
        });
    }
    let limit = limit.min(MAX_EVENTS);
    let mut opened = Opened::open(
        &source.path,
        allowed_roots,
        blocked_roots,
        source.format == "dir_new_files",
    )?;
    let previous = cursor["file_id"].as_str();
    let changed = previous.is_some() && opened.as_ref().map(|file| file.id.as_str()) != previous;
    let initial_archive = cursor.get("initial_archive_id");
    if let Some(archive) = source
        .rotated_log()
        .filter(|_| changed || initial_archive.is_some())
    {
        if let Some(mut tail) = Opened::open(&archive, allowed_roots, blocked_roots, false)? {
            let offset = cursor["offset"].as_u64().unwrap_or(0);
            let new_archive = initial_archive.is_some_and(|baseline| *baseline != tail.id);
            let continues = previous == Some(tail.id.as_str())
                && offset < tail.size
                && cursor["anchor"] == tail.anchor(offset)?;
            // If the live file has never been seen (`previous.is_none()`) AND is STILL absent
            // (`opened.is_none()`), an appearing/restored `.1.jsonl` is NOT a live rotation with
            // both volumes present: quietly refresh the baseline archive ID without firing events
            // or consuming one-shot trigger quota.
            if previous.is_none() && opened.is_none() {
                let mut next_cursor = cursor.clone();
                if new_archive {
                    next_cursor["initial_archive_id"] = json!(tail.id);
                }
                return Ok(LocalFilePoll {
                    next_cursor,
                    ..Default::default()
                });
            }
            if (new_archive && opened.is_some()) || continues {
                let mut result = read_lines(&source, &mut tail, cursor, now_ms, limit)?;
                if result.next_cursor["offset"] != cursor["offset"] {
                    result.has_more = true;
                    return Ok(result);
                }
            }
        }
    }
    let Some(ref mut opened) = opened else {
        return Ok(LocalFilePoll {
            next_cursor: cursor.clone(),
            ..Default::default()
        });
    };
    match source.format {
        "jsonl" | "text_lines" => read_lines(&source, opened, cursor, now_ms, limit),
        "json" => read_json(&source, opened, cursor, now_ms, false, matching),
        "dir_new_files" => {
            read_directory(
                &source,
                allowed_roots,
                blocked_roots,
                cursor,
                now_ms,
                false,
                limit,
            )
        }
        _ => Ok(read_modified(&source, opened, cursor, now_ms, false)),
    }
}
