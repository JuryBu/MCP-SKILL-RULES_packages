//! Consolidated Rust Core Engine (`CoreEngine`) wiring all 14 MCP tools,
//! SQLite `CoreStore`, native host/channel clients, pluggable M4 `RelayBridge`,
//! lock-free event wakeup broadcasts, and background dispatch/event loops.

pub mod ag_recovery;
pub mod attachment_cleanup;
pub mod auth;
pub mod board_notifier;
pub mod boards;
pub mod channels;
pub mod codex_batch;
pub mod codex_delivery;
pub mod contacts;
pub mod delivery_policy;
pub mod dispatch_plan;
pub mod errors;
pub mod event_matcher;
pub mod events;
pub mod inbound_relay;
pub mod local_file_provider;
pub mod messaging;
pub mod pending_control;
pub mod relay_bridge;
pub mod relay_control;
pub mod reply_forwarder;
pub mod reply_overdue;
pub mod status;

use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, RwLock};
use std::time::{Duration, Instant};

use futures_util::future::BoxFuture;
use serde_json::{json, Value};
use tokio::sync::{broadcast, Notify, Semaphore};
use tokio_util::sync::CancellationToken;

use crate::serve::channels::catlink::CatLinkClient;
use crate::serve::channels::napcat_mcp::{NapcatMcpClient, NapcatMcpConfig};
use crate::serve::channels::onebot::OneBotClient;
use crate::serve::config::{
    AntigravityRecoveryConfig, BoardsDeploymentConfig, DeploymentConfig, EventsDeploymentConfig,
    PrincipalConfig, ScopeConfig, ServiceConfig,
};
use crate::serve::engine::auth::resolve_caller_identity;
use crate::serve::engine::contacts::AddressBookState;
use crate::serve::engine::errors::{ok_output, ok_output_with_text, EngineError};
use crate::serve::hosts::antigravity::AntigravityLsClient;
use crate::serve::hosts::codex::CodexProxyClient;
use crate::serve::http::{CoreToolHandler, ToolCallContext, ToolCallOutput};
use crate::serve::relay::{RelaySendRequest, RelaySendResult};
use crate::serve::store::{CoreStore, StoreIdentity};

/// Pluggable async bridge to Codex M4 `FallbackRelayTransport` for cross-machine routing.
pub trait RelayBridge: Send + Sync + 'static {
    fn send_frame(
        &self,
        req: RelaySendRequest,
    ) -> BoxFuture<'static, Result<RelaySendResult, EngineError>>;

    fn query_remote_status(
        &self,
        target_machine: &str,
        target: &StoreIdentity,
    ) -> BoxFuture<'static, Result<Value, EngineError>>;

    fn query_remote_list(
        &self,
        target_machine: &str,
        host: &str,
        surface: &str,
        limit: usize,
        query: Option<&str>,
        cursor: Option<&str>,
    ) -> BoxFuture<'static, Result<Value, EngineError>>;

    fn query_remote_snapshot(
        &self,
        target_machine: &str,
        caller: &StoreIdentity,
        target: &StoreIdentity,
        max_turns: usize,
    ) -> BoxFuture<'static, Result<Value, EngineError>>;

    fn send_remote_message_control(
        &self,
        _target_machine: &str,
        _caller: &StoreIdentity,
        _meta: Value,
        _body_patch: Value,
    ) -> BoxFuture<'static, Result<Value, EngineError>> {
        Box::pin(async {
            Err(EngineError::new(
                "unsupported_op",
                "当前跨机中继实现不支持远程待发消息控制",
            ))
        })
    }
}

#[derive(Debug, Clone)]
pub struct ChannelAttachmentLedgerEntry {
    pub binding_id: String,
    pub target_key: String,
    pub message_id: String,
    pub principal_id: String,
    pub caller_key: String,
    pub issued_at: Instant,
}

#[derive(Debug, Clone, Default)]
pub struct RelayPeerInboundPolicy {
    pub inbound_scopes: Vec<ScopeConfig>,
    pub inbound_targets: Vec<String>,
    pub status_targets: Vec<String>,
    pub status_hosts: Vec<ScopeConfig>,
    /// `None` = not configured (falls back to `inbound_scopes`); `Some(vec)` = explicit narrowing (empty = deny all).
    pub directory_scopes: Option<Vec<ScopeConfig>>,
    /// `None` = not configured (falls back to `inbound_scopes`); `Some(vec)` = explicit narrowing (empty = deny all).
    pub snapshot_scopes: Option<Vec<crate::serve::config::HostSnapshotScopeConfig>>,
    pub allow_status: bool,
    pub allow_directory: bool,
}

#[derive(Debug, Clone)]
pub struct QqOfflineRuntimeConfig {
    pub enabled: bool,
    pub failure_threshold: u32,
    pub min_offline_duration_ms: u64,
    pub duration_failure_floor: u32,
    pub alert_cooldown_ms: u64,
    pub principal_id: String,
    pub caller: StoreIdentity,
    pub target: StoreIdentity,
}

#[derive(Debug, Default)]
struct QqOfflineTracker {
    consecutive_failures: u32,
    first_failure_at: Option<Instant>,
    last_alert_at: Option<Instant>,
    alert_count: u32,
}

pub struct CoreEngine {
    pub store: Arc<Mutex<CoreStore>>,
    store_async_mutex: Arc<tokio::sync::Mutex<()>>,
    pub config: Arc<ServiceConfig>,
    pub state_dir: PathBuf,
    pub local_machine_id: String,
    pub address_book: Option<Arc<AddressBookState>>,
    pub boards_config: Option<BoardsDeploymentConfig>,
    pub events_config: Option<EventsDeploymentConfig>,
    pub webhook_event_caller: Option<StoreIdentity>,
    pub qq_offline_config: Option<QqOfflineRuntimeConfig>,
    pub ag_recovery_config: AntigravityRecoveryConfig,
    pub ag_recovery_state: Arc<ag_recovery::AgRecoveryState>,
    pub ag_client: Option<Arc<AntigravityLsClient>>,
    codex_clients: RwLock<HashMap<String, Arc<CodexProxyClient>>>,
    pub napcat_mcp_clients: HashMap<String, Arc<NapcatMcpClient>>,
    pub onebot_clients: HashMap<String, Arc<OneBotClient>>,
    pub catlink_clients: HashMap<String, Arc<CatLinkClient>>,
    pub catlink_attachment_roots: HashMap<String, Vec<String>>,
    relay_bridge: RwLock<Option<Arc<dyn RelayBridge>>>,
    relay_bootstrap_pending: AtomicBool,
    relay_ready_notify: Arc<Notify>,
    relay_bootstrap_waiting_deliveries: Mutex<HashSet<String>>,
    relay_peer_policies: RwLock<HashMap<String, RelayPeerInboundPolicy>>,
    channel_attachment_ledger: Mutex<HashMap<(String, String, String), ChannelAttachmentLedgerEntry>>,
    delivery_retry_after: Mutex<HashMap<String, (u32, u64, Instant)>>,
    target_unavailable_backoff: Mutex<HashMap<String, (u32, u64, Instant)>>,
    target_when_idle_backoff: Mutex<HashMap<String, (u32, Instant)>>,
    dispatch_scan_cursor: Mutex<Option<String>>,
    active_dispatch_targets: Mutex<HashSet<String>>,
    dispatch_bucket_permits: Arc<Semaphore>,
    catlink_query_backoff: Mutex<HashMap<String, (u32, Instant)>>,
    codex_query_backoff: Mutex<HashMap<String, (u32, Instant)>>,
    codex_query_scan_cursor: Mutex<Option<String>>,
    codex_query_skip_expired: Mutex<HashSet<String>>,
    recovery_cooldown: Mutex<HashMap<String, Instant>>,
    qq_offline_tracker: Mutex<QqOfflineTracker>,
    pub(crate) local_file_poll_mutex: Mutex<()>,
    webhook_retries: Mutex<events::WebhookRetries>,
    attachment_path_state: Mutex<HashMap<String, AttachmentPathState>>,
    attachment_path_notify: Arc<Notify>,
    target_recall_locks: Mutex<HashMap<(String, String), Arc<tokio::sync::Mutex<()>>>>,
    disabled_events_drained: AtomicBool,
    event_tx: broadcast::Sender<String>,
    dispatch_notify: Arc<Notify>,
    pub shutdown: CancellationToken,
}

#[derive(Default)]
struct AttachmentPathState {
    staging_pins: usize,
    cleaning_active: bool,
}

/// RAII guard pinning candidate attachment paths in memory from pre-staging validation until
/// `CoreStore::stage_message` finishes committing, atomically coordinated with per-path cleanup
/// reservations so concurrent senders and cleanups never collide or race on file handles.
pub(crate) struct AttachmentStagingPinGuard {
    engine: Arc<CoreEngine>,
    keys: Vec<String>,
}

impl Drop for AttachmentStagingPinGuard {
    fn drop(&mut self) {
        if let Ok(mut map) = self.engine.attachment_path_state.lock() {
            for k in &self.keys {
                if let Some(st) = map.get_mut(k) {
                    st.staging_pins = st.staging_pins.saturating_sub(1);
                    if st.staging_pins == 0 && !st.cleaning_active {
                        map.remove(k);
                    }
                }
            }
        }
    }
}

