//! `smart_search` 原生 Rust `exact` / `fuzzy` 搜索 + 精准冷桥 `smart` / `taskId` 路由实现。
//!
//! 职责划分：
//! - 携带 `taskId`、显式传 `background == true`、单查询 `mode == "smart"`，或非空 `queries[]` 中
//!   存在任意子项有效模式为 `smart` 时，转发至 Node 按需冷桥执行；
//! - 其余纯 `exact` / `fuzzy`（含所有子项均覆盖为 `exact`/`fuzzy` 的批量查询，即使顶层传 `mode == "smart"`）
//!   全部在 Rust 原生毫秒级完成，零唤醒 Node 冷桥。

use base64::Engine;
use once_cell::sync::Lazy;
use regex::{Regex, RegexBuilder};
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet, VecDeque};
use std::path::{Component, Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::io::{AsyncBufRead, AsyncBufReadExt, AsyncReadExt, BufReader};
use tokio::process::Command;
use tokio::sync::Semaphore;
use walkdir::WalkDir;

use crate::app::AppContext;
use crate::env::detect_environment;
use crate::mcp::ToolCallOutput;
use crate::tools::{call_cold_bridge, ToolCallContext};

const DEFAULT_EXACT_MAX_RESULTS: usize = 50;
const DEFAULT_FUZZY_MAX_RESULTS: usize = 12;
const MAX_RESULTS_CAP: usize = 500;
const MAX_CONTEXT_LINES: usize = 20;
const DEFAULT_FUZZY_CONTEXT_LINES: usize = 1;
const MAX_BATCH_CONCURRENCY: usize = 4;
const DEFAULT_MAX_FILE_BYTES: u64 = 2 * 1024 * 1024;
const MAX_RG_JSON_LINE_BYTES: usize = 1024 * 1024;
const MAX_STDERR_BYTES: usize = 8 * 1024;
const RG_TIMEOUT_SECS: u64 = 30;
const MAX_LINE_DISPLAY_CHARS: usize = 500;
const MAX_FUZZY_SCAN_FILES: usize = 20_000;
const MAX_FUZZY_LINE_SCAN_CHARS: usize = 2_000;

const HARD_SKIP_DIRS: &[&str] = &[
    ".git",
    "node_modules",
    "target",
    "dist",
    "__pycache__",
];

const DEFAULT_DIR_EXCLUDES: &[&str] = &[
    ".git",
    "node_modules",
    "target",
    "dist",
    "__pycache__",
    ".next",
    ".nuxt",
    "build",
    "out",
    ".cache",
    "vendor",
    ".tox",
];

const DEFAULT_RG_EXTRA_EXCLUDES: &[&str] = &[
    "*.min.js",
    "*.map",
    "package-lock.json",
    "yarn.lock",
    "pnpm-lock.yaml",
];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SearchMode {
    Exact,
    Fuzzy,
}

impl SearchMode {
    fn as_str(self) -> &'static str {
        match self {
            Self::Exact => "exact",
            Self::Fuzzy => "fuzzy",
        }
    }
}

#[derive(Debug, Clone)]
struct FileTarget {
    path: String,
    range: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum LineRangeSpec {
    Full,
    Between(usize, usize),
    First(usize),
    Last(usize),
}

#[derive(Debug, Clone)]
struct SingleQueryParams {
    query: String,
    mode: SearchMode,
    search_path: String,
    includes: Vec<String>,
    excludes: Option<Vec<String>>,
    max_results: usize,
    case_sensitive: bool,
    is_regex: bool,
    match_per_line: bool,
    context_lines: usize,
    context_explicit: bool,
    files: Vec<FileTarget>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ContextLine {
    line: usize,
    content: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ExactMatch {
    file: String,
    line: usize,
    content: String,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    context_before: Vec<ContextLine>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    context_after: Vec<ContextLine>,
}

#[derive(Debug, Clone)]
struct ExactSearchOutput {
    matches: Vec<ExactMatch>,
    files: Vec<String>,
    engine: String,
    truncated: bool,
    warnings: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct FuzzyMatch {
    file: String,
    line: usize,
    score: f64,
    is_definition: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    symbol: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    symbol_kind: Option<String>,
    content: String,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    context_before: Vec<ContextLine>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    context_after: Vec<ContextLine>,
}

#[derive(Debug, Clone)]
struct FuzzySearchOutput {
    matches: Vec<FuzzyMatch>,
    scanned_files: usize,
    truncated: bool,
    warnings: Vec<String>,
}

#[derive(Debug)]
enum SearchError {
    InvalidRegex(String),
    Cancelled,
    TimedOut(u64),
    RgError(String),
    Internal(String),
}

impl SearchError {
    fn to_business_output(&self, query: &str) -> ToolCallOutput {
        match self {
            Self::InvalidRegex(msg) => ToolCallOutput::business_error(
                "invalid_regex",
                format!("正则表达式语法无效 (\"{query}\"): {msg}"),
                false,
                Some("请检查正则表达式语法，或将 isRegex/regex 设为 false 执行字面量搜索。"),
                Some(json!({ "query": query })),
            ),
            Self::Cancelled => ToolCallOutput::business_error(
                "search_cancelled",
                format!("搜索已取消 (\"{query}\")。"),
                true,
                None,
                Some(json!({ "query": query })),
            ),
            Self::TimedOut(secs) => ToolCallOutput::business_error(
                "search_timeout",
                format!("搜索超时（超过 {secs}s）(\"{query}\")。"),
                true,
                Some("请缩小 searchPath 范围，或使用 includes / filePattern 过滤文件类型。"),
                Some(json!({ "query": query, "timeoutSecs": secs })),
            ),
            Self::RgError(msg) => ToolCallOutput::business_error(
                "ripgrep_error",
                format!("ripgrep 执行失败: {msg}"),
                false,
                Some("请检查搜索路径、glob 模式或正则表达式是否正确。"),
                Some(json!({ "query": query })),
            ),
            Self::Internal(msg) => ToolCallOutput::business_error(
                "search_failed",
                format!("搜索执行失败: {msg}"),
                false,
                None,
                Some(json!({ "query": query })),
            ),
        }
    }

    fn summary_message(&self) -> String {
        match self {
            Self::InvalidRegex(m) => format!("无效正则: {m}"),
            Self::Cancelled => "搜索已取消".to_string(),
            Self::TimedOut(s) => format!("搜索超时 ({s}s)"),
            Self::RgError(m) => format!("ripgrep 错误: {m}"),
            Self::Internal(m) => m.clone(),
        }
    }

    fn error_code(&self) -> &'static str {
        match self {
            Self::InvalidRegex(_) => "invalid_regex",
            Self::Cancelled => "search_cancelled",
            Self::TimedOut(_) => "search_timeout",
            Self::RgError(_) => "ripgrep_error",
            Self::Internal(_) => "search_failed",
        }
    }
}

/// `smart_search` MCP 工具统一入口。
pub async fn handle(
    ctx: &Arc<AppContext>,
    args: Value,
    call_ctx: &ToolCallContext,
) -> ToolCallOutput {
    if !args.is_object() {
        return ToolCallOutput::business_error(
            "invalid_arguments",
            "smart_search 参数必须是 JSON 对象。",
            false,
            None,
            None,
        );
    }

    // 1. 最高优先级红线校验：严禁 modelChain="windsurf" 或 chain="windsurf"（含批量项）
    if let Some(err) = check_forbidden_model_chain(&args) {
        return err;
    }

    // 2. 精准冷桥分流：taskId / 显式 background == true / 单查询 smart / 非空 queries[] 中任意子项有效模式为 smart
    if should_route_to_cold_bridge(&args) {
        return call_cold_bridge(ctx, "smart_search", args, call_ctx).await;
    }

    // 3. 原生 Rust 毫秒级执行：批量 queries[] 或单查询 exact/fuzzy（0 次唤醒 Node 冷桥）
    if args.get("queries").is_some() {
        handle_batch(ctx, &args, call_ctx).await
    } else {
        handle_single(ctx, &args, call_ctx).await
    }
}

// ============================================================================
// 红线校验、精准冷桥分流与参数解析
// ============================================================================

fn check_forbidden_model_chain(args: &Value) -> Option<ToolCallOutput> {
    if let Some((field, val)) = find_windsurf_chain_in_obj(args) {
        return Some(make_windsurf_error(field, &val, None));
    }
    if let Some(queries) = args.get("queries").and_then(|v| v.as_array()) {
        for (idx, item) in queries.iter().enumerate() {
            if let Some((field, val)) = find_windsurf_chain_in_obj(item) {
                return Some(make_windsurf_error(field, &val, Some(idx)));
            }
        }
    }
    None
}

fn find_windsurf_chain_in_obj(obj: &Value) -> Option<(&'static str, String)> {
    for field in ["modelChain", "chain"] {
        if let Some(s) = obj.get(field).and_then(|v| v.as_str()) {
            let trimmed = s.trim();
            if trimmed.eq_ignore_ascii_case("windsurf") {
                return Some((field, trimmed.to_string()));
            }
        }
    }
    None
}

fn make_windsurf_error(
    field: &str,
    value: &str,
    query_index: Option<usize>,
) -> ToolCallOutput {
    let loc = match query_index {
        Some(i) => format!("queries[{i}].{field}"),
        None => field.to_string(),
    };
    let mut extra = json!({
        "field": loc,
        "value": value,
        "supportedChains": ["auto", "grok", "antigravity", "codex", "claude-code", "cc"],
    });
    if let Some(i) = query_index {
        extra["queryIndex"] = json!(i);
    }
    ToolCallOutput::business_error(
        "invalid_model_chain",
        format!(
            "不支持 {loc}=\"{value}\"：Windsurf/WSF 只能作为 MCP 客户端，没有 Sandbox 侧模型链路。"
        ),
        false,
        Some("请将 modelChain 设为 \"auto\"、\"grok\"、\"antigravity\"、\"codex\"、\"claude-code\"/\"cc\"，或省略该参数。"),
        Some(extra),
    )
}

fn has_non_empty_str(obj: &Value, key: &str) -> bool {
    obj.get(key)
        .and_then(|v| v.as_str())
        .map(|s| !s.trim().is_empty())
        .unwrap_or(false)
}

/// 判断请求是否必须路由到 Node 按需冷桥。
fn should_route_to_cold_bridge(args: &Value) -> bool {
    // 条件 1：带有非空 taskId（查询或取消后台 smart/background 任务）
    if has_non_empty_str(args, "taskId") {
        return true;
    }

    // 条件 2：显式传 background == true（兼容单查询后台任务并返回可查询 taskId）
    if args.get("background").and_then(|v| v.as_bool()) == Some(true) {
        return true;
    }

    let top_mode = args
        .get("mode")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty());

    // 条件 3：存在非空 queries[] 时，按每个子项的有效 mode（子项显式覆盖优先，否则继承顶层）判定；
    // 若所有子项的有效 mode 均为 exact/fuzzy（无 smart），即便顶层传了 mode="smart" 也不唤醒冷桥。
    if let Some(queries) = args.get("queries").and_then(|v| v.as_array()) {
        if !queries.is_empty() {
            let inherited = top_mode.as_deref().unwrap_or("exact");
            for item in queries {
                let item_mode = item
                    .get("mode")
                    .and_then(|v| v.as_str())
                    .map(|s| s.trim().to_ascii_lowercase())
                    .filter(|s| !s.is_empty());
                let effective = item_mode.as_deref().unwrap_or(inherited);
                if effective == "smart" {
                    return true;
                }
            }
            return false;
        }
    }

    // 条件 4：单查询（或未传/空 queries）且顶层 mode == "smart"
    top_mode.as_deref() == Some("smart")
}

fn parse_native_mode(raw: Option<&str>) -> Result<SearchMode, String> {
    match raw.map(|s| s.trim().to_ascii_lowercase()).as_deref() {
        None | Some("") | Some("exact") => Ok(SearchMode::Exact),
        Some("fuzzy") => Ok(SearchMode::Fuzzy),
        Some(other) => Err(other.to_string()),
    }
}

fn extract_string_list_field(obj: &Value, key: &str) -> Option<Vec<String>> {
    let val = obj.get(key)?;
    if val.is_null() {
        return None;
    }
    if let Some(s) = val.as_str() {
        let trimmed = s.trim();
        if trimmed.is_empty() {
            return Some(Vec::new());
        }
        return Some(vec![trimmed.to_string()]);
    }
    if let Some(arr) = val.as_array() {
        let items: Vec<String> = arr
            .iter()
            .filter_map(|v| v.as_str())
            .map(|s| s.trim())
            .filter(|s| !s.is_empty())
            .map(|s| s.to_string())
            .collect();
        return Some(items);
    }
    None
}

fn extract_includes(obj: &Value) -> Option<Vec<String>> {
    let mut found = false;
    let mut out = Vec::new();
    for key in ["includes", "filePattern", "glob"] {
        if let Some(mut list) = extract_string_list_field(obj, key) {
            found = true;
            out.append(&mut list);
        }
    }
    if found {
        Some(out)
    } else {
        None
    }
}

fn extract_files(obj: &Value) -> Option<Vec<FileTarget>> {
    let arr = obj.get("files")?.as_array()?;
    let mut out = Vec::with_capacity(arr.len());
    for item in arr {
        if let Some(path) = item.get("path").and_then(|v| v.as_str()) {
            let trimmed = path.trim();
            if !trimmed.is_empty() {
                let range = item
                    .get("range")
                    .and_then(|v| v.as_str())
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty());
                out.push(FileTarget {
                    path: trimmed.to_string(),
                    range,
                });
            }
        }
    }
    Some(out)
}

fn extract_bool_opt(obj: &Value, keys: &[&str]) -> Option<bool> {
    for k in keys {
        if let Some(b) = obj.get(*k).and_then(|v| v.as_bool()) {
            return Some(b);
        }
    }
    None
}

fn extract_usize_opt(obj: &Value, keys: &[&str]) -> Option<usize> {
    for k in keys {
        if let Some(v) = obj.get(*k) {
            if let Some(n) = v.as_u64() {
                return Some(n as usize);
            }
            if let Some(f) = v.as_f64() {
                if f.is_finite() && f >= 0.0 {
                    return Some(f.floor() as usize);
                }
            }
        }
    }
    None
}

fn build_single_params(
    primary: &Value,
    fallback: Option<&Value>,
    query_index: Option<usize>,
) -> Result<SingleQueryParams, ToolCallOutput> {
    let loc_prefix = query_index
        .map(|i| format!("queries[{i}]: "))
        .unwrap_or_default();

    let query = primary
        .get("query")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            ToolCallOutput::business_error(
                "missing_query",
                format!("{loc_prefix}必须提供非空 query 参数。"),
                false,
                Some("请传入要搜索的关键词、标识符或正则表达式。"),
                query_index.map(|i| json!({ "queryIndex": i })),
            )
        })?;

    let raw_mode = primary
        .get("mode")
        .and_then(|v| v.as_str())
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .or_else(|| fallback.and_then(|fb| fb.get("mode").and_then(|v| v.as_str())));

    let mode = parse_native_mode(raw_mode).map_err(|invalid| {
        ToolCallOutput::business_error(
            "invalid_mode",
            format!("{loc_prefix}未知的搜索模式: \"{invalid}\"。"),
            false,
            Some("mode 仅支持 \"exact\"、\"fuzzy\" 或 \"smart\"。"),
            Some(json!({ "mode": invalid, "queryIndex": query_index })),
        )
    })?;

    let search_path = primary
        .get("searchPath")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .or_else(|| {
            fallback.and_then(|fb| {
                fb.get("searchPath")
                    .and_then(|v| v.as_str())
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty())
            })
        })
        .ok_or_else(|| {
            ToolCallOutput::business_error(
                "missing_search_path",
                format!("{loc_prefix}必须提供有效的 searchPath 参数。"),
                false,
                Some("请提供要搜索的目录或文件路径。"),
                query_index.map(|i| json!({ "queryIndex": i })),
            )
        })?;

    if path_has_windows_reserved_name(Path::new(&search_path)) {
        return Err(ToolCallOutput::business_error(
            "invalid_search_path",
            format!("{loc_prefix}searchPath 包含 Windows 保留设备名，拒绝访问: {search_path}"),
            false,
            Some("请提供普通文件或目录路径。"),
            Some(json!({ "searchPath": search_path, "queryIndex": query_index })),
        ));
    }

    if !Path::new(&search_path).exists() {
        return Err(ToolCallOutput::business_error(
            "search_path_not_found",
            format!("{loc_prefix}searchPath 不存在: {search_path}"),
            false,
            Some("请检查路径拼写是否正确，或确认目标目录/文件存在。"),
            Some(json!({ "searchPath": search_path, "queryIndex": query_index })),
        ));
    }

    let includes = extract_includes(primary)
        .or_else(|| fallback.and_then(extract_includes))
        .unwrap_or_default();

    let excludes = extract_string_list_field(primary, "excludes")
        .or_else(|| fallback.and_then(|fb| extract_string_list_field(fb, "excludes")));

    let default_max = match mode {
        SearchMode::Exact => DEFAULT_EXACT_MAX_RESULTS,
        SearchMode::Fuzzy => DEFAULT_FUZZY_MAX_RESULTS,
    };
    let max_results = extract_usize_opt(primary, &["maxResults"])
        .or_else(|| fallback.and_then(|fb| extract_usize_opt(fb, &["maxResults"])))
        .unwrap_or(default_max)
        .clamp(1, MAX_RESULTS_CAP);

    let case_sensitive = extract_bool_opt(primary, &["caseSensitive"])
        .or_else(|| fallback.and_then(|fb| extract_bool_opt(fb, &["caseSensitive"])))
        .unwrap_or(false);

    let is_regex = extract_bool_opt(primary, &["isRegex", "regex"])
        .or_else(|| fallback.and_then(|fb| extract_bool_opt(fb, &["isRegex", "regex"])))
        .unwrap_or(false);

    let match_per_line = extract_bool_opt(primary, &["matchPerLine"])
        .or_else(|| fallback.and_then(|fb| extract_bool_opt(fb, &["matchPerLine"])))
        .unwrap_or(true);

    let explicit_ctx = extract_usize_opt(primary, &["contextLines", "context"])
        .or_else(|| fallback.and_then(|fb| extract_usize_opt(fb, &["contextLines", "context"])));
    let context_explicit = explicit_ctx.is_some();
    let context_lines = explicit_ctx.unwrap_or(0).min(MAX_CONTEXT_LINES);

    let files = extract_files(primary)
        .or_else(|| fallback.and_then(extract_files))
        .unwrap_or_default();

    Ok(SingleQueryParams {
        query,
        mode,
        search_path,
        includes,
        excludes,
        max_results,
        case_sensitive,
        is_regex,
        match_per_line,
        context_lines,
        context_explicit,
        files,
    })
}

