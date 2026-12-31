//! Plan 22 atomic T1 batch claim & T2 per-member CAS settlement for `when_idle(together)`
//! and singleton dispatches, plus wire-ID reconciliation lookup — zero SQLite DDL changes.
//!
//! Guarantees:
//! - T1 re-reads authoritative `(message, delivery)` inside a single `BEGIN IMMEDIATE` transaction,
//!   eliminating Scan -> Edit/Recall -> Claim TOCTOU races.
//! - Expired or unsubscribed-guard head rows are settled in-place (bounded per pass) before
//!   prefix selection so stale rows never block live messages.
//! - T2 commits per member independently by `(status, attempt_count)` CAS so an early recipient
//!   `ack_processing` on member A never fails or rolls back settlement of members B/C.
//! - When `Busy` (confirmed `request_sent == false`) returns a batch to `prepared`, each member's
//!   `event_subscription_guard` and `expires_at` are re-checked individually.

use chrono::{DateTime, Utc};
use rusqlite::{params, params_from_iter, types::Value as SqlValue};
use serde_json::{json, Value};
use std::collections::HashSet;

use super::messages::{
    extract_active_unsubscribe_guard, subscription_instance_exists, unsubscribed_cancel_patch,
};
use super::{now_iso, CoreStore, StoreResult, MAX_DIRECTORY_KEY};
use crate::serve::config::PrincipalConfig;
use crate::serve::engine::delivery_policy::{intent_from_envelope, DeliveryIntent};
use crate::serve::engine::dispatch_plan::{
    derive_codex_edited_singleton_wire_ids, derive_codex_pack_wire_identity,
    select_contiguous_pack_prefix_len, PackCandidate, DISPATCH_META_KEY,
};

#[derive(Debug, Clone)]
pub struct ClearedHeadNotice {
    pub message_id: String,
    pub delivery_id: String,
    pub final_status: &'static str,
    pub relay_inbound: bool,
    pub error_code: &'static str,
    pub error_message: String,
}

#[derive(Debug, Clone)]
pub struct ClaimedDispatchMember {
    pub delivery_id: String,
    pub message_id: String,
    pub prev_attempt: i64,
    pub next_attempt: i64,
    pub edit_revision: i64,
    pub effective_hash: String,
    pub prev_error_code: Option<String>,
    pub message: Value,
    pub delivery: Value,
    pub intent: DeliveryIntent,
}

#[derive(Debug, Clone)]
pub struct FrozenClaimBatch {
    pub members: Vec<ClaimedDispatchMember>,
    pub is_pack: bool,
    pub codex_wire_delivery_id: Option<String>,
    pub codex_wire_message_id: Option<String>,
    pub codex_wire_origin: Option<Value>,
    pub codex_post_visibility: Option<String>,
    pub codex_pack_key: Option<String>,
    pub cleared_notices: Vec<ClearedHeadNotice>,
    pub hit_only_backed_off: bool,
    pub more_cleanup_needed: bool,
}

#[derive(Debug, Clone)]
pub struct BatchMemberSettleNotice {
    pub delivery_id: String,
    pub message_id: String,
    pub final_status: String,
    pub cancelled_on_unsubscribe: bool,
    pub expired_on_requeue: bool,
    pub cas_matched: bool,
    pub relay_inbound: bool,
    pub message: Value,
    pub delivery: Option<Value>,
}

/// Strip internal `cc_dispatch_v1` metadata before returning any `delivery` object to clients.
pub fn sanitize_delivery_for_client(mut delivery: Value) -> Value {
    if let Some(obj) = delivery.as_object_mut() {
        obj.remove(DISPATCH_META_KEY);
    }
    delivery
}

