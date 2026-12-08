//! Read-only host & conversation observation tools:
//! `communication_get_status`, `communication_resolve_target`,
//! `communication_list_conversations`, and `communication_read_recent_snapshot`.

use std::fs;
use std::path::Path;

use chrono::{SecondsFormat, Utc};
use http::Method;
use serde_json::{json, Value};

use crate::serve::config::{PrincipalConfig, ScopeConfig};
use crate::serve::engine::auth::{
    default_surface_for_host, dynamic_binding_id, find_static_target_by_binding,
    find_static_target_by_identity, is_local_shared_host_principal, parse_identity,
    principal_allows_host_list, principal_allows_host_snapshot, principal_allows_target,
    validate_conversation_id_for_host, ResolvedTarget,
};
use crate::serve::engine::contacts::resolve_contact_alias;
use crate::serve::engine::errors::EngineError;
use crate::serve::engine::CoreEngine;
use crate::serve::hosts::antigravity::{evaluate_execution_failure, is_recovery_client_message_id};
use crate::serve::hosts::codex::CodexProxyClient;
use crate::serve::store::{
    identity_key, ActivityScope, ActivityWindow, ContactTarget, StoreIdentity,
};

fn now_iso() -> String {
    Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true)
}

/// Resolve any target input (contact alias, bound target, or direct address) into a `ResolvedTarget`
/// with binding metadata, permission checks, and `dev-v14` malformed UUID guard.
fn resolve_target_inner(
    engine: &CoreEngine,
    principal: &PrincipalConfig,
    caller: &StoreIdentity,
    raw_target: &Value,
    snapshot_grant_caller: Option<&StoreIdentity>,
) -> Result<ResolvedTarget, EngineError> {
    let obj = raw_target
        .as_object()
        .ok_or_else(|| EngineError::invalid_input("target 必须是对象"))?;

    // 1) Contact alias lookup
    if let Some(contact) = obj.get("contact").and_then(Value::as_str) {
        let Some(ref ab) = engine.address_book else {
            return Err(EngineError::new("contacts_unavailable", "本机通讯录尚未启用"));
        };
        let entry = {
            let mut store = engine.lock_store();
            resolve_contact_alias(&mut store, ab, caller, contact)?
        };
        match entry.target {
            ContactTarget::Board(_) => {
                return Err(EngineError::new(
                    "board_not_direct_target",
                    "交流板需要使用交流板入口，不能作为对话收件人",
                ));
            }
            ContactTarget::Conversation(addr) => {
                return resolve_concrete_identity_inner(
                    engine,
                    principal,
                    &addr,
                    None,
                    None,
                    snapshot_grant_caller,
                );
            }
        }
    }

    // 2) Explicit binding_id + optional binding_generation
    let explicit_binding_id = obj.get("binding_id").and_then(Value::as_str);
    let explicit_generation = obj.get("binding_generation").and_then(Value::as_i64);

    if let Some(bid) = explicit_binding_id {
        if obj.get("host").is_none() || obj.get("conversation_id").is_none() {
            if let Some(static_t) = find_static_target_by_binding(&engine.config, bid) {
                let id = StoreIdentity {
                    machine_id: static_t.machine_id.clone(),
                    host: static_t.host.clone(),
                    surface: static_t.surface.clone(),
                    conversation_id: static_t.conversation_id.clone(),
                };
                return resolve_concrete_identity_inner(
                    engine,
                    principal,
                    &id,
                    Some(bid),
                    explicit_generation,
                    snapshot_grant_caller,
                );
            }
            let stored = {
                let store = engine.lock_store();
                store.get_binding(bid).map_err(EngineError::from_store)?
            };
            if let Some(rec) = stored {
                let id = parse_identity(&rec, &engine.local_machine_id)?;
                return resolve_concrete_identity_inner(
                    engine,
                    principal,
                    &id,
                    Some(bid),
                    explicit_generation,
                    snapshot_grant_caller,
                );
            }
            return Err(EngineError::new("target_not_found", "未找到对应的目标绑定"));
        }
    }

    // 3) Concrete address
    let addr = parse_identity(raw_target, &engine.local_machine_id)?;
    resolve_concrete_identity_inner(
        engine,
        principal,
        &addr,
        explicit_binding_id,
        explicit_generation,
        snapshot_grant_caller,
    )
}

pub fn resolve_target_for_caller(
    engine: &CoreEngine,
    principal: &PrincipalConfig,
    caller: &StoreIdentity,
    raw_target: &Value,
) -> Result<ResolvedTarget, EngineError> {
    resolve_target_inner(engine, principal, caller, raw_target, None)
}

pub fn resolve_concrete_identity(
    engine: &CoreEngine,
    principal: &PrincipalConfig,
    id: &StoreIdentity,
    explicit_binding_id: Option<&str>,
    explicit_generation: Option<i64>,
) -> Result<ResolvedTarget, EngineError> {
    resolve_concrete_identity_inner(engine, principal, id, explicit_binding_id, explicit_generation, None)
}

fn target_authorized(
    principal: &PrincipalConfig,
    binding_id: Option<&str>,
    id: &StoreIdentity,
    snapshot_grant_caller: Option<&StoreIdentity>,
) -> bool {
    if let Some(caller) = snapshot_grant_caller {
        if principal_allows_host_snapshot(principal, caller, id) {
            return true;
        }
    }
    principal_allows_target(principal, binding_id, id)
}

