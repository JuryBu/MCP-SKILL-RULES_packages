use anyhow::{Result, anyhow, ensure};
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::{Value, json};

use crate::{
    gemini, ident,
    sampling::{estimate, gemini_models_match},
};

use super::{Probe, probe_id_valid};

#[derive(Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub(super) enum Mode {
    Chat,
}

#[derive(Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub(super) enum PromptProfile {
    HighEntropyZhEnV1,
}

#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
enum TokenizerVersion {
    TokEstV1,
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
}

impl Report {
    pub(super) fn decode(bytes: &[u8]) -> Result<Self> {
        ensure!(
            bytes.iter().find(|byte| !byte.is_ascii_whitespace()) == Some(&b'{'),
            "INVALID_REQUEST"
        );
        let report: Self = serde_json::from_slice(bytes).map_err(|_| anyhow!("INVALID_REQUEST"))?;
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
                && report
                    .requested_effort
                    .as_deref()
                    .is_none_or(gemini::effort)
                && report.observed_effort.as_deref().is_none_or(|effort| {
                    report.outcome == Outcome::Completed && gemini::effort(effort)
                })
                && [report.max_chunk_jump_ratio, report.dup_ngram_ratio]
                    .into_iter()
                    .flatten()
                    .all(|ratio| (0.0..=1.0).contains(&ratio))
                && report
                    .ols_r2
                    .is_none_or(|score| score.is_finite() && score <= 1.0)
                && [report.steady_cps, report.steady_est_tps]
                    .into_iter()
                    .flatten()
                    .all(|speed| speed.is_finite() && speed >= 0.0)
                && (report.outcome != Outcome::Completed || report.completed_fields()),
            "INVALID_REQUEST"
        );
        Ok(report)
    }

    fn completed_fields(&self) -> bool {
        let regression = [
            self.t_10_90_ms.is_some(),
            self.ols_r2.is_some(),
            self.steady_cps.is_some(),
            self.steady_est_tps.is_some(),
        ];
        self.observed_model.is_some()
            && (regression.iter().all(|present| *present)
                || matches!(self.sample_quality, Quality::Bursty | Quality::ShortOutput)
                    && !regression.contains(&true))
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
            && gemini_models_match(&self.requested_model, &probe.requested_model)
            && self
                .requested_effort
                .as_deref()
                .is_none_or(|effort| probe.requested_effort.as_deref() == Some(effort))
            && self.mode == probe.mode
            && self.prompt_profile == probe.prompt_profile
    }

    pub(super) fn rate_limited(&self) -> bool {
        self.skip_or_error_reason == Some(Reason::RateLimited)
    }

    fn consistent_observation(&self) -> bool {
        let chars = self.answer_chars.unwrap_or_default();
        let cjk = self.chars_cjk.unwrap_or_default();
        let ascii = self.chars_ascii.unwrap_or_default();
        let Some(other) = chars
            .checked_sub(cjk)
            .and_then(|rest| rest.checked_sub(ascii))
        else {
            return false;
        };
        let fixed_bytes = u128::from(cjk) * 3 + u128::from(ascii);
        let other_wide = u128::from(other);
        let bytes = u128::from(self.utf8_bytes.unwrap_or_default());
        if !(fixed_bytes + 2 * other_wide..=fixed_bytes + 4 * other_wide).contains(&bytes)
            || self.first_chunk_chars.unwrap_or_default() > chars
            || self.t_req_to_think_ms > self.t_req_to_answer_ms
            || self.t_req_to_answer_ms > self.t_total_ms
            || self.t_10_90_ms > self.t_total_ms
            || !self
                .observed_model
                .as_deref()
                .is_some_and(|observed| gemini_models_match(&self.requested_model, observed))
        {
            return false;
        }
        self.est_tokens == Some(estimate(cjk, ascii, other))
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
        if self.skip_or_error_reason.is_some()
            || !self.consistent_observation()
            || requested_effort
                .is_some_and(|effort| self.observed_effort.as_deref() != Some(effort))
        {
            return Quality::Failed;
        }
        let short_threshold = (u128::from(target_tokens) * 35 / 100).max(200);
        if u128::from(self.est_tokens.unwrap_or_default()) < short_threshold {
            return Quality::ShortOutput;
        }
        if self.ols_r2.unwrap_or_default() < 0.95
            || self.max_chunk_jump_ratio.unwrap_or_default() > 0.30
            || self.chunk_count.unwrap_or_default() < 10
        {
            return Quality::Bursty;
        }
        if self.render_lag_ms.unwrap_or_default() > 1500 {
            return Quality::RenderLagged;
        }
        if self.dup_ngram_ratio.unwrap_or_default() > 0.25 {
            return Quality::LowEntropy;
        }
        let ratio = self.est_tokens.unwrap_or_default() as f64
            / self.answer_chars.unwrap_or_default().max(1) as f64;
        let expected = self.steady_cps.unwrap_or_default() * ratio;
        let tolerance = 0.0005 * (1.0 + ratio) + 1e-9;
        if self.sample_quality == Quality::Ok
            && (self.t_10_90_ms == Some(0)
                || (self.steady_est_tps.unwrap_or_default() - expected).abs() > tolerance
                || self.steady_cps.unwrap_or_default() <= 0.0
                || self.steady_est_tps.unwrap_or_default() <= 0.0)
        {
            return Quality::Failed;
        }
        self.sample_quality
    }

    pub(super) fn metrics(&self, target_tokens: u64, requested_effort: Option<&str>) -> Value {
        json!({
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
        })
    }
}
