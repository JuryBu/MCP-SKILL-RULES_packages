mod metrics;
mod pairing;
mod prompt;
mod runtime;

#[cfg(test)]
mod tests;

use anyhow::{Context, Result, ensure};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use metrics::Leg;
pub(crate) use pairing::pair;
#[cfg(test)]
pub(crate) use prompt::prompt;
pub(crate) use prompt::prompt_for_task;
pub(crate) use runtime::observe_runtime;

const READY: &str = "PROBE_READY";
const END_SHORT: &str = "PROBE_END_SHORT";
const END_LONG: &str = "PROBE_END_LONG";
const DONE: &str = "PROBE_DONE";
const SHORT_BYTES: u64 = 512;
const MIN_LONG_BYTES: u64 = 1024;
const MAX_LONG_BYTES: u64 = 20000;
const LEGACY_SUMMARY_LIMIT: usize = 8192;
const SUMMARY_LIMIT: usize = 24 * 1024;
const RESULT_LIMIT: usize = 512 * 1024;

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
enum Kind {
    DotProgressDiff,
    DotResultLong,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
enum Role {
    Single,
    Short,
    Long,
}

impl Role {
    fn tail(self) -> Option<&'static str> {
        match self {
            Self::Short => Some(END_SHORT),
            Self::Long => Some(END_LONG),
            Self::Single => None,
        }
    }

    fn other(self) -> Self {
        match self {
            Self::Short => Self::Long,
            Self::Long => Self::Short,
            Self::Single => Self::Single,
        }
    }
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "UPPERCASE")]
enum Order {
    Sl,
    Ls,
}

impl Order {
    fn first(self) -> Role {
        match self {
            Self::Sl => Role::Short,
            Self::Ls => Role::Long,
        }
    }
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
enum Quality {
    Ok,
    Incomplete,
    MissingReady,
    InvalidReady,
    MissingSample,
    OutOfOrder,
    DuplicateStep,
    MissingTailMarker,
    ShortOutput,
    LowEntropy,
    MissingClock,
    NonTextResult,
    UnexpectedResult,
    Contaminated,
    InvalidPair,
    NonPositiveDeltaTokens,
    NonPositiveDeltaMs,
    DeltaMsTooSmall,
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
enum Tokenizer {
    #[default]
    #[serde(rename = "tok_est_v1")]
    TokEstV1,
    #[serde(rename = "tok_est_v2")]
    TokEstV2,
}

impl Tokenizer {
    fn read(task: &Value) -> Option<Self> {
        match &task["tokenizer_version"] {
            value if value.is_null() || value == "tok_est_v1" => Some(Self::TokEstV1),
            value if value == "tok_est_v2" => Some(Self::TokEstV2),
            _ => None,
        }
    }

    fn is_v1(&self) -> bool {
        *self == Self::TokEstV1
    }
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
struct Spec {
    sample_kind: Kind,
    sample_role: Role,
    sample_order: Order,
    target_tokens: u64,
    #[serde(default, skip_serializing_if = "Tokenizer::is_v1")]
    tokenizer_version: Tokenizer,
}

impl Spec {
    fn parse(
        kind: &str,
        role: &str,
        order: &str,
        target: u64,
        tokenizer_version: Tokenizer,
    ) -> Option<Self> {
        let (sample_kind, sample_role) = match (kind, role) {
            ("dot_progress_diff", "single") => (Kind::DotProgressDiff, Role::Single),
            ("dot_result_long", "short") => (Kind::DotResultLong, Role::Short),
            ("dot_result_long", "long") => (Kind::DotResultLong, Role::Long),
            _ => return None,
        };
        let sample_order = match order {
            "SL" => Order::Sl,
            "LS" => Order::Ls,
            _ => return None,
        };
        let valid_target = match (sample_kind, tokenizer_version) {
            (Kind::DotProgressDiff, Tokenizer::TokEstV2) => {
                (MIN_LONG_BYTES..=MAX_LONG_BYTES).contains(&target)
            }
            (Kind::DotProgressDiff, Tokenizer::TokEstV1) => {
                (1..=(LEGACY_SUMMARY_LIMIT - END_LONG.len() - 1) as u64).contains(&target)
            }
            (Kind::DotResultLong, _) => target > 0,
        };
        if !valid_target {
            return None;
        }
        Some(Self {
            sample_kind,
            sample_role,
            sample_order,
            target_tokens: target,
            tokenizer_version,
        })
    }

