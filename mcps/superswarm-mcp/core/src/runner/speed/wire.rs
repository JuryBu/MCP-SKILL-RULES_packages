use anyhow::{Result, anyhow, ensure};
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::{Value, json};

use crate::{
    gemini, ident,
    sampling::{estimate, estimate_v2, gemini_models_match},
};

use super::{Probe, probe_id_valid};

#[derive(Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub(super) enum Mode {
    Chat,
    Task,
}

#[derive(Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub(super) enum PromptProfile {
    HighEntropyZhEnV1,
    NaturalProseZhV1,
}

#[derive(Clone, Copy, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub(super) enum TokenizerVersion {
    #[default]
    TokEstV1,
    TokEstV2,
}

impl TokenizerVersion {
    pub(super) fn is_legacy(&self) -> bool {
        *self == Self::TokEstV1
    }
}

#[derive(Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
enum Outcome {
    Completed,
    Skipped,
    Timeout,
    Failed,
}

#[derive(Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
enum Quality {
    Ok,
    Bursty,
    RenderLagged,
    ShortOutput,
    Truncated,
    LowEntropy,
    DomThrottled,
    Failed,
    Skipped,
}

#[derive(Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
enum Reason {
    RamBelowThreshold,
    QueueNotEmpty,
    SlotBusy,
    SlotNotReady,
    ProbeExpired,
    RateLimited,
    AuthRequired,
    DomError,
    NetworkError,
    Timeout,
    Unknown,
}

#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
enum DispatchStage {
    BeforeSend,
    SendUncertain,
    SentNoResponseDom,
    SentNoAnswerText,
    PartialGeneratingAtExit,
    StoppedSettled,
}

#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
enum StopCheckState {
    StoppedConfirmed,
    StillGenerating,
    ProbeTimeoutUnknown,
}

#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
enum ShortAnswerClass {
    None,
    PlatformTransientError,
    PolicyRefusal,
    RateLimited,
    AuthRequired,
    UnclassifiedShort,
}

#[derive(Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
enum NetAnchorMode {
    PrimaryStream,
    FallbackStream,
    PreconnectedStream,
    None,
}

#[derive(Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
enum FinishBasis {
    Toolbar,
    StopAndStable,
    NetworkAndStable,
    Truncated,
    NoResponse,
    Timeout,
    Error,
    Unknown,
}