/// RAII per-path exclusive cleanup reservation. While active, new concurrent senders register
/// their `staging_pins` and wait on `attachment_path_notify` before opening the file, and the
/// cleaner aborts deletion whenever `staging_pins > 0` before releasing the reservation.
pub struct AttachmentCleanupReservationGuard<'a> {
    engine: &'a CoreEngine,
    key: String,
}

impl Drop for AttachmentCleanupReservationGuard<'_> {
    fn drop(&mut self) {
        if let Ok(mut map) = self.engine.attachment_path_state.lock() {
            if let Some(st) = map.get_mut(&self.key) {
                st.cleaning_active = false;
                if st.staging_pins == 0 {
                    map.remove(&self.key);
                }
            }
        }
        self.engine.attachment_path_notify.notify_waiters();
    }
}

impl CoreEngine {
    pub fn build(
        mut store: CoreStore,
        config: ServiceConfig,
        state_dir: PathBuf,
        deployment: Option<DeploymentConfig>,
    ) -> Result<Arc<Self>, String> {
        let ab_file = config.load_address_book()?;
        let local_machine_id = config.resolved_local_machine_id(ab_file.as_ref());
        let _ = store.heal_legacy_max1_board_state(&local_machine_id);
        let address_book = match ab_file {
            Some(ref f) => Some(Arc::new(AddressBookState::from_file(f)?)),
            None => None,
        };

        // Build native host & channel clients from config.adapters
        let mut ag_client: Option<Arc<AntigravityLsClient>> = None;
        let mut codex_clients: HashMap<String, Arc<CodexProxyClient>> = HashMap::new();
        let mut napcat_mcp_clients: HashMap<String, Arc<NapcatMcpClient>> = HashMap::new();
        let mut onebot_clients: HashMap<String, Arc<OneBotClient>> = HashMap::new();
        let mut catlink_clients: HashMap<String, Arc<CatLinkClient>> = HashMap::new();
        let mut catlink_attachment_roots: HashMap<String, Vec<String>> = HashMap::new();

        for adapter in &config.adapters {
            match adapter.kind.as_str() {
                "antigravity" => {
                    let (default_exe, daemon) = default_antigravity_paths();
                    let exe = adapter
                        .extra
                        .get("executable_path")
                        .and_then(Value::as_str)
                        .map(PathBuf::from)
                        .unwrap_or(default_exe);
                    let mut client = AntigravityLsClient::new(
                        exe,
                        daemon,
                        config.delivery_timeout_ms,
                    );
                    if let Some(dir) = adapter.extra.get("data_dir").and_then(Value::as_str) {
                        client = client.with_data_dir(Some(PathBuf::from(dir)));
                    }
                    ag_client = Some(Arc::new(client));
                }
                "codex_proxy" => {
                    if let Some(conn_file) = adapter.extra.get("connection_file").and_then(Value::as_str) {
                        let codex_timeout_ms =
                            resolve_codex_timeout_ms(config.delivery_timeout_ms, &adapter.extra);
                        if let Ok(client) = load_codex_client_from_file(Path::new(conn_file), codex_timeout_ms) {
                            codex_clients.insert(adapter.id.clone(), Arc::new(client));
                        }
                    }
                }
                "napcat_owner" => {
                    let base_url = adapter
                        .extra
                        .get("base_url")
                        .and_then(Value::as_str)
                        .unwrap_or("");
                    if base_url.ends_with("/napcat/mcp") {
                        let route_key = adapter
                            .extra
                            .get("route_key")
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .to_string();
                        let conversation_id = adapter
                            .extra
                            .get("conversation_id")
                            .and_then(Value::as_str)
                            .unwrap_or("communication-core-rust")
                            .to_string();
                        let reply_hint = adapter
                            .extra
                            .get("reply_hint")
                            .and_then(Value::as_str)
                            .map(str::to_string);
                        let allowed_attachment_roots = adapter
                            .extra
                            .get("allowed_attachment_roots")
                            .and_then(Value::as_array)
                            .map(|a| {
                                a.iter()
                                    .filter_map(Value::as_str)
                                    .map(str::to_string)
                                    .collect()
                            })
                            .unwrap_or_default();
                        let reply_events_obj = adapter.extra.get("reply_events");
                        let reply_events_enabled = reply_events_obj
                            .and_then(|o| o.get("enabled").and_then(Value::as_bool))
                            .unwrap_or(false);
                        // Production config uses snake_case (`target_key`, `route_generation`, `owner_sender_allowlist`);
                        // fall back to camelCase for backwards compatibility.
                        let reply_target_key = reply_events_obj
                            .and_then(|o| {
                                o.get("target_key")
                                    .or_else(|| o.get("targetKey"))
                                    .and_then(Value::as_str)
                            })
                            .map(str::to_string);
                        let reply_route_generation = reply_events_obj.and_then(|o| {
                            o.get("route_generation")
                                .or_else(|| o.get("routeGeneration"))
                                .and_then(Value::as_i64)
                        });
                        let owner_sender_allowlist = reply_events_obj
                            .and_then(|o| {
                                o.get("owner_sender_allowlist")
                                    .or_else(|| o.get("ownerSenderAllowlist"))
                                    .and_then(Value::as_array)
                            })
                            .map(|a| a.iter().filter_map(Value::as_str).map(str::to_string).collect())
                            .unwrap_or_default();
                        let cfg = NapcatMcpConfig {
                            base_url: base_url.to_string(),
                            route_key,
                            conversation_id,
                            reply_hint,
                            allowed_attachment_roots,
                            reply_events_enabled,
                            reply_target_key,
                            reply_route_generation,
                            owner_sender_allowlist,
                        };
                        if let Ok(client) = NapcatMcpClient::new(cfg, config.delivery_timeout_ms) {
                            napcat_mcp_clients.insert(adapter.id.clone(), Arc::new(client));
                        }
                    } else {
                        let onebot_url = if !base_url.is_empty() {
                            base_url.to_string()
                        } else {
                            std::env::var("ONEBOT_HTTP_URL")
                                .unwrap_or_else(|_| "http://127.0.0.1:3010".to_string())
                        };
                        let onebot_token = std::env::var("ONEBOT_ACCESS_TOKEN").unwrap_or_default();
                        if let Ok(client) = OneBotClient::new(&onebot_url, &onebot_token, config.delivery_timeout_ms) {
                            onebot_clients.insert(adapter.id.clone(), Arc::new(client));
                        }
                    }
                }
                _ => {}
            }
        }

        if let Some(ref cl) = config.catlink_outbound {
            for route in &cl.routes {
                if route.mode == "catlink_primary" {
                    let key = format!("catlink-owner:{}", route.binding_id);
                    // Resolve the REAL route_key & allowed_attachment_roots from the associated napcat_owner adapter!
                    let legacy_adapter = config
                        .targets
                        .iter()
                        .find(|t| t.binding_id == route.binding_id)
                        .and_then(|t| config.adapters.iter().find(|a| a.id == t.adapter_id));
                    let real_route_key = legacy_adapter
                        .and_then(|a| a.extra.get("route_key").and_then(Value::as_str))
                        .unwrap_or(&route.binding_id);
                    let mut att_roots: Vec<String> = Vec::new();
                    let mut seen_root_keys: HashSet<String> = HashSet::new();
                    let mut push_root = |raw: &str| {
                        let trimmed = raw.trim();
                        if trimmed.is_empty() {
                            return;
                        }
                        let norm_key = normalize_attachment_root_dedupe_key(trimmed);
                        if seen_root_keys.insert(norm_key) {
                            att_roots.push(trimmed.to_string());
                        }
                    };
                    if let Some(arr) = legacy_adapter
                        .and_then(|a| a.extra.get("allowed_attachment_roots").and_then(Value::as_array))
                    {
                        for item in arr.iter().filter_map(Value::as_str) {
                            push_root(item);
                        }
                    }
                    for extra_root in &cl.allowed_attachment_roots {
                        push_root(extra_root);
                    }
                    // Production delivery_timeout_ms (20s) is slightly tight when CatLink Bridge waits for
                    // multi-cloud fanoutAllNodes; give CatLink 30s by default unless an explicit timeout_ms
                    // or short test timeout (<10s) is configured.
                    let catlink_timeout_ms = cl.timeout_ms.unwrap_or_else(|| {
                        if config.delivery_timeout_ms >= 10_000 {
                            config.delivery_timeout_ms.max(30_000)
                        } else {
                            config.delivery_timeout_ms
                        }
                    });
                    if let Ok(client) = CatLinkClient::new(
                        &cl.base_url,
                        &cl.bearer_token,
                        real_route_key,
                        catlink_timeout_ms,
                    ) {
                        catlink_clients.insert(key.clone(), Arc::new(client));
                        catlink_attachment_roots.insert(key, att_roots);
                    }
                }
            }
        }

        let boards_config = deployment.as_ref().and_then(|d| d.boards.clone());
        let events_config = deployment.as_ref().and_then(|d| d.events.clone());
        let webhook_event_caller = deployment
            .as_ref()
            .and_then(|d| d.cloud_relay.as_ref())
            .and_then(|c| c.webhook_event_caller.as_ref())
            .map(|w| StoreIdentity {
                machine_id: w.machine_id.clone(),
                host: w.host.clone(),
                surface: w.surface.clone(),
                conversation_id: w.conversation_id.clone(),
            });
        let qq_offline_config = deployment
            .as_ref()
            .and_then(|d| d.qq_offline_alert.as_ref())
            .and_then(parse_qq_offline_config);
        let ag_recovery_config = deployment
            .as_ref()
            .and_then(|d| d.antigravity_recovery.clone())
            .unwrap_or_default();

        let (event_tx, _) = broadcast::channel(512);
        Ok(Arc::new(Self {
            store: Arc::new(Mutex::new(store)),
            store_async_mutex: Arc::new(tokio::sync::Mutex::new(())),
            config: Arc::new(config),
            state_dir,
            local_machine_id,
            address_book,
            boards_config,
            events_config,
            webhook_event_caller,
            qq_offline_config,
            ag_recovery_config,
            ag_recovery_state: Arc::new(ag_recovery::AgRecoveryState::default()),
            ag_client,
            codex_clients: RwLock::new(codex_clients),
            napcat_mcp_clients,
            onebot_clients,
            catlink_clients,
            catlink_attachment_roots,
            relay_bridge: RwLock::new(None),
            relay_bootstrap_pending: AtomicBool::new(false),
            relay_ready_notify: Arc::new(Notify::new()),
            relay_bootstrap_waiting_deliveries: Mutex::new(HashSet::new()),
            relay_peer_policies: RwLock::new(HashMap::new()),
            channel_attachment_ledger: Mutex::new(HashMap::new()),
            delivery_retry_after: Mutex::new(HashMap::new()),
            target_unavailable_backoff: Mutex::new(HashMap::new()),
            target_when_idle_backoff: Mutex::new(HashMap::new()),
            dispatch_scan_cursor: Mutex::new(None),
            active_dispatch_targets: Mutex::new(HashSet::new()),
            dispatch_bucket_permits: Arc::new(Semaphore::new(messaging::MAX_CONCURRENT_BUCKETS)),
            catlink_query_backoff: Mutex::new(HashMap::new()),
            codex_query_backoff: Mutex::new(HashMap::new()),
            codex_query_scan_cursor: Mutex::new(None),
            codex_query_skip_expired: Mutex::new(HashSet::new()),
            recovery_cooldown: Mutex::new(HashMap::new()),
            qq_offline_tracker: Mutex::new(QqOfflineTracker::default()),
            local_file_poll_mutex: Mutex::new(()),
            webhook_retries: Mutex::default(),
            attachment_path_state: Mutex::new(HashMap::new()),
            attachment_path_notify: Arc::new(Notify::new()),
            target_recall_locks: Mutex::new(HashMap::new()),
            disabled_events_drained: AtomicBool::new(false),
            event_tx,
            dispatch_notify: Arc::new(Notify::new()),
            shutdown: CancellationToken::new(),
        }))
    }

