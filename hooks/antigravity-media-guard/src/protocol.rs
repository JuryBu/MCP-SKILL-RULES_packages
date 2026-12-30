use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::path::Path;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HookInput {
    #[serde(default, alias = "hook_event_name")]
    pub hook_event_name: Option<String>,
    #[serde(default, alias = "tool_call")]
    pub tool_call: Option<ToolCall>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolCall {
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub args: Map<String, Value>,
}

#[derive(Debug, Serialize)]
pub struct PreToolOutput {
    pub decision: &'static str,
    pub overwrite: Map<String, Value>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MediaKind {
    Audio,
    Image,
    Video,
}

impl ToolCall {
    pub fn is_read_file(&self) -> bool {
        matches!(
            self.name.to_ascii_lowercase().as_str(),
            "read_file" | "view_file"
        )
    }

    pub fn is_view_file(&self) -> bool {
        self.name.eq_ignore_ascii_case("view_file")
    }

    pub fn path_key_and_value(&self) -> Option<(String, &str)> {
        if let Some(s) = self.args.get("Path").and_then(|v| v.as_str()) {
            return Some(("Path".to_string(), s));
        }
        if let Some(s) = self.args.get("path").and_then(|v| v.as_str()) {
            return Some(("path".to_string(), s));
        }
        for (k, v) in &self.args {
            if k.eq_ignore_ascii_case("path") {
                if let Some(s) = v.as_str() {
                    return Some((k.clone(), s));
                }
            }
        }
        None
    }
}

pub fn find_key_ci<'a>(map: &'a Map<String, Value>, target: &str) -> Option<(&'a str, &'a Value)> {
    if let Some((k, v)) = map.get_key_value(target) {
        return Some((k.as_str(), v));
    }
    for (k, v) in map {
        if k.eq_ignore_ascii_case(target) {
            return Some((k.as_str(), v));
        }
    }
    None
}

pub fn classify_extension(path: &Path) -> Option<MediaKind> {
    let ext = path.extension()?.to_str()?.to_ascii_lowercase();
    match ext.as_str() {
        "wav" | "flac" | "aiff" | "aif" | "mp3" | "m4a" | "aac" | "ogg" | "opus" => {
            Some(MediaKind::Audio)
        }
        "png" | "jpg" | "jpeg" | "bmp" | "tif" | "tiff" => Some(MediaKind::Image),
        "mp4" | "webm" | "mov" | "mkv" => Some(MediaKind::Video),
        _ => None,
    }
}

pub fn is_lossy_audio_ext(path: &Path) -> bool {
    matches!(
        path.extension()
            .and_then(|e| e.to_str())
            .map(|e| e.to_ascii_lowercase())
            .as_deref(),
        Some("mp3" | "m4a" | "aac" | "ogg" | "opus")
    )
}

pub fn is_jpeg_ext(path: &Path) -> bool {
    matches!(
        path.extension()
            .and_then(|e| e.to_str())
            .map(|e| e.to_ascii_lowercase())
            .as_deref(),
        Some("jpg" | "jpeg")
    )
}

pub fn needs_image_animation_probe(path: &Path) -> bool {
    matches!(
        path.extension()
            .and_then(|e| e.to_str())
            .map(|e| e.to_ascii_lowercase())
            .as_deref(),
        Some("png" | "tif" | "tiff")
    )
}

/// Forward-compatible overwrite builder:
/// - Starts from `orig_args.clone()` so every top-level field (present or future) is preserved intact.
/// - Only updates the existing nested options map (e.g. `AudioOptions` / `VideoOptions`) when the caller
///   explicitly passed it (never injects new options into `view_file` or option-less `read_file` calls).
/// - Preserves original key casing and any unknown future fields inside the options object.
pub fn build_overwrite(
    path_key: &str,
    new_path: &Path,
    orig_args: &Map<String, Value>,
    existing_options_key: Option<&str>,
    new_start_end_ms: Option<(u64, u64)>,
) -> PreToolOutput {
    let mut ow = orig_args.clone();
    ow.insert(
        path_key.to_string(),
        Value::String(new_path.to_string_lossy().into_owned()),
    );

    if let (Some(opt_key), Some((start_ms, end_ms))) = (existing_options_key, new_start_end_ms) {
        if let Some(orig_opt) = orig_args.get(opt_key).and_then(|v| v.as_object()) {
            let mut opt_map = orig_opt.clone();
            let start_key = find_key_ci(&opt_map, "StartTime")
                .map(|(k, _)| k.to_string())
                .unwrap_or_else(|| "StartTime".to_string());
            let end_key = find_key_ci(&opt_map, "EndTime")
                .map(|(k, _)| k.to_string())
                .unwrap_or_else(|| "EndTime".to_string());
            opt_map.insert(start_key, Value::from(start_ms));
            opt_map.insert(end_key, Value::from(end_ms));
            ow.insert(opt_key.to_string(), Value::Object(opt_map));
        }
    }

    PreToolOutput {
        decision: "allow",
        overwrite: ow,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn classify_skips_text_and_pdf_and_webp() {
        assert_eq!(classify_extension(Path::new("a.rs")), None);
        assert_eq!(classify_extension(Path::new("doc.pdf")), None);
        assert_eq!(classify_extension(Path::new("img.webp")), None);
        assert_eq!(classify_extension(Path::new("a.WAV")), Some(MediaKind::Audio));
        assert_eq!(classify_extension(Path::new("a.Png")), Some(MediaKind::Image));
        assert_eq!(classify_extension(Path::new("a.mp4")), Some(MediaKind::Video));
    }

    #[test]
    fn overwrite_preserves_top_level_and_nested_unknown_fields() {
        let mut args = Map::new();
        args.insert("Path".to_string(), json!("D:\\orig.wav"));
        args.insert("FutureTopLevel".to_string(), json!("keep_me"));
        args.insert(
            "audioOptions".to_string(),
            json!({
                "startTime": 15000,
                "endTime": 30000,
                "FutureChannelMode": "stereo_hd",
                "FutureFlag": true
            }),
        );
        let out = build_overwrite(
            "Path",
            Path::new("C:\\cache\\slice.mp3"),
            &args,
            Some("audioOptions"),
            Some((0, 15000)),
        );
        assert_eq!(out.overwrite.get("FutureTopLevel").unwrap().as_str(), Some("keep_me"));
        let ao = out.overwrite.get("audioOptions").unwrap().as_object().unwrap();
        assert_eq!(ao.get("startTime").unwrap().as_u64(), Some(0));
        assert_eq!(ao.get("endTime").unwrap().as_u64(), Some(15000));
        assert!(ao.get("StartTime").is_none());
        assert_eq!(ao.get("FutureChannelMode").unwrap().as_str(), Some("stereo_hd"));
        assert_eq!(ao.get("FutureFlag").unwrap().as_bool(), Some(true));
    }

    #[test]
    fn overwrite_never_injects_absent_options() {
        let mut args = Map::new();
        args.insert("Path".to_string(), json!("D:\\orig.wav"));
        let out = build_overwrite("Path", Path::new("C:\\cache\\slice.mp3"), &args, None, None);
        assert!(out.overwrite.get("AudioOptions").is_none());
        assert!(out.overwrite.get("VideoOptions").is_none());
        assert_eq!(out.overwrite.get("Path").unwrap().as_str(), Some("C:\\cache\\slice.mp3"));
    }
}