// ============================================================================
// 单查询与批量查询分发
// ============================================================================

async fn handle_single(
    ctx: &Arc<AppContext>,
    args: &Value,
    call_ctx: &ToolCallContext,
) -> ToolCallOutput {
    let params = match build_single_params(args, None, None) {
        Ok(p) => p,
        Err(err_out) => return err_out,
    };

    let start = Instant::now();
    match params.mode {
        SearchMode::Exact => match execute_exact(params.clone(), Arc::clone(&call_ctx.cancelled)).await {
            Ok(out) => {
                let elapsed_ms = start.elapsed().as_millis() as u64;
                let md = format_exact_markdown(&params, &out, Some(elapsed_ms));
                let md = enforce_response_budget(md, ctx.config.hard_response_bytes);
                let sc = build_exact_structured(&params, &out, elapsed_ms);
                ToolCallOutput::ok(md, Some(sc))
            }
            Err(err) => err.to_business_output(&params.query),
        },
        SearchMode::Fuzzy => match execute_fuzzy(params.clone(), Arc::clone(&call_ctx.cancelled)).await {
            Ok(out) => {
                let elapsed_ms = start.elapsed().as_millis() as u64;
                let md = format_fuzzy_markdown(&params, &out, Some(elapsed_ms));
                let md = enforce_response_budget(md, ctx.config.hard_response_bytes);
                let sc = build_fuzzy_structured(&params, &out, elapsed_ms);
                ToolCallOutput::ok(md, Some(sc))
            }
            Err(err) => err.to_business_output(&params.query),
        },
    }
}

struct BatchItemOutcome {
    index: usize,
    params: SingleQueryParams,
    elapsed_ms: u64,
    result: Result<SingleExecutionOutput, SearchError>,
}

enum SingleExecutionOutput {
    Exact(ExactSearchOutput),
    Fuzzy(FuzzySearchOutput),
}

async fn handle_batch(
    ctx: &Arc<AppContext>,
    args: &Value,
    call_ctx: &ToolCallContext,
) -> ToolCallOutput {
    let Some(raw_queries) = args.get("queries").and_then(|v| v.as_array()) else {
        return ToolCallOutput::business_error(
            "invalid_queries",
            "queries 参数必须是数组。",
            false,
            None,
            None,
        );
    };

    if raw_queries.is_empty() {
        return ToolCallOutput::business_error(
            "invalid_queries",
            "queries 数组不能为空。",
            false,
            Some("请至少提供 1 条查询项，或改用顶层 query + searchPath 执行单查询。"),
            None,
        );
    }

    // 校验顶层显式传入的 mode（允许 exact/fuzzy/smart；当所有子项均覆盖为 exact/fuzzy 时顶层可为 smart）
    if let Some(top_mode) = args.get("mode").and_then(|v| v.as_str()) {
        let norm = top_mode.trim().to_ascii_lowercase();
        if !matches!(norm.as_str(), "" | "exact" | "fuzzy" | "smart") {
            return ToolCallOutput::business_error(
                "invalid_mode",
                format!("未知的顶层搜索模式: \"{norm}\"。"),
                false,
                Some("mode 仅支持 \"exact\"、\"fuzzy\" 或 \"smart\"。"),
                Some(json!({ "mode": norm })),
            );
        }
    }

    let mut parsed_items = Vec::with_capacity(raw_queries.len());
    for (idx, item) in raw_queries.iter().enumerate() {
        if !item.is_object() {
            return ToolCallOutput::business_error(
                "invalid_queries",
                format!("queries[{idx}] 必须是 JSON 对象。"),
                false,
                None,
                Some(json!({ "queryIndex": idx })),
            );
        }
        match build_single_params(item, Some(args), Some(idx)) {
            Ok(p) => parsed_items.push(p),
            Err(err_out) => return err_out,
        }
    }

    let global_start = Instant::now();
    let total = parsed_items.len();
    let concurrency = total.min(MAX_BATCH_CONCURRENCY).max(1);
    let semaphore = Arc::new(Semaphore::new(concurrency));
    let mut handles = Vec::with_capacity(total);

    for (index, params) in parsed_items.into_iter().enumerate() {
        let sem = Arc::clone(&semaphore);
        let cancelled = Arc::clone(&call_ctx.cancelled);
        let handle = tokio::spawn(async move {
            let _permit = match sem.acquire_owned().await {
                Ok(p) => p,
                Err(_) => {
                    return BatchItemOutcome {
                        index,
                        params,
                        elapsed_ms: 0,
                        result: Err(SearchError::Cancelled),
                    };
                }
            };
            let item_start = Instant::now();
            let result = match params.mode {
                SearchMode::Exact => execute_exact(params.clone(), cancelled)
                    .await
                    .map(SingleExecutionOutput::Exact),
                SearchMode::Fuzzy => execute_fuzzy(params.clone(), cancelled)
                    .await
                    .map(SingleExecutionOutput::Fuzzy),
            };
            let elapsed_ms = item_start.elapsed().as_millis() as u64;
            BatchItemOutcome {
                index,
                params,
                elapsed_ms,
                result,
            }
        });
        handles.push(handle);
    }

    let mut outcomes = Vec::with_capacity(total);
    for (fallback_idx, handle) in handles.into_iter().enumerate() {
        match handle.await {
            Ok(outcome) => outcomes.push(outcome),
            Err(join_err) => {
                return ToolCallOutput::business_error(
                    "batch_task_panicked",
                    format!("批量搜索任务 [{fallback_idx}] 异常中止: {join_err}"),
                    false,
                    None,
                    Some(json!({ "queryIndex": fallback_idx })),
                );
            }
        }
    }
    outcomes.sort_by_key(|o| o.index);

    let total_elapsed_ms = global_start.elapsed().as_millis() as u64;
    let mut succeeded = 0usize;
    let mut failed = 0usize;
    let mut total_matches = 0usize;
    let mut sections = Vec::with_capacity(total);
    let mut structured_results = Vec::with_capacity(total);

    for outcome in outcomes {
        let idx = outcome.index;
        match outcome.result {
            Ok(SingleExecutionOutput::Exact(out)) => {
                succeeded += 1;
                let item_count = if outcome.params.match_per_line {
                    out.matches.len()
                } else {
                    out.files.len()
                };
                total_matches += item_count;
                let body = format_exact_markdown(&outcome.params, &out, None);
                sections.push(format!(
                    "[{}/{}] {} \"{}\" ({}ms)\n{}",
                    idx + 1,
                    total,
                    outcome.params.mode.as_str(),
                    outcome.params.query,
                    outcome.elapsed_ms,
                    body
                ));
                let mut item_sc = build_exact_structured(&outcome.params, &out, outcome.elapsed_ms);
                if let Some(map) = item_sc.as_object_mut() {
                    map.insert("index".to_string(), json!(idx));
                }
                structured_results.push(item_sc);
            }
            Ok(SingleExecutionOutput::Fuzzy(out)) => {
                succeeded += 1;
                total_matches += out.matches.len();
                let body = format_fuzzy_markdown(&outcome.params, &out, None);
                sections.push(format!(
                    "[{}/{}] {} \"{}\" ({}ms)\n{}",
                    idx + 1,
                    total,
                    outcome.params.mode.as_str(),
                    outcome.params.query,
                    outcome.elapsed_ms,
                    body
                ));
                let mut item_sc = build_fuzzy_structured(&outcome.params, &out, outcome.elapsed_ms);
                if let Some(map) = item_sc.as_object_mut() {
                    map.insert("index".to_string(), json!(idx));
                }
                structured_results.push(item_sc);
            }
            Err(err) => {
                failed += 1;
                sections.push(format!(
                    "[{}/{}] ❌ {} \"{}\" 失败 ({}ms): {}",
                    idx + 1,
                    total,
                    outcome.params.mode.as_str(),
                    outcome.params.query,
                    outcome.elapsed_ms,
                    err.summary_message()
                ));
                structured_results.push(json!({
                    "index": idx,
                    "ok": false,
                    "mode": outcome.params.mode.as_str(),
                    "query": outcome.params.query,
                    "searchPath": outcome.params.search_path,
                    "elapsedMs": outcome.elapsed_ms,
                    "error": {
                        "code": err.error_code(),
                        "message": err.summary_message(),
                    }
                }));
            }
        }
    }

    let md = format!(
        "🔍 批量搜索 — {} 个查询（成功 {}/{}，累计命中 {}，并发={}）\n\n{}\n\n⏱ 总耗时: {:.3}s（{}ms，并发={}）",
        total,
        succeeded,
        total,
        total_matches,
        concurrency,
        sections.join("\n\n"),
        total_elapsed_ms as f64 / 1000.0,
        total_elapsed_ms,
        concurrency
    );
    let md = enforce_response_budget(md, ctx.config.hard_response_bytes);

    let mut sc = json!({
        "ok": failed == 0,
        "batch": true,
        "totalQueries": total,
        "succeededQueries": succeeded,
        "failedQueries": failed,
        "totalMatches": total_matches,
        "concurrency": concurrency,
        "elapsedMs": total_elapsed_ms,
        "results": structured_results,
    });
    if failed > 0 {
        sc["error"] = json!({
            "code": "batch_partial_failure",
            "message": format!("批量搜索有 {failed}/{total} 条查询失败，请查看逐项 error 字段。"),
            "retryable": false,
        });
    }

    ToolCallOutput::ok(md, Some(sc))
}