    fn read(task: &Value) -> Option<Self> {
        Self::parse(
            task["sample_kind"].as_str()?,
            task["sample_role"].as_str()?,
            task["sample_order"].as_str()?,
            task["target_tokens"].as_u64()?,
            Tokenizer::read(task)?,
        )
    }

    fn summary_limit(self) -> usize {
        if self.tokenizer_version == Tokenizer::TokEstV2 {
            SUMMARY_LIMIT
        } else {
            LEGACY_SUMMARY_LIMIT
        }
    }

    fn targets(self, role: Role) -> (Option<u64>, Option<u64>) {
        match (self.sample_kind, role) {
            (Kind::DotProgressDiff, Role::Short) => (None, Some(SHORT_BYTES)),
            (Kind::DotProgressDiff, Role::Long) => (None, Some(self.target_tokens)),
            _ => (Some(self.target_tokens), None),
        }
    }
}

#[derive(Deserialize, Serialize)]
struct Measurement {
    #[serde(flatten)]
    spec: Spec,
    ready: bool,
    terminal: bool,
    protocol_flag: Quality,
    quality_flag: Quality,
    short: Option<Leg>,
    long: Option<Leg>,
}

impl Measurement {
    fn new(spec: Spec) -> Self {
        Self {
            spec,
            ready: false,
            terminal: false,
            protocol_flag: Quality::Ok,
            quality_flag: Quality::Incomplete,
            short: None,
            long: None,
        }
    }

    fn reject(&mut self, flag: Quality) {
        if self.protocol_flag == Quality::Ok {
            self.protocol_flag = flag;
        }
    }

    fn first_quality_issue(&self) -> Quality {
        if self.protocol_flag != Quality::Ok {
            return self.protocol_flag;
        }
        for leg in [&self.short, &self.long].into_iter().flatten() {
            if leg.quality_flag != Quality::Ok {
                return leg.quality_flag;
            }
        }
        if self.terminal {
            Quality::Ok
        } else {
            Quality::Incomplete
        }
    }

    fn leg_mut(&mut self, role: Role) -> Result<&mut Option<Leg>> {
        match role {
            Role::Short => Ok(&mut self.short),
            Role::Long => Ok(&mut self.long),
            Role::Single => anyhow::bail!("INVALID_ARGUMENT sample_role"),
        }
    }

    fn next_progress_role(&self) -> Option<Role> {
        match (&self.short, &self.long) {
            (None, None) => Some(self.spec.sample_order.first()),
            (None, Some(_)) => Some(Role::Short),
            (Some(_), None) => Some(Role::Long),
            (Some(_), Some(_)) => None,
        }
    }

    fn record_leg(&mut self, role: Role, payload: &str, elapsed_ms: Option<u64>) -> Result<()> {
        let (target_tokens, target_utf8_bytes) = self.spec.targets(role);
        let tokenizer_version = self.spec.tokenizer_version;
        let slot = self.leg_mut(role)?;
        if slot.is_some() {
            self.reject(Quality::DuplicateStep);
        } else {
            *slot = Some(Leg::measure(
                role,
                payload,
                elapsed_ms,
                target_tokens,
                target_utf8_bytes,
                tokenizer_version,
            )?);
        }
        Ok(())
    }

    fn progress(
        &mut self,
        summary: &str,
        percent: Option<u64>,
        elapsed_ms: Option<u64>,
    ) -> Result<()> {
        if summary == READY {
            if self.ready {
                self.reject(Quality::DuplicateStep);
            } else if percent != Some(5) {
                self.reject(Quality::InvalidReady);
            } else {
                self.ready = true;
            }
            return Ok(());
        }
        if !self.ready {
            self.reject(Quality::MissingReady);
        } else if self.spec.sample_kind != Kind::DotProgressDiff {
            self.reject(Quality::OutOfOrder);
        } else if let Some(expected) = self.next_progress_role() {
            let actual = if let Some((_, role)) = metrics::tail(summary) {
                role
            } else {
                self.reject(Quality::MissingTailMarker);
                expected
            };
            let expected_percent = if self.short.is_none() && self.long.is_none() {
                35
            } else {
                85
            };
            if self.leg_mut(actual)?.is_none()
                && (actual != expected || percent != Some(expected_percent))
            {
                self.reject(Quality::OutOfOrder);
            }
            self.record_leg(actual, summary, elapsed_ms)?;
        } else {
            self.reject(Quality::DuplicateStep);
        }
        Ok(())
    }

