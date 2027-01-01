//! 纯 Rust 原生只读元信息直连通道（连接已运行的本机 Agent Server，免拉起 Node cold-worker）。
//!
//! 设计红线：
//! 1. 仅放行服务端已解析、100% 本地无副作用、无外网请求、无外部进程启动、无 `conversationId`
//!    临时态绑定、无外层裁剪重写的只读元信息白名单（`DIRECT_READ_ACTIONS`，共 11 项；刻意排除
//!    `server.tools.describe` 以防按需探活启动 `aerodesk.exe` 或建连 14588 Broker）。
//! 2. 严守内存水位与红灯保护：红色水位（`PressureLevel::Red`）或操作系统低内存信号
//!    （`low_memory`）下拒绝直连并回退接纳闸；黄色水位收紧直连并发为 4 路（绿灯 16 路）。
//! 3. 仅连接当前已经存活且通过祖先目录无链接/reparse 校验、无 TOCTOU 有界读取 `server.json`
//!    与 `control.key`、PID 存活核验、Windows `SECURITY_IDENTIFICATION` QoS 管道打开与
//!    RFC 2104 HMAC-SHA256 双向认证的本机 Agent Server；不拉起 `cold-worker`，绝不给后续重调用
//!    或可变请求留下任何绕过 256 MB 接纳闸的通道。
//! 4. 仅在建连与认证握手阶段（`in_handshake == true`）失败时安全回退 `ColdBridge`；业务阶段
//!    断流/超限/超时直返明确业务错误（绝不重复执行或被黄灯 10s `admission_timeout` 掩盖）。

