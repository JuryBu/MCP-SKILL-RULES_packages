use std::collections::{HashMap, HashSet};
use std::env;
use std::fs;
use std::io;

use serde_json::{json, Value};

use crate::store_ro::{
    auto_summary_currentness_notice, collect_unique_tags, inspect_auto_summary_currentness,
    parse_iso_timestamp_ms, path_basename, workspace_hash, FileStampObservation, MemoryIndexEntry,
    ReadOnlyStore,
};

const BODY_SNIPPET_LIMIT: usize = 3000;
const EXACT_SHORT_QUERY_MAX: usize = 2;
const EXACT_SHORT_SINGLE_WORD_MAX_CHARS: usize = 3;

#[derive(Debug)]
pub enum ReadOnlyOutcome {
    /// 纯只读原生处理完成，直接返回 MCP CallToolResult（未写任何磁盘文件）
    Handled(Value),
    /// 命中写盘/临时文件/fuzzy/smart/EP-S/非法参数校验等场景，无缝转交受管 Node Worker
    DelegateToNode,
}

pub(crate) fn text_result(text: String) -> Value {
    json!({
        "content": [{
            "type": "text",
            "text": text,
        }]
    })
}

pub(crate) fn append_timing(mut result: Value, started_ms: i64) -> Value {
    let now_ms = chrono::Utc::now().timestamp_millis();
    let elapsed = ((now_ms - started_ms).max(0) as f64) / 1000.0;
    let timing_str = format!("\n⏱ 耗时 {elapsed:.1}s");
    if let Some(arr) = result.get_mut("content").and_then(|v| v.as_array_mut()) {
        for item in arr.iter_mut().rev() {
            let is_text = item.get("type").and_then(|t| t.as_str()) == Some("text");
            if is_text {
                if let Some(t) = item.get_mut("text").and_then(|v| v.as_str()) {
                    if !t.is_empty() {
                        *item.get_mut("text").unwrap() = Value::String(format!("{t}{timing_str}"));
                        break;
                    }
                }
            }
        }
    }
    result
}

/// 判断 query 是否含行内操作符/引号/转义/保留字（只要不满足 plain 语义，M1 直接交给 Node 精确跑 EP-S，绝不漂移）。
pub fn is_plain_query(
    query: &str,
    parse_inline: Option<bool>,
    has_tiers: bool,
    has_tier_weights: bool,
) -> bool {
    if has_tiers || has_tier_weights {
        return false;
    }
    if parse_inline == Some(false) {
        return !query.trim().is_empty();
    }
    let words: Vec<&str> = query.split_whitespace().collect();
    if words.is_empty() {
        return false;
    }
    for w in &words {
        if *w == "AND" || *w == "OR" || *w == "NOT" {
            return false;
        }
        if w.starts_with('+') || w.starts_with('-') || w.contains('"') || w.contains('\\') {
            return false;
        }
        if let Some(caret_idx) = w.rfind('^') {
            let body = &w[..caret_idx];
            let suffix = &w[caret_idx + 1..];
            if !body.is_empty() && !suffix.is_empty() {
                let low = suffix.to_ascii_lowercase();
                let is_tier = matches!(low.as_str(), "high" | "h" | "low" | "l" | "med" | "m");
                let is_num = is_plain_decimal(suffix) && !is_plain_decimal(body);
                if is_tier || is_num {
                    return false;
                }
            }
        }
    }
    true
}

fn is_plain_decimal(s: &str) -> bool {
    if s.is_empty() {
        return false;
    }
    let mut parts = s.split('.');
    let Some(int_part) = parts.next() else {
        return false;
    };
    if int_part.is_empty() || !int_part.bytes().all(|b| b.is_ascii_digit()) {
        return false;
    }
    match parts.next() {
        None => true,
        Some(frac) => {
            parts.next().is_none() && !frac.is_empty() && frac.bytes().all(|b| b.is_ascii_digit())
        }
    }
}

fn is_cjk(ch: char) -> bool {
    matches!(ch as u32, 0x4E00..=0x9FFF | 0x3400..=0x4DBF | 0xF900..=0xFAFF)
}

pub fn build_query_tokens(query: &str) -> Vec<String> {
    let lower = query.to_lowercase();
    let mut tokens = Vec::new();
    let mut seen = HashSet::new();
    for raw_token in lower.split_whitespace().filter(|s| !s.is_empty()) {
        if seen.insert(raw_token.to_string()) {
            tokens.push(raw_token.to_string());
        }
        let chars: Vec<char> = raw_token.chars().collect();
        if chars.len() > 2 && chars.iter().any(|&c| is_cjk(c)) {
            for win in chars.windows(2) {
                let bigram: String = win.iter().collect();
                if seen.insert(bigram.clone()) {
                    tokens.push(bigram);
                }
            }
        }
        if tokens.len() >= 32 {
            break;
        }
    }
    tokens.truncate(32);
    tokens
}

fn exact_min_coverage() -> f64 {
    env::var("MEMORY_STORE_EXACT_MIN_COVERAGE")
        .ok()
        .and_then(|s| s.parse::<f64>().ok())
        .filter(|v| v.is_finite() && *v > 0.0 && *v <= 1.0)
        .unwrap_or(0.5)
}

fn exact_score_weights() -> (f64, f64) {
    let cov = env::var("MEMORY_STORE_EXACT_SCORE_COVERAGE_WEIGHT")
        .ok()
        .and_then(|s| s.parse::<f64>().ok())
        .filter(|v| v.is_finite())
        .unwrap_or(0.7);
    let line = env::var("MEMORY_STORE_EXACT_SCORE_LINE_WEIGHT")
        .ok()
        .and_then(|s| s.parse::<f64>().ok())
        .filter(|v| v.is_finite())
        .unwrap_or(0.3);
    (cov, line)
}