    pub(crate) fn pin_staging_attachment_keys(
        self: &Arc<Self>,
        keys: Vec<String>,
    ) -> AttachmentStagingPinGuard {
        if !keys.is_empty() {
            if let Ok(mut map) = self.attachment_path_state.lock() {
                for k in &keys {
                    map.entry(k.clone()).or_default().staging_pins += 1;
                }
            }
        }
        AttachmentStagingPinGuard {
            engine: Arc::clone(self),
            keys,
        }
    }

    /// Pin attachment keys and wait (without holding any SQLite lock) if a cleaner currently holds
    /// an exclusive delete-verification handle on any of these paths. Because the cleaner checks
    /// `staging_pins > 0` before committing delete and immediately yields + notifies, this prevents
    /// Windows `ERROR_SHARING_VIOLATION` while guaranteeing the sender wins cleanly.
    /// Pin attachment keys and wait for any in-flight cleaner on the same path, bounded by the
    /// caller's unified request cancellation token and deadline so waiting on a cleaner can never
    /// outlive HTTP/facade request timeouts or proceed after `notifications/cancelled`.
    pub(crate) async fn pin_staging_attachment_keys_and_wait_with_budget(
        self: &Arc<Self>,
        keys: Vec<String>,
        cancel: Option<&CancellationToken>,
        deadline: Option<std::time::Instant>,
    ) -> Result<AttachmentStagingPinGuard, EngineError> {
        if cancel.is_some_and(CancellationToken::is_cancelled) {
            return Err(EngineError::new("request_cancelled", "发送请求已取消，未入队"));
        }
        if deadline.is_some_and(|dl| std::time::Instant::now() >= dl) {
            return Err(EngineError::new(
                "attachment_validation_timeout",
                "等待同路径附件释放超过单次请求时间预算，已中止且未入队",
            ));
        }
        let guard = self.pin_staging_attachment_keys(keys);
        if guard.keys.is_empty() {
            return Ok(guard);
        }
        loop {
            let notified = self.attachment_path_notify.notified();
            let cleaning_any = self
                .attachment_path_state
                .lock()
                .map(|map| {
                    guard
                        .keys
                        .iter()
                        .any(|k| map.get(k).is_some_and(|st| st.cleaning_active))
                })
                .unwrap_or(false);
            if !cleaning_any {
                break;
            }
            if cancel.is_some_and(CancellationToken::is_cancelled) {
                return Err(EngineError::new("request_cancelled", "发送请求已取消，未入队"));
            }
            if let Some(dl) = deadline {
                let now = std::time::Instant::now();
                if now >= dl {
                    return Err(EngineError::new(
                        "attachment_validation_timeout",
                        "等待同路径附件释放超过单次请求时间预算，已中止且未入队",
                    ));
                }
                let remaining = dl.saturating_duration_since(now);
                match cancel {
                    Some(tok) => {
                        tokio::select! {
                            biased;
                            _ = tok.cancelled() => {
                                return Err(EngineError::new("request_cancelled", "发送请求已取消，未入队"));
                            }
                            _ = tokio::time::sleep(remaining) => {
                                return Err(EngineError::new(
                                    "attachment_validation_timeout",
                                    "等待同路径附件释放超过单次请求时间预算，已中止且未入队",
                                ));
                            }
                            _ = notified => {}
                        }
                    }
                    None => {
                        tokio::select! {
                            biased;
                            _ = tokio::time::sleep(remaining) => {
                                return Err(EngineError::new(
                                    "attachment_validation_timeout",
                                    "等待同路径附件释放超过单次请求时间预算，已中止且未入队",
                                ));
                            }
                            _ = notified => {}
                        }
                    }
                }
            } else if let Some(tok) = cancel {
                tokio::select! {
                    biased;
                    _ = tok.cancelled() => {
                        return Err(EngineError::new("request_cancelled", "发送请求已取消，未入队"));
                    }
                    _ = notified => {}
                }
            } else {
                notified.await;
            }
        }
        if cancel.is_some_and(CancellationToken::is_cancelled) {
            return Err(EngineError::new("request_cancelled", "发送请求已取消，未入队"));
        }
        if deadline.is_some_and(|dl| std::time::Instant::now() >= dl) {
            return Err(EngineError::new(
                "attachment_validation_timeout",
                "等待同路径附件释放超过单次请求时间预算，已中止且未入队",
            ));
        }
        Ok(guard)
    }

    /// Atomically reserve a path for exclusive single-handle verification + deletion.
    /// Returns `Err("skipped_referenced")` if any sender currently pins this path, or
    /// `Err("skipped_in_use")` if another cleaner already holds the reservation.
    pub fn try_reserve_attachment_cleanup(
        &self,
        normalized_key: &str,
    ) -> Result<AttachmentCleanupReservationGuard<'_>, &'static str> {
        let Ok(mut map) = self.attachment_path_state.lock() else {
            return Err("skipped_referenced");
        };
        let entry = map.entry(normalized_key.to_string()).or_default();
        if entry.staging_pins > 0 {
            return Err("skipped_referenced");
        }
        if entry.cleaning_active {
            return Err("skipped_in_use");
        }
        entry.cleaning_active = true;
        Ok(AttachmentCleanupReservationGuard {
            engine: self,
            key: normalized_key.to_string(),
        })
    }

    /// Atomically check `staging_pins == 0` and execute `commit_delete` while holding the
    /// per-path state lock (called under `CoreStore` mutex right after active peer scan), so no
    /// concurrent `pin_staging_attachment_keys` can slip between pin check and handle delete.
    pub(crate) fn commit_reserved_cleanup_if_unpinned<F>(
        &self,
        normalized_key: &str,
        commit_delete: F,
    ) -> &'static str
    where
        F: FnOnce() -> &'static str,
    {
        let Ok(map) = self.attachment_path_state.lock() else {
            return "skipped_referenced";
        };
        if map.get(normalized_key).is_some_and(|st| st.staging_pins > 0) {
            return "skipped_referenced";
        }
        commit_delete()
    }

