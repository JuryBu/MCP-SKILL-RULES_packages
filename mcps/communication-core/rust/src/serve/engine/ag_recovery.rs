//! Antigravity model-config proactive refresh & anti-false-trigger idle stall guardian.
//!
//! Responsibilities:
//! 1. **Proactive config refresh on normal send** (`maybe_resolve_proactive_cascade_config`):
//!    Called ONLY when target conversation is NOT `RUNNING`. Checks via real LS RPC
//!    (`GetCascadeTrajectorySteps` with valid `stepOffset` only — never fictional fields)
//!    whether the target tail window shows explicit compaction/CLEARED config loss without a
//!    subsequent valid `userConfig`/`lastUserConfig`. Never overrides healthy or ambiguous
//!    conversations; zero-op once upstream fixes the bug.
//! 2. **Post-send bare `plan_model_not_specified` fallback** (`async_plan_model_recovery_check`):
//!    Honors `shutdown.cancelled()`, verifies `shouldShowUser == true` & zero progress after error,
//!    probes `gen_metadata` and rechecks live status BEFORE claiming unified fingerprint.
//! 3. **Cross-endpoint idle stall guardian** (`tick_idle_antigravity_recovery_across_endpoints`):
//!    Aggregates ALL discovered LS endpoints first so a conversation `RUNNING` on another IDE window
//!    is NEVER touched; enforces permanent bare-error baseline breaker, `(step_count, term_reason, lmt)`
//!    health caching, bounded memory maps, and `shutdown` cancellation.

use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use chrono::{DateTime, Duration as ChronoDuration, Utc};
use serde_json::{json, Value};
use tokio::time::timeout;
use tokio_util::sync::CancellationToken;

use crate::serve::config::AntigravityRecoveryConfig;
use crate::serve::engine::CoreEngine;
use crate::serve::hosts::antigravity::{
    classify_error_step, extract_cascade_config_from_generator_metadata,
    is_real_execution_progress_step, is_recovery_client_message_id,
    is_root_live_conversation_summary, is_user_input_step, step_absolute_index,
    user_input_step_has_valid_config, AntigravityLsClient, AntigravityLsError,
    ClassifiedErrorStep, ErrorRetryability, ResolvedLsEndpoint, AUTO_RECOVERY_SUFFIX,
    PLAN_MODEL_RECOVERY_SUFFIX,
};

const PLAN_MODEL_RECOVERY_TEXT: &str = "（交流核心模型配置恢复通知：已自动补回原会话模型配置并恢复投递队列，请继续处理待读入站消息，本条无需单独回复。）";
const IDLE_PLAN_MODEL_RECOVERY_TEXT: &str = "（交流核心自动恢复通知：检测到本对话因模型配置被压缩清除导致定时任务卡死，已自动补回原会话模型配置并唤醒，请继续推进之前未完成的任务，本条无需单独回复。）";
const IDLE_TRANSIENT_RECOVERY_TEXT: &str = "（交流核心自动恢复通知：检测到本对话因上游偶发异常中断且已静默停摆，已附带原会话模型配置尝试重新唤醒，请核查现场后继续推进任务，本条无需单独回复。）";
const IDLE_INVALID_ARGUMENT_RECOVERY_TEXT: &str = "（交流核心自动恢复通知：检测到本对话因上游 400 INVALID_ARGUMENT 异常中断且已静默停摆，已附带原会话模型配置尝试重新唤醒。常见诱因是上一拍包含超长内联工具参数/脚本或过多并发工具调用，请先核查现场，将大脚本落盘、拆小长编辑或减少单拍并发工具数后换条路径继续推进，本条无需单独回复。）";
const IDLE_TRANSIENT_FINAL_RECOVERY_TEXT: &str = "（交流核心二次降载恢复通知：检测到上次自动唤醒后仍因上游异常中断且无有效进展，现发起最后一次自动恢复尝试。请务必先拆小本拍操作——单拍仅执行 1 个短工具调用、大脚本或长文本先落盘再分步运行，避免复现大参数 400 或流式超时；若此次仍中断将暂停自动唤醒待人工介入，本条无需单独回复。）";

