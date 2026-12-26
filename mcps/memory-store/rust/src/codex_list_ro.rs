use std::cmp::Reverse;
use std::collections::{HashMap, HashSet};
use std::env;
use std::fs;
use std::io::{self, BufRead};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use chrono::{DateTime, SecondsFormat, Utc};
use rusqlite::{config::DbConfig, Connection, OpenFlags};
use serde_json::{Map, Value};

use crate::query_ro::{append_timing, text_result, ReadOnlyOutcome};
use crate::stamp::{stamp_path, FileStamp};
use crate::store_ro::{canonical_workspace_path, parse_iso_timestamp_ms, slice_utf16, utf16_len};

const DEFAULT_CODEX_METADATA_LIMIT: usize = 20_000;
const MAX_METADATA_THREAD_LIMIT: usize = 1_000_000;
const DEFAULT_TITLE_MAX_CHARS: usize = 120;
const SQLITE_BUSY_TIMEOUT_MS: u64 = 1500;
const MAX_SESSION_INDEX_CACHE_BYTES: u64 = 16 * 1024 * 1024;
const JS_DATE_MAX_MS: i64 = 8_640_000_000_000_000;
const MIN_NATIVE_DEADLINE_MS: i64 = 2_000;

#[derive(Debug, Clone)]
struct SessionIndexEntry {
    thread_name: String,
    updated_at_ms: Option<i64>,
}

struct CachedSessionIndex {
    path: PathBuf,
    stamp: FileStamp,
    entries: Arc<HashMap<String, SessionIndexEntry>>,
}

/// Codex 元数据只读缓存（仅缓存 `session_index.jsonl`，带五元组失效检测；`gc` 时清空）。
pub struct CodexReadOnlyCache {
    session_index: Mutex<Option<CachedSessionIndex>>,
}

impl CodexReadOnlyCache {
    pub fn new() -> Self {
        Self {
            session_index: Mutex::new(None),
        }
    }

    pub fn clear(&self) {
        *self.session_index.lock().unwrap_or_else(|e| e.into_inner()) = None;
    }

    fn read_session_index(&self, path: &Path) -> io::Result<Arc<HashMap<String, SessionIndexEntry>>> {
        let stamp_before = match stamp_path(path) {
            Ok(s) => s,
            Err(e) if e.kind() == io::ErrorKind::NotFound => {
                *self.session_index.lock().unwrap_or_else(|e| e.into_inner()) = None;
                return Ok(Arc::new(HashMap::new()));
            }
            Err(e) => return Err(e),
        };

        {
            let guard = self.session_index.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(ref cached) = *guard {
                if cached.path == path && cached.stamp.matches_cached(&stamp_before) {
                    return Ok(Arc::clone(&cached.entries));
                }
            }
        }

        let file = match fs::File::open(path) {
            Ok(f) => f,
            Err(e) if e.kind() == io::ErrorKind::NotFound => {
                *self.session_index.lock().unwrap_or_else(|e| e.into_inner()) = None;
                return Ok(Arc::new(HashMap::new()));
            }
            Err(e) => return Err(e),
        };
        let reader = io::BufReader::new(file);
        let mut entries = HashMap::new();
        for line_res in reader.lines() {
            let line = line_res?;
            if let Some((id, entry)) = parse_session_index_line(&line) {
                entries.insert(id, entry);
            }
        }

        let entries = Arc::new(entries);
        if stamp_before.size <= MAX_SESSION_INDEX_CACHE_BYTES {
            if let Ok(stamp_after) = stamp_path(path) {
                if stamp_before.matches_cached(&stamp_after) {
                    *self.session_index.lock().unwrap_or_else(|e| e.into_inner()) = Some(CachedSessionIndex {
                        path: path.to_path_buf(),
                        stamp: stamp_after,
                        entries: Arc::clone(&entries),
                    });
                }
            }
        }
        Ok(entries)
    }
}

#[derive(Debug, Clone)]
struct CodexThreadRow {
    id: String,
    cwd: String,
    title: String,
    model: Option<String>,
    reasoning_effort: Option<String>,
    agent_nickname: Option<String>,
    agent_role: Option<String>,
    updated_at_ms: Option<i64>,
    parent_conversation_id: Option<String>,
    is_child_thread: bool,
}

#[derive(Debug, Clone)]
struct CodexCandidate {
    id: String,
    title: String,
    workspace: String,
    updated_at: String,
    updated_at_ms: i64,
    detail: String,
    agent_role: Option<String>,
    agent_nickname: Option<String>,
    parent_conversation_id: Option<String>,
    is_child_thread: bool,
}

#[derive(Debug, Clone)]
struct ParsedListArgs {
    query: Option<String>,
    mode: String,
    source: String,
    workspaces: Vec<String>,
    workspace_mode: String,
    workspace_scope: String,
    thread_mode: Option<String>,
    parent_conversation_id: Option<String>,
    parent_query: Option<String>,
    parent_data_chain: Option<String>,
    conversation_ids: Option<Vec<String>>,
    limit: Option<usize>,
    candidate_limit: Option<usize>,
    use_path_a: bool,
}

fn resolve_codex_home() -> Option<PathBuf> {
    let home = env::var_os("USERPROFILE").or_else(|| env::var_os("HOME"))?;
    if home.is_empty() {
        return None;
    }
    Some(PathBuf::from(home).join(".codex"))
}

fn read_strict_positive_int_env(name: &str, fallback: usize) -> usize {
    env::var(name)
        .ok()
        .and_then(|s| s.trim().parse::<f64>().ok())
        .filter(|v| v.is_finite() && *v >= 1.0 && v.fract() == 0.0 && *v <= MAX_METADATA_THREAD_LIMIT as f64)
        .map(|v| v as usize)
        .unwrap_or(fallback)
}

fn title_max_chars() -> usize {
    read_strict_positive_int_env("MEMORY_STORE_CONVERSATION_LIST_TITLE_MAX_CHARS", DEFAULT_TITLE_MAX_CHARS).max(20)
}

fn codex_metadata_thread_limit() -> usize {
    for key in [
        "MEMORY_STORE_CODEX_METADATA_THREAD_LIMIT",
        "MEMORY_STORE_CONVERSATION_METADATA_THREAD_LIMIT",
    ] {
        if let Ok(raw) = env::var(key) {
            if let Ok(v) = raw.trim().parse::<f64>() {
                if v.is_finite() && v >= 1.0 && v.fract() == 0.0 && v <= MAX_METADATA_THREAD_LIMIT as f64 {
                    return (v as usize).clamp(1, MAX_METADATA_THREAD_LIMIT);
                }
            }
        }
    }
    DEFAULT_CODEX_METADATA_LIMIT
}

fn parse_session_index_line(line: &str) -> Option<(String, SessionIndexEntry)> {
    let trimmed = line.trim();
    if trimmed.is_empty() {
        return None;
    }
    let val: Value = serde_json::from_str(trimmed).ok()?;
    let obj = val.as_object()?;
    let id = obj
        .get("id")
        .and_then(|v| v.as_str())
        .or_else(|| obj.get("thread_id").and_then(|v| v.as_str()))
        .or_else(|| obj.get("session_id").and_then(|v| v.as_str()))
        .unwrap_or("");
    let thread_name = obj
        .get("thread_name")
        .and_then(|v| v.as_str())
        .map(|s| s.trim())
        .or_else(|| obj.get("title").and_then(|v| v.as_str()).map(|s| s.trim()))
        .unwrap_or("");
    if id.is_empty() || thread_name.is_empty() {
        return None;
    }
    let updated_at_ms = ["updated_at", "updatedAt", "last_active_at", "lastActivityAt"]
        .iter()
        .find_map(|k| obj.get(*k).and_then(parse_timestamp_ms_val));
    Some((
        id.to_string(),
        SessionIndexEntry {
            thread_name: thread_name.to_string(),
            updated_at_ms,
        },
    ))
}

fn parse_timestamp_ms_val(v: &Value) -> Option<i64> {
    if let Some(n) = v.as_i64() {
        return Some(n);
    }
    if let Some(f) = v.as_f64() {
        if f.is_finite() {
            return Some(f as i64);
        }
    }
    if let Some(s) = v.as_str() {
        let trimmed = s.trim();
        if !trimmed.is_empty() {
            return parse_iso_timestamp_ms(trimmed);
        }
    }
    None
}

fn iso_from_ms(ms: Option<i64>) -> (String, i64) {
    let Some(v) = ms else {
        return (String::new(), 0);
    };
    if v == 0 || !(-JS_DATE_MAX_MS..=JS_DATE_MAX_MS).contains(&v) {
        return (String::new(), 0);
    }
    match DateTime::<Utc>::from_timestamp_millis(v) {
        Some(dt) => (dt.to_rfc3339_opts(SecondsFormat::Millis, true), v),
        None => (String::new(), 0),
    }
}

#[cfg(windows)]
mod win_nfkc {
    const NORMALIZATION_KC: i32 = 5;
    const ERROR_INSUFFICIENT_BUFFER: i32 = 122;

    #[link(name = "kernel32")]
    extern "system" {
        fn NormalizeString(
            norm_form: i32,
            lp_src_string: *const u16,
            cw_src_length: i32,
            lp_dst_string: *mut u16,
            cw_dst_length: i32,
        ) -> i32;
        fn GetLastError() -> i32;
    }

    pub fn normalize_nfkc(input: &str) -> String {
        let src: Vec<u16> = input.encode_utf16().collect();
        if src.is_empty() || src.len() > (i32::MAX as usize / 4) {
            return input.to_string();
        }
        let src_len = src.len() as i32;
        // 首次估计输出容量（绝大多数字符串 NFKC 后 <= 原长度 + 16）
        let mut cap = src.len() + 16;
        for _ in 0..4 {
            let mut dst = vec![0u16; cap];
            let written = unsafe {
                NormalizeString(
                    NORMALIZATION_KC,
                    src.as_ptr(),
                    src_len,
                    dst.as_mut_ptr(),
                    dst.len() as i32,
                )
            };
            if written > 0 {
                return String::from_utf16_lossy(&dst[..written as usize]);
            }
            let err = unsafe { GetLastError() };
            if err == ERROR_INSUFFICIENT_BUFFER && written < 0 {
                let needed = (-written) as usize;
                cap = needed.max(cap.saturating_mul(2));
                continue;
            }
            break;
        }
        input.to_string()
    }
}

/// 严格等价于 JS `input.toLowerCase().normalize("NFKC").replace(/[^\p{L}\p{N}]+/gu, "")`：
/// - 纯 ASCII 走零分配快速路径；
/// - 含非 ASCII 时直接调用 Windows 系统原生 `kernel32!NormalizeString(NormalizationKC)` 完整标准 NFKC，零外部依赖、零新 DLL。
fn normalize_conversation_query(input: &str) -> String {
    if input.is_ascii() {
        let mut out = String::with_capacity(input.len());
        for b in input.bytes() {
            let lb = b.to_ascii_lowercase();
            if lb.is_ascii_alphanumeric() {
                out.push(lb as char);
            }
        }
        return out;
    }
    let lowered = input.to_lowercase();
    #[cfg(windows)]
    let normalized = win_nfkc::normalize_nfkc(&lowered);
    #[cfg(not(windows))]
    let normalized = lowered;

    let mut out = String::with_capacity(normalized.len());
    for ch in normalized.chars() {
        if ch.is_alphanumeric() {
            out.push(ch);
        }
    }
    out
}

fn is_han(ch: char) -> bool {
    matches!(
        ch as u32,
        0x3007
            | 0x3400..=0x4DBF
            | 0x4E00..=0x9FFF
            | 0xF900..=0xFAFF
            | 0x20000..=0x2A6DF
            | 0x2A700..=0x2B73F
            | 0x2B740..=0x2B81F
            | 0x2B820..=0x2CEAF
            | 0x2CEB0..=0x323AF
    )
}

fn is_useful_query_term(term: &str) -> bool {
    if term.is_empty() {
        return false;
    }
    if utf16_len(term) >= 2 {
        return true;
    }
    if let Some(c0) = term.chars().next() {
        if c0.is_ascii_lowercase() || c0.is_ascii_digit() {
            return false;
        }
        return matches!(c0 as u32, 0x3400..=0x9FFF);
    }
    false
}

