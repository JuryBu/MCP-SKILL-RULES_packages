use super::MAX_BLOCKS;
use base64::Engine;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Preview {
    #[serde(rename = "type")]
    kind: String,
    mime_type: String,
    #[serde(skip_serializing)]
    data: String,
    #[serde(skip_serializing)]
    origin: std::path::PathBuf,
    start: f64,
    end: f64,
    truncated: bool,
    source: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    note: Option<String>,
    #[serde(default, skip_serializing)]
    static_image: bool,
    #[serde(skip_deserializing, skip_serializing_if = "Option::is_none")]
    task_index: Option<usize>,
}

fn has_static_image_ext(source: &str) -> bool {
    let lower = source.to_ascii_lowercase();
    lower.ends_with(".png")
        || lower.ends_with(".jpg")
        || lower.ends_with(".jpeg")
        || lower.ends_with(".webp")
}

impl Preview {
    fn valid(&self) -> bool {
        if !(0.0..=86400.0).contains(&self.start)
            || !(self.start..=86400.1).contains(&self.end)
            || self.end - self.start > 10.1
            || self.source.len() > 512
            || self.source.chars().any(char::is_control)
            || self.note.as_ref().is_some_and(|s| s.len() > 512 || s.chars().any(char::is_control))
        {
            return false;
        }
        let Ok(bytes) = base64::engine::general_purpose::STANDARD.decode(&self.data) else {
            return false;
        };
        match (self.kind.as_str(), self.mime_type.as_str()) {
            ("image", "image/png") => bytes.starts_with(b"\x89PNG\r\n\x1a\n"),
            ("image", "image/jpeg") => bytes.starts_with(&[0xff, 0xd8, 0xff]) && bytes.ends_with(&[0xff, 0xd9]),
            ("audio", "audio/wav") => bytes.len() >= 44 && bytes.len() <= 325_000
                && bytes.starts_with(b"RIFF") && &bytes[8..12] == b"WAVE",
            _ => false,
        }
    }

    fn summary(&self) -> String {
        let task = self.task_index.map(|index| format!("#{index} ")).unwrap_or_default();
        let is_static_image = self.kind == "image"
            && self.start == 0.0
            && self.end == 0.0
            && (self.static_image || has_static_image_ext(&self.source));
        let kind = if self.kind == "audio" { "音频" } else { "画面" };
        let time = if is_static_image {
            String::new()
        } else if self.start == self.end {
            format!(" {:.3}s", self.start)
        } else if self.kind == "audio" {
            let dur = self.end - self.start;
            if dur < 0.01 {
                format!(" {:.3}–{:.3}s（共 {:.3}s）", self.start, self.end, dur)
            } else {
                format!(" {:.3}–{:.3}s（共 {:.2}s）", self.start, self.end, dur)
            }
        } else {
            format!(" {:.3}–{:.3}s", self.start, self.end)
        };
        let suffix = if self.truncated { "（已截短）" } else { "" };
        let note = self.note.as_deref().unwrap_or("");
        format!("{task}{kind} {}{time}{suffix} {note}", self.source).trim_end().to_string()
    }
}

#[derive(Clone, Debug, Default)]
pub struct Media {
    groups: Vec<Vec<Preview>>,
    warnings: Vec<String>,
}

impl Media {
    pub fn rejected(message: &str) -> Self {
        Self { groups: vec![], warnings: vec![message.into()] }
    }