// ============================================================================
// 路径安全、保留设备名、Glob 与行号范围工具
// ============================================================================

fn configured_max_file_bytes() -> u64 {
    std::env::var("SANDBOX_EXACT_FALLBACK_MAX_FILE_BYTES")
        .ok()
        .and_then(|v| v.trim().parse::<u64>().ok())
        .map(|v| v.clamp(64 * 1024, 32 * 1024 * 1024))
        .unwrap_or(DEFAULT_MAX_FILE_BYTES)
}

fn rg_disabled_by_env() -> bool {
    std::env::var("SANDBOX_TEST_DISABLE_RG")
        .map(|v| {
            let t = v.trim();
            t == "1" || t.eq_ignore_ascii_case("true") || t.eq_ignore_ascii_case("yes")
        })
        .unwrap_or(false)
}

/// 判断单个文件名/目录名是否命中 Windows 保留设备名（con/prn/aux/nul/com1..9/lpt1..9，含带扩展名形式）。
fn is_windows_reserved_name(name: &str) -> bool {
    let trimmed = name.trim_end_matches([' ', '.']);
    if trimmed.is_empty() {
        return false;
    }
    let stem = trimmed.split('.').next().unwrap_or(trimmed);
    let lower = stem.to_ascii_lowercase();
    if matches!(lower.as_str(), "con" | "prn" | "aux" | "nul") {
        return true;
    }
    if let Some(rest) = lower
        .strip_prefix("com")
        .or_else(|| lower.strip_prefix("lpt"))
    {
        if rest.len() == 1 {
            if let Some(ch) = rest.chars().next() {
                return ('1'..='9').contains(&ch);
            }
        }
    }
    false
}

fn path_has_windows_reserved_name(path: &Path) -> bool {
    path.components().any(|comp| match comp {
        Component::Normal(os) => is_windows_reserved_name(&os.to_string_lossy()),
        _ => false,
    })
}

/// 解析 `files[].range`：支持 `620-650`、`#620-650`、`L620-L650`、`#L620-L650`、`620`、`#620`、`firstN`、`lastN`；
/// 无法识别或非法范围时回退全文 `LineRangeSpec::Full`。
fn parse_line_range(raw: Option<&str>) -> LineRangeSpec {
    let Some(s) = raw.map(|v| v.trim()).filter(|v| !v.is_empty()) else {
        return LineRangeSpec::Full;
    };

    let stripped = s.strip_prefix('#').unwrap_or(s).trim();

    let lowered = stripped.to_ascii_lowercase();
    if let Some(rest) = lowered.strip_prefix("first") {
        if let Ok(n) = rest.trim().parse::<usize>() {
            if n >= 1 {
                return LineRangeSpec::First(n);
            }
        }
        return LineRangeSpec::Full;
    }

    if let Some(rest) = lowered.strip_prefix("last") {
        if let Ok(n) = rest.trim().parse::<usize>() {
            if n >= 1 {
                return LineRangeSpec::Last(n);
            }
        }
        return LineRangeSpec::Full;
    }

    if let Some((left, right)) = stripped.split_once('-') {
        let a = left
            .trim()
            .trim_start_matches(['L', 'l'])
            .parse::<usize>()
            .ok();
        let b = right
            .trim()
            .trim_start_matches(['L', 'l'])
            .parse::<usize>()
            .ok();
        if let (Some(start), Some(end)) = (a, b) {
            if start >= 1 && end >= start {
                return LineRangeSpec::Between(start, end);
            }
        }
        return LineRangeSpec::Full;
    }

    if let Ok(single) = stripped.trim_start_matches(['L', 'l']).parse::<usize>() {
        if single >= 1 {
            return LineRangeSpec::Between(single, single);
        }
    }

    LineRangeSpec::Full
}

/// 将 `LineRangeSpec` 映射到给定总行数的 1-indexed 闭区间 `[start, end]`。
fn resolve_line_range(spec: LineRangeSpec, total_lines: usize) -> Option<(usize, usize)> {
    if total_lines == 0 {
        return None;
    }
    match spec {
        LineRangeSpec::Full => Some((1, total_lines)),
        LineRangeSpec::Between(s, e) => {
            if s > total_lines {
                None
            } else {
                Some((s.max(1), e.min(total_lines)))
            }
        }
        LineRangeSpec::First(n) => Some((1, n.min(total_lines))),
        LineRangeSpec::Last(n) => {
            let start = total_lines.saturating_sub(n).saturating_add(1).max(1);
            Some((start, total_lines))
        }
    }
}

fn to_absolute_lexical(path: &Path) -> PathBuf {
    let joined = if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::env::current_dir()
            .unwrap_or_else(|_| PathBuf::from("."))
            .join(path)
    };
    let mut normalized = PathBuf::new();
    for comp in joined.components() {
        match comp {
            Component::Prefix(p) => normalized.push(p.as_os_str()),
            Component::RootDir => normalized.push(comp.as_os_str()),
            Component::CurDir => {}
            Component::ParentDir => {
                normalized.pop();
            }
            Component::Normal(part) => normalized.push(part),
        }
    }
    normalized
}

fn canonical_compare_key(path: &Path) -> String {
    let raw = to_absolute_lexical(path).to_string_lossy().to_string();
    let no_verbatim = raw.strip_prefix(r"\\?\").unwrap_or(&raw);
    let unified = no_verbatim.replace('\\', "/");
    let trimmed = unified.trim_end_matches('/');
    #[cfg(windows)]
    {
        trimmed.to_ascii_lowercase()
    }
    #[cfg(not(windows))]
    {
        trimmed.to_string()
    }
}

fn path_within_base(candidate: &Path, base: &Path) -> bool {
    let cand_key = canonical_compare_key(candidate);
    let base_key = canonical_compare_key(base);
    if cand_key == base_key {
        return true;
    }
    if base_key.is_empty() {
        return true;
    }
    cand_key.starts_with(&format!("{base_key}/"))
}

struct ResolvedFileTarget {
    display_path: String,
    disk_path: PathBuf,
    range: LineRangeSpec,
}

fn resolve_explicit_files(
    search_path: &str,
    files: &[FileTarget],
) -> (Vec<ResolvedFileTarget>, Vec<String>) {
    let root = Path::new(search_path);
    let base_dir = if root.is_file() {
        root.parent().unwrap_or_else(|| Path::new("."))
    } else {
        root
    };
    let mut resolved = Vec::with_capacity(files.len());
    let mut warnings = Vec::new();

    for f in files {
        let p = Path::new(&f.path);
        let full = if p.is_absolute() {
            p.to_path_buf()
        } else {
            base_dir.join(p)
        };

        if path_has_windows_reserved_name(&full) {
            warnings.push(format!("已跳过 Windows 保留设备名路径: {}", f.path));
            continue;
        }

        if !path_within_base(&full, base_dir) {
            warnings.push(format!(
                "已跳过超出 searchPath 根目录边界的文件: {}",
                f.path
            ));
            continue;
        }

        if !full.is_file() {
            warnings.push(format!("指定文件不存在或不是普通文件: {}", f.path));
            continue;
        }

        let range = parse_line_range(f.range.as_deref());
        resolved.push(ResolvedFileTarget {
            display_path: full.to_string_lossy().to_string(),
            disk_path: full,
            range,
        });
    }

    (resolved, warnings)
}

/// 将简单 glob（支持 `*`、`**`、`?` 与单层 `{a,b}`）编译为正则。
fn compile_glob_regex(pattern: &str) -> Option<Regex> {
    let p = pattern.trim().replace('\\', "/");
    if p.is_empty() {
        return None;
    }

    let mut re = String::with_capacity(p.len() * 2 + 4);
    re.push('^');
    let chars: Vec<char> = p.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        match chars[i] {
            '*' => {
                if i + 1 < chars.len() && chars[i + 1] == '*' {
                    i += 2;
                    if i < chars.len() && chars[i] == '/' {
                        re.push_str("(?:.*/)?");
                        i += 1;
                    } else {
                        re.push_str(".*");
                    }
                } else {
                    re.push_str("[^/]*");
                    i += 1;
                }
            }
            '?' => {
                re.push_str("[^/]");
                i += 1;
            }
            '{' => {
                if let Some(close_rel) = chars[i + 1..].iter().position(|&c| c == '}') {
                    let inner: String = chars[i + 1..i + 1 + close_rel].iter().collect();
                    let parts: Vec<String> = inner
                        .split(',')
                        .map(|part| regex::escape(part.trim()))
                        .collect();
                    re.push_str("(?:");
                    re.push_str(&parts.join("|"));
                    re.push(')');
                    i += close_rel + 2;
                } else {
                    re.push_str(r"\{");
                    i += 1;
                }
            }
            c => {
                re.push_str(&regex::escape(&c.to_string()));
                i += 1;
            }
        }
    }
    re.push('$');

    RegexBuilder::new(&re)
        .case_insensitive(cfg!(windows))
        .build()
        .ok()
}