fn split_conversation_query_terms(input: &str) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut terms = Vec::new();
    for raw in input.trim().split_whitespace() {
        let norm = normalize_conversation_query(raw);
        if !is_useful_query_term(&norm) {
            continue;
        }
        if seen.insert(norm.clone()) {
            terms.push(norm);
        }
    }
    terms
}

fn is_uuid_36(s: &str) -> bool {
    let b = s.as_bytes();
    if b.len() != 36 {
        return false;
    }
    for (i, &c) in b.iter().enumerate() {
        if matches!(i, 8 | 13 | 18 | 23) {
            if c != b'-' {
                return false;
            }
        } else if !c.is_ascii_hexdigit() {
            return false;
        }
    }
    true
}

fn is_lowercase_uuid_36(s: &str) -> bool {
    is_uuid_36(s) && s.bytes().all(|b| !b.is_ascii_uppercase())
}

fn codex_direct_list_query_id(query: &str) -> Option<String> {
    let trimmed = query.trim();
    let stripped = if trimmed
        .as_bytes()
        .get(..16)
        .map(|b| b.eq_ignore_ascii_case(b"codex://threads/"))
        == Some(true)
    {
        &trimmed[16..]
    } else {
        trimmed
    };
    if is_uuid_36(stripped) {
        Some(stripped.to_ascii_lowercase())
    } else {
        None
    }
}

/// 严格取值：与 Zod `.optional()` 一致，显式传入 `Value::Null` 直接判 Err 交回 Node Zod 报错。
fn opt_str<'a>(obj: &'a Map<String, Value>, key: &str) -> Result<Option<&'a str>, ()> {
    match obj.get(key) {
        None => Ok(None),
        Some(Value::String(s)) => Ok(Some(s.as_str())),
        _ => Err(()),
    }
}

fn opt_str_vec(obj: &Map<String, Value>, key: &str) -> Result<Option<Vec<String>>, ()> {
    match obj.get(key) {
        None => Ok(None),
        Some(Value::Array(arr)) => {
            let mut out = Vec::with_capacity(arr.len());
            for item in arr {
                let Some(s) = item.as_str() else {
                    return Err(());
                };
                out.push(s.to_string());
            }
            Ok(Some(out))
        }
        _ => Err(()),
    }
}

fn opt_pos_int(obj: &Map<String, Value>, key: &str) -> Result<Option<usize>, ()> {
    match obj.get(key) {
        None => Ok(None),
        Some(Value::Number(n)) if !n.is_f64() => {
            if let Some(i) = n.as_i64() {
                if i >= 1 && i <= MAX_METADATA_THREAD_LIMIT as i64 {
                    return Ok(Some(i as usize));
                }
            }
            Err(())
        }
        _ => Err(()),
    }
}

fn is_allowed_native_list_key(key: &str) -> bool {
    matches!(
        key,
        "action"
            | "query"
            | "mode"
            | "source"
            | "chain"
            | "dataChain"
            | "modelChain"
            | "dataChains"
            | "workspaces"
            | "workspaceMode"
            | "workspaceScope"
            | "threadMode"
            | "parentConversationId"
            | "parentQuery"
            | "parentDataChain"
            | "conversationIds"
            | "limit"
            | "maxFiles"
            | "deadlineMs"
            | "sourceFailureMode"
            | "contextProbe"
    )
}

fn is_valid_chain_input(s: &str) -> bool {
    matches!(
        s,
        "auto"
            | "antigravity"
            | "codex"
            | "claude-code"
            | "cc"
            | "windsurf"
            | "wsf"
            | "dsh"
            | "deepseek-harness"
            | "grok"
            | "agy"
    )
}

fn is_valid_data_chain_input(s: &str) -> bool {
    matches!(
        s,
        "auto" | "antigravity" | "codex" | "claude-code" | "cc" | "windsurf" | "wsf" | "dsh" | "deepseek-harness"
    )
}

fn is_valid_model_chain_input(s: &str) -> bool {
    matches!(s, "auto" | "antigravity" | "codex" | "claude-code" | "cc" | "grok" | "agy")
}

fn normalize_data_chain(raw: &str) -> Option<&'static str> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "auto" => Some("auto"),
        "antigravity" => Some("antigravity"),
        "codex" => Some("codex"),
        "claude-code" | "cc" => Some("claude-code"),
        "windsurf" | "wsf" => Some("windsurf"),
        "dsh" | "deepseek-harness" => Some("dsh"),
        _ => None,
    }
}

/// 严格白名单校验 `conversation_read_original(action="list")` 参数并判断是否满足 M2 纯 Codex SQLite 直出条件。
/// 凡含白名单外字段（避免镜像 68 个 Zod 字段漂移）、显式 `null`、非法类型/枚举、短超时 `<2000ms`、非纯小写 UUID `conversationIds` 或非纯 codex 源，一律返回 `None` 交回 Node。
fn parse_native_codex_list_args(args: &Value) -> Option<ParsedListArgs> {
    let obj = args.as_object()?;

    // 严格白名单 + 拒收任意 Value::Null（Zod .optional() 拒绝 null）
    for (k, v) in obj {
        if !is_allowed_native_list_key(k) || v.is_null() {
            return None;
        }
    }

    if opt_str(obj, "action").ok()? != Some("list") {
        return None;
    }

    if let Some(cp) = opt_str(obj, "contextProbe").ok()? {
        if !cp.trim().is_empty() {
            return None;
        }
    }

    let query = opt_str(obj, "query").ok()?.map(|s| s.to_string());

    let mode = match opt_str(obj, "mode").ok()? {
        None => "auto".to_string(),
        Some(m) if matches!(m, "auto" | "exact" | "fuzzy" | "smart") => m.to_string(),
        _ => return None,
    };

    let source = match opt_str(obj, "source").ok()? {
        None => "auto".to_string(),
        Some("auto") => "auto".to_string(),
        Some("local") => "local".to_string(),
        _ => return None,
    };

    let chain = match opt_str(obj, "chain").ok()? {
        None => "auto",
        Some(c) if is_valid_chain_input(c) => c,
        _ => return None,
    };
    let data_chain_raw = match opt_str(obj, "dataChain").ok()? {
        None => None,
        Some(c) if is_valid_data_chain_input(c) => Some(c),
        _ => return None,
    };
    if let Some(mc) = opt_str(obj, "modelChain").ok()? {
        if !is_valid_model_chain_input(mc) {
            return None;
        }
    }

    // 复刻 resolveChainSplit({ chain, dataChain, modelChain }).dataChain
    let resolved_data_chain = if let Some(dc) = data_chain_raw {
        normalize_data_chain(dc)?.to_string()
    } else if matches!(chain, "grok" | "agy") {
        "auto".to_string()
    } else {
        normalize_data_chain(chain)?.to_string()
    };

    let data_chains = opt_str_vec(obj, "dataChains").ok()?;
    if let Some(ref dcs) = data_chains {
        for item in dcs {
            if !is_valid_data_chain_input(item) {
                return None;
            }
        }
    }

    let workspaces = opt_str_vec(obj, "workspaces").ok()?.unwrap_or_default();
    let workspace_mode = match opt_str(obj, "workspaceMode").ok()? {
        None => "contains".to_string(),
        Some(m) if matches!(m, "contains" | "exact" | "under" | "any" | "all") => m.to_string(),
        _ => return None,
    };
    let workspace_scope = match opt_str(obj, "workspaceScope").ok()? {
        None => "any".to_string(),
        Some(s) if matches!(s, "any" | "primary") => s.to_string(),
        _ => return None,
    };

    let thread_mode = match opt_str(obj, "threadMode").ok()? {
        None => None,
        Some(m) if matches!(m, "main" | "children" | "all") => Some(m.to_string()),
        _ => return None,
    };
    let parent_conversation_id = opt_str(obj, "parentConversationId").ok()?.map(|s| s.to_string());
    let parent_query = opt_str(obj, "parentQuery").ok()?.map(|s| s.to_string());
    let parent_data_chain = match opt_str(obj, "parentDataChain").ok()? {
        None => None,
        Some(p) if is_valid_data_chain_input(p) => Some(p.to_string()),
        _ => return None,
    };

    let conversation_ids = opt_str_vec(obj, "conversationIds").ok()?;
    if let Some(ref ids) = conversation_ids {
        // Node conversation-filter.ts:997 用严格 === 比对 item.id（小写 36 位 UUID），非纯小写 UUID（含 codex://threads/ 前缀或大写）一律交回 Node 保持精确一致
        if ids.iter().any(|s| !is_lowercase_uuid_36(s)) {
            return None;
        }
    }

    let limit = opt_pos_int(obj, "limit").ok()?;
    let candidate_limit = opt_pos_int(obj, "maxFiles").ok()?;

    if let Some(dl) = obj.get("deadlineMs") {
        let n = dl.as_number()?;
        if n.is_f64() {
            return None;
        }
        let v = n.as_i64()?;
        // 低于 2000ms 的严苛短超时交回 Node 以产出 partialCandidateDeadlineResult
        if !(MIN_NATIVE_DEADLINE_MS..=600_000).contains(&v) {
            return None;
        }
    }

    match opt_str(obj, "sourceFailureMode").ok()? {
        None => {}
        Some(m) if matches!(m, "warn" | "fail") => {}
        _ => return None,
    }

    // 2. 判定源是否严格唯一为 ["codex"]
    let has_data_chains = data_chains.as_ref().map(|v| !v.is_empty()).unwrap_or(false);
    if has_data_chains {
        let dcs = data_chains.as_ref()?;
        let mut uniq = Vec::new();
        for item in dcs {
            let norm = normalize_data_chain(item)?;
            if norm == "auto" {
                // auto 会展开为五源
                return None;
            }
            if !uniq.contains(&norm) {
                uniq.push(norm);
            }
        }
        if uniq != ["codex"] {
            return None;
        }
    } else if resolved_data_chain != "codex" {
        // dataChain="auto" 在路径 B 可能优先选 Antigravity LS，不在此猜测，安全交回 Node
        return None;
    }

    // 3. 精确复刻 conversation.ts:2144 的路径 A vs 路径 B 判定
    let query_empty = query.as_deref().map(|s| s.trim().is_empty()).unwrap_or(true);
    let has_conv_ids = conversation_ids.as_ref().map(|v| !v.is_empty()).unwrap_or(false);
    let has_workspaces = !workspaces.is_empty();
    let has_thread_mode = thread_mode.is_some();
    let has_parent_id = parent_conversation_id
        .as_deref()
        .map(|s| !s.is_empty())
        .unwrap_or(false);
    let has_parent_query = parent_query
        .as_deref()
        .map(|s| !s.is_empty())
        .unwrap_or(false);

    let use_path_a = (query_empty && resolved_data_chain != "auto" && source != "ls")
        || has_conv_ids
        || source == "local"
        || has_data_chains
        || has_workspaces
        || has_thread_mode
        || has_parent_id
        || has_parent_query;

    // 路径 B 的特殊回退门禁
    if !use_path_a {
        if mode == "smart" {
            return None;
        }
        let q = query.as_deref().unwrap_or("");
        let direct_id = codex_direct_list_query_id(q);
        let list_q = direct_id.as_deref().unwrap_or(q);
        if normalize_conversation_query(list_q).is_empty() {
            return None;
        }
    }

    Some(ParsedListArgs {
        query,
        mode,
        source,
        workspaces,
        workspace_mode,
        workspace_scope,
        thread_mode,
        parent_conversation_id,
        parent_query,
        parent_data_chain,
        conversation_ids,
        limit,
        candidate_limit,
        use_path_a,
    })
}

/// 同步快速预判（供 `protocol.rs` 在进队列前决定走 Rust 原生还是直派 Node，避免双排队）。
pub fn is_likely_native_codex_list(args: &Value) -> bool {
    parse_native_codex_list_args(args).is_some()
}

