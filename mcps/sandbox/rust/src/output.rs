//! 自适应输出交付、Artifact v1 存储、SHA256 校验、重复输出折叠与 maxLines 头尾折叠。
//! 完整兼容现有 `output-artifacts/<id>/{manifest.json,stdout.bin,stderr.bin}` 格式与 6h TTL，
//! 并只读保留历史缺失 manifest.json 的目录（绝不误删）。

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};
use parking_lot::Mutex;
use once_cell::sync::Lazy;

use crate::config::{
    SandboxConfig, DEFAULT_INLINE_COMBINED_LINE_LIMIT, DEFAULT_INLINE_ESTIMATED_TOKEN_LIMIT,
    DEFAULT_METADATA_RESERVE_BYTES,
};

static ACTIVE_ARTIFACTS: Lazy<Mutex<HashSet<String>>> = Lazy::new(|| Mutex::new(HashSet::new()));

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DeliveryMode {
    Auto,
    Inline,
    File,
    Manifest,
}

impl DeliveryMode {
    pub fn from_opt(s: Option<&str>) -> Self {
        match s.unwrap_or("auto").trim().to_lowercase().as_str() {
            "inline" => Self::Inline,
            "file" => Self::File,
            "manifest" => Self::Manifest,
            _ => Self::Auto,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChannelStats {
    pub raw_bytes: usize,
    pub lines: usize,
    pub sha256: String,
    pub estimated_tokens: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArtifactFileEntry {
    pub raw_bytes: usize,
    pub lines: usize,
    pub sha256: String,
    pub estimated_tokens: u64,
    pub path: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArtifactManifest {
    pub version: u32,
    pub artifact_id: String,
    pub status: String,
    pub complete: bool,
    pub created_at: String,
    pub completed_at: Option<String>,
    pub expires_at: String,
    pub files: ArtifactFilesMap,
    pub read_hint: String,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ArtifactFilesMap {
    pub stdout: ArtifactFileEntry,
    pub stderr: ArtifactFileEntry,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArtifactRef {
    pub artifact_id: String,
    pub root: String,
    pub manifest_path: String,
    pub stdout_path: String,
    pub stderr_path: String,
    pub expires_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeliveredOutput {
    pub requested_mode: DeliveryMode,
    pub mode: DeliveryMode,
    pub complete: bool,
    pub stdout_text: String,
    pub stderr_text: String,
    pub stdout_stats: ChannelStats,
    pub stderr_stats: ChannelStats,
    pub combined_raw_bytes: usize,
    pub combined_lines: usize,
    pub combined_estimated_tokens: u64,
    pub artifact: Option<ArtifactRef>,
    pub reasons: Vec<String>,
}

#[derive(Debug, Clone, Default)]
pub struct ArtifactStoreStats {
    pub runs: usize,
    pub complete: usize,
    pub incomplete: usize,
    pub invalid: usize,
    pub payload_bytes: u64,
    pub invalid_payload_bytes: u64,
    pub invalid_artifacts: Vec<(String, String, u64)>,
    pub retention_ttl_ms: u64,
}

#[derive(Debug, Clone, Default)]
pub struct ArtifactCleanupResult {
    pub removed: usize,
    pub retained: usize,
    pub invalid: usize,
}

pub fn estimate_tokens(text: &str) -> u64 {
    let mut units: u64 = 0;
    for ch in text.chars() {
        let cp = ch as u32;
        if cp > 0x7f {
            units += 12;
        } else if ch.is_ascii_alphanumeric() || matches!(ch, ' ' | '\t' | '\n' | '\r') {
            units += 3;
        } else {
            units += 4;
        }
    }
    (units + 9) / 10
}

pub fn count_lines(bytes: &[u8]) -> usize {
    if bytes.is_empty() {
        return 0;
    }
    let mut n = bytes.iter().filter(|&&b| b == b'\n').count();
    if *bytes.last().unwrap() != b'\n' {
        n += 1;
    }
    n
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    let digest = hasher.finalize();
    let mut s = String::with_capacity(64);
    for b in digest {
        use std::fmt::Write;
        let _ = write!(&mut s, "{b:02x}");
    }
    s
}

pub fn compute_channel_stats(bytes: &[u8]) -> ChannelStats {
    let text = String::from_utf8_lossy(bytes);
    ChannelStats {
        raw_bytes: bytes.len(),
        lines: count_lines(bytes),
        sha256: sha256_hex(bytes),
        estimated_tokens: estimate_tokens(&text),
    }
}

/// 连续重复输出行折叠（`[× N 重复]`）。
pub fn collapse_repeated_lines(text: &str) -> String {
    if text.is_empty() {
        return String::new();
    }
    let mut out = Vec::new();
    let mut prev: Option<&str> = None;
    let mut run = 0usize;
    for line in text.lines() {
        if prev == Some(line) {
            run += 1;
        } else {
            if run > 1 {
                out.push(format!("  [× {run} 重复]"));
            }
            out.push(line.to_string());
            prev = Some(line);
            run = 1;
        }
    }
    if run > 1 {
        out.push(format!("  [× {run} 重复]"));
    }
    out.join("\n")
}

/// 按 `outputMode`（full/tail/head/silent）、`maxLines`/`tailLines`/`maxOutput` 格式化展示片段。
pub fn format_display_text(
    raw: &str,
    output_mode: &str,
    max_lines: Option<usize>,
    tail_lines: usize,
    max_output_chars: Option<usize>,
) -> String {
    if output_mode == "silent" || raw.is_empty() {
        return String::new();
    }
    let collapsed = collapse_repeated_lines(raw);
    let lines: Vec<&str> = collapsed.lines().collect();
    let mut selected = match output_mode {
        "tail" => {
            let take = max_lines.map_or(tail_lines, |ml| tail_lines.min(ml)).max(1);
            if lines.len() > take {
                let omitted = lines.len() - take;
                format!(
                    "... [前 {omitted} 行已省略] ...\n{}",
                    lines[lines.len() - take..].join("\n")
                )
            } else {
                collapsed
            }
        }
        "head" => {
            let take = max_lines.map_or(tail_lines, |ml| tail_lines.min(ml)).max(1);
            if lines.len() > take {
                let omitted = lines.len() - take;
                format!(
                    "{}\n... [后 {omitted} 行已省略] ...",
                    lines[..take].join("\n")
                )
            } else {
                collapsed
            }
        }
        _ => {
            if let Some(ml) = max_lines {
                let limit = ml.max(1);
                if lines.len() > limit {
                    if limit == 1 {
                        let omitted = lines.len() - 1;
                        format!("{}\n... [后 {omitted} 行已省略] ...", lines[0])
                    } else {
                        let head_n = limit / 2;
                        let tail_n = limit - head_n;
                        let omitted = lines.len() - head_n - tail_n;
                        format!(
                            "{}\n... [中间省略 {omitted} 行] ...\n{}",
                            lines[..head_n].join("\n"),
                            lines[lines.len() - tail_n..].join("\n")
                        )
                    }
                } else {
                    collapsed
                }
            } else {
                collapsed
            }
        }
    };

    if let Some(max_chars) = max_output_chars {
        let char_count = selected.chars().count();
        if char_count > max_chars && max_chars >= 64 {
            let half = max_chars / 2;
            let head: String = selected.chars().take(half).collect();
            let tail: String = selected
                .chars()
                .skip(char_count.saturating_sub(max_chars - half))
                .collect();
            let omitted = char_count.saturating_sub(max_chars);
            selected = format!("{head}\n... [省略 {omitted} 字符] ...\n{tail}");
        }
    }
    selected
}

fn floor_char_boundary(s: &str, max_bytes: usize) -> usize {
    if max_bytes >= s.len() {
        return s.len();
    }
    let mut idx = max_bytes;
    while idx > 0 && !s.is_char_boundary(idx) {
        idx -= 1;
    }
    idx
}

fn ceil_char_boundary(s: &str, min_bytes: usize) -> usize {
    if min_bytes >= s.len() {
        return s.len();
    }
    let mut idx = min_bytes;
    while idx < s.len() && !s.is_char_boundary(idx) {
        idx += 1;
    }
    idx
}

fn truncate_tail_bytes_utf8(text: &str, max_bytes: usize) -> String {
    if text.is_empty() || text.len() <= max_bytes {
        return text.to_string();
    }
    let start = ceil_char_boundary(text, text.len().saturating_sub(max_bytes));
    if start == 0 {
        return text.to_string();
    }
    format!(
        "... [前 {start} 字节已省略，完整内容见 artifact] ...\n{}",
        &text[start..]
    )
}

fn truncate_head_bytes_utf8(text: &str, max_bytes: usize) -> String {
    if text.is_empty() || text.len() <= max_bytes {
        return text.to_string();
    }
    let end = floor_char_boundary(text, max_bytes);
    let omitted = text.len().saturating_sub(end);
    if omitted == 0 {
        return text.to_string();
    }
    format!(
        "{}\n... [后 {omitted} 字节已省略，完整内容见 artifact] ...",
        &text[..end]
    )
}

fn preview_head_tail(bytes: &[u8], limit: usize) -> String {
    if bytes.is_empty() {
        return String::new();
    }
    let text = String::from_utf8_lossy(bytes);
    if text.len() <= limit.saturating_mul(2) {
        return text.into_owned();
    }
    let head_end = floor_char_boundary(&text, limit);
    let tail_start = ceil_char_boundary(&text, text.len().saturating_sub(limit)).max(head_end);
    let omitted = tail_start.saturating_sub(head_end);
    if omitted == 0 {
        return text.into_owned();
    }
    let head = &text[..head_end];
    let tail = &text[tail_start..];
    format!("{head}\n... [省略 {omitted} 字节，完整内容见 artifact] ...\n{tail}")
}

fn clamp_json_encoded_bytes(text: &str, max_encoded_bytes: usize) -> String {
    if max_encoded_bytes == 0 || text.is_empty() {
        return String::new();
    }
    if estimate_json_encoded_bytes(text.as_bytes()) <= max_encoded_bytes {
        return text.to_string();
    }
    let mut used = 0usize;
    let mut end = 0usize;
    for (idx, ch) in text.char_indices() {
        let mut buf = [0u8; 4];
        let encoded_len = estimate_json_encoded_bytes(ch.encode_utf8(&mut buf).as_bytes());
        if used.saturating_add(encoded_len) > max_encoded_bytes {
            break;
        }
        used += encoded_len;
        end = idx + ch.len_utf8();
    }
    text[..end].to_string()
}

fn format_file_preview(
    bytes: &[u8],
    output_mode: &str,
    max_lines: Option<usize>,
    tail_lines: usize,
    max_output_chars: Option<usize>,
    edge_byte_limit: usize,
) -> String {
    if output_mode == "silent" || bytes.is_empty() || edge_byte_limit == 0 {
        return String::new();
    }
    let max_preview_bytes = edge_byte_limit.saturating_mul(2);
    let preview = match output_mode {
        "tail" => {
            let text = String::from_utf8_lossy(bytes);
            let formatted = format_display_text(
                &text,
                "tail",
                max_lines,
                tail_lines,
                max_output_chars,
            );
            truncate_tail_bytes_utf8(&formatted, max_preview_bytes)
        }
        "head" => {
            let text = String::from_utf8_lossy(bytes);
            let formatted = format_display_text(
                &text,
                "head",
                max_lines,
                tail_lines,
                max_output_chars,
            );
            truncate_head_bytes_utf8(&formatted, max_preview_bytes)
        }
        _ => {
            if max_lines.is_some() || max_output_chars.is_some() {
                let text = String::from_utf8_lossy(bytes);
                let formatted = format_display_text(
                    &text,
                    "full",
                    max_lines,
                    tail_lines,
                    max_output_chars,
                );
                preview_head_tail(formatted.as_bytes(), edge_byte_limit)
            } else {
                preview_head_tail(bytes, edge_byte_limit)
            }
        }
    };
    clamp_json_encoded_bytes(&preview, max_preview_bytes)
}

fn estimate_json_encoded_bytes(bytes: &[u8]) -> usize {
    let mut total = 0usize;
    for &b in bytes {
        total += match b {
            b'"' | b'\\' | b'\n' | b'\r' | b'\t' | 0x08 | 0x0c => 2,
            0x00..=0x1f => 6,
            _ => 1,
        };
    }
    total
}

/// 按 `deliveryMode` 与响应保护预算交付 stdout/stderr，必要时落盘完整 artifact + manifest v1。
pub fn deliver_output(
    cfg: &SandboxConfig,
    stdout_bytes: &[u8],
    stderr_bytes: &[u8],
    requested_mode: DeliveryMode,
    interrupted: bool,
    output_mode: &str,
    max_lines: Option<usize>,
    tail_lines: usize,
    max_output_chars: Option<usize>,
    response_byte_budget: Option<usize>,
    error_note: Option<&str>,
) -> DeliveredOutput {
    let stdout_stats = compute_channel_stats(stdout_bytes);
    let stderr_stats = compute_channel_stats(stderr_bytes);
    let combined_raw_bytes = stdout_stats.raw_bytes + stderr_stats.raw_bytes;
    let combined_encoded_bytes =
        estimate_json_encoded_bytes(stdout_bytes) + estimate_json_encoded_bytes(stderr_bytes);
    let combined_lines = stdout_stats.lines + stderr_stats.lines;
    let combined_estimated_tokens =
        stdout_stats.estimated_tokens + stderr_stats.estimated_tokens;

    let hard_limit = response_byte_budget
        .unwrap_or(cfg.hard_response_bytes)
        .min(cfg.hard_response_bytes);
    let inline_byte_budget = hard_limit.saturating_sub(DEFAULT_METADATA_RESERVE_BYTES);

    let is_silent = output_mode == "silent";
    let mut reasons = Vec::new();
    if interrupted {
        reasons.push("interrupted_preserve_partial".to_string());
    }
    if !is_silent {
        if combined_estimated_tokens > DEFAULT_INLINE_ESTIMATED_TOKEN_LIMIT {
            reasons.push("estimated_tokens_exceeded".to_string());
        }
        if combined_lines > DEFAULT_INLINE_COMBINED_LINE_LIMIT {
            reasons.push("combined_lines_exceeded".to_string());
        }
        if combined_raw_bytes > inline_byte_budget || combined_encoded_bytes > inline_byte_budget {
            reasons.push("response_byte_limit_exceeded".to_string());
        }
        if let Some(ml) = max_lines {
            if combined_lines > ml {
                reasons.push("max_lines_truncated".to_string());
            }
        }
        if let Some(mc) = max_output_chars {
            let total_chars = String::from_utf8_lossy(stdout_bytes).chars().count()
                + String::from_utf8_lossy(stderr_bytes).chars().count();
            if total_chars > mc {
                reasons.push("max_output_truncated".to_string());
            }
        }
    }

    let need_artifact = match requested_mode {
        DeliveryMode::File | DeliveryMode::Manifest => true,
        DeliveryMode::Inline => {
            if is_silent {
                interrupted
            } else {
                interrupted
                    || combined_raw_bytes > inline_byte_budget
                    || combined_encoded_bytes > inline_byte_budget
                    || reasons
                        .iter()
                        .any(|r| r == "max_lines_truncated" || r == "max_output_truncated")
            }
        }
        DeliveryMode::Auto => {
            if is_silent {
                interrupted
            } else {
                !reasons.is_empty()
            }
        }
    };

    let delivered_mode = match requested_mode {
        DeliveryMode::Manifest => DeliveryMode::Manifest,
        DeliveryMode::File => DeliveryMode::File,
        DeliveryMode::Inline => {
            if !is_silent
                && (combined_raw_bytes > inline_byte_budget
                    || combined_encoded_bytes > inline_byte_budget)
            {
                DeliveryMode::File
            } else {
                DeliveryMode::Inline
            }
        }
        DeliveryMode::Auto => {
            if need_artifact {
                DeliveryMode::File
            } else {
                DeliveryMode::Inline
            }
        }
    };

    let artifact = if need_artifact {
        write_output_artifact(
            cfg,
            stdout_bytes,
            stderr_bytes,
            &stdout_stats,
            &stderr_stats,
            if interrupted { "interrupted" } else { "done" },
            !interrupted,
            error_note,
        )
        .ok()
    } else {
        None
    };

    let (stdout_text, stderr_text) = if is_silent {
        (String::new(), String::new())
    } else {
        match delivered_mode {
            DeliveryMode::Manifest => (String::new(), String::new()),
            DeliveryMode::File => {
                let stdout_edge = (inline_byte_budget / 6).min(4096);
                let stderr_edge = (inline_byte_budget / 12).min(2048);
                (
                    format_file_preview(
                        stdout_bytes,
                        output_mode,
                        max_lines,
                        tail_lines,
                        max_output_chars,
                        stdout_edge,
                    ),
                    format_file_preview(
                        stderr_bytes,
                        output_mode,
                        max_lines,
                        tail_lines,
                        max_output_chars,
                        stderr_edge,
                    ),
                )
            }
            DeliveryMode::Inline | DeliveryMode::Auto => (
                format_display_text(
                    &String::from_utf8_lossy(stdout_bytes),
                    output_mode,
                    max_lines,
                    tail_lines,
                    max_output_chars,
                ),
                format_display_text(
                    &String::from_utf8_lossy(stderr_bytes),
                    output_mode,
                    max_lines,
                    tail_lines,
                    max_output_chars,
                ),
            ),
        }
    };

    DeliveredOutput {
        requested_mode,
        mode: delivered_mode,
        complete: !interrupted,
        stdout_text,
        stderr_text,
        stdout_stats,
        stderr_stats,
        combined_raw_bytes,
        combined_lines,
        combined_estimated_tokens,
        artifact,
        reasons,
    }
}

fn write_output_artifact(
    cfg: &SandboxConfig,
    stdout_bytes: &[u8],
    stderr_bytes: &[u8],
    stdout_stats: &ChannelStats,
    stderr_stats: &ChannelStats,
    status: &str,
    complete: bool,
    error_note: Option<&str>,
) -> anyhow::Result<ArtifactRef> {
    let artifact_id = uuid::Uuid::new_v4().to_string();
    struct ActiveArtifactGuard(String);
    impl Drop for ActiveArtifactGuard {
        fn drop(&mut self) {
            ACTIVE_ARTIFACTS.lock().remove(&self.0);
        }
    }
    ACTIVE_ARTIFACTS.lock().insert(artifact_id.clone());
    let _active_guard = ActiveArtifactGuard(artifact_id.clone());
    let dir = cfg.output_artifact_root.join(&artifact_id);
    std::fs::create_dir_all(&dir)?;

    let stdout_path = dir.join("stdout.bin");
    let stderr_path = dir.join("stderr.bin");
    let manifest_path = dir.join("manifest.json");

    std::fs::write(&stdout_path, stdout_bytes)?;
    std::fs::write(&stderr_path, stderr_bytes)?;

    let now = chrono::Utc::now();
    let expires = now + chrono::Duration::milliseconds(cfg.output_artifact_ttl_ms as i64);
    let manifest = ArtifactManifest {
        version: 1,
        artifact_id: artifact_id.clone(),
        status: status.to_string(),
        complete,
        created_at: now.to_rfc3339(),
        completed_at: Some(now.to_rfc3339()),
        expires_at: expires.to_rfc3339(),
        files: ArtifactFilesMap {
            stdout: ArtifactFileEntry {
                raw_bytes: stdout_stats.raw_bytes,
                lines: stdout_stats.lines,
                sha256: stdout_stats.sha256.clone(),
                estimated_tokens: stdout_stats.estimated_tokens,
                path: stdout_path.to_string_lossy().to_string(),
            },
            stderr: ArtifactFileEntry {
                raw_bytes: stderr_stats.raw_bytes,
                lines: stderr_stats.lines,
                sha256: stderr_stats.sha256.clone(),
                estimated_tokens: stderr_stats.estimated_tokens,
                path: stderr_path.to_string_lossy().to_string(),
            },
        },
        read_hint: format!(
            "读取 {} 或 {} 获取完整输出并核对 SHA256",
            stdout_path.display(),
            stderr_path.display()
        ),
        error: error_note.map(|s| s.to_string()),
    };

    let tmp = dir.join(format!("manifest.json.{}.tmp", std::process::id()));
    std::fs::write(&tmp, serde_json::to_string_pretty(&manifest)?)?;
    if let Err(e) = std::fs::rename(&tmp, &manifest_path) {
        let _ = std::fs::remove_file(&tmp);
        return Err(e.into());
    }
    drop(_active_guard);

    Ok(ArtifactRef {
        artifact_id,
        root: dir.to_string_lossy().to_string(),
        manifest_path: manifest_path.to_string_lossy().to_string(),
        stdout_path: stdout_path.to_string_lossy().to_string(),
        stderr_path: stderr_path.to_string_lossy().to_string(),
        expires_at: expires.to_rfc3339(),
    })
}

fn dir_size(p: &Path) -> u64 {
    let mut sum = 0u64;
    if let Ok(entries) = std::fs::read_dir(p) {
        for e in entries.flatten() {
            if let Ok(m) = e.metadata() {
                if m.is_file() {
                    sum = sum.saturating_add(m.len());
                }
            }
        }
    }
    sum
}

pub fn stat_output_artifacts(cfg: &SandboxConfig) -> ArtifactStoreStats {
    let mut stats = ArtifactStoreStats {
        retention_ttl_ms: cfg.output_artifact_ttl_ms,
        ..Default::default()
    };
    let Ok(entries) = std::fs::read_dir(&cfg.output_artifact_root) else {
        return stats;
    };
    for entry in entries.flatten() {
        let dir = entry.path();
        if !dir.is_dir() {
            continue;
        }
        let name = entry.file_name().to_string_lossy().to_string();
        stats.runs += 1;
        let mpath = dir.join("manifest.json");
        if !mpath.is_file() {
            let sz = dir_size(&dir);
            stats.invalid += 1;
            stats.invalid_payload_bytes = stats.invalid_payload_bytes.saturating_add(sz);
            stats
                .invalid_artifacts
                .push((name, "缺少manifest.json".to_string(), sz));
            continue;
        }
        match std::fs::read_to_string(&mpath)
            .ok()
            .and_then(|s| serde_json::from_str::<ArtifactManifest>(&s).ok())
        {
            Some(m) => {
                if m.complete {
                    stats.complete += 1;
                } else {
                    stats.incomplete += 1;
                }
                let sz = (m.files.stdout.raw_bytes + m.files.stderr.raw_bytes) as u64;
                stats.payload_bytes = stats.payload_bytes.saturating_add(sz);
            }
            None => {
                let sz = dir_size(&dir);
                stats.invalid += 1;
                stats.invalid_payload_bytes = stats.invalid_payload_bytes.saturating_add(sz);
                stats
                    .invalid_artifacts
                    .push((name, "manifest.json解析失败".to_string(), sz));
            }
        }
    }
    stats.invalid_artifacts.sort_by(|a, b| a.0.cmp(&b.0));
    stats
}

/// 清理已过期且带合法 manifest 的输出 artifact；**绝不删除缺少 manifest.json 的历史遗留目录**。
pub fn cleanup_expired_artifacts(cfg: &SandboxConfig) -> ArtifactCleanupResult {
    let mut res = ArtifactCleanupResult::default();
    let Ok(entries) = std::fs::read_dir(&cfg.output_artifact_root) else {
        return res;
    };
    let now = chrono::Utc::now();
    let active = ACTIVE_ARTIFACTS.lock().clone();
    for entry in entries.flatten() {
        let dir = entry.path();
        if !dir.is_dir() {
            continue;
        }
        let name = entry.file_name().to_string_lossy().to_string();
        if active.contains(&name) {
            res.retained += 1;
            continue;
        }
        let mpath = dir.join("manifest.json");
        if !mpath.is_file() {
            res.invalid += 1;
            continue;
        }
        let Ok(raw) = std::fs::read_to_string(&mpath) else {
            res.invalid += 1;
            continue;
        };
        let Ok(manifest) = serde_json::from_str::<ArtifactManifest>(&raw) else {
            res.invalid += 1;
            continue;
        };
        let expired = chrono::DateTime::parse_from_rfc3339(&manifest.expires_at)
            .map(|dt| dt.with_timezone(&chrono::Utc) <= now)
            .unwrap_or_else(|_| {
                std::fs::metadata(&mpath)
                    .and_then(|m| m.modified())
                    .map(|t| {
                        SystemTime::now()
                            .duration_since(t)
                            .unwrap_or_default()
                            > Duration::from_millis(cfg.output_artifact_ttl_ms)
                    })
                    .unwrap_or(false)
            });
        if expired {
            if std::fs::remove_dir_all(&dir).is_ok() {
                res.removed += 1;
                continue;
            }
        }
        res.retained += 1;
    }
    res
}

pub fn format_bytes(bytes: u64) -> String {
    if bytes < 1024 {
        format!("{bytes} B")
    } else if bytes < 1024 * 1024 {
        format!("{:.1} KB", bytes as f64 / 1024.0)
    } else if bytes < 1024 * 1024 * 1024 {
        format!("{:.1} MB", bytes as f64 / (1024.0 * 1024.0))
    } else {
        format!("{:.2} GB", bytes as f64 / (1024.0 * 1024.0 * 1024.0))
    }
}

pub fn make_temp_job_paths(cfg: &SandboxConfig, prefix: &str) -> (PathBuf, PathBuf) {
    let root = std::path::absolute(&cfg.temp_dir).unwrap_or_else(|_| cfg.temp_dir.clone());
    let name = format!(
        "sandbox-job-{}-{}-{}.json",
        std::process::id(),
        prefix,
        uuid::Uuid::new_v4()
    );
    (root.join(&name), root.join(format!("{name}.control")))
}

#[cfg(test)]
mod tests {
    use super::*;

    struct TestArtifactEnv {
        root: PathBuf,
        cfg: SandboxConfig,
    }

    impl TestArtifactEnv {
        fn new() -> Self {
            let root = std::env::temp_dir()
                .join(format!("sandbox-output-test-{}", uuid::Uuid::new_v4()));
            std::fs::create_dir_all(&root).unwrap();
            let mut cfg = SandboxConfig::from_env();
            cfg.output_artifact_root = root.join("artifacts");
            cfg.temp_dir = root.join("temp");
            Self { root, cfg }
        }
    }

    impl Drop for TestArtifactEnv {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.root);
        }
    }

    #[test]
    fn silent_mode_auto_skips_artifact_and_emits_no_inline_body() {
        let env = TestArtifactEnv::new();
        let big_stdout = (1..=2500)
            .map(|i| format!("line-{i}"))
            .collect::<Vec<_>>()
            .join("\n");
        let delivered = deliver_output(
            &env.cfg,
            big_stdout.as_bytes(),
            b"some stderr warning\n",
            DeliveryMode::Auto,
            false,
            "silent",
            Some(10),
            20,
            Some(100),
            None,
            None,
        );
        assert_eq!(delivered.mode, DeliveryMode::Inline);
        assert!(delivered.artifact.is_none());
        assert!(delivered.reasons.is_empty());
        assert!(delivered.stdout_text.is_empty());
        assert!(delivered.stderr_text.is_empty());
        assert_eq!(delivered.stdout_stats.lines, 2500);
        assert_eq!(delivered.stderr_stats.lines, 1);
    }

    #[test]
    fn silent_mode_preserves_artifact_when_explicit_file_or_interrupted_without_preview() {
        let env = TestArtifactEnv::new();
        let payload = "secret line\n".repeat(100);

        let explicit_file = deliver_output(
            &env.cfg,
            payload.as_bytes(),
            b"err detail\n",
            DeliveryMode::File,
            false,
            "silent",
            None,
            20,
            None,
            None,
            None,
        );
        assert_eq!(explicit_file.mode, DeliveryMode::File);
        assert!(explicit_file.artifact.is_some());
        assert!(explicit_file.stdout_text.is_empty());
        assert!(explicit_file.stderr_text.is_empty());

        let interrupted = deliver_output(
            &env.cfg,
            payload.as_bytes(),
            b"err detail\n",
            DeliveryMode::Auto,
            true,
            "silent",
            None,
            20,
            None,
            None,
            Some("timeout"),
        );
        assert_eq!(interrupted.mode, DeliveryMode::File);
        assert!(!interrupted.complete);
        assert!(interrupted.artifact.is_some());
        assert!(interrupted.stdout_text.is_empty());
        assert!(interrupted.stderr_text.is_empty());
        assert!(interrupted
            .reasons
            .iter()
            .any(|r| r == "interrupted_preserve_partial"));
    }

    #[test]
    fn file_delivery_respects_max_lines_and_tail_head_modes() {
        let env = TestArtifactEnv::new();
        let sixty_lines = (1..=60)
            .map(|i| format!("row-{i:02}"))
            .collect::<Vec<_>>()
            .join("\n");

        // maxLines: 50 with 60 lines triggers File artifact while still enforcing 50-line folding
        let limited = deliver_output(
            &env.cfg,
            sixty_lines.as_bytes(),
            b"",
            DeliveryMode::Auto,
            false,
            "full",
            Some(50),
            20,
            None,
            None,
            None,
        );
        assert_eq!(limited.mode, DeliveryMode::File);
        assert!(limited.artifact.is_some());
        assert!(limited.stdout_text.contains("中间省略 10 行"));
        assert!(limited.stdout_text.contains("row-01"));
        assert!(limited.stdout_text.contains("row-60"));
        assert!(!limited.stdout_text.contains("row-30"));

        // outputMode: tail under File delivery shows the trailing tailLines instead of head+tail
        let tailed = deliver_output(
            &env.cfg,
            sixty_lines.as_bytes(),
            b"",
            DeliveryMode::File,
            false,
            "tail",
            None,
            5,
            None,
            None,
            None,
        );
        assert_eq!(tailed.mode, DeliveryMode::File);
        assert!(tailed.artifact.is_some());
        assert!(tailed.stdout_text.contains("前 55 行已省略"));
        assert!(tailed.stdout_text.contains("row-56"));
        assert!(tailed.stdout_text.contains("row-60"));
        assert!(!tailed.stdout_text.contains("row-01"));

        // outputMode: head under File delivery shows the leading tailLines
        let headed = deliver_output(
            &env.cfg,
            sixty_lines.as_bytes(),
            b"",
            DeliveryMode::File,
            false,
            "head",
            None,
            4,
            None,
            None,
            None,
        );
        assert_eq!(headed.mode, DeliveryMode::File);
        assert!(headed.stdout_text.contains("后 56 行已省略"));
        assert!(headed.stdout_text.contains("row-01"));
        assert!(headed.stdout_text.contains("row-04"));
        assert!(!headed.stdout_text.contains("row-60"));

        // maxOutput under Auto->File delivery still enforces character cap on inline preview
        let long_single_line = "a".repeat(500);
        let char_capped = deliver_output(
            &env.cfg,
            long_single_line.as_bytes(),
            b"",
            DeliveryMode::Auto,
            false,
            "full",
            None,
            20,
            Some(120),
            None,
            None,
        );
        assert_eq!(char_capped.mode, DeliveryMode::File);
        assert!(char_capped.artifact.is_some());
        assert!(char_capped.stdout_text.contains("省略 380 字符"));
        assert!(char_capped.stdout_text.chars().count() < 200);
    }

    #[test]
    fn preview_head_tail_slices_multibyte_utf8_on_char_boundaries() {
        // 3-byte Chinese characters + 4-byte emoji; 4096 is not divisible by 3
        let chinese = "中文测试样本".repeat(1200);
        let preview = preview_head_tail(chinese.as_bytes(), 4096);
        assert!(!preview.contains('\u{FFFD}'));
        assert!(preview.contains("完整内容见 artifact"));
        assert!(preview.starts_with("中文测试样本"));
        assert!(preview.ends_with("中文测试样本"));

        // 12 bytes lands mid-character inside a 4-byte emoji (10 + 2)
        let emoji_stream = "🚀汉字".repeat(200);
        let small = preview_head_tail(emoji_stream.as_bytes(), 12);
        assert!(!small.contains('\u{FFFD}'));
        assert!(small.contains("完整内容见 artifact"));

        let tail_cut = truncate_tail_bytes_utf8(&chinese, 10);
        assert!(!tail_cut.contains('\u{FFFD}'));
        assert!(tail_cut.contains("完整内容见 artifact"));

        let head_cut = truncate_head_bytes_utf8(&chinese, 10);
        assert!(!head_cut.contains('\u{FFFD}'));
        assert!(head_cut.contains("完整内容见 artifact"));
    }
}
