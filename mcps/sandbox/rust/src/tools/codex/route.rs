use chrono::{DateTime, Utc};
use once_cell::sync::Lazy;
use regex::Regex;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::env;
use std::fs::{self, OpenOptions};
use std::io::Read;
use std::path::{Component, Path, PathBuf};

pub(super) const MISMATCH: &str =
    "独立 Codex 任务选中了仅接收已登记桌面回合的本机入口，任务尚未启动。";
pub(super) const HINT: &str = "请由调用方核对独立任务的模型入口。";

static LOCAL: Lazy<Regex> = Lazy::new(|| {
    Regex::new(concat!(
        r"^ERROR: unexpected status 503 Service Unavailable: COORDINATOR_REQUEST_NOT_ACCEPTED, ",
        r"url: http://(?:127\.0\.0\.1|localhost|\[::1\]):([1-9][0-9]{0,4})/",
        r"(?:backend-api/codex|v1)/responses(?:, (?:request id|cf-ray): [^,\r\n]+)*$"
    ))
    .unwrap()
});
static UPSTREAM: Lazy<Regex> = Lazy::new(|| {
    Regex::new(concat!(
        r"^ERROR: unexpected status 5[0-9]{2} [^\r\n]*, ",
        r"url: https://(?:api\.openai\.com/v1|chatgpt\.com/backend-api/codex)/responses",
        r"(?:, (?:request id|cf-ray): [^,\r\n]+)*$"
    ))
    .unwrap()
});
static DISCONNECT: Lazy<Regex> = Lazy::new(|| {
    Regex::new(concat!(
        r"(?i)^ERROR: (?:stream disconnected before completion|",
        r"connection reset by peer|connection closed)(?:[: .]|$)"
    ))
    .unwrap()
});
static FOLDED: Lazy<Regex> = Lazy::new(|| Regex::new(r"^\[× [0-9]+ 重复\]$").unwrap());

pub(super) fn diagnose_exit(
    exit_code: Option<i32>,
    interrupted: bool,
    stderr: &str,
) -> Option<Value> {
    if interrupted || exit_code? == 0 {
        return None;
    }
    let mut lines = stderr
        .lines()
        .rev()
        .filter(|line| !line.trim().is_empty() && !FOLDED.is_match(line.trim()));
    let last = lines.next().unwrap_or("").trim_end();
    let prior = last.starts_with("ERROR: ")
        && lines
            .find(|line| !line.starts_with("ERROR: Reconnecting"))
            .is_some_and(|line| {
                line.starts_with(
                "warning: Falling back from WebSockets to HTTPS transport. unexpected status 503 ",
            )
            });
    let (classification, reason) = if LOCAL
        .captures(last)
        .is_some_and(|capture| capture[1].parse::<u16>().is_ok())
    {
        (
            "local_not_accepted",
            "本机协调器明确拒收了最后一次请求（COORDINATOR_REQUEST_NOT_ACCEPTED）。",
        )
    } else if UPSTREAM.is_match(last) {
        (
            "upstream_http_error",
            "最后一次请求收到了上游服务的 HTTP 错误。",
        )
    } else if DISCONNECT.is_match(last) {
        (
            "transport_disconnected",
            "连接中断，无法确认最后一次请求的受理结果。",
        )
    } else {
        ("unknown", "无法从退出回执确认请求的受理结果。")
    };
    let note = if prior {
        "此前 WebSocket 返回 503，客户端随后改用 HTTP。"
    } else {
        ""
    };
    Some(json!({
        "code": "codex_execution_failed", "classification": classification,
        "priorWebSocket503": prior, "message": format!("{reason}{note}"), "retryable": false,
    }))
}