/// 轻量同步预判：在进入 Rust 信号量队列前识别明显需委派 Node 的调用，避免排队双等待。
pub fn is_likely_native_ro(name: &str, args: &Value) -> bool {
    let Some(obj) = args.as_object() else {
        return false;
    };
    match name {
        "memory_read" => {
            obj.get("startLine").map(|v| !v.is_null()).unwrap_or(false)
                || obj.get("endLine").map(|v| !v.is_null()).unwrap_or(false)
        }
        "memory_stats" => matches!(
            obj.get("action").and_then(|v| v.as_str()).unwrap_or("overview"),
            "overview" | "detail"
        ),
        "memory_query" => {
            let depth = obj.get("depth").and_then(|v| v.as_str()).unwrap_or("index");
            if depth == "full" {
                return false;
            }
            let mode = obj.get("mode").and_then(|v| v.as_str()).unwrap_or("auto");
            if mode == "fuzzy" || mode == "smart" {
                return false;
            }
            let has_tiers = obj.get("tiers").map(|v| !v.is_null()).unwrap_or(false);
            let has_tier_weights = obj.get("tierWeights").map(|v| !v.is_null()).unwrap_or(false);
            if has_tiers || has_tier_weights {
                return false;
            }
            if let Some(q) = obj.get("query").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
                let parse_inline = obj.get("parseInline").and_then(|v| v.as_bool());
                return is_plain_query(q, parse_inline, false, false);
            }
            true
        }
        _ => false,
    }
}

// ============= memory_read（仅带 startLine/endLine 纯只读直出，零写盘） =============

pub fn try_memory_read(store: &ReadOnlyStore, args: &Value) -> ReadOnlyOutcome {
    let Some(obj) = args.as_object() else {
        return ReadOnlyOutcome::DelegateToNode;
    };
    let Some(id) = obj.get("id").and_then(|v| v.as_str()) else {
        return ReadOnlyOutcome::DelegateToNode;
    };
    if id.is_empty() {
        return ReadOnlyOutcome::DelegateToNode;
    }

    let start_line = match obj.get("startLine") {
        None | Some(Value::Null) => None,
        Some(v) => match v.as_i64() {
            Some(n) if n >= 1 => Some(n as usize),
            _ => return ReadOnlyOutcome::DelegateToNode,
        },
    };
    let end_line = match obj.get("endLine") {
        None | Some(Value::Null) => None,
        Some(v) => match v.as_i64() {
            Some(n) if n >= 1 => Some(n as usize),
            _ => return ReadOnlyOutcome::DelegateToNode,
        },
    };

    // 无行范围需要写 DATA_ROOT/temp/*.md → 严格交由 Node 写盘，保持 Rust 绝对 0 写盘
    if start_line.is_none() && end_line.is_none() {
        return ReadOnlyOutcome::DelegateToNode;
    }

    let started = chrono::Utc::now().timestamp_millis();
    let found = match store.find_memory_by_id(id) {
        Ok(f) => f,
        Err(_) => return ReadOnlyOutcome::DelegateToNode,
    };
    let Some((hash, entry)) = found else {
        return ReadOnlyOutcome::Handled(append_timing(
            text_result(format!("❌ 记忆不存在: {id}")),
            started,
        ));
    };

    let content = match store.read_memory_file(&hash, id) {
        Ok(Some(c)) => c,
        Ok(None) => {
            return ReadOnlyOutcome::Handled(append_timing(
                text_result(store.describe_unavailable_memory(&hash, id)),
                started,
            ));
        }
        Err(_) => return ReadOnlyOutcome::DelegateToNode,
    };

    let notice = auto_summary_currentness_notice(&inspect_auto_summary_currentness(
        Some(&content),
        None,
    ));
    let summary_suffix = if notice.is_empty() {
        String::new()
    } else {
        format!("\n⚠️ {notice}")
    };

    let lines: Vec<&str> = split_lines_crlf(&content);
    let start = start_line.unwrap_or(1).max(1);
    let end = end_line.unwrap_or(lines.len()).min(lines.len());
    let range_content = if start <= end && start >= 1 && start <= lines.len() {
        lines[(start - 1)..end].join("\n")
    } else {
        String::new()
    };

    let text = format!(
        "📄 [{id}] \"{}\" 第 {start}-{end} 行（共 {} 行）{summary_suffix}\n\n{range_content}",
        entry.title,
        lines.len()
    );
    ReadOnlyOutcome::Handled(append_timing(text_result(text), started))
}

// ============= memory_query（overview / grep / plain exact / auto-exact命中 / filter-only） =============

#[derive(Clone)]
struct EntryWithSource {
    entry: MemoryIndexEntry,
    source_hash: String,
}

