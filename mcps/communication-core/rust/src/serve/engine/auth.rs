//! Identity normalization, caller verification, NFKC alias keys, permission matrix,
//! and malformed UUID typo guard (`dev-v14` parity).

use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

use regex::Regex;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use crate::serve::config::{PrincipalConfig, ScopeConfig, ServiceConfig, TargetCapabilities, TargetConfig};
use crate::serve::engine::errors::EngineError;
use crate::serve::store::{identity_key, StoreIdentity};

pub fn sha256_hex(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

/// Safely truncate a UTF-8 string to at most `max_bytes` without ever slicing mid-codepoint.
pub fn safe_utf8_prefix(s: &str, max_bytes: usize) -> &str {
    if s.len() <= max_bytes {
        return s;
    }
    let mut end = max_bytes;
    while end > 0 && !s.is_char_boundary(end) {
        end -= 1;
    }
    &s[..end]
}

/// Reject sensitive credential/private file paths from being uploaded or relayed.
pub fn is_sensitive_path(path: &Path) -> bool {
    for comp in path.components() {
        let seg = comp.as_os_str().to_string_lossy().to_ascii_lowercase();
        if matches!(seg.as_str(), ".ssh" | ".gnupg" | ".aws" | ".kube") {
            return true;
        }
    }
    let Some(base) = path.file_name().map(|n| n.to_string_lossy().to_ascii_lowercase()) else {
        return true;
    };
    if base == ".env"
        || base.starts_with(".env.")
        || matches!(
            base.as_str(),
            "mcp_config.json"
                | "config.toml"
                | "auth.json"
                | "cookie.json"
                | "cookies.json"
                | "cookies.sqlite"
                | "cookies.db"
                | "id_rsa"
                | "id_rsa.pub"
                | "id_ed25519"
                | "id_ed25519.pub"
                | "id_ecdsa"
                | "id_ecdsa.pub"
        )
        || base.ends_with(".private.json")
        || base.ends_with(".local.md")
        || base.ends_with(".kdbx")
        || base.ends_with(".pem")
        || base.ends_with(".key")
        || base.ends_with(".p12")
        || base.ends_with(".pfx")
        || base.ends_with(".jks")
        || base.ends_with(".sqlite")
        || base.ends_with(".sqlite-wal")
        || base.ends_with(".sqlite-shm")
        || base.ends_with(".db")
    {
        return true;
    }
    false
}

/// Validate a local attachment path against allowed roots (canonicalized, non-UNC, regular non-empty file,
/// non-sensitive, bounded size).
pub fn validate_allowed_attachment_path(
    raw: &str,
    allowed_roots: &[String],
    max_bytes: u64,
) -> Result<(PathBuf, String, u64), EngineError> {
    if raw.trim().is_empty()
        || raw.len() > 1024
        || raw.trim() != raw
        || has_control_chars(raw)
        || raw.starts_with(r"\\")
        || raw.starts_with("//")
        || raw.starts_with(r"\/")
        || raw.starts_with(r"/\")
    {
        return Err(EngineError::invalid_input("附件路径格式无效"));
    }
    if allowed_roots.is_empty() {
        return Err(EngineError::forbidden("当前目标未配置允许发送附件的根目录"));
    }
    let candidate = Path::new(raw);
    if !candidate.is_absolute() {
        return Err(EngineError::invalid_input("附件必须是绝对路径"));
    }
    let canon = fs::canonicalize(candidate)
        .map_err(|_| EngineError::invalid_input("附件文件不存在或无法读取"))?;
    let canon_lower = canon.to_string_lossy().to_ascii_lowercase();
    if canon_lower.starts_with(r"\\?\unc\") {
        return Err(EngineError::forbidden("不允许使用网络共享路径作为附件"));
    }
    let within = allowed_roots.iter().any(|r| {
        fs::canonicalize(r)
            .ok()
            .is_some_and(|cr| canon.starts_with(&cr) && canon != cr)
    });
    if !within {
        return Err(EngineError::forbidden("附件路径不在允许读取的白名单目录内"));
    }
    if is_sensitive_path(&canon) {
        return Err(EngineError::forbidden("附件命中敏感凭据或私有配置保护规则，已禁止外发"));
    }
    let meta = fs::metadata(&canon)
        .map_err(|_| EngineError::invalid_input("无法读取附件元数据"))?;
    if !meta.is_file() || meta.len() == 0 || meta.len() > max_bytes {
        return Err(EngineError::invalid_input("附件必须是大小合规的非空常规文件"));
    }
    let name = canon
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .filter(|n| !n.is_empty() && n.len() <= 255)
        .ok_or_else(|| EngineError::invalid_input("附件文件名无效"))?;
    Ok((canon, name, meta.len()))
}

pub fn default_surface_for_host(host: &str) -> &'static str {
    match host {
        "antigravity" | "codex" | "windsurf" => "desktop",
        "catlink" => "bridge",
        _ => "desktop",
    }
}

pub fn has_control_chars(s: &str) -> bool {
    s.chars().any(|c| {
        let u = c as u32;
        u <= 0x1F || u == 0x7F
    })
}

/// Normalize display text with NFKC (native Windows `NormalizeString` + pure-Rust fallback) and Unicode lowercase.
pub fn nfkc_lower(raw: &str) -> String {
    let trimmed = raw.trim();
    #[cfg(windows)]
    {
        if let Some(norm) = win32_nfkc(trimmed) {
            return norm.to_lowercase();
        }
    }
    // Cross-platform fallback: fold fullwidth ASCII + ideographic space + lowercase
    trimmed
        .chars()
        .map(|c| match c as u32 {
            0x3000 => ' ',
            0xFF01..=0xFF5E => char::from_u32((c as u32) - 0xFEE0).unwrap_or(c),
            _ => c,
        })
        .collect::<String>()
        .to_lowercase()
}

#[cfg(windows)]
fn win32_nfkc(input: &str) -> Option<String> {
    if input.is_empty() {
        return Some(String::new());
    }
    #[link(name = "Normaliz")]
    extern "system" {
        fn NormalizeString(
            norm_form: i32,
            lp_src_string: *const u16,
            cw_src_length: i32,
            lp_dst_string: *mut u16,
            cw_dst_length: i32,
        ) -> i32;
    }
    const NORMALIZATION_KC: i32 = 5;
    let wide: Vec<u16> = input.encode_utf16().collect();
    let src_len = i32::try_from(wide.len()).ok()?;
    let est = unsafe {
        NormalizeString(
            NORMALIZATION_KC,
            wide.as_ptr(),
            src_len,
            std::ptr::null_mut(),
            0,
        )
    };
    if est <= 0 {
        return None;
    }
    let mut buf = vec![0u16; (est as usize).saturating_add(8)];
    let written = unsafe {
        NormalizeString(
            NORMALIZATION_KC,
            wide.as_ptr(),
            src_len,
            buf.as_mut_ptr(),
            i32::try_from(buf.len()).ok()?,
        )
    };
    if written <= 0 {
        return None;
    }
    buf.truncate(written as usize);
    String::from_utf16(&buf).ok()
}

/// `dev-v14` malformed UUID typo guard for `antigravity` / `codex` conversation IDs.
/// Rejects obvious 35/37-char or non-hex UUID typos while preserving non-UUID synthetic test IDs.
pub fn validate_conversation_id_for_host(host: &str, conversation_id: &str) -> Result<(), EngineError> {
    let trimmed = conversation_id.trim();
    if trimmed.is_empty() || trimmed.len() > 256 || trimmed != conversation_id || has_control_chars(trimmed) {
        return Err(EngineError::invalid_input("conversation_id 格式无效"));
    }
    if matches!(host, "antigravity" | "codex") {
        static VALID_UUID: OnceLock<Regex> = OnceLock::new();
        static UUID_LIKE_5PART: OnceLock<Regex> = OnceLock::new();
        let valid_re = VALID_UUID.get_or_init(|| {
            Regex::new(r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$").unwrap()
        });
        let looks_like_uuid = UUID_LIKE_5PART.get_or_init(|| {
            Regex::new(r"^[0-9a-zA-Z]{6,10}-[0-9a-zA-Z]{3,6}-[0-9a-zA-Z]{3,6}-[0-9a-zA-Z]{3,6}-[0-9a-zA-Z]{10,14}$").unwrap()
        });
        if looks_like_uuid.is_match(trimmed) && !valid_re.is_match(trimmed) {
            return Err(EngineError::invalid_input(format!(
                "目标 {host} 对话 ID「{trimmed}」疑似 UUID 拼写错误（标准应为 36 位 8-4-4-4-12 十六进制），请核对原对话 ID"
            )));
        }
    }
    Ok(())
}

pub fn parse_identity(val: &Value, default_machine_id: &str) -> Result<StoreIdentity, EngineError> {
    let obj = val
        .as_object()
        .ok_or_else(|| EngineError::invalid_input("身份对象格式无效"))?;
    let host = obj
        .get("host")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.len() <= 64 && !has_control_chars(s))
        .ok_or_else(|| EngineError::invalid_input("缺少有效的 host"))?
        .to_string();
    let conversation_id = obj
        .get("conversation_id")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty() && s.len() <= 256 && !has_control_chars(s))
        .ok_or_else(|| EngineError::invalid_input("缺少有效的 conversation_id"))?
        .to_string();
    let machine_id = obj
        .get("machine_id")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.len() <= 128 && !has_control_chars(s))
        .unwrap_or(default_machine_id)
        .to_string();
    let surface = obj
        .get("surface")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.len() <= 64 && !has_control_chars(s))
        .unwrap_or_else(|| default_surface_for_host(&host))
        .to_string();
    Ok(StoreIdentity {
        machine_id,
        host,
        surface,
        conversation_id,
    })
}