fn required_nullable<'de, Input, Field>(input: Input) -> Result<Option<Field>, Input::Error>
where
    Input: Deserializer<'de>,
    Field: Deserialize<'de>,
{
    Option::deserialize(input)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Report {
    pub(super) session_gen: u64,
    pub(super) probe_id: String,
    pub(super) slot_id: String,
    requested_model: String,
    requested_effort: Option<String>,
    #[serde(deserialize_with = "required_nullable")]
    observed_model: Option<String>,
    observed_effort: Option<String>,
    mode: Mode,
    prompt_profile: PromptProfile,
    outcome: Outcome,
    sample_quality: Quality,
    #[serde(deserialize_with = "required_nullable")]
    skip_or_error_reason: Option<Reason>,
    #[serde(deserialize_with = "required_nullable")]
    t_req_to_think_ms: Option<u64>,
    #[serde(deserialize_with = "required_nullable")]
    t_req_to_answer_ms: Option<u64>,
    #[serde(deserialize_with = "required_nullable")]
    t_10_90_ms: Option<u64>,
    #[serde(deserialize_with = "required_nullable")]
    t_total_ms: Option<u64>,
    #[serde(deserialize_with = "required_nullable")]
    render_lag_ms: Option<u64>,
    #[serde(deserialize_with = "required_nullable")]
    first_chunk_chars: Option<u64>,
    #[serde(deserialize_with = "required_nullable")]
    chunk_count: Option<u64>,
    #[serde(deserialize_with = "required_nullable")]
    max_chunk_jump_ratio: Option<f64>,
    #[serde(deserialize_with = "required_nullable")]
    ols_r2: Option<f64>,
    #[serde(deserialize_with = "required_nullable")]
    answer_chars: Option<u64>,
    #[serde(deserialize_with = "required_nullable")]
    chars_cjk: Option<u64>,
    #[serde(deserialize_with = "required_nullable")]
    chars_ascii: Option<u64>,
    #[serde(deserialize_with = "required_nullable")]
    utf8_bytes: Option<u64>,
    tokenizer_version: TokenizerVersion,
    #[serde(deserialize_with = "required_nullable")]
    est_tokens: Option<u64>,
    #[serde(deserialize_with = "required_nullable")]
    steady_cps: Option<f64>,
    #[serde(deserialize_with = "required_nullable")]
    steady_est_tps: Option<f64>,
    #[serde(deserialize_with = "required_nullable")]
    dup_ngram_ratio: Option<f64>,
    observed_at: u64,
    #[serde(default)]
    dispatch_stage: Option<DispatchStage>,
    #[serde(default)]
    stop_check_state: Option<StopCheckState>,
    #[serde(default)]
    page_closed_confirmed: Option<bool>,
    #[serde(default)]
    nonce_matched: Option<bool>,
    #[serde(default)]
    short_answer_class: Option<ShortAnswerClass>,
    #[serde(default)]
    short_turn_verified: Option<bool>,
    #[serde(default)]
    net_anchor_mode: Option<NetAnchorMode>,
    #[serde(default)]
    steady_points: Option<u64>,
    #[serde(default)]
    text_regressed: Option<bool>,
    #[serde(default)]
    finish_basis: Option<FinishBasis>,
    #[serde(default)]
    prompt_version: Option<u64>,
}

impl Report {
    pub(super) fn decode(bytes: &[u8]) -> Result<Self> {
        ensure!(
            bytes.iter().find(|byte| !byte.is_ascii_whitespace()) == Some(&b'{'),
            "INVALID_REQUEST"
        );
        let report: Self = serde_json::from_slice(bytes).map_err(|_| anyhow!("INVALID_REQUEST"))?;
        let has_diagnostics = report.has_diagnostics();
        ensure!(
            report.session_gen > 0
                && report.observed_at > 0
                && probe_id_valid(&report.probe_id)
                && ident(&report.slot_id)
                && gemini::historical(&report.requested_model).is_some()
                && report
                    .observed_model
                    .as_deref()
                    .is_none_or(|model| gemini::historical(model).is_some())
                && match report.mode {
                    Mode::Task =>
                        report.requested_effort.is_none() && report.observed_effort.is_none(),
                    Mode::Chat => {
                        report
                            .requested_effort
                            .as_deref()
                            .is_none_or(gemini::effort)
                            && report.observed_effort.as_deref().is_none_or(gemini::effort)
                    }
                }
                && report.prompt_version_valid()
                && (!report.tokenizer_version.is_legacy()
                    || report.net_anchor_mode != Some(NetAnchorMode::PreconnectedStream))
                && [report.max_chunk_jump_ratio, report.dup_ngram_ratio]
                    .into_iter()
                    .flatten()
                    .all(|ratio| (0.0..=1.0).contains(&ratio))
                && report.ols_r2.is_none_or(|score| {
                    score.is_finite() && score <= 1.0 && (!has_diagnostics || score >= 0.0)
                })
                && [report.steady_cps, report.steady_est_tps]
                    .into_iter()
                    .flatten()
                    .all(|speed| speed.is_finite() && speed >= 0.0)
                && (report.outcome != Outcome::Completed
                    || report.completed_fields(has_diagnostics)),
            "INVALID_REQUEST"
        );
        Ok(report)
    }

    fn prompt_version_valid(&self) -> bool {
        match self.prompt_profile {
            PromptProfile::HighEntropyZhEnV1 => {
                self.prompt_version.is_none_or(|version| version == 2)
            }
            PromptProfile::NaturalProseZhV1 => {
                !self.tokenizer_version.is_legacy() && self.prompt_version == Some(3)
            }
        }
    }

    fn expected_prompt_version(&self) -> u64 {
        match self.prompt_profile {
            PromptProfile::HighEntropyZhEnV1 => 2,
            PromptProfile::NaturalProseZhV1 => 3,
        }
    }

    fn has_diagnostics(&self) -> bool {
        !self.tokenizer_version.is_legacy()
            || self.dispatch_stage.is_some()
            || self.stop_check_state.is_some()
            || self.page_closed_confirmed.is_some()
            || self.nonce_matched.is_some()
            || self.short_answer_class.is_some()
            || self.short_turn_verified.is_some()
            || self.net_anchor_mode.is_some()
            || self.steady_points.is_some()
            || self.text_regressed.is_some()
            || self.finish_basis.is_some()
            || self.prompt_version.is_some()
    }

    fn explicitly_truncated(&self) -> bool {
        self.sample_quality == Quality::Truncated
            || self.finish_basis == Some(FinishBasis::Truncated)
    }

    fn completed_fields(&self, has_diagnostics: bool) -> bool {
        let regression = [
            self.t_10_90_ms.is_some(),
            self.ols_r2.is_some(),
            self.steady_cps.is_some(),
            self.steady_est_tps.is_some(),
        ];
        let regression_optional = has_diagnostics
            || matches!(self.sample_quality, Quality::Bursty | Quality::ShortOutput);
        (self.observed_model.is_some() || has_diagnostics)
            && (regression.iter().all(|present| *present)
                || regression_optional && !regression.contains(&true))
            && [
                self.t_req_to_answer_ms,
                self.t_total_ms,
                self.first_chunk_chars,
                self.chunk_count,
                self.answer_chars,
                self.chars_cjk,
                self.chars_ascii,
                self.utf8_bytes,
                self.est_tokens,
            ]
            .into_iter()
            .all(|field| field.is_some())
            && [self.max_chunk_jump_ratio, self.dup_ngram_ratio]
                .into_iter()
                .all(|field| field.is_some())
    }

    pub(super) fn matches_probe(&self, probe: &Probe) -> bool {
        self.probe_id == probe.probe_id
            && self.slot_id == probe.slot_id
            && self.tokenizer_version == probe.tokenizer_version
            && gemini_models_match(&self.requested_model, &probe.requested_model)
            && self
                .requested_effort
                .as_deref()
                .is_none_or(|effort| probe.requested_effort.as_deref() == Some(effort))
            && self.mode == probe.mode
            && self.prompt_profile == probe.prompt_profile
    }

    pub(super) fn requires_close_confirmation(&self) -> bool {
        self.has_diagnostics() && self.page_closed_confirmed != Some(true)
    }

    pub(super) fn confirms_close(&self, probe: &Probe) -> bool {
        self.page_closed_confirmed == Some(true) && self.matches_probe(probe)
    }

    pub(super) fn rate_limited(&self) -> bool {
        self.skip_or_error_reason == Some(Reason::RateLimited)
            || matches!(self.short_answer_class, Some(ShortAnswerClass::RateLimited))
    }

    fn codepoint_counts(&self) -> Option<(u64, u64, u64)> {
        let cjk = self.chars_cjk?;
        let ascii = self.chars_ascii?;
        let other = self.answer_chars?.checked_sub(cjk)?.checked_sub(ascii)?;
        Some((cjk, ascii, other))
    }

    fn consistent_observation(&self, has_diagnostics: bool) -> bool {
        let Some((cjk, ascii, other)) = self.codepoint_counts() else {
            return false;
        };
        let chars = self.answer_chars.unwrap_or_default();
        let fixed_bytes = u128::from(cjk) * 3 + u128::from(ascii);
        let other_wide = u128::from(other);
        let bytes = u128::from(self.utf8_bytes.unwrap_or_default());
        if !(fixed_bytes + 2 * other_wide..=fixed_bytes + 4 * other_wide).contains(&bytes)
            || (self.first_chunk_chars.unwrap_or_default() > chars
                && self.text_regressed != Some(true))
            || self.t_req_to_think_ms > self.t_req_to_answer_ms
            || self.t_req_to_answer_ms > self.t_total_ms
            || (!has_diagnostics && self.t_10_90_ms > self.t_total_ms)
            || (has_diagnostics && !self.consistent_diagnostic_window())
            || self
                .observed_model
                .as_deref()
                .is_some_and(|observed| !gemini_models_match(&self.requested_model, observed))
        {
            return false;
        }
        let expected = match self.tokenizer_version {
            TokenizerVersion::TokEstV1 => estimate(cjk, ascii, other),
            TokenizerVersion::TokEstV2 => estimate_v2("gemini_web", cjk, ascii, other),
        };
        self.est_tokens == Some(expected)
    }

    fn consistent_diagnostic_window(&self) -> bool {
        let total = u128::from(self.t_total_ms.unwrap_or_default());
        let first_answer = u128::from(self.t_req_to_answer_ms.unwrap_or_default());
        let span = u128::from(self.t_10_90_ms.unwrap_or_default());
        first_answer + span <= total + 1
            && self
                .render_lag_ms
                .is_none_or(|lag| u128::from(lag) <= total + 1)
            && self
                .steady_points
                .is_none_or(|points| points <= self.chunk_count.unwrap_or_default())
    }

    fn consistent_rate(&self) -> bool {
        let cps = self.steady_cps.unwrap_or_default();
        let tps = self.steady_est_tps.unwrap_or_default();
        let ratio = self.est_tokens.unwrap_or_default() as f64
            / self.answer_chars.unwrap_or_default().max(1) as f64;
        let expected = cps * ratio;
        let tolerance = 0.0005 * (1.0 + ratio) + 1e-9;
        self.t_10_90_ms != Some(0) && cps > 0.0 && tps > 0.0 && (tps - expected).abs() <= tolerance
    }

    fn quality(&self, target_tokens: u64, requested_effort: Option<&str>) -> Quality {
        if self.outcome == Outcome::Skipped {
            return Quality::Skipped;
        }
        if self.outcome != Outcome::Completed {
            return if matches!(
                self.sample_quality,
                Quality::Truncated | Quality::DomThrottled
            ) {
                self.sample_quality
            } else {
                Quality::Failed
            };
        }
        let has_diagnostics = self.has_diagnostics();
        if self.skip_or_error_reason.is_some()
            || (!self.tokenizer_version.is_legacy()
                && self.prompt_version != Some(self.expected_prompt_version()))
            || !self.consistent_observation(has_diagnostics)
            || requested_effort.is_some_and(|effort| {
                self.observed_effort
                    .as_deref()
                    .map_or(!has_diagnostics, |observed| observed != effort)
            })
        {
            return Quality::Failed;
        }
        if has_diagnostics && self.explicitly_truncated() {
            return Quality::Truncated;
        }
        let short_threshold = (u128::from(target_tokens) * 35 / 100).max(200);
        if u128::from(self.est_tokens.unwrap_or_default()) < short_threshold {
            if self.short_turn_verified == Some(true) && self.sample_quality != Quality::ShortOutput
            {
                return Quality::Failed;
            }
            return Quality::ShortOutput;
        }
        let bursty = self.ols_r2.unwrap_or_default() < 0.95
            || self.max_chunk_jump_ratio.unwrap_or_default() > 0.30
            || self.chunk_count.unwrap_or_default() < 10;
        let render_lagged = self.render_lag_ms.unwrap_or_default() > 1500;
        if has_diagnostics {
            if self.text_regressed == Some(true) {
                return Quality::Bursty;
            }
            if self.sample_quality == Quality::LowEntropy {
                return Quality::LowEntropy;
            }
            if self.sample_quality == Quality::DomThrottled {
                return Quality::DomThrottled;
            }
            if render_lagged {
                return Quality::RenderLagged;
            }
            if bursty
                || self.steady_points.unwrap_or_default() < 6
                || self.t_10_90_ms.unwrap_or_default() < 1000
            {
                return Quality::Bursty;
            }
        } else {
            if bursty {
                return Quality::Bursty;
            }
            if render_lagged {
                return Quality::RenderLagged;
            }
        }
        if self.sample_quality == Quality::Ok && !self.consistent_rate() {
            return Quality::Failed;
        }
        self.sample_quality
    }

    pub(super) fn metrics(&self, target_tokens: u64, requested_effort: Option<&str>) -> Value {
        let mut metrics = json!({
            "observed_model": self.observed_model,
            "observed_effort": self.observed_effort,
            "outcome": self.outcome,
            "sample_quality": self.quality(target_tokens, requested_effort),
            "skip_or_error_reason": self.skip_or_error_reason,
            "t_req_to_think_ms": self.t_req_to_think_ms,
            "t_req_to_answer_ms": self.t_req_to_answer_ms,
            "t_10_90_ms": self.t_10_90_ms,
            "t_total_ms": self.t_total_ms,
            "render_lag_ms": self.render_lag_ms,
            "first_chunk_chars": self.first_chunk_chars,
            "chunk_count": self.chunk_count,
            "max_chunk_jump_ratio": self.max_chunk_jump_ratio,
            "ols_r2": self.ols_r2,
            "answer_chars": self.answer_chars,
            "chars_cjk": self.chars_cjk,
            "chars_ascii": self.chars_ascii,
            "utf8_bytes": self.utf8_bytes,
            "tokenizer_version": self.tokenizer_version,
            "est_tokens": self.est_tokens,
            "steady_cps": self.steady_cps,
            "steady_est_tps": self.steady_est_tps,
            "dup_ngram_ratio": self.dup_ngram_ratio,
            "observed_at": self.observed_at
        });
        if !self.tokenizer_version.is_legacy() {
            metrics["chars_other"] = json!(self.codepoint_counts().map(|(_, _, other)| other));
        }
        for (key, value) in [
            ("dispatch_stage", json!(self.dispatch_stage)),
            ("stop_check_state", json!(self.stop_check_state)),
            ("page_closed_confirmed", json!(self.page_closed_confirmed)),
            ("nonce_matched", json!(self.nonce_matched)),
            ("short_answer_class", json!(self.short_answer_class)),
            ("short_turn_verified", json!(self.short_turn_verified)),
            ("net_anchor_mode", json!(self.net_anchor_mode)),
            ("steady_points", json!(self.steady_points)),
            ("text_regressed", json!(self.text_regressed)),
            ("finish_basis", json!(self.finish_basis)),
            ("prompt_version", json!(self.prompt_version)),
        ] {
            if !value.is_null() {
                metrics[key] = value;
            }
        }
        metrics
    }
}

#[cfg(test)]
mod tests;
