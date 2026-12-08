use crate::lifecycle::REQUEST_TIMEOUT_ERROR_CODE;
use crate::logging::atomic_write_string;
use chrono::{DateTime, SecondsFormat, Utc};
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;
use tokio::time::Instant;
use url::Url;

const STATE_VERSION: u32 = 1;
const DEFAULT_EXA_REMOTE_URL: &str = "https://mcp.exa.ai/mcp";
const DEFAULT_KEY_COOLDOWN_MS: u64 = 24 * 60 * 60 * 1000;
const DEFAULT_KEY_COOLDOWN_JITTER_MS: u64 = 15 * 60 * 1000;
const DEFAULT_RATE_LIMIT_COOLDOWN_MS: u64 = 60 * 1000;
const DEFAULT_FORBIDDEN_COOLDOWN_MS: u64 = 15 * 60 * 1000;
const DEFAULT_LIST_TIMEOUT_MS: u64 = 5_000;
const DEFAULT_CALL_TIMEOUT_MS: u64 = 70_000;
const DEFAULT_LIST_MAX_ATTEMPTS: usize = 1;
const DEFAULT_CALL_MAX_ATTEMPTS: usize = 5;
const DEFAULT_RETRY_DELAY_MS: u64 = 500;
const MAX_FORBIDDEN_CREDENTIALS_PER_CALL: usize = 2;

#[derive(Debug, Clone, PartialEq, Eq)]
struct ExaEndpoint {
    id: String,
    name: String,
    url: String,
    api_key: String,
    #[allow(dead_code)]
    is_public: bool,
}

#[derive(Debug, Clone)]
struct ExaEndpointConfig {
    endpoints: Vec<ExaEndpoint>,
    public_endpoint: Option<ExaEndpoint>,
    state_path: PathBuf,
    cooldown_ms: u64,
    cooldown_jitter_ms: u64,
    rate_limit_cooldown_ms: u64,
    forbidden_cooldown_ms: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ExaFailureKind {
    Quota,
    RateLimit,
    Auth,
    Forbidden,
}

impl ExaFailureKind {
    fn as_str(self) -> &'static str {
        match self {
            ExaFailureKind::Quota => "quota",
            ExaFailureKind::RateLimit => "rate_limit",
            ExaFailureKind::Auth => "auth",
            ExaFailureKind::Forbidden => "forbidden",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct ExaFailure {
    kind: ExaFailureKind,
    reason: &'static str,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
struct PoolEndpointEntry {
    status: String,
    reason: Option<String>,
    open_until: i64,
    last_failure_at: Option<String>,
    last_success_at: Option<String>,
}

impl PoolEndpointEntry {
    fn healthy() -> Self {
        Self {
            status: "healthy".to_string(),
            reason: None,
            open_until: 0,
            last_failure_at: None,
            last_success_at: None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
struct PoolStateFile {
    version: u32,
    next_index: usize,
    endpoints: BTreeMap<String, PoolEndpointEntry>,
}

#[derive(Debug, Clone)]
struct PoolSelection {
    endpoint: ExaEndpoint,
    #[allow(dead_code)]
    probe: bool,
}

#[derive(Debug)]
struct ExaKeyPool {
    endpoints: Vec<ExaEndpoint>,
    state_path: Option<PathBuf>,
    cooldown_ms: u64,
    cooldown_jitter_ms: u64,
    rate_limit_cooldown_ms: u64,
    forbidden_cooldown_ms: u64,
    half_open_in_flight: HashSet<String>,
    state: PoolStateFile,
}

#[derive(Debug)]
struct ExaRuntimeState {
    config: ExaEndpointConfig,
    pool: ExaKeyPool,
    list_timeout_ms: u64,
    call_timeout_ms: u64,
    list_max_attempts: usize,
    call_max_attempts: usize,
    retry_delay_ms: u64,
    remote_tools_list_enabled: bool,
}

#[derive(Debug)]
pub struct ExaBuiltinEngine {
    client: reqwest::Client,
    state_path_override: Option<PathBuf>,
    inner: Arc<Mutex<ExaRuntimeState>>,
}

#[derive(Debug, Clone)]
struct RemoteCallError {
    message: String,
    code: Option<String>,
    rpc_code: Option<i64>,
    exa_status: Option<u16>,
    exa_body: Option<String>,
    retryable: bool,
    timed_out: bool,
}

impl RemoteCallError {
    fn non_retryable(message: String) -> Self {
        Self {
            message: redact_secrets(&message),
            code: None,
            rpc_code: None,
            exa_status: None,
            exa_body: None,
            retryable: false,
            timed_out: false,
        }
    }

    fn retryable(message: String, code: impl Into<String>) -> Self {
        Self {
            message: redact_secrets(&message),
            code: Some(code.into()),
            rpc_code: None,
            exa_status: None,
            exa_body: None,
            retryable: true,
            timed_out: false,
        }
    }

    fn timeout(message: String) -> Self {
        Self {
            message: redact_secrets(&message),
            code: Some("EXA_TIMEOUT".to_string()),
            rpc_code: Some(REQUEST_TIMEOUT_ERROR_CODE),
            exa_status: None,
            exa_body: None,
            retryable: false,
            timed_out: true,
        }
    }

    fn into_rpc_error(&self) -> (i64, String) {
        let msg = redact_secrets(&self.message);
        if self.timed_out {
            (REQUEST_TIMEOUT_ERROR_CODE, msg)
        } else if let Some(code) = self.rpc_code {
            (code, msg)
        } else {
            (-32603, msg)
        }
    }
}

struct HalfOpenGuard {
    inner: Arc<Mutex<ExaRuntimeState>>,
    endpoint_id: String,
    armed: bool,
}

impl HalfOpenGuard {
    fn new(inner: Arc<Mutex<ExaRuntimeState>>, endpoint_id: String) -> Self {
        Self {
            inner,
            endpoint_id,
            armed: true,
        }
    }

    fn disarm(&mut self) {
        self.armed = false;
    }
}

impl Drop for HalfOpenGuard {
    fn drop(&mut self) {
        if self.armed {
            let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            guard.pool.half_open_in_flight.remove(&self.endpoint_id);
        }
    }
}

fn quota_error_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(
            r"(?i)NO_MORE_CREDITS|API_KEY_BUDGET_EXCEEDED|TEAM_BUDGET_EXCEEDED|exceeded your credits limit|error\s*\(402\)",
        )
        .expect("valid quota regex")
    })
}

fn rate_limit_error_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"(?i)rate limit|too many requests|error\s*\(429\)")
            .expect("valid rate limit regex")
    })
}

fn explicit_api_key_auth_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(
            r"(?i)INVALID_API_KEY|API_KEY_INVALID|invalid\s+(?:exa\s+)?api[\s_-]*key|missing\s+(?:exa\s+)?api[\s_-]*key",
        )
        .expect("valid auth regex")
    })
}

fn redact_query_key_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r#"(?i)(exaApiKey=)[^&\s"']+"#).expect("valid query redact regex"))
}

fn redact_env_key_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r#"(?i)(EXA_API_KEY["':=\s]+)[A-Za-z0-9_-]{16,}"#)
            .expect("valid env redact regex")
    })
}

fn redact_secrets(value: &str) -> String {
    let step1 = redact_query_key_regex().replace_all(value, "${1}<redacted>");
    let step2 = redact_env_key_regex().replace_all(&step1, "${1}<redacted>");
    step2.into_owned()
}

fn now_epoch_ms() -> i64 {
    Utc::now().timestamp_millis()
}

fn ms_to_iso(ms: i64) -> String {
    DateTime::<Utc>::from_timestamp_millis(ms)
        .unwrap_or_else(Utc::now)
        .to_rfc3339_opts(SecondsFormat::Millis, true)
}

fn truncate_chars(s: &str, max_chars: usize) -> &str {
    match s.char_indices().nth(max_chars) {
        Some((idx, _)) => &s[..idx],
        None => s,
    }
}

fn get_non_empty_env<'a>(env_map: &'a HashMap<String, String>, key: &str) -> Option<&'a str> {
    env_map.get(key).map(String::as_str).filter(|v| !v.is_empty())
}

fn parse_non_negative_u64(env_map: &HashMap<String, String>, key: &str, fallback: u64) -> u64 {
    let Some(raw) = env_map.get(key) else {
        return fallback;
    };
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return fallback;
    }
    match trimmed.parse::<f64>() {
        Ok(v) if v.is_finite() && v >= 0.0 => v.floor() as u64,
        _ => fallback,
    }
}

fn parse_positive_u64(env_map: &HashMap<String, String>, key: &str, fallback: u64) -> u64 {
    let Some(raw) = env_map.get(key) else {
        return fallback;
    };
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return fallback;
    }
    match trimmed.parse::<f64>() {
        Ok(v) if v.is_finite() && v > 0.0 => v.floor() as u64,
        _ => fallback,
    }
}

fn parse_positive_usize_fallback_chain(
    env_map: &HashMap<String, String>,
    keys: &[&str],
    fallback: usize,
) -> usize {
    for key in keys {
        if let Some(raw) = env_map.get(*key) {
            let trimmed = raw.trim();
            if !trimmed.is_empty() {
                if let Ok(v) = trimmed.parse::<f64>() {
                    if v.is_finite() && v >= 1.0 {
                        return (v.floor() as usize).max(1);
                    }
                }
            }
        }
    }
    fallback.max(1)
}