    pub fn parse(bytes: &[u8], root: &std::path::Path) -> Self {
        let mut result = Self::default();
        let mut count = 0;
        for line in bytes.split(|byte| *byte == b'\n').filter(|line| !line.is_empty()) {
            if line == b"!" {
                if result.warnings.is_empty() {
                    result.warnings.push("部分媒体未能生成，请核对源文件、时间范围和大小限制。".into());
                }
                continue;
            }
            let valid = serde_json::from_slice::<Vec<Preview>>(line).ok()
                .filter(|items| !items.is_empty() && items.len() <= 5 && items.iter().all(|item| {
                    item.origin.starts_with(root)
                        && !item.origin.components().any(|part| part == std::path::Component::ParentDir)
                        && item.valid()
                }));
            let Some(items) = valid else {
                result.warnings.push("媒体记录不完整或格式不支持，已忽略该组。".into());
                break;
            };
            count += items.len();
            if count > MAX_BLOCKS {
                result.warnings.push("媒体数量达到上限，请减少帧数或分次返回。".into());
                break;
            }
            result.groups.push(items);
        }
        if result.groups.is_empty() && result.warnings.is_empty() {
            return Self::rejected("本次启用了媒体，但没有收到片段。请检查 emit 调用与命令结果。");
        }
        result
    }

    pub fn extend_task(&mut self, mut other: Self, index: usize) {
        for item in other.groups.iter_mut().flatten() {
            item.task_index = Some(index);
        }
        self.groups.extend(other.groups);
        self.warnings.extend(other.warnings.into_iter().map(|message| format!("#{index} {message}")));
    }

    pub fn text_budget(&self, limit: usize) -> usize {
        let payload = self.groups.iter().flatten().map(|item| item.data.len() + 1024).sum::<usize>();
        limit.saturating_sub(payload.min(limit * 3 / 4))
    }

    pub fn has_attachment(&self) -> bool {
        !self.groups.is_empty() || !self.warnings.is_empty()
    }

    /// 精确计算 `attach()` 在最坏情况下追加的最小必备开销（warnings/omitted 摘要两份 + 元数据键 + 护栏），
    /// 确保无论媒体块是否被省略，附加提示都绝不冲破 `hard_limit - 512` 触发 `compact()` 抹毁正文。
    pub fn min_attach_overhead_bytes(&self) -> usize {
        if !self.has_attachment() {
            return 0;
        }
        let mut labels: Vec<String> = self.warnings.iter().take(3).cloned().collect();
        if !self.groups.is_empty() {
            labels.push("受响应字节或数量限制，未返回 12 个媒体块。请缩短时间、减少帧数或分开读取。".into());
        }
        let note = format!("\n\n媒体：{}", labels.join("\n"));
        let note_encoded = serde_json::to_string(&note).map(|s| s.len()).unwrap_or(note.len());
        // note 追加到 content[0].text 与 structuredContent.text 共 2 份 + media/mediaComplete 键 + 768B 护栏（覆盖 512B compact 阈值）
        note_encoded.saturating_mul(2).saturating_add(960)
    }

    /// 精确计算 `attach()` 保留全部媒体组与提示所需的总预算（与 `attach()` 内 `size` 同口径，含 2048B 留白），
    /// 供 `mcp.rs` 决定是否主动降单份转移以保住完整正文与全部媒体块。
    pub fn estimated_wire_bytes(&self) -> usize {
        if !self.has_attachment() {
            return 0;
        }
        let mut total = self.min_attach_overhead_bytes();
        let mut content_idx = 1usize;
        for group in &self.groups {
            for item in group {
                let mut info = json!(item);
                if item.end > item.start {
                    let dur = ((item.end - item.start) * 1000.0).round() / 1000.0;
                    info["durationSeconds"] = json!(dur);
                }
                info["contentIndex"] = json!(content_idx);
                content_idx += 1;
                let line = item.summary();
                let block = json!({"type": item.kind, "mimeType": item.mime_type, "data": item.data});
                let item_cost = cost(&info)
                    .saturating_add(cost(&block))
                    .saturating_add(cost(&json!(&line)).saturating_mul(2))
                    .saturating_add(24);
                total = total.saturating_add(item_cost);
            }
        }
        // 与 attach() 中 remaining = hard_limit.saturating_sub(cost(&base) + 2048) 对齐留足 2048B
        total.saturating_add(2048)
    }
}

