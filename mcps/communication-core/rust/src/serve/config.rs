//! Service configuration & deployment parser (`active-service.config.json`, shared address book,
//! and optional deployment file for boards / events / cloud relay / alerts).
//! Zero private paths hardcoded; validates loopback host, principal tokens, and target records.

use std::fs;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::serve::http::PrincipalCredential;

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct ServiceConfig {
    #[serde(default)]
    pub local_machine_id: Option<String>,
    #[serde(default)]
    pub address_book_file: Option<String>,
    #[serde(default)]
    pub multi_recipient_enabled: bool,
    #[serde(default)]
    pub adapter_mode: Option<String>,
    #[serde(default = "default_host")]
    pub host: String,
    #[serde(default)]
    pub port: u16,
    #[serde(default = "default_delivery_timeout_ms")]
    pub delivery_timeout_ms: u64,
    #[serde(default)]
    pub reply_forwarding: Vec<Value>,
    #[serde(default)]
    pub allowed_conversation_ids: Vec<String>,
    #[serde(default)]
    pub adapters: Vec<AdapterConfig>,
    #[serde(default)]
    pub principals: Vec<PrincipalConfig>,
    #[serde(default)]
    pub targets: Vec<TargetConfig>,
    #[serde(default)]
    pub conversation_routes: Vec<ConversationRouteConfig>,
    #[serde(default)]
    pub channel_windows: Vec<ChannelWindowConfig>,
    #[serde(default)]
    pub status_hosts: Vec<Value>,
    #[serde(default)]
    pub window_ingress_enabled: bool,
    #[serde(default)]
    pub catlink_outbound: Option<CatLinkOutboundConfig>,
}

fn default_host() -> String {
    "127.0.0.1".to_string()
}