pub fn try_memory_query(store: &ReadOnlyStore, args: &Value) -> ReadOnlyOutcome {
    let Some(obj) = args.as_object() else {
        return ReadOnlyOutcome::DelegateToNode;
    };

    // 校验可选参数类型，任何异常类型交回 Node Zod 输出原版报错
    let query = match opt_str(obj, "query") {
        Ok(v) => v,
        Err(_) => return ReadOnlyOutcome::DelegateToNode,
    };
    let grep = match opt_str(obj, "grep") {
        Ok(v) => v,
        Err(_) => return ReadOnlyOutcome::DelegateToNode,
    };
    let scope = match opt_str(obj, "scope") {
        Ok(Some(s)) if s == "workspace" || s == "global" => s,
        Ok(None) => "workspace",
        _ => return ReadOnlyOutcome::DelegateToNode,
    };
    let workspace = match opt_str(obj, "workspace") {
        Ok(v) => v,
        Err(_) => return ReadOnlyOutcome::DelegateToNode,
    };
    // 校验其它可选参数类型，非法类型交回 Node Zod 报错
    for key in ["chain", "modelChain"] {
        if let Some(v) = obj.get(key) {
            if !v.is_null() && !is_valid_chain_value(v) {
                return ReadOnlyOutcome::DelegateToNode;
            }
        }
    }
    for key in ["savePath", "zipPath"] {
        if opt_str(obj, key).is_err() {
            return ReadOnlyOutcome::DelegateToNode;
        }
    }
    if let Some(ids_val) = obj.get("ids") {
        if !ids_val.is_null() {
            let valid = ids_val
                .as_array()
                .map(|arr| arr.iter().all(|v| v.is_string()))
                .unwrap_or(false);
            if !valid {
                return ReadOnlyOutcome::DelegateToNode;
            }
        }
    }
    let depth = match opt_str(obj, "depth") {
        Ok(Some(d)) if d == "index" || d == "summary" || d == "full" => d,
        Ok(None) => "index",
        _ => return ReadOnlyOutcome::DelegateToNode,
    };
    let mode = match opt_str(obj, "mode") {
        Ok(Some(m)) if matches!(m, "exact" | "fuzzy" | "smart" | "auto") => m,
        Ok(None) => "auto",
        _ => return ReadOnlyOutcome::DelegateToNode,
    };
    let category = match opt_str(obj, "category") {
        Ok(v) => v,
        Err(_) => return ReadOnlyOutcome::DelegateToNode,
    };
    let after = match opt_str(obj, "after") {
        Ok(v) => v,
        Err(_) => return ReadOnlyOutcome::DelegateToNode,
    };
    let before = match opt_str(obj, "before") {
        Ok(v) => v,
        Err(_) => return ReadOnlyOutcome::DelegateToNode,
    };
    let limit: usize = match obj.get("limit") {
        None | Some(Value::Null) => 10,
        Some(v) => match v.as_i64() {
            Some(n) if n >= 1 => n as usize,
            _ => return ReadOnlyOutcome::DelegateToNode,
        },
    };
    let tags: Option<Vec<String>> = match obj.get("tags") {
        None | Some(Value::Null) => None,
        Some(Value::Array(arr)) => {
            let mut out = Vec::with_capacity(arr.len());
            for item in arr {
                let Some(s) = item.as_str() else {
                    return ReadOnlyOutcome::DelegateToNode;
                };
                out.push(s.to_string());
            }
            Some(out)
        }
        _ => return ReadOnlyOutcome::DelegateToNode,
    };
    let parse_inline = match obj.get("parseInline") {
        None | Some(Value::Null) => None,
        Some(Value::Bool(b)) => Some(*b),
        _ => return ReadOnlyOutcome::DelegateToNode,
    };
    let has_tiers = obj
        .get("tiers")
        .map(|v| !v.is_null())
        .unwrap_or(false);
    let has_tier_weights = obj
        .get("tierWeights")
        .map(|v| !v.is_null())
        .unwrap_or(false);

    // 任何 mode 下均按 tools-list-snapshot.json 精确校验 chain / modelChain 枚举，非法值交回 Node Zod 报错
    for key in ["chain", "modelChain"] {
        if let Some(v) = obj.get(key) {
            if !v.is_null() && !is_valid_chain_value(v) {
                return ReadOnlyOutcome::DelegateToNode;
            }
        }
    }

    // depth="full" 会写 DATA_ROOT/temp/*.md → 严格交由 Node 写盘
    if depth == "full" {
        return ReadOnlyOutcome::DelegateToNode;
    }

    let started = chrono::Utc::now().timestamp_millis();

    // 1. grep 模式（tools/query.ts:88-90 注意原版未 appendTiming）
    if let Some(pattern) = grep {
        if !pattern.is_empty() {
            return match handle_grep(store, pattern, scope, workspace, limit) {
                Ok(val) => ReadOnlyOutcome::Handled(val),
                Err(_) => ReadOnlyOutcome::DelegateToNode,
            };
        }
    }

    let has_query = query.map(|q| !q.is_empty()).unwrap_or(false);
    let has_tags = tags.as_ref().map(|t| !t.is_empty()).unwrap_or(false);
    let has_category = category.map(|c| !c.is_empty()).unwrap_or(false);
    let has_after = after.map(|a| !a.is_empty()).unwrap_or(false);
    let has_before = before.map(|b| !b.is_empty()).unwrap_or(false);

    // 2. scope=global 且无任何筛选 → 全局概览
    if scope == "global" && !has_query && !has_tags && !has_category && !has_after && !has_before {
        return match handle_global_overview(store) {
            Ok(val) => ReadOnlyOutcome::Handled(append_timing(val, started)),
            Err(_) => ReadOnlyOutcome::DelegateToNode,
        };
    }

    // 3. 解析工作区 hash
    let ws_path = workspace.filter(|s| !s.is_empty()).unwrap_or("general");
    let hash = if ws_path == "general" {
        "general".to_string()
    } else {
        match store.find_workspace_hash(ws_path) {
            Ok(Some(h)) => h,
            Ok(None) => {
                // 对齐 tools/query.ts:105-112（注意未包 appendTiming）
                return ReadOnlyOutcome::Handled(text_result(format!(
                    "❌ 工作区不存在: {ws_path}\n使用 memory_query(scope=\"global\") 查看所有工作区"
                )));
            }
            Err(_) => return ReadOnlyOutcome::DelegateToNode,
        }
    };

    // 4. 无参调用 → 工作区概览
    if !has_query && !has_tags && !has_category && !has_after && !has_before {
        return match handle_workspace_overview(store, &hash, ws_path) {
            Ok(val) => ReadOnlyOutcome::Handled(append_timing(val, started)),
            Err(_) => ReadOnlyOutcome::DelegateToNode,
        };
    }

    // 5. 若有 query 且在 M1 范围外（fuzzy / smart / EP-S 高级语法）→ 委派 Node
    if let Some(q) = query.filter(|s| !s.is_empty()) {
        if mode == "fuzzy" || mode == "smart" {
            return ReadOnlyOutcome::DelegateToNode;
        }
        if !is_plain_query(q, parse_inline, has_tiers, has_tier_weights) {
            return ReadOnlyOutcome::DelegateToNode;
        }
    }

    // 6. 装载条目并应用过滤
    let mut entries: Vec<EntryWithSource> = if scope == "global" {
        match get_all_entries(store) {
            Ok(all) => all,
            Err(_) => return ReadOnlyOutcome::DelegateToNode,
        }
    } else {
        match store.read_workspace_index(&hash) {
            Ok(ws_idx) => ws_idx
                .entries
                .iter()
                .map(|entry| EntryWithSource {
                    entry: entry.clone(),
                    source_hash: hash.clone(),
                })
                .collect(),
            Err(_) => return ReadOnlyOutcome::DelegateToNode,
        }
    };

    if let Some(ref tag_filter) = tags {
        if !tag_filter.is_empty() {
            entries.retain(|item| tag_filter.iter().any(|t| item.entry.tags.contains(t)));
        }
    }
    if let Some(cat) = category.filter(|c| !c.is_empty()) {
        entries.retain(|item| item.entry.category == cat);
    }
    if let Some(after_str) = after.filter(|a| !a.is_empty()) {
        let Some(after_ms) = parse_iso_timestamp_ms(after_str) else {
            return ReadOnlyOutcome::DelegateToNode;
        };
        entries.retain(|item| {
            parse_iso_timestamp_ms(&item.entry.updated_at)
                .map(|ms| ms >= after_ms)
                .unwrap_or(false)
        });
    }
    if let Some(before_str) = before.filter(|b| !b.is_empty()) {
        let Some(before_ms) = parse_iso_timestamp_ms(before_str) else {
            return ReadOnlyOutcome::DelegateToNode;
        };
        entries.retain(|item| {
            parse_iso_timestamp_ms(&item.entry.updated_at)
                .map(|ms| ms <= before_ms)
                .unwrap_or(false)
        });
    }

    // 7. 执行搜索或按时间排序
    let mut notices: HashMap<String, String> = HashMap::new();
    let results: Vec<(EntryWithSource, Option<f64>)> = if let Some(q) = query.filter(|s| !s.is_empty())
    {
        if entries.is_empty() {
            Vec::new()
        } else {
            let exact_hits = run_plain_exact_search(store, &entries, q, limit, &mut notices);
            if mode == "auto" && exact_hits.is_empty() {
                // auto 下 exact 零命中需回退 fuzzy → smart，由 Node 精确承接
                return ReadOnlyOutcome::DelegateToNode;
            }
            exact_hits
                .into_iter()
                .map(|(item, score)| (item, Some(score)))
                .collect()
        }
    } else {
        entries.sort_by(|a, b| {
            let tb = parse_iso_timestamp_ms(&b.entry.updated_at).unwrap_or(0);
            let ta = parse_iso_timestamp_ms(&a.entry.updated_at).unwrap_or(0);
            tb.cmp(&ta)
        });
        entries
            .into_iter()
            .take(limit)
            .map(|item| (item, None))
            .collect()
    };

    let formatted = format_query_results(store, &results, depth, scope == "global", &notices);
    ReadOnlyOutcome::Handled(append_timing(formatted, started))
}