fn resolve_concrete_identity_inner(
    engine: &CoreEngine,
    principal: &PrincipalConfig,
    id: &StoreIdentity,
    explicit_binding_id: Option<&str>,
    explicit_generation: Option<i64>,
    snapshot_grant_caller: Option<&StoreIdentity>,
) -> Result<ResolvedTarget, EngineError> {
    validate_conversation_id_for_host(&id.host, &id.conversation_id)?;
    let target_key = identity_key(id).map_err(EngineError::from_store)?;

    // Check static configured targets first
    if let Some(static_t) = find_static_target_by_identity(&engine.config, id) {
        if let Some(bid) = explicit_binding_id {
            if bid != static_t.binding_id {
                return Err(EngineError::new("binding_changed", "目标绑定标识已变更"));
            }
        }
        if let Some(gen) = explicit_generation {
            if gen != static_t.binding_generation {
                return Err(EngineError::new("binding_changed", "目标绑定代次已变更"));
            }
        }
        if !target_authorized(principal, Some(&static_t.binding_id), id, snapshot_grant_caller) {
            return Err(EngineError::forbidden("当前连接无权访问该目标"));
        }
        // Check if catlink_outbound overrides adapter_id for this QQ target
        let mut adapter_id = static_t.adapter_id.clone();
        if let Some(ref cl) = engine.config.catlink_outbound {
            if cl.routes.iter().any(|r| r.binding_id == static_t.binding_id && r.mode == "catlink_primary") {
                adapter_id = format!("catlink-owner:{}", static_t.binding_id);
            }
        }
        return Ok(ResolvedTarget {
            identity: id.clone(),
            target_key,
            binding_id: static_t.binding_id.clone(),
            binding_generation: static_t.binding_generation,
            adapter_id,
            capabilities: static_t.capabilities.clone(),
            evidence: static_t
                .evidence
                .clone()
                .unwrap_or_else(|| "configured_static_target".to_string()),
            is_remote: id.machine_id != engine.local_machine_id,
        });
    }

    // Remote machine routing
    if id.machine_id != engine.local_machine_id {
        if !target_authorized(principal, explicit_binding_id, id, snapshot_grant_caller) {
            return Err(EngineError::forbidden("当前连接无权访问该跨机目标"));
        }
        let binding_id = explicit_binding_id
            .map(str::to_string)
            .unwrap_or_else(|| dynamic_binding_id(id));
        let binding_generation = explicit_generation.unwrap_or(1);
        return Ok(ResolvedTarget {
            identity: id.clone(),
            target_key,
            binding_id,
            binding_generation,
            adapter_id: "core-remote-relay".to_string(),
            capabilities: crate::serve::config::TargetCapabilities {
                next_model_boundary: true,
                when_idle: true,
            },
            evidence: "remote_machine_relay_route".to_string(),
            is_remote: true,
        });
    }

    // Local dynamic conversation route lookup (e.g. antigravity / codex / windsurf)
    let route = engine
        .config
        .conversation_routes
        .iter()
        .find(|r| r.machine_id == id.machine_id && r.host == id.host && r.surface == id.surface)
        .ok_or_else(|| {
            EngineError::new(
                "target_not_found",
                "未找到匹配的目标对话或地址需要明确 surface，请核对 host 与 conversation_id",
            )
        })?;

    if !target_authorized(principal, explicit_binding_id, id, snapshot_grant_caller) {
        return Err(EngineError::forbidden("当前连接无权向该对话投递消息"));
    }

    // Check or lazily create persistent conversation binding
    let existing = {
        let store = engine.lock_store();
        store
            .find_binding_by_identity(&target_key)
            .map_err(EngineError::from_store)?
    };
    let (binding_id, binding_generation) = if let Some(rec) = existing {
        let bid = rec
            .get("binding_id")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let gen = rec.get("binding_generation").and_then(Value::as_i64).unwrap_or(1);
        if let Some(req_bid) = explicit_binding_id {
            if req_bid != bid {
                return Err(EngineError::new("binding_changed", "目标绑定标识已变更"));
            }
        }
        if let Some(req_gen) = explicit_generation {
            if req_gen != gen {
                return Err(EngineError::new("binding_changed", "目标绑定代次已变更"));
            }
        }
        (bid, gen)
    } else {
        let bid = dynamic_binding_id(id);
        let gen = 1i64;
        let rec = json!({
            "binding_id": bid,
            "binding_generation": gen,
            "identity_key": target_key,
            "machine_id": id.machine_id,
            "host": id.host,
            "surface": id.surface,
            "conversation_id": id.conversation_id,
            "adapter_id": route.adapter_id,
            "capabilities": {
                "next_model_boundary": route.capabilities.next_model_boundary,
                "when_idle": route.capabilities.when_idle,
            },
            "evidence": "dynamic_route_binding",
        });
        let mut store = engine.lock_store();
        let saved = store.put_binding(&rec, 0).map_err(EngineError::from_store)?;
        (
            saved["binding_id"].as_str().unwrap_or(&bid).to_string(),
            saved["binding_generation"].as_i64().unwrap_or(1),
        )
    };

    Ok(ResolvedTarget {
        identity: id.clone(),
        target_key,
        binding_id,
        binding_generation,
        adapter_id: route.adapter_id.clone(),
        capabilities: route.capabilities.clone(),
        evidence: "dynamic_route_binding".to_string(),
        is_remote: false,
    })
}

