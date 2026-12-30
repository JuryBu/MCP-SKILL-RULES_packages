use once_cell::sync::Lazy;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

#[cfg(test)]
use crate::config::DEFAULT_HARD_RESPONSE_BYTES;
use crate::config::{SERVER_NAME, SERVER_VERSION};

pub const STRUCTURED_TEXT_MIRROR_BYTE_LIMIT: usize = 480 * 1024;
pub const STRUCTURED_TEXT_TRANSFER_NOTICE: &str =
    "完整工具文本已放入 structuredContent.text，以避免大响应重复编码。";
const PREVIEW_EDGE_CHARS: usize = 4096;
/// JSON-RPC 外层包壳（jsonrpc/id/result/content/structuredContent 键名与标点）实际开销预留。
const JSON_RPC_ENVELOPE_OVERHEAD_BYTES: usize = 512;

static SCHEMA_SNAPSHOT_RAW: &str = include_str!("../assets/schema-snapshot.json");

#[derive(Debug, Clone)]
pub struct StaticCatalog {
    pub tools: Vec<Value>,
    pub resources: Vec<Value>,
    pub guide_contents: Value,
}

pub static CATALOG: Lazy<StaticCatalog> = Lazy::new(|| {
    let parsed: Value = serde_json::from_str(SCHEMA_SNAPSHOT_RAW)
        .expect("embedded schema-snapshot.json must be valid JSON");
    let mut tools = parsed
        .get("tools")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    let resources = parsed
        .get("resources")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    let mut guide_contents = parsed
        .get("guide")
        .cloned()
        .unwrap_or_else(|| json!({ "contents": [] }));
    crate::media::extend_catalog(&mut tools, &mut guide_contents);
    StaticCatalog {
        tools,
        resources,
        guide_contents,
    }
});

#[derive(Debug, Deserialize)]
pub struct JsonRpcRequest {
    #[allow(dead_code)]
    pub jsonrpc: Option<String>,
    pub id: Option<Value>,
    pub method: String,
    #[serde(default)]
    pub params: Value,
}

#[derive(Debug, Serialize)]
pub struct JsonRpcResponse {
    pub jsonrpc: &'static str,
    pub id: Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<JsonRpcError>,
}

#[derive(Debug, Serialize)]
pub struct JsonRpcError {
    pub code: i64,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub data: Option<Value>,
}

/// MCP Tool 调用结果。
/// 严格遵循 2026-12-04 全 MCP 通用错误处理规范：
/// 常规业务错误（参数无效、权限不足、命令非零退出、接纳超时等）在工具内部捕获并以脱敏可读
/// Markdown + `structuredContent: { ok: false, error: {...} }` 表达，**不再打协议层 `isError: true`**。
/// 同时在出口层对齐旧版 `ensureModelVisibleToolResult`：当存在对象型 `structuredContent` 时，
/// 按实际 JSON 序列化字节预算自动将 `content[].text` 镜像至 `structuredContent.text`（超限转传或附 `textPreview`），
/// 防止仅读取 `structuredContent` 并丢弃 `content[]` 的客户端（如 Codex #10334）丢失正文输出。
#[derive(Debug, Clone)]
pub struct ToolCallOutput {
    pub text: String,
    pub structured: Option<Value>,
    pub mirror_text_to_structured: bool,
    pub media: crate::media::Media,
}

impl ToolCallOutput {
    pub fn ok(text: impl Into<String>, structured: Option<Value>) -> Self {
        Self {
            text: text.into(),
            structured,
            mirror_text_to_structured: true,
            media: Default::default(),
        }
    }

    pub fn with_media(mut self, media: crate::media::Media) -> Self {
        self.media = media;
        self
    }

    pub fn without_structured_text_mirror(mut self) -> Self {
        self.mirror_text_to_structured = false;
        self
    }