fn encode_sqlite_uri_path(path: &Path) -> Option<String> {
    let abs = if path.is_absolute() {
        path.to_path_buf()
    } else {
        fs::canonicalize(path).ok()?
    };
    let raw = abs.to_str()?;
    let stripped = if let Some(rest) = raw.strip_prefix(r"\\?\UNC\") {
        format!("//{rest}")
    } else if let Some(rest) = raw.strip_prefix(r"\\?\") {
        rest.to_string()
    } else {
        raw.to_string()
    };
    let normalized = stripped.replace('\\', "/");
    let mut encoded = String::with_capacity(normalized.len() + 16);
    for ch in normalized.chars() {
        match ch {
            '%' => encoded.push_str("%25"),
            '?' => encoded.push_str("%3F"),
            '#' => encoded.push_str("%23"),
            _ => encoded.push(ch),
        }
    }
    if encoded.starts_with('/') {
        Some(format!("file://{encoded}"))
    } else {
        Some(format!("file:///{encoded}"))
    }
}

fn sqlite_sidecar_path(db_path: &Path, suffix: &str) -> PathBuf {
    let mut os = db_path.as_os_str().to_os_string();
    os.push(suffix);
    PathBuf::from(os)
}

/// 严格 0 写盘打开 SQLite（根治 0B `-wal` 与孤立 `-shm` 侧文件创建，并显式禁 close checkpoint）：
/// 1. 若无非空 `-wal`（包含：无 `-wal` 无 `-shm`、0B `-wal` 无 `-shm`、或无 `-wal` 有残留 `-shm`）：
///    一律以 `mode=ro&immutable=1` URI 打开，杜绝 SQLite 在 `~/.codex` 新建 `-wal`/`-shm` 或扩写 32KB；
/// 2. 若 `-wal` 非空但 `-shm` 缺失（崩溃残留未恢复 WAL）：拒绝触发 WAL 恢复建 `-shm`，报错退回 Node；
/// 3. 若 `-wal` 非空且 `-shm` 存在（Codex 活跃运行态）：与 Node Python `sqlite3.connect(?mode=ro)` 同口径只读打开最新 WAL 快照，并启用 `SQLITE_DBCONFIG_NO_CKPT_ON_CLOSE`。
fn open_sqlite_readonly(db_path: &Path) -> Result<Connection, rusqlite::Error> {
    let wal_path = sqlite_sidecar_path(db_path, "-wal");
    let shm_path = sqlite_sidecar_path(db_path, "-shm");
    let wal_meta = fs::metadata(&wal_path).ok();
    let wal_nonempty = wal_meta.as_ref().map(|m| m.len() > 0).unwrap_or(false);
    let shm_exists = shm_path.exists();

    if wal_nonempty && !shm_exists {
        return Err(rusqlite::Error::InvalidPath(db_path.to_path_buf()));
    }

    let use_immutable = (!wal_nonempty && !shm_exists) || (wal_meta.is_none() && shm_exists);
    let conn = if use_immutable {
        let base_uri = encode_sqlite_uri_path(db_path)
            .ok_or_else(|| rusqlite::Error::InvalidPath(db_path.to_path_buf()))?;
        let uri = format!("{base_uri}?mode=ro&immutable=1");
        Connection::open_with_flags(
            uri,
            OpenFlags::SQLITE_OPEN_READ_ONLY
                | OpenFlags::SQLITE_OPEN_NO_MUTEX
                | OpenFlags::SQLITE_OPEN_URI,
        )?
    } else {
        Connection::open_with_flags(
            db_path,
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )?
    };
    let _ = conn.set_db_config(DbConfig::SQLITE_DBCONFIG_NO_CKPT_ON_CLOSE, true);
    conn.busy_timeout(Duration::from_millis(SQLITE_BUSY_TIMEOUT_MS))?;
    conn.execute_batch("PRAGMA query_only = ON; BEGIN;")?;
    Ok(conn)
}

fn has_thread_spawn_edges_table(conn: &Connection) -> bool {
    conn.query_row(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='thread_spawn_edges'",
        [],
        |row| row.get::<_, i64>(0),
    )
    .is_ok()
}

/// 在同一只读事务内为已查出的线程集合加载父关系（彻底消除 LEFT JOIN 一对多重复行问题，同时小集合走主键/索引 IN 点查保住 5–15ms 极速）。
fn attach_parents_in_txn(
    conn: &Connection,
    rows: &mut [CodexThreadRow],
) -> Result<(), rusqlite::Error> {
    if rows.is_empty() || !has_thread_spawn_edges_table(conn) {
        return Ok(());
    }
    let mut parent_map: HashMap<String, String> = HashMap::new();
    if rows.len() <= 200 {
        let placeholders = (1..=rows.len())
            .map(|i| format!("?{i}"))
            .collect::<Vec<_>>()
            .join(",");
        let sql = format!(
            "SELECT child_thread_id, parent_thread_id FROM thread_spawn_edges WHERE child_thread_id IN ({placeholders})"
        );
        let mut stmt = conn.prepare(&sql)?;
        let id_refs: Vec<&dyn rusqlite::ToSql> =
            rows.iter().map(|r| &r.id as &dyn rusqlite::ToSql).collect();
        let mut qrows = stmt.query(id_refs.as_slice())?;
        while let Some(row) = qrows.next()? {
            let child: Option<String> = row.get(0)?;
            let parent: Option<String> = row.get(1)?;
            if let (Some(c), Some(p)) = (child, parent) {
                if !c.is_empty() && !p.is_empty() {
                    parent_map.insert(c, p);
                }
            }
        }
    } else {
        let mut stmt = conn.prepare(
            "SELECT child_thread_id, parent_thread_id FROM thread_spawn_edges",
        )?;
        let mut qrows = stmt.query([])?;
        while let Some(row) = qrows.next()? {
            let child: Option<String> = row.get(0)?;
            let parent: Option<String> = row.get(1)?;
            if let (Some(c), Some(p)) = (child, parent) {
                if !c.is_empty() && !p.is_empty() {
                    parent_map.insert(c, p);
                }
            }
        }
    }

    for r in rows.iter_mut() {
        if let Some(pid) = parent_map.get(&r.id) {
            r.parent_conversation_id = Some(pid.clone());
            r.is_child_thread = true;
        }
    }
    Ok(())
}

fn map_thread_row_no_parent(
    row: &rusqlite::Row<'_>,
    session_index: &HashMap<String, SessionIndexEntry>,
) -> Result<CodexThreadRow, rusqlite::Error> {
    let id: String = row.get(0)?;
    let cwd: String = row.get::<_, Option<String>>(1)?.unwrap_or_default();
    let sqlite_title: String = row.get::<_, Option<String>>(2)?.unwrap_or_default();
    let model: Option<String> = row.get(3)?;
    let reasoning_effort: Option<String> = row.get(4)?;
    let agent_nickname: Option<String> = row.get(5)?;
    let agent_role: Option<String> = row.get(6)?;
    let sqlite_updated_ms: Option<i64> = row.get(7)?;

    let (title, updated_at_ms) = if let Some(entry) = session_index.get(&id) {
        (
            entry.thread_name.clone(),
            sqlite_updated_ms.or(entry.updated_at_ms),
        )
    } else {
        (sqlite_title, sqlite_updated_ms)
    };

    Ok(CodexThreadRow {
        id,
        cwd,
        title,
        model,
        reasoning_effort,
        agent_nickname,
        agent_role,
        updated_at_ms,
        parent_conversation_id: None,
        is_child_thread: false,
    })
}

fn query_threads_in_txn(
    conn: &Connection,
    limit: usize,
    session_index: &HashMap<String, SessionIndexEntry>,
) -> Result<Vec<CodexThreadRow>, rusqlite::Error> {
    let safe_limit = limit.clamp(1, MAX_METADATA_THREAD_LIMIT) as i64;
    // 小 limit（<=500）用 CAST(archived AS INTEGER)=0 抑制低选择度 idx_threads_archived，走 idx_threads_updated_at_ms 倒序早停（~5-30ms），同时兼容 TEXT archived 列；
    // 大 limit（全库定位）用 archived=0 走顺序页扫描避免随机回表抖动；精简 SQL 列省去未使用的 rollout_path/source 读取。
    let sql = if limit <= 500 {
        "SELECT id, cwd, title, model, reasoning_effort, \
                agent_nickname, agent_role, updated_at_ms \
         FROM threads WHERE CAST(archived AS INTEGER) = 0 ORDER BY updated_at_ms DESC LIMIT ?1"
    } else {
        "SELECT id, cwd, title, model, reasoning_effort, \
                agent_nickname, agent_role, updated_at_ms \
         FROM threads WHERE archived = 0 ORDER BY updated_at_ms DESC LIMIT ?1"
    };
    let mut stmt = conn.prepare(sql)?;
    let mut out = Vec::new();
    let rows = stmt.query_map([safe_limit], |row| map_thread_row_no_parent(row, session_index))?;
    for item in rows {
        out.push(item?);
    }
    drop(stmt);
    attach_parents_in_txn(conn, &mut out)?;
    Ok(out)
}

fn query_codex_threads_list(
    db_path: &Path,
    limit: usize,
    session_index: &HashMap<String, SessionIndexEntry>,
) -> Result<Vec<CodexThreadRow>, rusqlite::Error> {
    let conn = open_sqlite_readonly(db_path)?;
    let out = query_threads_in_txn(&conn, limit, session_index)?;
    let _ = conn.execute_batch("ROLLBACK;");
    Ok(out)
}

fn query_threads_by_ids_in_txn(
    conn: &Connection,
    ids: &[String],
    session_index: &HashMap<String, SessionIndexEntry>,
) -> Result<Option<Vec<CodexThreadRow>>, rusqlite::Error> {
    let mut exact_stmt = conn.prepare(
        "SELECT id, cwd, title, model, reasoning_effort, \
                agent_nickname, agent_role, updated_at_ms \
         FROM threads WHERE id = ?1 LIMIT 1",
    )?;
    let mut out = Vec::with_capacity(ids.len());
    for raw_id in ids {
        let trimmed = raw_id.trim();
        let found: Option<CodexThreadRow> = exact_stmt
            .query_row([trimmed], |row| map_thread_row_no_parent(row, session_index))
            .ok();
        match found {
            Some(row) => out.push(row),
            None => {
                drop(exact_stmt);
                return Ok(None);
            }
        }
    }
    drop(exact_stmt);
    attach_parents_in_txn(conn, &mut out)?;
    Ok(Some(out))
}

fn query_codex_threads_by_ids(
    db_path: &Path,
    ids: &[String],
    session_index: &HashMap<String, SessionIndexEntry>,
) -> Result<Option<Vec<CodexThreadRow>>, rusqlite::Error> {
    let conn = open_sqlite_readonly(db_path)?;
    let out = query_threads_by_ids_in_txn(&conn, ids, session_index)?;
    let _ = conn.execute_batch("ROLLBACK;");
    Ok(out)
}

enum PathBSnapshotOutcome {
    Rows(Vec<CodexThreadRow>),
    NeedsNodeFallback,
}