pub async fn handle_resolve_target(
    engine: &CoreEngine,
    principal: &PrincipalConfig,
    caller: &StoreIdentity,
    args: &Value,
) -> Result<Value, EngineError> {
    let raw_target = if let Some(t) = args.get("target") {
        t.clone()
    } else {
        let mut m = serde_json::Map::new();
        for k in ["contact", "machine_id", "host", "surface", "conversation_id", "binding_id", "binding_generation"] {
            if let Some(v) = args.get(k) {
                m.insert(k.to_string(), v.clone());
            }
        }
        Value::Object(m)
    };
    let resolved = resolve_target_for_caller(engine, principal, caller, &raw_target)?;
    Ok(json!({
        "target": resolved.to_snapshot_json(),
        "resolved_at": now_iso(),
    }))
}

pub async fn handle_get_status(
    engine: &CoreEngine,
    principal: &PrincipalConfig,
    caller: &StoreIdentity,
    args: &Value,
) -> Result<Value, EngineError> {
    let has_specific_target = args.get("contact").is_some()
        || args.get("binding_id").is_some()
        || args.get("conversation_id").is_some();

    if !has_specific_target {
        // Host-level status query
        let host = args
            .get("host")
            .and_then(Value::as_str)
            .unwrap_or(&caller.host);
        let machine_id = args
            .get("machine_id")
            .and_then(Value::as_str)
            .unwrap_or(&engine.local_machine_id);
        let surface = args
            .get("surface")
            .and_then(Value::as_str)
            .unwrap_or_else(|| default_surface_for_host(host));
        if !principal_allows_host_status(engine, principal, machine_id, host, surface) {
            return Err(EngineError::forbidden("当前连接无权查看该宿主状态"));
        }
        if machine_id != engine.local_machine_id {
            let Some(bridge) = engine.get_relay_bridge() else {
                return Err(EngineError::new("relay_route_not_found", "跨机中继尚未就绪"));
            };
            let probe_target = StoreIdentity {
                machine_id: machine_id.to_string(),
                host: host.to_string(),
                surface: surface.to_string(),
                conversation_id: String::new(),
            };
            let remote_resp = bridge.query_remote_status(machine_id, &probe_target).await?;
            return Ok(remote_resp);
        }
        let now_ms = Utc::now().timestamp_millis();
        let activity = {
            let store = engine.lock_store();
            store
                .summarize_consumption_activity(
                    ActivityScope::Host {
                        machine_id,
                        host,
                        surface,
                    },
                    ActivityWindow::at(now_ms),
                )
                .unwrap_or_default()
        };
        let host_online = probe_local_host_online(engine, host).await;
        return Ok(json!({
            "machine_id": machine_id,
            "host": host,
            "surface": surface,
            "observed_at": now_iso(),
            "host_online": host_online,
            "consumption_activity": build_activity_json("host", &activity),
        }));
    }

    // Build synthetic target object from flattened args
    let mut target_map = serde_json::Map::new();
    for k in ["contact", "binding_id", "machine_id", "host", "surface", "conversation_id"] {
        if let Some(v) = args.get(k) {
            target_map.insert(k.to_string(), v.clone());
        }
    }
    let resolved = resolve_target_for_caller(engine, principal, caller, &Value::Object(target_map))?;

    if resolved.is_remote {
        let Some(bridge) = engine.get_relay_bridge() else {
            return Err(EngineError::new("relay_route_not_found", "跨机中继尚未就绪"));
        };
        let remote_resp = bridge
            .query_remote_status(&resolved.identity.machine_id, &resolved.identity)
            .await?;
        return Ok(remote_resp);
    }

    let now_ms = Utc::now().timestamp_millis();
    let (activity, latest_issue) = {
        let store = engine.lock_store();
        let act = store
            .summarize_consumption_activity(
                ActivityScope::Conversation(&resolved.target_key),
                ActivityWindow::at(now_ms),
            )
            .unwrap_or_default();
        let issue = store
            .latest_delivery_issue_for_target(&resolved.target_key)
            .ok()
            .flatten();
        (act, issue)
    };

    match resolved.identity.host.as_str() {
        "antigravity" => {
            observe_antigravity_status(engine, &resolved, &activity, latest_issue).await
        }
        "codex" => observe_codex_status(engine, &resolved, &activity, latest_issue).await,
        "qq" => observe_qq_status(engine, &resolved, &activity, latest_issue).await,
        _ => Ok(json!({
            "target": resolved.to_snapshot_json(),
            "observed_at": now_iso(),
            "source": "local_adapter_registry",
            "host_online": Value::Null,
            "conversation_exists": Value::Null,
            "conversation_running": Value::Null,
            "can_deliver": Value::Null,
            "consumption_activity": build_activity_json("conversation", &activity),
            "latest_delivery_issue": latest_issue,
        })),
    }
}

fn principal_allows_host_status(
    engine: &CoreEngine,
    principal: &PrincipalConfig,
    machine_id: &str,
    host: &str,
    surface: &str,
) -> bool {
    let matches_scope = |s: &ScopeConfig| -> bool {
        (s.machine_id == "*" || s.machine_id == machine_id)
            && (s.host == "*" || s.host == host)
            && (s.surface == "*" || s.surface == surface)
    };
    if principal_allows_host_list(principal, machine_id, host, surface)
        || principal.allowed_target_scopes.iter().any(matches_scope)
        || principal.caller_scope.as_ref().is_some_and(matches_scope)
    {
        return true;
    }
    if principal.allowed_targets.iter().any(|bid| {
        find_static_target_by_binding(&engine.config, bid).is_some_and(|t| {
            t.machine_id == machine_id && t.host == host && t.surface == surface
        })
    }) {
        return true;
    }
    if !principal.allowed_targets.is_empty() {
        for raw in &principal.allowed_targets {
            if let Ok(parts) = serde_json::from_str::<Vec<String>>(raw) {
                if parts.len() == 4
                    && parts[0] == machine_id
                    && parts[1] == host
                    && parts[2] == surface
                {
                    return true;
                }
            }
        }
        let store = engine.lock_store();
        for bid in &principal.allowed_targets {
            if let Ok(Some(rec)) = store.get_binding(bid) {
                if rec.get("machine_id").and_then(Value::as_str) == Some(machine_id)
                    && rec.get("host").and_then(Value::as_str) == Some(host)
                    && rec.get("surface").and_then(Value::as_str) == Some(surface)
                {
                    return true;
                }
            }
        }
    }
    false
}