    pub fn business_error(
        code: &str,
        message: impl Into<String>,
        retryable: bool,
        hint: Option<&str>,
        extra: Option<Value>,
    ) -> Self {
        let msg = message.into();
        let mut md = format!("❌ 错误 (`{code}`): {msg}");
        if let Some(h) = hint {
            if !h.trim().is_empty() {
                md.push_str(&format!("\n💡 建议: {h}"));
            }
        }
        let mut err_obj = json!({
            "code": code,
            "message": msg,
            "retryable": retryable,
        });
        if let Some(h) = hint {
            err_obj["hint"] = json!(h);
        }
        let mut sc = json!({
            "ok": false,
            "error": err_obj,
        });
        if let Some(Value::Object(map)) = extra {
            if let Some(dst) = sc.as_object_mut() {
                for (k, v) in map {
                    dst.insert(k, v);
                }
            }
        }
        Self {
            text: md,
            structured: Some(sc),
            mirror_text_to_structured: true,
            media: Default::default(),
        }
    }

    #[cfg(test)]
    pub fn into_mcp_result(self) -> Value {
        self.into_mcp_result_with_limit(DEFAULT_HARD_RESPONSE_BYTES)
    }

    pub fn into_mcp_result_with_limit(self, hard_response_bytes: usize) -> Value {
        let hard_limit = hard_response_bytes.max(64 * 1024);
        let has_media_attach = self.media.has_attachment();
        let media_wire_bytes = self.media.estimated_wire_bytes_for(hard_limit);
        let media_min_overhead = self.media.min_attach_overhead_bytes();
        let mut content_text = self.text;
        let structured = match self.structured {
            Some(Value::Object(mut map))
                if self.mirror_text_to_structured && !content_text.is_empty() =>
            {
                let has_existing_text = map
                    .get("text")
                    .and_then(Value::as_str)
                    .is_some_and(|s| !s.is_empty());
                let has_existing_preview = map.get("textTruncated") == Some(&Value::Bool(true))
                    && map
                        .get("textPreview")
                        .and_then(Value::as_str)
                        .is_some_and(|s| !s.is_empty());

                if !has_existing_text && !has_existing_preview {
                    let serialized_text_bytes = serde_json::to_string(&content_text)
                        .map(|s| s.len())
                        .unwrap_or(content_text.len());
                    let serialized_metadata_bytes = serde_json::to_string(&map)
                        .map(|s| s.len())
                        .unwrap_or(0);
                    let transfer_notice_bytes = serde_json::to_string(STRUCTURED_TEXT_TRANSFER_NOTICE)
                        .map(|s| s.len())
                        .unwrap_or(STRUCTURED_TEXT_TRANSFER_NOTICE.len());
                    let mirrored_response_bytes = serialized_text_bytes
                        .saturating_mul(2)
                        .saturating_add(serialized_metadata_bytes)
                        .saturating_add(JSON_RPC_ENVELOPE_OVERHEAD_BYTES);
                    let single_copy_response_bytes = serialized_text_bytes
                        .saturating_add(transfer_notice_bytes)
                        .saturating_add(serialized_metadata_bytes)
                        .saturating_add(JSON_RPC_ENVELOPE_OVERHEAD_BYTES);
                    // 携带媒体或媒体警告时按 attach() 同口径预留预算：
                    // 1. 双份正文会挤占全部媒体块或警告空间时，主动降单份转移；
                    // 2. 单份转移亦须扣除最小附带警告开销与 compact 护栏，避免 attach() 触发 compact() 抹毁完整正文。
                    let mirror_limit = if has_media_attach {
                        hard_limit.saturating_sub(media_wire_bytes)
                    } else {
                        hard_limit
                    };
                    let single_copy_limit = if has_media_attach {
                        hard_limit.saturating_sub(media_min_overhead)
                    } else {
                        hard_limit
                    };

                    // 若正文极短（不长于转传提示本身），镜像双份反而比替换为提示更省字节，且保住 content[0].text
                    let short_text_worth_mirroring = serialized_text_bytes <= transfer_notice_bytes
                        && mirrored_response_bytes <= single_copy_limit;
                    if (serialized_text_bytes <= STRUCTURED_TEXT_MIRROR_BYTE_LIMIT
                        && mirrored_response_bytes <= mirror_limit)
                        || short_text_worth_mirroring
                    {
                        map.insert("text".to_string(), Value::String(content_text.clone()));
                    } else if single_copy_response_bytes <= single_copy_limit {
                        map.insert("text".to_string(), Value::String(content_text));
                        content_text = STRUCTURED_TEXT_TRANSFER_NOTICE.to_string();
                    } else if has_media_attach {
                        // 携带媒体或媒体警告且超单份响应保护线时，对 content[0].text 同步施以有界头尾预览，
                        // 防止进入 attach() 后超过 hard_limit - 512 触发 compact() 将整段正文彻底抹成通用报错。
                        let fixed_overhead = serialized_metadata_bytes
                            .saturating_add(JSON_RPC_ENVELOPE_OVERHEAD_BYTES)
                            .saturating_add(media_min_overhead)
                            .saturating_add(256);
                        let avail_for_text = hard_limit.saturating_sub(fixed_overhead);
                        let preview_byte_budget = (avail_for_text / 4)
                            .min(PREVIEW_EDGE_CHARS * 2 + 256);
                        let preview = build_text_preview_bounded(&content_text, preview_byte_budget);
                        let preview_encoded = serde_json::to_string(&preview)
                            .map(|s| s.len())
                            .unwrap_or(preview.len());
                        let content_budget = avail_for_text
                            .saturating_sub(preview_encoded.saturating_add(64))
                            .max(256);
                        content_text = build_text_preview_bounded(&content_text, content_budget);
                        if content_text.is_empty() {
                            content_text = "工具文本超过响应保护线，请结合结构化字段与已保存产物查看。".to_string();
                        }
                        if !preview.is_empty() {
                            map.insert("textPreview".to_string(), Value::String(preview));
                        }
                        map.insert("textTruncated".to_string(), Value::Bool(true));
                    } else {
                        let base_bytes = serialized_text_bytes
                            .saturating_add(serialized_metadata_bytes)
                            .saturating_add(JSON_RPC_ENVELOPE_OVERHEAD_BYTES);
                        let preview_byte_budget = hard_limit
                            .saturating_sub(base_bytes)
                            .min(PREVIEW_EDGE_CHARS * 2 + 256);
                        let preview = build_text_preview_bounded(&content_text, preview_byte_budget);
                        if !preview.is_empty() {
                            map.insert("textPreview".to_string(), Value::String(preview));
                        }
                        map.insert("textTruncated".to_string(), Value::Bool(true));
                    }
                }
                Some(Value::Object(map))
            }
            other => other,
        };

        let mut obj = json!({
            "content": [{ "type": "text", "text": content_text }],
        });
        if let Some(sc) = structured {
            obj["structuredContent"] = sc;
        }
        crate::media::attach(obj, self.media, hard_limit)
    }
}