struct CompiledGlob {
    raw: String,
    match_full_path: bool,
    regex: Option<Regex>,
}

impl CompiledGlob {
    fn new_include(raw_pattern: &str) -> Self {
        let cleaned = raw_pattern
            .trim()
            .trim_start_matches('!')
            .replace('\\', "/");
        let normalized = if cleaned.starts_with('.')
            && !cleaned.contains('*')
            && !cleaned.contains('?')
            && !cleaned.contains('/')
            && cleaned.len() > 1
        {
            format!("*{cleaned}")
        } else {
            cleaned
        };
        Self::from_normalized(normalized)
    }

    fn new_exclude(raw_pattern: &str) -> Self {
        let cleaned = raw_pattern
            .trim()
            .trim_start_matches('!')
            .replace('\\', "/");
        Self::from_normalized(cleaned)
    }

    fn from_normalized(normalized: String) -> Self {
        let match_full_path = normalized.contains('/');
        let has_wildcard = normalized.contains('*')
            || normalized.contains('?')
            || normalized.contains('{');
        let regex = if has_wildcard {
            compile_glob_regex(&normalized)
        } else {
            None
        };
        Self {
            raw: normalized,
            match_full_path,
            regex,
        }
    }

    fn matches(&self, file_name: &str, rel_path: &str) -> bool {
        let target = if self.match_full_path {
            rel_path
        } else {
            file_name
        };
        if let Some(re) = &self.regex {
            return re.is_match(target);
        }
        if cfg!(windows) {
            if self.match_full_path {
                target
                    .to_ascii_lowercase()
                    .contains(&self.raw.to_ascii_lowercase())
            } else {
                target.eq_ignore_ascii_case(&self.raw)
            }
        } else if self.match_full_path {
            target.contains(&self.raw)
        } else {
            target == self.raw
        }
    }

    fn matches_include(&self, file_name: &str, rel_path: &str) -> bool {
        if let Some(re) = &self.regex {
            let target = if self.match_full_path {
                rel_path
            } else {
                file_name
            };
            return re.is_match(target);
        }
        if cfg!(windows) {
            let needle = self.raw.to_ascii_lowercase();
            file_name.to_ascii_lowercase().contains(&needle)
                || rel_path.to_ascii_lowercase().contains(&needle)
        } else {
            file_name.contains(&self.raw) || rel_path.contains(&self.raw)
        }
    }
}

fn build_native_excludes(user_excludes: Option<&[String]>) -> Vec<CompiledGlob> {
    let mut raw_list: Vec<String> = Vec::new();
    let mut seen = HashSet::new();

    // 始终保护性跳过硬性排除目录
    for &d in HARD_SKIP_DIRS {
        if seen.insert(d.to_ascii_lowercase()) {
            raw_list.push(d.to_string());
        }
    }

    if let Some(custom) = user_excludes {
        for item in custom {
            let t = item.trim();
            if !t.is_empty() && seen.insert(t.to_ascii_lowercase()) {
                raw_list.push(t.to_string());
            }
        }
    } else {
        for &d in DEFAULT_DIR_EXCLUDES {
            if seen.insert(d.to_ascii_lowercase()) {
                raw_list.push(d.to_string());
            }
        }
    }

    raw_list.iter().map(|s| CompiledGlob::new_exclude(s)).collect()
}

fn build_rg_excludes(user_excludes: Option<&[String]>, search_path: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    let root_name_lower = Path::new(search_path)
        .file_name()
        .map(|s| s.to_string_lossy().to_ascii_lowercase());

    for &d in HARD_SKIP_DIRS {
        let low = d.to_ascii_lowercase();
        if root_name_lower.as_deref() == Some(low.as_str()) {
            continue;
        }
        if seen.insert(low) {
            out.push(d.to_string());
        }
    }

    if let Some(custom) = user_excludes {
        for item in custom {
            let t = item.trim().trim_start_matches('!');
            if !t.is_empty() && seen.insert(t.to_ascii_lowercase()) {
                out.push(t.to_string());
            }
        }
    } else {
        for &d in DEFAULT_DIR_EXCLUDES
            .iter()
            .chain(DEFAULT_RG_EXTRA_EXCLUDES.iter())
        {
            let low = d.to_ascii_lowercase();
            if root_name_lower.as_deref() == Some(low.as_str()) {
                continue;
            }
            if seen.insert(low) {
                out.push(d.to_string());
            }
        }
    }

    out
}

fn normalize_rg_include_glob(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let has_meta = trimmed.contains('*')
        || trimmed.contains('?')
        || trimmed.contains('[')
        || trimmed.contains('{')
        || trimmed.contains('/')
        || trimmed.contains('\\');
    if has_meta {
        return Some(trimmed.to_string());
    }
    if trimmed.starts_with('.') && trimmed.len() > 1 {
        return Some(format!("*{trimmed}"));
    }
    if !trimmed.contains('.') {
        return Some(format!("*{trimmed}*"));
    }
    Some(trimmed.to_string())
}

fn relative_slash_path(root: &Path, path: &Path) -> String {
    let rel = path.strip_prefix(root).unwrap_or(path);
    rel.to_string_lossy().replace('\\', "/")
}

/// 安全读取文本文件：跳过保留名、超 2MiB 文件与含 NUL 字节的二进制文件，并剥离 UTF-8 BOM。
fn read_text_file_safe(path: &Path, max_file_bytes: u64) -> Option<String> {
    if path_has_windows_reserved_name(path) {
        return None;
    }
    let meta = std::fs::metadata(path).ok()?;
    if !meta.is_file() || meta.len() > max_file_bytes {
        return None;
    }
    let bytes = std::fs::read(path).ok()?;
    let probe_len = bytes.len().min(8192);
    if bytes[..probe_len].contains(&0u8) {
        return None;
    }
    let text = match String::from_utf8(bytes) {
        Ok(s) => s,
        Err(err) => String::from_utf8_lossy(err.as_bytes()).into_owned(),
    };
    if let Some(stripped) = text.strip_prefix('\u{feff}') {
        Some(stripped.to_string())
    } else {
        Some(text)
    }
}

fn truncate_display_line(line: &str) -> String {
    let trimmed = line.trim_end_matches(['\r', '\n']);
    let mut chars = trimmed.chars();
    let collected: String = chars.by_ref().take(MAX_LINE_DISPLAY_CHARS).collect();
    if chars.next().is_some() {
        format!("{collected}...")
    } else {
        collected
    }
}

fn collect_context_lines(
    lines: &[&str],
    idx_zero_based: usize,
    context_lines: usize,
) -> (Vec<ContextLine>, Vec<ContextLine>) {
    if context_lines == 0 {
        return (Vec::new(), Vec::new());
    }
    let before_start = idx_zero_based.saturating_sub(context_lines);
    let mut before = Vec::with_capacity(idx_zero_based - before_start);
    for (offset, line) in lines[before_start..idx_zero_based].iter().enumerate() {
        before.push(ContextLine {
            line: before_start + offset + 1,
            content: truncate_display_line(line),
        });
    }

    let after_start = idx_zero_based + 1;
    let after_end = (after_start + context_lines).min(lines.len());
    let mut after = Vec::with_capacity(after_end.saturating_sub(after_start));
    for (offset, line) in lines[after_start..after_end].iter().enumerate() {
        after.push(ContextLine {
            line: after_start + offset + 1,
            content: truncate_display_line(line),
        });
    }

    (before, after)
}

// ============================================================================
// exact 模式：优先 ripgrep 流式 JSON 早停，无 rg 或单文件/files[] 走原生扫描
// ============================================================================

async fn execute_exact(
    params: SingleQueryParams,
    cancelled: Arc<AtomicBool>,
) -> Result<ExactSearchOutput, SearchError> {
    if cancelled.load(Ordering::Acquire) {
        return Err(SearchError::Cancelled);
    }

    // 正则语法预校验：与 ripgrep 一致使用 Rust regex 语法，提前暴露清晰错误
    if params.is_regex {
        if let Err(err) = RegexBuilder::new(&params.query)
            .case_insensitive(!params.case_sensitive)
            .build()
        {
            return Err(SearchError::InvalidRegex(err.to_string()));
        }
    }

    let is_single_file = Path::new(&params.search_path).is_file();
    let has_explicit_files = !params.files.is_empty();

    if !is_single_file && !has_explicit_files && !rg_disabled_by_env() {
        if let Some(rg_bin) = detect_environment().rg_path.clone() {
            if Path::new(&rg_bin).is_file() || rg_bin == "rg" {
                match search_exact_ripgrep(&rg_bin, &params, &cancelled).await {
                    Ok(out) => return Ok(out),
                    Err(RgAttemptError::SpawnFailed) => {
                        // rg 启动失败时静默降级至 Rust 原生扫描
                    }
                    Err(RgAttemptError::Fatal(err)) => return Err(err),
                }
            }
        }
    }

    search_exact_native(params, cancelled).await
}

enum RgAttemptError {
    SpawnFailed,
    Fatal(SearchError),
}

enum LineReadStatus {
    Line,
    Eof,
    TooLong,
}

async fn read_line_bounded<R: AsyncBufRead + Unpin>(
    reader: &mut R,
    buf: &mut Vec<u8>,
    max_bytes: usize,
) -> std::io::Result<LineReadStatus> {
    buf.clear();
    loop {
        let available = reader.fill_buf().await?;
        if available.is_empty() {
            return Ok(if buf.is_empty() {
                LineReadStatus::Eof
            } else {
                LineReadStatus::Line
            });
        }
        if let Some(pos) = available.iter().position(|&b| b == b'\n') {
            let take = pos + 1;
            if buf.len() + take > max_bytes {
                reader.consume(take);
                return Ok(LineReadStatus::TooLong);
            }
            buf.extend_from_slice(&available[..take]);
            reader.consume(take);
            return Ok(LineReadStatus::Line);
        }
        let len = available.len();
        if buf.len() + len > max_bytes {
            reader.consume(len);
            return Ok(LineReadStatus::TooLong);
        }
        buf.extend_from_slice(available);
        reader.consume(len);
    }
}