const HEALTHY_USER_CONFIG_CACHE_TTL_SECS: i64 = 120;
const PER_CONV_RECOVERY_COOLDOWN_SECS: i64 = 300;
const TRANSIENT_SECOND_ATTEMPT_COOLDOWN_SECS: i64 = 90;
const PER_CONV_SLIDING_WINDOW_SECS: i64 = 1800;
const MAX_RECOVERIES_PER_CONV_WINDOW: usize = 2;
const MAX_TRANSIENT_ZERO_PROGRESS_ATTEMPTS: u8 = 2;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct RecoveryBaseline {
    step_count: u64,
    zero_progress_attempts: u8,
    last_was_plan_model: bool,
    last_at_utc: DateTime<Utc>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct CheckedIdleSnapshot {
    step_count: u64,
    term_reason: String,
    last_modified_time: String,
    checked_at_utc: DateTime<Utc>,
}

#[derive(Debug)]
pub struct AgRecoveryState {
    started_at_utc: DateTime<Utc>,
    /// Cache `(last_user_input_step_index, step_count, observed_at_utc)` for healthy conversations.
    healthy_user_config_cache: Mutex<HashMap<String, (u64, u64, DateTime<Utc>)>>,
    /// Cache `(step_count, term_reason, last_modified_time)` so async metadata updates invalidate it.
    checked_idle_snapshot: Mutex<HashMap<String, CheckedIdleSnapshot>>,
    /// Dedupe map `(cascade_id, error_fingerprint) -> handled_at_utc` (at most 1 recovery per error!).
    handled_errors: Mutex<HashMap<(String, String), DateTime<Utc>>>,
    /// Per-conversation sliding window of recovery send times (bounded map; never inserts on read!).
    conv_recovery_history: Mutex<HashMap<String, VecDeque<DateTime<Utc>>>>,
    /// Permanent anti-bare-error-loop baseline: `step_count` and consecutive zero-progress
    /// attempt counter at last auto-recovery send.
    /// - `PlanModel`: strictly 1 attempt max without real execution progress (kills 30m bare loops).
    /// - `TransientLimited`: up to 2 attempts max (1st targeted + 1 final downsized retry), then
    ///   permanently locked until a real execution progress step or non-recovery USER_INPUT appears.
    last_recovery_baseline: Mutex<HashMap<String, RecoveryBaseline>>,
}

impl Default for AgRecoveryState {
    fn default() -> Self {
        Self::new_at(Utc::now())
    }
}

impl AgRecoveryState {
    pub fn new_at(started_at_utc: DateTime<Utc>) -> Self {
        Self {
            started_at_utc,
            healthy_user_config_cache: Mutex::new(HashMap::new()),
            checked_idle_snapshot: Mutex::new(HashMap::new()),
            handled_errors: Mutex::new(HashMap::new()),
            conv_recovery_history: Mutex::new(HashMap::new()),
            last_recovery_baseline: Mutex::new(HashMap::new()),
        }
    }

    pub fn invalidate_user_config_cache(&self, cascade_id: &str) {
        if let Ok(mut map) = self.healthy_user_config_cache.lock() {
            map.remove(cascade_id);
        }
    }

    fn is_user_config_cached_healthy(
        &self,
        cascade_id: &str,
        last_ui_idx: u64,
        step_count: u64,
        now_utc: DateTime<Utc>,
    ) -> bool {
        if let Ok(map) = self.healthy_user_config_cache.lock() {
            if let Some(&(cached_idx, cached_steps, at)) = map.get(cascade_id) {
                return cached_idx == last_ui_idx
                    && cached_steps == step_count
                    && now_utc.signed_duration_since(at).num_seconds()
                        < HEALTHY_USER_CONFIG_CACHE_TTL_SECS;
            }
        }
        false
    }

    fn mark_user_config_healthy(
        &self,
        cascade_id: &str,
        last_ui_idx: u64,
        step_count: u64,
        now_utc: DateTime<Utc>,
    ) {
        if let Ok(mut map) = self.healthy_user_config_cache.lock() {
            if map.len() > 512 {
                map.retain(|_, (_, _, at)| {
                    now_utc.signed_duration_since(*at).num_seconds()
                        < HEALTHY_USER_CONFIG_CACHE_TTL_SECS
                });
            }
            map.insert(cascade_id.to_string(), (last_ui_idx, step_count, now_utc));
        }
    }

    fn is_idle_snapshot_already_checked(
        &self,
        cascade_id: &str,
        step_count: u64,
        term_reason: &str,
        lmt: &str,
    ) -> bool {
        if let Ok(map) = self.checked_idle_snapshot.lock() {
            if let Some(snap) = map.get(cascade_id) {
                return snap.step_count == step_count
                    && snap.term_reason == term_reason
                    && snap.last_modified_time == lmt;
            }
        }
        false
    }

    fn mark_idle_snapshot_checked(
        &self,
        cascade_id: &str,
        step_count: u64,
        term_reason: &str,
        lmt: &str,
        now_utc: DateTime<Utc>,
    ) {
        if let Ok(mut map) = self.checked_idle_snapshot.lock() {
            if map.len() > 1024 {
                map.retain(|_, s| now_utc.signed_duration_since(s.checked_at_utc).num_seconds() < 7_200);
                if map.len() > 1024 {
                    let mut by_age: Vec<(String, DateTime<Utc>)> = map
                        .iter()
                        .map(|(k, s)| (k.clone(), s.checked_at_utc))
                        .collect();
                    by_age.sort_by_key(|(_, at)| *at);
                    for (k, _) in by_age.into_iter().take(map.len() / 2) {
                        map.remove(&k);
                    }
                }
            }
            map.insert(
                cascade_id.to_string(),
                CheckedIdleSnapshot {
                    step_count,
                    term_reason: term_reason.to_string(),
                    last_modified_time: lmt.to_string(),
                    checked_at_utc: now_utc,
                },
            );
        }
    }

    fn get_recovery_baseline(&self, cascade_id: &str) -> Option<RecoveryBaseline> {
        self.last_recovery_baseline
            .lock()
            .ok()
            .and_then(|m| m.get(cascade_id).copied())
    }

    fn clear_recovery_baseline(&self, cascade_id: &str) {
        if let Ok(mut m) = self.last_recovery_baseline.lock() {
            m.remove(cascade_id);
        }
    }

    fn record_recovery_baseline(
        &self,
        cascade_id: &str,
        baseline_step_count: u64,
        now_utc: DateTime<Utc>,
        prior_zero_progress_attempts: u8,
        last_was_plan_model: bool,
    ) {
        if let Ok(mut m) = self.last_recovery_baseline.lock() {
            if m.len() > 1024 {
                m.retain(|_, b| now_utc.signed_duration_since(b.last_at_utc).num_seconds() < 24 * 3600);
            }
            let next_attempts = prior_zero_progress_attempts.saturating_add(1);
            m.insert(
                cascade_id.to_string(),
                RecoveryBaseline {
                    step_count: baseline_step_count,
                    zero_progress_attempts: next_attempts,
                    last_was_plan_model,
                    last_at_utc: now_utc,
                },
            );
        }
    }

    fn is_error_already_handled(&self, cascade_id: &str, fingerprint: &str) -> bool {
        if let Ok(map) = self.handled_errors.lock() {
            return map.contains_key(&(cascade_id.to_string(), fingerprint.to_string()));
        }
        false
    }

    /// Read-only check (NEVER inserts empty VecDeque entries into `conv_recovery_history`!).
    fn can_recover_conversation_now(&self, cascade_id: &str, now_utc: DateTime<Utc>) -> bool {
        self.can_recover_conversation_with_cooldown(
            cascade_id,
            now_utc,
            PER_CONV_RECOVERY_COOLDOWN_SECS,
        )
    }

    fn can_recover_conversation_with_cooldown(
        &self,
        cascade_id: &str,
        now_utc: DateTime<Utc>,
        cooldown_secs: i64,
    ) -> bool {
        let Ok(mut map) = self.conv_recovery_history.lock() else {
            return false;
        };
        let Some(hist) = map.get_mut(cascade_id) else {
            return true;
        };
        while hist.front().is_some_and(|t| {
            now_utc.signed_duration_since(*t).num_seconds() > PER_CONV_SLIDING_WINDOW_SECS
        }) {
            hist.pop_front();
        }
        if hist.is_empty() {
            map.remove(cascade_id);
            return true;
        }
        if hist.len() >= MAX_RECOVERIES_PER_CONV_WINDOW {
            return false;
        }
        if let Some(last) = hist.back() {
            if now_utc.signed_duration_since(*last).num_seconds() < cooldown_secs {
                return false;
            }
        }
        true
    }

    /// Atomically claim `(cascade_id, fingerprint)` and record into the per-conversation circuit breaker.
    pub fn try_claim_error_recovery(
        &self,
        cascade_id: &str,
        fingerprint: &str,
        now_utc: DateTime<Utc>,
    ) -> bool {
        self.try_claim_error_recovery_with_cooldown(
            cascade_id,
            fingerprint,
            now_utc,
            PER_CONV_RECOVERY_COOLDOWN_SECS,
        )
    }

    pub fn try_claim_error_recovery_with_cooldown(
        &self,
        cascade_id: &str,
        fingerprint: &str,
        now_utc: DateTime<Utc>,
        cooldown_secs: i64,
    ) -> bool {
        let Ok(mut handled) = self.handled_errors.lock() else {
            return false;
        };
        let key = (cascade_id.to_string(), fingerprint.to_string());
        if handled.contains_key(&key) {
            return false;
        }
        let Ok(mut hist_map) = self.conv_recovery_history.lock() else {
            return false;
        };
        if hist_map.len() > 1024 {
            hist_map.retain(|_, dq| {
                while dq.front().is_some_and(|t| {
                    now_utc.signed_duration_since(*t).num_seconds() > PER_CONV_SLIDING_WINDOW_SECS
                }) {
                    dq.pop_front();
                }
                !dq.is_empty()
            });
        }
        let hist = hist_map.entry(cascade_id.to_string()).or_default();
        while hist.front().is_some_and(|t| {
            now_utc.signed_duration_since(*t).num_seconds() > PER_CONV_SLIDING_WINDOW_SECS
        }) {
            hist.pop_front();
        }
        if hist.len() >= MAX_RECOVERIES_PER_CONV_WINDOW {
            return false;
        }
        if let Some(last) = hist.back() {
            if now_utc.signed_duration_since(*last).num_seconds() < cooldown_secs {
                return false;
            }
        }
        if handled.len() > 2048 {
            handled.retain(|_, at| now_utc.signed_duration_since(*at).num_seconds() < 24 * 3600);
        }
        handled.insert(key, now_utc);
        hist.push_back(now_utc);
        true
    }
}

/// Unified error fingerprint shared by BOTH post-send 600ms fallback and 15s idle guardian
/// so the same error (even when `errorId` is absent) is NEVER recovered twice across paths.
pub fn build_error_fingerprint(
    step: &Value,
    err: &ClassifiedErrorStep,
    fallback_abs_idx: u64,
) -> String {
    if let Some(ref eid) = err.error_id {
        return eid.clone();
    }
    let abs_idx = step_absolute_index(step, fallback_abs_idx);
    let occ = err.occurred_at.as_deref().unwrap_or("unknown");
    format!("step:{abs_idx}:{occ}")
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum GenMetaConfigResult {
    Found(Value),
    NotFound,
    TransientError,
}

enum GenMetaProbe {
    Hit(Vec<Value>),
    Empty,
    TooLarge,
    Error,
}

fn extract_config_from_gen_meta_list(entries: &[Value], prev_step_count: u64) -> Option<Value> {
    for entry in entries.iter().rev() {
        if let Some(indices) = entry.get("stepIndices").and_then(Value::as_array) {
            if !indices.is_empty() {
                let mut valid = true;
                let mut max_idx: u64 = 0;
                for idx in indices {
                    match idx.as_u64() {
                        Some(v) => {
                            if v > max_idx {
                                max_idx = v;
                            }
                        }
                        None => {
                            valid = false;
                            break;
                        }
                    }
                }
                if !valid || (prev_step_count > 0 && max_idx >= prev_step_count) {
                    continue;
                }
            }
        }
        if let Some(cfg) = extract_cascade_config_from_generator_metadata(entry) {
            return Some(cfg);
        }
    }
    None
}

async fn probe_gen_meta_offset(
    ag: &AntigravityLsClient,
    ep: &ResolvedLsEndpoint,
    cascade_id: &str,
    offset: u64,
) -> GenMetaProbe {
    match ag
        .call_rpc(
            ep,
            "GetCascadeTrajectoryGeneratorMetadata",
            &json!({ "cascadeId": cascade_id, "generatorMetadataOffset": offset }),
        )
        .await
    {
        Ok(meta_resp) => {
            if let Some(entries) = meta_resp.get("generatorMetadata").and_then(Value::as_array) {
                if !entries.is_empty() {
                    return GenMetaProbe::Hit(entries.clone());
                }
            }
            GenMetaProbe::Empty
        }
        Err(AntigravityLsError::ResponseTooLarge) => GenMetaProbe::TooLarge,
        Err(_) => GenMetaProbe::Error,
    }
}

/// Bounded exponential expansion + binary search backoff to locate the tail of
/// `GetCascadeTrajectoryGeneratorMetadata` within the 4 MiB RPC cap (`antigravity-ls.mjs` parity).
/// Walks backward when trailing entries are all compaction mismatches (`chatModel != planModel`).
pub async fn probe_cascade_config_from_gen_meta(
    ag: &AntigravityLsClient,
    ep: &ResolvedLsEndpoint,
    cascade_id: &str,
    prev_step_count: u64,
) -> GenMetaConfigResult {
    const MAX_PROBES: usize = 18;
    let mut probes: usize = 0;
    let mut lo: u64 = 0;
    let mut hi: Option<u64> = None;
    let mut tail_hit_offset: Option<u64> = None;

    if prev_step_count <= 32 {
        probes += 1;
        match probe_gen_meta_offset(ag, ep, cascade_id, 0).await {
            GenMetaProbe::Hit(entries) => {
                return match extract_config_from_gen_meta_list(&entries, prev_step_count) {
                    Some(cfg) => GenMetaConfigResult::Found(cfg),
                    None => GenMetaConfigResult::NotFound,
                };
            }
            GenMetaProbe::TooLarge => {
                lo = 1;
            }
            GenMetaProbe::Empty => return GenMetaConfigResult::NotFound,
            GenMetaProbe::Error => return GenMetaConfigResult::TransientError,
        }
    }

    let max_upper = prev_step_count.saturating_add(16).max(1_000_000);
    let mut cursor = lo.max((prev_step_count / 4).max(1));
    while hi.is_none() && probes < MAX_PROBES {
        probes += 1;
        match probe_gen_meta_offset(ag, ep, cascade_id, cursor).await {
            GenMetaProbe::Hit(entries) => {
                if let Some(cfg) = extract_config_from_gen_meta_list(&entries, prev_step_count) {
                    return GenMetaConfigResult::Found(cfg);
                }
                tail_hit_offset = Some(cursor);
                break;
            }
            GenMetaProbe::Error => return GenMetaConfigResult::TransientError,
            GenMetaProbe::Empty => {
                hi = Some(cursor);
                break;
            }
            GenMetaProbe::TooLarge => {
                lo = cursor.saturating_add(1);
                if cursor >= max_upper {
                    break;
                }
                cursor = max_upper.min(lo.max(cursor.saturating_mul(2)));
            }
        }
    }

    if tail_hit_offset.is_none() {
        if let Some(mut hi_val) = hi {
            while lo < hi_val && probes < MAX_PROBES {
                let mid = lo + (hi_val - lo) / 2;
                probes += 1;
                match probe_gen_meta_offset(ag, ep, cascade_id, mid).await {
                    GenMetaProbe::Hit(entries) => {
                        if let Some(cfg) =
                            extract_config_from_gen_meta_list(&entries, prev_step_count)
                        {
                            return GenMetaConfigResult::Found(cfg);
                        }
                        tail_hit_offset = Some(mid);
                        break;
                    }
                    GenMetaProbe::Error => return GenMetaConfigResult::TransientError,
                    GenMetaProbe::Empty => {
                        hi_val = mid;
                    }
                    GenMetaProbe::TooLarge => {
                        lo = mid.saturating_add(1);
                    }
                }
            }
        }
    }

    if let Some(mut back_off) = tail_hit_offset {
        let mut step_back: u64 = 8;
        while back_off > lo && probes < MAX_PROBES {
            let next_off = back_off.saturating_sub(step_back).max(lo);
            if next_off == back_off {
                break;
            }
            probes += 1;
            match probe_gen_meta_offset(ag, ep, cascade_id, next_off).await {
                GenMetaProbe::Hit(entries) => {
                    if let Some(cfg) = extract_config_from_gen_meta_list(&entries, prev_step_count)
                    {
                        return GenMetaConfigResult::Found(cfg);
                    }
                    back_off = next_off;
                    step_back = step_back.saturating_mul(2).min(128);
                }
                GenMetaProbe::TooLarge => {
                    lo = next_off.saturating_add(1);
                    if lo >= back_off {
                        break;
                    }
                    let mid = lo + (back_off - lo) / 2;
                    step_back = back_off.saturating_sub(mid).max(1);
                }
                GenMetaProbe::Empty => break,
                GenMetaProbe::Error => return GenMetaConfigResult::TransientError,
            }
        }
    }

    GenMetaConfigResult::NotFound
}

fn is_checkpoint_step(step: &Value) -> bool {
    matches!(
        step.get("type").and_then(Value::as_str),
        Some("checkpoint" | "CORTEX_STEP_TYPE_CHECKPOINT")
    )
}

fn is_cleared_user_input(step: &Value) -> bool {
    is_user_input_step(step)
        && matches!(
            step.get("status").and_then(Value::as_str),
            Some("CLEARED" | "CORTEX_STEP_STATUS_CLEARED")
        )
}

fn is_non_recovery_user_input(step: &Value) -> bool {
    if !is_user_input_step(step) {
        return false;
    }
    !step
        .pointer("/userInput/clientMessageId")
        .and_then(Value::as_str)
        .is_some_and(is_recovery_client_message_id)
}

fn is_recovery_user_input(step: &Value) -> bool {
    is_user_input_step(step)
        && step
            .pointer("/userInput/clientMessageId")
            .and_then(Value::as_str)
            .is_some_and(is_recovery_client_message_id)
}

fn is_plan_model_recovery_user_input(step: &Value) -> bool {
    is_user_input_step(step)
        && step
            .pointer("/userInput/clientMessageId")
            .and_then(Value::as_str)
            .is_some_and(|cid| {
                cid.ends_with(PLAN_MODEL_RECOVERY_SUFFIX)
                    || (cid.starts_with("guardian-pm-") && cid.ends_with(AUTO_RECOVERY_SUFFIX))
            })
}

fn is_send_accepted_or_unknown(
    res: &Result<Result<Value, AntigravityLsError>, tokio::time::error::Elapsed>,
) -> bool {
    match res {
        Ok(Ok(_)) | Err(_) => true,
        Ok(Err(err)) if err.is_post_send_uncertain() => true,
        Ok(Err(AntigravityLsError::Unavailable(msg))) => msg.contains("timeout"),
        Ok(Err(AntigravityLsError::InvalidResponse(msg))) => msg == "stream error",
        Ok(Err(_)) => false,
    }
}

fn step_timestamp_utc(step: &Value) -> Option<DateTime<Utc>> {
    let meta = step.get("metadata")?;
    for key in ["completedAt", "startedAt", "createdAt"] {
        if let Some(raw) = meta.get(key).and_then(Value::as_str) {
            if let Ok(dt) = DateTime::parse_from_rfc3339(raw) {
                return Some(dt.to_utc());
            }
        }
    }
    None
}

/// Feature 1: Proactive zero-extra-message config refresh during normal `SendUserCascadeMessage`.
///
/// Strict anti-override rules:
/// - Caller MUST skip when target conversation is `RUNNING`.
/// - Uses ONLY real `GetCascadeTrajectoryStepsRequest` fields (`cascadeId`, `stepOffset`).
/// - Fail-open (`None`) when `lastUserInputStepIndex` is `None`, RPC fails/times out, or `steps` is empty.
/// - Attaches recovered `cascadeConfig` ONLY when explicit config-clearing evidence is observed in the
///   bounded tail window (a `CHECKPOINT` or `CLEARED` `USER_INPUT` with zero subsequent valid-config
///   `USER_INPUT`s, OR a non-CLEARED `USER_INPUT` at the tail that carries neither `userConfig` nor
///   `lastUserConfig` when `tail_start == 0` or after a `CHECKPOINT`). Never guesses on healthy long
///   conversations whose valid desktop `USER_INPUT` simply sits >16 steps earlier without compaction!
pub async fn maybe_resolve_proactive_cascade_config(
    cfg: &AntigravityRecoveryConfig,
    state: &AgRecoveryState,
    ag: &AntigravityLsClient,
    ep: &ResolvedLsEndpoint,
    cascade_id: &str,
    summary: &Value,
    now_utc: DateTime<Utc>,
) -> Option<Value> {
    if !cfg.enabled || !cfg.proactive_config_refresh {
        return None;
    }
    let st_raw = summary.get("status").and_then(Value::as_str).unwrap_or("");
    if matches!(st_raw, "RUNNING" | "CASCADE_RUN_STATUS_RUNNING" | "running") {
        return None;
    }
    let step_count = summary.get("stepCount").and_then(Value::as_u64).unwrap_or(0);
    if step_count == 0 {
        return None;
    }
    let Some(last_ui_idx) = summary.get("lastUserInputStepIndex").and_then(Value::as_u64) else {
        return None;
    };
    if state.is_user_config_cached_healthy(cascade_id, last_ui_idx, step_count, now_utc) {
        return None;
    }

    // Bounded tail window (last 16 steps; fallback to last 6 steps if >4 MiB) — never pulls distant history!
    let tail_start = step_count.saturating_sub(16);
    let fetch_steps = |off: u64| async move {
        timeout(
            Duration::from_secs(2),
            ag.call_rpc(
                ep,
                "GetCascadeTrajectorySteps",
                &json!({
                    "cascadeId": cascade_id,
                    "stepOffset": off,
                }),
            ),
        )
        .await
    };

    let steps = match fetch_steps(tail_start).await {
        Ok(Ok(resp)) => resp.get("steps").and_then(Value::as_array).cloned(),
        Ok(Err(AntigravityLsError::ResponseTooLarge)) => {
            let small_off = step_count.saturating_sub(6);
            match fetch_steps(small_off).await {
                Ok(Ok(resp)) => resp.get("steps").and_then(Value::as_array).cloned(),
                _ => return None,
            }
        }
        _ => return None,
    }?;
    if steps.is_empty() {
        return None;
    }

    let last_wipe = steps
        .iter()
        .rposition(|s| is_checkpoint_step(s) || is_cleared_user_input(s));
    let active_slice = match last_wipe {
        Some(idx) => &steps[idx + 1..],
        None => &steps[..],
    };
    if active_slice.iter().any(user_input_step_has_valid_config) {
        state.mark_user_config_healthy(cascade_id, last_ui_idx, step_count, now_utc);
        return None;
    }

    // Require EXPLICIT compaction/cleared evidence in the tail window (or latest USER_INPUT missing
    // BOTH userConfig and lastUserConfig, which LS only produces once earlier active config is gone):
    let tail_has_configless_user_input = active_slice.iter().any(|s| {
        is_user_input_step(s)
            && !user_input_step_has_valid_config(s)
            && s.pointer("/userInput/userConfig").is_none()
            && s.pointer("/userInput/lastUserConfig").is_none()
    });
    let proven_missing = if last_wipe.is_some() {
        true
    } else if tail_has_configless_user_input {
        active_slice
            .iter()
            .rev()
            .find(|s| is_user_input_step(s))
            .is_some_and(|last_ui| {
                !user_input_step_has_valid_config(last_ui)
                    && last_ui.pointer("/userInput/userConfig").is_none()
                    && last_ui.pointer("/userInput/lastUserConfig").is_none()
            })
    } else {
        // No checkpoint, no cleared step, no configless USER_INPUT in tail -> healthy long tool run!
        false
    };

    if !proven_missing {
        return None;
    }

    match timeout(
        Duration::from_secs(3),
        probe_cascade_config_from_gen_meta(ag, ep, cascade_id, step_count),
    )
    .await
    {
        Ok(GenMetaConfigResult::Found(cfg_val)) => Some(cfg_val),
        _ => None,
    }
}

/// Plan 14 / dev-v17 post-send async recovery fallback (honors `engine.shutdown.cancelled()`).
pub async fn async_plan_model_recovery_check(
    engine: Arc<CoreEngine>,
    ag: Arc<AntigravityLsClient>,
    ep: ResolvedLsEndpoint,
    cascade_id: String,
    delivery_id: String,
    prev_step_count: u64,
) {
    if !engine.ag_recovery_config.enabled {
        return;
    }
    tokio::select! {
        _ = engine.shutdown.cancelled() => return,
        _ = tokio::time::sleep(Duration::from_millis(600)) => {},
    }
    let _ = run_post_send_plan_model_recovery(
        &engine.ag_recovery_config,
        &engine.ag_recovery_state,
        &ag,
        &ep,
        &cascade_id,
        &delivery_id,
        prev_step_count,
        Utc::now(),
    )
    .await;
}

/// Directly testable post-send recovery helper (shared with `async_plan_model_recovery_check`).
pub async fn run_post_send_plan_model_recovery(
    cfg: &AntigravityRecoveryConfig,
    state: &AgRecoveryState,
    ag: &AntigravityLsClient,
    ep: &ResolvedLsEndpoint,
    cascade_id: &str,
    delivery_id: &str,
    prev_step_count: u64,
    now_utc: DateTime<Utc>,
) -> bool {
    if !cfg.enabled {
        return false;
    }
    let Ok(resp) = timeout(
        Duration::from_secs(3),
        ag.call_rpc(
            ep,
            "GetCascadeTrajectorySteps",
            &json!({
                "cascadeId": cascade_id,
                "stepOffset": prev_step_count,
            }),
        ),
    )
    .await
    .unwrap_or(Err(AntigravityLsError::Unavailable("timeout".to_string()))) else {
        return false;
    };
    let Some(steps) = resp.get("steps").and_then(Value::as_array) else {
        return false;
    };
    let Some((err_idx, err_info)) = steps.iter().enumerate().rev().find_map(|(i, s)| {
        classify_error_step(s)
            .filter(|c| c.code == "plan_model_not_specified" && c.should_show_user == Some(true))
            .map(|c| (i, c))
    }) else {
        return false;
    };
    let progressed_after = steps[err_idx + 1..]
        .iter()
        .any(|s| is_real_execution_progress_step(s) || is_user_input_step(s));
    if progressed_after {
        return false;
    }
    // If real execution already progressed between `prev_step_count` and `err_idx`, don't treat as initial send failure
    let progressed_before = steps[..err_idx]
        .iter()
        .any(is_real_execution_progress_step);
    if progressed_before {
        return false;
    }

    let fp = build_error_fingerprint(
        &steps[err_idx],
        &err_info,
        prev_step_count.saturating_add(err_idx as u64),
    );
    if state.is_error_already_handled(cascade_id, &fp)
        || !state.can_recover_conversation_now(cascade_id, now_utc)
    {
        return false;
    }

    let GenMetaConfigResult::Found(cascade_config) = timeout(
        Duration::from_secs(4),
        probe_cascade_config_from_gen_meta(ag, ep, cascade_id, prev_step_count),
    )
    .await
    .unwrap_or(GenMetaConfigResult::TransientError) else {
        return false;
    };

    let expected_step_count = prev_step_count.saturating_add(steps.len() as u64);
    let mut current_step_count = expected_step_count;
    if let Ok(Ok(all)) = timeout(
        Duration::from_secs(2),
        ag.call_rpc(ep, "GetAllCascadeTrajectories", &json!({})),
    )
    .await
    {
        if let Some(re_sum) = all
            .get("trajectorySummaries")
            .and_then(|v| v.get(cascade_id))
        {
            let re_st = re_sum.get("status").and_then(Value::as_str).unwrap_or("");
            if matches!(re_st, "RUNNING" | "CASCADE_RUN_STATUS_RUNNING" | "running") {
                return false;
            }
            if let Some(sc) = re_sum.get("stepCount").and_then(Value::as_u64) {
                if sc > expected_step_count {
                    return false;
                }
                current_step_count = sc;
            }
        }
    }

    if !state.try_claim_error_recovery(cascade_id, &fp, now_utc) {
        return false;
    }

    let recovery_id = format!("{delivery_id}{PLAN_MODEL_RECOVERY_SUFFIX}");
    let send_res = timeout(
        Duration::from_secs(5),
        ag.call_rpc(
            ep,
            "SendUserCascadeMessage",
            &json!({
                "cascadeId": cascade_id,
                "items": [{ "text": PLAN_MODEL_RECOVERY_TEXT }],
                "clientMessageId": recovery_id,
                "cascadeConfig": cascade_config,
                "deliveryStrategy": "MESSAGE_DELIVERY_STRATEGY_NEXT_INVOCATION",
                "blocking": false,
            }),
        ),
    )
    .await;
    if is_send_accepted_or_unknown(&send_res) {
        // Also record baseline on send timeout / post-send stream error (unknown state where LS
        // may have accepted it) so `conv_recovery_history` and `last_recovery_baseline` stay consistent.
        state.invalidate_user_config_cache(cascade_id);
        state.record_recovery_baseline(cascade_id, current_step_count, now_utc, 0, true);
    }
    matches!(send_res, Ok(Ok(_)))
}

/// Convenience wrapper for single-endpoint tests/callers.
pub async fn tick_idle_antigravity_recovery_on_endpoint(
    cfg: &AntigravityRecoveryConfig,
    state: &AgRecoveryState,
    ag: &AntigravityLsClient,
    ep: &ResolvedLsEndpoint,
    now_utc: DateTime<Utc>,
) -> usize {
    tick_idle_antigravity_recovery_across_endpoints(
        cfg,
        state,
        ag,
        std::slice::from_ref(ep),
        now_utc,
        None,
    )
    .await
}

/// Feature 2 & 3: Multi-endpoint aggregated 12-lock anti-false-trigger idle stall guardian.
///
/// Aggregates `GetAllCascadeTrajectories` across ALL discovered LS endpoints BEFORE evaluating any
/// conversation so a conversation active (`RUNNING`) on another IDE window is NEVER touched.
pub async fn tick_idle_antigravity_recovery_across_endpoints(
    cfg: &AntigravityRecoveryConfig,
    state: &AgRecoveryState,
    ag: &AntigravityLsClient,
    endpoints: &[ResolvedLsEndpoint],
    now_utc: DateTime<Utc>,
    shutdown: Option<&CancellationToken>,
) -> usize {
    // Lock 1: master & guardian kill-switch (zero RPC when disabled!)
    if !cfg.enabled || !cfg.idle_guardian_enabled || endpoints.is_empty() {
        return 0;
    }
    if shutdown.is_some_and(CancellationToken::is_cancelled) {
        return 0;
    }

    // Aggregate summaries across ALL LS endpoints to prevent cross-window race on shared disk trajectories!
    let mut running_anywhere: HashMap<String, bool> = HashMap::new();
    let mut best_by_cid: HashMap<String, (usize, u64, String, Value)> = HashMap::new();

    for (ep_idx, ep) in endpoints.iter().enumerate() {
        if shutdown.is_some_and(CancellationToken::is_cancelled) {
            return 0;
        }
        let Ok(all) = timeout(
            Duration::from_secs(5),
            ag.call_rpc(ep, "GetAllCascadeTrajectories", &json!({})),
        )
        .await
        .unwrap_or(Err(AntigravityLsError::Unavailable("timeout".to_string()))) else {
            continue;
        };
        let Some(summaries) = all.get("trajectorySummaries").and_then(Value::as_object) else {
            continue;
        };
        for (cid, sum) in summaries {
            let st = sum.get("status").and_then(Value::as_str).unwrap_or("");
            if !matches!(st, "IDLE" | "CASCADE_RUN_STATUS_IDLE" | "idle") {
                running_anywhere.insert(cid.clone(), true);
                continue;
            }
            let sc = sum.get("stepCount").and_then(Value::as_u64).unwrap_or(0);
            let lmt = sum
                .get("lastModifiedTime")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let replace = match best_by_cid.get(cid) {
                None => true,
                Some((_, prev_sc, prev_lmt, _)) => sc > *prev_sc || (sc == *prev_sc && lmt > *prev_lmt),
            };
            if replace {
                best_by_cid.insert(cid.clone(), (ep_idx, sc, lmt, sum.clone()));
            }
        }
    }

    let max_summary_age =
        ChronoDuration::seconds(cfg.max_error_age_secs.clamp(60, 7_200) as i64 + 300);
    let mut woken = 0usize;

    for (cascade_id, (ep_idx, step_count, lmt_str, summary)) in best_by_cid {
        if shutdown.is_some_and(CancellationToken::is_cancelled) {
            break;
        }
        // Lock 2a: if ANY LS window reports this conversation non-IDLE, strictly skip!
        if running_anywhere.contains_key(&cascade_id) {
            continue;
        }
        // Lock 2b: root live conversations only (strictly exclude subagents, killed, empty/short)
        if !is_root_live_conversation_summary(&cascade_id, &summary) {
            continue;
        }
        // Lock 4: never override explicit user cancellation
        let term_reason = summary
            .get("latestExecutorTerminationReason")
            .and_then(Value::as_str)
            .unwrap_or("");
        if term_reason == "EXECUTOR_TERMINATION_REASON_USER_CANCELED" {
            continue;
        }
        // Lock 5: skip conversations untouched beyond active recency window (zero extra RPCs!)
        let Ok(lmt) = DateTime::parse_from_rfc3339(&lmt_str) else {
            continue;
        };
        if now_utc.signed_duration_since(lmt.to_utc()) > max_summary_age {
            continue;
        }
        // Lock 6: skip unchanged `(step_count, term_reason, lmt)` already verified healthy/non-actionable
        if state.is_idle_snapshot_already_checked(&cascade_id, step_count, term_reason, &lmt_str) {
            continue;
        }
        let mut existing_baseline = state.get_recovery_baseline(&cascade_id);
        // Class-agnostic fast pre-check before RPC: skip when the 30m sliding window is already
        // full OR even the shortest valid retry cooldown (90s) has not elapsed. Exact class-aware
        // cooldown (90s vs 300s) is enforced after reading trajectory progress & error class.
        if !state.can_recover_conversation_with_cooldown(
            &cascade_id,
            now_utc,
            TRANSIENT_SECOND_ATTEMPT_COOLDOWN_SECS,
        ) {
            continue;
        }

        let ep = &endpoints[ep_idx];

        // Fetch tail window (last 24 steps)
        let tail_start = step_count.saturating_sub(24);
        let Ok(steps_resp) = timeout(
            Duration::from_secs(3),
            ag.call_rpc(
                ep,
                "GetCascadeTrajectorySteps",
                &json!({
                    "cascadeId": cascade_id,
                    "stepOffset": tail_start,
                }),
            ),
        )
        .await
        .unwrap_or(Err(AntigravityLsError::Unavailable("timeout".to_string()))) else {
            continue;
        };
        let Some(steps) = steps_resp.get("steps").and_then(Value::as_array) else {
            continue;
        };
        if steps.is_empty() {
            // Do NOT mark checked on empty steps (may be transient index lag)
            continue;
        }

        // Permanent bare-error anti-loop baseline check:
        // If we previously recovered this conversation at `baseline.step_count`, check whether REAL
        // execution progress or a non-recovery USER_INPUT appeared at index >= `baseline.step_count`.
        // - If progress occurred: clear baseline (resets consecutive zero-progress counter to 0).
        // - If zero progress and attempts already hit hard ceiling (2): permanently lock regardless
        //   of error class or 30m sliding-window expiry!
        // - If zero progress and attempts == 1: defer to per-class cap after error classification
        //   (`PlanModel` strictly locks at 1; `TransientLimited` allows 1 final downsized retry).
        let mut prior_zero_progress_attempts: u8 = 0;
        if let Some(baseline) = existing_baseline {
            let saw_real_progress_since_baseline = steps.iter().enumerate().any(|(i, s)| {
                let abs_i = step_absolute_index(s, tail_start.saturating_add(i as u64));
                abs_i >= baseline.step_count
                    && (is_real_execution_progress_step(s) || is_non_recovery_user_input(s))
            });
            if saw_real_progress_since_baseline {
                state.clear_recovery_baseline(&cascade_id);
                existing_baseline = None;
            } else if baseline.zero_progress_attempts >= MAX_TRANSIENT_ZERO_PROGRESS_ATTEMPTS {
                state.mark_idle_snapshot_checked(
                    &cascade_id,
                    step_count,
                    term_reason,
                    &lmt_str,
                    now_utc,
                );
                continue;
            } else {
                prior_zero_progress_attempts = baseline.zero_progress_attempts;
            }
        }

        let Some((err_idx, err)) = steps
            .iter()
            .enumerate()
            .rev()
            .find_map(|(i, s)| classify_error_step(s).map(|c| (i, c)))
        else {
            state.mark_idle_snapshot_checked(&cascade_id, step_count, term_reason, &lmt_str, now_utc);
            continue;
        };

        // Lock 7a: if ANY real progress OR new USER_INPUT occurred after the error step, it's historical!
        let progressed_after = steps[err_idx + 1..]
            .iter()
            .any(|s| is_real_execution_progress_step(s) || is_user_input_step(s));
        if progressed_after {
            state.mark_idle_snapshot_checked(&cascade_id, step_count, term_reason, &lmt_str, now_utc);
            continue;
        }

        // Lock 7b: strict `shouldShowUser == true` (ignore internal LS retry attempts)
        if err.should_show_user != Some(true) {
            state.mark_idle_snapshot_checked(&cascade_id, step_count, term_reason, &lmt_str, now_utc);
            continue;
        }

        // Lock 8: strict whitelist by retryability (NEVER retry location/policy/quota/auth/construct/503/fatal/unknown!)
        let (is_plan_model, grace_secs, max_age_secs) = match err.retryability {
            ErrorRetryability::PlanModel => (
                true,
                cfg.plan_model_grace_secs.clamp(5, 600) as i64,
                cfg.max_error_age_secs.clamp(60, 1_800) as i64,
            ),
            ErrorRetryability::TransientLimited if cfg.transient_retry_enabled => {
                if term_reason != "EXECUTOR_TERMINATION_REASON_ERROR" {
                    state.mark_idle_snapshot_checked(
                        &cascade_id,
                        step_count,
                        term_reason,
                        &lmt_str,
                        now_utc,
                    );
                    continue;
                }
                let has_post_error_system_msg = steps[err_idx + 1..].iter().any(|s| {
                    matches!(
                        s.get("type").and_then(Value::as_str),
                        Some("system_message" | "CORTEX_STEP_TYPE_SYSTEM_MESSAGE")
                    )
                });
                if has_post_error_system_msg {
                    state.mark_idle_snapshot_checked(
                        &cascade_id,
                        step_count,
                        term_reason,
                        &lmt_str,
                        now_utc,
                    );
                    continue;
                }
                (
                    false,
                    cfg.transient_grace_secs.clamp(15, 1_200) as i64,
                    cfg.max_error_age_secs.clamp(60, 1_800) as i64,
                )
            }
            _ => {
                state.mark_idle_snapshot_checked(&cascade_id, step_count, term_reason, &lmt_str, now_utc);
                continue;
            }
        };

        // Lock 7c: dual anti-self-loop guard (enforced both via in-memory baseline AND trajectory
        // steps so restarts can NEVER break the zero-progress retry ceiling!):
        // Inspect the zero-progress segment since the most recent real execution step or non-recovery USER_INPUT.
        let last_real_pos = steps[..err_idx]
            .iter()
            .rposition(|s| is_real_execution_progress_step(s) || is_non_recovery_user_input(s));
        let zero_progress_slice = match last_real_pos {
            Some(pos) => &steps[pos + 1..err_idx],
            None => &steps[..err_idx],
        };
        let mut consecutive_recovery_inputs: usize = 0;
        let mut last_recovery_ui_pos: Option<usize> = None;
        let mut last_recovery_ui_ts: Option<DateTime<Utc>> = None;
        let mut last_recovery_ui_was_plan_model = false;
        for (idx, s) in zero_progress_slice.iter().enumerate() {
            if is_recovery_user_input(s) {
                consecutive_recovery_inputs += 1;
                last_recovery_ui_pos = Some(idx);
                last_recovery_ui_ts = step_timestamp_utc(s);
                last_recovery_ui_was_plan_model = is_plan_model_recovery_user_input(s);
            }
        }

        let max_zero_progress_for_class: usize = if is_plan_model {
            1
        } else {
            MAX_TRANSIENT_ZERO_PROGRESS_ATTEMPTS as usize
        };
        // Fail-closed truncation guard: if the entire 24-step tail window contains ZERO real
        // progress (`last_real_pos.is_none()`), history was truncated (`tail_start > 0`), AND at
        // least 1 recovery USER_INPUT is already visible, an earlier recovery may have rolled off
        // the window (e.g. across a restart). Never risk a 3rd zero-progress retry!
        let truncated_with_prior_recovery =
            last_real_pos.is_none() && tail_start > 0 && consecutive_recovery_inputs >= 1;
        if (prior_zero_progress_attempts as usize) >= max_zero_progress_for_class
            || consecutive_recovery_inputs >= max_zero_progress_for_class
            || truncated_with_prior_recovery
        {
            state.mark_idle_snapshot_checked(
                &cascade_id,
                step_count,
                term_reason,
                &lmt_str,
                now_utc,
            );
            continue;
        }

        // Explicit class-transition matrix for zero-progress retries:
        // - `PlanModel`: strictly 1 attempt max (already enforced above for both Plan->Plan and Tr->Plan).
        // - `Transient -> Transient`: requires a visible prior non-PlanModel recovery USER_INPUT in
        //   the trajectory (`consecutive_recovery_inputs == 1`); eligible for ONE final downsized
        //   retry after 90s cooldown, then permanently hard-locked at 2.
        // - `PlanModel -> Transient`: never shortcuts to 90s or uses "second transient" wording;
        //   uses normal 300s cooldown + standard first-attempt prompt while still sharing the same
        //   hard ceiling of 2 total zero-progress attempts (class switch never resets budget).
        let prior_was_plan_model = last_recovery_ui_was_plan_model
            || existing_baseline.is_some_and(|b| b.last_was_plan_model);
        let is_transient_second_attempt =
            !is_plan_model && consecutive_recovery_inputs == 1 && !prior_was_plan_model;

        // Consecutive same-detail_code USER-VISIBLE bare-error guard:
        // Strictly filter `should_show_user == Some(true)` so internal LS retry steps
        // (`shouldShowUser = false/None`) neither falsely kill the 1st rescue (e.g. attempt 1..3
        // EOF before terminal attempt 4) nor mask a real bare-error loop (`[400(true), hidden
        // EOF(false), 400(true)]`). For non-PlanModel errors after a visible recovery UI, inspect
        // only the slice AFTER that recovery UI so legitimate 2nd-attempt rescue is allowed while
        // still blocking bare duplicate visible errors that occur without a recovery in between.
        let bare_error_check_slice = match last_recovery_ui_pos {
            Some(rpos) if !is_plan_model => &zero_progress_slice[rpos + 1..],
            _ => zero_progress_slice,
        };
        if let Some((_, prev_err)) = bare_error_check_slice
            .iter()
            .enumerate()
            .rev()
            .find_map(|(i, s)| {
                classify_error_step(s)
                    .filter(|c| c.should_show_user == Some(true))
                    .map(|c| (i, c))
            })
        {
            if prev_err.detail_code == err.detail_code {
                state.mark_idle_snapshot_checked(
                    &cascade_id,
                    step_count,
                    term_reason,
                    &lmt_str,
                    now_utc,
                );
                continue;
            }
        }

        // Enforce exact per-class cooldown (do NOT mark snapshot checked while waiting for cooldown!).
        let effective_cooldown_secs = if is_transient_second_attempt {
            TRANSIENT_SECOND_ATTEMPT_COOLDOWN_SECS
        } else {
            PER_CONV_RECOVERY_COOLDOWN_SECS
        };
        if !state.can_recover_conversation_with_cooldown(&cascade_id, now_utc, effective_cooldown_secs) {
            continue;
        }
        let mut effective_grace_secs = grace_secs;
        if is_transient_second_attempt {
            if let Some(prev_ui_utc) = last_recovery_ui_ts {
                if now_utc.signed_duration_since(prev_ui_utc).num_seconds()
                    < TRANSIENT_SECOND_ATTEMPT_COOLDOWN_SECS
                {
                    // Cross-restart second-attempt cooldown guard (do NOT mark checked).
                    continue;
                }
            } else if existing_baseline.is_none() {
                // Restarted with empty in-memory history AND recovery UI missing timestamp:
                // conservatively elevate grace to at least 90s instead of shrinking to 60s.
                effective_grace_secs =
                    effective_grace_secs.max(TRANSIENT_SECOND_ATTEMPT_COOLDOWN_SECS);
            }
        }

        // Lock 9: freshness, startup boundary & grace window
        let Some(ref occ_str) = err.occurred_at else {
            state.mark_idle_snapshot_checked(&cascade_id, step_count, term_reason, &lmt_str, now_utc);
            continue;
        };
        let Ok(occ_dt) = DateTime::parse_from_rfc3339(occ_str) else {
            state.mark_idle_snapshot_checked(&cascade_id, step_count, term_reason, &lmt_str, now_utc);
            continue;
        };
        let occ_utc = occ_dt.to_utc();
        let age_secs = now_utc.signed_duration_since(occ_utc).num_seconds();
        if age_secs < effective_grace_secs {
            // Too fresh — do NOT mark checked so a subsequent tick re-evaluates after grace window!
            continue;
        }
        if age_secs > max_age_secs {
            state.mark_idle_snapshot_checked(&cascade_id, step_count, term_reason, &lmt_str, now_utc);
            continue;
        }
        let pre_boot_window_secs = if is_plan_model { 600 } else { 180 };
        if occ_utc < state.started_at_utc - ChronoDuration::seconds(pre_boot_window_secs) {
            state.mark_idle_snapshot_checked(&cascade_id, step_count, term_reason, &lmt_str, now_utc);
            continue;
        }

        let fingerprint = build_error_fingerprint(
            &steps[err_idx],
            &err,
            tail_start.saturating_add(err_idx as u64),
        );
        if state.is_error_already_handled(&cascade_id, &fingerprint) {
            state.mark_idle_snapshot_checked(&cascade_id, step_count, term_reason, &lmt_str, now_utc);
            continue;
        }

        // Lock 10a: must recover verified original planner cascadeConfig (zero model switching!)
        let cascade_config = match timeout(
            Duration::from_secs(4),
            probe_cascade_config_from_gen_meta(ag, ep, &cascade_id, step_count),
        )
        .await
        {
            Ok(GenMetaConfigResult::Found(cfg_val)) => cfg_val,
            Ok(GenMetaConfigResult::NotFound) => {
                state.mark_idle_snapshot_checked(&cascade_id, step_count, term_reason, &lmt_str, now_utc);
                continue;
            }
            Ok(GenMetaConfigResult::TransientError) | Err(_) => {
                continue;
            }
        };

        // Lock 10b: final pre-send live re-check across ALL endpoints (blocks cross-window races & user input!)
        let mut safe_to_send = false;
        let mut any_conflict = false;
        for (check_idx, check_ep) in endpoints.iter().enumerate() {
            if shutdown.is_some_and(CancellationToken::is_cancelled) {
                any_conflict = true;
                break;
            }
            let Ok(Ok(recheck)) = timeout(
                Duration::from_secs(3),
                ag.call_rpc(check_ep, "GetAllCascadeTrajectories", &json!({})),
            )
            .await else {
                if check_idx == ep_idx {
                    any_conflict = true;
                    break;
                }
                continue;
            };
            if let Some(re_sum) = recheck
                .get("trajectorySummaries")
                .and_then(|v| v.get(&cascade_id))
            {
                let re_status = re_sum.get("status").and_then(Value::as_str).unwrap_or("");
                let re_steps = re_sum.get("stepCount").and_then(Value::as_u64).unwrap_or(0);
                let re_term = re_sum
                    .get("latestExecutorTerminationReason")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                let re_lmt = re_sum
                    .get("lastModifiedTime")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                if !matches!(re_status, "IDLE" | "CASCADE_RUN_STATUS_IDLE" | "idle")
                    || re_steps > step_count
                {
                    any_conflict = true;
                    break;
                }
                if check_idx == ep_idx {
                    if re_steps == step_count && re_term == term_reason && re_lmt == lmt_str {
                        safe_to_send = true;
                    } else {
                        any_conflict = true;
                        break;
                    }
                }
            }
        }
        if any_conflict || !safe_to_send {
            continue;
        }

        // Claim unified dedupe & circuit-breaker BEFORE sending
        if !state.try_claim_error_recovery_with_cooldown(
            &cascade_id,
            &fingerprint,
            now_utc,
            effective_cooldown_secs,
        ) {
            continue;
        }

        let fp_short: String = fingerprint
            .chars()
            .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
            .take(48)
            .collect();
        let kind_tag = if is_plan_model { "pm" } else { "tr" };
        let recovery_id = format!("guardian-{kind_tag}-{fp_short}{AUTO_RECOVERY_SUFFIX}");
        let recovery_text = if is_plan_model {
            IDLE_PLAN_MODEL_RECOVERY_TEXT
        } else if is_transient_second_attempt {
            IDLE_TRANSIENT_FINAL_RECOVERY_TEXT
        } else if err.detail_code == "invalid_argument" {
            IDLE_INVALID_ARGUMENT_RECOVERY_TEXT
        } else {
            IDLE_TRANSIENT_RECOVERY_TEXT
        };

        let send_res = timeout(
            Duration::from_secs(5),
            ag.call_rpc(
                ep,
                "SendUserCascadeMessage",
                &json!({
                    "cascadeId": cascade_id,
                    "items": [{ "text": recovery_text }],
                    "clientMessageId": recovery_id,
                    "cascadeConfig": cascade_config,
                    "deliveryStrategy": "MESSAGE_DELIVERY_STRATEGY_NEXT_INVOCATION",
                    "blocking": false,
                }),
            ),
        )
        .await;
        if is_send_accepted_or_unknown(&send_res) {
            state.invalidate_user_config_cache(&cascade_id);
            let observed_prior = prior_zero_progress_attempts.max(consecutive_recovery_inputs as u8);
            state.record_recovery_baseline(
                &cascade_id,
                step_count,
                now_utc,
                observed_prior,
                is_plan_model,
            );
            if matches!(send_res, Ok(Ok(_))) {
                woken += 1;
            }
        }
    }

    woken
}

/// Top-level background guardian tick (discovers all local Windows Antigravity LS endpoints and runs aggregated scan).
pub async fn tick_idle_antigravity_recovery_once(engine: &Arc<CoreEngine>) -> usize {
    if !engine.ag_recovery_config.enabled || !engine.ag_recovery_config.idle_guardian_enabled {
        return 0;
    }
    let Some(ref ag) = engine.ag_client else {
        return 0;
    };
    #[cfg(windows)]
    {
        let Ok(endpoints) = ag.discover_async(false).await else {
            return 0;
        };
        return tick_idle_antigravity_recovery_across_endpoints(
            &engine.ag_recovery_config,
            &engine.ag_recovery_state,
            ag,
            &endpoints,
            Utc::now(),
            Some(&engine.shutdown),
        )
        .await;
    }
    #[cfg(not(windows))]
    {
        let _ = ag;
        0
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn is_send_accepted_or_unknown_classifies_post_send_uncertain_vs_definite_reject() {
        let elapsed = tokio::time::timeout(
            Duration::from_millis(1),
            tokio::time::sleep(Duration::from_millis(50)),
        )
        .await
        .map(|_| Ok(json!({})));
        assert!(is_send_accepted_or_unknown(&elapsed));

        assert!(is_send_accepted_or_unknown(&Ok(Ok(json!({})))));
        assert!(is_send_accepted_or_unknown(&Ok(Err(
            AntigravityLsError::PostSendUncertain("rpc body timeout".to_string())
        ))));
        assert!(is_send_accepted_or_unknown(&Ok(Err(
            AntigravityLsError::PostSendUncertain("stream error".to_string())
        ))));
        assert!(is_send_accepted_or_unknown(&Ok(Err(
            AntigravityLsError::PostSendUncertain("http status 500".to_string())
        ))));
        assert!(is_send_accepted_or_unknown(&Ok(Err(
            AntigravityLsError::PostSendUncertain("post-connect transport error".to_string())
        ))));
        assert!(is_send_accepted_or_unknown(&Ok(Err(
            AntigravityLsError::ResponseTooLarge
        ))));
        assert!(is_send_accepted_or_unknown(&Ok(Err(
            AntigravityLsError::Unavailable("rpc timeout".to_string())
        ))));
        assert!(is_send_accepted_or_unknown(&Ok(Err(
            AntigravityLsError::InvalidResponse("stream error".to_string())
        ))));

        // Definite pre-send or explicit application-level rejects must stay false
        assert!(!is_send_accepted_or_unknown(&Ok(Err(
            AntigravityLsError::Unauthorized
        ))));
        assert!(!is_send_accepted_or_unknown(&Ok(Err(
            AntigravityLsError::InvalidResponse("http status 400".to_string())
        ))));
        assert!(!is_send_accepted_or_unknown(&Ok(Err(
            AntigravityLsError::InvalidResponse("http status 404".to_string())
        ))));
        assert!(!is_send_accepted_or_unknown(&Ok(Err(
            AntigravityLsError::Unavailable("connection refused".to_string())
        ))));
    }
}