fn build_text_preview_bounded(text: &str, max_encoded_bytes: usize) -> String {
    const MARKER: &str = "\n... (工具文本超过响应保护线) ...\n";
    let marker_encoded = serde_json::to_string(MARKER).map(|s| s.len()).unwrap_or(MARKER.len());
    // 预算极紧时只放短提示或留空，绝不越界膨胀
    if max_encoded_bytes <= marker_encoded + 64 {
        return String::new();
    }
    let edge_budget = (max_encoded_bytes - marker_encoded) / 2;
    let take_prefix_by_encoded_budget = |chars: &[char], budget: usize| -> String {
        let mut out = String::new();
        let mut used = 0usize;
        let mut count = 0usize;
        for &ch in chars {
            if count >= PREVIEW_EDGE_CHARS {
                break;
            }
            let enc = json_char_encoded_len(ch);
            if used + enc > budget {
                break;
            }
            out.push(ch);
            used += enc;
            count += 1;
        }
        out
    };

    let chars: Vec<char> = text.chars().collect();
    if chars.len() <= PREVIEW_EDGE_CHARS * 2 {
        let full_enc = serde_json::to_string(text).map(|s| s.len()).unwrap_or(text.len());
        if full_enc <= max_encoded_bytes {
            return text.to_string();
        }
    }
    let head = take_prefix_by_encoded_budget(&chars, edge_budget);
    let mut rev_tail = Vec::new();
    let mut used = 0usize;
    let mut count = 0usize;
    for &ch in chars.iter().rev() {
        if count >= PREVIEW_EDGE_CHARS {
            break;
        }
        let enc = json_char_encoded_len(ch);
        if used + enc > edge_budget {
            break;
        }
        rev_tail.push(ch);
        used += enc;
        count += 1;
    }
    rev_tail.reverse();
    let tail: String = rev_tail.into_iter().collect();
    format!("{head}{MARKER}{tail}")
}