fn run_plain_exact_search(
    store: &ReadOnlyStore,
    entries: &[EntryWithSource],
    query: &str,
    limit: usize,
    notices: &mut HashMap<String, String>,
) -> Vec<(EntryWithSource, f64)> {
    let tokens = build_query_tokens(query);
    if tokens.is_empty() {
        return Vec::new();
    }

    let raw_words: Vec<String> = query
        .to_lowercase()
        .split_whitespace()
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string())
        .collect();
    let is_short_query = !raw_words.is_empty()
        && raw_words.len() <= EXACT_SHORT_QUERY_MAX
        && (raw_words.len() >= 2
            || raw_words[0].encode_utf16().count() <= EXACT_SHORT_SINGLE_WORD_MAX_CHARS);

    let min_coverage = exact_min_coverage();
    let (w_cov, w_line) = exact_score_weights();

    let evaluate_entry = |idx: usize, item: &EntryWithSource| -> (String, String, Option<(usize, f64, usize)>) {
        let entry = &item.entry;
        let file_path = store.entry_path(&item.source_hash, &entry.id);
        let mut obs = FileStampObservation::default();
        let body = store
            .read_memory_query_body_prefix_observed(&file_path, BODY_SNIPPET_LIMIT, &mut obs)
            .ok()
            .flatten()
            .unwrap_or_default();
        let summary_state = store.inspect_indexed_auto_summary_currentness_observed(
            entry,
            &item.source_hash,
            &mut obs,
        );
        let searchable_summary =
            if summary_state.status == crate::store_ro::AutoSummaryStatus::Unverified {
                entry.auto_summary.as_deref().unwrap_or("")
            } else {
                summary_state.summary.as_str()
            };
        let notice_key = format!("{}\0{}", item.source_hash, entry.id);
        let notice_val = auto_summary_currentness_notice(&summary_state);

        let block_content = format!(
            "{}\n{}\n{}\n{}\n{}",
            entry.title,
            entry.search_summary,
            searchable_summary,
            entry.tags.join(" "),
            body
        );
        let full_lower = block_content.to_lowercase();
        let hit_tokens: Vec<&String> = tokens
            .iter()
            .filter(|t| full_lower.contains(t.as_str()))
            .collect();
        let coverage = (hit_tokens.len() as f64) / (tokens.len() as f64);

        if is_short_query {
            if hit_tokens.len() != tokens.len() {
                return (notice_key, notice_val, None);
            }
            let lines = split_lines_crlf(&block_content);
            let match_count = count_matched_lines(&lines, &tokens);
            if match_count == 0 {
                return (notice_key, notice_val, None);
            }
            return (notice_key, notice_val, Some((idx, 1.0, match_count)));
        }

        if coverage < min_coverage {
            return (notice_key, notice_val, None);
        }
        let lines = split_lines_crlf(&block_content);
        let mut max_line_hits = 0usize;
        for line in &lines {
            let line_lower = line.to_lowercase();
            let mut hits = 0usize;
            for t in &hit_tokens {
                if line_lower.contains(t.as_str()) {
                    hits += 1;
                }
            }
            if hits > max_line_hits {
                max_line_hits = hits;
            }
        }
        let best_line_coverage = (max_line_hits as f64) / (tokens.len() as f64);
        let score = (coverage * w_cov + best_line_coverage * w_line).min(1.0);
        let hit_owned: Vec<String> = hit_tokens.iter().map(|s| (*s).clone()).collect();
        let match_count = count_matched_lines(&lines, &hit_owned);
        if match_count == 0 {
            return (notice_key, notice_val, None);
        }
        (notice_key, notice_val, Some((idx, score, match_count)))
    };

    let mut scored: Vec<(usize, f64, usize)> = Vec::new();
    if entries.len() >= 32 {
        // 大库查询按 6 线程并行执行 stat/前缀校验与打分，再按原始 idx 严格保序归并，彻底消除串行 syscall 瓶颈
        let workers = 6usize.min(entries.len());
        let chunk_size = (entries.len() + workers - 1) / workers;
        let eval_ref = &evaluate_entry;
        let chunk_outputs: Vec<Vec<(String, String, Option<(usize, f64, usize)>)>> =
            std::thread::scope(|scope| {
                let mut handles = Vec::with_capacity(workers);
                for chunk_idx in 0..workers {
                    let start = chunk_idx * chunk_size;
                    if start >= entries.len() {
                        break;
                    }
                    let end = (start + chunk_size).min(entries.len());
                    let slice = &entries[start..end];
                    handles.push(scope.spawn(move || {
                        slice
                            .iter()
                            .enumerate()
                            .map(|(rel, item)| eval_ref(start + rel, item))
                            .collect::<Vec<_>>()
                    }));
                }
                handles
                    .into_iter()
                    .map(|h| h.join().unwrap_or_default())
                    .collect()
            });
        for chunk in chunk_outputs {
            for (k, v, hit) in chunk {
                notices.insert(k, v);
                if let Some(h) = hit {
                    scored.push(h);
                }
            }
        }
    } else {
        for (idx, item) in entries.iter().enumerate() {
            let (k, v, hit) = evaluate_entry(idx, item);
            notices.insert(k, v);
            if let Some(h) = hit {
                scored.push(h);
            }
        }
    }

    // 稳定排序，对齐 JS Array.prototype.sort((a, b) => b.score - a.score || b.matches.length - a.matches.length)
    scored.sort_by(|a, b| {
        b.1.partial_cmp(&a.1)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| b.2.cmp(&a.2))
    });

    scored
        .into_iter()
        .take(limit)
        .map(|(idx, score, _)| (entries[idx].clone(), score))
        .collect()
}