impl CoreStore {
    /// T1: Inside a single `BEGIN IMMEDIATE` transaction, query live `prepared` rows for
    /// `target_key` (optionally filtered by `adapter_id_filter` for QQ/CatLink route buckets),
    /// clear expired / unsubscribed head items, select the next single item or contiguous
    /// `when_idle(together)` pack prefix, and atomically transition all selected members
    /// `prepared -> dispatching` while persisting per-member `cc_dispatch_v1` reconciliation data.
    #[allow(clippy::too_many_arguments)]
    pub fn claim_next_dispatch_unit_for_target(
        &mut self,
        principals: &[PrincipalConfig],
        local_machine_id: &str,
        target_key: &str,
        adapter_id_filter: Option<&str>,
        skip_when_idle: bool,
        backed_off_deliveries: &HashSet<String>,
        now: DateTime<Utc>,
    ) -> StoreResult<FrozenClaimBatch> {
        let now_str = now_iso();
        if target_key.is_empty() || target_key.len() > MAX_DIRECTORY_KEY {
            return Ok(FrozenClaimBatch {
                members: Vec::new(),
                is_pack: false,
                codex_wire_delivery_id: None,
                codex_wire_message_id: None,
                codex_wire_origin: None,
                codex_post_visibility: None,
                codex_pack_key: None,
                cleared_notices: Vec::new(),
                hit_only_backed_off: false,
                more_cleanup_needed: false,
            });
        }

        self.transaction(|store| {
            let query_prepared_rows = |conn: &rusqlite::Connection,
                                       only_non_when_idle: bool|
             -> StoreResult<Vec<(Value, Value)>> {
                let mut sql = String::from(
                    "SELECT d.record_json, m.record_json
                     FROM deliveries d
                     JOIN messages m ON m.message_id = d.message_id
                     WHERE d.target_key = ? AND d.status = 'prepared'",
                );
                let mut vals: Vec<SqlValue> = vec![SqlValue::Text(target_key.to_string())];
                if let Some(af) = adapter_id_filter {
                    sql.push_str(
                        " AND json_extract(d.record_json, '$.target_snapshot.adapter_id') = ?",
                    );
                    vals.push(SqlValue::Text(af.to_string()));
                }
                if only_non_when_idle {
                    sql.push_str(
                        " AND COALESCE(json_extract(m.record_json, '$.envelope.delivery_policy'), 'next_model_boundary') != 'when_idle'",
                    );
                }
                sql.push_str(" ORDER BY d.created_at ASC, d.delivery_id ASC LIMIT 64");
                let mut stmt = conn.prepare(&sql)?;
                let mut rows = stmt.query(params_from_iter(vals))?;
                let mut out = Vec::new();
                while let Some(row) = rows.next()? {
                    let d_raw: String = row.get(0)?;
                    let m_raw: String = row.get(1)?;
                    if let (Ok(del), Ok(msg)) = (
                        serde_json::from_str::<Value>(&d_raw),
                        serde_json::from_str::<Value>(&m_raw),
                    ) {
                        out.push((del, msg));
                    }
                }
                Ok(out)
            };

            let mut raw_rows = query_prepared_rows(&store.conn, skip_when_idle)?;

            let mut cleared_notices = Vec::new();
            let mut candidates: Vec<PackCandidate> = Vec::new();
            let mut cleared_count = 0usize;
            let mut more_cleanup_needed = false;
            const MAX_CLEAR_PER_PASS: usize = 32;

            let process_rows = |store: &mut CoreStore,
                                rows_in: Vec<(Value, Value)>,
                                cleared_count: &mut usize,
                                more_cleanup_needed: &mut bool,
                                cleared_notices: &mut Vec<ClearedHeadNotice>,
                                candidates: &mut Vec<PackCandidate>|
             -> StoreResult<()> {
                for (del, msg) in rows_in {
                    let Some(did) = del.get("delivery_id").and_then(Value::as_str).map(str::to_string)
                    else {
                        continue;
                    };
                    let Some(mid) = msg.get("message_id").and_then(Value::as_str).map(str::to_string)
                    else {
                        continue;
                    };
                    let prev_attempt = del.get("attempt_count").and_then(Value::as_i64).unwrap_or(0);
                    let relay_inbound =
                        msg.get("relay_inbound").and_then(Value::as_bool) == Some(true);

                    // 1) Drain expired rows in-place (decoupled from clear budget so item #33
                    //    NEVER falls through into live candidates!).
                    let is_expired = msg
                        .pointer("/envelope/expires_at")
                        .and_then(Value::as_str)
                        .and_then(|s| DateTime::parse_from_rfc3339(s).ok())
                        .is_some_and(|exp_dt| exp_dt.to_utc() <= now);
                    if is_expired {
                        if *cleared_count >= MAX_CLEAR_PER_PASS {
                            *more_cleanup_needed = true;
                            break;
                        }
                        let patch = json!({
                            "status": "expired",
                            "updated_at": now_str,
                            "error": { "code": "expired", "message": "消息已超过有效期" }
                        });
                        if store
                            .commit_delivery_transition(
                                &did,
                                "prepared",
                                prev_attempt,
                                &patch,
                                Some("expired"),
                            )?
                            .is_some()
                        {
                            *cleared_count += 1;
                            cleared_notices.push(ClearedHeadNotice {
                                message_id: mid,
                                delivery_id: did,
                                final_status: "expired",
                                relay_inbound,
                                error_code: "expired",
                                error_message: "消息已超过有效期".to_string(),
                            });
                        }
                        continue;
                    }

                    // 2) Cancel unsubscribed self-reminder rows in-place (also strictly decoupled
                    //    from clear budget).
                    if let Some((sub_id, owner_key)) = extract_active_unsubscribe_guard(&msg) {
                        if !subscription_instance_exists(&store.conn, &sub_id, &owner_key)? {
                            if *cleared_count >= MAX_CLEAR_PER_PASS {
                                *more_cleanup_needed = true;
                                break;
                            }
                            let cancel_patch = unsubscribed_cancel_patch(
                                &now_str,
                                "unsubscribe_cancel",
                                del.get("evidence"),
                            );
                            if store
                                .commit_delivery_transition_with_event(
                                    &did,
                                    "prepared",
                                    prev_attempt,
                                    &cancel_patch,
                                    Some("failed_before_send"),
                                    true,
                                )?
                                .is_some()
                            {
                                *cleared_count += 1;
                                cleared_notices.push(ClearedHeadNotice {
                                    message_id: mid,
                                    delivery_id: did,
                                    final_status: "failed_before_send",
                                    relay_inbound,
                                    error_code: "subscription_unsubscribed",
                                    error_message: "所属任务续接自提醒订阅已退订，取消待发送投递"
                                        .to_string(),
                                });
                            }
                            continue;
                        }
                    }

                    let intent = intent_from_envelope(&msg["envelope"]);
                    if skip_when_idle && intent.is_when_idle() {
                        continue;
                    }

                    let backed_off = backed_off_deliveries.contains(&did);
                    if let Some(cand) = PackCandidate::from_records(
                        principals,
                        local_machine_id,
                        msg,
                        del,
                        backed_off,
                    ) {
                        candidates.push(cand);
                    }
                }
                Ok(())
            };

            process_rows(
                store,
                std::mem::take(&mut raw_rows),
                &mut cleared_count,
                &mut more_cleanup_needed,
                &mut cleared_notices,
                &mut candidates,
            )?;

            // P1-B starvation guard: if `!skip_when_idle` and the first 64 rows were ALL backed-off
            // `when_idle` rows (e.g., 64+ queued idle items in delivery backoff), run a dedicated
            // urgent `next_model_boundary` pass so an urgent stop instruction at row #65+ overtakes!
            if !skip_when_idle
                && !more_cleanup_needed
                && !candidates.iter().any(|c| !c.backed_off)
                && !candidates.is_empty()
            {
                let urgent_rows = query_prepared_rows(&store.conn, true)?;
                if !urgent_rows.is_empty() {
                    let mut urgent_cands = Vec::new();
                    process_rows(
                        store,
                        urgent_rows,
                        &mut cleared_count,
                        &mut more_cleanup_needed,
                        &mut cleared_notices,
                        &mut urgent_cands,
                    )?;
                    if urgent_cands.iter().any(|c| !c.backed_off) {
                        candidates = urgent_cands;
                    }
                }
            }

            // Find first non-backed-off candidate; if none, report `hit_only_backed_off`.
            let Some(first_ready_idx) = candidates.iter().position(|c| !c.backed_off) else {
                return Ok(FrozenClaimBatch {
                    members: Vec::new(),
                    is_pack: false,
                    codex_wire_delivery_id: None,
                    codex_wire_message_id: None,
                    codex_wire_origin: None,
                    codex_post_visibility: None,
                    codex_pack_key: None,
                    cleared_notices,
                    hit_only_backed_off: !candidates.is_empty() && !more_cleanup_needed,
                    more_cleanup_needed,
                });
            };

            let slice = &candidates[first_ready_idx..];
            let prefix_len = select_contiguous_pack_prefix_len(local_machine_id, slice);
            if prefix_len == 0 {
                return Ok(FrozenClaimBatch {
                    members: Vec::new(),
                    is_pack: false,
                    codex_wire_delivery_id: None,
                    codex_wire_message_id: None,
                    codex_wire_origin: None,
                    codex_post_visibility: None,
                    codex_pack_key: None,
                    cleared_notices,
                    hit_only_backed_off: !more_cleanup_needed,
                    more_cleanup_needed,
                });
            }

            let chosen = &slice[..prefix_len];
            let is_pack = chosen.len() > 1;
            let is_codex = chosen[0].host == "codex"
                && chosen[0].machine_id == local_machine_id
                && chosen[0].adapter_id != "core-remote-relay";

            let mut codex_wire_delivery_id: Option<String> = None;
            let mut codex_wire_message_id: Option<String> = None;
            let mut codex_wire_origin: Option<Value> = None;
            let mut codex_post_visibility: Option<String> = None;
            let mut codex_pack_key: Option<String> = None;

            if is_codex {
                if is_pack {
                    let refs: Vec<&PackCandidate> = chosen.iter().collect();
                    if let Some(wire) = derive_codex_pack_wire_identity(local_machine_id, &refs) {
                        codex_wire_delivery_id = Some(wire.wire_delivery_id);
                        codex_wire_message_id = Some(wire.wire_message_id);
                        codex_wire_origin = Some(wire.wire_origin);
                        codex_post_visibility = Some(wire.post_visibility);
                        codex_pack_key = Some(wire.pack_key);
                    }
                } else if chosen[0].edit_revision > 0 {
                    // Edited singleton: derive versioned wire_delivery_id to avoid :18631 409
                    // `delivery_id_conflict` if an earlier attempt hit `busy` with old text!
                    let (pk, wdid, wmid) = derive_codex_edited_singleton_wire_ids(
                        &chosen[0].delivery_id,
                        &chosen[0].message_id,
                        chosen[0].edit_revision,
                        &chosen[0].effective_hash,
                    );
                    codex_pack_key = Some(pk);
                    codex_wire_delivery_id = Some(wdid);
                    codex_wire_message_id = Some(wmid);
                    codex_post_visibility = Some(chosen[0].effective_visibility.to_string());
                }
            }

            let member_delivery_ids: Vec<String> =
                chosen.iter().map(|c| c.delivery_id.clone()).collect();
            let member_message_ids: Vec<String> =
                chosen.iter().map(|c| c.message_id.clone()).collect();

            let mut claimed_members = Vec::with_capacity(chosen.len());
            for (ordinal, cand) in chosen.iter().enumerate() {
                let prev_attempt = cand
                    .delivery
                    .get("attempt_count")
                    .and_then(Value::as_i64)
                    .unwrap_or(0);
                let next_attempt = prev_attempt + 1;
                let prev_error_code = cand
                    .delivery
                    .pointer("/error/code")
                    .and_then(Value::as_str)
                    .map(str::to_string);
                let mut dispatch_patch = json!({
                    "status": "dispatching",
                    "attempt_count": next_attempt,
                    "updated_at": now_str,
                });
                if is_pack || codex_wire_delivery_id.is_some() {
                    // Private per-member dispatch manifest (NEVER contains sibling bodies/secrets).
                    dispatch_patch[DISPATCH_META_KEY] = json!({
                        "v": 1,
                        "is_pack": is_pack,
                        "ordinal": ordinal,
                        "member_count": chosen.len(),
                        "member_delivery_ids": member_delivery_ids,
                        "member_message_ids": member_message_ids,
                        "frozen_revision": cand.edit_revision,
                        "frozen_effective_hash": cand.effective_hash,
                        "pack_key": codex_pack_key,
                        "wire_delivery_id": codex_wire_delivery_id,
                        "wire_message_id": codex_wire_message_id,
                        "wire_origin": codex_wire_origin,
                        "post_visibility": codex_post_visibility,
                        "binding_generation": cand.binding_generation,
                        "claimed_at": now_str,
                    });
                } else {
                    // P0-2: explicitly clear any stale `cc_dispatch_v1` from a prior packed attempt
                    // so unedited singletons NEVER reconcile against an obsolete pack wire ID!
                    dispatch_patch[DISPATCH_META_KEY] = Value::Null;
                }

                let record_event = next_attempt <= 1;
                let Some(updated_del) = store.commit_delivery_transition_with_event(
                    &cand.delivery_id,
                    "prepared",
                    prev_attempt,
                    &dispatch_patch,
                    None,
                    record_event,
                )?
                else {
                    // Any unexpected CAS miss aborts the whole T1 transaction so partial packs
                    // never escape.
                    return Err(super::StoreError::Conflict("delivery_mismatch"));
                };

                claimed_members.push(ClaimedDispatchMember {
                    delivery_id: cand.delivery_id.clone(),
                    message_id: cand.message_id.clone(),
                    prev_attempt,
                    next_attempt,
                    edit_revision: cand.edit_revision,
                    effective_hash: cand.effective_hash.clone(),
                    prev_error_code,
                    message: cand.message.clone(),
                    delivery: updated_del,
                    intent: intent_from_envelope(&cand.message["envelope"]),
                });
            }

            Ok(FrozenClaimBatch {
                members: claimed_members,
                is_pack,
                codex_wire_delivery_id,
                codex_wire_message_id,
                codex_wire_origin,
                codex_post_visibility,
                codex_pack_key,
                cleared_notices,
                hit_only_backed_off: false,
                more_cleanup_needed,
            })
        })
    }