fn json_char_encoded_len(ch: char) -> usize {
    match ch {
        '"' | '\\' | '\n' | '\r' | '\t' | '\u{08}' | '\u{0c}' => 2,
        c if (c as u32) < 0x20 => 6,
        c => c.len_utf8(),
    }
}

pub fn handle_initialize(params: &Value) -> Value {
    let protocol_version = params
        .get("protocolVersion")
        .and_then(|v| v.as_str())
        .unwrap_or("2024-11-05");
    json!({
        "protocolVersion": protocol_version,
        "capabilities": {
            "tools": { "listChanged": true },
            "resources": { "listChanged": true }
        },
        "serverInfo": {
            "name": SERVER_NAME,
            "version": SERVER_VERSION
        }
    })
}

pub fn handle_tools_list() -> Value {
    json!({ "tools": CATALOG.tools })
}

pub fn handle_resources_list() -> Value {
    json!({ "resources": CATALOG.resources })
}

pub fn handle_resources_read(params: &Value) -> Result<Value, JsonRpcError> {
    let uri = params
        .get("uri")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    if uri == "sandbox://guide" {
        return Ok(CATALOG.guide_contents.clone());
    }
    Err(JsonRpcError {
        code: -32602,
        message: format!("Unknown resource URI: {uri}"),
        data: None,
    })
}

pub fn ok_response(id: Value, result: Value) -> JsonRpcResponse {
    JsonRpcResponse {
        jsonrpc: "2.0",
        id,
        result: Some(result),
        error: None,
    }
}