    pub(crate) fn is_attachment_path_pinned(&self, normalized_key: &str) -> bool {
        self.attachment_path_state
            .lock()
            .map(|map| map.get(normalized_key).is_some_and(|st| st.staging_pins > 0))
            .unwrap_or(true)
    }

    pub(crate) fn is_disabled_events_drained(&self) -> bool {
        self.disabled_events_drained.load(Ordering::Acquire)
    }

    pub(crate) fn mark_disabled_events_drained(&self) {
        self.disabled_events_drained.store(true, Ordering::Release);
    }

    pub fn set_relay_peer_policies(&self, policies: HashMap<String, RelayPeerInboundPolicy>) {
        if let Ok(mut guard) = self.relay_peer_policies.write() {
            *guard = policies;
        }
    }

    pub fn get_relay_peer_policy(&self, machine_id: &str) -> Option<RelayPeerInboundPolicy> {
        self.relay_peer_policies
            .read()
            .ok()
            .and_then(|g| g.get(machine_id).cloned())
    }

    pub fn get_codex_client(&self, adapter_id: &str) -> Option<Arc<CodexProxyClient>> {
        self.codex_clients
            .read()
            .unwrap_or_else(|p| p.into_inner())
            .get(adapter_id)
            .cloned()
    }

    pub fn first_codex_client(&self) -> Option<Arc<CodexProxyClient>> {
        let guard = self
            .codex_clients
            .read()
            .unwrap_or_else(|p| p.into_inner());
        if let Some(first_cfg) = self.config.adapters.iter().find(|a| a.kind == "codex_proxy") {
            if let Some(client) = guard.get(&first_cfg.id) {
                return Some(Arc::clone(client));
            }
        }
        guard.values().next().cloned()
    }

    pub fn has_codex_adapter(&self) -> bool {
        self.config.adapters.iter().any(|a| a.kind == "codex_proxy")
            || !self
                .codex_clients
                .read()
                .unwrap_or_else(|p| p.into_inner())
                .is_empty()
    }

    /// Reload a `codex_proxy` adapter from its configured `connection_file` (preserving `relay`,
    /// `token`, and `content_read_token`) and update the in-memory cache when endpoint/credentials
    /// changed or were not yet cached.
    ///
    /// Concurrency invariants:
    /// - Returns `Some(client)` whenever a cached or freshly-loaded client distinct from `previous`
    ///   (or any client when `previous` is `None`) is available.
    /// - A stale disk read matching `previous` NEVER acquires the write lock or rolls back a
    ///   newer config committed concurrently by another worker.
    pub fn reload_codex_client_if_changed(
        &self,
        adapter_id: Option<&str>,
        previous: Option<&CodexProxyClient>,
    ) -> Option<Arc<CodexProxyClient>> {
        let adapter = self.config.adapters.iter().find(|a| {
            a.kind == "codex_proxy" && adapter_id.map_or(true, |id| a.id == id)
        })?;
        // 1) Fast path: cache already has a client distinct from `previous` (or populated during
        //    concurrent cold startup when `previous` is `None`).
        if let Some(cached) = self.get_codex_client(&adapter.id) {
            if previous.map_or(true, |prev| !cached.config_matches(prev)) {
                return Some(cached);
            }
        }
        let conn_file = adapter
            .extra
            .get("connection_file")
            .and_then(Value::as_str)?;
        let codex_timeout_ms =
            resolve_codex_timeout_ms(self.config.delivery_timeout_ms, &adapter.extra);
        let fresh = load_codex_client_from_file(Path::new(conn_file), codex_timeout_ms).ok()?;

        // 2) Stale-read guard: if disk still equals `previous`, NEVER overwrite the cache; only
        //    re-check whether a concurrent thread already advanced the cache past `previous`.
        if let Some(prev) = previous {
            if fresh.config_matches(prev) {
                return self
                    .get_codex_client(&adapter.id)
                    .filter(|cached| !cached.config_matches(prev));
            }
        }

        // 3) Commit under write lock without regressing a newer concurrent update.
        let mut guard = self
            .codex_clients
            .write()
            .unwrap_or_else(|p| p.into_inner());
        if let Some(existing) = guard.get(&adapter.id) {
            if existing.config_matches(&fresh)
                || previous.is_some_and(|prev| !existing.config_matches(prev))
            {
                return match previous {
                    None => Some(Arc::clone(existing)),
                    Some(prev) if !existing.config_matches(prev) => Some(Arc::clone(existing)),
                    _ => None,
                };
            }
        }
        let arc = Arc::new(fresh);
        guard.insert(adapter.id.clone(), Arc::clone(&arc));
        Some(arc)
    }

    pub fn register_channel_attachment_ref(
        &self,
        attachment_ref: String,
        binding_id: String,
        target_key: String,
        message_id: String,
        principal_id: String,
        caller_key: String,
    ) {
        if let Ok(mut map) = self.channel_attachment_ledger.lock() {
            let now = Instant::now();
            if map.len() >= 1024 {
                map.retain(|_, v| now.duration_since(v.issued_at) < Duration::from_secs(3600));
            }
            let composite_key = (principal_id.clone(), caller_key.clone(), attachment_ref);
            map.insert(
                composite_key,
                ChannelAttachmentLedgerEntry {
                    binding_id,
                    target_key,
                    message_id,
                    principal_id,
                    caller_key,
                    issued_at: now,
                },
            );
        }
    }

    pub fn lookup_channel_attachment_ref(
        &self,
        principal_id: &str,
        caller_key: &str,
        attachment_ref: &str,
    ) -> Option<ChannelAttachmentLedgerEntry> {
        let mut map = self.channel_attachment_ledger.lock().ok()?;
        let key = (
            principal_id.to_string(),
            caller_key.to_string(),
            attachment_ref.to_string(),
        );
        let entry = map.get(&key)?.clone();
        if entry.issued_at.elapsed() > Duration::from_secs(4 * 3600) {
            map.remove(&key);
            return None;
        }
        Some(entry)
    }

    pub fn is_delivery_in_backoff(&self, delivery_id: &str) -> bool {
        if let Ok(map) = self.delivery_retry_after.lock() {
            if let Some((_, _, until)) = map.get(delivery_id) {
                return Instant::now() < *until;
            }
        }
        false
    }

    pub fn record_delivery_busy_backoff(&self, delivery_id: &str) -> Duration {
        self.record_delivery_busy_backoff_capped(delivery_id, 30)
    }

    pub fn record_delivery_busy_backoff_capped(
        &self,
        delivery_id: &str,
        max_secs: u64,
    ) -> Duration {
        let cap = max_secs.max(1);
        if let Ok(mut map) = self.delivery_retry_after.lock() {
            if map.len() > 2048 {
                let now = Instant::now();
                map.retain(|_, (_, _, until)| *until > now);
            }
            // Reset step count whenever the backoff regime changes (e.g. 30s unavailable <-> 600s
            // missing-target) so transient errors never jump straight into a 10-minute freeze.
            let count = map
                .get(delivery_id)
                .filter(|(_, prev_cap, _)| *prev_cap == cap)
                .map(|(c, _, _)| c.saturating_add(1))
                .unwrap_or(1);
            let secs = compute_exponential_backoff_secs(count, cap);
            let delay = Duration::from_secs(secs);
            map.insert(delivery_id.to_string(), (count, cap, Instant::now() + delay));
            return delay;
        }
        Duration::from_secs(2)
    }

    pub fn clear_delivery_backoff(&self, delivery_id: &str) {
        if let Ok(mut map) = self.delivery_retry_after.lock() {
            map.remove(delivery_id);
        }
    }

    pub fn is_target_in_unavailable_backoff(&self, target_key: &str) -> bool {
        if let Ok(map) = self.target_unavailable_backoff.lock() {
            if let Some((_, _, until)) = map.get(target_key) {
                return Instant::now() < *until;
            }
        }
        false
    }

    pub fn record_target_unavailable_backoff(&self, target_key: &str) -> Duration {
        self.record_target_unavailable_backoff_capped(target_key, 30)
    }

    pub fn record_target_unavailable_backoff_capped(
        &self,
        target_key: &str,
        max_secs: u64,
    ) -> Duration {
        let cap = max_secs.max(1);
        if let Ok(mut map) = self.target_unavailable_backoff.lock() {
            if map.len() > 2048 {
                let now = Instant::now();
                map.retain(|_, (_, _, until)| *until > now);
            }
            let count = map
                .get(target_key)
                .filter(|(_, prev_cap, _)| *prev_cap == cap)
                .map(|(c, _, _)| c.saturating_add(1))
                .unwrap_or(1);
            let secs = compute_exponential_backoff_secs(count, cap);
            let delay = Duration::from_secs(secs);
            map.insert(target_key.to_string(), (count, cap, Instant::now() + delay));
            return delay;
        }
        Duration::from_secs(2)
    }

    pub fn clear_target_unavailable_backoff(&self, target_key: &str) {
        if let Ok(mut map) = self.target_unavailable_backoff.lock() {
            map.remove(target_key);
        }
    }

    pub fn is_target_in_when_idle_backoff(&self, target_key: &str) -> bool {
        if let Ok(map) = self.target_when_idle_backoff.lock() {
            if let Some((_, until)) = map.get(target_key) {
                return Instant::now() < *until;
            }
        }
        false
    }

