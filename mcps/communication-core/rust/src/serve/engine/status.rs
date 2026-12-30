//! Read-only host & conversation observation tools:
//! `communication_get_status`, `communication_resolve_target`,
//! `communication_list_conversations`, and `communication_read_recent_snapshot`.

use std::cmp::Ordering;
use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine as _;
use chrono::{SecondsFormat, Utc};
use http::Method;
use serde_json::{json, Value};
use tokio::time::{timeout, Instant};

use crate::serve::config::{PrincipalConfig, ScopeConfig};
use crate::serve::engine::auth::{
    default_surface_for_host, dynamic_binding_id, find_static_target_by_binding,
    find_static_target_by_identity, parse_identity, principal_allows_host_list,
    principal_allows_host_snapshot, principal_allows_target, validate_conversation_id_for_host,
    ResolvedTarget,
};
use crate::serve::engine::contacts::resolve_contact_alias;
use crate::serve::engine::errors::EngineError;
use crate::serve::engine::CoreEngine;
use crate::serve::hosts::antigravity::{
    evaluate_execution_failure, extract_waiting_interaction, is_recovery_client_message_id,
    AntigravityLsError, ResolvedLsEndpoint,
};
use crate::serve::hosts::antigravity_catalog::{
    extract_workspace_labels_from_ls_summary, is_root_live_summary_for_listing,
    normalize_antigravity_timestamp, CatalogLookupResult,
};
use crate::serve::hosts::codex::{CodexProxyClient, CodexProxyError};
use crate::serve::store::{
    identity_key, ActivityScope, ActivityWindow, ContactTarget, StoreIdentity,
};

mod host_reads;

use host_reads::{
    codex_error, codex_threads, fetch_codex_list_with_fallback, has_reason, napcat_ready,
    read_error, valid_ag_index, windsurf_status, LIST, SNAPSHOT,
};

fn now_iso() -> String {
    Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true)
}

fn relay_unavailable_error(engine: &CoreEngine) -> EngineError {
    if engine.is_relay_bootstrap_pending() {
        EngineError::new(
            "relay_transport_busy",
            "跨机中继仍在后台初始化，请稍后重试",
        )
    } else {
        EngineError::new("relay_route_not_found", "跨机中继尚未就绪")
    }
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

pub async fn resolve_target_for_caller_async(
    engine: &CoreEngine,
    principal: &PrincipalConfig,
    caller: &StoreIdentity,
    raw_target: &Value,
) -> Result<ResolvedTarget, EngineError> {
    resolve_target_inner_async(engine, principal, caller, raw_target, None).await
}

pub async fn resolve_concrete_identity_async(
    engine: &CoreEngine,
    principal: &PrincipalConfig,
    id: &StoreIdentity,
    explicit_binding_id: Option<&str>,
    explicit_generation: Option<i64>,
) -> Result<ResolvedTarget, EngineError> {
    resolve_concrete_identity_inner_async(
        engine,
        principal,
        id,
        explicit_binding_id,
        explicit_generation,
        None,
    )
    .await
}

async fn resolve_target_inner_async(
    engine: &CoreEngine,
    principal: &PrincipalConfig,
    caller: &StoreIdentity,
    raw_target: &Value,
    snapshot_grant_caller: Option<&StoreIdentity>,
) -> Result<ResolvedTarget, EngineError> {
    let obj = raw_target
        .as_object()
        .ok_or_else(|| EngineError::invalid_input("target 必须是对象"))?;

    if let Some(contact) = obj.get("contact").and_then(Value::as_str) {
        let Some(ref ab) = engine.address_book else {
            return Err(EngineError::new("contacts_unavailable", "本机通讯录尚未启用"));
        };
        let ab_cl = Arc::clone(ab);
        let caller_cl = caller.clone();
        let contact_cl = contact.to_string();
        let entry = engine
            .with_store(move |store| resolve_contact_alias(store, &ab_cl, &caller_cl, &contact_cl))
            .await?;
        match entry.target {
            ContactTarget::Board(_) => {
                return Err(EngineError::new(
                    "board_not_direct_target",
                    "交流板需要使用交流板入口，不能作为对话收件人",
                ));
            }
            ContactTarget::Conversation(addr) => {
                return resolve_concrete_identity_inner_async(
                    engine,
                    principal,
                    &addr,
                    None,
                    None,
                    snapshot_grant_caller,
                )
                .await;
            }
        }
    }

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
                return resolve_concrete_identity_inner_async(
                    engine,
                    principal,
                    &id,
                    Some(bid),
                    explicit_generation,
                    snapshot_grant_caller,
                )
                .await;
            }
            let bid_cl = bid.to_string();
            let stored = engine
                .with_store(move |store| store.get_binding(&bid_cl))
                .await
                .map_err(EngineError::from_store)?;
            if let Some(rec) = stored {
                let id = parse_identity(&rec, &engine.local_machine_id)?;
                return resolve_concrete_identity_inner_async(
                    engine,
                    principal,
                    &id,
                    Some(bid),
                    explicit_generation,
                    snapshot_grant_caller,
                )
                .await;
            }
            return Err(EngineError::new("target_not_found", "未找到对应的目标绑定"));
        }
    }

    let addr = parse_identity(raw_target, &engine.local_machine_id)?;
    resolve_concrete_identity_inner_async(
        engine,
        principal,
        &addr,
        explicit_binding_id,
        explicit_generation,
        snapshot_grant_caller,
    )
    .await
}

async fn resolve_concrete_identity_inner_async(
    engine: &CoreEngine,
    principal: &PrincipalConfig,
    id: &StoreIdentity,
    explicit_binding_id: Option<&str>,
    explicit_generation: Option<i64>,
    snapshot_grant_caller: Option<&StoreIdentity>,
) -> Result<ResolvedTarget, EngineError> {
    validate_conversation_id_for_host(&id.host, &id.conversation_id)?;
    let target_key = identity_key(id).map_err(EngineError::from_store)?;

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
        })?
        .clone();

    if !target_authorized(principal, explicit_binding_id, id, snapshot_grant_caller) {
        return Err(EngineError::forbidden("当前连接无权向该对话投递消息"));
    }

    let tk_lookup = target_key.clone();
    let existing = engine
        .with_store(move |store| store.find_binding_by_identity(&tk_lookup))
        .await
        .map_err(EngineError::from_store)?;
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
        let saved = engine
            .with_store(move |store| store.put_binding(&rec, 0))
            .await
            .map_err(EngineError::from_store)?;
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
        adapter_id: route.adapter_id,
        capabilities: route.capabilities,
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
    let resolved = resolve_target_for_caller_async(engine, principal, caller, &raw_target).await?;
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
        if !principal_allows_host_status_async(engine, principal, machine_id, host, surface).await {
            return Err(EngineError::forbidden("当前连接无权查看该宿主状态"));
        }
        if machine_id != engine.local_machine_id {
            let Some(bridge) = engine.await_relay_bridge(Duration::from_secs(9)).await else {
                return Err(relay_unavailable_error(engine));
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
        let mid_act = machine_id.to_string();
        let host_act = host.to_string();
        let surf_act = surface.to_string();
        let activity = engine
            .with_store(move |store| {
                store
                    .summarize_consumption_activity(
                        ActivityScope::Host {
                            machine_id: &mid_act,
                            host: &host_act,
                            surface: &surf_act,
                        },
                        ActivityWindow::at(now_ms),
                    )
                    .unwrap_or_default()
            })
            .await;
        let host_online = probe_local_host_online(engine, host).await;
        return Ok(windsurf_status(json!({
            "machine_id": machine_id,
            "host": host,
            "surface": surface,
            "observed_at": now_iso(),
            "host_online": host_online,
            "consumption_activity": build_activity_json("host", &activity),
        }), host));
    }

    // Build synthetic target object from flattened args
    let mut target_map = serde_json::Map::new();
    for k in ["contact", "binding_id", "machine_id", "host", "surface", "conversation_id"] {
        if let Some(v) = args.get(k) {
            target_map.insert(k.to_string(), v.clone());
        }
    }
    let resolved = resolve_target_for_caller_async(engine, principal, caller, &Value::Object(target_map)).await?;

    if resolved.is_remote {
        let Some(bridge) = engine.await_relay_bridge(Duration::from_secs(9)).await else {
            return Err(relay_unavailable_error(engine));
        };
        let remote_resp = bridge
            .query_remote_status(&resolved.identity.machine_id, &resolved.identity)
            .await?;
        return Ok(remote_resp);
    }

    let now_ms = Utc::now().timestamp_millis();
    let tk_act = resolved.target_key.clone();
    let (activity, latest_issue) = engine
        .with_store(move |store| {
            let act = store
                .summarize_consumption_activity(
                    ActivityScope::Conversation(&tk_act),
                    ActivityWindow::at(now_ms),
                )
                .unwrap_or_default();
            let issue = store
                .latest_delivery_issue_for_target(&tk_act)
                .ok()
                .flatten();
            (act, issue)
        })
        .await;

    match resolved.identity.host.as_str() {
        "antigravity" => {
            observe_antigravity_status(engine, &resolved, &activity, latest_issue).await
        }
        "codex" => {
            let may_read_snapshot = principal_allows_host_snapshot(principal, caller, &resolved.identity);
            observe_codex_status(engine, &resolved, &activity, latest_issue, may_read_snapshot).await
        }
        "qq" => observe_qq_status(engine, &resolved, &activity, latest_issue).await,
        _ => Ok(windsurf_status(json!({
            "target": resolved.to_snapshot_json(),
            "observed_at": now_iso(),
            "source": "local_adapter_registry",
            "host_online": Value::Null,
            "conversation_exists": Value::Null,
            "conversation_running": Value::Null,
            "can_deliver": Value::Null,
            "consumption_activity": build_activity_json("conversation", &activity),
            "latest_delivery_issue": latest_issue,
        }), &resolved.identity.host)),
    }
}