fn reload_codex_client(engine: &CoreEngine, adapter_id: Option<&str>) -> Option<CodexProxyClient> {
    let adapter = engine.config.adapters.iter().find(|a| {
        a.kind == "codex_proxy" && adapter_id.map_or(true, |id| a.id == id)
    })?;
    let conn_file = adapter
        .extra
        .get("connection_file")
        .and_then(Value::as_str)?;
    let raw = fs::read_to_string(Path::new(conn_file)).ok()?;
    let val: Value = serde_json::from_str(raw.trim_start_matches('\u{feff}')).ok()?;
    let base_url = val
        .get("base_url")
        .or_else(|| val.get("url"))
        .and_then(Value::as_str)?;
    let token = val
        .get("token")
        .or_else(|| val.get("bearer_token"))
        .and_then(Value::as_str)?;
    let read_tok = val.get("content_read_token").and_then(Value::as_str);
    CodexProxyClient::new(base_url, token, read_tok, engine.config.delivery_timeout_ms).ok()
}

async fn probe_local_host_online(engine: &CoreEngine, host: &str) -> Value {
    match host {
        "antigravity" => {
            if let Some(ref ag) = engine.ag_client {
                #[cfg(windows)]
                {
                    for force_refresh in [false, true] {
                        let Ok(eps) = ag.discover(force_refresh) else {
                            continue;
                        };
                        for ep in &eps {
                            if ag
                                .call_rpc(ep, "GetAllCascadeTrajectories", &json!({}))
                                .await
                                .is_ok()
                            {
                                return Value::Bool(true);
                            }
                        }
                    }
                    return Value::Bool(false);
                }
            }
            Value::Null
        }
        "codex" => {
            if let Some(client) = engine.codex_clients.values().next() {
                if client
                    .request_json(Method::POST, "/v1/threads/list", Some(&json!({ "limit": 1 })), true)
                    .await
                    .is_ok()
                {
                    return Value::Bool(true);
                }
            }
            if let Some(fresh) = reload_codex_client(engine, None) {
                let ok = fresh
                    .request_json(Method::POST, "/v1/threads/list", Some(&json!({ "limit": 1 })), true)
                    .await
                    .is_ok();
                return Value::Bool(ok);
            }
            if engine.codex_clients.is_empty() {
                Value::Null
            } else {
                Value::Bool(false)
            }
        }
        "qq" => {
            if let Some(client) = engine.napcat_mcp_clients.values().next() {
                return Value::Bool(client.status().await.is_ok());
            }
            if let Some(client) = engine.onebot_clients.values().next() {
                return Value::Bool(client.get_login_info().await.is_ok());
            }
            Value::Null
        }
        _ => Value::Null,
    }
}

async fn observe_antigravity_status(
    engine: &CoreEngine,
    resolved: &ResolvedTarget,
    activity: &crate::serve::store::ConsumptionActivity,
    latest_issue: Option<Value>,
) -> Result<Value, EngineError> {
    let mut host_online = false;
    let mut exists = false;
    let mut running = false;
    let mut raw_status = "unknown".to_string();
    let mut execution_failure: Option<Value> = None;
    let mut model_obs = json!({
        "current_selection": { "model": "unknown", "source": "antigravity_ls" },
        "last_invocation": { "model": "unknown", "source": "antigravity_ls" }
    });

    if let Some(ref ag) = engine.ag_client {
        #[cfg(windows)]
        'discover: for force_refresh in [false, true] {
            let Ok(endpoints) = ag.discover(force_refresh) else {
                continue;
            };
            if endpoints.is_empty() {
                continue;
            }
            for ep in &endpoints {
                if let Ok(all) = ag.call_rpc(ep, "GetAllCascadeTrajectories", &json!({})).await {
                    host_online = true;
                    if let Some(summary) = all
                        .get("trajectorySummaries")
                        .and_then(|v| v.get(&resolved.identity.conversation_id))
                    {
                        exists = true;
                        let st = summary.get("status").and_then(Value::as_str).unwrap_or("IDLE");
                        raw_status = st.to_string();
                        running = matches!(st, "RUNNING" | "CASCADE_RUN_STATUS_RUNNING" | "running");
                        let term_reason = summary
                            .get("latestExecutorTerminationReason")
                            .and_then(Value::as_str);
                        let step_count = summary.get("stepCount").and_then(Value::as_u64).unwrap_or(0);
                        let start = step_count.saturating_sub(32);
                        if let Ok(steps_resp) = ag
                            .call_rpc(
                                ep,
                                "GetCascadeTrajectorySteps",
                                &json!({
                                    "cascadeId": resolved.identity.conversation_id,
                                    "stepOffset": start,
                                }),
                            )
                            .await
                        {
                            if let Some(steps) = steps_resp.get("steps").and_then(Value::as_array) {
                                if let Some(fail) =
                                    evaluate_execution_failure(steps, Some(st), term_reason)
                                {
                                    execution_failure = serde_json::to_value(fail).ok();
                                }
                                // Extract latest model usage if available
                                for step in steps.iter().rev() {
                                    if let Some(m) = step.pointer("/metadata/modelUsage/model").and_then(Value::as_str) {
                                        model_obs["last_invocation"] = json!({
                                            "model": m,
                                            "source": "antigravity_ls_step_metadata"
                                        });
                                        break;
                                    }
                                }
                            } else if let Some(fail) =
                                evaluate_execution_failure(&[], Some(st), term_reason)
                            {
                                execution_failure = serde_json::to_value(fail).ok();
                            }
                        } else if let Some(fail) =
                            evaluate_execution_failure(&[], Some(st), term_reason)
                        {
                            execution_failure = serde_json::to_value(fail).ok();
                        }
                        break 'discover;
                    }
                }
            }
        }
    }

    let mut payload = json!({
        "target": resolved.to_snapshot_json(),
        "observed_at": now_iso(),
        "source": "antigravity_ls_native_rust",
        "host_online": host_online,
        "conversation_exists": exists,
        "conversation_running": running,
        "can_deliver": host_online && exists,
        "raw_status": raw_status,
        "model_observation": model_obs,
        "delivery_modes": {
            "next_model_boundary": resolved.capabilities.next_model_boundary,
            "when_idle": resolved.capabilities.when_idle,
        },
        "consumption_activity": build_activity_json("conversation", activity),
    });
    if let Some(ef) = execution_failure {
        payload["execution_failure"] = ef;
    }
    if let Some(issue) = latest_issue {
        payload["latest_delivery_issue"] = issue;
    }
    Ok(payload)
}