    pub fn record_target_when_idle_backoff(&self, target_key: &str) -> Duration {
        if let Ok(mut map) = self.target_when_idle_backoff.lock() {
            if map.len() > 2048 {
                let now = Instant::now();
                map.retain(|_, (_, until)| *until > now);
            }
            let count = map.get(target_key).map(|(c, _)| c.saturating_add(1)).unwrap_or(1);
            let secs = (1u64 << count.min(5)).min(30);
            let delay = Duration::from_secs(secs);
            map.insert(target_key.to_string(), (count, Instant::now() + delay));
            return delay;
        }
        Duration::from_secs(2)
    }

    pub fn clear_target_when_idle_backoff(&self, target_key: &str) {
        if let Ok(mut map) = self.target_when_idle_backoff.lock() {
            map.remove(target_key);
        }
    }

    /// Cross-tick post-accept cooldown gate for `when_idle` (Codex counterexample #1):
    /// after a `when_idle` pack/message is accepted by the host, hold subsequent `when_idle`
    /// dispatches to the same target for 2 seconds so delayed host busy-state visibility across
    /// the 250ms dispatcher fallback tick never fires a second wake back-to-back, while NEVER
    /// blocking urgent `next_model_boundary` sends (such as stop instructions).
    pub fn record_target_when_idle_post_accept_cooldown(&self, target_key: &str) -> Duration {
        let delay = Duration::from_secs(2);
        if let Ok(mut map) = self.target_when_idle_backoff.lock() {
            if map.len() > 2048 {
                let now = Instant::now();
                map.retain(|_, (_, until)| *until > now);
            }
            map.insert(target_key.to_string(), (0, Instant::now() + delay));
        }
        delay
    }

    pub fn snapshot_backed_off_deliveries(&self) -> HashSet<String> {
        let now = Instant::now();
        if let Ok(map) = self.delivery_retry_after.lock() {
            map.iter()
                .filter_map(|(k, (_, _, until))| (*until > now).then(|| k.clone()))
                .collect()
        } else {
            HashSet::new()
        }
    }