use std::fs::OpenOptions;
use std::io::Read;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{compiler_fence, AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use base64::Engine;
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::sync::Semaphore;
use uuid::Uuid;

use crate::admission::{AdmissionSnapshot, PressureLevel};
use crate::app::AppContext;
use crate::mcp::ToolCallOutput;
use crate::tools::ToolCallContext;

/// 服务端单帧硬上限（对齐 `src/agent-server/protocol.ts:12` `MAX_FRAME_BYTES = 1024 * 1024`）。
pub const MAX_FRAME_BYTES: usize = 1024 * 1024;
const MAX_DESCRIPTOR_BYTES: u64 = 8192;
const MAX_CONTROL_KEY_BYTES: u64 = 255;
const PROTOCOL_VERSION: u64 = 1;
const DEFAULT_READ_TIMEOUT_MS: u64 = 10_000;
const SLOW_READ_TIMEOUT_MS: u64 = 20_000;
const CONNECT_BUDGET_MS: u64 = 1_500;
const MAX_SKIPPED_NOTIFICATIONS: usize = 32;
const MAX_CONCURRENT_GREEN: usize = 16;
const YELLOW_PERMIT_WEIGHT: u32 = 4; // 16 / 4 = 4 路黄灯上限，共享同一信号量防 Green↔Yellow 切换叠加
const REQUEST_ENVELOPE_RESERVE_BYTES: usize = 512;
const ERROR_DETAILS_PREVIEW_MAX_BYTES: usize = 8192;
const LARGE_OK_TRANSFER_NOTICE: &str =
    "只读元信息响应较大，完整数据已保留在 structuredContent 中（避免双份编码超过响应保护线）。";

#[cfg(windows)]
const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;
#[cfg(windows)]
const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
#[cfg(windows)]
const SECURITY_SQOS_PRESENT: u32 = 0x0010_0000;
#[cfg(windows)]
const SECURITY_IDENTIFICATION: u32 = 0x0001_0000;

/// 严格限定的纯只读本地无副作用元信息白名单（11 项）：
/// 全部零外网、零外部进程启动、零 `conversationId` 临时态归属、零特殊外层裁剪重写。
/// 注意：刻意排除 `server.tools.describe`（共享工具缓存未命中时会启动 `aerodesk.exe` 或建连 Broker HTTP）。
pub const DIRECT_READ_ACTIONS: &[&str] = &[
    "server.info",
    "server.describeMethod",
    "server.tools.list",
    "profiles.list",
    "profiles.get",
    "profiles.validate",
    "models.list",
    "models.get",
    "budgets.listLimits",
    "budgets.get",
    "conversations.list",
];

const VALID_CALLER_HOSTS: &[&str] = &[
    "codex",
    "antigravity",
    "windsurf",
    "claude-code",
    "dsh",
    "other",
];

static DIRECT_CONCURRENCY_SEM: Semaphore = Semaphore::const_new(MAX_CONCURRENT_GREEN);

pub enum DirectOutcome {
    Handled(ToolCallOutput),
    FallbackToColdBridge,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ServerDescriptor {
    schema_version: u64,
    server_instance_id: String,
    pid: u64,
    endpoint: String,
    protocol_version: u64,
    credential_ref: String,
    principal_id: String,
    data_dir: String,
}

#[derive(Debug)]
struct ParsedDirectCall {
    action: String,
    caller_host: String,
    caller_conversation_id: String,
    params: Value,
}

#[derive(Debug)]
enum DirectParse {
    Matched(ParsedDirectCall),
    NotDirectAction,
    InvalidOuterParams(Vec<Value>),
}

enum DirectTransportError {
    Fallback,
    CancelledBeforeSend,
    CancelledAfterSend,
    Protocol {
        code: String,
        message: String,
        retryable: bool,
        may_have_started: bool,
        details: Value,
    },
}

/// 防止 Release + LTO 死存储消除（DSE）的内存安全清零。
fn secure_zero(buf: &mut [u8]) {
    for byte in buf.iter_mut() {
        // SAFETY: `byte` 为有效可写引用，`write_volatile` 防止编译器消除尾端清零。
        unsafe { std::ptr::write_volatile(byte, 0) };
    }
    compiler_fence(Ordering::SeqCst);
}

struct SecretGuard([u8; 32]);

impl Drop for SecretGuard {
    fn drop(&mut self) {
        secure_zero(&mut self.0);
    }
}

pub fn is_direct_read_action(action: &str) -> bool {
    DIRECT_READ_ACTIONS.contains(&action)
}

fn direct_read_enabled() -> bool {
    match std::env::var("SANDBOX_AGENT_DIRECT_READ") {
        Ok(raw) => {
            let trimmed = raw.trim().to_ascii_lowercase();
            !matches!(trimmed.as_str(), "0" | "false" | "off" | "no")
        }
        Err(_) => true,
    }
}

fn parse_direct_call(arguments: &Value) -> DirectParse {
    let Some(obj) = arguments.as_object() else {
        return DirectParse::NotDirectAction;
    };
    let Some(action) = obj.get("action").and_then(Value::as_str) else {
        return DirectParse::NotDirectAction;
    };
    if !is_direct_read_action(action) {
        return DirectParse::NotDirectAction;
    }

    let mut issues = Vec::new();
    for key in obj.keys() {
        if !matches!(
            key.as_str(),
            "action" | "callerHost" | "callerConversationId" | "params"
        ) {
            issues.push(json!({
                "path": key,
                "message": format!("未识别的顶层参数字段: {key}")
            }));
        }
    }

    let caller_host = match obj.get("callerHost").and_then(Value::as_str) {
        Some(h) if VALID_CALLER_HOSTS.contains(&h) => Some(h),
        _ => {
            issues.push(json!({
                "path": "callerHost",
                "message": "callerHost 须为 codex/antigravity/windsurf/claude-code/dsh/other 之一"
            }));
            None
        }
    };

    let caller_conversation_id = match obj.get("callerConversationId").and_then(Value::as_str) {
        Some(cid) => {
            let len = cid.encode_utf16().count();
            if (1..=256).contains(&len) {
                Some(cid)
            } else {
                issues.push(json!({
                    "path": "callerConversationId",
                    "message": "callerConversationId 长度须为 1–256"
                }));
                None
            }
        }
        None => {
            issues.push(json!({
                "path": "callerConversationId",
                "message": "缺少必填字符串 callerConversationId"
            }));
            None
        }
    };

    let params = match obj.get("params") {
        None => Some(json!({})),
        Some(v) if v.is_object() => Some(v.clone()),
        Some(_) => {
            issues.push(json!({
                "path": "params",
                "message": "params 必须为 JSON 对象"
            }));
            None
        }
    };

    if !issues.is_empty() {
        return DirectParse::InvalidOuterParams(issues);
    }

    DirectParse::Matched(ParsedDirectCall {
        action: action.to_string(),
        caller_host: caller_host.unwrap().to_string(),
        caller_conversation_id: caller_conversation_id.unwrap().to_string(),
        params: params.unwrap(),
    })
}

fn is_cancelled(call_ctx: &ToolCallContext) -> bool {
    call_ctx.cancelled.load(Ordering::Acquire)
}

fn hex_encode(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        use std::fmt::Write;
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}

fn sha256_hex(input: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(input);
    hex_encode(&hasher.finalize())
}

/// 纯 Rust RFC 2104 HMAC-SHA256 实现（复用 `sha2`，零额外依赖，使用后防 DSE 清零中间密钥材料）。
pub(crate) fn hmac_sha256(key: &[u8], message: &[u8]) -> [u8; 32] {
    const BLOCK_SIZE: usize = 64;
    let mut key_block = [0u8; BLOCK_SIZE];
    if key.len() > BLOCK_SIZE {
        let digest = Sha256::digest(key);
        key_block[..32].copy_from_slice(&digest);
    } else {
        key_block[..key.len()].copy_from_slice(key);
    }
    let mut ipad = [0x36u8; BLOCK_SIZE];
    let mut opad = [0x5cu8; BLOCK_SIZE];
    for i in 0..BLOCK_SIZE {
        ipad[i] ^= key_block[i];
        opad[i] ^= key_block[i];
    }

    let mut inner = Sha256::new();
    inner.update(ipad);
    inner.update(message);
    let inner_digest = inner.finalize();

    let mut outer = Sha256::new();
    outer.update(opad);
    outer.update(inner_digest);
    let outer_digest = outer.finalize();

    secure_zero(&mut key_block);
    secure_zero(&mut ipad);
    secure_zero(&mut opad);

    let mut out = [0u8; 32];
    out.copy_from_slice(&outer_digest);
    out
}

pub(crate) fn mcp_client_id(caller_host: &str, caller_conversation_id: &str) -> String {
    let payload = serde_json::to_string(&(caller_host, caller_conversation_id))
        .unwrap_or_else(|_| "[\"\",\"\"]".to_string());
    format!("mcp-{}", sha256_hex(payload.as_bytes()))
}

pub(crate) fn handshake_payload(
    client_nonce: &str,
    server_nonce: &str,
    client_id: &str,
) -> Result<String, serde_json::Error> {
    // 严格按 `src/agent-server/protocol.ts:162-164` 的 `canonicalJson` 键字典序拼装：
    // clientId < clientNonce < protocolVersion < serverNonce
    let cid = serde_json::to_string(client_id)?;
    let cnonce = serde_json::to_string(client_nonce)?;
    let snonce = serde_json::to_string(server_nonce)?;
    Ok(format!(
        r#"{{"clientId":{cid},"clientNonce":{cnonce},"protocolVersion":{PROTOCOL_VERSION},"serverNonce":{snonce}}}"#
    ))
}

fn generate_client_nonce() -> String {
    // 3 个操作系统 CSPRNG UUID v4（共 366+ bits 随机熵）经 SHA-256 哈希为均匀 32 字节 nonce
    let mut hasher = Sha256::new();
    hasher.update(Uuid::new_v4().as_bytes());
    hasher.update(Uuid::new_v4().as_bytes());
    hasher.update(Uuid::new_v4().as_bytes());
    let digest = hasher.finalize();
    BASE64_STANDARD.encode(digest)
}

fn home_dir() -> Option<PathBuf> {
    #[cfg(windows)]
    {
        if let Some(p) = std::env::var_os("USERPROFILE").filter(|v| !v.is_empty()) {
            return Some(PathBuf::from(p));
        }
        let drive = std::env::var_os("HOMEDRIVE").filter(|v| !v.is_empty())?;
        let path = std::env::var_os("HOMEPATH").filter(|v| !v.is_empty())?;
        let mut combined = drive;
        combined.push(path);
        Some(PathBuf::from(combined))
    }
    #[cfg(not(windows))]
    {
        std::env::var_os("HOME")
            .filter(|v| !v.is_empty())
            .map(PathBuf::from)
    }
}

/// 词法级复刻 Node `path.resolve(base, input)` 语义；遇到与 Node 存在歧义的 Windows 边缘路径
/// （如盘符相对路径 `C:foo`、`\\?\` 扩展前缀或跨盘 UNC 路径）返回 `None` 安全回退冷桥，杜绝哈希失配。
pub(crate) fn lexical_resolve_from(base: &Path, input: &str) -> Option<PathBuf> {
    #[cfg(windows)]
    {
        let normalized_sep = input.replace('/', "\\");
        // 拒绝对 `\\?\` 扩展路径前缀或 UNC 路径做猜测（Node 保留 `\\?\` 与 UNC 尾斜杠语义不同，回退冷桥更安全）
        if normalized_sep.starts_with(r"\\?\") || normalized_sep.starts_with(r"\\") {
            return None;
        }
        // 拒绝 Windows 盘符相对路径（如 `C:`, `C:foo`, `D:bar`）：只有盘符+冒号但第 3 字符非 `\`
        let bytes = normalized_sep.as_bytes();
        if bytes.len() >= 2
            && bytes[0].is_ascii_alphabetic()
            && bytes[1] == b':'
            && bytes.get(2) != Some(&b'\\')
        {
            return None;
        }
        // 同样检查 base 不含扩展前缀或 UNC（先统一斜杠，防 `//server/share` 绕过）
        let base_norm = base.to_string_lossy().replace('/', "\\");
        if base_norm.starts_with(r"\\?\") || base_norm.starts_with(r"\\") {
            return None;
        }
        let candidate = PathBuf::from(&normalized_sep);
        let combined = if candidate.is_absolute() {
            candidate
        } else if normalized_sep.starts_with('\\') {
            // 根相对路径 `\foo`：继承 base 的盘符
            let mut comps = base.components();
            match comps.next() {
                Some(Component::Prefix(p)) => {
                    let mut pb = PathBuf::from(p.as_os_str());
                    pb.push(&normalized_sep);
                    pb
                }
                _ => return None,
            }
        } else {
            base.join(candidate)
        };

        let mut out = PathBuf::new();
        for comp in combined.components() {
            match comp {
                Component::Prefix(p) => out.push(p.as_os_str()),
                Component::RootDir => out.push(comp.as_os_str()),
                Component::CurDir => {}
                Component::ParentDir => {
                    if matches!(out.components().next_back(), Some(Component::Normal(_))) {
                        out.pop();
                    }
                }
                Component::Normal(part) => out.push(part),
            }
        }
        if !out.is_absolute() {
            return None;
        }
        Some(out)
    }

    #[cfg(not(windows))]
    {
        let candidate = PathBuf::from(input);
        let combined = if candidate.is_absolute() {
            candidate
        } else {
            base.join(candidate)
        };
        let mut out = PathBuf::new();
        for comp in combined.components() {
            match comp {
                Component::Prefix(p) => out.push(p.as_os_str()),
                Component::RootDir => out.push(comp.as_os_str()),
                Component::CurDir => {}
                Component::ParentDir => {
                    if matches!(out.components().next_back(), Some(Component::Normal(_))) {
                        out.pop();
                    }
                }
                Component::Normal(part) => out.push(part),
            }
        }
        if !out.is_absolute() {
            return None;
        }
        Some(out)
    }
}

/// 以 `base_dir`（对齐 `cold_bridge.rs:437` 传给冷工的 `config.sandbox_root`）解析 Agent `dataDir`；
/// Unix 上 `SANDBOX_AGENT_HOME` 若含非 UTF-8 字节直接返回 `None` 回退冷桥，绝不静默跌落默认生产目录。
fn default_agent_data_dir(base_dir: &Path) -> Option<PathBuf> {
    if let Some(raw_os) = std::env::var_os("SANDBOX_AGENT_HOME") {
        if !raw_os.is_empty() {
            let raw_str = raw_os.to_str()?;
            return lexical_resolve_from(base_dir, raw_str);
        }
    }
    let home = home_dir()?;
    let home_str = home.to_str()?;
    let default_path = Path::new(home_str)
        .join(".local")
        .join("share")
        .join("sandbox-agent");
    let default_str = default_path.to_str()?;
    lexical_resolve_from(base_dir, default_str)
}

pub(crate) fn normalize_data_dir_key(resolved: &Path) -> String {
    let raw = resolved.to_string_lossy();
    #[cfg(windows)]
    {
        let mut s = raw.replace('/', "\\");
        while s.len() > 3 && s.ends_with('\\') {
            s.pop();
        }
        s.to_lowercase()
    }
    #[cfg(not(windows))]
    {
        let mut s = raw.into_owned();
        while s.len() > 1 && s.ends_with('/') {
            s.pop();
        }
        s
    }
}

pub(crate) fn endpoint_for_data_dir(resolved: &Path) -> String {
    let normalized = normalize_data_dir_key(resolved);
    let digest = &sha256_hex(normalized.as_bytes())[..32];
    #[cfg(windows)]
    {
        format!(r"\\.\pipe\sandbox-agent-{digest}")
    }
    #[cfg(not(windows))]
    {
        let raw_tmp = std::env::var("TMPDIR")
            .ok()
            .filter(|v| !v.is_empty())
            .or_else(|| std::env::var("TMP").ok().filter(|v| !v.is_empty()))
            .or_else(|| std::env::var("TEMP").ok().filter(|v| !v.is_empty()))
            .unwrap_or_else(|| "/tmp".to_string());
        let tmp_norm = lexical_resolve_from(Path::new("/"), &raw_tmp)
            .map(|p| normalize_data_dir_key(&p))
            .unwrap_or_else(|| "/tmp".to_string());
        let tmp_clean = if tmp_norm == "/" { "" } else { tmp_norm.as_str() };
        format!("{tmp_clean}/sandbox-agent-{digest}.sock")
    }
}

fn is_reparse_or_symlink_meta(meta: &std::fs::Metadata) -> bool {
    if meta.file_type().is_symlink() {
        return true;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if (meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT) != 0 {
            return true;
        }
    }
    false
}

/// 逐级校验目录及其非根祖先均非 symlink / Windows reparse point（NTFS junction）。
fn verify_no_reparse_ancestors(dir: &Path) -> bool {
    let mut current = PathBuf::new();
    for comp in dir.components() {
        match comp {
            Component::Prefix(p) => current.push(p.as_os_str()),
            Component::RootDir => current.push(comp.as_os_str()),
            Component::Normal(part) => {
                current.push(part);
                let Ok(meta) = std::fs::symlink_metadata(&current) else {
                    return false;
                };
                if is_reparse_or_symlink_meta(&meta) || !meta.is_dir() {
                    return false;
                }
            }
            _ => return false,
        }
    }
    true
}

/// 无 TOCTOU、严格有界读取常规非链接文件（Unix 加 `O_NOFOLLOW`，打开后立即校验句柄 `metadata` 并 `take(max_bytes + 1)`）。
fn read_regular_file_bounded(path: &Path, max_bytes: u64) -> Option<Vec<u8>> {
    let pre_meta = std::fs::symlink_metadata(path).ok()?;
    if is_reparse_or_symlink_meta(&pre_meta)
        || !pre_meta.is_file()
        || pre_meta.len() == 0
        || pre_meta.len() > max_bytes
    {
        return None;
    }

    let mut opts = OpenOptions::new();
    opts.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        // 阻止打开瞬间跟随新建的 symlink/reparse point，配合下方 file.metadata() 闭合 TOCTOU 窗口
        opts.custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    let file = opts.open(path).ok()?;
    let meta = file.metadata().ok()?;
    if is_reparse_or_symlink_meta(&meta)
        || !meta.is_file()
        || meta.len() == 0
        || meta.len() > max_bytes
    {
        return None;
    }

    let mut buf = Vec::with_capacity((meta.len() as usize).min(max_bytes as usize));
    file.take(max_bytes + 1).read_to_end(&mut buf).ok()?;
    if buf.is_empty() || buf.len() as u64 > max_bytes {
        secure_zero(&mut buf);
        return None;
    }
    Some(buf)
}

fn is_descriptor_pid_alive(pid: u64) -> bool {
    if pid == 0 {
        return false;
    }
    #[cfg(windows)]
    {
        u32::try_from(pid)
            .ok()
            .is_some_and(crate::win_job::is_process_alive)
    }
    #[cfg(unix)]
    {
        libc::pid_t::try_from(pid).ok().is_some_and(|p| {
            p > 0
                && unsafe {
                    libc::kill(p, 0) == 0
                        || std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
                }
        })
    }
    #[cfg(not(any(windows, unix)))]
    {
        true
    }
}

fn load_descriptor_and_secret(
    data_dir: &Path,
    base_dir: &Path,
) -> Option<(ServerDescriptor, SecretGuard)> {
    load_descriptor_and_secret_with_pid_check(data_dir, base_dir, true)
}

fn load_descriptor_and_secret_with_pid_check(
    data_dir: &Path,
    base_dir: &Path,
    check_pid_alive: bool,
) -> Option<(ServerDescriptor, SecretGuard)> {
    let runtime_dir = data_dir.join("runtime");
    if !verify_no_reparse_ancestors(&runtime_dir) {
        return None;
    }

    let descriptor_bytes =
        read_regular_file_bounded(&runtime_dir.join("server.json"), MAX_DESCRIPTOR_BYTES)?;
    let descriptor: ServerDescriptor = serde_json::from_slice(&descriptor_bytes).ok()?;
    let expected_endpoint = endpoint_for_data_dir(data_dir);
    let descriptor_dir_resolved = lexical_resolve_from(base_dir, &descriptor.data_dir)?;
    let descriptor_dir_key = normalize_data_dir_key(&descriptor_dir_resolved);
    let expected_dir_key = normalize_data_dir_key(data_dir);

    if descriptor.schema_version != 1
        || descriptor.protocol_version != PROTOCOL_VERSION
        || descriptor.pid == 0
        || (check_pid_alive && !is_descriptor_pid_alive(descriptor.pid))
        || descriptor.server_instance_id.is_empty()
        || descriptor.principal_id.is_empty()
        || descriptor.credential_ref.is_empty()
        || descriptor.endpoint != expected_endpoint
        || descriptor_dir_key != expected_dir_key
    {
        return None;
    }

    // 校验 control.key 路径一致且无链接/reparse，提取 32 字节密钥并立即防 DSE 清零全部临时副本
    let key_path = runtime_dir.join("control.key");
    let cred_ref_resolved = lexical_resolve_from(base_dir, &descriptor.credential_ref)?;
    if normalize_data_dir_key(&cred_ref_resolved) != normalize_data_dir_key(&key_path) {
        return None;
    }
    let mut key_bytes = read_regular_file_bounded(&key_path, MAX_CONTROL_KEY_BYTES)?;
    let mut key_text_bytes = match std::str::from_utf8(&key_bytes) {
        Ok(s) => s.trim().as_bytes().to_vec(),
        Err(_) => {
            secure_zero(&mut key_bytes);
            return None;
        }
    };
    secure_zero(&mut key_bytes);

    let valid_b64 = key_text_bytes.len() == 44
        && key_text_bytes[43] == b'='
        && key_text_bytes[..43]
            .iter()
            .all(|&b| b.is_ascii_alphanumeric() || b == b'+' || b == b'/');
    if !valid_b64 {
        secure_zero(&mut key_text_bytes);
        return None;
    }

    let decoded_res = BASE64_STANDARD.decode(&key_text_bytes);
    secure_zero(&mut key_text_bytes);
    let mut decoded = decoded_res.ok()?;
    if decoded.len() != 32 {
        secure_zero(&mut decoded);
        return None;
    }
    let mut secret = [0u8; 32];
    secret.copy_from_slice(&decoded);
    secure_zero(&mut decoded);
    Some((descriptor, SecretGuard(secret)))
}

async fn wait_cancelled(cancelled: &AtomicBool) {
    loop {
        if cancelled.load(Ordering::Acquire) {
            return;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
}

/// $O(n)$ 有界读取单行 JSON-RPC 帧：
/// - 严格不超过 `max_bytes`，杜绝无界 `read_line` 内存膨胀；
/// - 使用 `scan_offset` 避免重复扫描已读前缀；
/// - 对无 `\n` 结尾的截断 EOF 返回 `UnexpectedEof`（对齐 `connection.ts:149`）。
pub(crate) async fn read_bounded_line<R: AsyncRead + Unpin>(
    reader: &mut R,
    leftover: &mut Vec<u8>,
    max_bytes: usize,
) -> Result<Option<Vec<u8>>, std::io::Error> {
    let mut scan_offset = 0usize;
    loop {
        if let Some(rel_pos) = leftover[scan_offset..].iter().position(|&b| b == b'\n') {
            let pos = scan_offset + rel_pos;
            if pos > max_bytes {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::InvalidData,
                    "frame_too_large",
                ));
            }
            let mut line = leftover.drain(..=pos).collect::<Vec<u8>>();
            line.pop(); // remove '\n'
            if line.last() == Some(&b'\r') {
                line.pop();
            }
            return Ok(Some(line));
        }
        scan_offset = leftover.len();
        if leftover.len() > max_bytes {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                "frame_too_large",
            ));
        }
        let mut buf = [0u8; 8192];
        let n = reader.read(&mut buf).await?;
        if n == 0 {
            if leftover.is_empty() {
                return Ok(None);
            }
            return Err(std::io::Error::new(
                std::io::ErrorKind::UnexpectedEof,
                "truncated_frame_eof",
            ));
        }
        leftover.extend_from_slice(&buf[..n]);
    }
}