async fn probe_codex_thread(
    client: &CodexProxyClient,
    thread_id: &str,
) -> (bool, Value, Value, Value) {
    // 1) Prefer `/v1/threads/list` (live Codex Proxy grants 200 on list while `/v1/threads/snapshot`
    //    may return 403 unless explicit snapshot permission is configured). Paginate up to 3 pages.
    let mut cursor: Option<String> = None;
    let mut host_reachable = false;
    let mut list_exhausted = false;
    for _ in 0..5 {
        let mut req = json!({ "limit": 20 });
        if let Some(ref c) = cursor {
            req["cursor"] = json!(c);
        }
        let Ok(resp) = client
            .request_json(Method::POST, "/v1/threads/list", Some(&req), true)
            .await
        else {
            break;
        };
        host_reachable = true;
        if let Some(threads) = resp.get("threads").and_then(Value::as_array) {
            if let Some(found) = threads
                .iter()
                .find(|t| t.get("thread_id").and_then(Value::as_str) == Some(thread_id))
            {
                let st = found
                    .get("status")
                    .and_then(Value::as_str)
                    .unwrap_or("unknown");
                let running = match st {
                    "active" | "inProgress" | "running" => Value::Bool(true),
                    "idle" | "completed" | "notLoaded" | "not_loaded" | "interrupted" => {
                        Value::Bool(false)
                    }
                    _ => Value::Null,
                };
                return (
                    true,
                    Value::Bool(true),
                    running,
                    Value::String(st.to_string()),
                );
            }
        }
        match resp
            .get("next_cursor")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
        {
            Some(next) => cursor = Some(next.to_string()),
            None => {
                list_exhausted = true;
                break;
            }
        }
    }

    if list_exhausted {
        return (
            true,
            Value::Bool(false),
            Value::Bool(false),
            Value::String("not_found".to_string()),
        );
    }

    // 2) Fallback to `/v1/threads/snapshot` (e.g. older threads beyond 150 or authorized snapshot proxy)
    let body = json!({
        "thread_id": thread_id,
        "last_rounds": 1,
    });
    if let Ok(resp) = client
        .request_json(Method::POST, "/v1/threads/snapshot", Some(&body), true)
        .await
    {
        let exists = Value::Bool(resp.get("thread_id").and_then(Value::as_str) == Some(thread_id));
        let mut raw_status = Value::String("unknown".to_string());
        let mut running = Value::Null;
        if let Some(last_turn) = resp
            .get("turns")
            .and_then(Value::as_array)
            .and_then(|a| a.last())
        {
            let st = last_turn
                .get("status")
                .and_then(Value::as_str)
                .unwrap_or("unknown");
            raw_status = Value::String(st.to_string());
            running = Value::Bool(matches!(st, "active" | "inProgress" | "running"));
        }
        return (true, exists, running, raw_status);
    }

    if host_reachable {
        return (
            true,
            Value::Null,
            Value::Null,
            Value::String("unknown".to_string()),
        );
    }
    (
        false,
        Value::Null,
        Value::Null,
        Value::String("unknown".to_string()),
    )
}