fn count_matched_lines(lines: &[&str], hit_tokens: &[String]) -> usize {
    let mut seen_line = HashSet::new();
    for token in hit_tokens {
        for (i, line) in lines.iter().enumerate() {
            if line.to_lowercase().contains(token.as_str()) {
                seen_line.insert(i);
                break;
            }
        }
    }
    seen_line.len()
}

fn format_query_results(
    store: &ReadOnlyStore,
    results: &[(EntryWithSource, Option<f64>)],
    depth: &str,
    is_global: bool,
    notices: &HashMap<String, String>,
) -> Value {
    if results.is_empty() {
        let hint = if is_global {
            ""
        } else {
            "\n💡 可用 scope=\"global\" 搜索全局记忆"
        };
        return text_result(format!("🔍 未找到匹配的记忆{hint}"));
    }

    let mut lines = Vec::with_capacity(results.len());
    for (i, (item, score)) in results.iter().enumerate() {
        let e = &item.entry;
        let score_str = match score {
            Some(s) => format!(" (匹配: {:.2})", s.clamp(0.0, 1.0)),
            None => String::new(),
        };
        let notice_key = format!("{}\0{}", item.source_hash, e.id);
        let notice = match notices.get(&notice_key) {
            Some(n) => n.clone(),
            None => auto_summary_currentness_notice(
                &store.inspect_indexed_auto_summary_currentness(e, &item.source_hash),
            ),
        };
        let notice_suffix = if notice.is_empty() {
            String::new()
        } else {
            format!("\n   {notice}")
        };

        if depth == "summary" {
            let cat_str = if e.category.is_empty() {
                String::new()
            } else {
                format!(" | {}", e.category)
            };
            let date_prefix: String = e.updated_at.chars().take(10).collect();
            let date_str = if date_prefix.is_empty() {
                String::new()
            } else {
                format!(" | {date_prefix}")
            };
            let size_kb = (e.size_bytes as f64) / 1024.0;
            lines.push(format!(
                "{}. [{}] {}{score_str}\n   标签: [{}]{cat_str}{date_str} | {}行 | {size_kb:.1}KB{notice_suffix}",
                i + 1,
                e.id,
                e.title,
                e.tags.join(", "),
                e.line_count
            ));
        } else {
            lines.push(format!(
                "{}. [{}] {} [{}]{score_str}{notice_suffix}",
                i + 1,
                e.id,
                e.title,
                e.tags.join(",")
            ));
        }
    }

    text_result(format!(
        "🔍 找到 {} 条记忆:\n\n{}",
        results.len(),
        lines.join("\n")
    ))
}

