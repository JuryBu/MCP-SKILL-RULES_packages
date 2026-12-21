use super::{Kind, Measurement, Quality, Role, metrics::Leg};
use serde_json::{Value, json};

const MIN_DELTA_MS: i128 = 250;

pub(crate) fn pair(first: &Value, second: &Value) -> Value {
    let first_read = decode(first);
    let second_read = decode(second);
    let first_leg = |role| leg(first_read.as_ref(), role);
    let second_leg = |role| leg(second_read.as_ref(), role);
    let short = first_leg(Role::Short).or_else(|| second_leg(Role::Short));
    let long = first_leg(Role::Long).or_else(|| second_leg(Role::Long));
    let compatible = first_read.as_ref().is_some_and(|initial| {
        same_tokenizer(initial)
            && if second.is_null() {
                true
            } else {
                second_read.as_ref().is_some_and(|next| {
                    initial.spec.sample_kind == Kind::DotResultLong
                        && next.spec.sample_kind == initial.spec.sample_kind
                        && next.spec.tokenizer_version == initial.spec.tokenizer_version
                        && same_tokenizer(next)
                })
            }
    });
    let (delta_tokens, delta_ms, delta_chars) = if compatible {
        (
            difference(
                long.map(|leg| leg.est_tokens),
                short.map(|leg| leg.est_tokens),
            ),
            difference(
                long.and_then(|leg| leg.elapsed_ms),
                short.and_then(|leg| leg.elapsed_ms),
            ),
            difference(long.map(Leg::chars), short.map(Leg::chars)),
        )
    } else {
        (None, None, None)
    };
    let mut quality = if first_read.is_some() && !compatible {
        Quality::InvalidPair
    } else {
        pair_shape(first, second, first_read.as_ref(), second_read.as_ref())
    };
    if quality == Quality::Ok {
        quality = first_read
            .iter()
            .chain(second_read.iter())
            .map(|measurement| measurement.quality_flag)
            .find(|flag| *flag != Quality::Ok)
            .unwrap_or(Quality::Ok);
    }
    if quality == Quality::Ok
        && [short, long]
            .into_iter()
            .flatten()
            .any(|leg| leg.elapsed_ms == Some(0))
    {
        quality = Quality::MissingClock;
    }
    if quality == Quality::Ok {
        quality = match (delta_tokens, delta_ms) {
            (None, _) => Quality::MissingSample,
            (Some(tokens), _) if tokens <= 0 => Quality::NonPositiveDeltaTokens,
            (_, None) => Quality::MissingClock,
            (_, Some(elapsed)) if elapsed <= 0 => Quality::NonPositiveDeltaMs,
            (_, Some(elapsed)) if elapsed < MIN_DELTA_MS => Quality::DeltaMsTooSmall,
            _ => Quality::Ok,
        };
    }
    let marginal_tps = match (quality, delta_tokens, delta_ms) {
        (Quality::Ok, Some(tokens), Some(elapsed)) => Some(1000.0 * tokens as f64 / elapsed as f64),
        _ => None,
    };
    let marginal_cps = match (quality, delta_chars, delta_ms) {
        (Quality::Ok, Some(chars), Some(elapsed)) if chars > 0 => {
            Some(1000.0 * chars as f64 / elapsed as f64)
        }
        _ => None,
    };
    let tokenizer_version = first_read
        .as_ref()
        .filter(|_| compatible)
        .map(|measurement| measurement.spec.tokenizer_version);

    json!({
        "sample_kind": first_read.as_ref().map(|measurement| measurement.spec.sample_kind),
        "sample_order": first_read.as_ref().map(|measurement| measurement.spec.sample_order),
        "tokenizer_version": tokenizer_version,
        "marginal_tps": marginal_tps,
        "marginal_cps": marginal_cps,
        "quality_flag": quality,
        "delta_ms": number(delta_ms),
        "delta_tokens": number(delta_tokens),
        "delta_chars": number(delta_chars),
        "short": short,
        "long": long,
        "ttft_ms": Value::Null,
        "ttft_reason": "not_observable",
        "quality_evidence": {
            "first": first_read.as_ref().map(evidence),
            "second": second_read.as_ref().map(evidence)
        }
    })
}

fn same_tokenizer(measurement: &Measurement) -> bool {
    [&measurement.short, &measurement.long]
        .into_iter()
        .flatten()
        .all(|leg| leg.tokenizer_version == measurement.spec.tokenizer_version)
}

fn decode(value: &Value) -> Option<Measurement> {
    if value.is_null() {
        None
    } else {
        serde_json::from_value(value.clone()).ok()
    }
}

fn leg(measurement: Option<&Measurement>, role: Role) -> Option<&Leg> {
    let measurement = measurement?;
    match role {
        Role::Short => measurement.short.as_ref(),
        Role::Long => measurement.long.as_ref(),
        Role::Single => None,
    }
}

fn pair_shape(
    first_value: &Value,
    second_value: &Value,
    first: Option<&Measurement>,
    second: Option<&Measurement>,
) -> Quality {
    let Some(first) = first else {
        return if first_value.is_null() {
            Quality::Incomplete
        } else {
            Quality::InvalidPair
        };
    };
    match first.spec.sample_kind {
        Kind::DotProgressDiff => {
            if !second_value.is_null() || first.spec.sample_role != Role::Single {
                return Quality::InvalidPair;
            }
        }
        Kind::DotResultLong => {
            let Some(second) = second else {
                return if second_value.is_null() {
                    Quality::Incomplete
                } else {
                    Quality::InvalidPair
                };
            };
            if first.spec.sample_role == Role::Single
                || second.spec.sample_role == Role::Single
                || second.spec.sample_kind != first.spec.sample_kind
                || second.spec.sample_order != first.spec.sample_order
            {
                return Quality::InvalidPair;
            }
            let initial = first.spec.sample_order.first();
            if first.spec.sample_role != initial || second.spec.sample_role != initial.other() {
                return Quality::OutOfOrder;
            }
        }
    }
    if first.terminal && second.is_none_or(|measurement| measurement.terminal) {
        Quality::Ok
    } else {
        Quality::Incomplete
    }
}

fn evidence(measurement: &Measurement) -> Value {
    json!({
        "sample_role": measurement.spec.sample_role,
        "tokenizer_version": measurement.spec.tokenizer_version,
        "ready": measurement.ready,
        "terminal": measurement.terminal,
        "quality_flag": measurement.quality_flag,
        "protocol_flag": measurement.protocol_flag
    })
}

fn difference(long: Option<u64>, short: Option<u64>) -> Option<i128> {
    Some(i128::from(long?) - i128::from(short?))
}

fn number(value: Option<i128>) -> Value {
    let Some(value) = value else {
        return Value::Null;
    };
    if let Ok(signed) = i64::try_from(value) {
        Value::from(signed)
    } else if let Ok(unsigned) = u64::try_from(value) {
        Value::from(unsigned)
    } else {
        Value::from(value as f64)
    }
}