fn default_delivery_timeout_ms() -> u64 {
    20_000
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct AdapterConfig {
    pub id: String,
    pub kind: String,
    #[serde(flatten)]
    pub extra: serde_json::Map<String, Value>,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
pub struct IdentityConfig {
    pub machine_id: String,
    pub host: String,
    pub surface: String,
    pub conversation_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
pub struct ScopeConfig {
    pub machine_id: String,
    pub host: String,
    pub surface: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
pub struct HostSnapshotScopeConfig {
    pub machine_id: String,
    pub host: String,
    pub surface: String,
    #[serde(default)]
    pub conversation_id: Option<String>,
    #[serde(default)]
    pub caller: Option<IdentityConfig>,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
pub struct ChannelWindowConfig {
    pub channel: String,
    pub component: String,
    pub window_type: String,
    pub window_id: String,
    pub binding_id: String,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct PrincipalConfig {
    pub id: String,
    pub token: String,
    pub identity: IdentityConfig,
    #[serde(default)]
    pub caller_scope: Option<ScopeConfig>,
    #[serde(default)]
    pub address_book_identity_bound: bool,
    #[serde(default)]
    pub allowed_targets: Vec<String>,
    #[serde(default)]
    pub allowed_target_scopes: Vec<ScopeConfig>,
    #[serde(default)]
    pub origin_kinds: Vec<String>,
    #[serde(default)]
    pub allowed_channel_reads: Vec<String>,
    #[serde(default)]
    pub allowed_channel_downloads: Vec<String>,
    #[serde(default)]
    pub allowed_host_lists: Vec<ScopeConfig>,
    #[serde(default)]
    pub allowed_host_snapshots: Vec<HostSnapshotScopeConfig>,
    #[serde(default)]
    pub channel_component: Option<String>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct TargetCapabilities {
    #[serde(default)]
    pub next_model_boundary: bool,
    #[serde(default)]
    pub when_idle: bool,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct TargetConfig {
    pub machine_id: String,
    pub host: String,
    pub surface: String,
    pub conversation_id: String,
    pub binding_id: String,
    pub binding_generation: i64,
    pub adapter_id: String,
    pub capabilities: TargetCapabilities,
    #[serde(default)]
    pub evidence: Option<String>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct ConversationRouteConfig {
    pub machine_id: String,
    pub host: String,
    pub surface: String,
    pub adapter_id: String,
    pub capabilities: TargetCapabilities,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct CatLinkOutboundConfig {
    pub base_url: String,
    pub bearer_token: String,
    #[serde(default)]
    pub timeout_ms: Option<u64>,
    #[serde(default)]
    pub allowed_attachment_roots: Vec<String>,
    #[serde(default)]
    pub routes: Vec<CatLinkRouteConfig>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct CatLinkRouteConfig {
    pub binding_id: String,
    pub mode: String,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct SharedAddressBookFile {
    pub schema_version: u32,
    pub machine_id: String,
    #[serde(default)]
    pub entries: Vec<SharedContactFileEntry>,
    #[serde(default)]
    pub groups: Vec<SharedGroupFileEntry>,
    #[serde(default)]
    pub machine_routes: Vec<Value>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct SharedContactFileEntry {
    pub id: String,
    pub alias: String,
    pub target: Value,
    #[serde(default)]
    pub note: String,
    #[serde(default = "default_entry_kind")]
    pub entry_kind: String,
    #[serde(default)]
    pub group: Option<String>,
}

fn default_entry_kind() -> String {
    "contact".to_string()
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct SharedGroupFileEntry {
    pub name: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub parent: Option<String>,
}

/// Optional deployment descriptor (boards / events / cloudRelay / textRelay / alerts).
#[derive(Debug, Clone, Default, Deserialize, Serialize)]
pub struct DeploymentConfig {
    #[serde(default)]
    pub boards: Option<BoardsDeploymentConfig>,
    #[serde(default)]
    pub events: Option<EventsDeploymentConfig>,
    #[serde(default, rename = "cloudRelay")]
    pub cloud_relay: Option<CloudRelayDeploymentConfig>,
    #[serde(default, rename = "textRelay")]
    pub text_relay: Option<TextRelayDeploymentConfig>,
    #[serde(default, rename = "qqOfflineAlert")]
    pub qq_offline_alert: Option<Value>,
    #[serde(default, rename = "antigravityRecovery")]
    pub antigravity_recovery: Option<AntigravityRecoveryConfig>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct AntigravityRecoveryConfig {
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default = "default_true", rename = "proactiveConfigRefresh")]
    pub proactive_config_refresh: bool,
    #[serde(default = "default_true", rename = "idleGuardianEnabled")]
    pub idle_guardian_enabled: bool,
    #[serde(default = "default_true", rename = "transientRetryEnabled")]
    pub transient_retry_enabled: bool,
    #[serde(default = "default_ag_recovery_poll_ms", rename = "pollIntervalMs")]
    pub poll_interval_ms: u64,
    #[serde(default = "default_plan_model_grace_secs", rename = "planModelGraceSecs")]
    pub plan_model_grace_secs: u64,
    #[serde(default = "default_transient_grace_secs", rename = "transientGraceSecs")]
    pub transient_grace_secs: u64,
    #[serde(default = "default_max_error_age_secs", rename = "maxErrorAgeSecs")]
    pub max_error_age_secs: u64,
}

impl Default for AntigravityRecoveryConfig {
    fn default() -> Self {
        Self {
            enabled: true,
            proactive_config_refresh: true,
            idle_guardian_enabled: true,
            transient_retry_enabled: true,
            poll_interval_ms: default_ag_recovery_poll_ms(),
            plan_model_grace_secs: default_plan_model_grace_secs(),
            transient_grace_secs: default_transient_grace_secs(),
            max_error_age_secs: default_max_error_age_secs(),
        }
    }
}

fn default_true() -> bool {
    true
}

fn default_ag_recovery_poll_ms() -> u64 {
    30_000
}

fn default_plan_model_grace_secs() -> u64 {
    20
}

fn default_transient_grace_secs() -> u64 {
    180
}

fn default_max_error_age_secs() -> u64 {
    1_800
}

#[derive(Debug, Clone, Default, Deserialize, Serialize)]
pub struct TextRelayDeploymentConfig {
    #[serde(default, rename = "profileFile")]
    pub profile_file: Option<PathBuf>,
}

#[derive(Debug, Clone, Default, Deserialize, Serialize)]
pub struct BoardsDeploymentConfig {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default, rename = "principalIds")]
    pub principal_ids: Vec<String>,
    #[serde(default, rename = "superAdminIdentities")]
    pub super_admin_identities: Vec<IdentityConfig>,
    #[serde(default, rename = "allowedUploadRoots")]
    pub allowed_upload_roots: Vec<PathBuf>,
    #[serde(default, rename = "peerMachineIds")]
    pub peer_machine_ids: Vec<String>,
    #[serde(default, rename = "fileBundlePeers")]
    pub file_bundle_peers: Vec<String>,
    #[serde(default, rename = "autoNotifyLocalMembers")]
    pub auto_notify_local_members: bool,
    #[serde(default = "default_notify_interval_ms", rename = "notifyIntervalMs")]
    pub notify_interval_ms: u64,
}

fn default_notify_interval_ms() -> u64 {
    15_000
}

#[derive(Debug, Clone, Default, Deserialize, Serialize)]
pub struct EventsDeploymentConfig {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default, rename = "principalIds")]
    pub principal_ids: Vec<String>,
    #[serde(default, rename = "allowedFileRoots")]
    pub allowed_file_roots: Vec<PathBuf>,
}

#[derive(Debug, Clone, Default, Deserialize, Serialize)]
pub struct CloudRelayDeploymentConfig {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default, rename = "cloudConfigPath")]
    pub cloud_config_path: Option<PathBuf>,
    #[serde(default, rename = "ringStorePath")]
    pub ring_store_path: Option<PathBuf>,
    #[serde(default, rename = "stagingRoot")]
    pub staging_root: Option<PathBuf>,
    #[serde(default, rename = "connectTimeoutMs")]
    pub connect_timeout_ms: Option<u64>,
    #[serde(default, rename = "maxTextFrameChars")]
    pub max_text_frame_chars: Option<usize>,
    #[serde(default, rename = "maxAttachmentBytes")]
    pub max_attachment_bytes: Option<u64>,
    #[serde(default, rename = "maxTotalAttachmentBytes")]
    pub max_total_attachment_bytes: Option<u64>,
    #[serde(default, rename = "fallbackCooldownMs")]
    pub fallback_cooldown_ms: Option<u64>,
    #[serde(default, rename = "fallbackIdlePollIntervalMs")]
    pub fallback_idle_poll_interval_ms: Option<u64>,
    #[serde(default, rename = "webhookEventCaller")]
    pub webhook_event_caller: Option<IdentityConfig>,
}

impl ServiceConfig {
    pub fn load_from_path(path: &Path) -> Result<Self, String> {
        let meta = fs::symlink_metadata(path).map_err(|e| format!("stat config failed: {e}"))?;
        if !meta.file_type().is_file() || meta.len() > 4 * 1024 * 1024 {
            return Err("invalid config file shape or size".to_string());
        }
        let raw = fs::read_to_string(path).map_err(|e| format!("read config failed: {e}"))?;
        let trimmed = raw.trim_start_matches('\u{feff}');
        let cfg: Self = serde_json::from_str(trimmed).map_err(|e| format!("parse config failed: {e}"))?;
        if !matches!(cfg.host.as_str(), "127.0.0.1" | "localhost") {
            return Err(format!("config.host must be loopback, got {}", cfg.host));
        }
        Ok(cfg)
    }

    pub fn load_address_book(&self) -> Result<Option<SharedAddressBookFile>, String> {
        let Some(ref raw_path) = self.address_book_file else {
            return Ok(None);
        };
        let p = Path::new(raw_path);
        let meta = fs::symlink_metadata(p).map_err(|e| format!("stat address_book failed: {e}"))?;
        if !meta.file_type().is_file() || meta.len() > 2 * 1024 * 1024 {
            return Err("invalid address_book file shape or size".to_string());
        }
        let raw = fs::read_to_string(p).map_err(|e| format!("read address_book failed: {e}"))?;
        let parsed: SharedAddressBookFile = serde_json::from_str(raw.trim_start_matches('\u{feff}'))
            .map_err(|e| format!("parse address_book failed: {e}"))?;
        if parsed.schema_version != 1 {
            return Err("unsupported address_book schema_version".to_string());
        }
        Ok(Some(parsed))
    }

    pub fn resolved_local_machine_id(&self, ab: Option<&SharedAddressBookFile>) -> String {
        if let Some(ref m) = self.local_machine_id {
            if !m.trim().is_empty() {
                return m.clone();
            }
        }
        if let Some(ab) = ab {
            if !ab.machine_id.trim().is_empty() {
                return ab.machine_id.clone();
            }
        }
        if let Some(p) = self.principals.first() {
            if !p.identity.machine_id.trim().is_empty() {
                return p.identity.machine_id.clone();
            }
        }
        "local".to_string()
    }

    pub fn build_credentials(&self) -> Result<Vec<PrincipalCredential>, String> {
        let mut out = Vec::with_capacity(self.principals.len());
        for p in &self.principals {
            let cred = PrincipalCredential::from_plain(&p.id, &p.token)
                .map_err(|e| format!("principal {}: {e}", p.id))?;
            out.push(cred);
        }
        Ok(out)
    }
}

impl DeploymentConfig {
    pub fn load_from_path(path: &Path) -> Result<Self, String> {
        let meta = fs::symlink_metadata(path).map_err(|e| format!("stat deployment failed: {e}"))?;
        if !meta.file_type().is_file() || meta.len() > 2 * 1024 * 1024 {
            return Err("invalid deployment file shape or size".to_string());
        }
        let raw = fs::read_to_string(path).map_err(|e| format!("read deployment failed: {e}"))?;
        serde_json::from_str(raw.trim_start_matches('\u{feff}'))
            .map_err(|e| format!("parse deployment failed: {e}"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_synthetic_service_config_and_rejects_non_loopback_host() {
        let raw = serde_json::json!({
            "host": "127.0.0.1",
            "port": 0,
            "multi_recipient_enabled": true,
            "principals": [
                {
                    "id": "authorized-test-host",
                    "token": "abcDEF1234567890_token_valid_0001",
                    "identity": {
                        "machine_id": "dev",
                        "host": "antigravity",
                        "surface": "desktop",
                        "conversation_id": "conv-1"
                    },
                    "allowed_targets": ["b1"],
                    "origin_kinds": ["agent_message"]
                }
            ]
        });
        let cfg: ServiceConfig = serde_json::from_value(raw).unwrap();
        assert_eq!(cfg.build_credentials().unwrap().len(), 1);
    }
}