async fn send_rpc_and_receive<S: AsyncRead + AsyncWrite + Unpin>(
    stream: &mut S,
    leftover: &mut Vec<u8>,
    id: &str,
    method: &str,
    params: Value,
    deadline: Instant,
    timeout_ms: u64,
    cancelled: &AtomicBool,
    in_handshake: bool,
) -> Result<Value, DirectTransportError> {
    let request = json!({
        "jsonrpc": "2.0",
        "id": id,
        "method": method,
        "params": params,
    });
    let mut encoded = serde_json::to_vec(&request).map_err(|_| DirectTransportError::Protocol {
        code: "INVALID_PARAMS".into(),
        message: "请求参数必须为JSON兼容值".into(),
        retryable: false,
        may_have_started: false,
        details: json!({ "method": method }),
    })?;
    if encoded.len() > MAX_FRAME_BYTES {
        return Err(DirectTransportError::Protocol {
            code: "FRAME_TOO_LARGE".into(),
            message: "控制请求超过单帧上限".into(),
            retryable: false,
            may_have_started: false,
            details: json!({
                "method": method,
                "maxBytes": MAX_FRAME_BYTES,
                "actualBytes": encoded.len(),
            }),
        });
    }
    encoded.push(b'\n');

    let remaining = deadline.saturating_duration_since(Instant::now());
    if remaining.is_zero() {
        return Err(if in_handshake {
            DirectTransportError::Fallback
        } else {
            DirectTransportError::Protocol {
                code: "IPC_TIMEOUT".into(),
                message: "读取请求等待超时".into(),
                retryable: true,
                may_have_started: false,
                details: json!({ "method": method, "timeoutMs": timeout_ms }),
            }
        });
    }

    tokio::select! {
        biased;
        _ = wait_cancelled(cancelled) => return Err(DirectTransportError::CancelledBeforeSend),
        write_res = tokio::time::timeout(remaining, async {
            stream.write_all(&encoded).await?;
            stream.flush().await
        }) => {
            match write_res {
                Ok(Ok(())) => {}
                Ok(Err(_)) => return Err(if in_handshake {
                    DirectTransportError::Fallback
                } else {
                    DirectTransportError::Protocol {
                        code: "IPC_UNAVAILABLE".into(),
                        message: "控制请求发送失败，Agent Server连接已断开".into(),
                        retryable: true,
                        may_have_started: true,
                        details: json!({ "method": method }),
                    }
                }),
                Err(_) => return Err(if in_handshake {
                    DirectTransportError::Fallback
                } else {
                    DirectTransportError::Protocol {
                        code: "IPC_TIMEOUT".into(),
                        message: "读取请求发送超时".into(),
                        retryable: true,
                        may_have_started: true,
                        details: json!({ "method": method, "timeoutMs": timeout_ms }),
                    }
                }),
            }
        }
    }

    let cancel_after_write = || {
        if in_handshake {
            DirectTransportError::CancelledBeforeSend
        } else {
            DirectTransportError::CancelledAfterSend
        }
    };

    for _ in 0..=MAX_SKIPPED_NOTIFICATIONS {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Err(if in_handshake {
                DirectTransportError::Fallback
            } else {
                DirectTransportError::Protocol {
                    code: "IPC_TIMEOUT".into(),
                    message: "读取请求等待超时".into(),
                    retryable: true,
                    may_have_started: true,
                    details: json!({ "method": method, "timeoutMs": timeout_ms }),
                }
            });
        }
        let line_opt = tokio::select! {
            biased;
            _ = wait_cancelled(cancelled) => return Err(cancel_after_write()),
            read_res = tokio::time::timeout(remaining, read_bounded_line(stream, leftover, MAX_FRAME_BYTES)) => {
                match read_res {
                    Ok(Ok(line)) => line,
                    Ok(Err(e)) if e.kind() == std::io::ErrorKind::InvalidData && e.to_string() == "frame_too_large" => {
                        return Err(if in_handshake {
                            DirectTransportError::Fallback
                        } else {
                            DirectTransportError::Protocol {
                                code: "FRAME_TOO_LARGE".into(),
                                message: "Agent Server响应超过单帧上限".into(),
                                retryable: false,
                                may_have_started: true,
                                details: json!({ "method": method, "maxBytes": MAX_FRAME_BYTES }),
                            }
                        });
                    }
                    Ok(Err(_)) => return Err(if in_handshake {
                        DirectTransportError::Fallback
                    } else {
                        DirectTransportError::Protocol {
                            code: "IPC_UNAVAILABLE".into(),
                            message: "Agent Server控制连接在请求响应期间断开（可能响应超过 1 MiB 单帧上限或服务已重启）".into(),
                            retryable: true,
                            may_have_started: true,
                            details: json!({ "method": method, "maxBytes": MAX_FRAME_BYTES }),
                        }
                    }),
                    Err(_) => return Err(if in_handshake {
                        DirectTransportError::Fallback
                    } else {
                        DirectTransportError::Protocol {
                            code: "IPC_TIMEOUT".into(),
                            message: "读取请求等待超时".into(),
                            retryable: true,
                            may_have_started: true,
                            details: json!({ "method": method, "timeoutMs": timeout_ms }),
                        }
                    }),
                }
            }
        };
        let Some(line) = line_opt else {
            return Err(if in_handshake {
                DirectTransportError::Fallback
            } else {
                DirectTransportError::Protocol {
                    code: "IPC_UNAVAILABLE".into(),
                    message: "Agent Server控制连接在请求响应期间关闭（可能响应超过 1 MiB 单帧上限或服务已重启）".into(),
                    retryable: true,
                    may_have_started: true,
                    details: json!({ "method": method, "maxBytes": MAX_FRAME_BYTES }),
                }
            });
        };
        if line.is_empty() {
            continue;
        }
        let msg: Value = match serde_json::from_slice(&line) {
            Ok(v) => v,
            Err(_) => {
                return Err(if in_handshake {
                    DirectTransportError::Fallback
                } else {
                    DirectTransportError::Protocol {
                        code: "PROTOCOL_MISMATCH".into(),
                        message: "Agent Server返回了无效的UTF-8 JSON-RPC帧".into(),
                        retryable: false,
                        may_have_started: true,
                        details: json!({ "method": method }),
                    }
                });
            }
        };
        if msg.get("jsonrpc").and_then(Value::as_str) != Some("2.0") {
            return Err(if in_handshake {
                DirectTransportError::Fallback
            } else {
                DirectTransportError::Protocol {
                    code: "PROTOCOL_MISMATCH".into(),
                    message: "Agent Server JSON-RPC版本不匹配".into(),
                    retryable: false,
                    may_have_started: true,
                    details: json!({ "method": method }),
                }
            });
        }
        // 跳过异步通知帧
        if msg.get("id").is_none() {
            continue;
        }
        if msg.get("id").and_then(Value::as_str) != Some(id) {
            continue;
        }
        if let Some(result) = msg.get("result") {
            if result.is_object() && result.get("ok").and_then(Value::as_bool).is_some() {
                return Ok(result.clone());
            }
        }
        if let Some(err) = msg.get("error").and_then(Value::as_object) {
            let code = err
                .get("code")
                .and_then(|v| {
                    v.as_str()
                        .map(ToString::to_string)
                        .or_else(|| v.as_i64().map(|n| format!("RPC_{n}")))
                })
                .unwrap_or_else(|| "RPC_ERROR".to_string());
            let message = err
                .get("message")
                .and_then(Value::as_str)
                .unwrap_or("Agent Server拒绝了请求")
                .to_string();
            return Ok(json!({
                "ok": false,
                "error": {
                    "code": code,
                    "message": message,
                    "mayHaveStarted": false,
                    "retryable": false,
                    "details": {
                        "rpcCode": err.get("code").cloned().unwrap_or(Value::Null),
                        "data": err.get("data").cloned().unwrap_or(Value::Null),
                    }
                }
            }));
        }
        return Err(if in_handshake {
            DirectTransportError::Fallback
        } else {
            DirectTransportError::Protocol {
                code: "PROTOCOL_MISMATCH".into(),
                message: "Agent Server响应缺少RpcResult".into(),
                retryable: false,
                may_have_started: true,
                details: json!({ "method": method }),
            }
        });
    }

    Err(if in_handshake {
        DirectTransportError::Fallback
    } else {
        DirectTransportError::Protocol {
            code: "PROTOCOL_MISMATCH".into(),
            message: "Agent Server未在有界帧数内返回请求结果".into(),
            retryable: false,
            may_have_started: true,
            details: json!({ "method": method, "maxSkippedNotifications": MAX_SKIPPED_NOTIFICATIONS }),
        }
    })
}