static LITERAL: Lazy<Regex> =
    Lazy::new(|| Regex::new(r#"^(?:"([^"\\]+)"|'([^']+)')\s*(?:#.*)?$"#).unwrap());
static PROVIDER_URL: Lazy<Regex> = Lazy::new(|| {
    Regex::new(r"^http://127\.0\.0\.1:([1-9][0-9]{0,4})/(?:backend-api/codex|v1)/?$").unwrap()
});

fn literal(value: &str) -> Option<&str> {
    let matched = LITERAL.captures(value)?;
    matched
        .get(1)
        .or_else(|| matched.get(2))
        .map(|group| group.as_str())
}

fn simple_key(key: &str) -> bool {
    !key.is_empty()
        && key
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
}

fn scan_line<'source>(text: &'source str, nesting: &mut Vec<u8>) -> Option<&'source str> {
    let mut quote = None;
    let mut bytes = text.bytes().enumerate();
    let mut end = text.len();
    while let Some((index, byte)) = bytes.next() {
        if let Some(delimiter) = quote {
            if delimiter == b'"' && byte == b'\\' {
                bytes.next()?;
            } else if byte == delimiter {
                quote = None;
            }
            continue;
        }
        match byte {
            b'"' | b'\'' => quote = Some(byte),
            b'#' => {
                end = index;
                break;
            }
            b'[' | b'{' => {
                if nesting.len() >= 64 {
                    return None;
                }
                nesting.push(if byte == b'[' { b']' } else { b'}' });
            }
            b']' | b'}' if nesting.pop()? != byte => return None,
            _ => {}
        }
    }
    (quote.is_none() && !nesting.contains(&b'}')).then(|| text[..end].trim())
}

static TABLE_NAME: Lazy<Regex> = Lazy::new(|| {
    Regex::new(concat!(
        r#"^(?:[A-Za-z0-9_-]+|"(?:[^"\\]|\\.)*"|'[^']*')"#,
        r#"(?:\s*\.\s*(?:[A-Za-z0-9_-]+|"(?:[^"\\]|\\.)*"|'[^']*'))*$"#
    ))
    .unwrap()
});

fn selected_port(config: &str, config_override: Option<&str>) -> Option<u16> {
    if config.contains("\"\"\"") || config.contains("'''") {
        return None;
    }
    let mut selected = None;
    if let Some(entry) = config_override {
        let (key, value) = entry.split_once('=')?;
        if !simple_key(value) {
            return None;
        }
        match key {
            "model_provider" => selected = Some(value),
            "model_reasoning_effort" | "service_tier" => {}
            _ => return None,
        }
    }
    let (mut in_root, mut in_selected) = (true, false);
    let (mut has_default, mut found) = (false, false);
    let (mut base, mut wire) = (None, None);
    let mut nesting = Vec::new();
    for input in config.trim_start_matches('\u{feff}').lines() {
        let continuation = !nesting.is_empty();
        let line = scan_line(input, &mut nesting)?;
        if continuation || line.is_empty() {
            continue;
        }
        if line.starts_with('[') {
            let provider = selected?;
            if !nesting.is_empty() {
                return None;
            }
            let array = line.starts_with("[[");
            let name = if array {
                line.strip_prefix("[[")?.strip_suffix("]]")?
            } else {
                line.strip_prefix('[')?.strip_suffix(']')?
            }
            .trim();
            if !TABLE_NAME.is_match(name) {
                return None;
            }
            in_root = false;
            in_selected = !array
                && !name.contains(['"', '\''])
                && name.split_whitespace().collect::<String>()
                    == format!("model_providers.{provider}");
            if in_selected {
                if found {
                    return None;
                }
                found = true;
            }
            continue;
        }
        let (field, raw) = line.split_once('=')?;
        let field = field.trim();
        if in_root {
            if !simple_key(field) || matches!(field, "profile" | "model_providers") {
                return None;
            }
            if field == "model_provider" {
                let declared = literal(raw.trim())?;
                if has_default || !simple_key(declared) {
                    return None;
                }
                has_default = true;
                selected.get_or_insert(declared);
            }
        } else if in_selected {
            if !simple_key(field) {
                return None;
            }
            match field {
                "base_url" if base.is_none() => base = Some(literal(raw.trim())?),
                "wire_api" if wire.is_none() => wire = Some(literal(raw.trim())?),
                "base_url" | "wire_api" => return None,
                _ => {}
            }
        }
    }
    if !nesting.is_empty() || wire? != "responses" {
        return None;
    }
    PROVIDER_URL.captures(base?)?[1].parse().ok()
}