async fn observe_codex_status(
    engine: &CoreEngine,
    resolved: &ResolvedTarget,
    activity: &crate::serve::store::ConsumptionActivity,
    latest_issue: Option<Value>,
) -> Result<Value, EngineError> {
    let model_obs = Value::Null;

    let (mut host_online, mut exists, mut running, mut raw_status) =
        if let Some(client) = engine.codex_clients.get(&resolved.adapter_id) {
            probe_codex_thread(client, &resolved.identity.conversation_id).await
        } else {
            (
                false,
                Value::Null,
                Value::Null,
                Value::String("unknown".to_string()),
            )
        };
    if !host_online {
        if let Some(fresh_client) = reload_codex_client(engine, Some(&resolved.adapter_id)) {
            (host_online, exists, running, raw_status) =
                probe_codex_thread(&fresh_client, &resolved.identity.conversation_id).await;
        }
    }

    let can_deliver = host_online && exists.as_bool().unwrap_or(false);
    let mut payload = json!({
        "target": resolved.to_snapshot_json(),
        "observed_at": now_iso(),
        "source": "codex_proxy_native_rust",
        "host_online": host_online,
        "conversation_exists": exists,
        "conversation_running": running,
        "can_deliver": can_deliver,
        "raw_status": raw_status,
        "delivery_modes": {
            "next_model_boundary": resolved.capabilities.next_model_boundary,
            "when_idle": resolved.capabilities.when_idle,
        },
        "consumption_activity": build_activity_json("conversation", activity),
    });
    if !model_obs.is_null() {
        payload["model_observation"] = model_obs;
    }
    if let Some(issue) = latest_issue {
        payload["latest_delivery_issue"] = issue;
    }
    Ok(payload)
}

async fn observe_qq_status(
    engine: &CoreEngine,
    resolved: &ResolvedTarget,
    activity: &crate::serve::store::ConsumptionActivity,
    latest_issue: Option<Value>,
) -> Result<Value, EngineError> {
    let is_catlink = resolved.adapter_id.starts_with("catlink-owner:");
    let host_online = if is_catlink {
        if let Some(cl) = engine.catlink_clients.get(&resolved.adapter_id) {
            cl.probe_health().await
        } else {
            false
        }
    } else if let Some(client) = engine.napcat_mcp_clients.get(&resolved.adapter_id) {
        client.status().await.is_ok()
    } else if let Some(client) = engine.onebot_clients.get(&resolved.adapter_id) {
        client.get_login_info().await.is_ok()
    } else {
        false
    };
    let mut payload = json!({
        "target": resolved.to_snapshot_json(),
        "observed_at": now_iso(),
        "source": if is_catlink {
            "catlink_owner_native_rust"
        } else if engine.napcat_mcp_clients.contains_key(&resolved.adapter_id) {
            "napcat_mcp_native_rust"
        } else {
            "onebot_direct_native_rust"
        },
        "host_online": host_online,
        "conversation_exists": true,
        "conversation_running": false,
        "can_deliver": host_online,
        "consumption_activity": build_activity_json("conversation", activity),
    });
    if let Some(issue) = latest_issue {
        payload["latest_delivery_issue"] = issue;
    }
    Ok(payload)
}