/// Authenticate & normalize caller identity against the principal's configured scope or bound identity.
/// Strictly honors the owner's "no over-verification on local shared host facades" rule:
/// when `principal.caller_scope` matches, any concrete caller within `(machine_id, host, surface)` is trusted directly.
pub fn resolve_caller_identity(
    principal: &PrincipalConfig,
    caller_val: Option<&Value>,
    local_machine_id: &str,
) -> Result<StoreIdentity, EngineError> {
    let raw = caller_val.ok_or_else(|| EngineError::invalid_input("缺少必填的 caller 身份"))?;
    let caller = parse_identity(raw, local_machine_id)?;
    if caller.conversation_id == "*" || caller.machine_id == "*" || caller.host == "*" {
        return Err(EngineError::invalid_input("caller 必须是具体的对话身份，不能使用通配符"));
    }

    if let Some(ref scope) = principal.caller_scope {
        if caller.machine_id != scope.machine_id
            || caller.host != scope.host
            || caller.surface != scope.surface
        {
            return Err(EngineError::new(
                "caller_mismatch",
                "来源对话超出当前连接授权的宿主范围",
            ));
        }
        return Ok(caller);
    }

    // Bound principal: must match exact configured identity (unless wildcard conversation_id)
    if caller.machine_id != principal.identity.machine_id
        || caller.host != principal.identity.host
        || caller.surface != principal.identity.surface
        || (principal.identity.conversation_id != "*"
            && caller.conversation_id != principal.identity.conversation_id)
    {
        return Err(EngineError::new(
            "caller_mismatch",
            "来源对话与当前连接授权不一致",
        ));
    }
    Ok(caller)
}