async fn wait_cancelled(flag: &AtomicBool) {
    while !flag.load(Ordering::Acquire) {
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

fn decode_rg_text_field(obj: &Value) -> Option<String> {
    if let Some(t) = obj.get("text").and_then(|v| v.as_str()) {
        return Some(t.to_string());
    }
    if let Some(b64) = obj.get("bytes").and_then(|v| v.as_str()) {
        if let Ok(raw) = base64::engine::general_purpose::STANDARD.decode(b64) {
            return Some(String::from_utf8_lossy(&raw).into_owned());
        }
    }
    None
}

async fn search_exact_ripgrep(
    rg_bin: &str,
    params: &SingleQueryParams,
    cancelled: &AtomicBool,
) -> Result<ExactSearchOutput, RgAttemptError> {
    let mut cmd = Command::new(rg_bin);
    cmd.arg("--json")
        .arg("--line-number")
        .arg("--no-heading")
        .arg("--max-filesize")
        .arg(configured_max_file_bytes().to_string());

    if !params.case_sensitive {
        cmd.arg("-i");
    }
    if !params.is_regex {
        cmd.arg("--fixed-strings");
    }
    if !params.match_per_line {
        cmd.arg("--max-count").arg("1");
    } else if params.context_lines > 0 {
        cmd.arg("-C").arg(params.context_lines.to_string());
    }

    // 先正后负：保证排除规则不会被后续正向 glob 覆盖
    for inc in &params.includes {
        if let Some(glob) = normalize_rg_include_glob(inc) {
            cmd.arg("--glob").arg(glob);
        }
    }
    for exc in build_rg_excludes(params.excludes.as_deref(), &params.search_path) {
        cmd.arg("--glob").arg(format!("!{exc}"));
    }

    cmd.arg("--")
        .arg(&params.query)
        .arg(&params.search_path)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);

    #[cfg(windows)]
    cmd.creation_flags(0x0800_0000);

    let mut child = cmd.spawn().map_err(|_| RgAttemptError::SpawnFailed)?;

    let stdout = child.stdout.take().ok_or(RgAttemptError::SpawnFailed)?;
    let stderr = child.stderr.take();

    // 异步排空 stderr（上限截断保留前 8KiB），杜绝管道写满死锁
    let stderr_task = tokio::spawn(async move {
        let mut collected = Vec::new();
        if let Some(mut err_pipe) = stderr {
            let mut chunk = [0u8; 2048];
            loop {
                match err_pipe.read(&mut chunk).await {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        if collected.len() < MAX_STDERR_BYTES {
                            let remain = MAX_STDERR_BYTES - collected.len();
                            collected.extend_from_slice(&chunk[..n.min(remain)]);
                        }
                    }
                }
            }
        }
        String::from_utf8_lossy(&collected).into_owned()
    });

    let mut reader = BufReader::with_capacity(32 * 1024, stdout);
    let mut line_buf = Vec::with_capacity(4096);
    let mut matches: Vec<ExactMatch> = Vec::new();
    let mut file_order: Vec<String> = Vec::new();
    let mut file_seen: HashSet<String> = HashSet::new();
    let mut warnings: Vec<String> = Vec::new();

    // 上下文归集状态（单文件流式窗口）
    let mut current_file = String::new();
    let mut pending_before: VecDeque<ContextLine> = VecDeque::new();
    let mut last_match_idx: Option<usize> = None;

    let mut truncated = false;
    let mut was_cancelled = false;
    let mut was_timed_out = false;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(RG_TIMEOUT_SECS);

    loop {
        let status = tokio::select! {
            biased;
            _ = wait_cancelled(cancelled) => {
                was_cancelled = true;
                let _ = child.kill().await;
                break;
            }
            _ = tokio::time::sleep_until(deadline) => {
                was_timed_out = true;
                let _ = child.kill().await;
                break;
            }
            res = read_line_bounded(&mut reader, &mut line_buf, MAX_RG_JSON_LINE_BYTES) => {
                match res {
                    Ok(st) => st,
                    Err(_) => break,
                }
            }
        };

        match status {
            LineReadStatus::Eof => break,
            LineReadStatus::TooLong => {
                warnings.push("ripgrep 输出单行 JSON 超过 1MiB 安全上限，已提前终止扫描。".to_string());
                truncated = true;
                let _ = child.kill().await;
                break;
            }
            LineReadStatus::Line => {}
        }

        let line_str = String::from_utf8_lossy(&line_buf);
        let trimmed = line_str.trim();
        if trimmed.is_empty() {
            continue;
        }

        let Ok(event) = serde_json::from_str::<Value>(trimmed) else {
            continue;
        };

        let event_type = event.get("type").and_then(|v| v.as_str()).unwrap_or("");
        let data = match event.get("data") {
            Some(d) => d,
            None => continue,
        };

        match event_type {
            "begin" => {
                current_file = data
                    .get("path")
                    .and_then(decode_rg_text_field)
                    .unwrap_or_default();
                pending_before.clear();
                last_match_idx = None;
            }
            "end" => {
                pending_before.clear();
                last_match_idx = None;
            }
            "context" if params.context_lines > 0 && params.match_per_line => {
                let file = data
                    .get("path")
                    .and_then(decode_rg_text_field)
                    .unwrap_or_else(|| current_file.clone());
                let line_no = data
                    .get("line_number")
                    .and_then(|v| v.as_u64())
                    .unwrap_or(0) as usize;
                let text = data
                    .get("lines")
                    .and_then(decode_rg_text_field)
                    .unwrap_or_default();
                let ctx_line = ContextLine {
                    line: line_no,
                    content: truncate_display_line(&text),
                };

                if file != current_file {
                    current_file = file;
                    pending_before.clear();
                    last_match_idx = None;
                }

                if let Some(idx) = last_match_idx {
                    if let Some(prev) = matches.get_mut(idx) {
                        if prev.file == current_file
                            && line_no > prev.line
                            && line_no <= prev.line + params.context_lines
                            && prev.context_after.len() < params.context_lines
                        {
                            prev.context_after.push(ctx_line.clone());
                        }
                    }
                }

                if pending_before.len() >= params.context_lines {
                    pending_before.pop_front();
                }
                pending_before.push_back(ctx_line);
            }
            "match" => {
                let file = data
                    .get("path")
                    .and_then(decode_rg_text_field)
                    .unwrap_or_else(|| current_file.clone());
                if file.is_empty() {
                    continue;
                }
                if file != current_file {
                    current_file = file.clone();
                    pending_before.clear();
                    last_match_idx = None;
                }

                if file_seen.insert(file.clone()) {
                    file_order.push(file.clone());
                }

                if params.match_per_line {
                    let line_no = data
                        .get("line_number")
                        .and_then(|v| v.as_u64())
                        .unwrap_or(0) as usize;
                    let text = data
                        .get("lines")
                        .and_then(decode_rg_text_field)
                        .unwrap_or_default();

                    let context_before = if params.context_lines > 0 {
                        pending_before
                            .iter()
                            .filter(|c| {
                                c.line < line_no
                                    && line_no.saturating_sub(c.line) <= params.context_lines
                            })
                            .cloned()
                            .collect()
                    } else {
                        Vec::new()
                    };

                    matches.push(ExactMatch {
                        file,
                        line: line_no,
                        content: truncate_display_line(&text),
                        context_before,
                        context_after: Vec::new(),
                    });
                    last_match_idx = Some(matches.len() - 1);
                }

                // 达到 maxResults 立刻 kill 底层 rg 进程早停
                let current_count = if params.match_per_line {
                    matches.len()
                } else {
                    file_order.len()
                };
                if current_count >= params.max_results {
                    truncated = true;
                    let _ = child.kill().await;
                    break;
                }
            }
            _ => {}
        }
    }

    // 回收子进程句柄，防止僵尸进程残留
    let exit_status = tokio::time::timeout(Duration::from_secs(2), child.wait())
        .await
        .ok()
        .and_then(|r| r.ok());
    let stderr_text = tokio::time::timeout(Duration::from_secs(1), stderr_task)
        .await
        .ok()
        .and_then(|r| r.ok())
        .unwrap_or_default();

    if was_cancelled {
        return Err(RgAttemptError::Fatal(SearchError::Cancelled));
    }
    if was_timed_out {
        return Err(RgAttemptError::Fatal(SearchError::TimedOut(RG_TIMEOUT_SECS)));
    }

    if !truncated {
        if let Some(status) = exit_status {
            if let Some(code) = status.code() {
                // rg 规范：0=命中，1=无命中，>=2=错误
                if code > 1 && !stderr_text.trim().is_empty() {
                    let trimmed_err = stderr_text.trim();
                    let preview: String = trimmed_err.chars().take(300).collect();
                    return Err(RgAttemptError::Fatal(SearchError::RgError(preview)));
                }
            }
        }
    }

    let engine = if truncated {
        "ripgrep (early-stop)".to_string()
    } else {
        "ripgrep".to_string()
    };

    Ok(ExactSearchOutput {
        matches,
        files: file_order,
        engine,
        truncated,
        warnings,
    })
}

async fn search_exact_native(
    params: SingleQueryParams,
    cancelled: Arc<AtomicBool>,
) -> Result<ExactSearchOutput, SearchError> {
    tokio::task::spawn_blocking(move || search_exact_native_sync(&params, &cancelled))
        .await
        .map_err(|e| SearchError::Internal(format!("原生 exact 扫描线程异常: {e}")))?
}

enum ExactMatcher {
    LiteralCaseSensitive(String),
    Regex(Regex),
}

impl ExactMatcher {
    fn build(query: &str, is_regex: bool, case_sensitive: bool) -> Result<Self, SearchError> {
        if is_regex {
            let re = RegexBuilder::new(query)
                .case_insensitive(!case_sensitive)
                .build()
                .map_err(|e| SearchError::InvalidRegex(e.to_string()))?;
            Ok(Self::Regex(re))
        } else if case_sensitive {
            Ok(Self::LiteralCaseSensitive(query.to_string()))
        } else {
            let escaped = regex::escape(query);
            let re = RegexBuilder::new(&escaped)
                .case_insensitive(true)
                .build()
                .map_err(|e| SearchError::Internal(e.to_string()))?;
            Ok(Self::Regex(re))
        }
    }

    fn is_match(&self, line: &str) -> bool {
        match self {
            Self::LiteralCaseSensitive(needle) => line.contains(needle.as_str()),
            Self::Regex(re) => re.is_match(line),
        }
    }
}

fn scan_single_file_exact(
    disk_path: &Path,
    display_path: &str,
    range: LineRangeSpec,
    matcher: &ExactMatcher,
    params: &SingleQueryParams,
    max_file_bytes: u64,
    matches: &mut Vec<ExactMatch>,
    file_order: &mut Vec<String>,
    file_seen: &mut HashSet<String>,
) -> bool {
    let Some(content) = read_text_file_safe(disk_path, max_file_bytes) else {
        return false;
    };
    let lines: Vec<&str> = content.lines().collect();
    let Some((start_line, end_line)) = resolve_line_range(range, lines.len()) else {
        return false;
    };

    for line_no in start_line..=end_line {
        let idx = line_no - 1;
        let line = lines[idx];
        if matcher.is_match(line) {
            if file_seen.insert(display_path.to_string()) {
                file_order.push(display_path.to_string());
            }
            if params.match_per_line {
                let (context_before, context_after) =
                    collect_context_lines(&lines, idx, params.context_lines);
                matches.push(ExactMatch {
                    file: display_path.to_string(),
                    line: line_no,
                    content: truncate_display_line(line),
                    context_before,
                    context_after,
                });
                if matches.len() >= params.max_results {
                    return true;
                }
            } else {
                if file_order.len() >= params.max_results {
                    return true;
                }
                // 文件级模式命中当前文件后即可直接跳至下一文件
                return false;
            }
        }
    }
    false
}

fn search_exact_native_sync(
    params: &SingleQueryParams,
    cancelled: &AtomicBool,
) -> Result<ExactSearchOutput, SearchError> {
    let matcher = ExactMatcher::build(&params.query, params.is_regex, params.case_sensitive)?;
    let max_file_bytes = configured_max_file_bytes();
    let mut matches: Vec<ExactMatch> = Vec::new();
    let mut file_order: Vec<String> = Vec::new();
    let mut file_seen: HashSet<String> = HashSet::new();
    let mut truncated = false;
    let mut warnings = Vec::new();

    // 路径 1：显式 files[] 定点范围搜索
    if !params.files.is_empty() {
        let (targets, mut file_warnings) = resolve_explicit_files(&params.search_path, &params.files);
        warnings.append(&mut file_warnings);
        for target in targets {
            if cancelled.load(Ordering::Acquire) {
                return Err(SearchError::Cancelled);
            }
            if scan_single_file_exact(
                &target.disk_path,
                &target.display_path,
                target.range,
                &matcher,
                params,
                max_file_bytes,
                &mut matches,
                &mut file_order,
                &mut file_seen,
            ) {
                truncated = true;
                break;
            }
        }
        return Ok(ExactSearchOutput {
            matches,
            files: file_order,
            engine: "rust-native (files)".to_string(),
            truncated,
            warnings,
        });
    }

    let root = Path::new(&params.search_path);

    // 路径 2：searchPath 本身是单文件
    if root.is_file() {
        if cancelled.load(Ordering::Acquire) {
            return Err(SearchError::Cancelled);
        }
        truncated = scan_single_file_exact(
            root,
            &params.search_path,
            LineRangeSpec::Full,
            &matcher,
            params,
            max_file_bytes,
            &mut matches,
            &mut file_order,
            &mut file_seen,
        );
        return Ok(ExactSearchOutput {
            matches,
            files: file_order,
            engine: "rust-native (single-file)".to_string(),
            truncated,
            warnings,
        });
    }

    // 路径 3：目录 walkdir 扫描
    let excludes = build_native_excludes(params.excludes.as_deref());
    let includes: Vec<CompiledGlob> = params
        .includes
        .iter()
        .map(|p| CompiledGlob::new_include(p))
        .collect();

    let walker = WalkDir::new(root)
        .follow_links(false)
        .into_iter()
        .filter_entry(|entry| {
            if entry.depth() == 0 {
                return true;
            }
            let name = entry.file_name().to_string_lossy();
            if is_windows_reserved_name(&name) {
                return false;
            }
            let rel = relative_slash_path(root, entry.path());
            !excludes.iter().any(|g| g.matches(&name, &rel))
        });

    for entry in walker.flatten() {
        if cancelled.load(Ordering::Acquire) {
            return Err(SearchError::Cancelled);
        }
        if !entry.file_type().is_file() {
            continue;
        }
        let path = entry.path();
        if !includes.is_empty() {
            let name = entry.file_name().to_string_lossy();
            let rel = relative_slash_path(root, path);
            if !includes.iter().any(|g| g.matches_include(&name, &rel)) {
                continue;
            }
        }
        let display = path.to_string_lossy().to_string();
        if scan_single_file_exact(
            path,
            &display,
            LineRangeSpec::Full,
            &matcher,
            params,
            max_file_bytes,
            &mut matches,
            &mut file_order,
            &mut file_seen,
        ) {
            truncated = true;
            break;
        }
    }

    Ok(ExactSearchOutput {
        matches,
        files: file_order,
        engine: "rust-native".to_string(),
        truncated,
        warnings,
    })
}

