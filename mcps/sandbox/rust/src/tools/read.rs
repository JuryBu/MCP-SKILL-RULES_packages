mod local;

use crate::app::AppContext;
use crate::mcp::ToolCallOutput;
use crate::tools::ToolCallContext;
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use tokio::sync::Semaphore;

const PAGE_BYTES: usize = 8192;
const FILE_BYTES: usize = 2 * 1024 * 1024;
const MAX_ENTRIES: usize = 8192;
static READERS: Semaphore = Semaphore::const_new(4);

#[derive(Clone, Copy, Default, Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
enum Action {
    #[default]
    Text,
    List,
    Stat,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Query {
    #[serde(default)]
    action: Action,
    path: String,
    start_line: Option<usize>,
    offset: Option<usize>,
    limit: Option<usize>,
    if_version: Option<String>,
    #[serde(rename = "ownerId")]
    _owner_id: Option<String>,
}

#[derive(Debug)]
enum Fault {
    Params,
    Path,
    Protected,
    Missing,
    Io,
    Kind,
    Large,
    Many,
    Encoding,
    Page,
    Changed,
    Cancelled,
    Busy,
}

impl Fault {
    fn result(self) -> ToolCallOutput {
        let (code, message, hint) = match self {
            Self::Params => (
                "INVALID_PARAMS",
                "读取参数不正确。",
                "text 用 startLine 或 offset，list 用 offset，limit 为 1–300；stat 不分页。",
            ),
            Self::Path => (
                "READ_PATH",
                "需要本机绝对路径。",
                "请使用普通文件或目录，不能含父目录跳转、网络路径、数据流或设备名。",
            ),
            Self::Protected => (
                "READ_PROTECTED",
                "该路径受保护或含链接。",
                "请选择有权读取的普通本地文件或目录。",
            ),
            Self::Missing => ("READ_NOT_FOUND", "未找到文件或目录。", "请核对绝对路径。"),
            Self::Io => ("READ_IO", "无法读取该项。", "请检查文件权限和占用情况。"),
            Self::Kind => (
                "READ_KIND",
                "操作与对象类型不符。",
                "读取文件用 text，查看目录用 list，检查类型用 stat。",
            ),
            Self::Large => (
                "READ_TOO_LARGE",
                "文件超过轻量读取的 2 MiB 上限。",
                "查找内容可用 smart_search，检查大小用 stat。",
            ),
            Self::Many => (
                "READ_TOO_MANY",
                "目录超过轻量列举上限。",
                "请选择具体子目录或文件。",
            ),
            Self::Encoding => (
                "READ_ENCODING",
                "不是支持的 UTF-8 文本，或含二进制控制字符。",
                "请核对文件编码，查看大小用 stat。",
            ),
            Self::Page => (
                "READ_PAGE",
                "分页位置超出范围或截断字符、换行。",
                "从首页开始，续读直接传上一页的 nextOffset，不再传 startLine。",
            ),
            Self::Changed => (
                "READ_CHANGED",
                "文件或目录已变化。",
                "请等写入完成后从首页读取。",
            ),
            Self::Cancelled => ("READ_CANCELLED", "读取已取消。", "需要时重新请求。"),
            Self::Busy => ("READ_BUSY", "轻量读取正忙。", "稍后再读。"),
        };
        ToolCallOutput::business_error(code, message, matches!(self, Self::Busy), Some(hint), None)
    }
}

impl From<std::io::Error> for Fault {
    fn from(error: std::io::Error) -> Self {
        match error.kind() {
            std::io::ErrorKind::NotFound => Self::Missing,
            std::io::ErrorKind::PermissionDenied => Self::Protected,
            _ => Self::Io,
        }
    }
}

fn check_cancel(cancelled: &AtomicBool) -> Result<(), Fault> {
    if cancelled.load(Ordering::Relaxed) {
        return Err(Fault::Cancelled);
    }
    Ok(())
}

fn parse(args: Value) -> Result<Query, Fault> {
    if args.as_object().ok_or(Fault::Params)?.values().any(Value::is_null) {
        return Err(Fault::Params);
    }
    let query: Query = serde_json::from_value(args).map_err(|_| Fault::Params)?;
    if !(1..=300).contains(&query.limit.unwrap_or(100))
        || query.start_line == Some(0)
        || (query.start_line.is_some() && (query.action != Action::Text || query.offset.is_some()))
        || (query.action == Action::Stat
            && (query.offset.is_some() || query.limit.is_some() || query.if_version.is_some()))
    {
        return Err(Fault::Params);
    }
    Ok(query)
}

fn version(query: &Query, hash: Sha256) -> Result<String, Fault> {
    let value = format!("{:x}", hash.finalize())[..16].to_owned();
    if query
        .if_version
        .as_ref()
        .is_some_and(|expected| *expected != value)
    {
        return Err(Fault::Changed);
    }
    Ok(value)
}

fn line_end(bytes: &[u8], index: usize) -> bool {
    bytes[index] == b'\n' || (bytes[index] == b'\r' && bytes.get(index + 1) != Some(&b'\n'))
}

fn text_page(query: &Query, bytes: &[u8]) -> Result<ToolCallOutput, Fault> {
    let version = version(query, Sha256::new().chain_update(bytes))?;
    let text = std::str::from_utf8(bytes).map_err(|_| Fault::Encoding)?;
    if bytes
        .iter()
        .any(|byte| *byte < 32 && !matches!(*byte, b'\r' | b'\n' | b'\t'))
    {
        return Err(Fault::Encoding);
    }
    let first = if text.starts_with('\u{feff}') { 3 } else { 0 };
    let mut start = match query.offset.unwrap_or(0) {
        0 => first,
        offset => offset,
    };
    if start < first
        || !text.is_char_boundary(start)
        || (start > 0 && bytes[start - 1] == b'\r' && bytes.get(start) == Some(&b'\n'))
    {
        return Err(Fault::Page);
    }
    let mut line = 1;
    if let Some(requested) = query.start_line {
        while line < requested && start < bytes.len() {
            if line_end(bytes, start) {
                line += 1;
            }
            start += 1;
        }
        if line != requested || (requested > 1 && start == bytes.len()) {
            return Err(Fault::Page);
        }
    } else {
        line += (first..start)
            .filter(|&index| line_end(bytes, index))
            .count();
    }
    let mut stop = (start + PAGE_BYTES).min(bytes.len());
    while !text.is_char_boundary(stop) {
        stop -= 1;
    }
    if stop > start && bytes[stop - 1] == b'\r' && bytes.get(stop) == Some(&b'\n') {
        stop -= 1;
    }
    let mut breaks = 0;
    for index in start..stop {
        if line_end(bytes, index) {
            breaks += 1;
            if breaks == query.limit.unwrap_or(100) {
                stop = index + 1;
                break;
            }
        }
    }
    let fragment = &text[start..stop];
    let has_more = stop < bytes.len();
    let partial_line = start > first && !line_end(bytes, start - 1);
    let suffix = if has_more {
        format!("，续读 offset={stop}，ifVersion={version}")
    } else {
        String::new()
    };
    let continuation = if partial_line { "（续）" } else { "" };
    let title = if fragment.is_empty() {
        "没有更多文本".to_owned()
    } else {
        format!("第 {line} 行{continuation}起{suffix}")
    };
    let data = json!({
        "ok": true, "action": "text", "version": version, "content": fragment, "sizeBytes": bytes.len(),
        "startLine": line, "offset": start, "continuedLine": partial_line,
        "hasMore": has_more, "nextOffset": has_more.then_some(stop)
    });
    Ok(ToolCallOutput::ok(
        format!("{title}\n{fragment}"),
        Some(data),
    ))
}

fn list_page(
    query: &Query,
    entries: Vec<(String, &'static str)>,
    omitted: bool,
) -> Result<ToolCallOutput, Fault> {
    let mut hash = Sha256::new();
    for (name, kind) in &entries {
        hash.update(kind.as_bytes());
        hash.update([0]);
        hash.update(name.as_bytes());
        hash.update([0]);
    }
    let version = version(query, hash)?;
    let start = query.offset.unwrap_or(0);
    let visible = entries.get(start..).ok_or(Fault::Page)?;
    let mut items = Vec::new();
    let mut lines = String::new();
    for (name, kind) in visible.iter().take(query.limit.unwrap_or(100)) {
        let label = if *kind == "directory" {
            "目录"
        } else {
            "文件"
        };
        let entry = format!("\n{label}  {name}");
        if lines.len() + entry.len() > PAGE_BYTES {
            if items.is_empty() {
                return Err(Fault::Page);
            }
            break;
        }
        lines.push_str(&entry);
        items.push(json!({"name":name, "type":kind}));
    }
    let stop = start + items.len();
    let has_more = stop < entries.len();
    let mut title = format!("本页 {} 项，共 {} 项", items.len(), entries.len());
    if omitted {
        title.push_str("（已略过受保护或特殊项）");
    }
    if has_more {
        title.push_str(&format!("，续读 offset={stop}，ifVersion={version}"));
    }
    let data = json!({
        "ok": true, "action": "list", "version": version, "items": items, "total": entries.len(), "offset": start,
        "omitted": omitted, "hasMore": has_more, "nextOffset": has_more.then_some(stop)
    });
    Ok(ToolCallOutput::ok(title + &lines, Some(data)))
}

fn read(query: Query, cancelled: &AtomicBool) -> Result<ToolCallOutput, Fault> {
    check_cancel(cancelled)?;
    let path = local::checked(&query.path, cancelled)?;
    check_cancel(cancelled)?;
    let result = match query.action {
        Action::Text => text_page(&query, &local::bytes(&path, cancelled)?)?,
        Action::List => {
            let (entries, omitted) = local::list(&path, cancelled)?;
            list_page(&query, entries, omitted)?
        }
        Action::Stat => local::stat(&path)?,
    };
    check_cancel(cancelled)?;
    Ok(result)
}

pub async fn handle(
    _ctx: &Arc<AppContext>,
    args: Value,
    call_ctx: &ToolCallContext,
) -> ToolCallOutput {
    let query = match parse(args) {
        Ok(value) => value,
        Err(fault) => return fault.result(),
    };
    let Ok(permit) = READERS.try_acquire() else {
        return Fault::Busy.result();
    };
    let cancelled = Arc::clone(&call_ctx.cancelled);
    let mut task = tokio::task::spawn_blocking(move || {
        let _permit = permit;
        read(query, &cancelled)
    });
    match tokio::time::timeout(std::time::Duration::from_secs(5), &mut task).await {
        Ok(Ok(Ok(output))) => output,
        Ok(Ok(Err(fault))) => fault.result(),
        Ok(Err(_)) => Fault::Io.result(),
        Err(_) => {
            call_ctx.cancelled.store(true, Ordering::Relaxed);
            task.abort();
            ToolCallOutput::business_error(
                "READ_TIMEOUT",
                "本次读取超过 5 秒。",
                true,
                Some("请检查本地文件是否就绪。"),
                None,
            )
        }
    }
}