fn handle_workspace_overview(
    store: &ReadOnlyStore,
    hash: &str,
    ws_path: &str,
) -> io::Result<Value> {
    let ws_index = store.read_workspace_index(hash)?;
    let global_index = store.read_global_index()?;
    let count = ws_index.entries.len();
    let is_hot = store.index_cache_has(hash);
    let ws_name = if ws_path == "general" {
        "通用记忆 (general)".to_string()
    } else {
        format!("{} ({hash})", path_basename(ws_path))
    };

    let top_tags = collect_unique_tags(&ws_index.entries)
        .into_iter()
        .take(8)
        .map(|(tag, n)| format!("{tag}({n})"))
        .collect::<Vec<_>>()
        .join("  ");

    let mut pinned: Vec<&MemoryIndexEntry> = ws_index
        .entries
        .iter()
        .filter(|e| e.pinned == Some(true))
        .collect();
    pinned.sort_by(|a, b| {
        parse_iso_timestamp_ms(&b.updated_at)
            .unwrap_or(0)
            .cmp(&parse_iso_timestamp_ms(&a.updated_at).unwrap_or(0))
    });

    let mut normal: Vec<&MemoryIndexEntry> = ws_index
        .entries
        .iter()
        .filter(|e| e.pinned != Some(true))
        .collect();
    normal.sort_by(|a, b| {
        parse_iso_timestamp_ms(&b.updated_at)
            .unwrap_or(0)
            .cmp(&parse_iso_timestamp_ms(&a.updated_at).unwrap_or(0))
    });

    let display_pinned: Vec<&MemoryIndexEntry> = pinned.into_iter().take(3).collect();
    let display_normal: Vec<&MemoryIndexEntry> = normal
        .into_iter()
        .take(10usize.saturating_sub(display_pinned.len()))
        .collect();

    let record_count = store.count_records(hash);
    let record_hint = if record_count > 0 {
        format!(", {record_count} 份对话记录")
    } else {
        String::new()
    };

    let mut body = format!(
        "📚 工作区: {ws_name} ({count} 条记忆{record_hint})\n状态: {}\n",
        if is_hot { "🔥已缓存" } else { "📦未缓存" }
    );
    if !top_tags.is_empty() {
        body.push_str(&format!("热门标签: {top_tags}\n"));
    }

    if !display_pinned.is_empty() {
        let pinned_list = display_pinned
            .iter()
            .enumerate()
            .map(|(i, e)| format!("  {}. [{}] {} [{}]", i + 1, e.id, e.title, e.tags.join(",")))
            .collect::<Vec<_>>()
            .join("\n");
        body.push_str(&format!(
            "\n📌 置顶记忆 ({} 条):\n{pinned_list}\n",
            display_pinned.len()
        ));
    }

    let recent_list = if display_normal.is_empty() {
        "  (暂无记忆)".to_string()
    } else {
        display_normal
            .iter()
            .enumerate()
            .map(|(i, e)| format!("  {}. [{}] {} [{}]", i + 1, e.id, e.title, e.tags.join(",")))
            .collect::<Vec<_>>()
            .join("\n")
    };
    body.push_str(&format!(
        "\n🕐 最近 {} 条:\n{recent_list}\n",
        display_normal.len()
    ));

    let ws_count = global_index.workspaces.len();
    let total_memories: usize = global_index
        .workspaces
        .values()
        .map(|w| w.memory_count)
        .sum::<usize>()
        + global_index.general_count;
    body.push_str(&format!(
        "\n—\n全局统计: {ws_count} 个工作区, 共 {total_memories} 条记忆\n"
    ));

    if hash != "general" {
        let general_index = store.read_workspace_index("general")?;
        let general_pinned = general_index
            .entries
            .iter()
            .filter(|e| e.pinned == Some(true))
            .count();
        if general_pinned > 0 {
            body.push_str(&format!(
                "\n💡 general 有 {general_pinned} 条置顶记忆，用 scope=global 查看"
            ));
        }
    }

    body.push_str("\n💡 可用参数: query(模糊搜索) | grep(正文精确搜索) | depth=summary/full | scope=global | tags=[] | category | after/before(时间过滤)");
    Ok(text_result(body))
}

fn handle_global_overview(store: &ReadOnlyStore) -> io::Result<Value> {
    let global_index = store.read_global_index()?;
    let general_index = store.read_workspace_index("general")?;
    let ws_count = global_index.workspaces.len();
    let total_memories: usize = global_index
        .workspaces
        .values()
        .map(|w| w.memory_count)
        .sum::<usize>()
        + general_index.entries.len();

    let mut lines = Vec::new();
    lines.push(format!(
        "📊 全局记忆概览: {ws_count} 个工作区, {total_memories} 条记忆\n"
    ));

    if !general_index.entries.is_empty() {
        let general_pinned = general_index
            .entries
            .iter()
            .filter(|e| e.pinned == Some(true))
            .count();
        let pinned_hint = if general_pinned > 0 {
            format!(" (📌{general_pinned})")
        } else {
            String::new()
        };
        lines.push(format!(
            "  📁 通用记忆 (general): {} 条{pinned_hint}",
            general_index.entries.len()
        ));
    }

    for hash in store.list_workspace_hashes()? {
        let meta = store.read_workspace_meta(&hash).ok().flatten();
        let ws_index = store.read_workspace_index(&hash)?;
        let is_hot = store.index_cache_has(&hash);
        let ws_name = meta
            .as_ref()
            .filter(|m| !m.original_path.is_empty())
            .map(|m| path_basename(&m.original_path))
            .unwrap_or_else(|| hash.clone());
        let pinned_count = ws_index
            .entries
            .iter()
            .filter(|e| e.pinned == Some(true))
            .count();
        let pinned_hint = if pinned_count > 0 {
            format!(" (📌{pinned_count})")
        } else {
            String::new()
        };
        lines.push(format!(
            "  📁 {ws_name} ({hash}): {} 条{pinned_hint} {}",
            ws_index.entries.len(),
            if is_hot { "🔥" } else { "📦" }
        ));
    }

    lines.push("\n💡 用 memory_query(workspace=\"路径\") 查看特定工作区详情".to_string());
    Ok(text_result(lines.join("\n")))
}

struct GrepMatch {
    memory_id: String,
    title: String,
    line_number: usize,
    line_content: String,
}

fn grep_in_entries(
    store: &ReadOnlyStore,
    hash: &str,
    pattern: &str,
    limit: usize,
) -> io::Result<Vec<GrepMatch>> {
    let entries_dir = store.workspace_dir(hash).join("entries");
    if !entries_dir.exists() {
        return Ok(Vec::new());
    }
    let index = store.read_workspace_index(hash)?;
    let title_map: HashMap<String, String> = index
        .entries
        .iter()
        .map(|e| (e.id.clone(), e.title.clone()))
        .collect();

    let mut md_files: Vec<String> = fs::read_dir(&entries_dir)?
        .filter_map(|e| e.ok())
        .filter_map(|e| e.file_name().into_string().ok())
        .filter(|name| name.ends_with(".md"))
        .collect();
    md_files.sort();

    let pattern_lower = pattern.to_lowercase();
    let mut results = Vec::new();

    for file in md_files {
        if results.len() >= limit {
            break;
        }
        let memory_id = file.trim_end_matches(".md").to_string();
        let file_path = entries_dir.join(&file);
        let Ok(content) = fs::read_to_string(&file_path) else {
            continue;
        };
        let lines = split_lines_crlf(&content);
        let mut in_fm = false;
        let mut fm_end = 0usize;
        for (i, line) in lines.iter().enumerate() {
            if i == 0 && line.trim() == "---" {
                in_fm = true;
                continue;
            }
            if in_fm && line.trim() == "---" {
                in_fm = false;
                fm_end = i;
                continue;
            }
        }
        for (i, line) in lines.iter().enumerate().skip(fm_end + 1) {
            if results.len() >= limit {
                break;
            }
            if line.to_lowercase().contains(&pattern_lower) {
                results.push(GrepMatch {
                    title: title_map
                        .get(&memory_id)
                        .cloned()
                        .unwrap_or_else(|| memory_id.clone()),
                    memory_id: memory_id.clone(),
                    line_number: i + 1,
                    line_content: (*line).to_string(),
                });
            }
        }
    }

    Ok(results)
}