fn fingerprint_api_key(api_key: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(api_key.as_bytes());
    let hex_digest = hex::encode(hasher.finalize());
    hex_digest[..10].to_string()
}

fn split_api_keys(value: &str) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for part in value.split(|c: char| c.is_whitespace() || c == ',' || c == ';') {
        let trimmed = part.trim();
        if !trimmed.is_empty() && seen.insert(trimmed.to_string()) {
            out.push(trimmed.to_string());
        }
    }
    out
}

fn normalize_remote_url(value: &str, fallback: &str) -> (String, String) {
    let raw = if value.trim().is_empty() {
        fallback
    } else {
        value.trim()
    };
    let mut parsed = Url::parse(raw)
        .or_else(|_| Url::parse(fallback))
        .expect("valid fallback Exa URL");
    let mut extracted_key = String::new();
    let mut kept_pairs: Vec<(String, String)> = Vec::new();
    for (k, v) in parsed.query_pairs() {
        if k == "exaApiKey" {
            if extracted_key.is_empty() {
                extracted_key = v.into_owned();
            }
        } else {
            kept_pairs.push((k.into_owned(), v.into_owned()));
        }
    }
    if kept_pairs.is_empty() {
        parsed.set_query(None);
    } else {
        let mut pairs = parsed.query_pairs_mut();
        pairs.clear();
        for (k, v) in kept_pairs {
            pairs.append_pair(&k, &v);
        }
    }
    (parsed.to_string(), extracted_key)
}

fn user_home_dir(env_map: &HashMap<String, String>) -> PathBuf {
    get_non_empty_env(env_map, "USERPROFILE")
        .or_else(|| get_non_empty_env(env_map, "HOME"))
        .map(PathBuf::from)
        .or_else(|| {
            std::env::var_os("USERPROFILE")
                .or_else(|| std::env::var_os("HOME"))
                .map(PathBuf::from)
        })
        .unwrap_or_else(|| PathBuf::from("."))
}

fn default_pool_state_path(
    env_map: &HashMap<String, String>,
    override_path: Option<&PathBuf>,
) -> PathBuf {
    if let Some(p) = get_non_empty_env(env_map, "EXA_MCP_POOL_STATE_PATH") {
        return PathBuf::from(p);
    }
    if let Some(p) = override_path {
        return p.clone();
    }
    if let Some(broker_state) = get_non_empty_env(env_map, "CODEX_MCP_BROKER_STATE") {
        let parent = Path::new(broker_state)
            .parent()
            .unwrap_or_else(|| Path::new("."));
        return parent.join("exa-key-pool-state.json");
    }
    let data_root = get_non_empty_env(env_map, "CODEX_TOOLKIT_DATA_ROOT")
        .map(PathBuf::from)
        .unwrap_or_else(|| user_home_dir(env_map).join(".codex-toolkit"));
    data_root.join("broker").join("exa-key-pool-state.json")
}

fn build_exa_endpoint_config(
    env_map: &HashMap<String, String>,
    state_path_override: Option<&PathBuf>,
) -> ExaEndpointConfig {
    let legacy_value = get_non_empty_env(env_map, "EXA_MCP_REMOTE_URL")
        .or_else(|| get_non_empty_env(env_map, "CODEX_TOOLKIT_EXA_MCP_REMOTE_URL"));
    let base_value = get_non_empty_env(env_map, "EXA_MCP_REMOTE_BASE_URL")
        .or(legacy_value)
        .unwrap_or(DEFAULT_EXA_REMOTE_URL);

    let (normalized_base_url, _) = normalize_remote_url(base_value, DEFAULT_EXA_REMOTE_URL);
    let legacy = legacy_value.map(|v| normalize_remote_url(v, DEFAULT_EXA_REMOTE_URL));

    let mut seen_keys = HashSet::new();
    let mut api_keys: Vec<String> = Vec::new();
    if let Some((_, ref legacy_key)) = legacy {
        if !legacy_key.is_empty() && seen_keys.insert(legacy_key.clone()) {
            api_keys.push(legacy_key.clone());
        }
    }
    if let Some(raw_keys) = env_map.get("EXA_MCP_API_KEYS") {
        for key in split_api_keys(raw_keys) {
            if seen_keys.insert(key.clone()) {
                api_keys.push(key);
            }
        }
    }

    let mut endpoints: Vec<ExaEndpoint> = api_keys
        .into_iter()
        .enumerate()
        .map(|(index, api_key)| {
            let id = fingerprint_api_key(&api_key);
            ExaEndpoint {
                name: format!("key-{}-{}", index + 1, id),
                id,
                url: normalized_base_url.clone(),
                api_key,
                is_public: false,
            }
        })
        .collect();

    if endpoints.is_empty() {
        if let Some((legacy_url, legacy_key)) = legacy {
            if legacy_key.is_empty() {
                endpoints.push(ExaEndpoint {
                    id: "legacy-public".to_string(),
                    name: "legacy-public".to_string(),
                    url: legacy_url,
                    api_key: String::new(),
                    is_public: true,
                });
            }
        }
    }

    let public_enabled = env_map
        .get("EXA_MCP_PUBLIC_FALLBACK_ENABLED")
        .map(|v| v.as_str() != "0")
        .unwrap_or(true);
    let public_endpoint = if public_enabled {
        Some(ExaEndpoint {
            id: "public".to_string(),
            name: "public".to_string(),
            url: normalized_base_url,
            api_key: String::new(),
            is_public: true,
        })
    } else {
        None
    };

    ExaEndpointConfig {
        endpoints,
        public_endpoint,
        state_path: default_pool_state_path(env_map, state_path_override),
        cooldown_ms: parse_non_negative_u64(
            env_map,
            "EXA_MCP_KEY_COOLDOWN_MS",
            DEFAULT_KEY_COOLDOWN_MS,
        ),
        cooldown_jitter_ms: parse_non_negative_u64(
            env_map,
            "EXA_MCP_KEY_COOLDOWN_JITTER_MS",
            DEFAULT_KEY_COOLDOWN_JITTER_MS,
        ),
        rate_limit_cooldown_ms: parse_non_negative_u64(
            env_map,
            "EXA_MCP_RATE_LIMIT_COOLDOWN_MS",
            DEFAULT_RATE_LIMIT_COOLDOWN_MS,
        ),
        forbidden_cooldown_ms: parse_non_negative_u64(
            env_map,
            "EXA_MCP_FORBIDDEN_COOLDOWN_MS",
            DEFAULT_FORBIDDEN_COOLDOWN_MS,
        ),
    }
}

fn classify_exa_failure(text: &str, status: Option<u16>) -> Option<ExaFailure> {
    if status == Some(402) || quota_error_regex().is_match(text) {
        return Some(ExaFailure {
            kind: ExaFailureKind::Quota,
            reason: "NO_MORE_CREDITS",
        });
    }
    if status == Some(429) || rate_limit_error_regex().is_match(text) {
        return Some(ExaFailure {
            kind: ExaFailureKind::RateLimit,
            reason: "RATE_LIMITED",
        });
    }
    if status == Some(401) || explicit_api_key_auth_regex().is_match(text) {
        return Some(ExaFailure {
            kind: ExaFailureKind::Auth,
            reason: "UNAUTHORIZED",
        });
    }
    if status == Some(403) {
        return Some(ExaFailure {
            kind: ExaFailureKind::Forbidden,
            reason: "FORBIDDEN",
        });
    }
    None
}

fn classify_exa_tool_result(result: &Value) -> Option<ExaFailure> {
    if result.get("isError").and_then(Value::as_bool) != Some(true) {
        return None;
    }
    let detail = result
        .get("content")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .map(|item| item.get("text").and_then(Value::as_str).unwrap_or(""))
                .collect::<Vec<_>>()
                .join("\n")
        })
        .unwrap_or_default();

    if quota_error_regex().is_match(&detail) {
        return Some(ExaFailure {
            kind: ExaFailureKind::Quota,
            reason: "NO_MORE_CREDITS",
        });
    }
    if rate_limit_error_regex().is_match(&detail) {
        return Some(ExaFailure {
            kind: ExaFailureKind::RateLimit,
            reason: "RATE_LIMITED",
        });
    }
    if explicit_api_key_auth_regex().is_match(&detail) {
        return Some(ExaFailure {
            kind: ExaFailureKind::Auth,
            reason: "UNAUTHORIZED",
        });
    }
    None
}

impl ExaKeyPool {
    fn new(
        endpoints: Vec<ExaEndpoint>,
        state_path: Option<PathBuf>,
        cooldown_ms: u64,
        cooldown_jitter_ms: u64,
        rate_limit_cooldown_ms: u64,
        forbidden_cooldown_ms: u64,
    ) -> Self {
        let state = Self::load_state(&endpoints, state_path.as_deref());
        Self {
            endpoints,
            state_path,
            cooldown_ms,
            cooldown_jitter_ms,
            rate_limit_cooldown_ms,
            forbidden_cooldown_ms,
            half_open_in_flight: HashSet::new(),
            state,
        }
    }