pub fn err_response(id: Value, code: i64, message: impl Into<String>) -> JsonRpcResponse {
    JsonRpcResponse {
        jsonrpc: "2.0",
        id,
        result: None,
        error: Some(JsonRpcError {
            code,
            message: message.into(),
            data: None,
        }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mirrors_text_into_structured_content_for_normal_payload() {
        let out = ToolCallOutput::ok(
            "✅ 成功 | 执行 12ms\n\n📤 stdout:\nOK",
            Some(json!({
                "ok": true,
                "exitCode": 0,
                "delivery": { "stdoutStats": { "rawBytes": 4, "lines": 1 } }
            })),
        );
        let res = out.into_mcp_result();
        assert_eq!(
            res["content"][0]["text"].as_str(),
            Some("✅ 成功 | 执行 12ms\n\n📤 stdout:\nOK")
        );
        assert_eq!(
            res["structuredContent"]["text"].as_str(),
            Some("✅ 成功 | 执行 12ms\n\n📤 stdout:\nOK")
        );
        assert_eq!(res["structuredContent"]["exitCode"], json!(0));
        assert_eq!(
            res["structuredContent"]["delivery"]["stdoutStats"]["rawBytes"],
            json!(4)
        );
    }

    #[test]
    fn transfers_text_to_structured_content_above_480kib_within_hard_limit() {
        let large_text = "A".repeat(520 * 1024);
        let out = ToolCallOutput::ok(large_text.clone(), Some(json!({ "ok": true })));
        let res = out.into_mcp_result_with_limit(1024 * 1024);
        assert_eq!(
            res["content"][0]["text"].as_str(),
            Some(STRUCTURED_TEXT_TRANSFER_NOTICE)
        );
        assert_eq!(
            res["structuredContent"]["text"].as_str(),
            Some(large_text.as_str())
        );
        assert!(res["structuredContent"].get("textTruncated").is_none());
        assert!(serde_json::to_string(&res).unwrap().len() <= 1024 * 1024);
    }

    #[test]
    fn truncates_utf8_safely_into_text_preview_above_hard_limit() {
        // 超过 64 KiB 硬上限的多字节中文文本，验证 UTF-8 字符边界安全且绝不静默丢原文或膨胀超限
        let head_mark = "开头标记";
        let tail_mark = "结尾标记";
        let huge_cn = format!("{head_mark}{}{tail_mark}", "中".repeat(30_000));
        let out = ToolCallOutput::ok(huge_cn.clone(), Some(json!({ "ok": true })));
        let res = out.into_mcp_result_with_limit(64 * 1024);
        assert_eq!(res["content"][0]["text"].as_str(), Some(huge_cn.as_str()));
        assert!(res["structuredContent"].get("text").is_none());
        assert_eq!(res["structuredContent"]["textTruncated"], json!(true));
        // 原文本身已超 64 KiB 时，剩余预算为 0，不再无界追加 16 KiB preview 导致雪上加霜
        assert!(res["structuredContent"].get("textPreview").is_none());
    }

    #[test]
    fn high_escape_ratio_28k_quotes_transfers_within_64k_hard_limit() {
        // 复现 Codex 反例：28,000 个双引号原始仅 28 KB，但 JSON 转义后 56 KB；
        // 精确计算实际编码开销后，单份转移至 structuredContent.text 完整保留原文且整帧 <= 65536 B
        let quotes_text = format!("✅ 成功\n\n📤 stdout:\n{}", "\"".repeat(28_000));
        let out = ToolCallOutput::ok(
            quotes_text.clone(),
            Some(json!({
                "ok": true,
                "exitCode": 0,
                "delivery": { "stdoutStats": { "rawBytes": 28000, "lines": 1 } }
            })),
        );
        let res = out.into_mcp_result_with_limit(65_536);
        let frame = ok_response(json!(1), res.clone());
        let frame_bytes = serde_json::to_string(&frame).unwrap().len();
        assert!(
            frame_bytes <= 65_536,
            "JSON-RPC frame {frame_bytes} exceeded 65536 hard limit"
        );
        assert_eq!(
            res["content"][0]["text"].as_str(),
            Some(STRUCTURED_TEXT_TRANSFER_NOTICE)
        );
        assert_eq!(
            res["structuredContent"]["text"].as_str(),
            Some(quotes_text.as_str())
        );
        assert!(res["structuredContent"].get("textTruncated").is_none());
    }

    #[test]
    fn preserves_existing_structured_text_or_preview_without_overwriting() {
        let out_text = ToolCallOutput::ok(
            "fallback content",
            Some(json!({ "ok": true, "text": "pre-existing structured text" })),
        );
        let res_text = out_text.into_mcp_result();
        assert_eq!(
            res_text["structuredContent"]["text"].as_str(),
            Some("pre-existing structured text")
        );

        let out_preview = ToolCallOutput::ok(
            "fallback content",
            Some(json!({
                "ok": true,
                "textTruncated": true,
                "textPreview": "pre-existing preview"
            })),
        );
        let res_preview = out_preview.into_mcp_result();
        assert!(res_preview["structuredContent"].get("text").is_none());
        assert_eq!(
            res_preview["structuredContent"]["textPreview"].as_str(),
            Some("pre-existing preview")
        );
    }

    #[test]
    fn omits_mirroring_when_structured_absent_or_opted_out() {
        let plain = ToolCallOutput::ok("plain output", None).into_mcp_result();
        assert_eq!(plain["content"][0]["text"].as_str(), Some("plain output"));
        assert!(plain.get("structuredContent").is_none());

        let opted_out = ToolCallOutput::ok("{\"ok\":true}", Some(json!({ "ok": true, "data": 1 })))
            .without_structured_text_mirror()
            .into_mcp_result();
        assert_eq!(opted_out["content"][0]["text"].as_str(), Some("{\"ok\":true}"));
        assert!(opted_out["structuredContent"].get("text").is_none());
        assert_eq!(opted_out["structuredContent"]["data"], json!(1));
    }

    #[test]
    fn business_error_mirrors_readable_markdown_into_structured_text() {
        let err = ToolCallOutput::business_error(
            "invalid_arguments",
            "缺少命令参数",
            false,
            Some("请提供 code 或 command"),
            None,
        )
        .into_mcp_result();
        assert!(err.get("isError").is_none());
        assert_eq!(err["structuredContent"]["ok"], json!(false));
        assert_eq!(
            err["structuredContent"]["error"]["code"],
            json!("invalid_arguments")
        );
        let sc_text = err["structuredContent"]["text"].as_str().unwrap_or("");
        assert!(sc_text.contains("缺少命令参数"));
        assert!(sc_text.contains("请提供 code 或 command"));
    }

    #[test]
    fn media_with_long_text_transfers_single_copy_to_preserve_media_budget() {
        use base64::Engine;
        let mut png = b"\x89PNG\r\n\x1a\n".to_vec();
        png.extend(vec![0u8; 18_000]);
        let b64 = base64::engine::general_purpose::STANDARD.encode(&png);
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR"));
        let origin = root.join("sample.png");
        let line = serde_json::to_vec(&vec![json!({
            "type": "image",
            "mimeType": "image/png",
            "data": b64,
            "origin": origin,
            "start": 0.0,
            "end": 0.0,
            "truncated": false,
            "source": "sample.png"
        })])
        .unwrap();
        let media = crate::media::Media::parse(&line, root);
        // 正文 24 KiB + 图片 base64 ~24 KiB，在 64 KiB 硬限下：
        // 若双份镜像正文将占 ~48 KiB 挤掉图片；单份转移后正文 ~24 KiB + 图片 ~24 KiB 可全部保全
        let text = "X".repeat(24 * 1024);
        let out = ToolCallOutput::ok(text.clone(), Some(json!({ "ok": true, "exitCode": 0 })))
            .with_media(media);
        let res = out.into_mcp_result_with_limit(64 * 1024);
        assert_eq!(res["structuredContent"]["mediaComplete"], json!(true));
        assert_eq!(res["content"].as_array().unwrap().len(), 2);
        assert_eq!(res["content"][1]["type"], json!("image"));
        let content0 = res["content"][0]["text"].as_str().unwrap();
        assert!(content0.starts_with(STRUCTURED_TEXT_TRANSFER_NOTICE));
        let sc_text = res["structuredContent"]["text"].as_str().unwrap();
        assert!(sc_text.starts_with(&text));
        assert!(sc_text.contains("媒体：画面 sample.png"));
    }

    #[test]
    fn media_warnings_with_critical_text_never_trigger_compact_wiping_output() {
        let media = crate::media::Media::rejected(
            "本次启用了媒体，但没有收到片段。请检查 emit 调用与命令结果。",
        );
        let text = format!("HEAD_KEEP_{}_TAIL_KEEP", "W".repeat(32_300));
        let out = ToolCallOutput::ok(text.clone(), Some(json!({ "ok": true, "exitCode": 0 })))
            .with_media(media);
        let res = out.into_mcp_result_with_limit(65_536);
        let sc_text = res["structuredContent"]["text"].as_str().unwrap();
        assert!(sc_text.contains("HEAD_KEEP_") && sc_text.contains("_TAIL_KEEP"));
        assert!(sc_text.contains("没有收到片段"));
        assert!(res["structuredContent"].get("textTruncated").is_none());
        assert!(serde_json::to_vec(&res).unwrap().len() <= 65_536);
    }

    #[test]
    fn four_long_cjk_images_with_critical_text_preserve_all_four_blocks() {
        use base64::Engine;
        let mut png = b"\x89PNG\r\n\x1a\n".to_vec();
        png.extend(vec![0u8; 4_200]);
        let b64 = base64::engine::general_purpose::STANDARD.encode(&png);
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR"));
        let long_name = format!("{}.png", "中文长文件名样本".repeat(12));
        let origin = root.join(&long_name);
        let mut raw = Vec::new();
        for _ in 0..4 {
            let line = serde_json::to_vec(&vec![json!({
                "type": "image",
                "mimeType": "image/png",
                "data": b64,
                "origin": origin,
                "start": 0.0,
                "end": 0.0,
                "truncated": false,
                "source": long_name
            })])
            .unwrap();
            raw.extend_from_slice(&line);
            raw.push(b'\n');
        }
        let media = crate::media::Media::parse(&raw, root);
        let text = "C".repeat(18_300);
        let out = ToolCallOutput::ok(text.clone(), Some(json!({ "ok": true, "exitCode": 0 })))
            .with_media(media);
        let res = out.into_mcp_result_with_limit(65_536);
        assert_eq!(res["structuredContent"]["mediaComplete"], json!(true));
        let imgs = res["content"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|b| b["type"] == "image")
            .count();
        assert_eq!(imgs, 4, "all 4 long-CJK images must be preserved");
        assert!(serde_json::to_vec(&res).unwrap().len() <= 65_536);
    }

    #[test]
    fn media_warning_with_huge_text_preserves_bounded_head_tail_without_compact_wiping() {
        let media = crate::media::Media::rejected(
            "本次启用了媒体，但没有收到片段。请检查 emit 调用与命令结果。",
        );
        let huge = format!("HEAD_KEEP_{}_TAIL_KEEP", "汉".repeat(25_000));
        let out = ToolCallOutput::ok(huge, Some(json!({ "ok": true, "exitCode": 0 })))
            .with_media(media);
        let res = out.into_mcp_result_with_limit(65_536);
        let text = res["content"][0]["text"].as_str().unwrap();
        assert!(text.contains("HEAD_KEEP_") && text.contains("_TAIL_KEEP"), "head/tail wiped: {text}");
        assert!(text.contains("没有收到片段"), "media warning lost: {text}");
        assert_eq!(res["structuredContent"]["textTruncated"], json!(true));
        assert!(serde_json::to_vec(&res).unwrap().len() <= 65_536);
    }

    #[test]
    fn short_text_with_large_media_keeps_original_content_instead_of_longer_notice() {
        use base64::Engine;
        let mut png = b"\x89PNG\r\n\x1a\n".to_vec();
        png.extend(vec![0u8; 46_000]);
        let b64 = base64::engine::general_purpose::STANDARD.encode(&png);
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR"));
        let line = serde_json::to_vec(&vec![json!({
            "type": "image",
            "mimeType": "image/png",
            "data": b64,
            "origin": root.join("big.png"),
            "start": 0.0,
            "end": 0.0,
            "truncated": false,
            "source": "big.png"
        })])
        .unwrap();
        let media = crate::media::Media::parse(&line, root);
        let short = "✅ 成功 | 执行 12ms";
        let out = ToolCallOutput::ok(short, Some(json!({ "ok": true, "exitCode": 0 })))
            .with_media(media);
        let res = out.into_mcp_result_with_limit(65_536);
        let text = res["content"][0]["text"].as_str().unwrap();
        assert!(
            text.starts_with(short),
            "short text must not be replaced by longer transfer notice: {text}"
        );
        assert!(serde_json::to_vec(&res).unwrap().len() <= 65_536);
    }
}