async fn principal_allows_host_status_async(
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
        let bids = principal.allowed_targets.clone();
        let mid_c = machine_id.to_string();
        let host_c = host.to_string();
        let surf_c = surface.to_string();
        return engine
            .with_store(move |store| {
                for bid in &bids {
                    if let Ok(Some(rec)) = store.get_binding(bid) {
                        if rec.get("machine_id").and_then(Value::as_str) == Some(mid_c.as_str())
                            && rec.get("host").and_then(Value::as_str) == Some(host_c.as_str())
                            && rec.get("surface").and_then(Value::as_str) == Some(surf_c.as_str())
                        {
                            return true;
                        }
                    }
                }
                false
            })
            .await;
    }
    false
}

async fn probe_local_host_online(engine: &CoreEngine, host: &str) -> Value {
    match host {
        "antigravity" => {
            if let Some(ref ag) = engine.ag_client {
                for force_refresh in [false, true] {
                    let Ok(eps) = ag.discover_async(force_refresh).await else {
                        continue;
                    };
                    for ep in &eps {
                        if ag
                            .call_rpc(ep, "GetAllCascadeTrajectories", &json!({}))
                            .await
                            .is_ok_and(|response| valid_ag_index(&response))
                        {
                            return Value::Bool(true);
                        }
                    }
                }
                return Value::Bool(false);
            }
            Value::Null
        }
        "codex" => {
            let deadline = Instant::now() + Duration::from_secs(10);
            let probe_once = |client: CodexProxyClient| async move {
                match codex_probe_request(
                    &client, "/v1/threads/list", &json!({ "limit": 1 }),
                    deadline, host_reads::CODEX_LIST_MS,
                )
                .await
                {
                    Ok(response) => codex_threads(&response).is_some(),
                    Err(ref err) => codex_error_proves_proxy_online(err),
                }
            };
            let cached = engine.first_codex_client();
            if let Some(ref client) = cached {
                if probe_once(client.as_ref().clone()).await {
                    return Value::Bool(true);
                }
            }
            if let Some(fresh) = engine.reload_codex_client_if_changed(None, cached.as_deref()) {
                return Value::Bool(probe_once(fresh.as_ref().clone()).await);
            }
            if engine.has_codex_adapter() {
                Value::Bool(false)
            } else {
                Value::Null
            }
        }
        "qq" => {
            if let Some(client) = engine.napcat_mcp_clients.values().next() {
                return Value::Bool(client.status().await.is_ok_and(|status| napcat_ready(&status)));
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
    let mut exists = None;
    let mut running = None;
    let mut raw_status = "unknown".to_string();
    let mut execution_failure: Option<Value> = None;
    let mut waiting_interaction = None;
    let mut model_obs = json!({
        "current_selection": { "model": "unknown", "source": "antigravity_ls" },
        "last_invocation": { "model": "unknown", "source": "antigravity_ls" }
    });
    let mut first_live_ep: Option<ResolvedLsEndpoint> = None;

    if let Some(ref ag) = engine.ag_client {
        'discover: for force_refresh in [false, true] {
            let Ok(endpoints) = ag.discover_async(force_refresh).await else {
                continue;
            };
            if endpoints.is_empty() {
                continue;
            }
            for ep in &endpoints {
                if let Ok(all) = ag.call_rpc(ep, "GetAllCascadeTrajectories", &json!({})).await {
                    if !valid_ag_index(&all) {
                        continue;
                    }
                    host_online = true;
                    if first_live_ep.is_none() {
                        first_live_ep = Some(ep.clone());
                    }
                    if let Some(summary) = all
                        .get("trajectorySummaries")
                        .and_then(|v| v.get(&resolved.identity.conversation_id))
                    {
                        if summary
                            .pointer("/trajectoryMetadata/rootConversationId")
                            .and_then(Value::as_str)
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .is_some_and(|root_id| root_id != resolved.identity.conversation_id)
                        {
                            continue;
                        }
                        exists = Some(true);
                        waiting_interaction = extract_waiting_interaction(summary);
                        let st = summary.get("status").and_then(Value::as_str).unwrap_or("IDLE");
                        raw_status = st.to_string();
                        running = match st {
                            "RUNNING" | "CASCADE_RUN_STATUS_RUNNING" | "running" => Some(true),
                            "IDLE" | "CASCADE_RUN_STATUS_IDLE" | "idle" => Some(false),
                            _ => None,
                        };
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
            // Live LS responded cleanly; no need to force-refresh process discovery for a cold/unloaded target
            if host_online {
                break 'discover;
            }
        }

        // Cold/unloaded persisted conversation fallback (`CASCADE_RUN_STATUS_NOT_LOADED`):
        // Read `conversation_summaries.db` read-only (~1.5ms) without loading large trajectories into LS RAM!
        if exists.is_none() {
            let ag_bg = Arc::clone(ag);
            let cid_bg = resolved.identity.conversation_id.clone();
            let (lookup, has_disk_file) = tokio::task::spawn_blocking(move || {
                let res = ag_bg.lookup_catalog_conversation(&cid_bg);
                let has_file = matches!(res, CatalogLookupResult::NotFoundInCatalog)
                    && ag_bg.has_persisted_conversation_file(&cid_bg);
                (res, has_file)
            })
            .await
            .unwrap_or((CatalogLookupResult::CatalogUnavailable, false));

            match lookup {
                CatalogLookupResult::Found(_cat) => {
                    exists = Some(true);
                    running = host_online.then_some(false);
                    raw_status = "CASCADE_RUN_STATUS_NOT_LOADED".to_string();
                    model_obs["last_invocation"] = json!({
                        "model": "unknown",
                        "source": "antigravity_catalog_not_loaded"
                    });
                }
                CatalogLookupResult::ExcludedOrDeleted => {
                    exists = Some(false);
                    running = Some(false);
                }
                CatalogLookupResult::NotFoundInCatalog if !has_disk_file => {
                    exists = host_online.then_some(false);
                    running = exists;
                }
                CatalogLookupResult::NotFoundInCatalog | CatalogLookupResult::CatalogUnavailable => {
                    if let Some(ref ep) = first_live_ep {
                        exists = probe_ls_persisted_steps_exist(ag, ep, &resolved.identity.conversation_id).await;
                        running = exists.map(|_| false);
                        if exists == Some(true) {
                            raw_status = "CASCADE_RUN_STATUS_NOT_LOADED".to_string();
                        }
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
        "can_deliver": if host_online { exists } else { Some(false) },
        "raw_status": raw_status,
        "model_observation": model_obs,
        "delivery_modes": {
            "next_model_boundary": resolved.capabilities.next_model_boundary,
            "when_idle": resolved.capabilities.when_idle,
        },
        "consumption_activity": build_activity_json_with_failure(
            "conversation",
            activity,
            execution_failure.as_ref(),
        ),
    });
    if let Some(ef) = execution_failure {
        payload["execution_failure"] = ef;
    }
    if let Some(waiting) = waiting_interaction {
        payload["waiting_interaction"] = waiting;
    }
    if let Some(issue) = latest_issue {
        payload["latest_delivery_issue"] = issue;
    }
    Ok(payload)
}

async fn probe_ls_persisted_steps_exist(
    ag: &crate::serve::hosts::antigravity::AntigravityLsClient,
    ep: &ResolvedLsEndpoint,
    cid: &str,
) -> Option<bool> {
    match ag
        .call_rpc(
            ep,
            "GetCascadeTrajectorySteps",
            &json!({ "cascadeId": cid, "stepOffset": 0 }),
        )
        .await
    {
        Ok(resp) => {
            let steps = resp.get("steps").and_then(Value::as_array)?;
            let verified = !steps.is_empty() && steps.iter().all(|step| {
                step.is_object() && step.pointer("/metadata/sourceTrajectoryStepInfo/cascadeId")
                    .is_none_or(|source| source.as_str() == Some(cid))
            });
            verified.then_some(true)
        }
        Err(AntigravityLsError::ResponseTooLarge) => Some(true),
        Err(AntigravityLsError::InvalidResponse(detail)) if detail == "http status 404" => Some(false),
        Err(_) => None,
    }
}

/// Specific HTTP responses from the local Codex proxy (`403`, `429`, `502`, `503`, `504`)
/// prove the proxy process itself is online and answering requests, whereas `401` (rotated
/// token), `404`/`405` (port reassigned to another loopback service), and `ProxyUnavailable`
/// must still trigger credential/endpoint hot-reload.
fn codex_error_proves_proxy_online(err: &CodexProxyError) -> bool {
    match err {
        CodexProxyError::ReadRejected {
            http_status: status,
            code,
            ..
        } => {
            !matches!(status, 401 | 404 | 405)
                && !((200..300).contains(status) && *code == "unauthorized")
        }
        CodexProxyError::HttpError(status)
        | CodexProxyError::PreSendRejection { http_status: status, .. } => {
            !matches!(status, 401 | 404 | 405)
        }
        _ => false,
    }
}

fn codex_error_requires_short_circuit(err: &CodexProxyError) -> bool {
    match err {
        CodexProxyError::ProxyUnavailable(_) | CodexProxyError::InvalidConfig(_) => true,
        CodexProxyError::ReadRejected {
            http_status: status,
            code,
            ..
        } => {
            matches!(status, 401 | 404 | 405)
                || ((200..300).contains(status) && *code == "unauthorized")
        }
        CodexProxyError::HttpError(status)
        | CodexProxyError::PreSendRejection { http_status: status, .. } => {
            matches!(status, 401 | 404 | 405)
        }
        CodexProxyError::Unconfirmed(msg) => msg == "host_content_unavailable",
    }
}

fn codex_list_error_is_retryable_small_page(err: &CodexProxyError) -> bool {
    match err {
        CodexProxyError::ReadRejected { code: host_reads::NO_DESKTOP_CONNECTION, .. } => false,
        CodexProxyError::HttpError(status)
        | CodexProxyError::ReadRejected { http_status: status, .. } => {
            matches!(status, 429 | 502 | 503 | 504)
        }
        CodexProxyError::Unconfirmed(msg) => matches!(msg.as_str(), "timeout" | "body timeout" | "codex_response_too_large"),
        _ => false,
    }
}

fn codex_list_is_partial(resp: &Value) -> bool {
    resp.pointer("/coverage/partial").and_then(Value::as_bool) == Some(true)
        || resp.get("partial").and_then(Value::as_bool) == Some(true)
}

fn map_codex_running_state(st: &str) -> Value {
    match st {
        "active" | "inProgress" | "running" => Value::Bool(true),
        "idle" | "completed" | "notLoaded" | "not_loaded" | "interrupted" => Value::Bool(false),
        _ => Value::Null,
    }
}

async fn codex_probe_request(
    client: &CodexProxyClient,
    path: &str,
    body: &Value,
    overall_deadline: Instant,
    step_cap_ms: u64,
) -> Result<Value, CodexProxyError> {
    let remaining = overall_deadline.saturating_duration_since(Instant::now());
    if remaining.is_zero() {
        return Err(CodexProxyError::Unconfirmed(
            "probe_budget_exhausted".to_string(),
        ));
    }
    let step_budget = remaining.min(Duration::from_millis(step_cap_ms));
    match timeout(
        step_budget,
        client.request_json(Method::POST, path, Some(body), true),
    )
    .await
    {
        Ok(res) => res,
        Err(_) => Err(CodexProxyError::Unconfirmed(
            "probe_step_timeout".to_string(),
        )),
    }
}

struct CodexProbe {
    online: bool,
    exists: Value,
    running: Value,
    raw: Value,
    error: Option<EngineError>,
}

impl CodexProbe {
    fn found(status: &str) -> Self {
        Self {
            online: true,
            exists: json!(true),
            running: map_codex_running_state(status),
            raw: json!(status),
            error: None,
        }
    }

    fn unknown(online: bool, error: EngineError) -> Self {
        Self {
            online,
            exists: Value::Null,
            running: Value::Null,
            raw: json!("unknown"),
            error: Some(error),
        }
    }
}

async fn probe_codex_thread(
    client: &CodexProxyClient,
    thread_id: &str,
    may_read_snapshot: bool,
    overall_deadline: Instant,
) -> CodexProbe {
    let incomplete = |reason| CodexProbe::unknown(true, read_error(LIST, reason, "codex"));
    let mut legacy = false;
    let mut cursor: Option<String> = None;
    for page in 0..=5 {
        let mut request = if legacy {
            json!({ "limit": 20 })
        } else {
            json!({ "limit": 1, "thread_id": thread_id })
        };
        if let Some(ref next) = cursor {
            request["cursor"] = json!(next);
        }
        let budget = if cursor.is_none() { host_reads::CODEX_LIST_MS } else { 2_000 };
        let response = match codex_probe_request(
            client, "/v1/threads/list", &request, overall_deadline, budget,
        ).await {
            Ok(response) => response,
            Err(CodexProxyError::ReadRejected {
                http_status: 400, code: "invalid_thread_read_request",
            }) if page == 0 => {
                legacy = true;
                continue;
            }
            Err(err) => {
                let online = legacy || cursor.is_some() || codex_error_proves_proxy_online(&err);
                return CodexProbe::unknown(online, codex_error(LIST, err));
            }
        };
        let Some(rows) = codex_threads(&response) else {
            return incomplete("codex_upstream_error");
        };
        let next = response.get("next_cursor").and_then(Value::as_str).filter(|next| !next.is_empty());
        if !legacy && (rows.len() > 1 || next.is_some()) {
            return incomplete("codex_upstream_error");
        }
        if let Some(row) = rows.iter().find(|item| {
            item.get("thread_id").or_else(|| item.get("conversation_id")).and_then(Value::as_str) == Some(thread_id)
        }) {
            return CodexProbe::found(row.get("status").and_then(Value::as_str).unwrap_or("unknown"));
        }
        if !legacy && !rows.is_empty() {
            return incomplete("codex_upstream_error");
        }
        if has_reason(&response, "read_deadline") {
            return incomplete("codex_read_timeout");
        }
        if has_reason(&response, "thread_read_busy") {
            return incomplete("codex_read_busy");
        }
        if has_reason(&response, "thread_read_not_allowed") {
            return incomplete("codex_list_not_allowed");
        }
        if has_reason(&response, host_reads::NO_DESKTOP_CONNECTION) {
            return incomplete(host_reads::NO_DESKTOP_CONNECTION_REASON);
        }
        if !legacy || codex_list_is_partial(&response) {
            break;
        }
        let Some(next) = next.filter(|next| Some(*next) != cursor.as_deref()) else {
            break;
        };
        cursor = Some(next.to_string());
    }

    if !may_read_snapshot {
        return CodexProbe::unknown(
            true,
            EngineError::new(LIST, "列表未能确认对话状态。")
                .with_reason_code("codex_status_unknown")
                .with_next_step("未取得状态证据，当前权限不含快照，未另读正文。请核对目标或稍后再查。"),
        );
    }
    let body = json!({"thread_id": thread_id, "last_rounds": 1});
    let response = match codex_probe_request(
        client, "/v1/threads/snapshot", &body, overall_deadline, 2_800,
    ).await {
        Ok(response) => response,
        Err(err) => return CodexProbe::unknown(true, codex_error(SNAPSHOT, err)),
    };
    if response.get("thread_id").and_then(Value::as_str) != Some(thread_id) {
        return incomplete("codex_upstream_error");
    }
    let Some(turns) = response.get("turns").and_then(Value::as_array) else {
        return incomplete("codex_upstream_error");
    };
    if turns.iter().any(|turn| !turn.is_object()) || (turns.is_empty() && codex_list_is_partial(&response)) {
        return CodexProbe::unknown(true, read_error(SNAPSHOT, host_reads::incomplete_reason(&response), "codex"));
    }
    let status = turns.last().unwrap_or(&response).get("status").and_then(Value::as_str).unwrap_or("unknown");
    CodexProbe::found(status)
}

async fn observe_codex_status(
    engine: &CoreEngine,
    resolved: &ResolvedTarget,
    activity: &crate::serve::store::ConsumptionActivity,
    latest_issue: Option<Value>,
    may_read_snapshot: bool,
) -> Result<Value, EngineError> {
    let overall_deadline = Instant::now() + Duration::from_secs(10);
    let cached = engine.get_codex_client(&resolved.adapter_id);
    let mut probe = match cached.as_deref() {
        Some(client) => {
            probe_codex_thread(
                client,
                &resolved.identity.conversation_id,
                may_read_snapshot,
                overall_deadline,
            )
            .await
        }
        None => CodexProbe::unknown(false, read_error(LIST, "codex_proxy_unavailable", "codex")),
    };
    if !probe.online {
        if let Some(fresh_client) =
            engine.reload_codex_client_if_changed(Some(&resolved.adapter_id), cached.as_deref())
        {
            probe = probe_codex_thread(
                &fresh_client,
                &resolved.identity.conversation_id,
                may_read_snapshot,
                overall_deadline,
            )
            .await;
        }
    }
    let CodexProbe { online: host_online, exists, running, raw: raw_status, error } = probe;
    let can_deliver = if host_online { exists.clone() } else { json!(false) };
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
    if let Some(problem) = error {
        if let Some(ref rc) = problem.reason_code {
            payload["reason_code"] = json!(rc);
        }
        if let Some(ref ns) = problem.next_step {
            payload["next_step"] = json!(ns);
        }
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
        client.status().await.is_ok_and(|status| napcat_ready(&status))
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
        return Err(
            EngineError::forbidden("当前连接未获读取该宿主对话列表的授权")
                .with_reason_code("host_list_not_authorized"),
        );
    }

    if machine_id != engine.local_machine_id {
        if let Some(bridge) = engine.await_relay_bridge(Duration::from_secs(9)).await {
            return bridge
                .query_remote_list(machine_id, host, surface, limit, query.as_deref(), cursor)
                .await;
        }
        return Err(relay_unavailable_error(engine));
    }

    let mut items: Vec<Value> = Vec::new();
    let mut next_cursor: Value = Value::Null;
    let mut partial_opt: Option<bool> = None;
    let mut coverage_source_opt: Option<&'static str> = None;
    match host {
        "antigravity" => {
            let decoded_cursor = match cursor {
                Some(raw) => Some(decode_ag_list_cursor(raw)?),
                None => None,
            };

            let mut merged: HashMap<String, AgListItem> = HashMap::new();
            let mut has_catalog = false;
            let mut attempted = false;
            let mut live_complete = false;
            let mut have_index = false;

            if let Some(ref ag) = engine.ag_client {
                let ag_bg = Arc::clone(ag);
                let catalog_res = tokio::task::spawn_blocking(move || ag_bg.list_catalog_conversations())
                    .await
                    .ok()
                    .flatten();
                if let Some(cat_rows) = catalog_res {
                    has_catalog = true;
                    for row in cat_rows {
                        merged.insert(
                            row.conversation_id.clone(),
                            AgListItem {
                                conversation_id: row.conversation_id,
                                title: row.title,
                                workspace: row.workspace,
                                status: "unknown".to_string(),
                                raw_status: "CASCADE_RUN_STATUS_NOT_LOADED".to_string(),
                                step_count: row.step_count,
                                updated_at: row.updated_at,
                            },
                        );
                    }
                }

                // Overlay real-time in-memory LS root trajectories
                for force_refresh in [false, true] {
                    let Ok(endpoints) = ag.discover_async(force_refresh).await else {
                        continue;
                    };
                    if endpoints.is_empty() {
                        continue;
                    }
                    attempted = true;
                    let mut responding = 0usize;
                    for ep in &endpoints {
                        if let Ok(all) = ag.call_rpc(ep, "GetAllCascadeTrajectories", &json!({})).await {
                            if !valid_ag_index(&all) {
                                continue;
                            }
                            responding += 1;
                            if let Some(map) = all.get("trajectorySummaries").and_then(Value::as_object) {
                                for (cid, sum) in map {
                                    if !is_root_live_summary_for_listing(cid, sum) {
                                        continue;
                                    }
                                    let live_raw_status = sum
                                        .get("status")
                                        .and_then(Value::as_str)
                                        .unwrap_or("CASCADE_RUN_STATUS_IDLE")
                                        .to_string();
                                    let live_status = normalize_ag_list_status(&live_raw_status).to_string();
                                    let live_title = sum
                                        .get("summary")
                                        .and_then(Value::as_str)
                                        .map(str::trim)
                                        .unwrap_or("")
                                        .to_string();
                                    let live_steps = sum.get("stepCount").and_then(Value::as_u64).unwrap_or(0);
                                    let live_updated = sum
                                        .get("lastModifiedTime")
                                        .or_else(|| sum.get("updatedAt"))
                                        .or_else(|| sum.get("lastModified"))
                                        .and_then(Value::as_str)
                                        .and_then(normalize_antigravity_timestamp);
                                    let live_workspace = extract_workspace_labels_from_ls_summary(sum);

                                    if let Some(existing) = merged.get_mut(cid) {
                                        // Preserve "running" if another LS window reports RUNNING
                                        if existing.status != "running" || live_status == "running" {
                                            existing.status = live_status;
                                            existing.raw_status = live_raw_status;
                                        }
                                        if live_steps > existing.step_count {
                                            existing.step_count = live_steps;
                                        }
                                        if !live_title.is_empty() {
                                            existing.title = live_title;
                                        }
                                        if live_workspace.is_some() {
                                            existing.workspace = live_workspace;
                                        }
                                        if let Some(ref lts) = live_updated {
                                            if existing.updated_at.as_deref().map_or(true, |old| lts.as_str() > old) {
                                                existing.updated_at = Some(lts.clone());
                                            }
                                        }
                                    } else {
                                        merged.insert(
                                            cid.clone(),
                                            AgListItem {
                                                conversation_id: cid.clone(),
                                                title: live_title,
                                                workspace: live_workspace,
                                                status: live_status,
                                                raw_status: live_raw_status,
                                                step_count: live_steps,
                                                updated_at: live_updated,
                                            },
                                        );
                                    }
                                }
                            }
                        }
                    }
                    if responding > 0 {
                        have_index = true;
                        live_complete = responding == endpoints.len();
                        break;
                    }
                }
            }
            if !has_catalog && !have_index {
                let reason = if attempted { "antigravity_rpc_failed" } else { "antigravity_host_offline" };
                return Err(read_error(LIST, reason, host));
            }

            let mut ordered: Vec<AgListItem> = merged
                .into_values()
                .filter(|item| {
                    if let Some(ref q) = query {
                        let id_hit = item.conversation_id.to_lowercase().contains(q);
                        let title_hit = item.title.to_lowercase().contains(q);
                        let ws_hit = item
                            .workspace
                            .as_deref()
                            .is_some_and(|w| w.to_lowercase().contains(q));
                        if !id_hit && !title_hit && !ws_hit {
                            return false;
                        }
                    }
                    true
                })
                .collect();

            ordered.sort_by(|a, b| {
                cmp_ag_list_key(
                    a.updated_at.as_deref(),
                    &a.conversation_id,
                    b.updated_at.as_deref(),
                    &b.conversation_id,
                )
            });

            if let Some((ref cur_ts, ref cur_cid)) = decoded_cursor {
                ordered.retain(|item| {
                    cmp_ag_list_key(
                        item.updated_at.as_deref(),
                        &item.conversation_id,
                        cur_ts.as_deref(),
                        cur_cid,
                    ) == Ordering::Greater
                });
            }

            let has_more = ordered.len() > limit;
            let page: Vec<AgListItem> = ordered.into_iter().take(limit).collect();
            if has_more {
                if let Some(last) = page.last() {
                    next_cursor = Value::String(encode_ag_list_cursor(
                        last.updated_at.as_deref(),
                        &last.conversation_id,
                    ));
                }
            }
            for item in page {
                items.push(json!({
                    "machine_id": machine_id,
                    "host": "antigravity",
                    "surface": surface,
                    "conversation_id": item.conversation_id,
                    "title": item.title,
                    "workspace": item.workspace,
                    "status": item.status,
                    "raw_status": item.raw_status,
                    "step_count": item.step_count,
                    "updated_at": item.updated_at,
                }));
            }
            partial_opt = Some(!has_catalog || !live_complete);
            coverage_source_opt = Some(if has_catalog {
                "desktop_catalog"
            } else {
                "resident_index"
            });
        }
        "codex" => {
            let (result, codex_degraded) = fetch_codex_list_with_fallback(
                engine.first_codex_client(),
                |prev| engine.reload_codex_client_if_changed(None, prev),
                limit,
                cursor,
            )
            .await;
            let resp = result.map_err(|err| codex_error(LIST, err))?;
            let rows = host_reads::list_rows(&resp)?;
            if codex_list_is_partial(&resp) || codex_degraded || rows.len() > limit {
                partial_opt = Some(true);
                coverage_source_opt = Some("codex_proxy_partial");
            }
            if let Some(next) = resp.get("next_cursor").and_then(Value::as_str).filter(|next| !next.is_empty()) {
                if Some(next) == cursor {
                    return Err(read_error(LIST, "codex_upstream_error", host));
                }
                next_cursor = json!(next);
            }
            for item in rows {
                let cid = item
                    .get("thread_id")
                    .or_else(|| item.get("conversation_id"))
                    .and_then(Value::as_str)
                    .unwrap_or("");
                let title = item.get("title").and_then(Value::as_str).unwrap_or("");
                if let Some(ref q) = query {
                    let workspace = item.get("workspace").and_then(Value::as_str).unwrap_or("");
                    if !cid.to_lowercase().contains(q)
                        && !title.to_lowercase().contains(q)
                        && !workspace.to_lowercase().contains(q)
                    {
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
        _ => return Err(read_error(LIST, "host_unsupported", host)),
    }

    items.truncate(limit);
    let mut out = json!({
        "scope": "host",
        "machine_id": machine_id,
        "host": host,
        "surface": surface,
        "observed_at": now_iso(),
        "conversations": items,
        "total_returned": items.len(),
        "next_cursor": next_cursor,
        "has_more": !next_cursor.is_null(),
    });
    if let Some(p) = partial_opt {
        out["partial"] = Value::Bool(p);
    }
    if let Some(cs) = coverage_source_opt {
        out["coverage_source"] = Value::String(cs.to_string());
    }
    Ok(out)
}

#[derive(Debug, Clone)]
struct AgListItem {
    conversation_id: String,
    title: String,
    workspace: Option<String>,
    status: String,
    raw_status: String,
    step_count: u64,
    updated_at: Option<String>,
}

fn normalize_ag_list_status(raw: &str) -> &'static str {
    match raw {
        "RUNNING" | "CASCADE_RUN_STATUS_RUNNING" | "running" => "running",
        "IDLE" | "CASCADE_RUN_STATUS_IDLE" | "idle" => "idle",
        _ => "unknown",
    }
}

/// Descending by `updated_at` (Some before None, newer timestamps first), tie-broken ascending by `conversation_id`.
fn cmp_ag_list_key(
    a_ts: Option<&str>,
    a_id: &str,
    b_ts: Option<&str>,
    b_id: &str,
) -> Ordering {
    match (a_ts, b_ts) {
        (Some(ta), Some(tb)) => tb.cmp(ta).then_with(|| a_id.cmp(b_id)),
        (Some(_), None) => Ordering::Less,
        (None, Some(_)) => Ordering::Greater,
        (None, None) => a_id.cmp(b_id),
    }
}

fn encode_ag_list_cursor(updated_at: Option<&str>, cid: &str) -> String {
    let payload = json!({
        "ts": updated_at,
        "id": cid,
    });
    let raw = serde_json::to_vec(&payload).unwrap_or_default();
    format!("agv1:{}", URL_SAFE_NO_PAD.encode(raw))
}

fn decode_ag_list_cursor(raw: &str) -> Result<(Option<String>, String), EngineError> {
    let Some(b64) = raw.strip_prefix("agv1:") else {
        return Err(EngineError::new(
            "invalid_cursor",
            "无效的反重力列表分页游标，请从第一页重新查询",
        ));
    };
    let bytes = URL_SAFE_NO_PAD.decode(b64).map_err(|_| {
        EngineError::new("invalid_cursor", "无效的反重力列表分页游标，请从第一页重新查询")
    })?;
    let val: Value = serde_json::from_slice(&bytes).map_err(|_| {
        EngineError::new("invalid_cursor", "无效的反重力列表分页游标，请从第一页重新查询")
    })?;
    let Some(id) = val
        .get("id")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty() && s.len() <= 256)
    else {
        return Err(EngineError::new(
            "invalid_cursor",
            "无效的反重力列表分页游标，请从第一页重新查询",
        ));
    };
    let ts = match val.get("ts") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) if s.len() <= 64 => Some(s.clone()),
        _ => {
            return Err(EngineError::new(
                "invalid_cursor",
                "无效的反重力列表分页游标，请从第一页重新查询",
            ));
        }
    };
    Ok((ts, id.to_string()))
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
    let resolved = resolve_target_inner_async(engine, principal, caller, &raw_target, Some(caller)).await?;
    if !principal_allows_host_snapshot(principal, caller, &resolved.identity) {
        return Err(
            EngineError::forbidden("当前连接未获读取该对话近期快照的授权")
                .with_reason_code("host_snapshot_not_authorized"),
        );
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
        if let Some(bridge) = engine.await_relay_bridge(Duration::from_secs(9)).await {
            let reply = bridge
                .query_remote_snapshot(&resolved.identity.machine_id, caller, &resolved.identity, last_rounds)
                .await?;
            host_reads::validate_remote_snapshot(&reply, &resolved.identity)?;
            return Ok(with_preview_hint(reply, &resolved.identity.host));
        }
        return Err(relay_unavailable_error(engine));
    }

    let host = resolved.identity.host.as_str();
    let thread_id = &resolved.identity.conversation_id;
    let (mut messages, window_empty) = match host {
        "antigravity" => host_reads::antigravity_snapshot(engine, thread_id).await?,
        "codex" => {
            let response = host_reads::codex_snapshot(engine, &resolved.adapter_id, thread_id, last_rounds).await?;
            return Ok(with_preview_hint(response, host));
        }
        _ => return Err(read_error(SNAPSHOT, "host_unsupported", host)),
    };

    if messages.len() > max_messages {
        let drop_n = messages.len() - max_messages;
        messages.drain(0..drop_n);
    }

    let mut result = json!({
        "target": resolved.to_snapshot_json(),
        "observed_at": now_iso(),
        "last_rounds": last_rounds,
        "messages": messages,
    });
    if window_empty {
        result["partial"] = json!(true);
        result["preview_hint"] = json!("最近的步骤中没有可展示的对话正文，不代表对话为空。获准查阅原文时，请在目标机用 memory-store 的 conversation_read_original 核对。");
    }
    Ok(with_preview_hint(result, host))
}

const SNAPSHOT_PREVIEW_CHARS: usize = 1200;

fn snapshot_item(role: &str, text: &str) -> Value {
    let original_chars = text.chars().count();
    json!({
        "role": role,
        "text": text.chars().take(SNAPSHOT_PREVIEW_CHARS).collect::<String>(),
        "truncated": original_chars > SNAPSHOT_PREVIEW_CHARS,
        "original_chars": original_chars,
    })
}

fn with_preview_hint(mut reply: Value, host: &str) -> Value {
    if !reply.is_object() || (host != "codex" && reply.get("preview_hint").is_some()) {
        return reply;
    }
    let mut hint = String::new();
    if host == "codex" {
        let mut any_text = false;
        let mut summary = false;
        let mut hidden = false;
        let aggregate_summary = has_reason(&reply, "native_display_summary");
        let visibility_gap = has_reason(&reply, "visibility_unavailable");
        for key in ["turns", "rounds"] {
            if let Some(turns) = reply.get_mut(key).and_then(Value::as_array_mut) {
                for turn in turns {
                    if turn.get("body_visibility").is_some_and(|value| value == "unavailable") {
                        hidden = true;
                        if let Some(obj) = turn.as_object_mut() {
                            if obj.contains_key("messages") {
                                obj.insert("messages".to_string(), json!([]));
                            }
                        }
                        continue;
                    }
                    let has_text = turn.get("messages").and_then(Value::as_array).is_some_and(|items| {
                        items.iter().any(|item| item.get("text").and_then(Value::as_str).is_some_and(|text| !text.trim().is_empty()))
                    });
                    any_text |= has_text;
                    summary |= has_text && (aggregate_summary || turn.get("body_visibility").is_some_and(|value| value == "native_summary"));
                }
            }
        }
        if summary {
            hint.push_str("含 Codex 保存的跨重启摘要（每轮开头和终答），可能不含中途插话。");
            reply["partial"] = json!(true);
        }
        if hidden || visibility_gap {
            reply["partial"] = json!(true);
            if any_text {
                hint.push_str("有些轮次或消息的正文不可见。");
            } else {
                hint.push_str("本次仅取得轮次信息，正文不可用，不代表对话为空。");
                reply["reason_code"] = json!("codex_visibility_unavailable");
            }
        }
    }
    let messages = reply
        .get("messages")
        .and_then(Value::as_array)
        .filter(|items| !items.is_empty())
        .or_else(|| reply.get("rounds").and_then(Value::as_array))
        .map(Vec::as_slice)
        .unwrap_or_default();
    let is_clipped = |item: &Value| item.get("truncated").and_then(Value::as_bool) == Some(true);
    let clipped = messages.iter().any(is_clipped)
        || ["turns", "rounds"]
            .into_iter()
            .filter_map(|key| reply.get(key)?.as_array())
            .flatten()
            .filter_map(|turn| turn.get("messages")?.as_array())
            .flatten()
            .any(is_clipped)
        || reply
            .pointer("/coverage/reasons")
            .and_then(Value::as_array)
            .is_some_and(|reasons| reasons.iter().any(|reason| reason == "text_limited"));
    let reason = if clipped {
        "有消息只展示了部分正文，不能据此判断原信缺字。"
    } else if host == "antigravity"
        && messages.iter().any(|item| {
            item.get("truncated").and_then(Value::as_bool).is_none()
                && item
                    .get("text")
                    .and_then(Value::as_str)
                    .is_some_and(|text| {
                        text.chars().take(SNAPSHOT_PREVIEW_CHARS).count() == SNAPSHOT_PREVIEW_CHARS
                    })
        })
    {
        "来源未标明长消息是否截断，预览可能不完整。"
    } else if hint.is_empty() {
        return reply;
    } else {
        ""
    };
    reply["preview_hint"] = json!(format!(
        "{hint}{reason}已知原消息 ID 时用 communication_get_message 核对原信；获准查阅完整对话时，请在目标机用 memory-store 的 conversation_read_original。"
    ));
    reply
}

#[test]
fn remote_snapshot_checks_the_returned_conversation_and_accepts_legacy_identifiers() {
    let target = StoreIdentity {
        machine_id: "peer".into(), host: "codex".into(), surface: "desktop".into(),
        conversation_id: "22222222-2222-4222-8222-222222222222".into(),
    };
    let legacy = json!({"machine_id":"peer","conversation_id":target.conversation_id,"messages":[]});
    assert!(host_reads::validate_remote_snapshot(&legacy, &target).is_ok());
    let reply = json!({"target":target,"thread_id":target.conversation_id,"turns":[]});
    assert!(host_reads::validate_remote_snapshot(&reply, &target).is_ok());
    for key in ["machine_id", "host", "surface", "conversation_id", "thread_id"] {
        for nested in [true, false] {
            let mut mismatch = reply.clone();
            let scope = if nested { &mut mismatch["target"] } else { &mut mismatch };
            scope[key] = json!("wrong");
            assert!(host_reads::validate_remote_snapshot(&mismatch, &target).is_err());
        }
    }
    for malformed in [
        json!({}),
        json!({"rounds":[]}),
        json!({"target":target,"turns":null}),
        json!({"target":target,"rounds":[{"thread_id":"different"}]}),
        json!({"machine_id":"peer","target":{"conversation_id":target.conversation_id},"turns":[]}),
    ] {
        assert!(host_reads::validate_remote_snapshot(&malformed, &target).is_err());
    }
}

#[test]
fn codex_probe_deadlines_report_a_timeout() {
    for detail in ["probe_step_timeout", "probe_budget_exhausted"] {
        let error = codex_error(LIST, CodexProxyError::Unconfirmed(detail.to_owned()));
        assert_eq!(error.reason_code.as_deref(), Some("codex_read_timeout"));
    }
}

#[test]
fn snapshot_hint_does_not_guess_lengths_for_previous_peers_or_codex() {
    let old = json!({"rounds":[{"role":"user","text":"甲".repeat(1200)}]});
    let legacy = with_preview_hint(old.clone(), "antigravity");
    assert!(legacy["preview_hint"].as_str().unwrap().contains("未标明"));
    assert_eq!(legacy["rounds"], old["rounds"]);
    let empty = json!({"messages":null, "rounds":old["rounds"]});
    let fallback = with_preview_hint(empty, "antigravity");
    assert_eq!(fallback["preview_hint"], legacy["preview_hint"]);
    let complete = json!({"messages":[{"role":"user","text":"🐈".repeat(1200),
        "truncated":false, "original_chars":1200}]});
    assert_eq!(with_preview_hint(complete.clone(), "antigravity"), complete);
    let proxy = json!({"turns":[{"messages":[{"role":"assistant","text":"甲"}]}],
        "coverage":{"partial":true,"reasons":["text_limited"]}});
    let result = with_preview_hint(proxy.clone(), "codex");
    assert!(result["preview_hint"].is_string());
    assert_eq!(result["turns"], proxy["turns"]);
    assert_eq!(result["coverage"], proxy["coverage"]);
    for key in ["turns", "rounds"] {
        let nested = json!({(key):[{"messages":[{"text":"片段","truncated":true}]}]});
        let annotated = with_preview_hint(nested.clone(), "codex");
        assert!(annotated["preview_hint"].is_string());
        assert_eq!(annotated[key], nested[key]);
    }
    let partial = json!({"coverage":{"partial":true,"reasons":["turn_in_progress"]}});
    assert_eq!(with_preview_hint(partial.clone(), "codex"), partial);
}

fn extract_snapshot_messages_from_steps(resp: &Value, messages: &mut Vec<Value>) {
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
                messages.push(snapshot_item("user", &txt));
            } else if let Some(txt) = step
                .pointer("/plannerResponse/modifiedResponse")
                .or_else(|| step.pointer("/plannerResponse/response"))
                .and_then(Value::as_str)
            {
                if !txt.trim().is_empty() {
                    messages.push(snapshot_item("assistant", txt));
                }
            }
        }
    }
}

fn build_activity_json(
    scope: &str,
    a: &crate::serve::store::ConsumptionActivity,
) -> Value {
    build_activity_json_with_failure(scope, a, None)
}

fn build_activity_json_with_failure(
    scope: &str,
    a: &crate::serve::store::ConsumptionActivity,
    execution_failure: Option<&Value>,
) -> Value {
    let active_failure = execution_failure.filter(|ef| ef.get("current").and_then(Value::as_bool) == Some(true));
    let (health_hint, hint_reason): (&str, String) = if let Some(ef) = active_failure {
        let detail = ef
            .get("detail_code")
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
            .or_else(|| ef.get("code").and_then(Value::as_str))
            .unwrap_or("unknown");
        if ef.get("retryable").and_then(Value::as_bool) != Some(true) {
            (
                "execution_failed",
                format!("目标对话当前存在不可重试执行失败（{detail}），请查看 execution_failure"),
            )
        } else if a.stalled_reply_required_count > 0 {
            ("stalled", "存在超期未回应的需回信消息".to_string())
        } else if a.done_without_reply_count > 0 {
            ("done_without_reply", "存在已标完成但未回信的需回信消息".to_string())
        } else {
            (
                "degraded",
                format!("目标对话尾部存在可重试执行错误（{detail}），请查看 execution_failure 或等待自动恢复"),
            )
        }
    } else if a.stalled_reply_required_count > 0 {
        ("stalled", "存在超期未回应的需回信消息".to_string())
    } else if a.done_without_reply_count > 0 {
        ("done_without_reply", "存在已标完成但未回信的需回信消息".to_string())
    } else {
        ("healthy", "近期消费正常，无超期未回应或卡滞积压".to_string())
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

#[cfg(test)]
mod plan20_tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    async fn spawn_mock_codex(
        handler: impl Fn(String, Value) -> (u16, Value) + Send + Sync + 'static,
    ) -> (u16, tokio::task::JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let handler = Arc::new(handler);
        let handle = tokio::spawn(async move {
            while let Ok((mut sock, _)) = listener.accept().await {
                let handler = Arc::clone(&handler);
                tokio::spawn(async move {
                    let mut buf = Vec::new();
                    let mut tmp = [0u8; 4096];
                    let header_end = loop {
                        let n = sock.read(&mut tmp).await.unwrap_or(0);
                        if n == 0 {
                            return;
                        }
                        buf.extend_from_slice(&tmp[..n]);
                        if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                            break pos + 4;
                        }
                    };
                    let hdr = String::from_utf8_lossy(&buf[..header_end]).to_string();
                    let content_len: usize = hdr
                        .lines()
                        .find_map(|l| {
                            let (k, v) = l.split_once(':')?;
                            k.eq_ignore_ascii_case("content-length")
                                .then(|| v.trim().parse().ok())
                                .flatten()
                        })
                        .unwrap_or(0);
                    while buf.len() < header_end + content_len {
                        let n = sock.read(&mut tmp).await.unwrap_or(0);
                        if n == 0 {
                            break;
                        }
                        buf.extend_from_slice(&tmp[..n]);
                    }
                    let req_line = hdr.lines().next().unwrap_or("");
                    let path = req_line.split_whitespace().nth(1).unwrap_or("").to_string();
                    let body: Value =
                        serde_json::from_slice(&buf[header_end..header_end + content_len])
                            .unwrap_or(Value::Null);
                    let (status, resp_val) = handler(path, body);
                    let resp_body = resp_val.to_string();
                    let resp = format!(
                        "HTTP/1.1 {status} OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        resp_body.len(),
                        resp_body
                    );
                    let _ = sock.write_all(resp.as_bytes()).await;
                });
            }
        });
        (port, handle)
    }

    #[tokio::test]
    async fn probe_codex_partial_list_never_reports_not_found_and_falls_back_to_snapshot() {
        let snapshot_hits = Arc::new(AtomicUsize::new(0));
        let hits_c = Arc::clone(&snapshot_hits);
        let (port, srv) = spawn_mock_codex(move |path, _body| match path.as_str() {
            "/v1/threads/list" => (
                200,
                json!({
                    "threads": [],
                    "next_cursor": null,
                    "coverage": { "partial": true, "reasons": ["result_limited"] }
                }),
            ),
            "/v1/threads/snapshot" => {
                hits_c.fetch_add(1, Ordering::SeqCst);
                (403, json!({ "ok": false, "error": { "code": "forbidden" } }))
            }
            _ => (404, json!({})),
        })
        .await;
        let client = CodexProxyClient::new(
            &format!("http://127.0.0.1:{port}"),
            "tok-main",
            Some("tok-read"),
            3000,
        )
        .unwrap();
        let CodexProbe { online, exists, running, raw, .. } = probe_codex_thread(
            &client,
            "synthetic-thread-live",
            true,
            Instant::now() + Duration::from_secs(10),
        )
        .await;
        assert!(online, "partial list response proves host is online");
        assert!(exists.is_null(), "partial list must NOT fabricate exists=false");
        assert!(running.is_null());
        assert_eq!(raw, json!("unknown"));
        assert_eq!(snapshot_hits.load(Ordering::SeqCst), 1);
        srv.abort();
    }

    #[tokio::test]
    async fn probe_codex_snapshot_partial_empty_echo_never_fabricates_exists_true() {
        // Real `codex-thread-read.mjs` echoes `thread_id` + `turns: []` + `coverage.partial: true`
        // with HTTP 200 on `read_deadline` / `native_read_unavailable` (even for missing threads).
        let (port_echo, srv_echo) = spawn_mock_codex(|path, _body| match path.as_str() {
            "/v1/threads/list" => (
                200,
                json!({
                    "threads": [],
                    "next_cursor": null,
                    "coverage": { "partial": true, "reasons": ["result_limited"] }
                }),
            ),
            "/v1/threads/snapshot" => (
                200,
                json!({
                    "thread_id": "synthetic-thread-missing",
                    "turns": [],
                    "coverage": { "partial": true, "reasons": ["native_read_unavailable"] }
                }),
            ),
            _ => (404, json!({})),
        })
        .await;
        let client_echo = CodexProxyClient::new(
            &format!("http://127.0.0.1:{port_echo}"),
            "tok-main",
            Some("tok-read"),
            3000,
        )
        .unwrap();
        let CodexProbe { online, exists, running, raw, .. } = probe_codex_thread(
            &client_echo,
            "synthetic-thread-missing",
            true,
            Instant::now() + Duration::from_secs(10),
        )
        .await;
        assert!(online);
        assert!(
            exists.is_null(),
            "partial empty snapshot echo must return exists=null, never false positive true"
        );
        assert!(running.is_null());
        assert_eq!(raw, json!("unknown"));
        srv_echo.abort();

        // When snapshot has concrete turns (even with partial=true), exists=true and status maps
        // consistently (`unknown` -> running=null, `inProgress` -> running=true).
        let (port_real, srv_real) = spawn_mock_codex(|path, _body| match path.as_str() {
            "/v1/threads/list" => (200, json!({
                "threads": [], "coverage": { "partial": true, "reasons": ["result_limited"] }
            })),
            "/v1/threads/snapshot" => (
                200,
                json!({
                    "thread_id": "synthetic-thread-live",
                    "turns": [{ "status": "unknown" }],
                    "coverage": { "partial": true, "reasons": ["truncated"] }
                }),
            ),
            _ => (404, json!({})),
        })
        .await;
        let client_real = CodexProxyClient::new(
            &format!("http://127.0.0.1:{port_real}"),
            "tok-main",
            Some("tok-read"),
            3000,
        )
        .unwrap();
        let CodexProbe { online: online2, exists: exists2, running: running2, raw: raw2, .. } =
            probe_codex_thread(
                &client_real,
                "synthetic-thread-live",
                true,
                Instant::now() + Duration::from_secs(10),
            )
            .await;
        assert!(online2);
        assert_eq!(exists2, json!(true));
        assert!(running2.is_null(), "unknown turn status must map to running=null");
        assert_eq!(raw2, json!("unknown"));
        srv_real.abort();
    }

    #[tokio::test]
    async fn probe_codex_504_and_429_stay_online_while_401_404_and_refused_short_circuit() {
        let (port_504, srv_504) = spawn_mock_codex(|path, _body| match path.as_str() {
            "/v1/threads/list" => (504, json!({ "error": { "code": "read_deadline" } })),
            "/v1/threads/snapshot" => (429, json!({ "error": { "code": "thread_read_busy" } })),
            _ => (404, json!({})),
        })
        .await;
        let client_504 = CodexProxyClient::new(
            &format!("http://127.0.0.1:{port_504}"),
            "tok-main",
            Some("tok-read"),
            3000,
        )
        .unwrap();
        let CodexProbe { online, exists, raw, .. } = probe_codex_thread(
            &client_504,
            "synthetic-thread-live",
            true,
            Instant::now() + Duration::from_secs(10),
        )
        .await;
        assert!(online, "HTTP 504/429 from proxy must NOT report host_online=false");
        assert!(exists.is_null());
        assert_eq!(raw, json!("unknown"));
        srv_504.abort();

        // 401 and 404 (wrong service on recycled port) MUST short-circuit on the first request
        // and return host_online=false so outer observe_codex_status hot-reloads port/token!
        for code in [401u16, 404u16] {
            let hits = Arc::new(AtomicUsize::new(0));
            let hits_c = Arc::clone(&hits);
            let (port_err, srv_err) = spawn_mock_codex(move |_, _| {
                hits_c.fetch_add(1, Ordering::SeqCst);
                (code, json!({ "ok": false }))
            })
            .await;
            let client_err = CodexProxyClient::new(
                &format!("http://127.0.0.1:{port_err}"),
                "tok-stale",
                Some("tok-read-stale"),
                3000,
            )
            .unwrap();
            let CodexProbe { online: online_err, .. } = probe_codex_thread(
                &client_err,
                "synthetic-thread-live",
                true,
                Instant::now() + Duration::from_secs(10),
            )
            .await;
            assert!(
                !online_err,
                "HTTP {code} must return host_online=false to trigger reload"
            );
            assert_eq!(
                hits.load(Ordering::SeqCst),
                1,
                "HTTP {code} must short-circuit immediately without hitting snapshot/limit=1"
            );
            srv_err.abort();
        }
    }

    #[tokio::test]
    async fn codex_list_retries_smaller_page_on_504_and_marks_degraded_when_both_fail() {
        let seen_limits = Arc::new(std::sync::Mutex::new(Vec::<u64>::new()));
        let limits_c = Arc::clone(&seen_limits);
        let (port_recover, srv_recover) = spawn_mock_codex(move |_path, body| {
            let lim = body.get("limit").and_then(Value::as_u64).unwrap_or(0);
            limits_c.lock().unwrap().push(lim);
            if lim > 5 {
                (504, json!({ "error": { "code": "read_deadline" } }))
            } else {
                (
                    200,
                    json!({
                        "threads": [{ "thread_id": "synthetic-thread-1", "title": "Latest", "status": "idle" }],
                        "next_cursor": null
                    }),
                )
            }
        })
        .await;
        let client_recover = Arc::new(
            CodexProxyClient::new(
                &format!("http://127.0.0.1:{port_recover}"),
                "tok-main",
                Some("tok-read"),
                3000,
            )
            .unwrap(),
        );
        let (resp, degraded) =
            fetch_codex_list_with_fallback(Some(client_recover), |_| None, 20, None).await;
        assert!(degraded, "recovered small-page fallback must flag partial/degraded");
        let resp = resp.expect("small page retry should return newest threads");
        assert_eq!(resp["threads"].as_array().unwrap().len(), 1);
        assert_eq!(*seen_limits.lock().unwrap(), vec![20, 5]);
        srv_recover.abort();

        let (port_fail, srv_fail) =
            spawn_mock_codex(|_, _| (504, json!({ "error": { "code": "read_deadline" } }))).await;
        let client_fail = Arc::new(
            CodexProxyClient::new(
                &format!("http://127.0.0.1:{port_fail}"),
                "tok-main",
                Some("tok-read"),
                3000,
            )
            .unwrap(),
        );
        let (resp2, degraded2) =
            fetch_codex_list_with_fallback(Some(client_fail), |_| None, 20, None).await;
        assert!(matches!(resp2, Err(CodexProxyError::ReadRejected { http_status: 504, code: "read_deadline" })));
        assert!(degraded2, "double 504 must preserve the failed small-page attempt");
        srv_fail.abort();
    }

    #[test]
    fn activity_health_hint_downgrades_on_current_execution_failure() {
        let clean = crate::serve::store::ConsumptionActivity::default();
        let healthy = build_activity_json_with_failure("conversation", &clean, None);
        assert_eq!(healthy["health_hint"], "healthy");

        let hist = json!({ "current": false, "code": "api_error", "detail_code": "auth_forbidden", "retryable": false });
        assert_eq!(
            build_activity_json_with_failure("conversation", &clean, Some(&hist))["health_hint"],
            "healthy"
        );

        let fatal = json!({ "current": true, "code": "api_error", "detail_code": "auth_forbidden", "retryable": false });
        let out_fatal = build_activity_json_with_failure("conversation", &clean, Some(&fatal));
        assert_eq!(out_fatal["health_hint"], "execution_failed");
        assert!(out_fatal["hint_reason"].as_str().unwrap().contains("auth_forbidden"));

        let missing_retryable = json!({ "current": true, "code": "executor_model_not_found" });
        assert_eq!(
            build_activity_json_with_failure("conversation", &clean, Some(&missing_retryable))
                ["health_hint"],
            "execution_failed"
        );

        let transient = json!({ "current": true, "code": "api_error", "detail_code": "rate_limited", "retryable": true });
        let out_tr = build_activity_json_with_failure("conversation", &clean, Some(&transient));
        assert_eq!(out_tr["health_hint"], "degraded");
        assert!(out_tr["hint_reason"].as_str().unwrap().contains("rate_limited"));

        let mut stalled = crate::serve::store::ConsumptionActivity::default();
        stalled.stalled_reply_required_count = 1;
        assert_eq!(
            build_activity_json_with_failure("conversation", &stalled, Some(&transient))
                ["health_hint"],
            "stalled",
            "stalled queue outranks retryable transient error"
        );
        assert_eq!(
            build_activity_json_with_failure("conversation", &stalled, Some(&fatal))
                ["health_hint"],
            "execution_failed",
            "non-retryable fatal execution failure outranks stalled queue"
        );
    }
}