pub fn scope_matches(scope: &ScopeConfig, target: &StoreIdentity) -> bool {
    (scope.machine_id == "*" || scope.machine_id == target.machine_id)
        && (scope.host == "*" || scope.host == target.host)
        && (scope.surface == "*" || scope.surface == target.surface)
}

pub fn is_local_shared_host_principal(principal: &PrincipalConfig, local_machine_id: &str) -> bool {
    principal.caller_scope.as_ref().is_some_and(|scope| {
        scope.machine_id == local_machine_id
            && matches!(scope.host.as_str(), "antigravity" | "codex" | "windsurf")
    })
}

pub fn principal_allows_target(
    principal: &PrincipalConfig,
    binding_id: Option<&str>,
    target: &StoreIdentity,
) -> bool {
    if let Some(bid) = binding_id {
        if principal.allowed_targets.iter().any(|allowed| allowed == bid) {
            return true;
        }
    }
    if let Ok(tkey) = identity_key(target) {
        if principal.allowed_targets.iter().any(|allowed| allowed == &tkey) {
            return true;
        }
    }
    principal
        .allowed_target_scopes
        .iter()
        .any(|scope| scope_matches(scope, target))
}

pub fn principal_allows_origin_kind(principal: &PrincipalConfig, kind: &str) -> bool {
    if principal.origin_kinds.is_empty() {
        return kind == "agent_message";
    }
    principal.origin_kinds.iter().any(|k| k == kind)
}

/// Resolved delivery target with binding metadata and adapter assignment.
#[derive(Debug, Clone)]
pub struct ResolvedTarget {
    pub identity: StoreIdentity,
    pub target_key: String,
    pub binding_id: String,
    pub binding_generation: i64,
    pub adapter_id: String,
    pub capabilities: TargetCapabilities,
    pub evidence: String,
    pub is_remote: bool,
}

