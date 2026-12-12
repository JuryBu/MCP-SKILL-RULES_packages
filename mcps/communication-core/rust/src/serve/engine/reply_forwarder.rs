//! Owner QQ quote-reply polling & automatic forwarding (`src/reply-forwarding.mjs` parity).
//! Scans recent (4-hour descending hot pool) `napcat_owner` deliveries whose adapter has
//! `reply_events.enabled == true`, reads quote-reply events via `napcat_owner_events_read`,
//! verifies `resp.route`, `owner_sender_allowlist` & `quoted_message_id`, and forwards replies
//! back to the originating conversation with Node-compatible idempotent deduplication
//! (`owner-reply:<sha256([messageId, eventId])>`).

use std::collections::{HashSet, VecDeque};
use std::sync::{Arc, Mutex, OnceLock};

use chrono::{DateTime, Duration, SecondsFormat, Utc};
use serde_json::{json, Value};

use crate::serve::config::{IdentityConfig, PrincipalConfig};
use crate::serve::engine::auth::sha256_hex;
use crate::serve::engine::messaging::handle_send_message;
use crate::serve::engine::CoreEngine;
use crate::serve::store::{identity_key, StoreIdentity};

const HOT_POOL_HOURS: i64 = 4;
const MAX_CANDIDATES_PER_TICK: usize = 16;
const MAX_FORWARDED_CACHE: usize = 2048;

struct ForwardedEventCache {
    set: HashSet<String>,
    order: VecDeque<String>,
}

impl ForwardedEventCache {
    fn new() -> Self {
        Self {
            set: HashSet::new(),
            order: VecDeque::new(),
        }
    }

    fn contains(&self, key: &str) -> bool {
        self.set.contains(key)
    }

    fn insert(&mut self, key: String) {
        if self.set.contains(&key) {
            return;
        }
        while self.order.len() >= MAX_FORWARDED_CACHE {
            if let Some(oldest) = self.order.pop_front() {
                self.set.remove(&oldest);
            }
        }
        self.set.insert(key.clone());
        self.order.push_back(key);
    }
}

static FORWARDED_EVENTS: OnceLock<Mutex<ForwardedEventCache>> = OnceLock::new();

fn forwarded_cache() -> &'static Mutex<ForwardedEventCache> {
    FORWARDED_EVENTS.get_or_init(|| Mutex::new(ForwardedEventCache::new()))
}

struct ForwardingCandidate {
    message_id: String,
    adapter_id: String,
    orig_qq_msg_id: String,
    route_generation: i64,
    updated_at_ms: i64,
    orig_caller: StoreIdentity,
    orig_target: StoreIdentity,
    ttl_ms: i64,
    owner_allowlist: Vec<String>,
    rule_id: String,
}