    /// P0-3 / P1-1: Atomically overwrite `cc_dispatch_v1` on ALL surviving `dispatching` members
    /// inside a single `BEGIN IMMEDIATE` transaction (verifying `status == "dispatching"` and
    /// `attempt_count == expected_attempt` for every member). Any mismatch aborts the entire
    /// transaction so the caller MUST fail-closed and NEVER send a POST whose wire ID differs
    /// from SQLite!
    pub fn update_dispatching_pack_meta(
        &mut self,
        updates: &[(String, i64, Value)],
    ) -> StoreResult<Vec<Value>> {
        let now_str = now_iso();
        self.transaction(|store| {
            let mut updated_rows = Vec::with_capacity(updates.len());
            for (did, expected_attempt, meta_val) in updates {
                let patch = json!({
                    "status": "dispatching",
                    "updated_at": now_str,
                    DISPATCH_META_KEY: meta_val,
                });
                let Some(updated) = store.commit_delivery_transition_with_event(
                    did,
                    "dispatching",
                    *expected_attempt,
                    &patch,
                    None,
                    false,
                )?
                else {
                    return Err(super::StoreError::Conflict("delivery_mismatch"));
                };
                updated_rows.push(updated);
            }
            Ok(updated_rows)
        })
    }

    /// T2: Settle a claimed batch (or single member) inside a single `BEGIN IMMEDIATE` transaction
    /// with per-member CAS tolerance: an early recipient `ack_processing` on one member never
    /// blocks settlement of sibling members. On proven-unsent `prepared` requeue (`request_sent == false`),
    /// each member's `event_subscription_guard` and `expires_at` are re-checked individually.
    #[allow(clippy::too_many_arguments)]
    pub fn commit_dispatch_batch_outcome(
        &mut self,
        expected_status: &str,
        members: &[(String, String, i64, Option<String>)], // (delivery_id, message_id, expected_attempt, prev_error_code)
        final_status: &str,
        outcome_label: Option<&str>,
        err_val: &Value,
        evidence_val: &Value,
        proven_unsent_requeue: bool,
        now: DateTime<Utc>,
    ) -> StoreResult<Vec<BatchMemberSettleNotice>> {
        let now_str = now_iso();
        self.transaction(|store| {
            let mut notices = Vec::with_capacity(members.len());
            for (did, mid, expected_attempt, prev_error_code) in members {
                let Some(current_del) = store.get_delivery(did)? else {
                    notices.push(BatchMemberSettleNotice {
                        delivery_id: did.clone(),
                        message_id: mid.clone(),
                        final_status: final_status.to_string(),
                        cancelled_on_unsubscribe: false,
                        expired_on_requeue: false,
                        cas_matched: false,
                        relay_inbound: false,
                        message: Value::Null,
                        delivery: None,
                    });
                    continue;
                };
                let Some(current_msg) = store.get_message(mid)? else {
                    continue;
                };
                let relay_inbound =
                    current_msg.get("relay_inbound").and_then(Value::as_bool) == Some(true);

                if current_del.get("status").and_then(Value::as_str) != Some(expected_status)
                    || current_del.get("attempt_count").and_then(Value::as_i64)
                        != Some(*expected_attempt)
                {
                    // Member already transitioned (e.g. early `ack_processing` promoted it to
                    // `accepted`); preserve its authoritative state and continue settling siblings.
                    notices.push(BatchMemberSettleNotice {
                        delivery_id: did.clone(),
                        message_id: mid.clone(),
                        final_status: current_del
                            .get("status")
                            .and_then(Value::as_str)
                            .unwrap_or("unknown")
                            .to_string(),
                        cancelled_on_unsubscribe: false,
                        expired_on_requeue: false,
                        cas_matched: false,
                        relay_inbound,
                        message: current_msg,
                        delivery: Some(current_del),
                    });
                    continue;
                }

                // Proven-unsent requeue: re-check per-member unsubscribe guard & expiry.
                if proven_unsent_requeue {
                    if let Some((sub_id, owner_key)) = extract_active_unsubscribe_guard(&current_msg)
                    {
                        if !subscription_instance_exists(&store.conn, &sub_id, &owner_key)? {
                            let cancel_patch = unsubscribed_cancel_patch(
                                &now_str,
                                "deliver",
                                Some(evidence_val),
                            );
                            let updated = store.commit_delivery_transition_with_event(
                                did,
                                expected_status,
                                *expected_attempt,
                                &cancel_patch,
                                Some("failed_before_send"),
                                true,
                            )?;
                            notices.push(BatchMemberSettleNotice {
                                delivery_id: did.clone(),
                                message_id: mid.clone(),
                                final_status: "failed_before_send".to_string(),
                                cancelled_on_unsubscribe: true,
                                expired_on_requeue: false,
                                cas_matched: updated.is_some(),
                                relay_inbound,
                                message: current_msg,
                                delivery: updated,
                            });
                            continue;
                        }
                    }
                    if let Some(exp_str) = current_msg
                        .pointer("/envelope/expires_at")
                        .and_then(Value::as_str)
                    {
                        if let Ok(exp_dt) = DateTime::parse_from_rfc3339(exp_str) {
                            if exp_dt.to_utc() <= now {
                                let exp_patch = json!({
                                    "status": "expired",
                                    "updated_at": now_str,
                                    "error": { "code": "expired", "message": "消息已超过有效期" }
                                });
                                let updated = store.commit_delivery_transition_with_event(
                                    did,
                                    expected_status,
                                    *expected_attempt,
                                    &exp_patch,
                                    Some("expired"),
                                    true,
                                )?;
                                notices.push(BatchMemberSettleNotice {
                                    delivery_id: did.clone(),
                                    message_id: mid.clone(),
                                    final_status: "expired".to_string(),
                                    cancelled_on_unsubscribe: false,
                                    expired_on_requeue: true,
                                    cas_matched: updated.is_some(),
                                    relay_inbound,
                                    message: current_msg,
                                    delivery: updated,
                                });
                                continue;
                            }
                        }
                    }
                }

                let mut member_ev = evidence_val.clone();
                if let Some(ev_obj) = member_ev.as_object_mut() {
                    ev_obj.insert("delivery_id".to_string(), json!(did));
                }
                let mut finish_patch = json!({
                    "status": final_status,
                    "updated_at": now_str,
                    "evidence": member_ev,
                });
                if !err_val.is_null() {
                    finish_patch["error"] = err_val.clone();
                } else {
                    finish_patch["error"] = Value::Null;
                }
                // Clear transient batch metadata only when returning safely to `prepared`
                // (so a fresh pack can be recomposed cleanly); retain it on `unknown`/`accepted`
                // for reconciliation and audit.
                if final_status == "prepared" {
                    finish_patch[DISPATCH_META_KEY] = Value::Null;
                }

                let err_code_now = err_val.get("code").and_then(Value::as_str);
                let record_event = if final_status == "prepared" {
                    *expected_attempt <= 1 || prev_error_code.as_deref() != err_code_now
                } else {
                    true
                };
                let label = if record_event { outcome_label } else { None };
                let updated = store.commit_delivery_transition_with_event(
                    did,
                    expected_status,
                    *expected_attempt,
                    &finish_patch,
                    label,
                    record_event,
                )?;
                notices.push(BatchMemberSettleNotice {
                    delivery_id: did.clone(),
                    message_id: mid.clone(),
                    final_status: final_status.to_string(),
                    cancelled_on_unsubscribe: false,
                    expired_on_requeue: false,
                    cas_matched: updated.is_some(),
                    relay_inbound,
                    message: current_msg,
                    delivery: updated,
                });
            }
            Ok(notices)
        })
    }