impl ResolvedTarget {
    pub fn to_snapshot_json(&self) -> Value {
        json!({
            "machine_id": self.identity.machine_id,
            "host": self.identity.host,
            "surface": self.identity.surface,
            "conversation_id": self.identity.conversation_id,
            "binding_id": self.binding_id,
            "binding_generation": self.binding_generation,
            "adapter_id": self.adapter_id,
            "capabilities": {
                "next_model_boundary": self.capabilities.next_model_boundary,
                "when_idle": self.capabilities.when_idle,
            },
            "evidence": self.evidence,
        })
    }

    pub fn to_target_json(&self) -> Value {
        json!({
            "machine_id": self.identity.machine_id,
            "host": self.identity.host,
            "surface": self.identity.surface,
            "conversation_id": self.identity.conversation_id,
            "binding_id": self.binding_id,
            "binding_generation": self.binding_generation,
        })
    }
}

pub fn find_static_target_by_binding<'a>(
    cfg: &'a ServiceConfig,
    binding_id: &str,
) -> Option<&'a TargetConfig> {
    cfg.targets.iter().find(|t| t.binding_id == binding_id)
}

pub fn find_static_target_by_identity<'a>(
    cfg: &'a ServiceConfig,
    id: &StoreIdentity,
) -> Option<&'a TargetConfig> {
    cfg.targets.iter().find(|t| {
        t.machine_id == id.machine_id
            && t.host == id.host
            && t.surface == id.surface
            && t.conversation_id == id.conversation_id
    })
}

pub fn dynamic_binding_id(id: &StoreIdentity) -> String {
    let key = identity_key(id).unwrap_or_default();
    format!("dyn-{}", &sha256_hex(key.as_bytes())[..16])
}

pub fn collect_allowed_host_scopes<'a>(principal: &'a PrincipalConfig) -> HashSet<(&'a str, &'a str, &'a str)> {
    principal
        .allowed_host_lists
        .iter()
        .map(|s| (s.machine_id.as_str(), s.host.as_str(), s.surface.as_str()))
        .collect()
}

pub fn principal_allows_host_list(
    principal: &PrincipalConfig,
    machine_id: &str,
    host: &str,
    surface: &str,
) -> bool {
    principal.allowed_host_lists.iter().any(|s| {
        (s.machine_id == "*" || s.machine_id == machine_id)
            && (s.host == "*" || s.host == host)
            && (s.surface == "*" || s.surface == surface)
    })
}

pub fn principal_allows_host_snapshot(
    principal: &PrincipalConfig,
    caller: &StoreIdentity,
    target: &StoreIdentity,
) -> bool {
    principal.allowed_host_snapshots.iter().any(|s| {
        let target_ok = (s.machine_id == "*" || s.machine_id == target.machine_id)
            && (s.host == "*" || s.host == target.host)
            && (s.surface == "*" || s.surface == target.surface)
            && match s.conversation_id.as_deref() {
                None | Some("*") => true,
                Some(cid) => cid == target.conversation_id,
            };
        let caller_ok = match s.caller {
            None => true,
            Some(ref c) => {
                (c.machine_id == "*" || c.machine_id == caller.machine_id)
                    && (c.host == "*" || c.host == caller.host)
                    && (c.surface == "*" || c.surface == caller.surface)
                    && (c.conversation_id == "*" || c.conversation_id == caller.conversation_id)
            }
        };
        target_ok && caller_ok
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn guards_malformed_uuids_and_normalizes_nfkc() {
        assert!(validate_conversation_id_for_host(
            "antigravity",
            "11111111-2222-3333-4444-555555555555"
        )
        .is_ok());
        // 37-char typo UUID must be rejected
        assert!(validate_conversation_id_for_host(
            "antigravity",
            "11111111-2222-3333-4444-5555555555550"
        )
        .is_err());
        // Non-hex typo UUID must be rejected
        assert!(validate_conversation_id_for_host(
            "codex",
            "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeezz"
        )
        .is_err());
        // Short synthetic test IDs remain valid
        assert!(validate_conversation_id_for_host("antigravity", "conv-1").is_ok());

        assert_eq!(nfkc_lower("  ＡＢＣ　测试 "), "abc 测试");
        // UTF-8 safe prefix must never panic on multibyte Chinese strings
        let cn = "a中中中中中中中中中中中中中中中中中中中中中中中中中中中中中中中中";
        assert!(safe_utf8_prefix(cn, 96).len() <= 96);
    }
}