#[cfg(windows)]
async fn connect_pipe(
    endpoint: &str,
    deadline: Instant,
    cancelled: &AtomicBool,
) -> Result<tokio::net::windows::named_pipe::NamedPipeClient, DirectTransportError> {
    use tokio::net::windows::named_pipe::ClientOptions;
    const ERROR_PIPE_BUSY: i32 = 231;

    let mut backoff_ms = 5u64;
    loop {
        if cancelled.load(Ordering::Acquire) {
            return Err(DirectTransportError::CancelledBeforeSend);
        }
        let mut opts = ClientOptions::new();
        // 阻止恶意抢注管道服务端调用 ImpersonateNamedPipeClient 模拟本进程令牌
        opts.security_qos_flags(SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION);
        match opts.open(endpoint) {
            Ok(client) => return Ok(client),
            Err(e) if e.raw_os_error() == Some(ERROR_PIPE_BUSY) => {
                let remaining = deadline.saturating_duration_since(Instant::now());
                if remaining.is_zero() {
                    return Err(DirectTransportError::Fallback);
                }
                let wait = Duration::from_millis(backoff_ms).min(remaining);
                tokio::select! {
                    biased;
                    _ = wait_cancelled(cancelled) => return Err(DirectTransportError::CancelledBeforeSend),
                    _ = tokio::time::sleep(wait) => {}
                }
                backoff_ms = (backoff_ms * 2).min(50);
            }
            Err(_) => return Err(DirectTransportError::Fallback),
        }
    }
}

#[cfg(not(windows))]
async fn connect_unix(
    endpoint: &str,
    deadline: Instant,
    cancelled: &AtomicBool,
) -> Result<tokio::net::UnixStream, DirectTransportError> {
    let remaining = deadline.saturating_duration_since(Instant::now());
    if remaining.is_zero() {
        return Err(DirectTransportError::Fallback);
    }
    tokio::select! {
        biased;
        _ = wait_cancelled(cancelled) => Err(DirectTransportError::CancelledBeforeSend),
        res = tokio::time::timeout(remaining, tokio::net::UnixStream::connect(endpoint)) => {
            match res {
                Ok(Ok(stream)) => Ok(stream),
                _ => Err(DirectTransportError::Fallback),
            }
        }
    }
}

async fn execute_over_stream<S: AsyncRead + AsyncWrite + Unpin>(
    stream: &mut S,
    descriptor: &ServerDescriptor,
    secret: &SecretGuard,
    call: &ParsedDirectCall,
    deadline: Instant,
    timeout_ms: u64,
    cancelled: &AtomicBool,
) -> Result<Value, DirectTransportError> {
    let mut leftover = Vec::with_capacity(4096);
    let client_id = mcp_client_id(&call.caller_host, &call.caller_conversation_id);
    let client_nonce = generate_client_nonce();

    // 1. server.hello
    let hello_id = Uuid::new_v4().to_string();
    let hello = send_rpc_and_receive(
        stream,
        &mut leftover,
        &hello_id,
        "server.hello",
        json!({
            "protocolVersion": PROTOCOL_VERSION,
            "clientId": client_id,
            "clientVersion": concat!("rust-direct-", env!("CARGO_PKG_VERSION")),
            "capabilities": [],
            "channel": "control",
            "credentialRef": descriptor.credential_ref,
            "clientNonce": client_nonce,
        }),
        deadline,
        timeout_ms,
        cancelled,
        true,
    )
    .await?;

    if hello.get("ok").and_then(Value::as_bool) != Some(true) {
        return Err(DirectTransportError::Fallback);
    }
    let Some(hello_data) = hello.get("data").and_then(Value::as_object) else {
        return Err(DirectTransportError::Fallback);
    };
    let Some(server_nonce) = hello_data.get("serverNonce").and_then(Value::as_str) else {
        return Err(DirectTransportError::Fallback);
    };
    if server_nonce.is_empty() {
        return Err(DirectTransportError::Fallback);
    }
    // 严格类型核对：若字段存在但类型不匹配或值不符均拒绝并回退
    if hello_data
        .get("protocolVersion")
        .is_some_and(|v| v.as_u64() != Some(PROTOCOL_VERSION))
    {
        return Err(DirectTransportError::Fallback);
    }
    if hello_data
        .get("serverInstanceId")
        .is_some_and(|v| v.as_str() != Some(descriptor.server_instance_id.as_str()))
    {
        return Err(DirectTransportError::Fallback);
    }
    if hello_data
        .get("principalId")
        .is_some_and(|v| v.as_str() != Some(descriptor.principal_id.as_str()))
    {
        return Err(DirectTransportError::Fallback);
    }

    // 2. server.authenticate
    let payload = handshake_payload(&client_nonce, server_nonce, &client_id)
        .map_err(|_| DirectTransportError::Fallback)?;
    let mac = hmac_sha256(&secret.0, payload.as_bytes());
    let auth_proof = BASE64_STANDARD.encode(mac);
    let auth_id = Uuid::new_v4().to_string();
    let auth = send_rpc_and_receive(
        stream,
        &mut leftover,
        &auth_id,
        "server.authenticate",
        json!({
            "clientId": client_id,
            "authProof": auth_proof,
        }),
        deadline,
        timeout_ms,
        cancelled,
        true,
    )
    .await?;

    if auth.get("ok").and_then(Value::as_bool) != Some(true) {
        return Err(DirectTransportError::Fallback);
    }
    let Some(auth_data) = auth.get("data").and_then(Value::as_object) else {
        return Err(DirectTransportError::Fallback);
    };
    if auth_data.get("authenticated").and_then(Value::as_bool) != Some(true)
        || auth_data.get("clientId").and_then(Value::as_str) != Some(client_id.as_str())
        || auth_data.get("principalId").and_then(Value::as_str)
            != Some(descriptor.principal_id.as_str())
    {
        return Err(DirectTransportError::Fallback);
    }

    // 3. 发送只读元信息业务 RPC
    let req_id = Uuid::new_v4().to_string();
    send_rpc_and_receive(
        stream,
        &mut leftover,
        &req_id,
        &call.action,
        call.params.clone(),
        deadline,
        timeout_ms,
        cancelled,
        false,
    )
    .await
}

/// 按 JSON 编码后的精确字节上限安全截断 UTF-8 字符串（计入中文多字节与 `\"`/`\u00xx` 转义开销）。
fn clip_str_by_json_bytes(s: &str, max_json_bytes: usize) -> String {
    if max_json_bytes <= 2 {
        return String::new();
    }
    if serde_json::to_string(s).map(|j| j.len()).unwrap_or(usize::MAX) <= max_json_bytes {
        return s.to_string();
    }
    let mut out = String::new();
    let mut used = 2usize; // 两侧双引号
    for ch in s.chars() {
        let escaped_len = match ch {
            '"' | '\\' | '\x08' | '\x0c' | '\n' | '\r' | '\t' => 2,
            c if (c as u32) < 0x20 => 6, // \u00XX
            c => c.len_utf8(),
        };
        if used.saturating_add(escaped_len) > max_json_bytes {
            break;
        }
        out.push(ch);
        used += escaped_len;
    }
    out
}

fn compact_error_for_inline_text(err: &Value) -> Value {
    let Some(map) = err.as_object() else {
        return err.clone();
    };
    let mut out = serde_json::Map::new();
    for key in ["code", "message", "retryable", "mayHaveStarted", "retryAfterMs"] {
        if let Some(v) = map.get(key) {
            out.insert(key.to_string(), v.clone());
        }
    }
    if let Some(details) = map.get("details") {
        let encoded_len = serde_json::to_string(details).map(|s| s.len()).unwrap_or(0);
        if encoded_len <= ERROR_DETAILS_PREVIEW_MAX_BYTES {
            out.insert("details".to_string(), details.clone());
        } else {
            out.insert(
                "detailsTruncated".to_string(),
                json!({ "omittedBytes": encoded_len, "note": "完整详情保留在 structuredContent.error.details" }),
            );
        }
    }
    Value::Object(out)
}