/// 路径 B 单连接单快照：查活跃线程并在同一只读事务内检测归档/超 LIMIT/`session_index` 重命名精确穿透，彻底消除双开连接与快照漂移。
fn query_codex_path_b_snapshot(
    db_path: &Path,
    raw_query: &str,
    direct_id: Option<&str>,
    limit: usize,
    session_index: &HashMap<String, SessionIndexEntry>,
) -> Result<PathBSnapshotOutcome, rusqlite::Error> {
    let conn = open_sqlite_readonly(db_path)?;
    if let Some(uid) = direct_id {
        let res = match query_threads_by_ids_in_txn(&conn, &[uid.to_string()], session_index)? {
            Some(rows) => PathBSnapshotOutcome::Rows(rows),
            None => PathBSnapshotOutcome::NeedsNodeFallback,
        };
        let _ = conn.execute_batch("ROLLBACK;");
        return Ok(res);
    }

    let trimmed = raw_query.trim();
    let query_lower = trimmed.to_lowercase();
    let is_hex_prefix = !query_lower.is_empty()
        && query_lower.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-');

    // 1. 先检查活跃线程主集合
    let rows = query_threads_in_txn(&conn, limit, session_index)?;
    let loaded_ids: HashSet<&str> = rows.iter().map(|r| r.id.as_str()).collect();

    // 2. 检查 session_index.jsonl 中是否有精确重命名标题指向不在活跃结果集内的线程（含已归档或超出 LIMIT）
    if !query_lower.is_empty() {
        for (id, entry) in session_index {
            if !loaded_ids.contains(id.as_str()) && entry.thread_name.to_lowercase() == query_lower {
                let _ = conn.execute_batch("ROLLBACK;");
                return Ok(PathBSnapshotOutcome::NeedsNodeFallback);
            }
        }
    }

    // 3. 在同一事务内检查已归档线程是否存在精确 ID / 任意长度 hex 前缀 / 完整 Unicode 小写标题命中
    if !query_lower.is_empty() {
        let mut arch_stmt = conn.prepare("SELECT id, title FROM threads WHERE archived != 0")?;
        let mut arch_rows = arch_stmt.query([])?;
        while let Some(row) = arch_rows.next()? {
            let aid: String = row.get(0)?;
            let atitle: String = row.get::<_, Option<String>>(1)?.unwrap_or_default();
            let aid_low = aid.to_ascii_lowercase();
            if aid_low == query_lower
                || (is_hex_prefix && aid_low.starts_with(&query_lower))
                || atitle.to_lowercase() == query_lower
            {
                drop(arch_rows);
                drop(arch_stmt);
                let _ = conn.execute_batch("ROLLBACK;");
                return Ok(PathBSnapshotOutcome::NeedsNodeFallback);
            }
        }
        drop(arch_rows);
        drop(arch_stmt);

        // 4. 若活跃线程达到自定义小 LIMIT 上限，检查超出 LIMIT 的活跃线程是否存在精确 ID/前缀/标题穿透
        if rows.len() >= limit {
            let prefix_pat = if is_hex_prefix {
                format!("{query_lower}%")
            } else {
                String::new()
            };
            let mut extra_stmt = conn.prepare(
                "SELECT id, title FROM threads WHERE archived = 0 AND (lower(id) = ?1 OR lower(title) = ?1 OR (?2 != '' AND lower(id) LIKE ?2))",
            )?;
            let mut extra_rows = extra_stmt.query([&query_lower, &prefix_pat])?;
            while let Some(row) = extra_rows.next()? {
                let eid: String = row.get(0)?;
                if !loaded_ids.contains(eid.as_str()) {
                    drop(extra_rows);
                    drop(extra_stmt);
                    let _ = conn.execute_batch("ROLLBACK;");
                    return Ok(PathBSnapshotOutcome::NeedsNodeFallback);
                }
            }
        }
    }

    let _ = conn.execute_batch("ROLLBACK;");
    Ok(PathBSnapshotOutcome::Rows(rows))
}

fn candidate_from_row(row: &CodexThreadRow) -> CodexCandidate {
    let (updated_at, updated_at_ms) = iso_from_ms(row.updated_at_ms);
    let mut detail_parts: Vec<String> = Vec::new();
    if let Some(ref role) = row.agent_role {
        if !role.is_empty() {
            detail_parts.push(format!("agent={role}"));
        }
    }
    if row.is_child_thread {
        detail_parts.push("childThread".to_string());
    }
    if let Some(ref pid) = row.parent_conversation_id {
        if !pid.is_empty() {
            detail_parts.push(format!("parentConversationId={pid}"));
        }
    }
    if let Some(ref m) = row.model {
        if !m.is_empty() {
            detail_parts.push(m.clone());
        }
    }
    if let Some(ref eff) = row.reasoning_effort {
        if !eff.is_empty() {
            detail_parts.push(eff.clone());
        }
    }

    CodexCandidate {
        id: row.id.clone(),
        title: row.title.clone(),
        workspace: row.cwd.clone(),
        updated_at,
        updated_at_ms,
        detail: detail_parts.join(" / "),
        agent_role: row.agent_role.clone().filter(|s| !s.is_empty()),
        agent_nickname: row.agent_nickname.clone().filter(|s| !s.is_empty()),
        parent_conversation_id: row.parent_conversation_id.clone().filter(|s| !s.is_empty()),
        is_child_thread: row.is_child_thread,
    }
}

/// 单次列表请求内有效的工作区与规范化去重缓存（用完即释放，零跨请求脏读）。
#[derive(Default)]
struct QueryNormMemo {
    canonical_ws: HashMap<String, String>,
    norm_ws: HashMap<String, String>,
    norm_fields_by_id: HashMap<String, PrecomputedNorm>,
}

#[derive(Clone)]
struct PrecomputedNorm {
    id: String,
    title: String,
    workspace: String,
    agent: String,
}

impl QueryNormMemo {
    fn canonical_workspace<'a>(&'a mut self, raw: &str) -> &'a str {
        if !self.canonical_ws.contains_key(raw) {
            let val = canonical_workspace_path(raw);
            self.canonical_ws.insert(raw.to_string(), val);
        }
        self.canonical_ws.get(raw).map(|s| s.as_str()).unwrap_or("")
    }

    fn normalized_workspace(&mut self, raw: &str) -> String {
        if let Some(existing) = self.norm_ws.get(raw) {
            return existing.clone();
        }
        let val = normalize_conversation_query(raw);
        self.norm_ws.insert(raw.to_string(), val.clone());
        val
    }

    fn precompute_candidate(&mut self, item: &CodexCandidate) -> PrecomputedNorm {
        if let Some(existing) = self.norm_fields_by_id.get(&item.id) {
            return existing.clone();
        }
        let id = normalize_conversation_query(&item.id);
        let title = normalize_conversation_query(&item.title);
        let workspace = self.normalized_workspace(&item.workspace);
        let agent = if item.agent_role.is_none() && item.agent_nickname.is_none() {
            String::new()
        } else {
            normalize_conversation_query(&format!(
                "{}\n{}",
                item.agent_role.as_deref().unwrap_or(""),
                item.agent_nickname.as_deref().unwrap_or("")
            ))
        };
        let norm = PrecomputedNorm {
            id,
            title,
            workspace,
            agent,
        };
        self.norm_fields_by_id.insert(item.id.clone(), norm.clone());
        norm
    }
}

fn precomputed_haystack_contains(norm: &PrecomputedNorm, nq: &str, terms: &[String]) -> bool {
    let mut joined = String::with_capacity(
        norm.id.len() + norm.title.len() + norm.workspace.len() + norm.agent.len(),
    );
    joined.push_str(&norm.id);
    joined.push_str(&norm.title);
    joined.push_str(&norm.workspace);
    joined.push_str(&norm.agent);
    joined.contains(nq) || query_terms_match(&joined, terms)
}

fn query_terms_match(haystack: &str, terms: &[String]) -> bool {
    terms.len() > 1 && terms.iter().any(|t| haystack.contains(t.as_str()))
}

fn candidate_matches_query_path_a(
    item: &CodexCandidate,
    nq: &str,
    fuzzy_nq: &str,
    terms: &[String],
    mode: &str,
    memo: &mut QueryNormMemo,
) -> bool {
    if nq.is_empty() {
        return true;
    }
    let norm = memo.precompute_candidate(item);
    precomputed_haystack_contains(&norm, nq, terms)
        || ((mode == "auto" || mode == "fuzzy")
            && conversation_title_matches_fuzzy_norm(&norm.title, fuzzy_nq))
}

fn candidate_matches_query_direct(
    item: &CodexCandidate,
    nq: &str,
    terms: &[String],
    memo: &mut QueryNormMemo,
) -> bool {
    if nq.is_empty() {
        return true;
    }
    let norm = memo.precompute_candidate(item);
    precomputed_haystack_contains(&norm, nq, terms)
}

fn conversation_title_matches_fuzzy_norm(title_norm: &str, needle_norm: &str) -> bool {
    let needle_u16 = utf16_len(needle_norm);
    let title_u16 = utf16_len(title_norm);
    let needle: Vec<char> = needle_norm.chars().collect();
    if needle_u16 < 4 || !needle.iter().any(|&c| is_han(c)) || title_u16 < needle_u16 {
        return false;
    }
    if (needle_u16 as f64) / (title_u16 as f64) < 0.65 {
        return false;
    }
    let mut matched = 0usize;
    for ch in title_norm.chars() {
        if ch == needle[matched] {
            matched += 1;
            if matched == needle.len() {
                return true;
            }
        }
    }
    false
}

fn candidate_query_priority_from_norm(norm: &PrecomputedNorm, nq: &str, terms: &[String]) -> u8 {
    if nq.is_empty() {
        return 9;
    }
    if norm.id == nq {
        return 0;
    }
    if utf16_len(nq) >= 8 && norm.id.starts_with(nq) {
        return 1;
    }
    if norm.title == nq {
        return 2;
    }
    if norm.title.contains(nq) {
        return 3;
    }
    // aliases (4, 5) 在 Codex 上始终为空
    if norm.workspace.contains(nq) {
        return 6;
    }
    if query_terms_match(&norm.title, terms) {
        return 7;
    }
    if query_terms_match(&norm.workspace, terms) {
        return 8;
    }
    if query_terms_match(&norm.agent, terms) {
        return 9;
    }
    // 原 haystack = "{id}\n{title}\n\n{workspace}\n\n{agent}"，terms 均不含 \n，逐字段匹配完全等价
    if terms.len() > 1
        && terms.iter().any(|t| {
            norm.id.contains(t.as_str())
                || norm.title.contains(t.as_str())
                || norm.workspace.contains(t.as_str())
                || norm.agent.contains(t.as_str())
        })
    {
        return 10;
    }
    11
}

fn workspace_single_match(cand: &str, req: &str, mode: &str) -> bool {
    if mode == "exact" {
        return cand == req;
    }
    if mode == "under" {
        return cand == req || cand.starts_with(&format!("{req}/")) || cand.starts_with(&format!("{req}\\"));
    }
    cand == req
        || cand.starts_with(&format!("{req}/"))
        || cand.starts_with(&format!("{req}\\"))
        || req.starts_with(&format!("{cand}/"))
        || req.starts_with(&format!("{cand}\\"))
}

fn workspace_matches_precomputed(
    candidate_ws: &str,
    has_requested: bool,
    canonical_reqs: &[String],
    mode: &str,
    memo: &mut QueryNormMemo,
) -> bool {
    if !has_requested {
        return true;
    }
    let cand = memo.canonical_workspace(candidate_ws);
    if cand.is_empty() {
        return false;
    }
    if canonical_reqs.is_empty() {
        return true;
    }
    let single_mode = if mode == "any" || mode == "all" {
        "contains"
    } else {
        mode
    };
    if mode == "all" {
        canonical_reqs.iter().all(|r| workspace_single_match(cand, r, single_mode))
    } else {
        canonical_reqs.iter().any(|r| workspace_single_match(cand, r, single_mode))
    }
}

fn clone_with_child_match_path_a(parent: &CodexCandidate, child: &CodexCandidate) -> CodexCandidate {
    let child_title = if !child.title.is_empty() {
        child.title.as_str()
    } else if let Some(ref nick) = child.agent_nickname {
        nick.as_str()
    } else {
        child.id.as_str()
    };
    let mut parts = Vec::new();
    if !parent.detail.is_empty() {
        parts.push(parent.detail.clone());
    }
    parts.push(format!("matchedChildConversationId={}", child.id));
    if !child_title.is_empty() {
        parts.push(format!("matchedChildTitle={}", slice_utf16(child_title, 80)));
    }
    let mut cloned = parent.clone();
    cloned.detail = parts.join(" / ");
    cloned
}

fn clone_with_child_match_path_b(parent: &CodexCandidate, child: &CodexCandidate) -> CodexCandidate {
    let mut parts = Vec::new();
    if !parent.detail.is_empty() {
        parts.push(parent.detail.clone());
    }
    parts.push(format!("matchedChildConversationId={}", child.id));
    if !child.title.is_empty() {
        parts.push(format!("matchedChildTitle={}", slice_utf16(&child.title, 80)));
    }
    let mut cloned = parent.clone();
    cloned.detail = parts.join(" / ");
    cloned
}

fn format_list_title(title: &str, max_chars: usize) -> String {
    let raw = if title.is_empty() { "(无标题)" } else { title };
    let normalized = raw.split_whitespace().collect::<Vec<_>>().join(" ");
    let normalized = if normalized.is_empty() {
        "(无标题)".to_string()
    } else {
        normalized
    };
    if utf16_len(&normalized) <= max_chars {
        return normalized;
    }
    let prefix = slice_utf16(&normalized, max_chars.saturating_sub(19).max(1));
    format!("{}… [titleTruncated]", prefix.trim_end())
}