pub async fn tick_owner_replies_once(engine: &Arc<CoreEngine>) {
    // Collect QQ targets whose napcat_mcp client has reply_events enabled
    let mut qq_target_keys: Vec<String> = Vec::new();
    let mut target_to_adapter: std::collections::HashMap<String, (String, String)> =
        std::collections::HashMap::new();
    for t in &engine.config.targets {
        if t.host != "qq" {
            continue;
        }
        let Some(client) = engine.napcat_mcp_clients.get(&t.adapter_id) else {
            continue;
        };
        if !client.cfg.reply_events_enabled {
            continue;
        }
        let ident = StoreIdentity {
            machine_id: t.machine_id.clone(),
            host: t.host.clone(),
            surface: t.surface.clone(),
            conversation_id: t.conversation_id.clone(),
        };
        if let Ok(key) = identity_key(&ident) {
            target_to_adapter.insert(key.clone(), (t.adapter_id.clone(), t.binding_id.clone()));
            qq_target_keys.push(key);
        }
    }
    if qq_target_keys.is_empty() {
        return;
    }

    let now = Utc::now();
    let cutoff_dt = now - Duration::hours(HOT_POOL_HOURS);
    let cutoff_ms = cutoff_dt.timestamp_millis();
    let cutoff_iso = cutoff_dt.to_rfc3339_opts(SecondsFormat::Millis, true);

    let eng_scan = Arc::clone(engine);
    let cutoff_iso_scan = cutoff_iso.clone();
    let candidates: Vec<ForwardingCandidate> = engine
        .run_blocking_serialized(move || {
        let engine = &eng_scan;
        let store = engine.lock_store();
        let key_refs: Vec<&str> = qq_target_keys.iter().map(String::as_str).collect();
        let all_deliveries = match store.list_recent_deliveries_for_targets_since(
            &key_refs,
            Some(&["accepted", "unknown"]),
            &cutoff_iso_scan,
            32,
        ) {
            Ok(rows) => rows,
            Err(err) => {
                eprintln!(
                    "{}",
                    json!({
                        "event": "owner_reply_scan_store_error",
                        "error": err.to_string(),
                    })
                );
                return Vec::new();
            }
        };

        let mut list = Vec::new();
        for del in all_deliveries {
            let updated_str = del.get("updated_at").and_then(Value::as_str).unwrap_or("");
            let Ok(dt) = DateTime::parse_from_rfc3339(updated_str) else {
                continue;
            };
            let updated_ms = dt.timestamp_millis();
            if updated_ms < cutoff_ms {
                continue;
            }
            let Some(receipt) = del.pointer("/evidence/evidence/native_receipt") else {
                continue;
            };
            if receipt.get("provider").and_then(Value::as_str) != Some("napcat_owner")
                || receipt.get("verified").and_then(Value::as_bool) != Some(true)
                || receipt.get("state_persisted").and_then(Value::as_bool) != Some(true)
            {
                continue;
            }
            let Some(orig_qq_msg_id) = receipt.get("message_id").and_then(Value::as_str) else {
                continue;
            };
            let Some(route_gen) = receipt
                .pointer("/reply_route/generation")
                .and_then(Value::as_i64)
                .filter(|g| *g >= 1)
            else {
                continue;
            };
            let Some(target_key) = del.get("target_key").and_then(Value::as_str) else {
                continue;
            };
            let Some((adapter_id, from_binding_id)) = target_to_adapter.get(target_key) else {
                continue;
            };
            let Some(client) = engine.napcat_mcp_clients.get(adapter_id) else {
                continue;
            };
            if client.cfg.reply_route_generation != Some(route_gen) {
                continue;
            }
            let Some(msg_id) = del.get("message_id").and_then(Value::as_str) else {
                continue;
            };
            let Ok(Some(msg)) = store.get_message(msg_id) else {
                continue;
            };
            let orig_target = match StoreIdentity::from_key(target_key) {
                Ok(id) if id.host == "qq" && matches!(id.surface.as_str(), "private" | "group") => {
                    id
                }
                _ => {
                    let Some(t_val) = msg.pointer("/envelope/target") else {
                        continue;
                    };
                    match serde_json::from_value::<StoreIdentity>(t_val.clone()) {
                        Ok(id)
                            if id.host == "qq"
                                && matches!(id.surface.as_str(), "private" | "group") =>
                        {
                            id
                        }
                        _ => continue,
                    }
                }
            };
            if let Some(ref cfg_target_key) = client.cfg.reply_target_key {
                if orig_target.conversation_id != *cfg_target_key {
                    continue;
                }
            }
            let captured_route_ok =
                receipt
                    .get("reply_route")
                    .and_then(Value::as_object)
                    .is_some_and(|rr| {
                        rr.get("route_key").and_then(Value::as_str)
                            == Some(client.cfg.route_key.as_str())
                            && rr.get("conversation_id").and_then(Value::as_str)
                                == Some(client.cfg.conversation_id.as_str())
                            && rr.get("target_key").and_then(Value::as_str)
                                == Some(orig_target.conversation_id.as_str())
                            && rr.get("generation").and_then(Value::as_i64) == Some(route_gen)
                    });
            if !captured_route_ok {
                continue;
            }
            let Some(orig_caller_val) = msg.pointer("/envelope/caller") else {
                continue;
            };
            let Ok(orig_caller) = serde_json::from_value::<StoreIdentity>(orig_caller_val.clone())
            else {
                continue;
            };
            if orig_caller.machine_id != engine.local_machine_id
                || !matches!(orig_caller.host.as_str(), "antigravity" | "codex")
            {
                continue;
            }
            let principal_id = msg.get("principal_id").and_then(Value::as_str).unwrap_or("");
            let matched_rule = find_matching_rule(engine, principal_id, from_binding_id, &orig_caller);
            let (rule_id, ttl_ms, allowlist) = match matched_rule {
                Some((rid, ttl, mut rule_allow)) => {
                    if rule_allow.is_empty() {
                        rule_allow = client.cfg.owner_sender_allowlist.clone();
                    }
                    (rid, ttl, rule_allow)
                }
                None => (
                    format!("auto-{}", from_binding_id),
                    HOT_POOL_HOURS * 3_600_000,
                    client.cfg.owner_sender_allowlist.clone(),
                ),
            };
            if allowlist.is_empty() {
                continue;
            }
            let age_ms = now.timestamp_millis().saturating_sub(updated_ms);
            if age_ms > ttl_ms {
                continue;
            }
            list.push(ForwardingCandidate {
                message_id: msg_id.to_string(),
                adapter_id: adapter_id.clone(),
                orig_qq_msg_id: orig_qq_msg_id.to_string(),
                route_generation: route_gen,
                updated_at_ms: updated_ms,
                orig_caller,
                orig_target,
                ttl_ms,
                owner_allowlist: allowlist,
                rule_id,
            });
        }
        // 4-hour descending hot pool (newest first)
        list.sort_by(|a, b| b.updated_at_ms.cmp(&a.updated_at_ms));
        list.truncate(MAX_CANDIDATES_PER_TICK);
        list
    })
    .await;

    for cand in candidates {
        if engine.shutdown.is_cancelled() {
            break;
        }
        let Some(client) = engine.napcat_mcp_clients.get(&cand.adapter_id) else {
            continue;
        };
        let allow_set: HashSet<&str> = cand.owner_allowlist.iter().map(String::as_str).collect();
        let mut cursor: Option<String> = None;
        for _page in 0..4 {
            let resp = match client
                .read_owner_events(
                    &cand.orig_qq_msg_id,
                    cand.route_generation,
                    cursor.as_deref(),
                    Some(25),
                )
                .await
            {
                Ok(r) => r,
                Err(err) => {
                    eprintln!(
                        "{}",
                        json!({
                            "event": "owner_reply_read_failed",
                            "message_id": cand.message_id,
                            "orig_qq_msg_id": cand.orig_qq_msg_id,
                            "error": err.to_string(),
                        })
                    );
                    break;
                }
            };
            if resp.get("ok").and_then(Value::as_bool) != Some(true) {
                break;
            }
            let route_valid = resp
                .get("route")
                .and_then(Value::as_object)
                .is_some_and(|rt| {
                    rt.get("route_key").and_then(Value::as_str)
                        == Some(client.cfg.route_key.as_str())
                        && rt.get("conversation_id").and_then(Value::as_str)
                            == Some(client.cfg.conversation_id.as_str())
                        && rt.get("target_key").and_then(Value::as_str)
                            == Some(cand.orig_target.conversation_id.as_str())
                        && rt.get("generation").and_then(Value::as_i64)
                            == Some(cand.route_generation)
                });
            let orig_id_valid = resp
                .get("original_qq_message_id")
                .and_then(Value::as_str)
                .map_or(true, |id| id == cand.orig_qq_msg_id);
            if !route_valid || !orig_id_valid {
                eprintln!(
                    "{}",
                    json!({
                        "event": "owner_reply_route_mismatch",
                        "message_id": cand.message_id,
                        "orig_qq_msg_id": cand.orig_qq_msg_id,
                        "expected_target_key": cand.orig_target.conversation_id,
                        "expected_generation": cand.route_generation,
                    })
                );
                break;
            }
            let Some(events) = resp.get("events").and_then(Value::as_array) else {
                break;
            };
            for ev in events {
                let Some(event_id) = ev.get("event_id").and_then(Value::as_str) else {
                    continue;
                };
                let Some(sender_id) = ev.get("sender_id").and_then(Value::as_str) else {
                    continue;
                };
                let quoted = ev.get("quoted_message_id").and_then(Value::as_str).unwrap_or("");
                let text = ev.get("text").and_then(Value::as_str).unwrap_or("").trim();
                if quoted != cand.orig_qq_msg_id
                    || !allow_set.contains(sender_id)
                    || text.is_empty()
                {
                    continue;
                }
                let cache_key = format!("{}:{event_id}", cand.message_id);
                let already_forwarded = forwarded_cache()
                    .lock()
                    .ok()
                    .is_some_and(|c| c.contains(&cache_key));
                if already_forwarded {
                    continue;
                }

                // Node-compatible digest([messageId, eventId]) dedupe_key (prevents duplicate forwards on Node<->Rust cutover)
                let digest_payload = serde_json::to_string(&json!([&cand.message_id, event_id]))
                    .unwrap_or_else(|_| format!("[\"{}\",\"{}\"]", cand.message_id, event_id));
                let dedupe_key = format!("owner-reply:{}", sha256_hex(digest_payload.as_bytes()));

                // Construct synthetic tightly-scoped forwarding principal limited strictly to orig_caller
                let target_binding = engine
                    .config
                    .targets
                    .iter()
                    .find(|t| {
                        t.machine_id == cand.orig_caller.machine_id
                            && t.host == cand.orig_caller.host
                            && t.surface == cand.orig_caller.surface
                            && t.conversation_id == cand.orig_caller.conversation_id
                    })
                    .map(|t| t.binding_id.clone());
                let fwd_caller = cand.orig_target.clone();
                let fwd_principal = PrincipalConfig {
                    id: format!("owner-reply-forward:{}", cand.rule_id),
                    token: String::new(),
                    identity: IdentityConfig {
                        machine_id: fwd_caller.machine_id.clone(),
                        host: fwd_caller.host.clone(),
                        surface: fwd_caller.surface.clone(),
                        conversation_id: fwd_caller.conversation_id.clone(),
                    },
                    caller_scope: None,
                    address_book_identity_bound: false,
                    allowed_targets: target_binding.into_iter().collect(),
                    allowed_target_scopes: vec![crate::serve::config::ScopeConfig {
                        machine_id: cand.orig_caller.machine_id.clone(),
                        host: cand.orig_caller.host.clone(),
                        surface: cand.orig_caller.surface.clone(),
                    }],
                    origin_kinds: vec!["human_message".to_string()],
                    allowed_channel_reads: Vec::new(),
                    allowed_channel_downloads: Vec::new(),
                    allowed_host_lists: Vec::new(),
                    allowed_host_snapshots: Vec::new(),
                    channel_component: None,
                };
                let args = json!({
                    "caller": fwd_caller,
                    "origin": {
                        "kind": "human_message",
                        "channel": "napcat_owner_reply",
                        "source_ref": format!("owner-event:{event_id}"),
                    },
                    "target": cand.orig_caller,
                    "dedupe_key": dedupe_key,
                    "in_reply_to": cand.message_id,
                    "delivery_policy": "next_model_boundary",
                    "reply_required": false,
                    "text": text,
                });
                match handle_send_message(engine, &fwd_principal, &fwd_caller, &args).await {
                    Ok(res) => {
                        if let Ok(mut cache) = forwarded_cache().lock() {
                            cache.insert(cache_key);
                        }
                        if res.get("duplicate").and_then(Value::as_bool) != Some(true) {
                            eprintln!(
                                "{}",
                                json!({
                                    "event": "owner_reply_forwarded",
                                    "original_message_id": cand.message_id,
                                    "event_id": event_id,
                                    "forwarded_message_id": res.pointer("/message/message_id").cloned().unwrap_or(Value::Null),
                                })
                            );
                        }
                    }
                    Err(err) => {
                        eprintln!(
                            "{}",
                            json!({
                                "event": "owner_reply_forward_failed",
                                "original_message_id": cand.message_id,
                                "event_id": event_id,
                                "code": err.code,
                                "error": err.message,
                            })
                        );
                    }
                }
            }
            if resp.get("partial").and_then(Value::as_bool) != Some(true) {
                break;
            }
            let Some(next) = resp.get("next_cursor").and_then(Value::as_str) else {
                break;
            };
            cursor = Some(next.to_string());
        }
        let _ = cand.ttl_ms;
    }
}