/// 按 `src/tools/agent.ts:510-538` + `tools/mod.rs:96-159` 精确对齐渲染直连 `RpcResult`，
/// 并显式守住 `hard_response_bytes` 上限（避免双/三份重复编码冲破保护线或抹掉 `content[0].text`）。
pub(crate) fn present_direct_result_with_limit(
    mut result: Value,
    hard_response_bytes: usize,
) -> ToolCallOutput {
    let hard_limit = hard_response_bytes.max(64 * 1024);
    let ok = result.get("ok").and_then(Value::as_bool).unwrap_or(false);
    if ok {
        let structured_json =
            serde_json::to_string(&result).unwrap_or_else(|_| "{\"ok\":true}".to_string());
        let text_json_len = serde_json::to_string(&structured_json)
            .map(|s| s.len())
            .unwrap_or(structured_json.len());
        let combined = structured_json
            .len()
            .saturating_add(text_json_len)
            .saturating_add(1024);
        if combined <= hard_limit {
            return ToolCallOutput::ok(structured_json, Some(result))
                .without_structured_text_mirror();
        }
        let notice_encoded_len = serde_json::to_string(LARGE_OK_TRANSFER_NOTICE)
            .map(|s| s.len())
            .unwrap_or(LARGE_OK_TRANSFER_NOTICE.len());
        if structured_json
            .len()
            .saturating_add(notice_encoded_len)
            .saturating_add(1024)
            <= hard_limit
        {
            return ToolCallOutput::ok(LARGE_OK_TRANSFER_NOTICE.to_string(), Some(result))
                .without_structured_text_mirror();
        }
        // 单份 structuredContent 自身已超过 hard_limit：返回明确有界业务错而非越界大包
        let oversize_err = json!({
            "ok": false,
            "error": {
                "code": "RESPONSE_TOO_LARGE",
                "message": format!(
                    "只读元信息响应（{} 字节）超过当前响应保护线（{} 字节），请缩小查询范围或提高 SANDBOX_OUTPUT_HARD_RESPONSE_BYTES。",
                    structured_json.len(),
                    hard_limit
                ),
                "retryable": false,
                "mayHaveStarted": false,
                "details": {
                    "actualBytes": structured_json.len(),
                    "hardLimitBytes": hard_limit,
                }
            }
        });
        return present_direct_result_with_limit(oversize_err, hard_limit);
    } else {
        // 确保 structuredContent 为对象且包含 ok=false 与有效 error 字段（对齐 mod.rs:126-150）
        if let Some(map) = result.as_object_mut() {
            map.insert("ok".to_string(), Value::Bool(false));
            if !map.get("error").is_some_and(Value::is_object) {
                map.insert(
                    "error".to_string(),
                    json!({
                        "code": "AGENT_ERROR",
                        "message": "Agent Server请求未完成，请查看返回说明。",
                        "retryable": false,
                        "mayHaveStarted": false,
                    }),
                );
            }
        } else {
            result = json!({
                "ok": false,
                "error": {
                    "code": "AGENT_ERROR",
                    "message": "Agent Server请求未完成，请查看返回说明。",
                    "retryable": false,
                    "mayHaveStarted": false,
                }
            });
        }

        let presentation = result
            .get("presentation")
            .and_then(|p| p.get("text"))
            .and_then(Value::as_str)
            .map(ToString::to_string)
            .unwrap_or_else(|| {
                let msg = result
                    .get("error")
                    .and_then(|e| e.get("message"))
                    .and_then(Value::as_str)
                    .unwrap_or("请查看原始错误。");
                format!("### 调用未完成\n\n{msg}")
            });

        let mut fields = serde_json::Map::new();
        fields.insert("queryOk".to_string(), Value::Bool(false));
        if let Some(data) = result.get("data").and_then(Value::as_object) {
            if let Some(state) = data.get("state") {
                fields.insert("executionState".to_string(), state.clone());
            }
            if let Some(rs) = data.get("resultStatus") {
                fields.insert("resultStatus".to_string(), rs.clone());
            }
            if let Some(sr) = data.get("stopReason").filter(|v| v.as_str().is_some_and(|s| !s.is_empty())) {
                fields.insert("stopReason".to_string(), sr.clone());
            }
            if let Some(rid) = data.get("runId") {
                fields.insert("runId".to_string(), rid.clone());
            }
        }
        if let Some(err) = result.get("error") {
            fields.insert("error".to_string(), compact_error_for_inline_text(err));
        }

        let fields_json =
            serde_json::to_string(&Value::Object(fields)).unwrap_or_else(|_| "{}".to_string());
        let mut text = format!("{presentation}\n\n```json\n{fields_json}\n```");

        // 避免大错误（含超大 presentation 或超大 error.details）触发重复编码或冲破 hard_limit：
        // 优先剥除已渲染的冗余 presentation，再在极端超限时对 error.details/message 做有界裁剪，
        // 并将 content[0].text 裁剪至有界预算内，同时避免 mcp.rs 镜像第三份。
        let structured_budget = hard_limit.saturating_sub(2048);
        let mut structured_len = serde_json::to_string(&result).map(|s| s.len()).unwrap_or(0);
        if structured_len > structured_budget {
            if let Some(map) = result.as_object_mut() {
                if map.remove("presentation").is_some() {
                    map.insert("presentationOmitted".to_string(), Value::Bool(true));
                }
            }
            structured_len = serde_json::to_string(&result).map(|s| s.len()).unwrap_or(0);
        }
        if structured_len > structured_budget {
            if let Some(err_obj) = result.get_mut("error").and_then(Value::as_object_mut) {
                if let Some(details) = err_obj.get("details") {
                    let detail_json = serde_json::to_string(details).unwrap_or_default();
                    if detail_json.len() > 2048 {
                        let preview: String = detail_json.chars().take(512).collect();
                        err_obj.insert(
                            "details".to_string(),
                            json!({
                                "truncated": true,
                                "omittedBytes": detail_json.len(),
                                "preview": preview,
                            }),
                        );
                    }
                }
                if let Some(msg) = err_obj.get("message").and_then(Value::as_str) {
                    if msg.len() > 4096 {
                        let clipped: String = msg.chars().take(1024).collect();
                        err_obj.insert(
                            "message".to_string(),
                            Value::String(format!("{clipped}…（错误文本超响应保护线已截断）")),
                        );
                    }
                }
            }
            structured_len = serde_json::to_string(&result).map(|s| s.len()).unwrap_or(0);
        }
        if structured_len > structured_budget {
            if let Some(map) = result.as_object_mut() {
                if map.remove("data").is_some() {
                    map.insert("dataOmitted".to_string(), Value::Bool(true));
                }
            }
            structured_len = serde_json::to_string(&result).map(|s| s.len()).unwrap_or(0);
        }
        if structured_len > structured_budget {
            // 极端兜底（如含超大未知顶层字段）：收敛为最小有界结构，数学保证 <= structured_budget
            let err_code = clip_str_by_json_bytes(
                result
                    .get("error")
                    .and_then(|e| e.get("code"))
                    .and_then(Value::as_str)
                    .unwrap_or("AGENT_ERROR"),
                128,
            );
            let err_msg = clip_str_by_json_bytes(
                result
                    .get("error")
                    .and_then(|e| e.get("message"))
                    .and_then(Value::as_str)
                    .unwrap_or("Agent Server请求未完成，错误对象超响应保护线已裁剪。"),
                1024,
            );
            let retryable = result
                .get("error")
                .and_then(|e| e.get("retryable"))
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let may_have_started = result
                .get("error")
                .and_then(|e| e.get("mayHaveStarted"))
                .and_then(Value::as_bool)
                .unwrap_or(false);
            result = json!({
                "ok": false,
                "error": {
                    "code": err_code,
                    "message": err_msg,
                    "retryable": retryable,
                    "mayHaveStarted": may_have_started,
                    "detailsTruncated": true,
                },
                "truncatedForLimit": true,
            });
            structured_len = serde_json::to_string(&result).map(|s| s.len()).unwrap_or(0);
        }
        let text_budget = hard_limit.saturating_sub(structured_len).saturating_sub(1024);
        let text_encoded_len = serde_json::to_string(&text).map(|s| s.len()).unwrap_or(text.len());
        if text_encoded_len > text_budget {
            let err_code = clip_str_by_json_bytes(
                result
                    .get("error")
                    .and_then(|e| e.get("code"))
                    .and_then(Value::as_str)
                    .unwrap_or("AGENT_ERROR"),
                128,
            );
            let err_msg = result
                .get("error")
                .and_then(|e| e.get("message"))
                .and_then(Value::as_str)
                .unwrap_or("请查看 structuredContent.error");
            let prefix = format!("### 调用未完成 (`{err_code}`)\n\n");
            let suffix = "\n\n（完整错误对象已保留在 structuredContent.error 中）";
            let fixed_json = serde_json::to_string(&format!("{prefix}{suffix}"))
                .map(|s| s.len())
                .unwrap_or(prefix.len() + suffix.len() + 16);
            let msg_budget = text_budget.saturating_sub(fixed_json);
            let short_msg = clip_str_by_json_bytes(err_msg, msg_budget);
            text = if short_msg.is_empty() {
                format!("### 调用未完成 (`{err_code}`)")
            } else {
                format!("{prefix}{short_msg}{suffix}")
            };
            // 二次复核：若 text_budget 极紧，再按整串精确字节裁切
            if serde_json::to_string(&text).map(|s| s.len()).unwrap_or(usize::MAX) > text_budget {
                text = clip_str_by_json_bytes(&text, text_budget.max(64));
            }
        }

        // 严守 12-04 通用业务错误规范：不设 MCP 协议层 isError: true，保留完整 structuredContent
        ToolCallOutput::ok(text, Some(result)).without_structured_text_mirror()
    }
}

/// 根据当前实时水位快照决定直连许可权重：
/// - 红灯（`PressureLevel::Red`）或操作系统低内存信号（`low_memory == true`）返回 `None`，严格回退 256MB 接纳闸；
/// - 黄灯（`PressureLevel::Yellow`）返回 `Some(YELLOW_PERMIT_WEIGHT)`（权重 4，上限 4 路）；
/// - 绿灯（`PressureLevel::Green`）返回 `Some(1)`（权重 1，上限 16 路）。
pub(crate) fn direct_permit_weight_for_pressure(snap: &AdmissionSnapshot) -> Option<u32> {
    if snap.pressure_level == PressureLevel::Red
        || snap.latest_sample.is_some_and(|s| s.low_memory)
    {
        return None;
    }
    Some(if snap.pressure_level == PressureLevel::Yellow {
        YELLOW_PERMIT_WEIGHT
    } else {
        1
    })
}