pub async fn handle_list_conversations(
    engine: &CoreEngine,
    principal: &PrincipalConfig,
    caller: &StoreIdentity,
    args: &Value,
) -> Result<Value, EngineError> {
    let scope = args
        .get("scope")
        .and_then(Value::as_str)
        .unwrap_or("bindings");

    if scope == "bindings" {
        let limit = args
            .get("limit")
            .and_then(Value::as_u64)
            .unwrap_or(50)
            .clamp(1, 100) as usize;
        let filter_machine = args.get("machine_id").and_then(Value::as_str);
        let filter_host = args.get("host").and_then(Value::as_str);
        let filter_surface = args.get("surface").and_then(Value::as_str);

        let mut items: Vec<Value> = Vec::new();
        for t in &engine.config.targets {
            let id = StoreIdentity {
                machine_id: t.machine_id.clone(),
                host: t.host.clone(),
                surface: t.surface.clone(),
                conversation_id: t.conversation_id.clone(),
            };
            if !principal_allows_target(principal, Some(&t.binding_id), &id) {
                continue;
            }
            if filter_machine.is_some_and(|m| m != t.machine_id)
                || filter_host.is_some_and(|h| h != t.host)
                || filter_surface.is_some_and(|s| s != t.surface)
            {
                continue;
            }
            items.push(json!({
                "machine_id": t.machine_id,
                "host": t.host,
                "surface": t.surface,
                "conversation_id": t.conversation_id,
                "binding_id": t.binding_id,
                "binding_generation": t.binding_generation,
                "adapter_id": t.adapter_id,
                "capabilities": t.capabilities,
            }));
        }
        items.truncate(limit);
        return Ok(json!({
            "scope": "bindings",
            "observed_at": now_iso(),
            "conversations": items,
            "total_returned": items.len(),
            "next_cursor": Value::Null,
        }));
    }

    if scope != "host" {
        return Err(EngineError::invalid_input("scope 须为 bindings 或 host"));
    }

    let host = args
        .get("host")
        .and_then(Value::as_str)
        .unwrap_or(&caller.host);
    let machine_id = args
        .get("machine_id")
        .and_then(Value::as_str)
        .unwrap_or(&engine.local_machine_id);
    let surface = args
        .get("surface")
        .and_then(Value::as_str)
        .unwrap_or_else(|| default_surface_for_host(host));
    let limit = args
        .get("limit")
        .and_then(Value::as_u64)
        .unwrap_or(20)
        .clamp(1, 50) as usize;
    let query = args
        .get("query")
        .and_then(Value::as_str)
        .map(|s| s.to_lowercase());

    let cursor = args.get("cursor").and_then(Value::as_str);

    if !principal_allows_host_list(principal, machine_id, host, surface) {
        return Err(EngineError::forbidden("当前连接未获读取该宿主对话列表的授权"));
    }

    if machine_id != engine.local_machine_id {
        if let Some(bridge) = engine.get_relay_bridge() {
            return bridge
                .query_remote_list(machine_id, host, surface, limit, query.as_deref(), cursor)
                .await;
        }
        return Err(EngineError::new("relay_route_not_found", "跨机中继尚未就绪"));
    }

    let mut items: Vec<Value> = Vec::new();
    let mut next_cursor: Value = Value::Null;
    match host {
        "antigravity" => {
            if let Some(ref ag) = engine.ag_client {
                #[cfg(windows)]
                for force_refresh in [false, true] {
                    let Ok(endpoints) = ag.discover(force_refresh) else {
                        continue;
                    };
                    if endpoints.is_empty() {
                        continue;
                    }
                    let mut responded = false;
                    items.clear();
                    for ep in &endpoints {
                        if let Ok(all) = ag.call_rpc(ep, "GetAllCascadeTrajectories", &json!({})).await {
                            responded = true;
                            if let Some(map) = all.get("trajectorySummaries").and_then(Value::as_object) {
                                for (cid, sum) in map {
                                    let title = sum.get("summary").and_then(Value::as_str).unwrap_or("");
                                    if let Some(ref q) = query {
                                        if !cid.to_lowercase().contains(q) && !title.to_lowercase().contains(q) {
                                            continue;
                                        }
                                    }
                                    items.push(json!({
                                        "machine_id": machine_id,
                                        "host": "antigravity",
                                        "surface": surface,
                                        "conversation_id": cid,
                                        "title": title,
                                        "status": sum.get("status").and_then(Value::as_str).unwrap_or("unknown"),
                                        "step_count": sum.get("stepCount").and_then(Value::as_u64).unwrap_or(0),
                                        "updated_at": sum.get("lastModifiedTime").cloned().unwrap_or(Value::Null),
                                    }));
                                }
                            }
                        }
                    }
                    if responded {
                        break;
                    }
                }
            }
        }
        "codex" => {
            let mut req_body = json!({ "limit": limit });
            if let Some(cur) = cursor {
                req_body["cursor"] = json!(cur);
            }
            let mut resp_opt: Option<Value> = None;
            if let Some(client) = engine.codex_clients.values().next() {
                if let Ok(resp) = client
                    .request_json(Method::POST, "/v1/threads/list", Some(&req_body), true)
                    .await
                {
                    resp_opt = Some(resp);
                }
            }
            if resp_opt.is_none() {
                if let Some(fresh) = reload_codex_client(engine, None) {
                    if let Ok(resp) = fresh
                        .request_json(Method::POST, "/v1/threads/list", Some(&req_body), true)
                        .await
                    {
                        resp_opt = Some(resp);
                    }
                }
            }
            if let Some(resp) = resp_opt {
                next_cursor = resp.get("next_cursor").cloned().unwrap_or(Value::Null);
                if let Some(arr) = resp
                    .get("threads")
                    .or_else(|| resp.get("conversations"))
                    .and_then(Value::as_array)
                {
                    for item in arr {
                        let cid = item
                            .get("thread_id")
                            .or_else(|| item.get("conversation_id"))
                            .and_then(Value::as_str)
                            .unwrap_or("");
                        let title = item.get("title").and_then(Value::as_str).unwrap_or("");
                        if let Some(ref q) = query {
                            if !cid.to_lowercase().contains(q) && !title.to_lowercase().contains(q) {
                                continue;
                            }
                        }
                        items.push(json!({
                            "machine_id": machine_id,
                            "host": "codex",
                            "surface": surface,
                            "conversation_id": cid,
                            "title": title,
                            "workspace": item.get("workspace").cloned().unwrap_or(Value::Null),
                            "status": item.get("status").cloned().unwrap_or(Value::Null),
                            "updated_at": item.get("updated_at").cloned().unwrap_or(Value::Null),
                        }));
                    }
                }
            }
        }
        _ => {}
    }

    items.truncate(limit);
    Ok(json!({
        "scope": "host",
        "machine_id": machine_id,
        "host": host,
        "surface": surface,
        "observed_at": now_iso(),
        "conversations": items,
        "total_returned": items.len(),
        "next_cursor": next_cursor,
    }))
}