fn find_matching_rule(
    engine: &CoreEngine,
    principal_id: &str,
    from_binding_id: &str,
    orig_caller: &StoreIdentity,
) -> Option<(String, i64, Vec<String>)> {
    for r in &engine.config.reply_forwarding {
        let Some(rid) = r.get("id").and_then(Value::as_str) else {
            continue;
        };
        if r.get("source_principal_id").and_then(Value::as_str) != Some(principal_id) {
            continue;
        }
        if r.get("from_binding_id").and_then(Value::as_str) != Some(from_binding_id) {
            continue;
        }
        if let Some(to_bid) = r.get("to_binding_id").and_then(Value::as_str) {
            let matches_to = engine.config.targets.iter().any(|t| {
                t.binding_id == to_bid
                    && t.machine_id == orig_caller.machine_id
                    && t.host == orig_caller.host
                    && t.surface == orig_caller.surface
                    && t.conversation_id == orig_caller.conversation_id
            });
            if !matches_to {
                continue;
            }
        }
        let ttl = r
            .get("ttl_ms")
            .and_then(Value::as_i64)
            .unwrap_or(86_400_000)
            .clamp(60_000, 604_800_000);
        let allow: Vec<String> = r
            .get("owner_sender_allowlist")
            .and_then(Value::as_array)
            .map(|a| a.iter().filter_map(Value::as_str).map(str::to_string).collect())
            .unwrap_or_default();
        return Some((rid.to_string(), ttl, allow));
    }
    None
}