/// 尝试经纯 Rust 原生直连已运行 Agent Server 完成只读元信息查询；
/// 不满足白名单、处于红灯/低内存紧急态或现役服务未就绪时返回 `FallbackToColdBridge`。
pub async fn try_handle(
    ctx: &Arc<AppContext>,
    arguments: &Value,
    call_ctx: &ToolCallContext,
) -> DirectOutcome {
    if !direct_read_enabled() {
        return DirectOutcome::FallbackToColdBridge;
    }

    let call = match parse_direct_call(arguments) {
        DirectParse::Matched(c) => c,
        DirectParse::NotDirectAction => return DirectOutcome::FallbackToColdBridge,
        DirectParse::InvalidOuterParams(fields) => {
            let rpc_err = json!({
                "ok": false,
                "error": {
                    "code": "INVALID_PARAMS",
                    "message": "sandbox_agent参数不完整或含未知字段",
                    "retryable": false,
                    "mayHaveStarted": false,
                    "details": { "fields": fields }
                }
            });
            return DirectOutcome::Handled(present_direct_result_with_limit(
                rpc_err,
                ctx.config.hard_response_bytes,
            ));
        }
    };

    if is_cancelled(call_ctx) {
        return DirectOutcome::Handled(ToolCallOutput::business_error(
            "admission_aborted",
            "调用已取消，任务未启动。",
            false,
            None,
            None,
        ));
    }

    // 建连前预检请求体尺寸，避免超限大参白握手
    let params_bytes = serde_json::to_vec(&call.params).map(|v| v.len()).unwrap_or(usize::MAX);
    if params_bytes.saturating_add(REQUEST_ENVELOPE_RESERVE_BYTES) > MAX_FRAME_BYTES {
        let rpc_err = json!({
            "ok": false,
            "error": {
                "code": "FRAME_TOO_LARGE",
                "message": "控制请求超过单帧上限",
                "retryable": false,
                "mayHaveStarted": false,
                "details": {
                    "method": call.action,
                    "maxBytes": MAX_FRAME_BYTES,
                    "actualBytes": params_bytes,
                }
            }
        });
        return DirectOutcome::Handled(present_direct_result_with_limit(
            rpc_err,
            ctx.config.hard_response_bytes,
        ));
    }

    // 严守红灯与 Windows 低内存告警防线：红灯/低内存态不绕过接纳保护，回退接纳闸处理；
    // 黄灯态收紧直连并发至 4 路（权重 4），绿灯态 16 路（权重 1）。
    let snap = ctx.admission.snapshot();
    let Some(permit_weight) = direct_permit_weight_for_pressure(&snap) else {
        return DirectOutcome::FallbackToColdBridge;
    };

    let base_dir = ctx.config.sandbox_root.clone();
    let Some(data_dir) = default_agent_data_dir(&base_dir) else {
        return DirectOutcome::FallbackToColdBridge;
    };

    let total_timeout_ms = if matches!(call.action.as_str(), "models.list" | "models.get") {
        SLOW_READ_TIMEOUT_MS
    } else {
        DEFAULT_READ_TIMEOUT_MS
    };
    let deadline = Instant::now() + Duration::from_millis(total_timeout_ms);
    let connect_deadline = Instant::now() + Duration::from_millis(CONNECT_BUDGET_MS);

    let loaded = tokio::select! {
        biased;
        _ = wait_cancelled(call_ctx.cancelled.as_ref()) => {
            return DirectOutcome::Handled(ToolCallOutput::business_error(
                "admission_aborted",
                "调用已取消，任务未启动。",
                false,
                None,
                None,
            ));
        }
        res = tokio::time::timeout(
            connect_deadline.saturating_duration_since(Instant::now()),
            tokio::task::spawn_blocking(move || load_descriptor_and_secret(&data_dir, &base_dir))
        ) => {
            match res {
                Ok(Ok(Some(pair))) => pair,
                _ => return DirectOutcome::FallbackToColdBridge,
            }
        }
    };
    let (descriptor, secret) = loaded;

    let permit = tokio::select! {
        biased;
        _ = wait_cancelled(call_ctx.cancelled.as_ref()) => {
            return DirectOutcome::Handled(ToolCallOutput::business_error(
                "admission_aborted",
                "调用已取消，任务未启动。",
                false,
                None,
                None,
            ));
        }
        res = tokio::time::timeout(
            connect_deadline.saturating_duration_since(Instant::now()),
            DIRECT_CONCURRENCY_SEM.acquire_many(permit_weight)
        ) => {
            match res {
                Ok(Ok(p)) => p,
                _ => return DirectOutcome::FallbackToColdBridge,
            }
        }
    };

    let exec_result = {
        #[cfg(windows)]
        {
            match connect_pipe(
                &descriptor.endpoint,
                connect_deadline,
                call_ctx.cancelled.as_ref(),
            )
            .await
            {
                Ok(mut stream) => {
                    execute_over_stream(
                        &mut stream,
                        &descriptor,
                        &secret,
                        &call,
                        deadline,
                        total_timeout_ms,
                        call_ctx.cancelled.as_ref(),
                    )
                    .await
                }
                Err(e) => Err(e),
            }
        }
        #[cfg(not(windows))]
        {
            match connect_unix(
                &descriptor.endpoint,
                connect_deadline,
                call_ctx.cancelled.as_ref(),
            )
            .await
            {
                Ok(mut stream) => {
                    execute_over_stream(
                        &mut stream,
                        &descriptor,
                        &secret,
                        &call,
                        deadline,
                        total_timeout_ms,
                        call_ctx.cancelled.as_ref(),
                    )
                    .await
                }
                Err(e) => Err(e),
            }
        }
    };

    drop(permit);
    drop(secret);

    match exec_result {
        Ok(rpc_result) => DirectOutcome::Handled(present_direct_result_with_limit(
            rpc_result,
            ctx.config.hard_response_bytes,
        )),
        Err(DirectTransportError::Fallback) => DirectOutcome::FallbackToColdBridge,
        Err(DirectTransportError::CancelledBeforeSend) => {
            DirectOutcome::Handled(ToolCallOutput::business_error(
                "admission_aborted",
                "调用已取消，任务未启动。",
                false,
                None,
                None,
            ))
        }
        Err(DirectTransportError::CancelledAfterSend) => {
            let rpc_err = json!({
                "ok": false,
                "error": {
                    "code": "IPC_CANCELLED",
                    "message": "调用已取消，只读查询连接已断开。",
                    "retryable": true,
                    "mayHaveStarted": true,
                    "details": { "method": call.action }
                }
            });
            DirectOutcome::Handled(present_direct_result_with_limit(
                rpc_err,
                ctx.config.hard_response_bytes,
            ))
        }
        Err(DirectTransportError::Protocol {
            code,
            message,
            retryable,
            may_have_started,
            details,
        }) => {
            let rpc_err = json!({
                "ok": false,
                "error": {
                    "code": code,
                    "message": message,
                    "retryable": retryable,
                    "mayHaveStarted": may_have_started,
                    "details": details,
                }
            });
            DirectOutcome::Handled(present_direct_result_with_limit(
                rpc_err,
                ctx.config.hard_response_bytes,
            ))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    #[test]
    fn hmac_sha256_matches_rfc4231_vectors() {
        let mac2 = hmac_sha256(b"Jefe", b"what do ya want for nothing?");
        assert_eq!(
            hex_encode(&mac2),
            "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843"
        );
        let key6 = [0xaau8; 131];
        let mac6 = hmac_sha256(
            &key6,
            b"Test Using Larger Than Block-Size Key - Hash Key First",
        );
        assert_eq!(
            hex_encode(&mac6),
            "60e431591ee0b67f0d8a26aacbf5b77f8e0bc6213728c5140546040f0ee37f54"
        );
    }

    #[test]
    fn whitelist_strictly_blocks_writes_network_side_effect_and_conversation_methods() {
        assert_eq!(DIRECT_READ_ACTIONS.len(), 11);
        for allowed in DIRECT_READ_ACTIONS {
            assert!(is_direct_read_action(allowed), "expected allowed: {allowed}");
        }
        for blocked in [
            "server.tools.describe", // P0: 可按需启动 aerodesk.exe 或建连 Broker HTTP
            "profiles.put",
            "profiles.importSecret",
            "models.refresh",
            "conversations.create",
            "conversations.get",
            "conversations.export",
            "conversations.readHistory",
            "conversations.readArtifact",
            "conversations.countTokens",
            "runs.start",
            "runs.startInteractive",
            "runs.get",
            "runs.observe",
            "runs.cancel",
            "usage.overview",
            "server.readBatch",
            "server.shutdown",
            "events.subscribe",
        ] {
            assert!(
                !is_direct_read_action(blocked),
                "must NOT allow {blocked} on direct read path"
            );
        }
    }

    #[test]
    fn parse_direct_call_distinguishes_matched_invalid_outer_and_non_direct() {
        assert!(matches!(
            parse_direct_call(&json!({
                "action": "server.info",
                "callerHost": "antigravity",
                "callerConversationId": "conv-1"
            })),
            DirectParse::Matched(_)
        ));
        assert!(matches!(
            parse_direct_call(&json!({
                "action": "server.describeMethod",
                "callerHost": "codex",
                "callerConversationId": "conv-1",
                "params": { "method": "profiles.put" }
            })),
            DirectParse::Matched(_)
        ));
        // 白名单动作但外层非法：直接报 InvalidOuterParams（不唤醒冷桥）
        assert!(matches!(
            parse_direct_call(&json!({
                "action": "server.info",
                "callerHost": "antigravity",
                "callerConversationId": "conv-1",
                "extra": true
            })),
            DirectParse::InvalidOuterParams(_)
        ));
        assert!(matches!(
            parse_direct_call(&json!({
                "action": "server.info",
                "callerHost": "antigravity",
                "callerConversationId": "conv-1",
                "params": []
            })),
            DirectParse::InvalidOuterParams(_)
        ));
        assert!(matches!(
            parse_direct_call(&json!({
                "action": "server.info",
                "callerHost": "unknown",
                "callerConversationId": "conv-1"
            })),
            DirectParse::InvalidOuterParams(_)
        ));
        // 非白名单动作：NotDirectAction（走冷桥）
        assert!(matches!(
            parse_direct_call(&json!({
                "action": "profiles.put",
                "callerHost": "antigravity",
                "callerConversationId": "conv-1",
                "params": {}
            })),
            DirectParse::NotDirectAction
        ));
        assert!(matches!(
            parse_direct_call(&json!({
                "action": "server.tools.describe",
                "callerHost": "antigravity",
                "callerConversationId": "conv-1",
                "params": { "toolId": "aero-desk.desktop_status" }
            })),
            DirectParse::NotDirectAction
        ));
    }

    #[test]
    fn handshake_payload_uses_canonical_key_order() {
        let payload = handshake_payload("c-nonce", "s-nonce", "mcp-123").unwrap();
        assert_eq!(
            payload,
            r#"{"clientId":"mcp-123","clientNonce":"c-nonce","protocolVersion":1,"serverNonce":"s-nonce"}"#
        );
    }

    #[cfg(windows)]
    #[test]
    fn windows_endpoint_hash_matches_node_discovery_and_rejects_ambiguous_edge_paths() {
        let resolved = lexical_resolve_from(
            Path::new(r"C:\"),
            r"C:/Users/Example/.local/share/sandbox-agent/",
        )
        .unwrap();
        assert_eq!(
            endpoint_for_data_dir(&resolved),
            r"\\.\pipe\sandbox-agent-64ce85ee0cef0e70f1b5c7e31e59e149"
        );
        // 边缘路径安全回退 None（不产生失配哈希；含 base 正斜杠 UNC）
        assert!(lexical_resolve_from(Path::new(r"C:\work"), "C:rel").is_none());
        assert!(lexical_resolve_from(Path::new(r"C:\work"), "D:rel").is_none());
        assert!(lexical_resolve_from(Path::new(r"C:\work"), r"\\server\share").is_none());
        assert!(lexical_resolve_from(Path::new(r"C:\work"), r"\\?\C:\Users\Example").is_none());
        assert!(lexical_resolve_from(Path::new("//server/share"), "sub").is_none());
    }

    #[tokio::test]
    async fn read_bounded_line_rejects_oversized_and_truncated_eof_frames() {
        let mut cursor = Cursor::new(b"0123456789\n".to_vec());
        let mut leftover = Vec::new();
        let err = read_bounded_line(&mut cursor, &mut leftover, 8)
            .await
            .expect_err("must reject line > max_bytes");
        assert_eq!(err.kind(), std::io::ErrorKind::InvalidData);
        assert_eq!(err.to_string(), "frame_too_large");

        // 无换行截断 EOF 必须报错 UnexpectedEof（不误当作合法帧）
        let mut trunc = Cursor::new(b"{\"partial\":true".to_vec());
        let mut leftover_t = Vec::new();
        let err_eof = read_bounded_line(&mut trunc, &mut leftover_t, 64)
            .await
            .expect_err("must reject truncated EOF without newline");
        assert_eq!(err_eof.kind(), std::io::ErrorKind::UnexpectedEof);

        let mut cursor2 = Cursor::new(b"{\"ok\":true}\n".to_vec());
        let mut leftover2 = Vec::new();
        let line = read_bounded_line(&mut cursor2, &mut leftover2, 64)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(line, br#"{"ok":true}"#);
    }

    #[test]
    fn present_direct_result_enforces_hard_limit_and_matches_agent_contract() {
        let ok_out = present_direct_result_with_limit(
            json!({
                "ok": true,
                "data": { "serverVersion": "1.22.0" }
            }),
            1024 * 1024,
        )
        .into_mcp_result();
        assert!(ok_out.get("isError").is_none());
        assert_eq!(ok_out["structuredContent"]["ok"], json!(true));
        assert!(ok_out["structuredContent"].get("text").is_none());

        // 64 KiB 硬限下，40 KiB ok=true 若双份编码会超 80 KiB -> content[0].text 自动收拢为转传提示，总帧 <= 64 KiB
        let big_payload = "x".repeat(40 * 1024);
        let big_ok = present_direct_result_with_limit(
            json!({ "ok": true, "data": { "blob": big_payload } }),
            64 * 1024,
        )
        .into_mcp_result_with_limit(64 * 1024);
        assert_eq!(
            big_ok["content"][0]["text"],
            json!(LARGE_OK_TRANSFER_NOTICE)
        );
        assert!(serde_json::to_string(&big_ok).unwrap().len() <= 64 * 1024);

        // ok=false 大错误（45 KiB details + 25 KiB presentation）：优先剥除冗余 presentation 保住完整 details，总帧 <= 64 KiB
        let big_err_details = "e".repeat(45 * 1024);
        let big_pres = "p".repeat(25 * 1024);
        let big_err = present_direct_result_with_limit(
            json!({
                "ok": false,
                "error": {
                    "code": "E_BIG_TEST",
                    "message": "错误测试消息",
                    "retryable": false,
                    "mayHaveStarted": false,
                    "details": { "dump": big_err_details }
                },
                "presentation": { "text": big_pres }
            }),
            64 * 1024,
        )
        .into_mcp_result_with_limit(64 * 1024);
        assert!(big_err.get("isError").is_none());
        assert_eq!(big_err["structuredContent"]["ok"], json!(false));
        assert_eq!(big_err["structuredContent"]["presentationOmitted"], json!(true));
        assert_eq!(
            big_err["structuredContent"]["error"]["details"]["dump"]
                .as_str()
                .map(str::len),
            Some(45 * 1024)
        );
        assert!(big_err["content"][0]["text"]
            .as_str()
            .is_some_and(|s| s.contains("错误测试消息")));
        assert!(serde_json::to_string(&big_err).unwrap().len() <= 64 * 1024);

        // 极端超大 error.details（80 KiB > 64 KiB）：自动裁剪 details 保住有界帧
        let huge_err = present_direct_result_with_limit(
            json!({
                "ok": false,
                "error": {
                    "code": "E_HUGE_TEST",
                    "message": "极端大错",
                    "retryable": false,
                    "details": { "dump": "h".repeat(80 * 1024) }
                }
            }),
            64 * 1024,
        )
        .into_mcp_result_with_limit(64 * 1024);
        assert_eq!(huge_err["structuredContent"]["error"]["details"]["truncated"], json!(true));
        assert!(serde_json::to_string(&huge_err).unwrap().len() <= 64 * 1024);

        // 极端超大 ok=false 附带 70 KiB data 与未知大字段 + 中文/控制字符长消息与超长错误码：仍严格 <= 64 KiB
        let exotic_msg = "中\"\\\x01".repeat(200);
        let huge_data_err = present_direct_result_with_limit(
            json!({
                "ok": false,
                "data": { "giant": "d".repeat(70 * 1024) },
                "extraGiantField": "x".repeat(70 * 1024),
                "error": {
                    "code": "C".repeat(300),
                    "message": exotic_msg,
                    "retryable": false,
                    "details": { "k": "v".repeat(61 * 1024) }
                }
            }),
            64 * 1024,
        )
        .into_mcp_result_with_limit(64 * 1024);
        assert!(huge_data_err.get("isError").is_none());
        assert_eq!(huge_data_err["structuredContent"]["ok"], json!(false));
        assert!(serde_json::to_string(&huge_data_err).unwrap().len() <= 64 * 1024);

        // 临界边界：structuredContent 贴近 62.5 KiB 且 message 含 300 个需 6 字节转义的控制字符，总帧仍严格 <= 64 KiB
        let edge_err = present_direct_result_with_limit(
            json!({
                "ok": false,
                "error": {
                    "code": "E_EDGE_ESCAPED",
                    "message": "\x01".repeat(350),
                    "retryable": false,
                    "details": { "pad": "a".repeat(62_500) }
                }
            }),
            64 * 1024,
        )
        .into_mcp_result_with_limit(64 * 1024);
        assert!(edge_err.get("isError").is_none());
        assert!(serde_json::to_string(&edge_err).unwrap().len() <= 64 * 1024);

        // 单份 ok=true 自身超 64 KiB 硬限：转为明确 RESPONSE_TOO_LARGE 业务错且总帧 <= 64 KiB
        let huge_ok = present_direct_result_with_limit(
            json!({ "ok": true, "data": { "blob": "z".repeat(70 * 1024) } }),
            64 * 1024,
        )
        .into_mcp_result_with_limit(64 * 1024);
        assert!(huge_ok.get("isError").is_none());
        assert_eq!(huge_ok["structuredContent"]["ok"], json!(false));
        assert_eq!(
            huge_ok["structuredContent"]["error"]["code"],
            json!("RESPONSE_TOO_LARGE")
        );
        assert!(serde_json::to_string(&huge_ok).unwrap().len() <= 64 * 1024);
    }

    #[tokio::test]
    async fn execute_over_duplex_completes_hmac_handshake_skips_notification_and_returns_result() {
        let (mut client_end, mut server_end) = tokio::io::duplex(16 * 1024);
        let secret_bytes = [0x42u8; 32];
        let descriptor = ServerDescriptor {
            schema_version: 1,
            server_instance_id: "inst-abc".into(),
            pid: 9999,
            endpoint: r"\\.\pipe\sandbox-agent-test".into(),
            protocol_version: 1,
            credential_ref: "control.key".into(),
            principal_id: "principal-xyz".into(),
            data_dir: r"C:\Users\Example\.local\share\sandbox-agent".into(),
        };
        let call = ParsedDirectCall {
            action: "server.info".into(),
            caller_host: "antigravity".into(),
            caller_conversation_id: "conv-direct-test".into(),
            params: json!({}),
        };

        let server_task = tokio::spawn(async move {
            let mut leftover = Vec::new();
            let line1 = read_bounded_line(&mut server_end, &mut leftover, 4096)
                .await
                .unwrap()
                .unwrap();
            let req1: Value = serde_json::from_slice(&line1).unwrap();
            assert_eq!(req1["method"], "server.hello");
            let cid = req1["params"]["clientId"].as_str().unwrap().to_string();
            let cnonce = req1["params"]["clientNonce"].as_str().unwrap().to_string();
            let snonce = "c2VydmVyLW5vbmNlLXRlc3Q=";
            let resp1 = json!({
                "jsonrpc": "2.0",
                "id": req1["id"],
                "result": {
                    "ok": true,
                    "data": {
                        "protocolVersion": 1,
                        "serverVersion": "1.22.0",
                        "serverInstanceId": "inst-abc",
                        "serverNonce": snonce,
                        "principalId": "principal-xyz"
                    }
                }
            });
            server_end
                .write_all(format!("{resp1}\n").as_bytes())
                .await
                .unwrap();

            let line2 = read_bounded_line(&mut server_end, &mut leftover, 4096)
                .await
                .unwrap()
                .unwrap();
            let req2: Value = serde_json::from_slice(&line2).unwrap();
            assert_eq!(req2["method"], "server.authenticate");
            let expected_payload = handshake_payload(&cnonce, snonce, &cid).unwrap();
            let expected_mac =
                BASE64_STANDARD.encode(hmac_sha256(&secret_bytes, expected_payload.as_bytes()));
            assert_eq!(req2["params"]["authProof"], expected_mac);
            let resp2 = json!({
                "jsonrpc": "2.0",
                "id": req2["id"],
                "result": {
                    "ok": true,
                    "data": {
                        "authenticated": true,
                        "principalId": "principal-xyz",
                        "clientId": cid
                    }
                }
            });
            server_end
                .write_all(format!("{resp2}\n").as_bytes())
                .await
                .unwrap();

            let line3 = read_bounded_line(&mut server_end, &mut leftover, 4096)
                .await
                .unwrap()
                .unwrap();
            let req3: Value = serde_json::from_slice(&line3).unwrap();
            assert_eq!(req3["method"], "server.info");
            let notif = json!({"jsonrpc": "2.0", "method": "events.notification", "params": {"subscriptionId": "sub-1"}});
            let resp3 = json!({
                "jsonrpc": "2.0",
                "id": req3["id"],
                "result": {
                    "ok": true,
                    "data": { "serverVersion": "1.22.0", "pid": 9999 }
                }
            });
            server_end
                .write_all(format!("{notif}\n{resp3}\n").as_bytes())
                .await
                .unwrap();
        });

        let cancelled = AtomicBool::new(false);
        let secret = SecretGuard(secret_bytes);
        let res = execute_over_stream(
            &mut client_end,
            &descriptor,
            &secret,
            &call,
            Instant::now() + Duration::from_secs(5),
            5_000,
            &cancelled,
        )
        .await;
        server_task.await.unwrap();
        let val = res.ok().expect("direct call should succeed");
        assert_eq!(val["ok"], json!(true));
        assert_eq!(val["data"]["serverVersion"], json!("1.22.0"));
    }

    #[tokio::test]
    async fn execute_over_duplex_returns_ipc_unavailable_not_fallback_when_disconnected_after_auth() {
        let (mut client_end, mut server_end) = tokio::io::duplex(8192);
        let secret_bytes = [0x33u8; 32];
        let descriptor = ServerDescriptor {
            schema_version: 1,
            server_instance_id: "inst-abc".into(),
            pid: 9999,
            endpoint: r"\\.\pipe\sandbox-agent-test".into(),
            protocol_version: 1,
            credential_ref: "control.key".into(),
            principal_id: "principal-xyz".into(),
            data_dir: r"C:\Users\Example\.local\share\sandbox-agent".into(),
        };
        let call = ParsedDirectCall {
            action: "models.list".into(),
            caller_host: "antigravity".into(),
            caller_conversation_id: "conv-eof-test".into(),
            params: json!({ "profileId": "p1" }),
        };

        let server_task = tokio::spawn(async move {
            let mut leftover = Vec::new();
            let line1 = read_bounded_line(&mut server_end, &mut leftover, 4096)
                .await
                .unwrap()
                .unwrap();
            let req1: Value = serde_json::from_slice(&line1).unwrap();
            let cid = req1["params"]["clientId"].as_str().unwrap().to_string();
            let snonce = "c2VydmVyLW5vbmNlLWVvZg==";
            let resp1 = json!({
                "jsonrpc": "2.0", "id": req1["id"],
                "result": { "ok": true, "data": { "protocolVersion": 1, "serverInstanceId": "inst-abc", "serverNonce": snonce, "principalId": "principal-xyz" } }
            });
            server_end.write_all(format!("{resp1}\n").as_bytes()).await.unwrap();

            let line2 = read_bounded_line(&mut server_end, &mut leftover, 4096)
                .await
                .unwrap()
                .unwrap();
            let req2: Value = serde_json::from_slice(&line2).unwrap();
            let resp2 = json!({
                "jsonrpc": "2.0", "id": req2["id"],
                "result": { "ok": true, "data": { "authenticated": true, "principalId": "principal-xyz", "clientId": cid } }
            });
            server_end.write_all(format!("{resp2}\n").as_bytes()).await.unwrap();

            // 收到业务请求后模拟服务端 >1MiB socket.destroy() 直接断连
            let _ = read_bounded_line(&mut server_end, &mut leftover, 4096).await;
            drop(server_end);
        });

        let cancelled = AtomicBool::new(false);
        let secret = SecretGuard(secret_bytes);
        let res = execute_over_stream(
            &mut client_end,
            &descriptor,
            &secret,
            &call,
            Instant::now() + Duration::from_secs(5),
            5_000,
            &cancelled,
        )
        .await;
        server_task.await.unwrap();
        // 绝不 Fallback 重复执行，必须直返 IPC_UNAVAILABLE 且标记 may_have_started=true
        assert!(matches!(
            res,
            Err(DirectTransportError::Protocol {
                ref code,
                may_have_started: true,
                ..
            }) if code == "IPC_UNAVAILABLE"
        ));
    }

    #[test]
    fn pressure_gate_blocks_red_and_low_memory_and_weights_yellow_vs_green() {
        use crate::admission::AdmissionLimits;
        use crate::win_job::SystemMemorySample;

        let make_snap = |level: PressureLevel, low_mem: Option<bool>| AdmissionSnapshot {
            limits: AdmissionLimits::from_env(),
            pressure_level: level,
            latest_sample: low_mem.map(|lm| SystemMemorySample {
                physical_total_mb: 16384,
                physical_available_mb: if level == PressureLevel::Red { 256 } else { 4096 },
                commit_limit_mb: 32768,
                commit_available_mb: if level == PressureLevel::Red { 512 } else { 8192 },
                high_memory: !lm,
                low_memory: lm,
                observed_at_ms: 1,
            }),
            sample_age_ms: Some(10),
            active_reserved_mb: 0,
            startup_reserved_mb: 0,
            active_leases: 0,
            observed_memory_mb: 0.0,
            peak_reserved_mb: 0,
            queued: 0,
            peak_queued: 0,
            wait_completed: 0,
            wait_timed_out: 0,
            wait_cancelled: 0,
            avg_wait_ms: 0,
            max_wait_ms: 0,
            recovery_pending: false,
            recovery_failed: false,
        };

        assert_eq!(
            direct_permit_weight_for_pressure(&make_snap(PressureLevel::Red, Some(false))),
            None,
            "Red watermark must fall back to admission gate"
        );
        assert_eq!(
            direct_permit_weight_for_pressure(&make_snap(PressureLevel::Green, Some(true))),
            None,
            "Windows low_memory signal must fall back even if level reports Green"
        );
        assert_eq!(
            direct_permit_weight_for_pressure(&make_snap(PressureLevel::Yellow, Some(false))),
            Some(YELLOW_PERMIT_WEIGHT),
            "Yellow watermark must use weighted permit (4 => max 4 concurrent)"
        );
        assert_eq!(
            direct_permit_weight_for_pressure(&make_snap(PressureLevel::Green, Some(false))),
            Some(1),
            "Green watermark must allow full concurrency weight 1 (max 16)"
        );
        assert_eq!(
            direct_permit_weight_for_pressure(&make_snap(PressureLevel::Yellow, None)),
            Some(YELLOW_PERMIT_WEIGHT),
            "Missing sample defaults to Yellow weight"
        );
    }

    #[tokio::test]
    async fn execute_over_duplex_falls_back_on_instance_mismatch_or_wrong_type() {
        let (mut client_end, mut server_end) = tokio::io::duplex(4096);
        let descriptor = ServerDescriptor {
            schema_version: 1,
            server_instance_id: "inst-expected".into(),
            pid: 9999,
            endpoint: r"\\.\pipe\sandbox-agent-test".into(),
            protocol_version: 1,
            credential_ref: "control.key".into(),
            principal_id: "principal-xyz".into(),
            data_dir: r"C:\Users\Example\.local\share\sandbox-agent".into(),
        };
        let call = ParsedDirectCall {
            action: "server.info".into(),
            caller_host: "antigravity".into(),
            caller_conversation_id: "conv-direct-test".into(),
            params: json!({}),
        };
        tokio::spawn(async move {
            let mut leftover = Vec::new();
            let line1 = read_bounded_line(&mut server_end, &mut leftover, 4096)
                .await
                .unwrap()
                .unwrap();
            let req1: Value = serde_json::from_slice(&line1).unwrap();
            // 故意传非字符串类型 serverInstanceId: 123，必须严格拒绝回退
            let resp1 = json!({
                "jsonrpc": "2.0",
                "id": req1["id"],
                "result": {
                    "ok": true,
                    "data": {
                        "protocolVersion": 1,
                        "serverInstanceId": 123,
                        "serverNonce": "c2VydmVyLW5vbmNl",
                        "principalId": "principal-xyz"
                    }
                }
            });
            let _ = server_end.write_all(format!("{resp1}\n").as_bytes()).await;
        });

        let cancelled = AtomicBool::new(false);
        let secret = SecretGuard([0x11u8; 32]);
        let res = execute_over_stream(
            &mut client_end,
            &descriptor,
            &secret,
            &call,
            Instant::now() + Duration::from_secs(5),
            5_000,
            &cancelled,
        )
        .await;
        assert!(matches!(res, Err(DirectTransportError::Fallback)));
    }

    #[test]
    fn load_descriptor_and_secret_rejects_tampered_endpoint_credential_ref_and_dead_pid() {
        let base = std::env::temp_dir().join(format!("sb-agent-direct-unit-{}", Uuid::new_v4()));
        let runtime = base.join("runtime");
        std::fs::create_dir_all(&runtime).unwrap();
        let cwd = std::env::current_dir().unwrap();
        let resolved = lexical_resolve_from(&cwd, &base.to_string_lossy()).unwrap();
        let expected_ep = endpoint_for_data_dir(&resolved);
        let key_path = runtime.join("control.key");
        let valid_key = BASE64_STANDARD.encode([0x5au8; 32]);
        std::fs::write(&key_path, format!("{valid_key}\n")).unwrap();

        let valid_desc = json!({
            "schemaVersion": 1,
            "serverInstanceId": "inst-1",
            "pid": std::process::id(),
            "endpoint": expected_ep,
            "protocolVersion": 1,
            "credentialRef": key_path.to_string_lossy(),
            "principalId": "principal-1",
            "dataDir": resolved.to_string_lossy(),
        });
        std::fs::write(runtime.join("server.json"), valid_desc.to_string()).unwrap();
        assert!(load_descriptor_and_secret(&resolved, &cwd).is_some());

        // 死 PID 必须拒绝并回退
        let mut dead_pid = valid_desc.clone();
        dead_pid["pid"] = json!(999_999_991u64);
        std::fs::write(runtime.join("server.json"), dead_pid.to_string()).unwrap();
        assert!(load_descriptor_and_secret(&resolved, &cwd).is_none());

        // 篡改 endpoint 必须拒绝并回退
        let mut bad_ep = valid_desc.clone();
        bad_ep["endpoint"] = json!(r"\\.\pipe\rogue-pipe");
        std::fs::write(runtime.join("server.json"), bad_ep.to_string()).unwrap();
        assert!(load_descriptor_and_secret_with_pid_check(&resolved, &cwd, false).is_none());

        // 篡改 credentialRef 指向别处必须拒绝并回退
        let mut bad_cred = valid_desc.clone();
        bad_cred["credentialRef"] = json!(base.join("other.key").to_string_lossy());
        std::fs::write(runtime.join("server.json"), bad_cred.to_string()).unwrap();
        assert!(load_descriptor_and_secret_with_pid_check(&resolved, &cwd, false).is_none());

        // 损坏 control.key 长度必须拒绝并回退
        std::fs::write(runtime.join("server.json"), valid_desc.to_string()).unwrap();
        std::fs::write(&key_path, "not-a-valid-base64-key").unwrap();
        assert!(load_descriptor_and_secret_with_pid_check(&resolved, &cwd, false).is_none());

        let _ = std::fs::remove_dir_all(&base);
    }
}