    /// Per-`(source_key, control_id)` single-flight async mutex so concurrent target-recall calls
    /// with the same `control_id` serialize cleanly around SQLite freeze/replay without races.
    pub fn acquire_target_recall_lock(
        &self,
        source_key: &str,
        control_id: &str,
    ) -> Arc<tokio::sync::Mutex<()>> {
        let key = (source_key.to_string(), control_id.to_string());
        if let Ok(mut map) = self.target_recall_locks.lock() {
            if map.len() >= 1024 {
                map.retain(|_, lock| Arc::strong_count(lock) > 1);
            }
            return Arc::clone(
                map.entry(key)
                    .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(()))),
            );
        }
        Arc::new(tokio::sync::Mutex::new(()))
    }

    pub fn take_dispatch_scan_cursor(&self) -> Option<String> {
        self.dispatch_scan_cursor
            .lock()
            .ok()
            .and_then(|g| g.clone())
    }

    pub fn set_dispatch_scan_cursor(&self, cursor: Option<String>) {
        if let Ok(mut g) = self.dispatch_scan_cursor.lock() {
            *g = cursor;
        }
    }

    pub fn try_claim_active_dispatch_target(&self, target_key: &str) -> bool {
        if let Ok(mut g) = self.active_dispatch_targets.lock() {
            return g.insert(target_key.to_string());
        }
        false
    }

    pub fn release_active_dispatch_target(&self, target_key: &str) {
        if let Ok(mut g) = self.active_dispatch_targets.lock() {
            g.remove(target_key);
        }
    }

    pub fn dispatch_bucket_permits(&self) -> Arc<Semaphore> {
        Arc::clone(&self.dispatch_bucket_permits)
    }

    pub fn is_catlink_query_in_backoff(&self, delivery_id: &str) -> bool {
        if let Ok(map) = self.catlink_query_backoff.lock() {
            if let Some((_, until)) = map.get(delivery_id) {
                return Instant::now() < *until;
            }
        }
        false
    }

    pub fn record_catlink_query_backoff(&self, delivery_id: &str) -> Duration {
        if let Ok(mut map) = self.catlink_query_backoff.lock() {
            if map.len() > 512 {
                let now = Instant::now();
                map.retain(|_, (_, until)| *until > now);
            }
            let count = map.get(delivery_id).map(|(c, _)| c.saturating_add(1)).unwrap_or(1);
            let secs = (1u64 << count.min(6)).min(60);
            let delay = Duration::from_secs(secs);
            map.insert(delivery_id.to_string(), (count, Instant::now() + delay));
            return delay;
        }
        Duration::from_secs(2)
    }

    pub fn clear_catlink_query_backoff(&self, delivery_id: &str) {
        if let Ok(mut map) = self.catlink_query_backoff.lock() {
            map.remove(delivery_id);
        }
    }

    pub fn is_codex_query_in_backoff(&self, delivery_id: &str) -> bool {
        if let Ok(map) = self.codex_query_backoff.lock() {
            if let Some((_, until)) = map.get(delivery_id) {
                return Instant::now() < *until;
            }
        }
        false
    }

    pub fn record_codex_query_backoff(&self, delivery_id: &str) -> Duration {
        if let Ok(mut map) = self.codex_query_backoff.lock() {
            if map.len() > 512 {
                let now = Instant::now();
                map.retain(|_, (_, until)| *until > now);
            }
            let count = map.get(delivery_id).map(|(c, _)| c.saturating_add(1)).unwrap_or(1);
            let secs = (1u64 << count.min(6)).min(60);
            let delay = Duration::from_secs(secs);
            map.insert(delivery_id.to_string(), (count, Instant::now() + delay));
            return delay;
        }
        Duration::from_secs(2)
    }

    pub fn record_codex_query_not_found_backoff(&self, delivery_id: &str) -> Duration {
        let delay = Duration::from_secs(300);
        if let Ok(mut map) = self.codex_query_backoff.lock() {
            if map.len() > 512 {
                let now = Instant::now();
                map.retain(|_, (_, until)| *until > now);
            }
            let count = map.get(delivery_id).map(|(c, _)| c.saturating_add(1)).unwrap_or(1);
            map.insert(delivery_id.to_string(), (count, Instant::now() + delay));
        }
        delay
    }

    pub fn clear_codex_query_backoff(&self, delivery_id: &str) {
        if let Ok(mut map) = self.codex_query_backoff.lock() {
            map.remove(delivery_id);
        }
    }

    pub fn take_codex_query_scan_cursor(&self) -> Option<String> {
        self.codex_query_scan_cursor
            .lock()
            .ok()
            .and_then(|g| g.clone())
    }

    pub fn set_codex_query_scan_cursor(&self, cursor: Option<String>) {
        if let Ok(mut g) = self.codex_query_scan_cursor.lock() {
            *g = cursor;
        }
    }

    pub fn is_codex_query_skipped_expired(&self, delivery_id: &str) -> bool {
        self.codex_query_skip_expired
            .lock()
            .ok()
            .is_some_and(|s| s.contains(delivery_id))
    }

    pub fn mark_codex_query_skipped_expired(&self, delivery_id: &str) {
        if let Ok(mut s) = self.codex_query_skip_expired.lock() {
            if s.len() >= 4096 {
                s.clear();
            }
            s.insert(delivery_id.to_string());
        }
    }

    pub fn try_claim_plan_model_recovery(&self, conversation_id: &str) -> bool {
        if let Ok(mut map) = self.recovery_cooldown.lock() {
            let now = Instant::now();
            map.retain(|_, t| now.duration_since(*t) < Duration::from_secs(30));
            if map.contains_key(conversation_id) {
                return false;
            }
            map.insert(conversation_id.to_string(), now);
            return true;
        }
        false
    }

    pub fn record_qq_outbound_success(&self) {
        if let Ok(mut t) = self.qq_offline_tracker.lock() {
            t.consecutive_failures = 0;
            t.first_failure_at = None;
        }
    }

    pub fn record_qq_outbound_failure(&self) -> Option<(u32, QqOfflineRuntimeConfig)> {
        let cfg = self.qq_offline_config.as_ref()?.clone();
        if !cfg.enabled {
            return None;
        }
        let mut t = self.qq_offline_tracker.lock().ok()?;
        let now = Instant::now();
        t.consecutive_failures = t.consecutive_failures.saturating_add(1);
        let first = *t.first_failure_at.get_or_insert(now);
        let elapsed_ms = now.duration_since(first).as_millis() as u64;
        let hit_threshold = t.consecutive_failures >= cfg.failure_threshold
            || (t.consecutive_failures >= cfg.duration_failure_floor
                && elapsed_ms >= cfg.min_offline_duration_ms);
        if !hit_threshold {
            return None;
        }
        if let Some(last) = t.last_alert_at {
            if (now.duration_since(last).as_millis() as u64) < cfg.alert_cooldown_ms {
                return None;
            }
        }
        t.alert_count = t.alert_count.saturating_add(1);
        t.last_alert_at = Some(now);
        Some((t.alert_count, cfg))
    }

    pub fn mark_relay_bootstrap_pending(&self) {
        self.relay_bootstrap_pending.store(true, Ordering::Release);
    }

    pub fn is_relay_bootstrap_pending(&self) -> bool {
        self.relay_bootstrap_pending.load(Ordering::Acquire)
    }

    pub fn note_relay_bootstrap_waiting_delivery(&self, delivery_id: &str) {
        if let Ok(mut set) = self.relay_bootstrap_waiting_deliveries.lock() {
            if set.len() < 2048 {
                set.insert(delivery_id.to_string());
            }
        }
    }

    pub fn finish_relay_bootstrap(&self) {
        self.relay_bootstrap_pending.store(false, Ordering::Release);
        self.relay_ready_notify.notify_waiters();
    }

    pub fn attach_relay_bridge(&self, bridge: Arc<dyn RelayBridge>) {
        if let Ok(mut guard) = self.relay_bridge.write() {
            *guard = Some(bridge);
        }
        self.relay_bootstrap_pending.store(false, Ordering::Release);
        // Clear any temporary startup-window backoff for remote targets and deliveries that waited
        // for bootstrap so queued cross-machine messages dispatch immediately once the bridge attaches.
        if let Ok(mut waiting) = self.relay_bootstrap_waiting_deliveries.lock() {
            if !waiting.is_empty() {
                if let Ok(mut retry_map) = self.delivery_retry_after.lock() {
                    for did in waiting.drain() {
                        retry_map.remove(&did);
                    }
                } else {
                    waiting.clear();
                }
            }
        }
        if let Ok(mut target_map) = self.target_unavailable_backoff.lock() {
            let local_prefix = format!("[\"{}\",", self.local_machine_id);
            target_map.retain(|k, _| k.starts_with(&local_prefix));
        }
        self.relay_ready_notify.notify_waiters();
        self.wake_dispatcher();
    }

    pub fn get_relay_bridge(&self) -> Option<Arc<dyn RelayBridge>> {
        self.relay_bridge.read().ok().and_then(|g| g.clone())
    }

    /// Return the attached `RelayBridge` immediately when ready, or wait up to `budget`
    /// while asynchronous cold-start relay bootstrap is still in flight. Returns `None`
    /// immediately (0ms) when cloud relay is not configured or bootstrap already finished.
    pub async fn await_relay_bridge(&self, budget: Duration) -> Option<Arc<dyn RelayBridge>> {
        if let Some(bridge) = self.get_relay_bridge() {
            return Some(bridge);
        }
        if !self.relay_bootstrap_pending.load(Ordering::Acquire) || budget.is_zero() {
            // Re-read after Acquire load to prevent TOCTOU if `attach_relay_bridge` stored
            // the bridge and cleared `relay_bootstrap_pending` right after the first check.
            return self.get_relay_bridge();
        }
        let deadline = tokio::time::Instant::now() + budget;
        loop {
            let notified = self.relay_ready_notify.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            if let Some(bridge) = self.get_relay_bridge() {
                return Some(bridge);
            }
            if !self.relay_bootstrap_pending.load(Ordering::Acquire)
                || self.shutdown.is_cancelled()
            {
                return self.get_relay_bridge();
            }
            let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
            if remaining.is_zero() {
                return self.get_relay_bridge();
            }
            tokio::select! {
                biased;
                _ = self.shutdown.cancelled() => return self.get_relay_bridge(),
                _ = notified => {},
                _ = tokio::time::sleep(remaining) => return self.get_relay_bridge(),
            }
        }
    }

    pub fn lock_store(&self) -> MutexGuard<'_, CoreStore> {
        self.store.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Execute a synchronous `CoreStore` operation off the Tokio async worker threads.
    /// Acquires an owned async mutex guard and moves it into `spawn_blocking` so that even if
    /// the caller's Future is cancelled/timed out, the gate remains held until the blocking thread
    /// actually drops the `CoreStore` mutex, guaranteeing at most one blocking thread on SQLite
    /// and ensuring disk/WAL stalls NEVER starve the Tokio IOCP/timer reactor.
    pub async fn with_store<T, F>(&self, f: F) -> T
    where
        T: Send + 'static,
        F: FnOnce(&mut CoreStore) -> T + Send + 'static,
    {
        let gate = Arc::clone(&self.store_async_mutex).lock_owned().await;
        let store = Arc::clone(&self.store);
        tokio::task::spawn_blocking(move || {
            let _gate = gate;
            let mut guard = store.lock().unwrap_or_else(|e| e.into_inner());
            f(&mut guard)
        })
        .await
        .expect("CoreStore blocking task panicked")
    }

    /// Run a synchronous closure that internally calls `engine.lock_store()` off the Tokio async
    /// workers while honoring the same single-thread fair `store_async_mutex` gate.
    pub async fn run_blocking_serialized<T, F>(&self, f: F) -> T
    where
        T: Send + 'static,
        F: FnOnce() -> T + Send + 'static,
    {
        let gate = Arc::clone(&self.store_async_mutex).lock_owned().await;
        tokio::task::spawn_blocking(move || {
            let _gate = gate;
            f()
        })
        .await
        .expect("CoreEngine blocking task panicked")
    }

    /// Wait up to `budget` for any active blocking `CoreStore` operation to release the gate
    /// before closing the SQLite lease during graceful shutdown.
    pub async fn wait_store_idle(&self, budget: Duration) {
        let _ = tokio::time::timeout(budget, self.store_async_mutex.lock()).await;
    }

    pub fn notify_message_event(&self, message_id: &str) {
        let _ = self.event_tx.send(message_id.to_string());
    }

    pub fn subscribe_message_events(&self) -> broadcast::Receiver<String> {
        self.event_tx.subscribe()
    }

    pub fn wake_dispatcher(&self) {
        self.dispatch_notify.notify_one();
    }

    /// Spawn background delivery dispatcher & event scheduler tasks.
    pub fn spawn_background_loops(self: &Arc<Self>) -> Vec<tokio::task::JoinHandle<()>> {
        let mut handles = Vec::new();

        // 1) Message delivery dispatch loop (non-blocking fan-out: instant wakeup + 250ms fallback tick)
        // Tracks every spawned worker in a JoinSet so graceful shutdown stops accepting new work,
        // drains in-flight host receipts within the bounded shutdown budget, and aborts any stubborn
        // stalled workers cleanly before releasing the SQLite lease.
        let disp_engine = Arc::clone(self);
        handles.push(tokio::spawn(async move {
            let mut workers: tokio::task::JoinSet<()> = tokio::task::JoinSet::new();
            loop {
                while workers.try_join_next().is_some() {}
                messaging::spawn_ready_dispatch_buckets(&disp_engine, &mut workers).await;
                tokio::select! {
                    _ = disp_engine.shutdown.cancelled() => break,
                    _ = disp_engine.dispatch_notify.notified() => {},
                    _ = tokio::time::sleep(Duration::from_millis(250)) => {},
                }
            }
            if !workers.is_empty() {
                let drained = tokio::time::timeout(Duration::from_millis(1_800), async {
                    while workers.join_next().await.is_some() {}
                })
                .await;
                if drained.is_err() {
                    workers.abort_all();
                    while workers.join_next().await.is_some() {}
                }
            }
        }));

        // 2) Universal event scheduler & delivery loop (500ms tick)
        // Always tick on startup even when `events_config.enabled == false` so already-queued
        // deliveries settle promptly; once drained under disabled config, stop ticking cleanly so
        // disabled production instances perform zero periodic SQLite write transactions.
        let ev_engine = Arc::clone(self);
        handles.push(tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = ev_engine.shutdown.cancelled() => break,
                    _ = tokio::time::sleep(Duration::from_millis(500)) => {
                        events::tick_events_once(&ev_engine).await;
                        if !ev_engine.events_config.as_ref().is_some_and(|c| c.enabled)
                            && ev_engine.is_disabled_events_drained()
                        {
                            break;
                        }
                    }
                }
            }
        }));

        // 2b) Startup crash-recovery reconciliation for interrupted post-accepted attachment cleanups
        // Scans in bounded 16x128 batches, yielding briefly between batches while preserving the
        // rowid cursor until the full table is drained so >2048 incomplete head rows never starve.
        let cleanup_engine = Arc::clone(self);
        handles.push(tokio::spawn(async move {
            let mut cursor = 0i64;
            loop {
                if cleanup_engine.shutdown.is_cancelled() {
                    break;
                }
                let eng_step = Arc::clone(&cleanup_engine);
                let step = tokio::task::spawn_blocking(move || {
                    attachment_cleanup::reconcile_pending_accepted_cleanups_batch_blocking(
                        &eng_step, cursor, 16,
                    )
                })
                .await;
                let Ok((_, Some(next_cursor))) = step else {
                    break;
                };
                if next_cursor <= cursor {
                    break;
                }
                cursor = next_cursor;
                tokio::select! {
                    _ = cleanup_engine.shutdown.cancelled() => break,
                    _ = tokio::time::sleep(Duration::from_millis(50)) => {},
                }
            }
        }));

        // 3) Local board notification loop (honors deployment boards.notifyIntervalMs)
        let bn_engine = Arc::clone(self);
        let bn_interval_ms = self
            .boards_config
            .as_ref()
            .map(|b| b.notify_interval_ms.clamp(2_000, 120_000))
            .unwrap_or(15_000);
        handles.push(tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = bn_engine.shutdown.cancelled() => break,
                    _ = tokio::time::sleep(Duration::from_millis(bn_interval_ms)) => {
                        board_notifier::tick_board_notifications_once(&bn_engine).await;
                    }
                }
            }
        }));

        // 4) Plan 13 reply-overdue monitor loop (30s tick)
        let ro_engine = Arc::clone(self);
        handles.push(tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = ro_engine.shutdown.cancelled() => break,
                    _ = tokio::time::sleep(Duration::from_secs(30)) => {
                        reply_overdue::tick_reply_overdue_once(&ro_engine).await;
                    }
                }
            }
        }));

        // 5) Owner QQ quote-reply forwarding loop (3s tick, active only if napcat_mcp reply_events enabled)
        let has_qq_reply_events = self
            .napcat_mcp_clients
            .values()
            .any(|c| c.cfg.reply_events_enabled);
        if has_qq_reply_events {
            let rf_engine = Arc::clone(self);
            handles.push(tokio::spawn(async move {
                loop {
                    tokio::select! {
                        _ = rf_engine.shutdown.cancelled() => break,
                        _ = tokio::time::sleep(Duration::from_secs(3)) => {
                            reply_forwarder::tick_owner_replies_once(&rf_engine).await;
                        }
                    }
                }
            }));
        }

        // 6) CatLink unknown-delivery asynchronous receipt reconciler (1s initial check, then 3s tick;
        //    zero HTTP traffic when no recent unknown catlink-owner deliveries exist).
        if !self.catlink_clients.is_empty() {
            let cl_engine = Arc::clone(self);
            handles.push(tokio::spawn(async move {
                tokio::select! {
                    _ = cl_engine.shutdown.cancelled() => return,
                    _ = tokio::time::sleep(Duration::from_secs(1)) => {},
                }
                loop {
                    messaging::reconcile_unknown_catlink_deliveries_once(&cl_engine).await;
                    tokio::select! {
                        _ = cl_engine.shutdown.cancelled() => break,
                        _ = tokio::time::sleep(Duration::from_secs(3)) => {},
                    }
                }
            }));
        }

        // 7) Antigravity idle-stall guardian (10-lock anti-false-trigger; zero RPC when disabled)
        if self.ag_client.is_some()
            && self.ag_recovery_config.enabled
            && self.ag_recovery_config.idle_guardian_enabled
        {
            let ag_engine = Arc::clone(self);
            let poll_ms = self.ag_recovery_config.poll_interval_ms.clamp(10_000, 300_000);
            handles.push(tokio::spawn(async move {
                // Wait 10s after startup so initial LS stabilization completes before first scan
                tokio::select! {
                    _ = ag_engine.shutdown.cancelled() => return,
                    _ = tokio::time::sleep(Duration::from_secs(10)) => {},
                }
                loop {
                    ag_recovery::tick_idle_antigravity_recovery_once(&ag_engine).await;
                    tokio::select! {
                        _ = ag_engine.shutdown.cancelled() => break,
                        _ = tokio::time::sleep(Duration::from_millis(poll_ms)) => {},
                    }
                }
            }));
        }

        // 8) Codex unknown-delivery asynchronous receipt reconciler (1s initial check, then 5s tick;
        //    zero HTTP traffic when no recent unknown codex deliveries exist).
        if self.has_codex_adapter() {
            let cx_engine = Arc::clone(self);
            handles.push(tokio::spawn(async move {
                tokio::select! {
                    _ = cx_engine.shutdown.cancelled() => return,
                    _ = tokio::time::sleep(Duration::from_secs(1)) => {},
                }
                loop {
                    codex_delivery::reconcile_unknown_codex_deliveries_once(&cx_engine).await;
                    tokio::select! {
                        _ = cx_engine.shutdown.cancelled() => break,
                        _ = tokio::time::sleep(Duration::from_secs(5)) => {},
                    }
                }
            }));
        }

        handles
    }

    fn find_principal(&self, principal_id: &str) -> Option<&PrincipalConfig> {
        self.config.principals.iter().find(|p| p.id == principal_id)
    }
}