    fn load_state(endpoints: &[ExaEndpoint], state_path: Option<&Path>) -> PoolStateFile {
        let mut loaded: Option<Value> = None;
        if let Some(path) = state_path {
            if path.is_file() {
                match fs::read_to_string(path) {
                    Ok(raw) => {
                        let clean = raw.trim_start_matches('\u{FEFF}');
                        match serde_json::from_str::<Value>(clean) {
                            Ok(val) => loaded = Some(val),
                            Err(err) => {
                                eprintln!("[exa-key-pool] state load failed: {}", err);
                            }
                        }
                    }
                    Err(err) => {
                        eprintln!("[exa-key-pool] state load failed: {}", err);
                    }
                }
            }
        }

        let loaded_endpoints = loaded
            .as_ref()
            .and_then(|v| v.get("endpoints"))
            .and_then(Value::as_object);

        let mut ep_map = BTreeMap::new();
        for endpoint in endpoints {
            let mut entry = PoolEndpointEntry::healthy();
            if let Some(existing) = loaded_endpoints
                .and_then(|m| m.get(&endpoint.id))
                .and_then(Value::as_object)
            {
                if let Some(status) = existing.get("status").and_then(Value::as_str) {
                    entry.status = status.to_string();
                }
                if let Some(reason_val) = existing.get("reason") {
                    entry.reason = reason_val.as_str().map(str::to_string);
                }
                if let Some(open_until) = existing.get("openUntil").and_then(Value::as_i64) {
                    entry.open_until = open_until;
                } else if let Some(open_until_f) = existing.get("openUntil").and_then(Value::as_f64)
                {
                    if open_until_f.is_finite() {
                        entry.open_until = open_until_f.floor() as i64;
                    }
                }
                if let Some(last_fail) = existing.get("lastFailureAt") {
                    entry.last_failure_at = last_fail.as_str().map(str::to_string);
                }
                if let Some(last_ok) = existing.get("lastSuccessAt") {
                    entry.last_success_at = last_ok.as_str().map(str::to_string);
                }
            }
            if entry.status == "disabled" && entry.reason.as_deref() == Some("FORBIDDEN") {
                entry.status = "open".to_string();
                entry.open_until = 0;
            }
            ep_map.insert(endpoint.id.clone(), entry);
        }

        let next_index = if endpoints.is_empty() {
            0
        } else {
            loaded
                .as_ref()
                .and_then(|v| v.get("nextIndex"))
                .and_then(Value::as_u64)
                .map(|n| (n as usize) % endpoints.len())
                .unwrap_or(0)
        };

        PoolStateFile {
            version: STATE_VERSION,
            next_index,
            endpoints: ep_map,
        }
    }

    fn persist(&self) {
        let Some(ref path) = self.state_path else {
            return;
        };
        match serde_json::to_string_pretty(&self.state) {
            Ok(json_str) => {
                let content = format!("{}\n", json_str);
                if let Err(err) = atomic_write_string(path, &content) {
                    eprintln!("[exa-key-pool] state persist failed: {}", err);
                }
            }
            Err(err) => {
                eprintln!("[exa-key-pool] state persist failed: {}", err);
            }
        }
    }

    fn select(&mut self, attempted_ids: &HashSet<String>, current_time_ms: i64) -> Option<PoolSelection> {
        let count = self.endpoints.len();
        if count == 0 {
            return None;
        }
        for offset in 0..count {
            let index = (self.state.next_index + offset) % count;
            let endpoint = &self.endpoints[index];
            if attempted_ids.contains(&endpoint.id) {
                continue;
            }
            let entry = self
                .state
                .endpoints
                .get(&endpoint.id)
                .cloned()
                .unwrap_or_else(PoolEndpointEntry::healthy);
            if entry.status == "disabled" {
                continue;
            }
            let mut probe = false;
            if entry.status == "open" {
                if entry.open_until > current_time_ms {
                    continue;
                }
                if self.half_open_in_flight.contains(&endpoint.id) {
                    continue;
                }
                self.half_open_in_flight.insert(endpoint.id.clone());
                probe = true;
            }
            self.state.next_index = (index + 1) % count;
            return Some(PoolSelection {
                endpoint: endpoint.clone(),
                probe,
            });
        }
        None
    }

    fn report_success(&mut self, selection: &PoolSelection, current_time_ms: i64) {
        if self.endpoints.iter().any(|e| e.id == selection.endpoint.id) {
            let entry = self
                .state
                .endpoints
                .entry(selection.endpoint.id.clone())
                .or_insert_with(PoolEndpointEntry::healthy);
            entry.status = "healthy".to_string();
            entry.reason = None;
            entry.open_until = 0;
            entry.last_success_at = Some(ms_to_iso(current_time_ms));
        }
        self.half_open_in_flight.remove(&selection.endpoint.id);
        self.persist();
    }

    fn report_failure(
        &mut self,
        selection: &PoolSelection,
        failure: &ExaFailure,
        current_time_ms: i64,
        random_unit: f64,
    ) {
        if self.endpoints.iter().any(|e| e.id == selection.endpoint.id) {
            let entry = self
                .state
                .endpoints
                .entry(selection.endpoint.id.clone())
                .or_insert_with(PoolEndpointEntry::healthy);
            entry.reason = Some(failure.reason.to_string());
            entry.last_failure_at = Some(ms_to_iso(current_time_ms));
            if failure.kind == ExaFailureKind::Auth {
                entry.status = "disabled".to_string();
                entry.open_until = 0;
            } else {
                let base_cooldown = match failure.kind {
                    ExaFailureKind::RateLimit => self.rate_limit_cooldown_ms as i64,
                    ExaFailureKind::Forbidden => self.forbidden_cooldown_ms as i64,
                    ExaFailureKind::Quota | ExaFailureKind::Auth => self.cooldown_ms as i64,
                };
                let jitter = if failure.kind == ExaFailureKind::Quota {
                    ((random_unit * 2.0 - 1.0) * (self.cooldown_jitter_ms as f64)).round() as i64
                } else {
                    0
                };
                entry.status = "open".to_string();
                entry.open_until =
                    current_time_ms.saturating_add(base_cooldown.saturating_add(jitter).max(1000));
            }
        }
        self.half_open_in_flight.remove(&selection.endpoint.id);
        self.persist();
    }

    fn release(&mut self, selection: &PoolSelection) {
        self.half_open_in_flight.remove(&selection.endpoint.id);
        self.persist();
    }
}

fn fallback_tools_list() -> Value {
    json!({
        "tools": [
            {
                "name": "web_search_exa",
                "description": "Search the web for current information and return clean text content from top results.",
                "inputSchema": {
                    "type": "object",
                    "properties": {
                        "query": {
                            "type": "string",
                            "description": "Natural language search query. Describe the ideal page rather than only keywords.",
                        },
                        "numResults": {
                            "type": "number",
                            "description": "Number of search results to return.",
                        },
                    },
                    "required": ["query"],
                    "additionalProperties": false,
                },
            },
            {
                "name": "web_fetch_exa",
                "description": "Read one or more webpages as clean markdown after search results are insufficient or a URL is known.",
                "inputSchema": {
                    "type": "object",
                    "properties": {
                        "urls": {
                            "type": "array",
                            "description": "URLs to read. Batch multiple URLs in one call.",
                            "items": { "type": "string" },
                        },
                        "maxCharacters": {
                            "type": "number",
                            "description": "Maximum characters to extract per page.",
                        },
                    },
                    "required": ["urls"],
                    "additionalProperties": false,
                },
            },
        ]
    })
}

fn is_expected_json_or_sse_content_type(content_type: &str) -> bool {
    let ct = content_type.trim().to_ascii_lowercase();
    if ct.is_empty() {
        return true;
    }
    if ct.contains("html") {
        return false;
    }
    ct.contains("json") || ct.contains("text/event-stream")
}

fn is_truncated_json_payload(data: &str, content_type: &str, err: &serde_json::Error) -> bool {
    if !is_expected_json_or_sse_content_type(content_type) {
        return false;
    }
    let trimmed = data.trim();
    if trimmed.is_empty() || trimmed.starts_with('<') {
        return false;
    }
    if !(trimmed.starts_with('{') || trimmed.starts_with('[')) {
        return false;
    }
    if err.is_eof() {
        return true;
    }
    let msg = err.to_string().to_ascii_lowercase();
    msg.contains("eof")
        || msg.contains("unexpected end")
        || msg.contains("unterminated string")
        || msg.contains("unterminated fractional number")
}