fn handle_grep(
    store: &ReadOnlyStore,
    pattern: &str,
    scope: &str,
    workspace: Option<&str>,
    limit: usize,
) -> io::Result<Value> {
    if scope == "global" {
        let mut parts = Vec::new();
        let mut total = 0usize;
        let mut all_hashes = vec!["general".to_string()];
        all_hashes.extend(store.list_workspace_hashes()?);
        for hash in all_hashes {
            if total >= limit {
                break;
            }
            let matches = grep_in_entries(store, &hash, pattern, limit - total)?;
            total += matches.len();
            for r in matches {
                parts.push(format!(
                    "[{}] {} (第 {} 行)\n  > {}",
                    r.memory_id,
                    r.title,
                    r.line_number,
                    r.line_content.trim()
                ));
            }
        }
        if parts.is_empty() {
            return Ok(text_result(format!("🔍 全局搜索 \"{pattern}\" 无结果")));
        }
        return Ok(text_result(format!(
            "🔍 全局搜索 \"{pattern}\" 找到 {total} 处匹配:\n\n{}",
            parts.join("\n\n")
        )));
    }

    let ws_path = workspace.filter(|s| !s.is_empty()).unwrap_or("general");
    let hash = if ws_path == "general" {
        "general".to_string()
    } else {
        match store.find_workspace_hash(ws_path)? {
            Some(h) => h,
            None => return Ok(text_result(format!("❌ 工作区不存在: {ws_path}"))),
        }
    };

    let matches = grep_in_entries(store, &hash, pattern, limit)?;
    if matches.is_empty() {
        return Ok(text_result(format!(
            "🔍 在工作区中搜索 \"{pattern}\" 无结果\n💡 可用 scope=\"global\" 搜索全局记忆"
        )));
    }
    let parts: Vec<String> = matches
        .iter()
        .map(|r| {
            format!(
                "[{}] {} (第 {} 行)\n  > {}",
                r.memory_id,
                r.title,
                r.line_number,
                r.line_content.trim()
            )
        })
        .collect();
    Ok(text_result(format!(
        "🔍 在 {} 处找到 \"{pattern}\":\n\n{}",
        matches.len(),
        parts.join("\n\n")
    )))
}

fn get_all_entries(store: &ReadOnlyStore) -> io::Result<Vec<EntryWithSource>> {
    let mut all = Vec::new();
    let general = store.read_workspace_index("general")?;
    for entry in &general.entries {
        all.push(EntryWithSource {
            entry: entry.clone(),
            source_hash: "general".to_string(),
        });
    }
    for hash in store.list_workspace_hashes()? {
        let ws_idx = store.read_workspace_index(&hash)?;
        for entry in &ws_idx.entries {
            all.push(EntryWithSource {
                entry: entry.clone(),
                source_hash: hash.clone(),
            });
        }
    }
    Ok(all)
}

// ============= memory_stats（仅 overview / detail 纯只读直出） =============

pub fn try_memory_stats(store: &ReadOnlyStore, args: &Value) -> ReadOnlyOutcome {
    let Some(obj) = args.as_object() else {
        return ReadOnlyOutcome::DelegateToNode;
    };
    let action = match opt_str(obj, "action") {
        Ok(Some(a)) => a,
        Ok(None) => "overview",
        Err(_) => return ReadOnlyOutcome::DelegateToNode,
    };
    if action != "overview" && action != "detail" {
        return ReadOnlyOutcome::DelegateToNode;
    }
    let workspace = match opt_str(obj, "workspace") {
        Ok(v) => v,
        Err(_) => return ReadOnlyOutcome::DelegateToNode,
    };
    // 校验其它可选参数类型，非法类型交回 Node Zod 报错
    for key in ["chain", "modelChain"] {
        if let Some(v) = obj.get(key) {
            if !v.is_null() && !is_valid_chain_value(v) {
                return ReadOnlyOutcome::DelegateToNode;
            }
        }
    }
    for key in ["savePath", "zipPath"] {
        if opt_str(obj, key).is_err() {
            return ReadOnlyOutcome::DelegateToNode;
        }
    }
    if let Some(ids_val) = obj.get("ids") {
        if !ids_val.is_null() {
            let valid = ids_val
                .as_array()
                .map(|arr| arr.iter().all(|v| v.is_string()))
                .unwrap_or(false);
            if !valid {
                return ReadOnlyOutcome::DelegateToNode;
            }
        }
    }

    let started = chrono::Utc::now().timestamp_millis();
    if action == "overview" {
        return match handle_stats_overview(store) {
            Ok(val) => ReadOnlyOutcome::Handled(append_timing(val, started)),
            Err(_) => ReadOnlyOutcome::DelegateToNode,
        };
    }

    // detail
    let Some(ws) = workspace.filter(|s| !s.is_empty()) else {
        return ReadOnlyOutcome::Handled(append_timing(
            text_result("❌ detail 需要指定 workspace".to_string()),
            started,
        ));
    };
    let hash = workspace_hash(ws);
    let meta = match store.read_workspace_meta(&hash) {
        Ok(Some(m)) => m,
        Ok(None) => {
            return ReadOnlyOutcome::Handled(append_timing(
                text_result(format!("❌ 工作区不存在: {ws}")),
                started,
            ));
        }
        Err(_) => return ReadOnlyOutcome::DelegateToNode,
    };
    let ws_index = match store.read_workspace_index(&hash) {
        Ok(idx) => idx,
        Err(_) => return ReadOnlyOutcome::DelegateToNode,
    };
    let mut entries = ws_index.entries.clone();
    entries.sort_by(|a, b| {
        parse_iso_timestamp_ms(&b.updated_at)
            .unwrap_or(0)
            .cmp(&parse_iso_timestamp_ms(&a.updated_at).unwrap_or(0))
    });
    let entry_lines = if entries.is_empty() {
        "  (暂无)".to_string()
    } else {
        entries
            .iter()
            .enumerate()
            .map(|(i, e)| {
                let date: String = e.updated_at.chars().take(10).collect();
                format!(
                    "  {}. [{}] {} [{}] {:.1}KB | {date}",
                    i + 1,
                    e.id,
                    e.title,
                    e.tags.join(","),
                    (e.size_bytes as f64) / 1024.0
                )
            })
            .collect::<Vec<_>>()
            .join("\n")
    };
    let text = format!(
        "📚 工作区详情: {} ({hash})\n原始路径: {}\n创建时间: {}\n最后访问: {}\n归档状态: {}\n记忆数量: {}\n\n所有记忆:\n{entry_lines}",
        meta.name,
        meta.original_path,
        meta.created_at,
        meta.last_accessed,
        if meta.is_archived { "📦已归档" } else { "活跃" },
        entries.len()
    );
    ReadOnlyOutcome::Handled(append_timing(text_result(text), started))
}