    /// Find all `unknown` deliveries for `target_key` that belong to the same frozen
    /// `wire_delivery_id` (enabling single-GET Codex reconciliation across all members even if
    /// ordinal=0 already transitioned to `accepted` via early `ack_processing`).
    pub fn list_unknown_deliveries_for_wire_id(
        &self,
        target_key: &str,
        wire_delivery_id: &str,
    ) -> StoreResult<Vec<(Value, Value)>> {
        let mut stmt = self.conn.prepare_cached(
            "SELECT d.record_json, m.record_json
             FROM deliveries d
             JOIN messages m ON m.message_id = d.message_id
             WHERE d.target_key = ?
               AND d.status = 'unknown'
               AND json_extract(d.record_json, '$.cc_dispatch_v1.wire_delivery_id') = ?
             ORDER BY d.created_at ASC, d.delivery_id ASC",
        )?;
        let mut rows = stmt.query(params![target_key, wire_delivery_id])?;
        let mut out = Vec::new();
        while let Some(row) = rows.next()? {
            let d_raw: String = row.get(0)?;
            let m_raw: String = row.get(1)?;
            if let (Ok(d), Ok(m)) = (
                serde_json::from_str::<Value>(&d_raw),
                serde_json::from_str::<Value>(&m_raw),
            ) {
                out.push((d, m));
            }
        }
        Ok(out)
    }