pub struct EngineToolAdapter(pub Arc<CoreEngine>);

impl CoreToolHandler for EngineToolAdapter {
    fn call_tool(
        &self,
        ctx: ToolCallContext,
        tool_name: String,
        arguments: Value,
    ) -> BoxFuture<'static, ToolCallOutput> {
        let engine = Arc::clone(&self.0);
        Box::pin(async move {
            match dispatch_tool(&engine, ctx, &tool_name, arguments).await {
                Ok(out) => out,
                Err(err) => err.to_tool_output(),
            }
        })
    }
}

async fn dispatch_tool(
    engine: &Arc<CoreEngine>,
    ctx: ToolCallContext,
    tool_name: &str,
    arguments: Value,
) -> Result<ToolCallOutput, EngineError> {
    let principal = engine
        .find_principal(&ctx.principal_id)
        .ok_or_else(|| EngineError::forbidden("未知的连接授权主体"))?
        .clone();
    let caller = resolve_caller_identity(
        &principal,
        arguments.get("caller"),
        &engine.local_machine_id,
    )?;

    match tool_name {
        "communication_send_message" => {
            let res = messaging::handle_send_message_with_cancel(
                engine,
                &principal,
                &caller,
                &arguments,
                ctx.cancel,
                None,
            )
            .await?;
            if arguments.get("targets").is_some() {
                let count = res.get("recipient_count").and_then(Value::as_u64).unwrap_or(0);
                return Ok(ok_output_with_text(
                    res,
                    format!("本次共有 {count} 位收件人，逐人投递与处理状态、原消息 ID 见结构化回执。"),
                ));
            }
            Ok(ok_output(res))
        }
        "communication_get_status" => {
            let res = status::handle_get_status(engine, &principal, &caller, &arguments).await?;
            Ok(ok_output(res))
        }
        "communication_ack_processing" => {
            let res = messaging::handle_ack_processing(engine, &caller, &arguments).await?;
            Ok(ok_output(res))
        }
        "communication_get_message" => {
            let res = messaging::handle_get_message(engine, &caller, &arguments).await?;
            Ok(ok_output(res))
        }
        "communication_manage_pending" => {
            let res =
                pending_control::handle_manage_pending(engine, &principal, &caller, &arguments)
                    .await?;
            Ok(ok_output(res))
        }
        "communication_wait" => {
            let res = messaging::handle_wait(engine, &caller, &arguments, ctx.cancel).await?;
            Ok(ok_output(res))
        }
        "communication_list_conversations" => {
            let res = status::handle_list_conversations(engine, &principal, &caller, &arguments).await?;
            Ok(ok_output(res))
        }
        "communication_read_recent_snapshot" => {
            let res = status::handle_read_recent_snapshot(engine, &principal, &caller, &arguments).await?;
            Ok(ok_output(res))
        }
        "communication_resolve_target" => {
            let res = status::handle_resolve_target(engine, &principal, &caller, &arguments).await?;
            Ok(ok_output(res))
        }
        "communication_read_channel_messages" => {
            let res = channels::handle_read_channel_messages(engine, &principal, &caller, &arguments).await?;
            Ok(ok_output(res))
        }
        "communication_download_attachment" => {
            let res = channels::handle_download_attachment(engine, &principal, &caller, &arguments).await?;
            Ok(ok_output(res))
        }
        "communication_manage_channel_binding" => {
            let eng = Arc::clone(engine);
            let res = engine
                .run_blocking_serialized(move || {
                    channels::handle_manage_channel_binding(&eng, &caller, &arguments)
                })
                .await?;
            Ok(ok_output(res))
        }
        "communication_contacts" => {
            let ab = engine.address_book.clone();
            let caller_out = caller.clone();
            let res = engine
                .with_store(move |store| {
                    contacts::handle_contacts_tool(
                        store,
                        ab.as_deref(),
                        &principal,
                        &caller,
                        &arguments,
                    )
                })
                .await?;
            let mut wrapped = res;
            if let Some(obj) = wrapped.as_object_mut() {
                obj.entry("caller".to_string())
                    .or_insert_with(|| json!(caller_out));
            }
            Ok(ok_output(wrapped))
        }
        "communication_board" => {
            let eng = Arc::clone(engine);
            let caller_out = caller.clone();
            let mut res = engine
                .run_blocking_serialized(move || {
                    boards::handle_board_tool(&eng, &principal, &caller, &arguments)
                })
                .await?;
            if let Some(obj) = res.as_object_mut() {
                obj.entry("caller".to_string())
                    .or_insert_with(|| json!(caller_out));
            }
            Ok(ok_output(res))
        }
        "communication_events" => {
            let eng = Arc::clone(engine);
            let caller_out = caller.clone();
            let action_name = arguments
                .get("action")
                .and_then(Value::as_str)
                .unwrap_or("");
            let is_local_file_io = action_name == "pull_now"
                || (action_name == "subscribe"
                    && arguments.get("provider").and_then(Value::as_str) == Some("local_file"));
            let mut res = if is_local_file_io {
                // Run local_file seeding/polling off the global `store_async_mutex` so disk I/O
                // never stalls unrelated SQLite requests; `local_file_poll_mutex` serializes polls.
                tokio::task::spawn_blocking(move || {
                    events::handle_events_tool(&eng, &principal, &caller, &arguments)
                })
                .await
                .map_err(|_| EngineError::new("internal_error", "事件处理任务意外中断"))??
            } else {
                engine
                    .run_blocking_serialized(move || {
                        events::handle_events_tool(&eng, &principal, &caller, &arguments)
                    })
                    .await?
            };
            if let Some(obj) = res.as_object_mut() {
                obj.entry("caller".to_string())
                    .or_insert_with(|| json!(caller_out));
            }
            Ok(ok_output(res))
        }
        _ => Err(EngineError::invalid_input(format!("未知工具: {tool_name}"))),
    }
}