pub async fn handle_read_recent_snapshot(
    engine: &CoreEngine,
    principal: &PrincipalConfig,
    caller: &StoreIdentity,
    args: &Value,
) -> Result<Value, EngineError> {
    let raw_target = args
        .get("target")
        .cloned()
        .unwrap_or_else(|| {
            let mut m = serde_json::Map::new();
            for k in ["contact", "machine_id", "host", "surface", "conversation_id", "binding_id"] {
                if let Some(v) = args.get(k) {
                    m.insert(k.to_string(), v.clone());
                }
            }
            Value::Object(m)
        });
    let resolved = resolve_target_inner(engine, principal, caller, &raw_target, Some(caller))?;
    if !principal_allows_host_snapshot(principal, caller, &resolved.identity) {
        return Err(EngineError::forbidden("当前连接未获读取该对话近期快照的授权"));
    }
    let last_rounds = if let Some(rounds) = args.get("last_rounds").and_then(Value::as_u64) {
        rounds.clamp(1, 5) as usize
    } else {
        args.get("max_turns")
            .or_else(|| args.get("limit"))
            .and_then(Value::as_u64)
            .unwrap_or(3)
            .clamp(1, 5) as usize
    };
    let max_messages = last_rounds * 2;

    if resolved.is_remote {
        if is_local_shared_host_principal(principal, &engine.local_machine_id)
            || !principal.address_book_identity_bound
            || principal.caller_scope.is_some()
        {
            return Err(EngineError::forbidden("跨机近期快照仅允许两端单独绑定到具体对话的专属连接读取"));
        }
        if let Some(bridge) = engine.get_relay_bridge() {
            return bridge
                .query_remote_snapshot(&resolved.identity.machine_id, caller, &resolved.identity, last_rounds)
                .await;
        }
        return Err(EngineError::new("relay_route_not_found", "跨机中继尚未就绪"));
    }

    let mut messages = Vec::new();
    if resolved.identity.host == "antigravity" {
        if let Some(ref ag) = engine.ag_client {
            #[cfg(windows)]
            'discover: for force_refresh in [false, true] {
                let Ok(endpoints) = ag.discover(force_refresh) else {
                    continue;
                };
                if endpoints.is_empty() {
                    continue;
                }
                for ep in &endpoints {
                    if let Ok(all) = ag.call_rpc(ep, "GetAllCascadeTrajectories", &json!({})).await {
                        if let Some(sum) = all
                            .get("trajectorySummaries")
                            .and_then(|v| v.get(&resolved.identity.conversation_id))
                        {
                            let step_count = sum.get("stepCount").and_then(Value::as_u64).unwrap_or(0);
                            let start = step_count.saturating_sub(64);
                            if let Ok(resp) = ag
                                .call_rpc(
                                    ep,
                                    "GetCascadeTrajectorySteps",
                                    &json!({
                                        "cascadeId": resolved.identity.conversation_id,
                                        "stepOffset": start,
                                    }),
                                )
                                .await
                            {
                                if let Some(steps) = resp.get("steps").and_then(Value::as_array) {
                                    for step in steps {
                                        // Silently skip legitimate recovery steps (Plan 14 / idle guardian parity)
                                        if let Some(cid) = step.pointer("/userInput/clientMessageId").and_then(Value::as_str) {
                                            if is_recovery_client_message_id(cid) {
                                                continue;
                                            }
                                        }
                                        let user_txt = step
                                            .pointer("/userInput/userResponse")
                                            .and_then(Value::as_str)
                                            .map(str::to_string)
                                            .or_else(|| {
                                                step.pointer("/userInput/items")
                                                    .and_then(Value::as_array)
                                                    .map(|arr| {
                                                        arr.iter()
                                                            .filter_map(|i| i.get("text").and_then(Value::as_str))
                                                            .collect::<Vec<_>>()
                                                            .join("\n")
                                                    })
                                            });
                                        if let Some(txt) = user_txt.filter(|t| !t.trim().is_empty()) {
                                            messages.push(json!({ "role": "user", "text": txt.chars().take(1200).collect::<String>() }));
                                        } else if let Some(txt) = step.pointer("/plannerResponse/modifiedResponse")
                                            .or_else(|| step.pointer("/plannerResponse/response"))
                                            .and_then(Value::as_str)
                                        {
                                            if !txt.trim().is_empty() {
                                                messages.push(json!({ "role": "assistant", "text": txt.chars().take(1200).collect::<String>() }));
                                            }
                                        }
                                    }
                                }
                            }
                            break 'discover;
                        }
                    }
                }
            }
        }
    } else if resolved.identity.host == "codex" {
        let body = json!({
            "thread_id": resolved.identity.conversation_id,
            "last_rounds": last_rounds,
        });
        if let Some(client) = engine.codex_clients.get(&resolved.adapter_id) {
            if let Ok(resp) = client
                .request_json(Method::POST, "/v1/threads/snapshot", Some(&body), true)
                .await
            {
                return Ok(resp);
            }
        }
        if let Some(fresh) = reload_codex_client(engine, Some(&resolved.adapter_id)) {
            if let Ok(resp) = fresh
                .request_json(Method::POST, "/v1/threads/snapshot", Some(&body), true)
                .await
            {
                return Ok(resp);
            }
        }
        return Err(EngineError::new(
            "host_snapshot_unavailable",
            "无法从 Codex 本地控制代理读取该对话近期快照（可能未授予快照读取令牌或服务不可达）",
        ));
    }

    if messages.len() > max_messages {
        let drop_n = messages.len() - max_messages;
        messages.drain(0..drop_n);
    }

    Ok(json!({
        "target": resolved.to_snapshot_json(),
        "observed_at": now_iso(),
        "last_rounds": last_rounds,
        "messages": messages,
    }))
}

fn build_activity_json(
    scope: &str,
    a: &crate::serve::store::ConsumptionActivity,
) -> Value {
    let (health_hint, hint_reason) = if a.stalled_reply_required_count > 0 {
        ("stalled", "存在超期未回应的需回信消息")
    } else if a.done_without_reply_count > 0 {
        ("done_without_reply", "存在已标完成但未回信的需回信消息")
    } else {
        ("healthy", "近期消费正常，无超期未回应或卡滞积压")
    };
    json!({
        "scope": scope,
        "window_minutes": 1440,
        "stall_threshold_ms": 600_000,
        "last_ack_at": a.last_ack_at,
        "last_reply_at": a.last_reply_at,
        "last_activity_at": a.last_activity_at,
        "pending_reply_required_count": a.pending_reply_required_count,
        "stalled_reply_required_count": a.stalled_reply_required_count,
        "done_without_reply_count": a.done_without_reply_count,
        "unprocessed_accepted_count": a.unprocessed_accepted_count,
        "oldest_unanswered_age_ms": a.oldest_unanswered_age_ms,
        "health_hint": health_hint,
        "hint_reason": hint_reason,
    })
}