fn cost(value: &Value) -> usize {
    serde_json::to_vec(value).map(|bytes| bytes.len()).unwrap_or(usize::MAX)
}

pub fn attach(mut base: Value, media: Media, hard_limit: usize) -> Value {
    if media.groups.is_empty() && media.warnings.is_empty() {
        return base;
    }
    let mut remaining = hard_limit.saturating_sub(cost(&base) + 2048);
    let mut metadata = Vec::new();
    let mut labels = Vec::new();
    let mut omitted = 0;
    let Some(content) = base["content"].as_array_mut() else {
        return base;
    };
    for group in media.groups {
        let mut blocks = Vec::new();
        let mut summary = Vec::new();
        let mut descriptors = Vec::new();
        let mut size = 0usize;
        for item in group {
            let mut info = json!(&item);
            if item.end > item.start {
                let dur = ((item.end - item.start) * 1000.0).round() / 1000.0;
                info["durationSeconds"] = json!(dur);
            }
            info["contentIndex"] = json!(content.len() + blocks.len());
            let line = item.summary();
            let block = json!({"type":item.kind,"mimeType":item.mime_type,"data":item.data});
            size += cost(&info) + cost(&block) + 2 * cost(&json!(&line)) + 12;
            descriptors.push(info);
            blocks.push(block);
            summary.push(line);
        }
        if size > remaining || metadata.len() + descriptors.len() > MAX_BLOCKS {
            omitted += descriptors.len();
            continue;
        }
        remaining -= size;
        metadata.extend(descriptors);
        labels.extend(summary);
        content.extend(blocks);
    }
    let complete = media.warnings.is_empty() && omitted == 0;
    if omitted != 0 {
        labels.push(format!("受响应字节或数量限制，未返回 {omitted} 个媒体块。请缩短时间、减少帧数或分开读取。"));
    }
    labels.extend(media.warnings.into_iter().take(3));
    let note = format!("\n\n媒体：{}", labels.join("\n"));
    if let Some(text) = content[0]["text"].as_str() {
        content[0]["text"] = json!(format!("{text}{note}"));
    }
    let structured = &mut base["structuredContent"];
    structured["media"] = Value::Array(metadata);
    structured["mediaComplete"] = json!(complete);
    if let Some(text) = structured["text"].as_str() {
        structured["text"] = json!(format!("{text}{note}"));
    }
    if cost(&base) <= hard_limit.saturating_sub(512) {
        return base;
    }
    compact(base, hard_limit)
}

fn compact(mut base: Value, limit: usize) -> Value {
    let message = "本次结果超出响应上限，媒体未返回。请核对原命令状态，勿自动重跑；可改用更短片段。";
    base["content"] = json!([{"type":"text","text":message}]);
    let structured = &mut base["structuredContent"];
    structured["media"] = json!([]);
    structured["mediaComplete"] = json!(false);
    structured["textTruncated"] = json!(true);
    structured["text"] = json!(message);
    if cost(&base) > limit.saturating_sub(512) {
        if let Some(tasks) = base["structuredContent"]["tasks"].as_array_mut() {
            for task in tasks {
                if let Some(fields) = task.as_object_mut() {
                    fields.retain(|key, _| matches!(key.as_str(),
                        "ok" | "index" | "exitCode" | "commandStarted" | "mayHaveStarted" | "errorType" | "artifact"));
                    if let Some(id) = fields.get("artifact").and_then(|artifact| artifact.get("artifactId")).cloned() {
                        fields.insert("artifact".into(), json!({"artifactId":id}));
                    }
                }
            }
        }
    }
    if cost(&base) > limit.saturating_sub(512) {
        let status = &base["structuredContent"];
        let may_have_started = status
            .get("mayHaveStarted")
            .cloned()
            .unwrap_or_else(|| status["commandStarted"].clone());
        return json!({
            "content": [{"type":"text","text":message}],
            "structuredContent": {
                "ok":status["ok"], "exitCode":status["exitCode"],
                "mayHaveStarted":may_have_started, "commandStarted":status["commandStarted"],
                "tasks":status["tasks"], "media":[], "mediaComplete":false, "textTruncated":true,
                "text":message, "artifactId":status["artifact"]["artifactId"],
                "errorType":status["errorType"], "error": {"code":"response_too_large","message":message,"retryable":false}
            }
        });
    }
    base
}