    fn complete(&mut self, result: &Value, elapsed_ms: Option<u64>) -> Result<()> {
        if !self.ready {
            self.reject(Quality::MissingReady);
        }
        match (self.spec.sample_kind, result.as_str()) {
            (_, None) => self.reject(Quality::NonTextResult),
            (Kind::DotResultLong, Some(payload)) => {
                if metrics::tail(payload).is_some_and(|(_, role)| role != self.spec.sample_role) {
                    self.reject(Quality::OutOfOrder);
                }
                self.record_leg(self.spec.sample_role, payload, elapsed_ms)?;
            }
            (Kind::DotProgressDiff, Some(payload)) => {
                if self.short.is_none() || self.long.is_none() {
                    self.reject(Quality::MissingSample);
                }
                if payload != DONE {
                    self.reject(Quality::UnexpectedResult);
                }
            }
        }
        self.terminal = true;
        Ok(())
    }
}

pub(crate) fn step(
    task: &mut Value,
    name: &str,
    args: &Value,
    elapsed_ms: Option<u64>,
) -> Result<()> {
    ensure!(args.is_object(), "INVALID_ARGUMENT args");
    let spec = Spec::read(task).context("INVALID_ARGUMENT dot measurement spec")?;
    let progress = match name {
        "report_progress" => {
            let summary = args["summary"]
                .as_str()
                .context("INVALID_ARGUMENT summary")?;
            ensure!(
                !summary.trim().is_empty() && summary.len() <= spec.summary_limit(),
                "INVALID_ARGUMENT summary"
            );
            let percent = args
                .get("percent")
                .map(|value| {
                    value
                        .as_u64()
                        .filter(|number| *number <= 100)
                        .context("INVALID_ARGUMENT percent")
                })
                .transpose()?;
            Some((summary, percent))
        }
        "complete_task" => {
            ensure!(!args["result"].is_null(), "INVALID_ARGUMENT result");
            ensure!(
                args["result"]
                    .as_str()
                    .is_none_or(|result| result.len() <= RESULT_LIMIT),
                "INVALID_ARGUMENT result"
            );
            for key in ["expected_artifacts", "inline_artifacts"] {
                ensure!(
                    args.get(key).is_none_or(Value::is_array),
                    "INVALID_ARGUMENT {key}"
                );
            }
            None
        }
        _ => anyhow::bail!("INVALID_ARGUMENT dot measurement tool"),
    };
    let mut measurement = if task["measurement"].is_null() {
        Measurement::new(spec)
    } else {
        let prior: Measurement = serde_json::from_value(task["measurement"].clone())
            .ok()
            .context("INVALID_ARGUMENT dot measurement state")?;
        ensure!(
            prior.spec == spec,
            "INVALID_ARGUMENT dot measurement spec changed"
        );
        prior
    };
    if task["retry_count"].as_u64().unwrap_or_default() > 0
        || task["lease_generation"].as_u64().unwrap_or_default() > 1
        || has_entries(task, "manifest")
        || has_entries(args, "expected_artifacts")
        || has_entries(args, "inline_artifacts")
    {
        measurement.reject(Quality::Contaminated);
    }
    if measurement.terminal {
        measurement.reject(Quality::DuplicateStep);
    } else if let Some((summary, percent)) = progress {
        measurement.progress(summary, percent, elapsed_ms)?;
    } else {
        measurement.complete(&args["result"], elapsed_ms)?;
    }
    measurement.quality_flag = measurement.first_quality_issue();
    task["measurement"] = serde_json::to_value(measurement)?;
    Ok(())
}

fn has_entries(value: &Value, key: &str) -> bool {
    value[key]
        .as_array()
        .is_some_and(|entries| !entries.is_empty())
}