    /// Paginate `prepared` deliveries in the exact same `(created_at ASC, delivery_id ASC)` order
    /// used by `claim_next_dispatch_unit_for_target`, ensuring rolling scan buckets align 1:1 with
    /// claimed deliveries under tight `scan_limit` caps without losing items across scan wraps.
    pub fn list_prepared_deliveries_ordered(
        &self,
        page_size: usize,
        after_cursor: Option<(&str, &str)>,
    ) -> StoreResult<Vec<Value>> {
        let cap = (page_size.clamp(1, 200)) as i64;
        let mut out = Vec::new();
        if let Some((after_created, after_did)) = after_cursor {
            let mut stmt = self.conn.prepare_cached(
                "SELECT record_json FROM deliveries
                 WHERE status = 'prepared'
                   AND (created_at > ? OR (created_at = ? AND delivery_id > ?))
                 ORDER BY created_at ASC, delivery_id ASC
                 LIMIT ?",
            )?;
            let mut rows = stmt.query(params![after_created, after_created, after_did, cap])?;
            while let Some(row) = rows.next()? {
                let raw: String = row.get(0)?;
                if let Ok(v) = serde_json::from_str::<Value>(&raw) {
                    out.push(v);
                }
            }
        } else {
            let mut stmt = self.conn.prepare_cached(
                "SELECT record_json FROM deliveries
                 WHERE status = 'prepared'
                 ORDER BY created_at ASC, delivery_id ASC
                 LIMIT ?",
            )?;
            let mut rows = stmt.query(params![cap])?;
            while let Some(row) = rows.next()? {
                let raw: String = row.get(0)?;
                if let Ok(v) = serde_json::from_str::<Value>(&raw) {
                    out.push(v);
                }
            }
        }
        Ok(out)
    }
}