// ============================================================================
// fuzzy 模式：原生加权符号/多词/驼峰/子串评分搜索
// ============================================================================

struct DefPatterns {
    rust_fn: Regex,
    py_def: Regex,
    js_fn: Regex,
    go_func: Regex,
    type_decl: Regex,
    rust_impl: Regex,
    export_decl: Regex,
    arrow_fn: Regex,
    method_decl: Regex,
}

static DEF_PATTERNS: Lazy<DefPatterns> = Lazy::new(|| DefPatterns {
    rust_fn: Regex::new(
        r#"^\s*(?:pub(?:\([^)]*\))?\s+)?(?:default\s+)?(?:const\s+)?(?:async\s+)?(?:unsafe\s+)?(?:extern\s+(?:"[^"]*"\s+)?)?fn\s+([A-Za-z_]\w*)"#,
    )
    .expect("valid rust_fn regex"),
    py_def: Regex::new(r#"^\s*(?:async\s+)?def\s+([A-Za-z_]\w*)"#)
        .expect("valid py_def regex"),
    js_fn: Regex::new(
        r#"^\s*(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:async\s+)?function\*?\s+([A-Za-z_]\w*)"#,
    )
    .expect("valid js_fn regex"),
    go_func: Regex::new(r#"^\s*func\s+(?:\([^)]*\)\s+)?([A-Za-z_]\w*)"#)
        .expect("valid go_func regex"),
    type_decl: Regex::new(
        r#"^\s*(?:pub(?:\([^)]*\))?\s+)?(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:abstract\s+|sealed\s+|data\s+)?(class|struct|enum|interface|trait|type)\s+([A-Za-z_]\w*)"#,
    )
    .expect("valid type_decl regex"),
    rust_impl: Regex::new(
        r#"^\s*(?:unsafe\s+)?impl(?:<[^>]*>)?\s+(?:[A-Za-z_][\w:<>]*\s+for\s+)?([A-Za-z_][\w:]*)"#,
    )
    .expect("valid rust_impl regex"),
    export_decl: Regex::new(
        r#"^\s*export\s+(?:default\s+(?:(?:const|let|var|async)\s+)?|(?:const|let|var)\s+)([A-Za-z_]\w*)"#,
    )
    .expect("valid export_decl regex"),
    arrow_fn: Regex::new(
        r#"^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_]\w*)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_]\w*)\s*=>"#,
    )
    .expect("valid arrow_fn regex"),
    method_decl: Regex::new(
        r#"^\s*(?:(?:public|private|protected|static|readonly|override|async)\s+)+([A-Za-z_]\w*)\s*\("#,
    )
    .expect("valid method_decl regex"),
});

struct DefinitionInfo {
    kind: &'static str,
    name: String,
}

fn detect_definition_line(line: &str) -> Option<DefinitionInfo> {
    let p = &*DEF_PATTERNS;
    if let Some(cap) = p.rust_fn.captures(line) {
        return Some(DefinitionInfo {
            kind: "fn",
            name: cap[1].to_string(),
        });
    }
    if let Some(cap) = p.py_def.captures(line) {
        return Some(DefinitionInfo {
            kind: "def",
            name: cap[1].to_string(),
        });
    }
    if let Some(cap) = p.js_fn.captures(line) {
        return Some(DefinitionInfo {
            kind: "function",
            name: cap[1].to_string(),
        });
    }
    if let Some(cap) = p.go_func.captures(line) {
        return Some(DefinitionInfo {
            kind: "func",
            name: cap[1].to_string(),
        });
    }
    if let Some(cap) = p.type_decl.captures(line) {
        let kind = match &cap[1] {
            "class" => "class",
            "struct" => "struct",
            "enum" => "enum",
            "interface" => "interface",
            "trait" => "trait",
            "type" => "type",
            _ => "type",
        };
        return Some(DefinitionInfo {
            kind,
            name: cap[2].to_string(),
        });
    }
    if let Some(cap) = p.rust_impl.captures(line) {
        return Some(DefinitionInfo {
            kind: "impl",
            name: cap[1].to_string(),
        });
    }
    if let Some(cap) = p.arrow_fn.captures(line) {
        return Some(DefinitionInfo {
            kind: "function",
            name: cap[1].to_string(),
        });
    }
    if let Some(cap) = p.export_decl.captures(line) {
        return Some(DefinitionInfo {
            kind: "export",
            name: cap[1].to_string(),
        });
    }
    if let Some(cap) = p.method_decl.captures(line) {
        return Some(DefinitionInfo {
            kind: "method",
            name: cap[1].to_string(),
        });
    }
    None
}

/// 将标识符或短语按空白、标点、蛇形与驼峰边界拆分为小写词元列表。
fn split_identifier_tokens(text: &str) -> Vec<String> {
    let mut tokens = Vec::new();
    let mut current = String::new();
    let chars: Vec<char> = text.chars().collect();

    for i in 0..chars.len() {
        let ch = chars[i];
        if !ch.is_alphanumeric() {
            if !current.is_empty() {
                tokens.push(current.to_lowercase());
                current.clear();
            }
            continue;
        }
        if !current.is_empty() {
            let prev = chars[i - 1];
            let next_is_lower = chars.get(i + 1).is_some_and(|c| c.is_lowercase());
            let camel_boundary = (prev.is_lowercase() && ch.is_uppercase())
                || (prev.is_uppercase() && ch.is_uppercase() && next_is_lower)
                || (prev.is_ascii_digit() != ch.is_ascii_digit());
            if camel_boundary {
                tokens.push(current.to_lowercase());
                current.clear();
            }
        }
        current.push(ch);
    }
    if !current.is_empty() {
        tokens.push(current.to_lowercase());
    }
    tokens
}

fn dedupe_preserve_order(items: Vec<String>) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut out = Vec::with_capacity(items.len());
    for item in items {
        if !item.is_empty() && seen.insert(item.clone()) {
            out.push(item);
        }
    }
    out
}

struct FuzzyQuery {
    raw_trimmed: String,
    raw_lower: String,
    raw_compact: String,
    subtokens: Vec<String>,
    is_short_ascii_alpha: bool,
}

impl FuzzyQuery {
    fn new(query: &str) -> Self {
        let raw_trimmed = query.trim().to_string();
        let raw_lower = raw_trimmed.to_lowercase();
        let raw_compact: String = raw_lower
            .chars()
            .filter(|c| c.is_alphanumeric())
            .collect();
        let mut subtokens = dedupe_preserve_order(split_identifier_tokens(&raw_trimmed));
        if subtokens.is_empty() && !raw_lower.is_empty() {
            subtokens.push(raw_lower.clone());
        }
        let is_short_ascii_alpha = raw_compact.len() >= 2
            && raw_compact.len() <= 8
            && raw_compact.chars().all(|c| c.is_ascii_lowercase());
        Self {
            raw_trimmed,
            raw_lower,
            raw_compact,
            subtokens,
            is_short_ascii_alpha,
        }
    }
}

fn is_word_boundary_match(haystack: &str, needle: &str) -> bool {
    if needle.is_empty() {
        return false;
    }
    let mut start = 0;
    while let Some(pos) = haystack[start..].find(needle) {
        let abs = start + pos;
        let left_ok = haystack[..abs]
            .chars()
            .next_back()
            .map(|c| !c.is_alphanumeric() && c != '_')
            .unwrap_or(true);
        let right_ok = haystack[abs + needle.len()..]
            .chars()
            .next()
            .map(|c| !c.is_alphanumeric() && c != '_')
            .unwrap_or(true);
        if left_ok && right_ok {
            return true;
        }
        let step = haystack[abs..]
            .chars()
            .next()
            .map(|c| c.len_utf8())
            .unwrap_or(1);
        start = abs + step;
    }
    false
}

/// 计算有序子序列匹配质量（0.0..=1.0），连续命中与首字符命中加权更高。
fn subsequence_quality(needle: &str, haystack: &str) -> f64 {
    if needle.is_empty() || haystack.is_empty() {
        return 0.0;
    }
    let n_chars: Vec<char> = needle.chars().collect();
    let h_chars: Vec<char> = haystack.chars().collect();
    if n_chars.len() > h_chars.len() {
        return 0.0;
    }

    let mut ni = 0usize;
    let mut first_pos = 0usize;
    let mut last_pos = 0usize;
    let mut consecutive = 0usize;
    let mut prev_pos: Option<usize> = None;

    for (hi, &hc) in h_chars.iter().enumerate() {
        if hc == n_chars[ni] {
            if ni == 0 {
                first_pos = hi;
            }
            if prev_pos.is_some_and(|p| p + 1 == hi) {
                consecutive += 1;
            }
            prev_pos = Some(hi);
            last_pos = hi;
            ni += 1;
            if ni == n_chars.len() {
                break;
            }
        }
    }

    if ni < n_chars.len() {
        return 0.0;
    }

    let span = (last_pos - first_pos + 1) as f64;
    let compactness = (n_chars.len() as f64 / span).clamp(0.0, 1.0);
    let contiguity = if n_chars.len() > 1 {
        (consecutive as f64 / (n_chars.len() - 1) as f64).clamp(0.0, 1.0)
    } else {
        1.0
    };
    let prefix_bonus = if first_pos == 0 { 0.15 } else { 0.0 };
    (0.50 * compactness + 0.35 * contiguity + prefix_bonus).clamp(0.0, 1.0)
}

fn is_pure_comment_line(line: &str) -> bool {
    let t = line.trim_start();
    t.starts_with("//")
        || t.starts_with('#')
        || t.starts_with("/*")
        || t.starts_with('*')
        || t.starts_with("<!--")
        || t.starts_with("-- ")
}

fn score_symbol_match(query: &FuzzyQuery, symbol_name: &str) -> f64 {
    let sym_lower = symbol_name.to_lowercase();
    let sym_compact: String = sym_lower.chars().filter(|c| c.is_alphanumeric()).collect();

    let mut score = 0.0;

    if sym_lower == query.raw_lower || (!query.raw_compact.is_empty() && sym_compact == query.raw_compact) {
        score += 48.0;
    } else if sym_lower.starts_with(&query.raw_lower)
        || (!query.raw_compact.is_empty() && sym_compact.starts_with(&query.raw_compact))
    {
        score += 34.0;
    } else if sym_lower.contains(&query.raw_lower)
        || (!query.raw_compact.is_empty() && sym_compact.contains(&query.raw_compact))
    {
        score += 24.0;
    }

    let sym_tokens = split_identifier_tokens(symbol_name);
    if !sym_tokens.is_empty() && !query.subtokens.is_empty() {
        let mut matched = 0usize;
        let mut exact_tok = 0usize;
        for qt in &query.subtokens {
            if sym_tokens.iter().any(|st| st == qt) {
                matched += 1;
                exact_tok += 1;
            } else if sym_tokens.iter().any(|st| st.starts_with(qt) || st.contains(qt)) {
                matched += 1;
            }
        }
        if matched > 0 {
            let ratio = matched as f64 / query.subtokens.len() as f64;
            score += 20.0 * ratio + 6.0 * (exact_tok as f64 / query.subtokens.len() as f64);
            if matched == query.subtokens.len() && query.subtokens.len() > 1 {
                score += 12.0;
            }
        }

        // 驼峰/蛇形首字母缩写匹配（如 "ssr" -> SmartSearchResult）
        if query.is_short_ascii_alpha && sym_tokens.len() >= query.raw_compact.len() {
            let initials: String = sym_tokens
                .iter()
                .filter_map(|t| t.chars().next())
                .collect();
            if initials == query.raw_compact {
                score += 26.0;
            } else if initials.starts_with(&query.raw_compact) {
                score += 20.0;
            } else if initials.contains(&query.raw_compact) {
                score += 14.0;
            }
        }
    }

    if score == 0.0 && query.raw_compact.len() >= 2 {
        let q = subsequence_quality(&query.raw_compact, &sym_compact);
        if q >= 0.55 {
            score += 18.0 * q;
        }
    }

    score
}

struct ScoredLine {
    score: f64,
    is_definition: bool,
    symbol: Option<String>,
    symbol_kind: Option<String>,
}

fn score_fuzzy_line(
    query: &FuzzyQuery,
    line: &str,
    file_stem_lower: &str,
) -> Option<ScoredLine> {
    let trimmed = line.trim();
    if trimmed.is_empty() {
        return None;
    }

    // 超长压缩单行仅取前段用于匹配，避免单行拖慢扫描
    let scan_slice: String;
    let scan_line = if trimmed.len() > MAX_FUZZY_LINE_SCAN_CHARS {
        scan_slice = trimmed.chars().take(MAX_FUZZY_LINE_SCAN_CHARS).collect();
        scan_slice.as_str()
    } else {
        trimmed
    };

    let def_info = detect_definition_line(scan_line);
    let line_lower = scan_line.to_lowercase();

    // 快速过滤：行内未包含任何 subtoken 且定义符号也不匹配时直接跳过
    let has_raw = line_lower.contains(&query.raw_lower);
    let mut matched_subtokens = 0usize;
    let mut boundary_subtokens = 0usize;
    for tok in &query.subtokens {
        if line_lower.contains(tok.as_str()) {
            matched_subtokens += 1;
            if is_word_boundary_match(&line_lower, tok) {
                boundary_subtokens += 1;
            }
        }
    }

    let sym_score = def_info
        .as_ref()
        .map(|d| score_symbol_match(query, &d.name))
        .unwrap_or(0.0);

    if !has_raw && matched_subtokens == 0 && sym_score == 0.0 {
        // 仅当查询较短且整行可能存在驼峰子序列时对非定义行不放宽，避免大量噪声
        return None;
    }

    let mut score = 0.0;

    // 1. 完整子串 / 整词匹配分
    if has_raw {
        if is_word_boundary_match(&line_lower, &query.raw_lower) {
            score += 36.0;
        } else {
            score += 24.0;
        }
        if scan_line.contains(&query.raw_trimmed) {
            score += 4.0;
        }
    }

    // 2. 多词 / 驼峰拆词覆盖分
    if matched_subtokens > 0 {
        let total = query.subtokens.len().max(1) as f64;
        let ratio = matched_subtokens as f64 / total;
        let boundary_ratio = boundary_subtokens as f64 / total;
        if query.subtokens.len() > 1 {
            score += 28.0 * ratio + 8.0 * boundary_ratio;
            if matched_subtokens == query.subtokens.len() {
                score += 14.0;
            }
        } else if !has_raw {
            score += 18.0 * ratio + 6.0 * boundary_ratio;
        } else if boundary_subtokens > 0 {
            score += 4.0;
        }
    }

    // 3. 符号定义行加权
    let is_definition = def_info.is_some();
    if is_definition {
        if sym_score > 0.0 {
            score += sym_score + 18.0;
        } else if score > 0.0 {
            // 定义行但命中在参数或返回类型上，给中等定义加权
            score += 8.0;
        }
    }

    if score < 12.0 {
        return None;
    }

    // 4. 文件名相关性微调（仅在行本身已达阈值后加分）
    if !file_stem_lower.is_empty() && !query.subtokens.is_empty() {
        let file_hits = query
            .subtokens
            .iter()
            .filter(|t| file_stem_lower.contains(t.as_str()))
            .count();
        if file_hits > 0 {
            score += 5.0 * (file_hits as f64 / query.subtokens.len() as f64);
        }
    }

    // 5. 纯注释行轻度降权，让真实定义与调用代码排前
    if !is_definition && is_pure_comment_line(scan_line) {
        score *= 0.82;
    }

    if score < 12.0 {
        return None;
    }

    // 保留 1 位小数，输出整洁
    let rounded = (score * 10.0).round() / 10.0;
    Some(ScoredLine {
        score: rounded,
        is_definition,
        symbol: def_info.as_ref().map(|d| d.name.clone()),
        symbol_kind: def_info.map(|d| d.kind.to_string()),
    })
}

async fn execute_fuzzy(
    params: SingleQueryParams,
    cancelled: Arc<AtomicBool>,
) -> Result<FuzzySearchOutput, SearchError> {
    if cancelled.load(Ordering::Acquire) {
        return Err(SearchError::Cancelled);
    }
    tokio::task::spawn_blocking(move || search_fuzzy_sync(&params, &cancelled))
        .await
        .map_err(|e| SearchError::Internal(format!("原生 fuzzy 扫描线程异常: {e}")))?
}

fn push_top_fuzzy(heap: &mut Vec<FuzzyMatch>, item: FuzzyMatch, cap: usize) {
    if heap.len() < cap {
        heap.push(item);
        return;
    }
    // 当缓冲区超额两倍时按分裁剪，保持低内存占用与高吞吐
    heap.push(item);
    if heap.len() >= cap.saturating_mul(2).max(64) {
        sort_fuzzy_matches(heap);
        heap.truncate(cap);
    }
}

fn sort_fuzzy_matches(matches: &mut [FuzzyMatch]) {
    matches.sort_by(|a, b| {
        b.score
            .total_cmp(&a.score)
            .then_with(|| a.file.cmp(&b.file))
            .then_with(|| a.line.cmp(&b.line))
    });
}

fn scan_single_file_fuzzy(
    disk_path: &Path,
    display_path: &str,
    range: LineRangeSpec,
    query: &FuzzyQuery,
    context_lines: usize,
    max_file_bytes: u64,
    candidates: &mut Vec<FuzzyMatch>,
    keep_cap: usize,
) -> bool {
    let Some(content) = read_text_file_safe(disk_path, max_file_bytes) else {
        return false;
    };
    let lines: Vec<&str> = content.lines().collect();
    let Some((start_line, end_line)) = resolve_line_range(range, lines.len()) else {
        return true;
    };

    let file_stem_lower = disk_path
        .file_stem()
        .map(|s| s.to_string_lossy().to_lowercase())
        .unwrap_or_default();

    // 单文件内记录高分行，避免同一文件被海量相似行刷屏占满候选池
    let per_file_cap = keep_cap.clamp(8, 50);
    let mut file_hits: Vec<(usize, ScoredLine)> = Vec::new();

    for line_no in start_line..=end_line {
        let idx = line_no - 1;
        if let Some(scored) = score_fuzzy_line(query, lines[idx], &file_stem_lower) {
            file_hits.push((idx, scored));
        }
    }

    if file_hits.len() > per_file_cap {
        file_hits.sort_by(|a, b| b.1.score.total_cmp(&a.1.score).then_with(|| a.0.cmp(&b.0)));
        file_hits.truncate(per_file_cap);
    }

    for (idx, scored) in file_hits {
        let (context_before, context_after) = collect_context_lines(&lines, idx, context_lines);
        let item = FuzzyMatch {
            file: display_path.to_string(),
            line: idx + 1,
            score: scored.score,
            is_definition: scored.is_definition,
            symbol: scored.symbol,
            symbol_kind: scored.symbol_kind,
            content: truncate_display_line(lines[idx]),
            context_before,
            context_after,
        };
        push_top_fuzzy(candidates, item, keep_cap);
    }

    true
}

fn search_fuzzy_sync(
    params: &SingleQueryParams,
    cancelled: &AtomicBool,
) -> Result<FuzzySearchOutput, SearchError> {
    let query = FuzzyQuery::new(&params.query);
    let max_file_bytes = configured_max_file_bytes();
    let context_lines = if params.context_explicit {
        params.context_lines
    } else {
        DEFAULT_FUZZY_CONTEXT_LINES
    };
    let keep_cap = params.max_results;

    let mut candidates: Vec<FuzzyMatch> = Vec::with_capacity(keep_cap.min(256));
    let mut scanned_files = 0usize;
    let mut truncated = false;
    let mut warnings = Vec::new();

    // 路径 1：显式 files[] 定点范围搜索
    if !params.files.is_empty() {
        let (targets, mut file_warnings) = resolve_explicit_files(&params.search_path, &params.files);
        warnings.append(&mut file_warnings);
        for target in targets {
            if cancelled.load(Ordering::Acquire) {
                return Err(SearchError::Cancelled);
            }
            if scan_single_file_fuzzy(
                &target.disk_path,
                &target.display_path,
                target.range,
                &query,
                context_lines,
                max_file_bytes,
                &mut candidates,
                keep_cap,
            ) {
                scanned_files += 1;
            }
        }
        sort_fuzzy_matches(&mut candidates);
        candidates.truncate(keep_cap);
        return Ok(FuzzySearchOutput {
            matches: candidates,
            scanned_files,
            truncated,
            warnings,
        });
    }

    let root = Path::new(&params.search_path);

    // 路径 2：searchPath 本身是单文件
    if root.is_file() {
        if cancelled.load(Ordering::Acquire) {
            return Err(SearchError::Cancelled);
        }
        if scan_single_file_fuzzy(
            root,
            &params.search_path,
            LineRangeSpec::Full,
            &query,
            context_lines,
            max_file_bytes,
            &mut candidates,
            keep_cap,
        ) {
            scanned_files += 1;
        }
        sort_fuzzy_matches(&mut candidates);
        candidates.truncate(keep_cap);
        return Ok(FuzzySearchOutput {
            matches: candidates,
            scanned_files,
            truncated,
            warnings,
        });
    }

    // 路径 3：目录 walkdir 扫描
    let excludes = build_native_excludes(params.excludes.as_deref());
    let includes: Vec<CompiledGlob> = params
        .includes
        .iter()
        .map(|p| CompiledGlob::new_include(p))
        .collect();

    let walker = WalkDir::new(root)
        .follow_links(false)
        .into_iter()
        .filter_entry(|entry| {
            if entry.depth() == 0 {
                return true;
            }
            let name = entry.file_name().to_string_lossy();
            if is_windows_reserved_name(&name) {
                return false;
            }
            let rel = relative_slash_path(root, entry.path());
            !excludes.iter().any(|g| g.matches(&name, &rel))
        });

    for entry in walker.flatten() {
        if cancelled.load(Ordering::Acquire) {
            return Err(SearchError::Cancelled);
        }
        if !entry.file_type().is_file() {
            continue;
        }
        let path = entry.path();
        if !includes.is_empty() {
            let name = entry.file_name().to_string_lossy();
            let rel = relative_slash_path(root, path);
            if !includes.iter().any(|g| g.matches_include(&name, &rel)) {
                continue;
            }
        }
        if scanned_files >= MAX_FUZZY_SCAN_FILES {
            truncated = true;
            warnings.push(format!(
                "已达到最大扫描文件数上限 ({MAX_FUZZY_SCAN_FILES})，建议缩小 searchPath 或使用 includes 过滤。"
            ));
            break;
        }
        let display = path.to_string_lossy().to_string();
        if scan_single_file_fuzzy(
            path,
            &display,
            LineRangeSpec::Full,
            &query,
            context_lines,
            max_file_bytes,
            &mut candidates,
            keep_cap,
        ) {
            scanned_files += 1;
        }
    }

    sort_fuzzy_matches(&mut candidates);
    candidates.truncate(keep_cap);

    Ok(FuzzySearchOutput {
        matches: candidates,
        scanned_files,
        truncated,
        warnings,
    })
}

// ============================================================================
// Markdown 与 structuredContent 渲染
// ============================================================================

fn format_exact_markdown(
    params: &SingleQueryParams,
    out: &ExactSearchOutput,
    elapsed_ms: Option<u64>,
) -> String {
    let mut md = String::new();
    let cap_note = if out.truncated {
        format!("，已达上限 {} 提前停止", params.max_results)
    } else {
        String::new()
    };

    if params.match_per_line {
        if out.matches.is_empty() {
            md.push_str(&format!(
                "🔍 精确搜索 \"{}\" — 0 条结果 ({})",
                params.query, out.engine
            ));
        } else {
            md.push_str(&format!(
                "🔍 精确搜索 \"{}\" — {} 条结果 ({}{})\n",
                params.query,
                out.matches.len(),
                out.engine,
                cap_note
            ));

            // 保持文件出现顺序分组展示
            let mut order: Vec<&str> = Vec::new();
            let mut grouped: HashMap<&str, Vec<&ExactMatch>> = HashMap::new();
            for m in &out.matches {
                let key = m.file.as_str();
                if !grouped.contains_key(key) {
                    order.push(key);
                }
                grouped.entry(key).or_default().push(m);
            }

            for file in order {
                md.push_str(&format!("\n📄 {file}\n"));
                if let Some(items) = grouped.get(file) {
                    for m in items {
                        for cb in &m.context_before {
                            md.push_str(&format!("    L{} | {}\n", cb.line, cb.content));
                        }
                        md.push_str(&format!("  L{}: {}\n", m.line, m.content));
                        for ca in &m.context_after {
                            md.push_str(&format!("    L{} | {}\n", ca.line, ca.content));
                        }
                    }
                }
            }
        }
    } else if out.files.is_empty() {
        md.push_str(&format!(
            "🔍 精确搜索 \"{}\" — 0 个文件 ({})",
            params.query, out.engine
        ));
    } else {
        md.push_str(&format!(
            "🔍 精确搜索 \"{}\" — {} 个文件 ({}{})\n\n",
            params.query,
            out.files.len(),
            out.engine,
            cap_note
        ));
        for f in &out.files {
            md.push_str(&format!("📄 {f}\n"));
        }
    }

    if !out.warnings.is_empty() {
        md.push_str("\n⚠️ 提示:\n");
        for w in &out.warnings {
            md.push_str(&format!("- {w}\n"));
        }
    }

    if let Some(ms) = elapsed_ms {
        md.push_str(&format!("\n⏱ 耗时: {:.3}s ({}ms)", ms as f64 / 1000.0, ms));
    }

    md.trim_end().to_string()
}

fn build_exact_structured(
    params: &SingleQueryParams,
    out: &ExactSearchOutput,
    elapsed_ms: u64,
) -> Value {
    let total_matches = if params.match_per_line {
        out.matches.len()
    } else {
        out.files.len()
    };
    let mut obj = json!({
        "ok": true,
        "mode": "exact",
        "query": params.query,
        "searchPath": params.search_path,
        "engine": out.engine,
        "truncated": out.truncated,
        "matchPerLine": params.match_per_line,
        "maxResults": params.max_results,
        "totalMatches": total_matches,
        "matchedFiles": out.files.len(),
        "elapsedMs": elapsed_ms,
        "matches": out.matches,
        "files": out.files,
    });
    if !out.warnings.is_empty() {
        obj["warnings"] = json!(out.warnings);
    }
    obj
}

fn format_fuzzy_markdown(
    params: &SingleQueryParams,
    out: &FuzzySearchOutput,
    elapsed_ms: Option<u64>,
) -> String {
    let mut md = String::new();
    if out.matches.is_empty() {
        md.push_str(&format!(
            "🔍 模糊搜索 \"{}\" — 0 条匹配 (rust-fuzzy，已扫描 {} 个文件)",
            params.query, out.scanned_files
        ));
    } else {
        md.push_str(&format!(
            "🔍 模糊搜索 \"{}\" — {} 条最佳匹配 (rust-fuzzy，已扫描 {} 个文件)\n",
            params.query,
            out.matches.len(),
            out.scanned_files
        ));

        for m in &out.matches {
            let sym_tag = match (&m.symbol_kind, &m.symbol) {
                (Some(kind), Some(sym)) => format!(" [{kind} {sym}]"),
                _ => String::new(),
            };
            md.push_str(&format!(
                "\n📄 {} (L{}{}) — 匹配度: {:.1}\n",
                m.file, m.line, sym_tag, m.score
            ));
            for cb in &m.context_before {
                md.push_str(&format!("    L{} | {}\n", cb.line, cb.content));
            }
            md.push_str(&format!("  > L{}: {}\n", m.line, m.content));
            for ca in &m.context_after {
                md.push_str(&format!("    L{} | {}\n", ca.line, ca.content));
            }
        }
    }

    if !out.warnings.is_empty() {
        md.push_str("\n⚠️ 提示:\n");
        for w in &out.warnings {
            md.push_str(&format!("- {w}\n"));
        }
    }

    if let Some(ms) = elapsed_ms {
        md.push_str(&format!("\n⏱ 耗时: {:.3}s ({}ms)", ms as f64 / 1000.0, ms));
    }

    md.trim_end().to_string()
}

fn build_fuzzy_structured(
    params: &SingleQueryParams,
    out: &FuzzySearchOutput,
    elapsed_ms: u64,
) -> Value {
    let mut obj = json!({
        "ok": true,
        "mode": "fuzzy",
        "query": params.query,
        "searchPath": params.search_path,
        "engine": "rust-fuzzy",
        "truncated": out.truncated,
        "maxResults": params.max_results,
        "totalMatches": out.matches.len(),
        "scannedFiles": out.scanned_files,
        "elapsedMs": elapsed_ms,
        "matches": out.matches,
    });
    if !out.warnings.is_empty() {
        obj["warnings"] = json!(out.warnings);
    }
    obj
}

fn enforce_response_budget(text: String, hard_response_bytes: usize) -> String {
    let limit = (hard_response_bytes / 2).max(32 * 1024);
    if text.len() <= limit {
        return text;
    }
    let mut end_byte = 0usize;
    for (idx, ch) in text.char_indices() {
        let next = idx + ch.len_utf8();
        if next > limit.saturating_sub(128) {
            break;
        }
        end_byte = next;
    }
    let omitted = text.len().saturating_sub(end_byte);
    format!(
        "{}\n\n... [输出超出内联保护预算，已截断约 {} 字节；请调小 maxResults 或缩小 searchPath]",
        &text[..end_byte],
        omitted
    )
}

// ============================================================================
// 单元测试
// ============================================================================

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_windows_reserved_names() {
        for name in [
            "con", "CON", "prn", "aux", "nul", "nul.txt", "COM1", "com9.rs", "lpt1", "LPT9.log",
            "aux.", "con ",
        ] {
            assert!(is_windows_reserved_name(name), "expected reserved: {name}");
        }
        for name in ["com0", "lpt0", "com10", "common.rs", "console.ts", "null.rs", "normal.txt"] {
            assert!(!is_windows_reserved_name(name), "unexpected reserved: {name}");
        }
    }

    #[test]
    fn test_parse_line_range() {
        assert_eq!(parse_line_range(Some("620-650")), LineRangeSpec::Between(620, 650));
        assert_eq!(parse_line_range(Some("#620-650")), LineRangeSpec::Between(620, 650));
        assert_eq!(parse_line_range(Some("#L10-L20")), LineRangeSpec::Between(10, 20));
        assert_eq!(parse_line_range(Some("first25")), LineRangeSpec::First(25));
        assert_eq!(parse_line_range(Some("last15")), LineRangeSpec::Last(15));
        assert_eq!(parse_line_range(Some("42")), LineRangeSpec::Between(42, 42));
        // 无法识别或倒置范围应回退全文
        assert_eq!(parse_line_range(Some("invalid")), LineRangeSpec::Full);
        assert_eq!(parse_line_range(Some("650-620")), LineRangeSpec::Full);
        assert_eq!(parse_line_range(Some("0-10")), LineRangeSpec::Full);
        assert_eq!(parse_line_range(None), LineRangeSpec::Full);
    }

    #[test]
    fn test_cold_bridge_routing() {
        assert!(should_route_to_cold_bridge(&json!({ "taskId": "t-123" })));
        assert!(should_route_to_cold_bridge(&json!({ "mode": "exact", "query": "q", "searchPath": ".", "background": true })));
        assert!(should_route_to_cold_bridge(&json!({ "mode": "fuzzy", "query": "q", "searchPath": ".", "background": true })));
        assert!(should_route_to_cold_bridge(&json!({ "mode": "smart", "query": "q", "searchPath": "." })));
        assert!(should_route_to_cold_bridge(&json!({
            "mode": "exact",
            "queries": [
                { "query": "a" },
                { "query": "b", "mode": "smart" }
            ]
        })));
        assert!(should_route_to_cold_bridge(&json!({
            "mode": "smart",
            "queries": [
                { "query": "a" }
            ]
        })));
        assert!(!should_route_to_cold_bridge(&json!({
            "mode": "exact",
            "query": "foo",
            "searchPath": "."
        })));
        assert!(!should_route_to_cold_bridge(&json!({
            "mode": "exact",
            "query": "foo",
            "searchPath": ".",
            "background": false
        })));
        assert!(!should_route_to_cold_bridge(&json!({
            "mode": "fuzzy",
            "queries": [
                { "query": "a", "mode": "exact" },
                { "query": "b" }
            ]
        })));
        assert!(!should_route_to_cold_bridge(&json!({
            "mode": "smart",
            "queries": [
                { "query": "a", "mode": "exact" },
                { "query": "b", "mode": "fuzzy" }
            ]
        })));
    }

    #[test]
    fn test_forbidden_windsurf_chain() {
        assert!(check_forbidden_model_chain(&json!({ "modelChain": "windsurf" })).is_some());
        assert!(check_forbidden_model_chain(&json!({ "chain": "Windsurf" })).is_some());
        assert!(check_forbidden_model_chain(&json!({
            "queries": [{ "query": "x", "modelChain": "windsurf" }]
        }))
        .is_some());
        assert!(check_forbidden_model_chain(&json!({ "modelChain": "auto" })).is_none());
    }

    #[test]
    fn test_definition_detection_and_fuzzy_scoring() {
        let q = FuzzyQuery::new("parseLineRange");
        let def = score_fuzzy_line(&q, "pub fn parse_line_range(raw: Option<&str>) -> LineRange {", "smart_search")
            .expect("def line should score");
        let call = score_fuzzy_line(&q, "    let range = parse_line_range(spec);", "smart_search")
            .expect("call line should score");
        let comment = score_fuzzy_line(&q, "// parse line range helper", "smart_search")
            .expect("comment line should score");

        assert!(def.is_definition);
        assert_eq!(def.symbol.as_deref(), Some("parse_line_range"));
        assert_eq!(def.symbol_kind.as_deref(), Some("fn"));
        assert!(def.score > call.score, "def {} should outrank call {}", def.score, call.score);
        assert!(call.score > comment.score, "call {} should outrank comment {}", call.score, comment.score);
    }

    #[test]
    fn test_glob_matching() {
        let g = CompiledGlob::new_include("*.rs");
        assert!(g.matches_include("smart_search.rs", "src/tools/smart_search.rs"));
        assert!(!g.matches_include("smart_search.ts", "src/tools/smart_search.ts"));

        let g_ext = CompiledGlob::new_include(".rs");
        assert!(g_ext.matches_include("smart_search.rs", "src/tools/smart_search.rs"));

        let g2 = CompiledGlob::new_include("src/**/*.rs");
        assert!(g2.matches_include("smart_search.rs", "src/tools/smart_search.rs"));
        assert!(!g2.matches_include("smart_search.rs", "tests/smart_search.rs"));

        let g3 = CompiledGlob::new_exclude("node_modules");
        assert!(g3.matches("node_modules", "foo/node_modules"));

        let g4 = CompiledGlob::new_exclude(".git");
        assert!(g4.matches(".git", ".git"));
        assert!(!g4.matches("foo.git", "foo.git"));
    }

    #[test]
    fn test_all_definition_kinds() {
        assert_eq!(detect_definition_line("def handle_req():").map(|d| (d.kind, d.name)), Some(("def", "handle_req".to_string())));
        assert_eq!(detect_definition_line("export async function runTask()").map(|d| (d.kind, d.name)), Some(("function", "runTask".to_string())));
        assert_eq!(detect_definition_line("export class SearchEngine {").map(|d| (d.kind, d.name)), Some(("class", "SearchEngine".to_string())));
        assert_eq!(detect_definition_line("pub struct ColdBridge {").map(|d| (d.kind, d.name)), Some(("struct", "ColdBridge".to_string())));
        assert_eq!(detect_definition_line("impl<T> Display for ColdBridge {").map(|d| (d.kind, d.name)), Some(("impl", "ColdBridge".to_string())));
        assert_eq!(detect_definition_line("export const MAX_LIMIT = 10;").map(|d| (d.kind, d.name)), Some(("export", "MAX_LIMIT".to_string())));
        assert_eq!(detect_definition_line("export default SmartSearch;").map(|d| (d.kind, d.name)), Some(("export", "SmartSearch".to_string())));
    }
}