fn parse_mcp_response(text: &str, content_type: &str) -> Result<Value, RemoteCallError> {
    let expected_structured = is_expected_json_or_sse_content_type(content_type);
    if text.trim().is_empty() {
        if expected_structured {
            return Err(RemoteCallError::retryable(
                "Exa empty response body".to_string(),
                "EXA_EMPTY_RESPONSE",
            ));
        }
        return Err(RemoteCallError::non_retryable(
            "Exa empty non-JSON response body".to_string(),
        ));
    }

    let mut data_lines: Vec<&str> = Vec::new();
    for raw_line in text.split('\n') {
        let line = raw_line.strip_suffix('\r').unwrap_or(raw_line);
        if let Some(rest) = line.strip_prefix("data:") {
            data_lines.push(rest.trim_start());
        }
    }

    let has_sse_data = !data_lines.is_empty();
    let data = if has_sse_data {
        data_lines.join("\n")
    } else {
        text.to_string()
    };

    if data.trim().is_empty() {
        if expected_structured || has_sse_data {
            return Err(RemoteCallError::retryable(
                "Exa empty SSE data payload".to_string(),
                "EXA_EMPTY_RESPONSE",
            ));
        }
        return Err(RemoteCallError::non_retryable(
            "Exa empty response payload".to_string(),
        ));
    }

    match serde_json::from_str::<Value>(&data) {
        Ok(val) => Ok(val),
        Err(err) => {
            // If SSE carried multiple discrete JSON events (e.g. notifications + final response),
            // check trailing data lines in reverse for a complete JSON-RPC response object.
            if has_sse_data && data_lines.len() > 1 {
                for line in data_lines.iter().rev() {
                    let trimmed = line.trim();
                    if trimmed.starts_with('{') {
                        if let Ok(val) = serde_json::from_str::<Value>(trimmed) {
                            if val.get("result").is_some() || val.get("error").is_some() {
                                return Ok(val);
                            }
                        }
                    }
                }
            }
            if is_truncated_json_payload(&data, content_type, &err) {
                return Err(RemoteCallError::retryable(
                    format!("Exa truncated JSON response: {}", err),
                    "EXA_TRUNCATED_JSON",
                ));
            }
            Err(RemoteCallError::non_retryable(format!(
                "Exa invalid JSON response: {}",
                err
            )))
        }
    }
}

fn describe_reqwest_error(err: &reqwest::Error) -> String {
    let mut parts = vec![err.to_string()];
    let mut source = std::error::Error::source(err);
    let mut depth = 0;
    while let Some(s) = source {
        if depth >= 6 {
            break;
        }
        parts.push(s.to_string());
        source = s.source();
        depth += 1;
    }
    redact_secrets(&parts.join(" <- "))
}

async fn post_remote_mcp_once(
    client: &reqwest::Client,
    endpoint: &ExaEndpoint,
    method: &str,
    params: &Value,
    timeout_ms: u64,
) -> Result<Value, RemoteCallError> {
    if endpoint.url.is_empty() {
        return Err(RemoteCallError::non_retryable(
            "Exa remote endpoint is not configured".to_string(),
        ));
    }
    if timeout_ms == 0 {
        return Err(RemoteCallError::timeout(format!(
            "Exa {} timed out before dispatch",
            method
        )));
    }

    let body_payload = json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": method,
        "params": if params.is_null() { json!({}) } else { params.clone() },
    });
    let body_str = serde_json::to_string(&body_payload).map_err(|e| {
        RemoteCallError::non_retryable(format!("Exa request serialization failed: {}", e))
    })?;

    let mut req = client
        .post(&endpoint.url)
        .header("accept", "application/json, text/event-stream")
        .header("content-type", "application/json")
        .timeout(Duration::from_millis(timeout_ms))
        .body(body_str);
    if !endpoint.api_key.is_empty() {
        req = req.header("x-api-key", &endpoint.api_key);
    }

    let fut = async move {
        let response = match req.send().await {
            Ok(resp) => resp,
            Err(err) => {
                let desc = describe_reqwest_error(&err);
                if err.is_timeout() {
                    return Err(RemoteCallError::timeout(format!(
                        "Exa {} timed out after {}ms: {}",
                        method, timeout_ms, desc
                    )));
                }
                let retryable =
                    err.is_connect() || err.is_request() || err.is_body() || err.is_decode();
                if retryable {
                    return Err(RemoteCallError::retryable(
                        format!("Exa transport error: {}", desc),
                        "EXA_TRANSPORT_ERROR",
                    ));
                }
                return Err(RemoteCallError::non_retryable(format!(
                    "Exa request error: {}",
                    desc
                )));
            }
        };

        let status = response.status();
        let status_code = status.as_u16();
        let content_type = response
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .to_string();

        if !status.is_success() {
            match response.text().await {
                Ok(text) => {
                    let snippet = truncate_chars(&text, 500);
                    return Err(RemoteCallError {
                        message: redact_secrets(&format!("Exa HTTP {}: {}", status_code, snippet)),
                        code: None,
                        rpc_code: None,
                        exa_status: Some(status_code),
                        exa_body: Some(text),
                        retryable: false,
                        timed_out: false,
                    });
                }
                Err(read_err) => {
                    return Err(RemoteCallError {
                        message: redact_secrets(&format!(
                            "Exa HTTP {} (body read failed): {}",
                            status_code,
                            describe_reqwest_error(&read_err)
                        )),
                        code: None,
                        rpc_code: None,
                        exa_status: Some(status_code),
                        exa_body: Some(String::new()),
                        retryable: false,
                        timed_out: read_err.is_timeout(),
                    });
                }
            }
        }

        if status_code == 204 {
            return Err(RemoteCallError {
                message: "Exa HTTP 204: No Content".to_string(),
                code: None,
                rpc_code: None,
                exa_status: Some(204),
                exa_body: Some(String::new()),
                retryable: false,
                timed_out: false,
            });
        }

        let text = match response.text().await {
            Ok(t) => t,
            Err(read_err) => {
                let desc = describe_reqwest_error(&read_err);
                if read_err.is_timeout() {
                    return Err(RemoteCallError::timeout(format!(
                        "Exa {} body read timed out after {}ms: {}",
                        method, timeout_ms, desc
                    )));
                }
                return Err(RemoteCallError::retryable(
                    format!("Exa response body read failed: {}", desc),
                    "EXA_BODY_READ_FAILED",
                ));
            }
        };

        let message = parse_mcp_response(&text, &content_type)?;
        if let Some(err_obj) = message.get("error").filter(|v| !v.is_null()) {
            let detail = err_obj
                .get("message")
                .and_then(Value::as_str)
                .map(str::to_string)
                .unwrap_or_else(|| err_obj.to_string());
            let rpc_code = err_obj.get("code").and_then(Value::as_i64);
            let code_label = rpc_code
                .map(|c| c.to_string())
                .unwrap_or_else(|| "error".to_string());
            return Err(RemoteCallError {
                message: redact_secrets(&format!("Exa MCP {}: {}", code_label, detail)),
                code: None,
                rpc_code,
                exa_status: None,
                exa_body: Some(detail),
                retryable: false,
                timed_out: false,
            });
        }

        Ok(message.get("result").cloned().unwrap_or(Value::Null))
    };

    match tokio::time::timeout(Duration::from_millis(timeout_ms), fut).await {
        Ok(res) => res,
        Err(_) => Err(RemoteCallError::timeout(format!(
            "Exa {} timed out after {}ms",
            method, timeout_ms
        ))),
    }
}

async fn post_remote_mcp(
    client: &reqwest::Client,
    endpoint: &ExaEndpoint,
    method: &str,
    params: &Value,
    deadline: Instant,
    max_attempts: usize,
    retry_delay_ms: u64,
) -> Result<Value, RemoteCallError> {
    let max_attempts = max_attempts.max(1);
    let mut last_error: Option<RemoteCallError> = None;
    let mut attempts_made: usize = 0;

    for attempt in 1..=max_attempts {
        let now = Instant::now();
        if now >= deadline {
            if last_error.is_none() {
                last_error = Some(RemoteCallError::timeout(format!(
                    "Exa {} timed out before attempt {}",
                    method, attempt
                )));
            }
            break;
        }
        let remaining_ms = deadline
            .saturating_duration_since(now)
            .as_millis()
            .min(u64::MAX as u128) as u64;
        if remaining_ms == 0 {
            if last_error.is_none() {
                last_error = Some(RemoteCallError::timeout(format!(
                    "Exa {} timed out before attempt {}",
                    method, attempt
                )));
            }
            break;
        }

        attempts_made = attempt;
        match post_remote_mcp_once(client, endpoint, method, params, remaining_ms).await {
            Ok(result) => return Ok(result),
            Err(err) => {
                let delay_ms = retry_delay_ms.saturating_mul(attempt as u64);
                let now_after = Instant::now();
                let can_retry = attempt < max_attempts
                    && err.retryable
                    && !err.timed_out
                    && now_after + Duration::from_millis(delay_ms) < deadline;
                if !can_retry {
                    last_error = Some(err);
                    break;
                }
                eprintln!(
                    "[exa-stateless] {} {} retry {}/{} after {}",
                    endpoint.name,
                    method,
                    attempt + 1,
                    max_attempts,
                    redact_secrets(&err.message)
                );
                last_error = Some(err);
                if delay_ms > 0 {
                    tokio::time::sleep(Duration::from_millis(delay_ms)).await;
                }
            }
        }
    }

    let base = last_error.unwrap_or_else(|| {
        RemoteCallError::non_retryable(format!("Exa {} failed with unknown error", method))
    });
    let code_suffix = base
        .code
        .as_deref()
        .map(|c| format!(" code={}", c))
        .unwrap_or_default();
    Err(RemoteCallError {
        message: redact_secrets(&format!(
            "Exa {} failed after {}/{} attempt(s): {}{}",
            method, attempts_made, max_attempts, base.message, code_suffix
        )),
        code: base.code,
        rpc_code: base.rpc_code,
        exa_status: base.exa_status,
        exa_body: base.exa_body,
        retryable: base.retryable,
        timed_out: base.timed_out,
    })
}

