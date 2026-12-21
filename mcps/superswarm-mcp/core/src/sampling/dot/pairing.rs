use super::{Kind, Measurement, Quality, Role, metrics::Leg};
use serde_json::{Value, json};

const MIN_DELTA_MS: i128 = 250;

pub(crate) fn pair(first: &Value, second: &Value) -> Value {
    let first_read = decode(first);
    let second_read = decode(second);
    let first_leg = |role| leg(first_read.as_ref(), role);
    let second_leg = |role| {
        if first_read
            .as_ref()
            .is_some_and(|measurement| measurement.spec.sample_kind == Kind::DotProgressDiff)
        {
            None
        } else {
            leg(second_read.as_ref(), role)
        }
    };
    let short = first_leg(Role::Short).or_else(|| second_leg(Role::Short));
    let long = first_leg(Role::Long).or_else(|| second_leg(Role::Long));
    let delta_tokens = difference(
        long.map(|leg| leg.est_tokens),
        short.map(|leg| leg.est_tokens),
    );
    let delta_ms = difference(
        long.and_then(|leg| leg.elapsed_ms),
        short.and_then(|leg| leg.elapsed_ms),
    );

    let mut quality = pair_shape(first, second, first_read.as_ref(), second_read.as_ref());
    if quality == Quality::Ok {
        quality = first_read
            .iter()
            .chain(second_read.iter())
            .map(|measurement| measurement.quality_flag)
            .find(|flag| *flag != Quality::Ok)
            .unwrap_or(Quality::Ok);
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

    json!({
        "sample_kind": first_read.as_ref().map(|measurement| measurement.spec.sample_kind),
        "sample_order": first_read.as_ref().map(|measurement| measurement.spec.sample_order),
        "marginal_tps": marginal_tps,
        "quality_flag": quality,
        "delta_ms": number(delta_ms),
        "delta_tokens": number(delta_tokens),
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