fn handle_stats_overview(store: &ReadOnlyStore) -> io::Result<Value> {
    let global_index = store.read_global_index()?;
    let cache_stats = store.index_cache_stats();
    let mut ws_entries: Vec<(&String, &crate::store_ro::WorkspaceSummary)> =
        global_index.workspaces.iter().collect();
    let total_memories: usize = ws_entries.iter().map(|(_, w)| w.memory_count).sum::<usize>()
        + global_index.general_count;
    let total_size: u64 = ws_entries.iter().map(|(_, w)| w.total_size_bytes).sum();

    ws_entries.sort_by(|a, b| {
        parse_iso_timestamp_ms(&b.1.last_accessed)
            .unwrap_or(0)
            .cmp(&parse_iso_timestamp_ms(&a.1.last_accessed).unwrap_or(0))
    });

    let now_ms = chrono::Utc::now().timestamp_millis();
    let ws_lines = if ws_entries.is_empty() {
        "  (暂无工作区)".to_string()
    } else {
        ws_entries
            .iter()
            .map(|(hash, ws)| {
                let is_hot = cache_stats.keys.iter().any(|k| k == *hash);
                let size_str = if ws.total_size_bytes > 1024 {
                    format!("{:.0} KB", (ws.total_size_bytes as f64) / 1024.0)
                } else {
                    format!("{} B", ws.total_size_bytes)
                };
                let age_str = relative_time_str(&ws.last_accessed, now_ms);
                let status = if ws.is_archived {
                    "📦已归档"
                } else if is_hot {
                    "🔥已缓存"
                } else {
                    "📦未缓存"
                };
                format!(
                    "  {} | {:>3} 条 | {:>8} | {status} | 最近: {age_str}",
                    pad_end_utf16(&ws.name, 20),
                    ws.memory_count,
                    size_str
                )
            })
            .collect::<Vec<_>>()
            .join("\n")
    };

    let mut temp_count = 0usize;
    let mut temp_size = 0u64;
    let temp_dir = store.temp_dir();
    if let Ok(entries) = fs::read_dir(&temp_dir) {
        for entry in entries.flatten() {
            temp_count += 1;
            if let Ok(meta) = entry.metadata() {
                temp_size += meta.len();
            }
        }
    }

    let text = format!(
        "📊 记忆系统统计\n\n全局: {} 个工作区, {total_memories} 条记忆, {:.1} KB\nLRU 缓存: {}/{} 热\n\n工作区列表:\n{ws_lines}\n\n通用记忆: {} 条\n临时文件: {temp_count} 个 | {:.1} KB",
        ws_entries.len(),
        (total_size as f64) / 1024.0,
        cache_stats.size,
        cache_stats.max_size,
        global_index.general_count,
        (temp_size as f64) / 1024.0
    );
    Ok(text_result(text))
}

fn pad_end_utf16(s: &str, width: usize) -> String {
    let cur = s.encode_utf16().count();
    if cur >= width {
        s.to_string()
    } else {
        format!("{s}{}", " ".repeat(width - cur))
    }
}

fn relative_time_str(iso: &str, now_ms: i64) -> String {
    let ts = parse_iso_timestamp_ms(iso).unwrap_or(now_ms);
    let minutes = (now_ms - ts) / 60_000;
    if minutes < 60 {
        format!("{minutes}m")
    } else {
        let hours = minutes / 60;
        if hours < 24 {
            format!("{hours}h")
        } else {
            format!("{}d", hours / 24)
        }
    }
}

fn split_lines_crlf(s: &str) -> Vec<&str> {
    s.split('\n')
        .map(|line| line.strip_suffix('\r').unwrap_or(line))
        .collect()
}

fn opt_str<'a>(
    obj: &'a serde_json::Map<String, Value>,
    key: &str,
) -> Result<Option<&'a str>, ()> {
    match obj.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(s)) => Ok(Some(s.as_str())),
        _ => Err(()),
    }
}

fn is_valid_chain_value(val: &Value) -> bool {
    match val {
        Value::String(s) => matches!(
            s.as_str(),
            "auto" | "antigravity" | "codex" | "claude-code" | "cc" | "grok" | "agy"
        ),
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn plain_query_detects_operators() {
        assert!(is_plain_query("contextProbe", None, false, false));
        assert!(is_plain_query("记忆 优化", None, false, false));
        assert!(is_plain_query("+foo -bar", Some(false), false, false));
        assert!(!is_plain_query("+foo bar", None, false, false));
        assert!(!is_plain_query("foo AND bar", None, false, false));
        assert!(!is_plain_query("foo^high", None, false, false));
        assert!(!is_plain_query("\"exact phrase\"", None, false, false));
        assert!(!is_plain_query("foo", None, true, false));
    }

    #[test]
    fn build_query_tokens_matches_ts_cjk_bigrams() {
        assert_eq!(build_query_tokens("contextProbe"), vec!["contextprobe"]);
        assert_eq!(
            build_query_tokens("记忆系统"),
            vec!["记忆系统", "记忆", "忆系", "系统"]
        );
    }
}