fn build_runtime_state(
    env_map: &HashMap<String, String>,
    state_path_override: Option<&PathBuf>,
) -> ExaRuntimeState {
    let config = build_exa_endpoint_config(env_map, state_path_override);
    let pool = ExaKeyPool::new(
        config.endpoints.clone(),
        Some(config.state_path.clone()),
        config.cooldown_ms,
        config.cooldown_jitter_ms,
        config.rate_limit_cooldown_ms,
        config.forbidden_cooldown_ms,
    );
    let list_timeout_ms = parse_positive_u64(
        env_map,
        "EXA_STATELESS_LIST_TIMEOUT_MS",
        DEFAULT_LIST_TIMEOUT_MS,
    );
    let call_timeout_ms = parse_positive_u64(
        env_map,
        "EXA_STATELESS_CALL_TIMEOUT_MS",
        DEFAULT_CALL_TIMEOUT_MS,
    );
    let list_max_attempts = parse_positive_usize_fallback_chain(
        env_map,
        &["EXA_STATELESS_LIST_MAX_ATTEMPTS"],
        DEFAULT_LIST_MAX_ATTEMPTS,
    );
    let call_max_attempts = parse_positive_usize_fallback_chain(
        env_map,
        &[
            "EXA_STATELESS_CALL_MAX_ATTEMPTS",
            "EXA_STATELESS_MAX_ATTEMPTS",
        ],
        DEFAULT_CALL_MAX_ATTEMPTS,
    );
    let retry_delay_ms = parse_non_negative_u64(
        env_map,
        "EXA_STATELESS_RETRY_DELAY_MS",
        DEFAULT_RETRY_DELAY_MS,
    );
    let remote_tools_list_enabled = env_map
        .get("EXA_STATELESS_REMOTE_TOOLS_LIST")
        .map(|v| v == "1")
        .unwrap_or(false);

    eprintln!(
        "[exa-stateless] endpoint pool ready: credentials={} publicFallback={} state={}",
        config.endpoints.len(),
        config.public_endpoint.is_some(),
        config.state_path.display()
    );

    ExaRuntimeState {
        config,
        pool,
        list_timeout_ms,
        call_timeout_ms,
        list_max_attempts,
        call_max_attempts,
        retry_delay_ms,
        remote_tools_list_enabled,
    }
}

impl ExaBuiltinEngine {
    pub fn new(env_map: &HashMap<String, String>, state_path_override: Option<PathBuf>) -> Self {
        let client = reqwest::Client::builder()
            .build()
            .expect("failed to build shared Exa reqwest client");
        let runtime = build_runtime_state(env_map, state_path_override.as_ref());
        Self {
            client,
            state_path_override,
            inner: Arc::new(Mutex::new(runtime)),
        }
    }

    pub fn reload_from_env(&self, env_map: &HashMap<String, String>) {
        let new_state = build_runtime_state(env_map, self.state_path_override.as_ref());
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        *guard = new_state;
    }

    pub async fn list_tools(&self, timeout_ms: u64) -> Result<Value, (i64, String)> {
        let (remote_enabled, cfg_timeout_ms, max_attempts, retry_delay_ms) = {
            let guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            (
                guard.remote_tools_list_enabled,
                guard.list_timeout_ms,
                guard.list_max_attempts,
                guard.retry_delay_ms,
            )
        };

        if !remote_enabled {
            return Ok(fallback_tools_list());
        }

        let effective_timeout_ms = cfg_timeout_ms.min(timeout_ms);
        match self
            .post_remote_mcp_with_pool(
                "tools/list",
                &json!({}),
                effective_timeout_ms,
                max_attempts,
                retry_delay_ms,
            )
            .await
        {
            Ok(result) => {
                let has_tools = result
                    .get("tools")
                    .and_then(Value::as_array)
                    .map(|arr| !arr.is_empty())
                    .unwrap_or(false);
                if has_tools {
                    return Ok(result);
                }
            }
            Err((_, msg)) => {
                eprintln!("[exa-stateless] tools/list fallback: {}", msg);
            }
        }

        Ok(fallback_tools_list())
    }

    pub async fn call_tool(&self, params: &Value, timeout_ms: u64) -> Result<Value, (i64, String)> {
        let (cfg_timeout_ms, max_attempts, retry_delay_ms) = {
            let guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            (
                guard.call_timeout_ms,
                guard.call_max_attempts,
                guard.retry_delay_ms,
            )
        };

        let effective_timeout_ms = cfg_timeout_ms.min(timeout_ms);
        self.post_remote_mcp_with_pool(
            "tools/call",
            params,
            effective_timeout_ms,
            max_attempts,
            retry_delay_ms,
        )
        .await
    }

    async fn post_remote_mcp_with_pool(
        &self,
        method: &str,
        params: &Value,
        timeout_ms: u64,
        max_attempts: usize,
        retry_delay_ms: u64,
    ) -> Result<Value, (i64, String)> {
        if timeout_ms == 0 {
            return Err((
                REQUEST_TIMEOUT_ERROR_CODE,
                format!("Exa {} timed out before dispatch", method),
            ));
        }

        let deadline = Instant::now() + Duration::from_millis(timeout_ms);
        let mut attempted_ids: HashSet<String> = HashSet::new();
        let mut last_result: Option<Value> = None;
        let mut last_error: Option<RemoteCallError> = None;
        let mut forbidden_attempts: usize = 0;
        let mut stopped_by_forbidden_cap = false;

        loop {
            if Instant::now() >= deadline {
                break;
            }

            let selection = {
                let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
                guard.pool.select(&attempted_ids, now_epoch_ms())
            };
            let Some(selection) = selection else {
                break;
            };

            attempted_ids.insert(selection.endpoint.id.clone());
            let mut in_flight_guard =
                HalfOpenGuard::new(self.inner.clone(), selection.endpoint.id.clone());

            match post_remote_mcp(
                &self.client,
                &selection.endpoint,
                method,
                params,
                deadline,
                max_attempts,
                retry_delay_ms,
            )
            .await
            {
                Ok(result) => {
                    if let Some(failure) = classify_exa_tool_result(&result) {
                        {
                            let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
                            guard.pool.report_failure(
                                &selection,
                                &failure,
                                now_epoch_ms(),
                                fastrand::f64(),
                            );
                        }
                        in_flight_guard.disarm();
                        eprintln!(
                            "[exa-stateless] {} {} -> {}",
                            selection.endpoint.name,
                            failure.kind.as_str(),
                            failure.reason
                        );
                        last_result = Some(result);
                        if failure.kind == ExaFailureKind::Forbidden {
                            forbidden_attempts += 1;
                            if forbidden_attempts >= MAX_FORBIDDEN_CREDENTIALS_PER_CALL {
                                stopped_by_forbidden_cap = true;
                                eprintln!(
                                    "[exa-stateless] {} stopping failover after {} forbidden responses",
                                    method, forbidden_attempts
                                );
                                break;
                            }
                        }
                        continue;
                    }

                    {
                        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
                        guard.pool.report_success(&selection, now_epoch_ms());
                    }
                    in_flight_guard.disarm();
                    return Ok(result);
                }
                Err(err) => {
                    let failure_text = err.exa_body.as_deref().unwrap_or(&err.message);
                    if let Some(failure) = classify_exa_failure(failure_text, err.exa_status) {
                        {
                            let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
                            guard.pool.report_failure(
                                &selection,
                                &failure,
                                now_epoch_ms(),
                                fastrand::f64(),
                            );
                        }
                        in_flight_guard.disarm();
                        eprintln!(
                            "[exa-stateless] {} {} -> {}",
                            selection.endpoint.name,
                            failure.kind.as_str(),
                            failure.reason
                        );
                        last_error = Some(err);
                        if failure.kind == ExaFailureKind::Forbidden {
                            forbidden_attempts += 1;
                            if forbidden_attempts >= MAX_FORBIDDEN_CREDENTIALS_PER_CALL {
                                stopped_by_forbidden_cap = true;
                                eprintln!(
                                    "[exa-stateless] {} stopping failover after {} forbidden responses",
                                    method, forbidden_attempts
                                );
                                break;
                            }
                        }
                        continue;
                    }

                    {
                        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
                        guard.pool.release(&selection);
                    }
                    in_flight_guard.disarm();
                    return Err(err.into_rpc_error());
                }
            }
        }

        if stopped_by_forbidden_cap {
            if let Some(err) = last_error {
                return Err(err.into_rpc_error());
            }
            if let Some(res) = last_result {
                return Ok(res);
            }
        }

        let public_endpoint = {
            let guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            guard.config.public_endpoint.clone()
        };

        if let Some(pub_ep) = public_endpoint {
            if Instant::now() < deadline {
                eprintln!("[exa-stateless] {} using public fallback", method);
                return post_remote_mcp(
                    &self.client,
                    &pub_ep,
                    method,
                    params,
                    deadline,
                    max_attempts,
                    retry_delay_ms,
                )
                .await
                .map_err(|e| e.into_rpc_error());
            }
        }

        if let Some(res) = last_result {
            return Ok(res);
        }
        if let Some(err) = last_error {
            return Err(err.into_rpc_error());
        }
        if Instant::now() >= deadline {
            return Err((
                REQUEST_TIMEOUT_ERROR_CODE,
                format!("Exa {} timed out", method),
            ));
        }
        Err((
            -32603,
            "No Exa endpoint is currently available".to_string(),
        ))
    }