fn format_display_title(item: &CodexCandidate, max_chars: usize) -> String {
    let base = format_list_title(&item.title, max_chars);
    if item.agent_role.is_some() || item.agent_nickname.is_some() {
        let role = item
            .agent_role
            .as_deref()
            .or(item.agent_nickname.as_deref())
            .unwrap_or("subagent");
        format!("子代理对话({role})：{base}")
    } else {
        base
    }
}

fn format_workspace_line(ws: &str) -> String {
    let trimmed = ws.trim();
    if trimmed.is_empty() {
        String::new()
    } else {
        format!("\n   工作区: {trimmed}")
    }
}

fn run_path_a(
    cache: &CodexReadOnlyCache,
    db_path: &Path,
    session_index_path: &Path,
    parsed: &ParsedListArgs,
    started_ms: i64,
) -> ReadOnlyOutcome {
    let source_limit = parsed.limit.unwrap_or(8).max(1);

    // threadMode=children 且 parentDataChain 指定为非 codex（含 auto）时按 L919 返回 0 候选
    if parsed.thread_mode.as_deref() == Some("children") {
        if let Some(ref pdc) = parsed.parent_data_chain {
            if normalize_data_chain(pdc) != Some("codex") {
                return ReadOnlyOutcome::Handled(render_path_a(
                    parsed,
                    &[],
                    0,
                    &[],
                    false,
                    started_ms,
                ));
            }
        }
    }

    let Ok(session_index) = cache.read_session_index(session_index_path) else {
        return ReadOnlyOutcome::DelegateToNode;
    };

    let fetch_limit = if let Some(cl) = parsed.candidate_limit {
        cl.clamp(1, DEFAULT_CODEX_METADATA_LIMIT)
    } else {
        let base_limit = (source_limit * 3).max(50);
        let needs_metadata_locate = parsed
            .query
            .as_deref()
            .map(|s| !s.trim().is_empty())
            .unwrap_or(false)
            || !parsed.workspaces.is_empty()
            || parsed
                .parent_conversation_id
                .as_deref()
                .map(|s| !s.trim().is_empty())
                .unwrap_or(false)
            || parsed
                .parent_query
                .as_deref()
                .map(|s| !s.trim().is_empty())
                .unwrap_or(false)
            || parsed.thread_mode.as_deref() == Some("children");
        if needs_metadata_locate {
            base_limit.max(codex_metadata_thread_limit())
        } else {
            base_limit
        }
    };

    let raw_rows: Vec<CodexThreadRow> = if let Some(ref conv_ids) = parsed.conversation_ids {
        if !conv_ids.is_empty() {
            match query_codex_threads_by_ids(db_path, conv_ids, &session_index) {
                Ok(Some(rows)) => rows,
                _ => return ReadOnlyOutcome::DelegateToNode,
            }
        } else {
            match query_codex_threads_list(db_path, fetch_limit, &session_index) {
                Ok(rows) => rows,
                Err(_) => return ReadOnlyOutcome::DelegateToNode,
            }
        }
    } else {
        match query_codex_threads_list(db_path, fetch_limit, &session_index) {
            Ok(rows) => rows,
            Err(_) => return ReadOnlyOutcome::DelegateToNode,
        }
    };

    let mut warnings: Vec<String> = Vec::new();
    let has_conv_ids = parsed
        .conversation_ids
        .as_ref()
        .map(|v| !v.is_empty())
        .unwrap_or(false);
    if raw_rows.len() >= fetch_limit && !has_conv_ids {
        warnings.push("candidate_limit: source enumeration may be incomplete".to_string());
    }

    let raw: Vec<CodexCandidate> = raw_rows.iter().map(candidate_from_row).collect();

    // A P1-4：source="local" 且带 workspaces 时，若存在空 cwd 线程，Node 会探测正文并产出 workspace_unknown:<id> warning -> 安全退 Node
    if parsed.source == "local"
        && !parsed.workspaces.is_empty()
        && raw.iter().any(|c| c.workspace.is_empty())
    {
        return ReadOnlyOutcome::DelegateToNode;
    }

    let nq = parsed
        .query
        .as_deref()
        .map(normalize_conversation_query)
        .unwrap_or_default();
    let fuzzy_nq = if nq.is_empty() {
        String::new()
    } else {
        // 严格对齐旧路径 conversation_title_matches_fuzzy_query(title, nq) 对 nq 的二次规范化
        // （如 Windows NFKC 将 ℡ 展开为大写 TEL 后二次小写化为 tel）
        normalize_conversation_query(&nq)
    };
    let query_terms = parsed
        .query
        .as_deref()
        .map(split_conversation_query_terms)
        .unwrap_or_default();
    let has_requested_workspaces = !parsed.workspaces.is_empty();
    let canonical_reqs: Vec<String> = parsed
        .workspaces
        .iter()
        .map(|r| canonical_workspace_path(r))
        .filter(|s| !s.is_empty())
        .collect();
    let mut memo = QueryNormMemo::default();

    let mut filtered: Vec<CodexCandidate> = raw
        .iter()
        .filter(|item| {
            if let Some(ref ids) = parsed.conversation_ids {
                if !ids.is_empty() && !ids.iter().any(|id| id == &item.id) {
                    return false;
                }
            }
            workspace_matches_precomputed(
                &item.workspace,
                has_requested_workspaces,
                &canonical_reqs,
                &parsed.workspace_mode,
                &mut memo,
            ) && candidate_matches_query_path_a(
                item,
                &nq,
                &fuzzy_nq,
                &query_terms,
                &parsed.mode,
                &mut memo,
            )
        })
        .cloned()
        .collect();

    if !nq.is_empty() {
        filtered.sort_by_cached_key(|item| {
            let norm = memo.precompute_candidate(item);
            (
                candidate_query_priority_from_norm(&norm, &nq, &query_terms),
                Reverse(item.updated_at_ms),
            )
        });
    } else {
        filtered.sort_by_key(|item| Reverse(item.updated_at_ms));
    }

    // applyThreadMode（精确对齐 conversation-filter.ts:763-799）
    let effective_thread_mode = parsed.thread_mode.as_deref().unwrap_or("main");
    let mut after_thread_mode: Vec<CodexCandidate> = match effective_thread_mode {
        "all" => filtered,
        "children" => {
            let parent_id_opt: Option<String> = if let Some(ref pid) = parsed.parent_conversation_id {
                let trimmed = pid.trim();
                if !trimmed.is_empty() {
                    let parents: Vec<&CodexCandidate> = raw.iter().filter(|i| i.id == trimmed).collect();
                    if parents.len() > 1 {
                        warnings.push("parent alias is ambiguous".to_string());
                        None
                    } else {
                        Some(parents.first().map(|p| p.id.clone()).unwrap_or_else(|| trimmed.to_string()))
                    }
                } else {
                    None
                }
            } else {
                None
            };

            let resolved_parent = if parent_id_opt.is_some() {
                parent_id_opt
            } else {
                let npq = parsed
                    .parent_query
                    .as_deref()
                    .map(normalize_conversation_query)
                    .unwrap_or_default();
                let pq_terms = parsed
                    .parent_query
                    .as_deref()
                    .map(split_conversation_query_terms)
                    .unwrap_or_default();
                if npq.is_empty() {
                    warnings.push("threadMode=children 需要 parentConversationId 或 parentQuery".to_string());
                    None
                } else {
                    let matches: Vec<&CodexCandidate> = raw
                        .iter()
                        .filter(|i| !i.is_child_thread)
                        // 对齐 conversation-filter.ts:752：parentQuery 不传 mode，禁止 fuzzy 标题匹配
                        .filter(|i| {
                            workspace_matches_precomputed(
                                &i.workspace,
                                has_requested_workspaces,
                                &canonical_reqs,
                                &parsed.workspace_mode,
                                &mut memo,
                            ) && candidate_matches_query_direct(i, &npq, &pq_terms, &mut memo)
                        })
                        .collect();
                    if matches.len() == 1 {
                        Some(matches[0].id.clone())
                    } else if matches.is_empty() {
                        warnings.push("parentQuery 未唯一定位父线程：0 个候选".to_string());
                        None
                    } else {
                        warnings.push(format!(
                            "parentQuery 未唯一定位父线程：{} 个候选，请传 parentConversationId",
                            matches.len()
                        ));
                        None
                    }
                }
            };

            if let Some(pid) = resolved_parent {
                filtered
                    .into_iter()
                    .filter(|i| i.is_child_thread && i.parent_conversation_id.as_deref() == Some(pid.as_str()))
                    .filter(|i| {
                        workspace_matches_precomputed(
                            &i.workspace,
                            has_requested_workspaces,
                            &canonical_reqs,
                            &parsed.workspace_mode,
                            &mut memo,
                        ) && candidate_matches_query_path_a(
                            i,
                            &nq,
                            &fuzzy_nq,
                            &query_terms,
                            &parsed.mode,
                            &mut memo,
                        )
                    })
                    .collect()
            } else {
                Vec::new()
            }
        }
        _ => {
            // default "main"（O(N) 索引替代 O(N^2) 线性扫描）
            let raw_by_id: HashMap<&str, &CodexCandidate> =
                raw.iter().map(|i| (i.id.as_str(), i)).collect();
            let mut main: Vec<CodexCandidate> = filtered
                .iter()
                .filter(|i| !i.is_child_thread)
                .cloned()
                .collect();
            let mut seen_ids: HashSet<String> = main.iter().map(|i| i.id.clone()).collect();
            for child in filtered.iter().filter(|i| i.is_child_thread && i.parent_conversation_id.is_some()) {
                let Some(ref pid) = child.parent_conversation_id else {
                    continue;
                };
                if seen_ids.contains(pid) {
                    continue;
                }
                if let Some(&parent) = raw_by_id.get(pid.as_str()) {
                    if parent.is_child_thread {
                        continue;
                    }
                    if !workspace_matches_precomputed(
                        &parent.workspace,
                        has_requested_workspaces,
                        &canonical_reqs,
                        &parsed.workspace_mode,
                        &mut memo,
                    ) {
                        continue;
                    }
                    let promoted = clone_with_child_match_path_a(parent, child);
                    seen_ids.insert(promoted.id.clone());
                    main.push(promoted);
                }
            }
            main
        }
    };

    let total_filtered_count = after_thread_mode.len();
    // 精确对齐 conversation-filter.ts:1041 snapshot() 最终排序（不传 queryTerms）
    if !nq.is_empty() {
        after_thread_mode.sort_by_cached_key(|item| {
            let norm = memo.precompute_candidate(item);
            (
                candidate_query_priority_from_norm(&norm, &nq, &[]),
                Reverse(item.updated_at_ms),
            )
        });
    } else {
        after_thread_mode.sort_by_key(|item| Reverse(item.updated_at_ms));
    }

    let partial = !warnings.is_empty() || after_thread_mode.len() > source_limit;
    let shown: Vec<CodexCandidate> = after_thread_mode.into_iter().take(source_limit).collect();

    ReadOnlyOutcome::Handled(render_path_a(
        parsed,
        &shown,
        total_filtered_count,
        &warnings,
        partial,
        started_ms,
    ))
}