pub fn extend_catalog(tools: &mut [Value], guide: &mut Value) {
    let flag = json!({
        "type": "boolean",
        "description": "显式返回 cwd 中本机媒体。Python: import sandbox; sandbox.emit_image('a.png'); sandbox.emit_audio('b.wav',start=0,end=3); sandbox.emit_video('c.mp4',start=0,end=3,frames=3)。Node: sandbox.emitAudio('b.wav',{start:0,end:3})。旧入口可在代码首行写 # sandbox:media 或 // sandbox:media。仅在可将片段交给当前模型时开启。"
    });
    for tool in tools {
        match tool["name"].as_str() {
            Some("sandbox_exec") => tool["inputSchema"]["properties"]["media"] = flag.clone(),
            Some("sandbox_batch") => tool["inputSchema"]["properties"]["tasks"]["items"]["properties"]["media"] = flag.clone(),
            _ => continue,
        }
    }
    if let Some(text) = guide["contents"][0]["text"].as_str() {
        let version = format!("v{}", crate::config::SERVER_VERSION);
        let updated = if text.contains("v2.0.0") {
            text.replacen("v2.0.0", &version, 1)
        } else if let Some(rest) = text.strip_prefix("# MCP Sandbox v") {
            if let Some(idx) = rest.find(' ') {
                format!("# MCP Sandbox {version}{}", &rest[idx..])
            } else {
                text.to_string()
            }
        } else {
            text.to_string()
        };
        let (title, section) = updated.split_once('\n').unwrap_or((&updated, ""));
        guide["contents"][0]["text"] = json!(format!("{title}\n{}\n{section}", include_str!("guide.md")));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn minimal_wav_b64() -> String {
        let mut wav = Vec::with_capacity(48);
        wav.extend_from_slice(b"RIFF");
        wav.extend_from_slice(&40u32.to_le_bytes());
        wav.extend_from_slice(b"WAVEfmt ");
        wav.extend_from_slice(&16u32.to_le_bytes());
        wav.extend_from_slice(&1u16.to_le_bytes());
        wav.extend_from_slice(&1u16.to_le_bytes());
        wav.extend_from_slice(&16_000u32.to_le_bytes());
        wav.extend_from_slice(&32_000u32.to_le_bytes());
        wav.extend_from_slice(&2u16.to_le_bytes());
        wav.extend_from_slice(&16u16.to_le_bytes());
        wav.extend_from_slice(b"data");
        wav.extend_from_slice(&4u32.to_le_bytes());
        wav.extend_from_slice(&[0u8; 4]);
        base64::engine::general_purpose::STANDARD.encode(&wav)
    }

    #[test]
    fn short_audio_summary_and_structured_media_expose_exact_duration() {
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR"));
        let line = serde_json::to_vec(&vec![json!({
            "type": "audio",
            "mimeType": "audio/wav",
            "data": minimal_wav_b64(),
            "origin": root.join("clip.wav"),
            "start": 0.65,
            "end": 1.35,
            "truncated": false,
            "source": "clip.wav"
        })])
        .unwrap();
        let media = Media::parse(&line, root);
        let base = json!({
            "content": [{ "type": "text", "text": "✅ 成功 | 执行 12ms" }],
            "structuredContent": { "ok": true, "exitCode": 0, "text": "✅ 成功 | 执行 12ms" }
        });
        let res = attach(base, media, 1024 * 1024);
        let text = res["content"][0]["text"].as_str().unwrap();
        assert!(
            text.contains("0.650–1.350s（共 0.70s）"),
            "missing duration in text: {text}"
        );
        let sc_text = res["structuredContent"]["text"].as_str().unwrap();
        assert!(sc_text.contains("0.650–1.350s（共 0.70s）"));
        assert_eq!(res["structuredContent"]["media"][0]["durationSeconds"], json!(0.7));
        assert_eq!(res["structuredContent"]["mediaComplete"], json!(true));
    }

    fn minimal_png_b64() -> String {
        let png: &[u8] = &[
            0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a,
            0x00, 0x00, 0x00, 0x0d, b'I', b'H', b'D', b'R',
            0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
            0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53, 0xde,
        ];
        base64::engine::general_purpose::STANDARD.encode(png)
    }

    #[test]
    fn static_image_summary_omits_zero_timestamp_while_keeping_structured_fields() {
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR"));
        let line = serde_json::to_vec(&vec![json!({
            "type": "image",
            "mimeType": "image/png",
            "data": minimal_png_b64(),
            "origin": root.join("shot.png"),
            "start": 0.0,
            "end": 0.0,
            "truncated": false,
            "source": "shot.png"
        })])
        .unwrap();
        let media = Media::parse(&line, root);
        let base = json!({
            "content": [{ "type": "text", "text": "✅ 成功 | 执行 10ms" }],
            "structuredContent": { "ok": true, "exitCode": 0, "text": "✅ 成功 | 执行 10ms" }
        });
        let res = attach(base, media, 1024 * 1024);
        let text = res["content"][0]["text"].as_str().unwrap();
        assert!(text.contains("画面 shot.png"), "expected static image label: {text}");
        assert!(!text.contains("0.000s"), "static image summary should omit 0.000s: {text}");
        assert_eq!(res["structuredContent"]["media"][0]["type"], json!("image"));
        assert_eq!(res["structuredContent"]["media"][0]["start"], json!(0.0));
        assert_eq!(res["structuredContent"]["media"][0]["end"], json!(0.0));
        assert_eq!(res["structuredContent"]["media"][0]["truncated"], json!(false));
    }

    #[test]
    fn video_frame_summary_retains_frame_label_and_timestamp() {
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR"));
        let line = serde_json::to_vec(&vec![json!({
            "type": "image",
            "mimeType": "image/png",
            "data": minimal_png_b64(),
            "origin": root.join("demo.mp4"),
            "start": 1.25,
            "end": 1.25,
            "truncated": false,
            "source": "demo.mp4"
        })])
        .unwrap();
        let media = Media::parse(&line, root);
        let base = json!({
            "content": [{ "type": "text", "text": "✅ 成功 | 执行 10ms" }],
            "structuredContent": { "ok": true, "exitCode": 0, "text": "✅ 成功 | 执行 10ms" }
        });
        let res = attach(base, media, 1024 * 1024);
        let text = res["content"][0]["text"].as_str().unwrap();
        assert!(text.contains("画面 demo.mp4 1.250s"), "video frame should keep timestamp: {text}");
    }

    #[test]
    fn video_zero_second_frame_still_retains_zero_timestamp() {
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR"));
        let line = serde_json::to_vec(&vec![json!({
            "type": "image",
            "mimeType": "image/png",
            "data": minimal_png_b64(),
            "origin": root.join("demo.mp4"),
            "start": 0.0,
            "end": 0.0,
            "truncated": false,
            "source": "demo.mp4"
        })])
        .unwrap();
        let media = Media::parse(&line, root);
        let base = json!({
            "content": [{ "type": "text", "text": "✅ 成功 | 执行 10ms" }],
            "structuredContent": { "ok": true, "exitCode": 0, "text": "✅ 成功 | 执行 10ms" }
        });
        let res = attach(base, media, 1024 * 1024);
        let text = res["content"][0]["text"].as_str().unwrap();
        assert!(
            text.contains("画面 demo.mp4 0.000s"),
            "video frame at t=0.0s must still show 0.000s: {text}"
        );
    }
}