    #[cfg(test)]
    fn with_no_proxy_client(mut self) -> Self {
        self.client = reqwest::Client::builder()
            .no_proxy()
            .build()
            .expect("failed to build test no_proxy reqwest client");
        self
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use bytes::Bytes;
    use http_body_util::{BodyExt, Full};
    use hyper::server::conn::http1;
    use hyper::service::service_fn;
    use hyper::{Request, Response, StatusCode};
    use hyper_util::rt::TokioIo;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tokio::net::TcpListener;

    struct TempDirGuard(PathBuf);

    impl TempDirGuard {
        fn new(prefix: &str) -> Self {
            let dir = std::env::temp_dir().join(format!("{}-{}", prefix, uuid::Uuid::new_v4()));
            fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }

        fn state_path(&self) -> PathBuf {
            self.0.join("exa-key-pool-state.json")
        }
    }

    impl Drop for TempDirGuard {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    async fn spawn_mock_http_server<F>(handler: F) -> (String, tokio::task::JoinHandle<()>)
    where
        F: Fn(Option<String>, String) -> (u16, String, String) + Send + Sync + 'static,
    {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let handler = Arc::new(handler);
        let task = tokio::spawn(async move {
            loop {
                let Ok((stream, _)) = listener.accept().await else {
                    break;
                };
                let io = TokioIo::new(stream);
                let h = handler.clone();
                tokio::spawn(async move {
                    let svc = service_fn(move |req: Request<hyper::body::Incoming>| {
                        let h = h.clone();
                        async move {
                            let api_key = req
                                .headers()
                                .get("x-api-key")
                                .and_then(|v| v.to_str().ok())
                                .map(str::to_string);
                            let body_bytes = req
                                .into_body()
                                .collect()
                                .await
                                .map(|c| c.to_bytes())
                                .unwrap_or_default();
                            let body_str = String::from_utf8_lossy(&body_bytes).to_string();
                            let (status, ct, resp_body) = h(api_key, body_str);
                            let resp = Response::builder()
                                .status(StatusCode::from_u16(status).unwrap_or(StatusCode::OK))
                                .header("content-type", ct)
                                .body(Full::new(Bytes::from(resp_body)))
                                .unwrap();
                            Ok::<_, std::convert::Infallible>(resp)
                        }
                    });
                    let _ = http1::Builder::new().serve_connection(io, svc).await;
                });
            }
        });
        (format!("http://{}/mcp", addr), task)
    }

    #[test]
    fn config_merges_legacy_query_key_and_deduplicates_keys() {
        let mut env = HashMap::new();
        env.insert(
            "EXA_MCP_REMOTE_URL".to_string(),
            "https://mcp.exa.ai/mcp?exaApiKey=legacy-key-1&tools=web_search_exa".to_string(),
        );
        env.insert(
            "EXA_MCP_API_KEYS".to_string(),
            "pool-key-2, legacy-key-1; pool-key-3\npool-key-2".to_string(),
        );
        env.insert("EXA_MCP_PUBLIC_FALLBACK_ENABLED".to_string(), "1".to_string());

        let cfg = build_exa_endpoint_config(&env, None);
        assert_eq!(cfg.endpoints.len(), 3);
        assert_eq!(cfg.endpoints[0].api_key, "legacy-key-1");
        assert_eq!(cfg.endpoints[1].api_key, "pool-key-2");
        assert_eq!(cfg.endpoints[2].api_key, "pool-key-3");
        assert_eq!(
            cfg.endpoints[0].url,
            "https://mcp.exa.ai/mcp?tools=web_search_exa"
        );
        assert_eq!(cfg.endpoints[0].id, fingerprint_api_key("legacy-key-1"));
        assert_eq!(cfg.endpoints[0].id.len(), 10);
        assert_eq!(
            cfg.endpoints[0].name,
            format!("key-1-{}", cfg.endpoints[0].id)
        );
        assert_eq!(
            cfg.endpoints[1].name,
            format!("key-2-{}", cfg.endpoints[1].id)
        );
        assert!(cfg.public_endpoint.is_some());
        assert_eq!(cfg.cooldown_ms, DEFAULT_KEY_COOLDOWN_MS);
        assert_eq!(cfg.cooldown_jitter_ms, DEFAULT_KEY_COOLDOWN_JITTER_MS);
        assert_eq!(cfg.rate_limit_cooldown_ms, DEFAULT_RATE_LIMIT_COOLDOWN_MS);
        assert_eq!(cfg.forbidden_cooldown_ms, DEFAULT_FORBIDDEN_COOLDOWN_MS);

        env.insert("EXA_MCP_PUBLIC_FALLBACK_ENABLED".to_string(), "0".to_string());
        let cfg_no_pub = build_exa_endpoint_config(&env, None);
        assert!(cfg_no_pub.public_endpoint.is_none());
    }

    #[test]
    fn legacy_without_key_strips_query_cleanly_and_creates_legacy_public() {
        let mut env = HashMap::new();
        env.insert(
            "EXA_MCP_REMOTE_URL".to_string(),
            "https://example.exa.local/mcp".to_string(),
        );
        let cfg = build_exa_endpoint_config(&env, None);
        assert_eq!(cfg.endpoints.len(), 1);
        assert_eq!(cfg.endpoints[0].id, "legacy-public");
        assert_eq!(cfg.endpoints[0].name, "legacy-public");
        assert!(cfg.endpoints[0].is_public);
        assert_eq!(cfg.endpoints[0].url, "https://example.exa.local/mcp");

        let (clean_url, key) = normalize_remote_url(
            "https://mcp.exa.ai/mcp?exaApiKey=only-key",
            DEFAULT_EXA_REMOTE_URL,
        );
        assert_eq!(clean_url, "https://mcp.exa.ai/mcp");
        assert_eq!(key, "only-key");
    }

    #[test]
    fn classify_failure_and_tool_result_distinguish_target_page_errors() {
        assert_eq!(
            classify_exa_failure("payment required", Some(402)),
            Some(ExaFailure {
                kind: ExaFailureKind::Quota,
                reason: "NO_MORE_CREDITS"
            })
        );
        assert_eq!(
            classify_exa_failure("API_KEY_BUDGET_EXCEEDED for org", Some(200)),
            Some(ExaFailure {
                kind: ExaFailureKind::Quota,
                reason: "NO_MORE_CREDITS"
            })
        );
        assert_eq!(
            classify_exa_failure("slow down", Some(429)),
            Some(ExaFailure {
                kind: ExaFailureKind::RateLimit,
                reason: "RATE_LIMITED"
            })
        );
        assert_eq!(
            classify_exa_failure("Invalid Exa API_KEY supplied", None),
            Some(ExaFailure {
                kind: ExaFailureKind::Auth,
                reason: "UNAUTHORIZED"
            })
        );
        assert_eq!(
            classify_exa_failure("forbidden", Some(403)),
            Some(ExaFailure {
                kind: ExaFailureKind::Forbidden,
                reason: "FORBIDDEN"
            })
        );
        assert_eq!(classify_exa_failure("internal server error", Some(500)), None);

        // Target webpage 401/403/ACCESS_DENIED in tool result MUST NOT be treated as Exa auth failure
        for target_err in [
            "Failed to fetch https://example.com: HTTP 401 Unauthorized",
            "Target website returned 403 Forbidden (ACCESS_DENIED)",
            "Cloudflare ACCESS_DENIED for target URL",
        ] {
            let res = json!({
                "isError": true,
                "content": [{ "type": "text", "text": target_err }]
            });
            assert_eq!(
                classify_exa_tool_result(&res),
                None,
                "should not misclassify target error: {}",
                target_err
            );
        }

        // Explicit Exa tool errors ARE classified
        let quota_res = json!({
            "isError": true,
            "content": [{ "type": "text", "text": "You have exceeded your credits limit (NO_MORE_CREDITS)" }]
        });
        assert_eq!(
            classify_exa_tool_result(&quota_res),
            Some(ExaFailure {
                kind: ExaFailureKind::Quota,
                reason: "NO_MORE_CREDITS"
            })
        );
        let auth_res = json!({
            "isError": true,
            "content": [{ "type": "text", "text": "INVALID_API_KEY: check your credential" }]
        });
        assert_eq!(
            classify_exa_tool_result(&auth_res),
            Some(ExaFailure {
                kind: ExaFailureKind::Auth,
                reason: "UNAUTHORIZED"
            })
        );
        // Non-error result never triggers failure classification
        let ok_res = json!({
            "isError": false,
            "content": [{ "type": "text", "text": "NO_MORE_CREDITS docs page" }]
        });
        assert_eq!(classify_exa_tool_result(&ok_res), None);
    }

    #[test]
    fn pool_migrates_legacy_disabled_forbidden_to_open_zero() {
        let tmp = TempDirGuard::new("exa-pool-migrate");
        let state_path = tmp.state_path();
        let id1 = fingerprint_api_key("key-forbidden");
        let id2 = fingerprint_api_key("key-auth");

        let mut legacy_endpoints = serde_json::Map::new();
        legacy_endpoints.insert(
            id1.clone(),
            json!({
                "status": "disabled",
                "reason": "FORBIDDEN",
                "openUntil": 9999999999999i64,
                "lastFailureAt": "2026-01-01T00:00:00.000Z",
                "lastSuccessAt": null
            }),
        );
        legacy_endpoints.insert(
            id2.clone(),
            json!({
                "status": "disabled",
                "reason": "UNAUTHORIZED",
                "openUntil": 0,
                "lastFailureAt": "2026-01-01T00:00:00.000Z",
                "lastSuccessAt": null
            }),
        );
        let legacy_json = json!({
            "version": 1,
            "nextIndex": 0,
            "endpoints": Value::Object(legacy_endpoints),
        });
        fs::write(&state_path, format!("\u{FEFF}{}\n", legacy_json)).unwrap();

        let endpoints = vec![
            ExaEndpoint {
                id: id1.clone(),
                name: format!("key-1-{}", id1),
                url: DEFAULT_EXA_REMOTE_URL.to_string(),
                api_key: "key-forbidden".to_string(),
                is_public: false,
            },
            ExaEndpoint {
                id: id2.clone(),
                name: format!("key-2-{}", id2),
                url: DEFAULT_EXA_REMOTE_URL.to_string(),
                api_key: "key-auth".to_string(),
                is_public: false,
            },
        ];

        let mut pool = ExaKeyPool::new(
            endpoints,
            Some(state_path),
            DEFAULT_KEY_COOLDOWN_MS,
            DEFAULT_KEY_COOLDOWN_JITTER_MS,
            DEFAULT_RATE_LIMIT_COOLDOWN_MS,
            DEFAULT_FORBIDDEN_COOLDOWN_MS,
        );

        assert_eq!(pool.state.endpoints[&id1].status, "open");
        assert_eq!(pool.state.endpoints[&id1].open_until, 0);
        assert_eq!(pool.state.endpoints[&id2].status, "disabled");

        let sel = pool.select(&HashSet::new(), 1_700_000_000_000).unwrap();
        assert_eq!(sel.endpoint.id, id1);
        assert!(sel.probe);

        // While half-open probe is in flight, the same endpoint cannot be selected again
        assert!(pool.select(&HashSet::new(), 1_700_000_000_000).is_none());

        // Reporting success restores healthy and clears half-open
        pool.report_success(&sel, 1_700_000_001_000);
        assert_eq!(pool.state.endpoints[&id1].status, "healthy");
        assert_eq!(pool.state.endpoints[&id1].reason, None);
        assert_eq!(pool.state.endpoints[&id1].open_until, 0);
    }

    #[test]
    fn pool_cooldown_jitter_and_persisted_schema() {
        let tmp = TempDirGuard::new("exa-pool-jitter");
        let state_path = tmp.state_path();
        let id1 = fingerprint_api_key("k1");
        let endpoints = vec![ExaEndpoint {
            id: id1.clone(),
            name: format!("key-1-{}", id1),
            url: DEFAULT_EXA_REMOTE_URL.to_string(),
            api_key: "k1".to_string(),
            is_public: false,
        }];
        let mut pool = ExaKeyPool::new(
            endpoints,
            Some(state_path.clone()),
            10_000,
            2_000,
            60_000,
            900_000,
        );
        let now = 1_700_000_000_000i64;
        let sel = pool.select(&HashSet::new(), now).unwrap();

        // random_unit = 0.0 -> -jitter => 10_000 - 2_000 = 8_000
        pool.report_failure(
            &sel,
            &ExaFailure {
                kind: ExaFailureKind::Quota,
                reason: "NO_MORE_CREDITS",
            },
            now,
            0.0,
        );
        assert_eq!(pool.state.endpoints[&id1].status, "open");
        assert_eq!(pool.state.endpoints[&id1].open_until, now + 8_000);

        // Persisted file matches JS v1 schema
        let persisted_raw = fs::read_to_string(&state_path).unwrap();
        let persisted: PoolStateFile = serde_json::from_str(&persisted_raw).unwrap();
        assert_eq!(persisted.version, 1);
        assert_eq!(persisted.endpoints[&id1].open_until, now + 8_000);

        // random_unit = 1.0 -> +jitter => 10_000 + 2_000 = 12_000
        pool.report_failure(
            &sel,
            &ExaFailure {
                kind: ExaFailureKind::Quota,
                reason: "NO_MORE_CREDITS",
            },
            now,
            1.0,
        );
        assert_eq!(pool.state.endpoints[&id1].open_until, now + 12_000);

        // Forbidden uses forbidden_cooldown_ms without jitter
        pool.report_failure(
            &sel,
            &ExaFailure {
                kind: ExaFailureKind::Forbidden,
                reason: "FORBIDDEN",
            },
            now,
            0.0,
        );
        assert_eq!(pool.state.endpoints[&id1].open_until, now + 900_000);
    }

    #[test]
    fn parse_mcp_response_handles_json_sse_empty_and_truncated() {
        let ok_json =
            parse_mcp_response(r#"{"jsonrpc":"2.0","id":1,"result":{"ok":true}}"#, "application/json")
                .unwrap();
        assert_eq!(ok_json["result"]["ok"], true);

        let ok_sse = parse_mcp_response(
            "event: message\r\ndata: {\"jsonrpc\":\"2.0\",\r\ndata: \"id\":1,\"result\":{\"sse\":true}}\r\n\r\n",
            "text/event-stream",
        )
        .unwrap();
        assert_eq!(ok_sse["result"]["sse"], true);

        let empty_json_err = parse_mcp_response("   ", "application/json").unwrap_err();
        assert!(empty_json_err.retryable);
        assert_eq!(empty_json_err.code.as_deref(), Some("EXA_EMPTY_RESPONSE"));

        let empty_html_err = parse_mcp_response("   ", "text/html").unwrap_err();
        assert!(!empty_html_err.retryable);

        let trunc_err =
            parse_mcp_response(r#"{"jsonrpc":"2.0","id":1,"result":{"val":"cut"#, "application/json")
                .unwrap_err();
        assert!(trunc_err.retryable);
        assert_eq!(trunc_err.code.as_deref(), Some("EXA_TRUNCATED_JSON"));

        let html_err =
            parse_mcp_response("<html><body>502 Bad Gateway</body></html>", "text/html")
                .unwrap_err();
        assert!(!html_err.retryable);
    }

    #[test]
    fn redact_secrets_masks_query_and_env_keys() {
        let raw = "failed https://mcp.exa.ai/mcp?exaApiKey=secret-abc-123&x=1 with EXA_API_KEY=\"abcdefghijklmnop1234\"";
        let redacted = redact_secrets(raw);
        assert!(!redacted.contains("secret-abc-123"));
        assert!(!redacted.contains("abcdefghijklmnop1234"));
        assert!(redacted.contains("exaApiKey=<redacted>&x=1"));
        assert!(redacted.contains("EXA_API_KEY=\"<redacted>\""));
    }

    #[tokio::test]
    async fn list_tools_default_returns_fallback_and_remote_mode_works() {
        let tmp = TempDirGuard::new("exa-list-tools");
        let calls = Arc::new(AtomicUsize::new(0));
        let calls_clone = calls.clone();
        let (url, server) = spawn_mock_http_server(move |_key, _body| {
            let n = calls_clone.fetch_add(1, Ordering::SeqCst);
            if n == 0 {
                (
                    200,
                    "application/json".to_string(),
                    json!({
                        "jsonrpc": "2.0",
                        "id": 1,
                        "result": {
                            "tools": [{ "name": "remote_custom_tool" }]
                        }
                    })
                    .to_string(),
                )
            } else {
                (500, "text/plain".to_string(), "upstream down".to_string())
            }
        })
        .await;

        let mut env = HashMap::new();
        env.insert("EXA_MCP_REMOTE_BASE_URL".to_string(), url.clone());
        env.insert("EXA_MCP_API_KEYS".to_string(), "test-key-1".to_string());

        // Default mode: does not call remote server, returns fallback tools
        let engine = ExaBuiltinEngine::new(&env, Some(tmp.state_path())).with_no_proxy_client();
        let res = engine.list_tools(5_000).await.unwrap();
        assert_eq!(calls.load(Ordering::SeqCst), 0);
        let tools = res["tools"].as_array().unwrap();
        assert_eq!(tools.len(), 2);
        assert_eq!(tools[0]["name"], "web_search_exa");
        assert_eq!(tools[1]["name"], "web_fetch_exa");

        // Remote mode enabled: first call gets remote tools, second call falls back on 500
        env.insert("EXA_STATELESS_REMOTE_TOOLS_LIST".to_string(), "1".to_string());
        engine.reload_from_env(&env);
        let remote_res = engine.list_tools(5_000).await.unwrap();
        assert_eq!(remote_res["tools"][0]["name"], "remote_custom_tool");

        let fallback_res = engine.list_tools(5_000).await.unwrap();
        assert_eq!(fallback_res["tools"][0]["name"], "web_search_exa");
        assert_eq!(calls.load(Ordering::SeqCst), 2);

        server.abort();
    }

    #[tokio::test]
    async fn call_tool_failover_quota_then_success_via_sse() {
        let tmp = TempDirGuard::new("exa-failover-quota");
        let seen_keys = Arc::new(Mutex::new(Vec::<Option<String>>::new()));
        let seen_clone = seen_keys.clone();

        let (url, server) = spawn_mock_http_server(move |key, _body| {
            seen_clone.lock().unwrap().push(key.clone());
            match key.as_deref() {
                Some("key-quota") => (
                    402,
                    "application/json".to_string(),
                    r#"{"error":"NO_MORE_CREDITS"}"#.to_string(),
                ),
                Some("key-good") => (
                    200,
                    "text/event-stream".to_string(),
                    "event: message\ndata: {\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"content\":[{\"type\":\"text\",\"text\":\"ok-from-key-good\"}]}}\n\n"
                        .to_string(),
                ),
                _ => (500, "text/plain".to_string(), "unexpected key".to_string()),
            }
        })
        .await;

        let mut env = HashMap::new();
        env.insert("EXA_MCP_REMOTE_BASE_URL".to_string(), url);
        env.insert(
            "EXA_MCP_API_KEYS".to_string(),
            "key-quota, key-good".to_string(),
        );
        env.insert("EXA_STATELESS_RETRY_DELAY_MS".to_string(), "10".to_string());

        let engine = ExaBuiltinEngine::new(&env, Some(tmp.state_path())).with_no_proxy_client();
        let result = engine
            .call_tool(
                &json!({ "name": "web_search_exa", "arguments": { "query": "rust" } }),
                10_000,
            )
            .await
            .unwrap();
        assert_eq!(result["content"][0]["text"], "ok-from-key-good");
        assert_eq!(
            *seen_keys.lock().unwrap(),
            vec![Some("key-quota".to_string()), Some("key-good".to_string())]
        );

        let persisted: PoolStateFile =
            serde_json::from_str(&fs::read_to_string(tmp.state_path()).unwrap()).unwrap();
        assert_eq!(
            persisted.endpoints[&fingerprint_api_key("key-quota")].status,
            "open"
        );
        assert_eq!(
            persisted.endpoints[&fingerprint_api_key("key-good")].status,
            "healthy"
        );

        server.abort();
    }

    #[tokio::test]
    async fn call_tool_stops_after_two_forbidden_without_public_fallback() {
        let tmp = TempDirGuard::new("exa-forbidden-cap");
        let seen_keys = Arc::new(Mutex::new(Vec::<Option<String>>::new()));
        let seen_clone = seen_keys.clone();

        let (url, server) = spawn_mock_http_server(move |key, _body| {
            seen_clone.lock().unwrap().push(key.clone());
            if key.is_none() {
                (
                    200,
                    "application/json".to_string(),
                    r#"{"jsonrpc":"2.0","id":1,"result":{"content":[{"type":"text","text":"public-should-not-run"}]}}"#
                        .to_string(),
                )
            } else {
                (403, "application/json".to_string(), "Forbidden".to_string())
            }
        })
        .await;

        let mut env = HashMap::new();
        env.insert("EXA_MCP_REMOTE_BASE_URL".to_string(), url);
        env.insert(
            "EXA_MCP_API_KEYS".to_string(),
            "k1, k2, k3".to_string(),
        );
        env.insert("EXA_MCP_PUBLIC_FALLBACK_ENABLED".to_string(), "1".to_string());

        let engine = ExaBuiltinEngine::new(&env, Some(tmp.state_path())).with_no_proxy_client();
        let err = engine
            .call_tool(
                &json!({ "name": "web_search_exa", "arguments": { "query": "blocked" } }),
                10_000,
            )
            .await
            .unwrap_err();
        assert_eq!(err.0, -32603);
        assert!(err.1.contains("403"));
        // Must have stopped after exactly 2 forbidden credentials and NEVER tried k3 or public (None)
        assert_eq!(
            *seen_keys.lock().unwrap(),
            vec![Some("k1".to_string()), Some("k2".to_string())]
        );

        server.abort();
    }

    #[tokio::test]
    async fn call_tool_retries_empty_and_truncated_json_until_success() {
        let tmp = TempDirGuard::new("exa-retry-transient");
        let attempt_counter = Arc::new(AtomicUsize::new(0));
        let counter_clone = attempt_counter.clone();

        let (url, server) = spawn_mock_http_server(move |_key, _body| {
            let n = counter_clone.fetch_add(1, Ordering::SeqCst);
            match n {
                0 => (200, "application/json".to_string(), "".to_string()),
                1 => (
                    200,
                    "application/json".to_string(),
                    r#"{"jsonrpc":"2.0","id":1,"result":{"content":[{"type":"text","text":"trun"#.to_string(),
                ),
                _ => (
                    200,
                    "application/json".to_string(),
                    r#"{"jsonrpc":"2.0","id":1,"result":{"content":[{"type":"text","text":"recovered"}]}}"#
                        .to_string(),
                ),
            }
        })
        .await;

        let mut env = HashMap::new();
        env.insert("EXA_MCP_REMOTE_BASE_URL".to_string(), url);
        env.insert("EXA_MCP_API_KEYS".to_string(), "retry-key".to_string());
        env.insert("EXA_STATELESS_RETRY_DELAY_MS".to_string(), "5".to_string());
        env.insert("EXA_STATELESS_CALL_MAX_ATTEMPTS".to_string(), "5".to_string());

        let engine = ExaBuiltinEngine::new(&env, Some(tmp.state_path())).with_no_proxy_client();
        let res = engine
            .call_tool(
                &json!({ "name": "web_search_exa", "arguments": { "query": "retry" } }),
                10_000,
            )
            .await
            .unwrap();
        assert_eq!(res["content"][0]["text"], "recovered");
        assert_eq!(attempt_counter.load(Ordering::SeqCst), 3);

        server.abort();
    }

    #[tokio::test]
    async fn call_tool_uses_public_fallback_and_reload_updates_keys() {
        let tmp = TempDirGuard::new("exa-public-and-reload");
        let seen_keys = Arc::new(Mutex::new(Vec::<Option<String>>::new()));
        let seen_clone = seen_keys.clone();

        let (url, server) = spawn_mock_http_server(move |key, _body| {
            seen_clone.lock().unwrap().push(key.clone());
            match key.as_deref() {
                Some("exhausted-key") => (
                    402,
                    "application/json".to_string(),
                    r#"{"error":"NO_MORE_CREDITS"}"#.to_string(),
                ),
                None => (
                    200,
                    "application/json".to_string(),
                    r#"{"jsonrpc":"2.0","id":1,"result":{"content":[{"type":"text","text":"ok-from-public"}]}}"#
                        .to_string(),
                ),
                Some("reloaded-key") => (
                    200,
                    "application/json".to_string(),
                    r#"{"jsonrpc":"2.0","id":1,"result":{"content":[{"type":"text","text":"ok-from-reloaded"}]}}"#
                        .to_string(),
                ),
                _ => (500, "text/plain".to_string(), "unexpected".to_string()),
            }
        })
        .await;

        let mut env = HashMap::new();
        env.insert("EXA_MCP_REMOTE_BASE_URL".to_string(), url.clone());
        env.insert("EXA_MCP_API_KEYS".to_string(), "exhausted-key".to_string());
        env.insert("EXA_MCP_PUBLIC_FALLBACK_ENABLED".to_string(), "1".to_string());

        let engine = ExaBuiltinEngine::new(&env, Some(tmp.state_path())).with_no_proxy_client();
        let res1 = engine
            .call_tool(
                &json!({ "name": "web_search_exa", "arguments": { "query": "fallback" } }),
                10_000,
            )
            .await
            .unwrap();
        assert_eq!(res1["content"][0]["text"], "ok-from-public");

        // Reload with fresh key and verify state_path_override is preserved
        env.insert("EXA_MCP_API_KEYS".to_string(), "reloaded-key".to_string());
        engine.reload_from_env(&env);
        let res2 = engine
            .call_tool(
                &json!({ "name": "web_search_exa", "arguments": { "query": "after-reload" } }),
                10_000,
            )
            .await
            .unwrap();
        assert_eq!(res2["content"][0]["text"], "ok-from-reloaded");
        assert_eq!(
            *seen_keys.lock().unwrap(),
            vec![
                Some("exhausted-key".to_string()),
                None,
                Some("reloaded-key".to_string()),
            ]
        );

        server.abort();
    }

    #[test]
    fn engine_and_async_futures_are_send_sync() {
        fn assert_send_sync<T: Send + Sync>() {}
        fn assert_future_send<F: std::future::Future + Send>(_: &F) {}

        assert_send_sync::<ExaBuiltinEngine>();
        let tmp = TempDirGuard::new("exa-send-check");
        let engine = ExaBuiltinEngine::new(&HashMap::new(), Some(tmp.state_path()));
        let list_fut = engine.list_tools(1_000);
        assert_future_send(&list_fut);
        let params = json!({ "name": "web_search_exa", "arguments": { "query": "test" } });
        let call_fut = engine.call_tool(&params, 1_000);
        assert_future_send(&call_fut);
    }
}