fn neutral_project(text: &str) -> bool {
    let mut fields = Vec::new();
    let mut delimiter = "";
    for line in text.trim_start_matches('\u{feff}').lines().map(str::trim) {
        if !delimiter.is_empty() {
            if line == delimiter {
                delimiter = "";
            } else if line.contains(delimiter) {
                return false;
            }
            continue;
        }
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let Some((key, raw)) = line.split_once('=') else {
            return false;
        };
        let key = key.trim();
        if !matches!(key, "developer_instructions" | "model_reasoning_summary")
            || fields.contains(&key)
        {
            return false;
        }
        fields.push(key);
        let value = raw.trim();
        if matches!(value, "\"\"\"" | "'''") {
            delimiter = value;
        } else if literal(value).is_none() {
            return false;
        }
    }
    delimiter.is_empty()
}

fn local_path(path: &Path) -> bool {
    #[cfg(windows)]
    if !matches!(path.components().next(), Some(Component::Prefix(prefix)) if matches!(prefix.kind(), std::path::Prefix::Disk(_)))
        || path.to_str().is_none_or(|file| file[2..].contains(':'))
    {
        return false;
    }
    path.is_absolute() && !path.components().any(|part| part == Component::ParentDir)
}

fn same_path(left: &Path, right: &Path) -> bool {
    if !local_path(left) || !local_path(right) {
        return false;
    }
    #[cfg(windows)]
    {
        let mut pieces = right.components();
        left.components().all(|part| {
            pieces
                .next()
                .is_some_and(|other| part.as_os_str().eq_ignore_ascii_case(other.as_os_str()))
        }) && pieces.next().is_none()
    }
    #[cfg(not(windows))]
    {
        left == right
    }
}

fn plain(meta: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if meta.file_attributes() & 0x400 != 0 {
            return false;
        }
    }
    !meta.file_type().is_symlink()
}

fn read_file(path: &Path, cap: u64) -> Option<String> {
    if !local_path(path) {
        return None;
    }
    for parent in path.ancestors().skip(1) {
        let meta = fs::symlink_metadata(parent).ok()?;
        if !meta.is_dir() || !plain(&meta) {
            return None;
        }
    }
    let before = fs::symlink_metadata(path).ok()?;
    if !before.is_file() || !plain(&before) || before.len() > cap {
        return None;
    }
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.custom_flags(0x0020_0000);
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    let file = options.open(path).ok()?;
    let after = file.metadata().ok()?;
    if !after.is_file() || !plain(&after) || after.len() != before.len() {
        return None;
    }
    let mut body = String::new();
    file.take(cap + 1).read_to_string(&mut body).ok()?;
    (body.len() as u64 == after.len()).then_some(body)
}

fn desktop_listener(
    port: u16,
    home: &Path,
    root: &Path,
    now_ms: impl FnOnce() -> i64,
    read: impl Fn(&Path, u64) -> Option<String>,
) -> Option<()> {
    let startup: Value = serde_json::from_str(&read(
        &root.join("codex-outer-runtime-startup.json"),
        65536,
    )?)
    .ok()?;
    if startup["schemaVersion"] != 1 || startup["enabled"] != true {
        return None;
    }
    let file = Path::new(startup["innerManagedProfilePath"].as_str()?);
    if !local_path(file)
        || !file
            .ancestors()
            .skip(1)
            .any(|ancestor| same_path(ancestor, root))
        || !same_path(file, &file.with_file_name("inner-managed-profile.json"))
    {
        return None;
    }
    let body = read(file, 65536)?;
    if format!("{:x}", Sha256::digest(body.as_bytes()))
        != startup["innerManagedProfileSha256"].as_str()?
    {
        return None;
    }
    let profile: Value = serde_json::from_str(&body).ok()?;
    let state = file.parent()?.join("managed-runtime.json");
    if profile["schemaVersion"] != 1
        || profile["mode"] != "production"
        || !same_path(Path::new(profile["codexHome"].as_str()?), home)
        || !same_path(Path::new(profile["outerStateRoot"].as_str()?), root)
        || !same_path(Path::new(profile["stateRoot"].as_str()?), file.parent()?)
        || profile["innerPort"] != port
        || profile["ports"]["inner"] != port
        || !same_path(Path::new(profile["managedStatePath"].as_str()?), &state)
    {
        return None;
    }
    let live: Value = serde_json::from_str(&read(&state, 524288)?).ok()?;
    let published = live["livenessAt"].as_str()?;
    let parsed = DateTime::parse_from_rfc3339(published).ok()?;
    if parsed.to_rfc3339_opts(chrono::SecondsFormat::Millis, true) != published {
        return None;
    }
    let stamp = parsed.timestamp_millis();
    let front = &live["front"];
    (live["schemaVersion"] == 1
        && live["state"] == "running"
        && live["healthy"] == true
        && (0..=5000).contains(&(now_ms() - stamp))
        && !live["ownerId"].as_str()?.is_empty()
        && live["ownerId"] == profile["ownerId"]
        && !live["nativeSourceId"].as_str()?.is_empty()
        && live["nativeSourceId"] == profile["nativeSourceId"]
        && live["pid"].as_u64()? > 0
        && front["pid"] == live["pid"]
        && front["host"] == "127.0.0.1"
        && front["port"] == port
        && front["listening"] == true
        && live["innerEndpoint"]["host"] == front["host"]
        && live["innerEndpoint"]["port"] == port
        && live["nativeSource"]["healthy"] == true
        && live["coordinator"]["running"] == true
        && live["coordinator"]["nativeHealthy"] == true)
        .then_some(())
}