fn render_path_a(
    parsed: &ParsedListArgs,
    shown: &[CodexCandidate],
    total_filtered_count: usize,
    warnings: &[String],
    partial: bool,
    started_ms: i64,
) -> Value {
    let max_chars = title_max_chars();
    let mut lines: Vec<String> = Vec::new();
    lines.push(if parsed.source == "local" {
        "🔎 本地对话目录（PB / JSONL / Devin SQLite，按指定链路过滤）".to_string()
    } else {
        "🔎 多源候选查询".to_string()
    });
    let q_suffix = match parsed.query.as_deref() {
        Some(q) if !q.is_empty() => format!(" | 关键词: {q}"),
        _ => String::new(),
    };
    lines.push(format!("候选对话: {}{q_suffix}", shown.len()));
    if partial {
        lines.push("⚠️ partial：当前返回已确认的候选，部分来源或正文范围仍待核查。".to_string());
    }
    if !parsed.workspaces.is_empty() {
        lines.push(format!(
            "工作区过滤: {} ({}, {})",
            parsed.workspaces.join(" | "),
            parsed.workspace_mode,
            parsed.workspace_scope
        ));
    }
    if let Some(ref tm) = parsed.thread_mode {
        let mut s = format!("线程模式: {tm}");
        if let Some(ref pid) = parsed.parent_conversation_id {
            if !pid.is_empty() {
                s.push_str(&format!(" | parent={pid}"));
            }
        }
        if let Some(ref pq) = parsed.parent_query {
            if !pq.is_empty() {
                s.push_str(&format!(" | parentQuery={pq}"));
            }
        }
        lines.push(s);
    }

    for (idx, item) in shown.iter().enumerate() {
        let title = format_display_title(item, max_chars);
        let updated = if item.updated_at.is_empty() {
            "(未知)"
        } else {
            item.updated_at.as_str()
        };
        let detail = if item.detail.is_empty() {
            String::new()
        } else {
            format!(" | {}", item.detail)
        };
        let ws = format_workspace_line(&item.workspace);
        lines.push(format!(
            "{}. [codex] {title}\n   ID: {}\n   更新时间: {updated}{detail}{ws}",
            idx + 1,
            item.id
        ));
    }

    lines.push("🔗 数据源状态:".to_string());
    let warn_str = if warnings.is_empty() {
        String::new()
    } else {
        let top3: Vec<&str> = warnings.iter().take(3).map(|s| s.as_str()).collect();
        format!(" | warnings: {}", top3.join("；"))
    };
    lines.push(format!("- codex: ok ({total_filtered_count}){warn_str}"));

    append_timing(text_result(lines.join("\n")), started_ms)
}

fn run_path_b(
    cache: &CodexReadOnlyCache,
    db_path: &Path,
    session_index_path: &Path,
    parsed: &ParsedListArgs,
    started_ms: i64,
) -> ReadOnlyOutcome {
    let raw_query = parsed.query.as_deref().unwrap_or("");
    let direct_id = codex_direct_list_query_id(raw_query);
    let list_query = direct_id.as_deref().unwrap_or(raw_query);
    let nq = normalize_conversation_query(list_query);
    if nq.is_empty() {
        return ReadOnlyOutcome::DelegateToNode;
    }

    let Ok(session_index) = cache.read_session_index(session_index_path) else {
        return ReadOnlyOutcome::DelegateToNode;
    };

    let limit = codex_metadata_thread_limit();
    let rows: Vec<CodexThreadRow> = match query_codex_path_b_snapshot(
        db_path,
        raw_query,
        direct_id.as_deref(),
        limit,
        &session_index,
    ) {
        Ok(PathBSnapshotOutcome::Rows(r)) => r,
        _ => return ReadOnlyOutcome::DelegateToNode,
    };

    let candidates: Vec<CodexCandidate> = rows.iter().map(candidate_from_row).collect();
    let query_terms = split_conversation_query_terms(list_query);
    let mut memo = QueryNormMemo::default();
    let mut direct_matches: Vec<CodexCandidate> = candidates
        .iter()
        .filter(|i| candidate_matches_query_direct(i, &nq, &query_terms, &mut memo))
        .cloned()
        .collect();
    direct_matches.sort_by_cached_key(|item| {
        let norm = memo.precompute_candidate(item);
        (
            candidate_query_priority_from_norm(&norm, &nq, &query_terms),
            Reverse(item.updated_at_ms),
        )
    });

    let apply_main_path_b = |items: &[CodexCandidate]| -> Vec<CodexCandidate> {
        let by_id: HashMap<&str, &CodexCandidate> =
            items.iter().map(|i| (i.id.as_str(), i)).collect();
        let mut main: Vec<CodexCandidate> = items
            .iter()
            .filter(|i| i.parent_conversation_id.is_none())
            .cloned()
            .collect();
        let mut seen: HashSet<String> = main.iter().map(|i| i.id.clone()).collect();
        for child in items.iter().filter(|i| i.parent_conversation_id.is_some()) {
            let Some(ref pid) = child.parent_conversation_id else {
                continue;
            };
            if seen.contains(pid) {
                continue;
            }
            if let Some(&parent) = by_id.get(pid.as_str()) {
                let promoted = clone_with_child_match_path_b(parent, child);
                seen.insert(promoted.id.clone());
                main.push(promoted);
            }
        }
        main
    };

    let mut filtered = apply_main_path_b(&direct_matches);
    let mut match_mode = if query_terms.len() > 1 {
        "metadata-or"
    } else {
        "exact"
    };

    if filtered.is_empty() && (parsed.mode == "auto" || parsed.mode == "fuzzy") {
        let fuzzy_nq = normalize_conversation_query(&nq);
        let fuzzy_raw: Vec<CodexCandidate> = candidates
            .iter()
            .filter(|i| {
                let norm = memo.precompute_candidate(i);
                conversation_title_matches_fuzzy_norm(&norm.title, &fuzzy_nq)
            })
            .cloned()
            .collect();
        filtered = apply_main_path_b(&fuzzy_raw);
        if !filtered.is_empty() {
            match_mode = "fuzzy-title";
        }
    }

    // 路径 B metadata 0 命中时 Node 会读取 Record 缓存跑 search-engine.ts → 必须安全回退 Node
    if filtered.is_empty() {
        return ReadOnlyOutcome::DelegateToNode;
    }

    let max = parsed.limit.unwrap_or(8).clamp(1, 100);
    let total = filtered.len();
    let shown: Vec<CodexCandidate> = filtered.into_iter().take(max).collect();
    let max_chars = title_max_chars();

    let mut lines = vec![
        "🔎 链路: codex".to_string(),
        format!(
            "候选对话: {}/{total} | 关键词: {raw_query} | 匹配: {match_mode}",
            shown.len()
        ),
        String::new(),
    ];
    for (idx, item) in shown.iter().enumerate() {
        let title = format_display_title(item, max_chars);
        let updated = if item.updated_at.is_empty() {
            "(未知)"
        } else {
            item.updated_at.as_str()
        };
        let detail = if item.detail.is_empty() {
            String::new()
        } else {
            format!(" | {}", item.detail)
        };
        let ws = format_workspace_line(&item.workspace);
        lines.push(format!(
            "{}. {title}\n   ID: {}\n   更新时间: {updated}{detail}{ws}",
            idx + 1,
            item.id
        ));
    }

    ReadOnlyOutcome::Handled(append_timing(text_result(lines.join("\n")), started_ms))
}