fn default_antigravity_paths() -> (PathBuf, Option<PathBuf>) {
    let local_app = std::env::var("LOCALAPPDATA").unwrap_or_default();
    // Real Antigravity 2.0 Windows binary path (matches `src/transports/antigravity-ls.mjs`)
    let primary = PathBuf::from(&local_app)
        .join("Programs")
        .join("antigravity")
        .join("resources")
        .join("bin")
        .join("language_server.exe");
    let legacy = PathBuf::from(&local_app)
        .join("Programs")
        .join("Antigravity")
        .join("resources")
        .join("app")
        .join("extensions")
        .join("antigravity")
        .join("bin")
        .join("language_server_windows_x64.exe");
    let exe = if primary.is_file() {
        primary
    } else if legacy.is_file() {
        legacy
    } else {
        primary
    };
    let user_profile = std::env::var("USERPROFILE").unwrap_or_default();
    let daemon = PathBuf::from(&user_profile)
        .join(".gemini")
        .join("antigravity")
        .join("daemon");
    (exe, Some(daemon))
}

fn parse_qq_offline_config(val: &Value) -> Option<QqOfflineRuntimeConfig> {
    let enabled = val.get("enabled").and_then(Value::as_bool).unwrap_or(false);
    if !enabled {
        return None;
    }
    let caller: StoreIdentity = serde_json::from_value(val.get("caller")?.clone()).ok()?;
    let target: StoreIdentity = serde_json::from_value(val.get("target")?.clone()).ok()?;
    Some(QqOfflineRuntimeConfig {
        enabled: true,
        failure_threshold: val.get("failureThreshold").and_then(Value::as_u64).unwrap_or(3) as u32,
        min_offline_duration_ms: val
            .get("minOfflineDurationMs")
            .and_then(Value::as_u64)
            .unwrap_or(120_000),
        duration_failure_floor: val
            .get("durationFailureFloor")
            .and_then(Value::as_u64)
            .unwrap_or(2) as u32,
        alert_cooldown_ms: val
            .get("alertCooldownMs")
            .and_then(Value::as_u64)
            .unwrap_or(1_800_000),
        principal_id: val
            .get("principalId")
            .and_then(Value::as_str)
            .unwrap_or("authorized-antigravity-host")
            .to_string(),
        caller,
        target,
    })
}

/// Production `delivery_timeout_ms` (20s) is tight when Codex `:18631` encounters heavy
/// ledger flush + `thread/resume` (~22s observed). Default to 30s in production unless
/// an explicit per-adapter `timeout_ms` or short test timeout (<10s) is configured.
pub fn resolve_codex_timeout_ms(
    delivery_timeout_ms: u64,
    adapter_extra: &serde_json::Map<String, Value>,
) -> u64 {
    if let Some(explicit) = adapter_extra.get("timeout_ms").and_then(Value::as_u64) {
        return explicit.clamp(50, 60_000);
    }
    if delivery_timeout_ms >= 10_000 {
        delivery_timeout_ms.max(30_000)
    } else {
        delivery_timeout_ms
    }
}

fn load_codex_client_from_file(path: &Path, timeout_ms: u64) -> Result<CodexProxyClient, String> {
    let raw = fs::read_to_string(path).map_err(|e| e.to_string())?;
    let val: Value = serde_json::from_str(raw.trim_start_matches('\u{feff}')).map_err(|e| e.to_string())?;
    let base_url = val
        .get("base_url")
        .or_else(|| val.get("url"))
        .and_then(Value::as_str)
        .ok_or_else(|| "missing base_url".to_string())?;
    let token = val
        .get("token")
        .or_else(|| val.get("bearer_token"))
        .and_then(Value::as_str)
        .ok_or_else(|| "missing token".to_string())?;
    let read_tok = val.get("content_read_token").and_then(Value::as_str);
    let relay = val.get("relay").cloned();
    CodexProxyClient::new(base_url, token, read_tok, timeout_ms)
        .map(|c| c.with_relay(relay))
        .map_err(|e| e.to_string())
}

fn compute_exponential_backoff_secs(count: u32, max_secs: u64) -> u64 {
    let cap = max_secs.max(1);
    1u64.checked_shl(count.min(16)).unwrap_or(u64::MAX).min(cap)
}

fn normalize_attachment_root_dedupe_key(raw: &str) -> String {
    let base = fs::canonicalize(raw)
        .map(|p| p.to_string_lossy().trim_start_matches(r"\\?\").to_string())
        .unwrap_or_else(|_| raw.trim().to_string());
    if cfg!(windows) {
        let mut s = base.replace('/', "\\");
        while s.len() > 3 && s.ends_with('\\') {
            s.pop();
        }
        s.to_ascii_lowercase()
    } else {
        let mut s = base;
        while s.len() > 1 && s.ends_with('/') {
            s.pop();
        }
        s
    }
}

#[cfg(test)]
mod backoff_tests {
    use super::{compute_exponential_backoff_secs, CoreEngine};
    use crate::serve::config::ServiceConfig;
    use crate::serve::store::CoreStore;
    use serde_json::json;
    use std::time::Duration;

    #[test]
    fn exponential_backoff_supports_standard_30s_and_missing_target_600s_caps() {
        let std_curve: Vec<u64> = (1..=6)
            .map(|c| compute_exponential_backoff_secs(c, 30))
            .collect();
        assert_eq!(std_curve, vec![2, 4, 8, 16, 30, 30]);

        let missing_curve: Vec<u64> = (1..=11)
            .map(|c| compute_exponential_backoff_secs(c, 600))
            .collect();
        assert_eq!(
            missing_curve,
            vec![2, 4, 8, 16, 32, 64, 128, 256, 512, 600, 600]
        );
    }

    #[test]
    fn switching_backoff_cap_resets_step_count_to_prevent_instant_600s_freeze() {
        let store = CoreStore::open_in_memory().unwrap();
        let cfg: ServiceConfig = serde_json::from_value(json!({
            "version": 1,
            "host": "127.0.0.1",
            "port": 0,
            "local_machine_id": "development",
            "delivery_timeout_ms": 5000,
            "principals": [{
                "id": "p1",
                "token": "tok-backoff-test-0123456789",
                "identity": {
                    "machine_id": "development",
                    "host": "antigravity",
                    "surface": "desktop",
                    "conversation_id": "p1-conv"
                },
                "allowed_target_scopes": []
            }],
            "adapters": [],
            "targets": []
        }))
        .unwrap();
        let engine = CoreEngine::build(store, cfg, std::env::temp_dir(), None).unwrap();

        // Accumulate 10 standard 30s unavailable backoffs (e.g. during LS restart).
        for _ in 0..10 {
            let _ = engine.record_delivery_busy_backoff_capped("del-1", 30);
            let _ = engine.record_target_unavailable_backoff_capped("tgt-1", 30);
        }
        assert_eq!(
            engine.record_delivery_busy_backoff_capped("del-1", 30),
            Duration::from_secs(30)
        );
        // First switch to 600s regime MUST restart at 2s (never jump straight to 600s).
        assert_eq!(
            engine.record_delivery_busy_backoff_capped("del-1", 600),
            Duration::from_secs(2)
        );
        assert_eq!(
            engine.record_target_unavailable_backoff_capped("tgt-1", 600),
            Duration::from_secs(2)
        );
        assert!(engine.is_delivery_in_backoff("del-1"));
        assert!(engine.is_target_in_unavailable_backoff("tgt-1"));
        // Subsequent missing-target retries escalate normally (4s -> 8s -> ... -> 600s).
        assert_eq!(
            engine.record_delivery_busy_backoff_capped("del-1", 600),
            Duration::from_secs(4)
        );
        assert_eq!(
            engine.record_target_unavailable_backoff_capped("tgt-1", 600),
            Duration::from_secs(4)
        );
        // Switching back to 30s regime also resets cleanly to 2s.
        assert_eq!(
            engine.record_target_unavailable_backoff_capped("tgt-1", 30),
            Duration::from_secs(2)
        );
        engine.clear_delivery_backoff("del-1");
        engine.clear_target_unavailable_backoff("tgt-1");
        assert!(!engine.is_delivery_in_backoff("del-1"));
        assert!(!engine.is_target_in_unavailable_backoff("tgt-1"));
    }
}