fn missing(path: &Path) -> bool {
    matches!(fs::symlink_metadata(path), Err(error) if error.kind() == std::io::ErrorKind::NotFound)
}

pub(super) fn would_misroute(user: &Path, cwd: &Path, config_override: Option<&str>) -> bool {
    check_route(user, cwd.ancestors(), config_override, |key| {
        env::var_os(key)
    })
}

fn check_route<'dir>(
    user: &Path,
    directories: impl Iterator<Item = &'dir Path>,
    config_override: Option<&str>,
    env_value: impl Fn(&str) -> Option<std::ffi::OsString>,
) -> bool {
    let mut directories = directories.peekable();
    if !directories.peek().is_some_and(|dir| local_path(dir)) {
        return false;
    }
    let setting = |key: &str| env_value(key).filter(|value| !value.is_empty());
    if [
        "SANDBOX_CODEX_COMMAND",
        "SANDBOX_CODEX_BIN",
        "CODEX_PROFILE",
        "CODEX_CONFIG",
        "CODEX_CONFIG_PATH",
        "CODEX_CONFIG_OVERRIDES",
        "CODEX_MODEL_PROVIDER",
        "OPENAI_BASE_URL",
        "OPENAI_API_BASE",
        "CODEX_CONFIG_PROFILE",
        "CODEX_CLI_PROFILE",
        "CODEX_MANAGED_CONFIG_PATH",
        "CODEX_REMOTE_URL",
        "CODEX_CONFIG_REQUIREMENTS_PATH",
        "CODEX_CONFIG_TOML",
    ]
    .iter()
    .any(|key| setting(key).is_some())
    {
        return false;
    }
    let home = setting("CODEX_HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|| user.join(".codex"));
    let data = setting("CODEX_TOOLKIT_NAPCAT_DATA_ROOT")
        .map(PathBuf::from)
        .unwrap_or_else(|| user.join(".codex-toolkit").join("napcat-mcp"));
    if !local_path(&home) || !local_path(&data) {
        return false;
    }
    let config = home.join("config.toml");
    let Some(port) =
        read_file(&config, 524288).and_then(|text| selected_port(&text, config_override))
    else {
        return false;
    };
    for dir in directories {
        if !fs::symlink_metadata(dir).is_ok_and(|meta| meta.is_dir() && plain(&meta)) {
            return false;
        }
        let folder = dir.join(".codex");
        if same_path(&folder, &home) || missing(&folder) {
            continue;
        }
        if !fs::symlink_metadata(&folder).is_ok_and(|meta| meta.is_dir() && plain(&meta)) {
            return false;
        }
        let layer = folder.join("config.toml");
        if !missing(&layer) && !read_file(&layer, 65536).is_some_and(|text| neutral_project(&text))
        {
            return false;
        }
    }
    let system = setting("ProgramData")
        .map(|dir| PathBuf::from(dir).join("OpenAI").join("Codex"))
        .unwrap_or_else(|| PathBuf::from("/etc/codex"));
    if !local_path(&system)
        || !missing(&system.join("managed_config.toml"))
        || !missing(&system.join("requirements.toml"))
    {
        return false;
    }
    desktop_listener(
        port,
        &home,
        &data.join("state"),
        || Utc::now().timestamp_millis(),
        read_file,
    )
    .is_some()
}

#[cfg(test)]
#[path = "route_tests.rs"]
mod tests;