/// M2 入口：尝试纯 Rust 只读执行 `conversation_read_original(action="list", dataChain="codex")`。
/// 绝对 0 写盘；遇到缺失库/被锁/非纯 Codex/需 JSONL 或 Record 兜底时返回 `DelegateToNode`。
pub fn try_codex_conversation_list(
    cache: &CodexReadOnlyCache,
    args: &Value,
) -> ReadOnlyOutcome {
    let Some(parsed) = parse_native_codex_list_args(args) else {
        return ReadOnlyOutcome::DelegateToNode;
    };
    let Some(codex_home) = resolve_codex_home() else {
        return ReadOnlyOutcome::DelegateToNode;
    };
    let db_path = codex_home.join("state_5.sqlite");
    if !db_path.is_file() {
        return ReadOnlyOutcome::DelegateToNode;
    }
    let session_index_path = codex_home.join("session_index.jsonl");
    let started_ms = chrono::Utc::now().timestamp_millis();

    if parsed.use_path_a {
        run_path_a(cache, &db_path, &session_index_path, &parsed, started_ms)
    } else {
        run_path_b(cache, &db_path, &session_index_path, &parsed, started_ms)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use sha2::{Digest, Sha256};

    fn sha256_file(p: &Path) -> String {
        hex::encode(Sha256::digest(fs::read(p).unwrap()))
    }

    fn build_sample_codex_db(dir: &Path) -> (PathBuf, PathBuf) {
        fs::create_dir_all(dir).unwrap();
        let db = dir.join("state_5.sqlite");
        let idx = dir.join("session_index.jsonl");
        let conn = Connection::open(&db).unwrap();
        conn.execute_batch(
            "PRAGMA journal_mode=WAL;
            CREATE TABLE threads (
                id TEXT PRIMARY KEY,
                rollout_path TEXT NOT NULL,
                cwd TEXT NOT NULL,
                title TEXT NOT NULL,
                source TEXT NOT NULL,
                model TEXT,
                reasoning_effort TEXT,
                agent_nickname TEXT,
                agent_role TEXT,
                updated_at_ms INTEGER,
                archived INTEGER NOT NULL DEFAULT 0
            );
            CREATE TABLE thread_spawn_edges (
                parent_thread_id TEXT NOT NULL,
                child_thread_id TEXT NOT NULL PRIMARY KEY,
                status TEXT NOT NULL
            );
            INSERT INTO threads VALUES
                ('019f0000-0000-7000-8000-000000000001', 'r1.jsonl', 'C:\\Users\\ExampleUser\\proj-a', '原始SQLite标题A', 'vscode', 'gpt-6.2-sol', 'max', NULL, NULL, 1796738245000, 0),
                ('019f0000-0000-7000-8000-000000000002', 'r2.jsonl', 'C:\\Users\\ExampleUser\\proj-b', '子代理任务B', 'vscode', 'gpt-6.2-sol', 'high', 'Scout1', 'explorer', 1796738246000, 0),
                ('019f0000-0000-7000-8000-000000000003', 'r3.jsonl', 'C:\\Users\\ExampleUser\\proj-b', '常规主题C', 'vscode', 'gpt-6.2-sol', 'medium', NULL, NULL, 1796738240000, 0),
                ('019f0000-0000-7000-8000-000000000004', 'r4.jsonl', 'C:\\Users\\ExampleUser\\proj-a', '已归档会话D', 'vscode', 'gpt-6.2-sol', 'low', NULL, NULL, 1796738230000, 1);
            INSERT INTO thread_spawn_edges VALUES
                ('019f0000-0000-7000-8000-000000000001', '019f0000-0000-7000-8000-000000000002', 'completed');",
        )
        .unwrap();
        drop(conn);

        fs::write(
            &idx,
            "{\"id\":\"019f0000-0000-7000-8000-000000000001\",\"thread_name\":\"应用重命名标题A\"}\n",
        )
        .unwrap();
        (db, idx)
    }

    #[test]
    fn sqlite_readonly_preserves_zero_write_and_formats_path_a_and_b() {
        let dir = env::temp_dir().join(format!("ms-m2-codex-test-{}", uuid::Uuid::new_v4()));
        let (db, idx) = build_sample_codex_db(&dir);
        let db_sha_before = sha256_file(&db);
        let wal = dir.join("state_5.sqlite-wal");
        let wal_sha_before = wal.exists().then(|| sha256_file(&wal));
        let mut entries_before: Vec<String> = fs::read_dir(&dir)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        entries_before.sort();
        let cache = CodexReadOnlyCache::new();

        // 1. 路径 A：默认 main 模式，应覆盖 session_index 标题且过滤子线程
        let args_a = json!({
            "action": "list",
            "dataChain": "codex",
            "limit": 5
        });
        let parsed_a = parse_native_codex_list_args(&args_a).expect("should parse path A");
        assert!(parsed_a.use_path_a);
        let ReadOnlyOutcome::Handled(res_a) = run_path_a(&cache, &db, &idx, &parsed_a, 0) else {
            panic!("expected Handled");
        };
        let text_a = res_a["content"][0]["text"].as_str().unwrap();
        assert!(text_a.contains("🔎 多源候选查询"));
        assert!(text_a.contains("候选对话: 2"));
        assert!(text_a.contains("1. [codex] 应用重命名标题A"));
        assert!(text_a.contains("2. [codex] 常规主题C"));
        assert!(!text_a.contains("子代理任务B"));
        assert!(text_a.contains("- codex: ok (2)"));

        // 2. 路径 A：threadMode=children + parentConversationId
        let args_child = json!({
            "action": "list",
            "dataChain": "codex",
            "threadMode": "children",
            "parentConversationId": "019f0000-0000-7000-8000-000000000001"
        });
        let parsed_c = parse_native_codex_list_args(&args_child).unwrap();
        let ReadOnlyOutcome::Handled(res_c) = run_path_a(&cache, &db, &idx, &parsed_c, 0) else {
            panic!("expected Handled");
        };
        let text_c = res_c["content"][0]["text"].as_str().unwrap();
        assert!(text_c.contains("子代理对话(explorer)：子代理任务B"));
        assert!(text_c.contains("childThread / parentConversationId=019f0000-0000-7000-8000-000000000001"));

        // 3. 路径 A：命中子线程时自动晋升父线程（正例含 matchedChildConversationId / matchedChildTitle，反例跨工作区不误晋升）
        let args_promo_pos = json!({
            "action": "list",
            "dataChain": "codex",
            "query": "子代理任务B",
            "workspaces": ["C:\\Users\\ExampleUser"]
        });
        let parsed_pp = parse_native_codex_list_args(&args_promo_pos).unwrap();
        let ReadOnlyOutcome::Handled(res_pp) = run_path_a(&cache, &db, &idx, &parsed_pp, 0) else {
            panic!("expected Handled for child promotion positive");
        };
        let text_pp = res_pp["content"][0]["text"].as_str().unwrap();
        assert!(text_pp.contains("应用重命名标题A"), "应晋升父线程 A");
        assert!(text_pp.contains("matchedChildConversationId=019f0000-0000-7000-8000-000000000002"));
        assert!(text_pp.contains("matchedChildTitle=子代理任务B"));

        let args_promo = json!({
            "action": "list",
            "dataChain": "codex",
            "query": "子代理任务B",
            "workspaces": ["C:\\Users\\ExampleUser\\proj-a"]
        });
        let parsed_p = parse_native_codex_list_args(&args_promo).unwrap();
        let ReadOnlyOutcome::Handled(res_p) = run_path_a(&cache, &db, &idx, &parsed_p, 0) else {
            panic!("expected Handled");
        };
        let text_p = res_p["content"][0]["text"].as_str().unwrap();
        // 子线程在 proj-b，按 workspaces=proj-a 过滤子线程不中，确认不会误晋升
        assert!(text_p.contains("候选对话: 0"));

        // 3.5 中文模糊标题（fuzzy-title）正例 + parentQuery 禁 fuzzy 反例
        let args_fuzzy_b = json!({
            "action": "list",
            "dataChain": "codex",
            "query": "应用命名题A"
        });
        let parsed_fb = parse_native_codex_list_args(&args_fuzzy_b).unwrap();
        let ReadOnlyOutcome::Handled(res_fb) = run_path_b(&cache, &db, &idx, &parsed_fb, 0) else {
            panic!("expected fuzzy-title Handled in Path B");
        };
        let text_fb = res_fb["content"][0]["text"].as_str().unwrap();
        assert!(text_fb.contains("匹配: fuzzy-title"), "应命中 fuzzy-title: {text_fb}");
        assert!(text_fb.contains("1. 应用重命名标题A"));

        let args_pq_no_fuzzy = json!({
            "action": "list",
            "dataChain": "codex",
            "threadMode": "children",
            "parentQuery": "应用命名题A"
        });
        let parsed_pq = parse_native_codex_list_args(&args_pq_no_fuzzy).unwrap();
        let ReadOnlyOutcome::Handled(res_pq) = run_path_a(&cache, &db, &idx, &parsed_pq, 0) else {
            panic!("expected Handled");
        };
        assert!(res_pq["content"][0]["text"].as_str().unwrap().contains("parentQuery 未唯一定位父线程：0 个候选"));

        // 4. 路径 B：带 query 的单源直出
        let args_b = json!({
            "action": "list",
            "dataChain": "codex",
            "query": "应用重命名"
        });
        let parsed_b = parse_native_codex_list_args(&args_b).unwrap();
        assert!(!parsed_b.use_path_a);
        let ReadOnlyOutcome::Handled(res_b) = run_path_b(&cache, &db, &idx, &parsed_b, 0) else {
            panic!("expected Handled");
        };
        let text_b = res_b["content"][0]["text"].as_str().unwrap();
        assert!(text_b.contains("🔎 链路: codex"));
        assert!(text_b.contains("候选对话: 1/1 | 关键词: 应用重命名 | 匹配: exact"));
        assert!(text_b.contains("1. 应用重命名标题A"));

        // 5. 路径 B 零命中必须安全回退 Node（交给 Record/search-engine）
        let args_miss = json!({
            "action": "list",
            "dataChain": "codex",
            "query": "不存在的关键词xyz"
        });
        let parsed_m = parse_native_codex_list_args(&args_miss).unwrap();
        assert!(matches!(
            run_path_b(&cache, &db, &idx, &parsed_m, 0),
            ReadOnlyOutcome::DelegateToNode
        ));

        // 6. 路径 B 查询命中已归档标题必须回退 Node 穿透
        let args_arch = json!({
            "action": "list",
            "dataChain": "codex",
            "query": "已归档会话D"
        });
        let parsed_arch = parse_native_codex_list_args(&args_arch).unwrap();
        assert!(matches!(
            run_path_b(&cache, &db, &idx, &parsed_arch, 0),
            ReadOnlyOutcome::DelegateToNode
        ));

        // 7. 严格验证 SQLite 主库与 WAL SHA256 零变动且目录无新增文件（绝对 0 写盘）
        assert_eq!(db_sha_before, sha256_file(&db));
        let wal_sha_after = wal.exists().then(|| sha256_file(&wal));
        assert_eq!(wal_sha_before, wal_sha_after);
        let mut entries_after: Vec<String> = fs::read_dir(&dir)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        entries_after.sort();
        assert_eq!(entries_before, entries_after);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn sqlite_without_spawn_edges_table_works_gracefully() {
        let dir = env::temp_dir().join(format!("ms-m2-codex-legacy-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let db = dir.join("state_5.sqlite");
        let idx = dir.join("session_index.jsonl");
        let conn = Connection::open(&db).unwrap();
        conn.execute_batch(
            "CREATE TABLE threads (
                id TEXT PRIMARY KEY,
                rollout_path TEXT NOT NULL,
                cwd TEXT NOT NULL,
                title TEXT NOT NULL,
                source TEXT NOT NULL,
                model TEXT,
                reasoning_effort TEXT,
                agent_nickname TEXT,
                agent_role TEXT,
                updated_at_ms INTEGER,
                archived INTEGER NOT NULL DEFAULT 0
            );
            INSERT INTO threads VALUES
                ('019f0000-0000-7000-8000-000000000099', 'r.jsonl', 'C:\\Users\\ExampleUser\\legacy', '老版库标题', 'vscode', 'gpt-6.2-sol', 'high', NULL, NULL, 1796738245000, 0);",
        )
        .unwrap();
        drop(conn);
        let db_sha_before = sha256_file(&db);
        let cache = CodexReadOnlyCache::new();
        let parsed = parse_native_codex_list_args(&json!({"action": "list", "dataChain": "codex"})).unwrap();
        let ReadOnlyOutcome::Handled(res) = run_path_a(&cache, &db, &idx, &parsed, 0) else {
            panic!("expected Handled");
        };
        let text = res["content"][0]["text"].as_str().unwrap();
        assert!(text.contains("老版库标题"));
        assert_eq!(db_sha_before, sha256_file(&db));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn active_wal_snapshot_reads_uncheckpointed_rows_with_zero_write_and_orphan_wal_falls_back() {
        let dir = env::temp_dir().join(format!("ms-m2-codex-wal-{}", uuid::Uuid::new_v4()));
        let (db, idx) = build_sample_codex_db(&dir);

        // 模拟 Codex 活跃进程持有 WAL 连接并写入一条未 checkpoint 的新线程
        let writer = Connection::open(&db).unwrap();
        writer
            .execute_batch(
                "PRAGMA wal_autocheckpoint=0;
                 INSERT INTO threads VALUES
                 ('019f0000-0000-7000-8000-000000000077', 'r77.jsonl', 'C:\\Users\\ExampleUser\\wal', '活跃WAL未落盘新对话', 'vscode', 'gpt-6.2-sol', 'max', NULL, NULL, 1796738299000, 0);",
            )
            .unwrap();

        let wal = sqlite_sidecar_path(&db, "-wal");
        let shm = sqlite_sidecar_path(&db, "-shm");
        assert!(wal.exists() && fs::metadata(&wal).unwrap().len() > 0);
        assert!(shm.exists());

        let db_sha_before = sha256_file(&db);
        let wal_sha_before = sha256_file(&wal);
        let cache = CodexReadOnlyCache::new();
        let parsed = parse_native_codex_list_args(&json!({"action": "list", "dataChain": "codex", "limit": 5})).unwrap();
        let ReadOnlyOutcome::Handled(res) = run_path_a(&cache, &db, &idx, &parsed, 0) else {
            panic!("expected Handled on active WAL");
        };
        let text = res["content"][0]["text"].as_str().unwrap();
        assert!(text.contains("活跃WAL未落盘新对话"), "应实时读到 WAL 中未 checkpoint 的最新线程");
        assert_eq!(db_sha_before, sha256_file(&db));
        assert_eq!(wal_sha_before, sha256_file(&wal));

        // 模拟崩溃残留：将 db + 非空 wal 拷到另一目录且不带 shm，验证绝不创建 shm 并安全回退 Node
        let orphan_dir = env::temp_dir().join(format!("ms-m2-codex-orphan-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&orphan_dir).unwrap();
        let orphan_db = orphan_dir.join("state_5.sqlite");
        let orphan_wal = orphan_dir.join("state_5.sqlite-wal");
        let orphan_shm = orphan_dir.join("state_5.sqlite-shm");
        fs::copy(&db, &orphan_db).unwrap();
        fs::copy(&wal, &orphan_wal).unwrap();
        let orphan_wal_sha = sha256_file(&orphan_wal);

        assert!(matches!(
            run_path_a(&cache, &orphan_db, &idx, &parsed, 0),
            ReadOnlyOutcome::DelegateToNode
        ));
        assert!(!orphan_shm.exists(), "孤立 WAL 回退时绝不允许新建 -shm");
        assert_eq!(orphan_wal_sha, sha256_file(&orphan_wal));

        drop(writer);
        let _ = fs::remove_dir_all(&dir);
        let _ = fs::remove_dir_all(&orphan_dir);
    }

    #[test]
    fn route_gate_delegates_non_codex_and_invalid_inputs() {
        assert!(is_likely_native_codex_list(&json!({"action": "list", "dataChain": "codex"})));
        assert!(is_likely_native_codex_list(&json!({"action": "list", "dataChains": ["codex"], "workspaces": ["C:/test"]})));
        assert!(!is_likely_native_codex_list(&json!({"action": "list", "dataChain": "auto"})));
        assert!(!is_likely_native_codex_list(&json!({"action": "list", "dataChains": ["codex", "windsurf"]})));
        assert!(!is_likely_native_codex_list(&json!({"action": "list", "dataChain": "codex", "contextProbe": "some text"})));
        assert!(!is_likely_native_codex_list(&json!({"action": "list", "dataChain": "codex", "source": "cache"})));
        assert!(!is_likely_native_codex_list(&json!({"action": "list", "dataChain": "codex", "mode": "bad-mode"})));
        assert!(!is_likely_native_codex_list(&json!({"action": "list", "dataChain": "codex", "forceRefresh": true})));
        assert!(!is_likely_native_codex_list(&json!({"action": "list", "dataChain": "codex", "limit": null})));
        assert!(!is_likely_native_codex_list(&json!({"action": "list", "dataChain": "codex", "logicalChain": true})));
        assert!(!is_likely_native_codex_list(&json!({"action": "list", "dataChain": "codex", "pdfEmbedAttachments": false})));
        assert!(!is_likely_native_codex_list(&json!({"action": "list", "dataChain": "codex", "buildOrder": "bad"})));
        assert!(!is_likely_native_codex_list(&json!({"action": "list", "dataChain": "codex", "deadlineMs": 100})));
        assert!(!is_likely_native_codex_list(&json!({"action": "list", "dataChain": "codex", "conversationIds": ["codex://threads/019f0000-0000-7000-8000-000000000001"]})));
        assert!(!is_likely_native_codex_list(&json!({"action": "read_fast", "dataChain": "codex"})));
    }

    #[test]
    fn zero_byte_wal_and_orphan_shm_create_no_sidecars_and_multi_edges_do_not_duplicate() {
        // 1. 0B -wal 无 -shm：绝不新建 -shm
        let d1 = env::temp_dir().join(format!("ms-m2-0wal-{}", uuid::Uuid::new_v4()));
        let (db1, idx1) = build_sample_codex_db(&d1);
        fs::write(sqlite_sidecar_path(&db1, "-wal"), b"").unwrap();
        let cache = CodexReadOnlyCache::new();
        let parsed = parse_native_codex_list_args(&json!({"action": "list", "dataChain": "codex"})).unwrap();
        assert!(matches!(run_path_a(&cache, &db1, &idx1, &parsed, 0), ReadOnlyOutcome::Handled(_)));
        assert!(!sqlite_sidecar_path(&db1, "-shm").exists(), "0B -wal 绝不能新建 -shm");
        let _ = fs::remove_dir_all(&d1);

        // 2. 无 -wal 有孤立 -shm：绝不新建 -wal
        let d2 = env::temp_dir().join(format!("ms-m2-oshm-{}", uuid::Uuid::new_v4()));
        let (db2, idx2) = build_sample_codex_db(&d2);
        fs::write(sqlite_sidecar_path(&db2, "-shm"), vec![0u8; 32768]).unwrap();
        let shm_sha_before = sha256_file(&sqlite_sidecar_path(&db2, "-shm"));
        assert!(matches!(run_path_a(&cache, &db2, &idx2, &parsed, 0), ReadOnlyOutcome::Handled(_)));
        assert!(!sqlite_sidecar_path(&db2, "-wal").exists(), "孤立 -shm 绝不能新建 -wal");
        assert_eq!(shm_sha_before, sha256_file(&sqlite_sidecar_path(&db2, "-shm")));
        let _ = fs::remove_dir_all(&d2);

        // 3. thread_spawn_edges 一对多重复边：不产生重复候选且不挤爆 limit
        let d3 = env::temp_dir().join(format!("ms-m2-multiedge-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&d3).unwrap();
        let db3 = d3.join("state_5.sqlite");
        let idx3 = d3.join("session_index.jsonl");
        let conn = Connection::open(&db3).unwrap();
        conn.execute_batch(
            "CREATE TABLE threads (
                id TEXT PRIMARY KEY, rollout_path TEXT NOT NULL, cwd TEXT NOT NULL, title TEXT NOT NULL,
                source TEXT NOT NULL, model TEXT, reasoning_effort TEXT, agent_nickname TEXT, agent_role TEXT,
                updated_at_ms INTEGER, archived INTEGER NOT NULL DEFAULT 0
            );
            CREATE TABLE thread_spawn_edges (parent_thread_id TEXT NOT NULL, child_thread_id TEXT NOT NULL, status TEXT NOT NULL);
            INSERT INTO threads VALUES
                ('019f0000-0000-7000-8000-000000000001', 'r1.jsonl', 'C:\\Users\\ExampleUser\\p', 'Parent', 'vscode', NULL, NULL, NULL, NULL, 1796738245000, 0),
                ('019f0000-0000-7000-8000-000000000002', 'r2.jsonl', 'C:\\Users\\ExampleUser\\p', 'Child', 'vscode', NULL, NULL, 'S', 'explorer', 1796738246000, 0);
            INSERT INTO thread_spawn_edges VALUES
                ('019f0000-0000-7000-8000-000000000001', '019f0000-0000-7000-8000-000000000002', 'running'),
                ('019f0000-0000-7000-8000-000000000001', '019f0000-0000-7000-8000-000000000002', 'completed');",
        ).unwrap();
        drop(conn);
        let parsed_all = parse_native_codex_list_args(&json!({"action": "list", "dataChain": "codex", "threadMode": "all"})).unwrap();
        let ReadOnlyOutcome::Handled(res_all) = run_path_a(&cache, &db3, &idx3, &parsed_all, 0) else {
            panic!("expected Handled");
        };
        let text_all = res_all["content"][0]["text"].as_str().unwrap();
        assert!(text_all.contains("候选对话: 2"), "一对多边不应产生重复候选: {text_all}");
        assert!(!text_all.contains("candidate_limit"));

        // 4. session_index 重命名的已归档线程在 Path B 必须触发归档穿透回退
        let d4 = env::temp_dir().join(format!("ms-m2-arch-idx-{}", uuid::Uuid::new_v4()));
        let (db4, idx4) = build_sample_codex_db(&d4);
        fs::write(
            &idx4,
            "{\"id\":\"019f0000-0000-7000-8000-000000000004\",\"thread_name\":\"重命名归档专题\"}\n",
        ).unwrap();
        let parsed_arch_idx = parse_native_codex_list_args(&json!({
            "action": "list", "dataChain": "codex", "query": "重命名归档专题"
        })).unwrap();
        assert!(matches!(
            run_path_b(&cache, &db4, &idx4, &parsed_arch_idx, 0),
            ReadOnlyOutcome::DelegateToNode
        ));
        let _ = fs::remove_dir_all(&d3);
        let _ = fs::remove_dir_all(&d4);
    }

    #[test]
    fn windows_nfkc_normalization_matches_v8_for_math_superscripts_and_fullwidth() {
        assert_eq!(
            normalize_conversation_query("m² + x₁ + ℙ(ℂ) + 𝕂 + 𝓮 + ㎡ + ① + ﬁ + ＡＢＣ１２３"),
            "m2x1PCKem21fiabc123"
        );
        assert_eq!(normalize_conversation_query("Memory_store 维护对话2"), "memorystore维护对话2");
    }

    #[test]
    fn fuzzy_secondary_normalization_and_blank_workspace_match_legacy_semantics() {
        // 1. 旧路径对已规范化的 nq 再规范化一次：Windows 上「甲乙丙℡」首遍 NFKC 展开为「甲乙丙TEL」，
        //    模糊分支二次规范化为「甲乙丙tel」，可在 Path A 与 Path B 命中标题「甲乙丁丙tel」。
        let d = env::temp_dir().join(format!("ms-m2-compat-1340-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&d).unwrap();
        let db = d.join("state_5.sqlite");
        let idx = d.join("session_index.jsonl");
        let conn = Connection::open(&db).unwrap();
        conn.execute_batch(
            "CREATE TABLE threads (
                id TEXT PRIMARY KEY, rollout_path TEXT NOT NULL, cwd TEXT NOT NULL, title TEXT NOT NULL,
                source TEXT NOT NULL, model TEXT, reasoning_effort TEXT, agent_nickname TEXT, agent_role TEXT,
                updated_at_ms INTEGER, archived INTEGER NOT NULL DEFAULT 0
            );
            CREATE TABLE thread_spawn_edges (parent_thread_id TEXT NOT NULL, child_thread_id TEXT NOT NULL, status TEXT NOT NULL);
            INSERT INTO threads VALUES
                ('019f0000-0000-7000-8000-000000001001', 'r1.jsonl', 'C:\\Work\\ProjA', '甲乙丁丙tel', 'vscode', NULL, NULL, NULL, NULL, 1796738246000, 0),
                ('019f0000-0000-7000-8000-000000001002', 'r2.jsonl', '', '空工作区候选', 'vscode', NULL, NULL, NULL, NULL, 1796738245000, 0);",
        )
        .unwrap();
        drop(conn);

        let cache = CodexReadOnlyCache::new();
        // Path A (fuzzy / auto)
        let parsed_a = parse_native_codex_list_args(&json!({
            "action": "list",
            "dataChain": "codex",
            "query": "甲乙丙℡",
            "mode": "fuzzy",
            "workspaces": ["C:\\Work\\ProjA"]
        }))
        .unwrap();
        let ReadOnlyOutcome::Handled(res_a) = run_path_a(&cache, &db, &idx, &parsed_a, 0) else {
            panic!("Path A 应命中甲乙丁丙tel");
        };
        let txt_a = res_a["content"][0]["text"].as_str().unwrap();
        assert!(txt_a.contains("019f0000-0000-7000-8000-000000001001"), "Path A 未命中: {txt_a}");

        // Path B (auto -> fuzzy-title)
        let parsed_b = parse_native_codex_list_args(&json!({
            "action": "list",
            "dataChain": "codex",
            "query": "甲乙丙℡",
            "mode": "auto"
        }))
        .unwrap();
        let ReadOnlyOutcome::Handled(res_b) = run_path_b(&cache, &db, &idx, &parsed_b, 0) else {
            panic!("Path B 应通过 fuzzy-title 命中甲乙丁丙tel");
        };
        let txt_b = res_b["content"][0]["text"].as_str().unwrap();
        assert!(txt_b.contains("019f0000-0000-7000-8000-000000001001"), "Path B 未命中: {txt_b}");
        assert!(txt_b.contains("fuzzy-title"), "Path B 应标注 fuzzy-title: {txt_b}");

        // 2. workspaces 未传 vs workspaces=[" "] 旧新语义严格对照
        let legacy_workspace_matches = |candidate_ws: &str, requested: &[String], mode: &str| -> bool {
            if requested.is_empty() {
                return true;
            }
            let cand = canonical_workspace_path(candidate_ws);
            if cand.is_empty() {
                return false;
            }
            let single_mode = if mode == "any" || mode == "all" { "contains" } else { mode };
            let reqs: Vec<String> = requested
                .iter()
                .map(|r| canonical_workspace_path(r))
                .filter(|s| !s.is_empty())
                .collect();
            if reqs.is_empty() {
                return true;
            }
            if mode == "all" {
                reqs.iter().all(|r| workspace_single_match(&cand, r, single_mode))
            } else {
                reqs.iter().any(|r| workspace_single_match(&cand, r, single_mode))
            }
        };
        let mut memo = QueryNormMemo::default();
        for mode in ["any", "all", "exact", "under"] {
            for cand in ["", "   ", "C:\\Work\\ProjA"] {
                let empty_req: Vec<String> = vec![];
                let blank_req: Vec<String> = vec![" ".to_string()];
                assert_eq!(
                    workspace_matches_precomputed(cand, false, &[], mode, &mut memo),
                    legacy_workspace_matches(cand, &empty_req, mode),
                    "empty workspaces mismatch mode={mode} cand={cand:?}"
                );
                assert_eq!(
                    workspace_matches_precomputed(cand, true, &[], mode, &mut memo),
                    legacy_workspace_matches(cand, &blank_req, mode),
                    "blank workspaces mismatch mode={mode} cand={cand:?}"
                );
            }
        }
        // 端到端 Path A 验证：workspaces=[" "] 必须拒收空工作区候选 1002，保留非空候选 1001
        let parsed_ws_blank = parse_native_codex_list_args(&json!({
            "action": "list",
            "dataChain": "codex",
            "workspaces": [" "]
        }))
        .unwrap();
        let ReadOnlyOutcome::Handled(res_blank) = run_path_a(&cache, &db, &idx, &parsed_ws_blank, 0) else {
            panic!("expected Handled for blank workspaces");
        };
        let txt_blank = res_blank["content"][0]["text"].as_str().unwrap();
        assert!(txt_blank.contains("019f0000-0000-7000-8000-000000001001"), "非空候选应保留: {txt_blank}");
        assert!(!txt_blank.contains("019f0000-0000-7000-8000-000000001002"), "workspaces=[' '] 必须拒收空工作区候选: {txt_blank}");

        // 对照：完全未传 workspaces 时，两个候选都保留
        let parsed_ws_none = parse_native_codex_list_args(&json!({
            "action": "list",
            "dataChain": "codex"
        }))
        .unwrap();
        let ReadOnlyOutcome::Handled(res_none) = run_path_a(&cache, &db, &idx, &parsed_ws_none, 0) else {
            panic!("expected Handled for omitted workspaces");
        };
        let txt_none = res_none["content"][0]["text"].as_str().unwrap();
        assert!(txt_none.contains("019f0000-0000-7000-8000-000000001001"));
        assert!(txt_none.contains("019f0000-0000-7000-8000-000000001002"));

        let _ = fs::remove_dir_all(&d);
    }
}
