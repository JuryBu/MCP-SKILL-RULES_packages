use std::collections::BTreeMap;

use regex::{Regex, RegexBuilder};
use serde_json::{json, Map, Number, Value};
use sha2::{Digest, Sha256};

use super::errors::EngineError;
use crate::serve::store::{identity_key, StoreIdentity};

const MAX_TOPIC_PATTERNS: usize = 32;
const MAX_TOPIC_CHARS: usize = 256;
const MAX_TOPIC_BYTES: usize = 512;
const MAX_CONDITIONS: usize = 32;
const MAX_FIELD_BYTES: usize = 256;
const MAX_FIELD_DEPTH: usize = 16;
const MAX_LIST_VALUES: usize = 128;
const MAX_VALUE_BYTES: usize = 1024;
const MAX_AUTHOR_ENTRIES: usize = 64;
const MAX_AUTHOR_BYTES: usize = 256;
const MAX_REGEX_BYTES: usize = 128;
const MAX_REGEX_TEXT_CHARS: usize = 2048;
const MAX_REGEX_REPETITIONS: usize = 3;
const MAX_REGEX_REPEAT_BOUND: usize = 100;
const REGEX_MEMORY_LIMIT: usize = 256 * 1024;
const MAX_RUNS: usize = 32;
const MAX_RUN_KEY_CHARS: usize = 64;
const MAX_RUN_KEY_BYTES: usize = 128;
const MAX_STEP_INDEX: i64 = 9_007_199_254_740_991;
const STEP_EPSILON: f64 = 1e-9;
const EXISTS_DEFAULT: Value = Value::Bool(true);

#[derive(Debug, Clone, Copy)]
pub struct EventMatchInput<'a> {
    pub topic: &'a str,
    pub payload: &'a Value,
    pub author: Option<&'a str>,
    pub emitter: Option<&'a str>,
    pub title: Option<&'a str>,
    pub summary: Option<&'a str>,
    pub external_event_id: Option<&'a str>,
}

impl<'a> EventMatchInput<'a> {
    pub fn new(topic: &'a str, payload: &'a Value) -> Self {
        Self {
            topic,
            payload,
            author: None,
            emitter: None,
            title: None,
            summary: None,
            external_event_id: None,
        }
    }
}

#[derive(Debug, PartialEq)]
pub struct EventMatchResult {
    pub matched: bool,
    pub next_state: Value,
}

pub fn validate_match_rule(rule: &Value) -> Result<Value, EngineError> {
    Ok(MatchRule::parse(rule)?.normalized())
}

pub fn match_topic_pattern(pattern: &str, topic: &str) -> bool {
    topic_matches(pattern, topic, false)
}

pub fn diagnose_topic_near_miss(pattern: &str, topic: &str) -> Option<String> {
    (!topic_matches(pattern, topic, false) && topic_matches(pattern, topic, true)).then(|| {
        "主题模式中的「*」只匹配一个非空段；若要匹配零到多段，把需要跨段的独立「*」改成「**」。"
            .to_owned()
    })
}

pub fn evaluate_match(
    rule: &Value,
    event: &EventMatchInput<'_>,
    runtime_state: &Value,
) -> Result<EventMatchResult, EngineError> {
    let rule = MatchRule::parse(rule)?;
    let mut next_state = runtime_state.as_object().cloned().unwrap_or_default();
    let matched = !rule.ignores(event)
        && rule
            .topics
            .as_ref()
            .is_none_or(|topics| topics.matches(event.topic))
        && rule
            .conditions
            .as_ref()
            .is_none_or(|conditions| conditions.iter().all(|condition| condition.matches(event)))
        && rule
            .threshold
            .as_ref()
            .is_none_or(|threshold| threshold.evaluate(event, &mut next_state));

    Ok(EventMatchResult {
        matched,
        next_state: Value::Object(next_state),
    })
}

pub fn matches_allowed_emitters(
    allowed: Option<&Value>,
    caller: Option<&StoreIdentity>,
    author: Option<&str>,
) -> bool {
    let Some(allowed) = allowed else {
        return true;
    };
    let Some(entries) = allowed.as_array().filter(|entries| {
        !entries.is_empty()
            && entries.len() <= MAX_AUTHOR_ENTRIES
            && entries
                .iter()
                .all(|entry| bounded_text(entry, MAX_AUTHOR_BYTES).is_some())
    }) else {
        return false;
    };

    let candidates = match caller {
        Some(caller) => {
            let host = caller.host.trim();
            let conversation = caller.conversation_id.trim();
            if host.is_empty() || conversation.is_empty() {
                return false;
            }
            let mut candidates = vec![
                format!("{host}:{conversation}").to_lowercase(),
                format!("{host}:*").to_lowercase(),
            ];
            if let Ok(key) = identity_key(caller) {
                candidates.push(key.to_lowercase());
            }
            candidates
        }
        None => match author.map(str::trim).filter(|author| author.contains(':')) {
            Some(author) => vec![author.to_lowercase()],
            None => return false,
        },
    };

    entries.iter().filter_map(Value::as_str).any(|entry| {
        let normalized = entry.trim().to_lowercase();
        candidates.contains(&normalized)
    })
}

fn has_control(text: &str) -> bool {
    text.bytes().any(|byte| byte.is_ascii_control())
}

fn bounded_text(value: &Value, max_bytes: usize) -> Option<&str> {
    let original = value.as_str()?;
    let trimmed = original.trim();
    (!trimmed.is_empty() && original.len() <= max_bytes && !has_control(original)).then_some(trimmed)
}

fn topic_separator(pattern: &str) -> fn(char) -> bool {
    match (pattern.contains('.'), pattern.contains('/')) {
        (true, false) => |character| character == '.',
        (false, true) => |character| character == '/',
        _ => |character| matches!(character, '.' | '/'),
    }
}

fn topic_matches(pattern: &str, topic: &str, promote_stars: bool) -> bool {
    let pattern = pattern.trim();
    let topic = topic.trim();
    if pattern.is_empty()
        || topic.is_empty()
        || pattern.len() > MAX_TOPIC_BYTES
        || pattern.chars().count() > MAX_TOPIC_CHARS
        || topic.len() > MAX_TOPIC_BYTES
        || topic.chars().count() > MAX_TOPIC_CHARS
        || has_control(pattern)
        || has_control(topic)
    {
        return false;
    }

    let separator = topic_separator(pattern);
    let topic_segments: Vec<_> = topic.split(separator).collect();
    let mut previous = vec![false; topic_segments.len() + 1];
    let mut current = previous.clone();
    previous[0] = true;
    for segment in pattern.split(separator) {
        let globstar = segment == "**" || (promote_stars && segment == "*");
        current[0] = globstar && previous[0];
        for (index, topic_segment) in topic_segments.iter().enumerate() {
            current[index + 1] = if globstar {
                previous[index + 1] || current[index]
            } else {
                previous[index] && match_segment(segment, topic_segment)
            };
        }
        std::mem::swap(&mut previous, &mut current);
    }
    previous[topic_segments.len()]
}

fn match_segment(pattern: &str, topic: &str) -> bool {
    if pattern == "*" {
        return !topic.is_empty();
    }
    if !pattern.contains('*') {
        return pattern == topic;
    }
    let pattern = pattern.as_bytes();
    let topic = topic.as_bytes();
    let mut pattern_index = 0;
    let mut topic_index = 0;
    let mut last_star = None;
    while let Some(&byte) = topic.get(topic_index) {
        match pattern.get(pattern_index) {
            Some(b'*') => {
                last_star = Some((pattern_index, topic_index));
                pattern_index += 1;
            }
            Some(literal) if *literal == byte => {
                pattern_index += 1;
                topic_index += 1;
            }
            _ => match last_star {
                Some((star_index, consumed)) => {
                    pattern_index = star_index + 1;
                    topic_index = consumed + 1;
                    last_star = Some((star_index, topic_index));
                }
                None => return false,
            },
        }
    }
    pattern[pattern_index..].iter().all(|byte| *byte == b'*')
}

fn rule_error(field: &str, reason: &str, cause: &str, fix: &str) -> EngineError {
    EngineError::invalid_input(format!("{field}：{cause}"))
        .with_details(json!({"rule_code": reason, "field": field}))
        .with_next_step(fix)
}

fn checked_object<'value>(
    value: &'value Value,
    field: &str,
    keys: &[&str],
    fix: &str,
) -> Result<&'value Map<String, Value>, EngineError> {
    let object = value
        .as_object()
        .ok_or_else(|| rule_error(field, "match_expected_object", "需要一个 JSON 对象。", fix))?;
    if object.keys().any(|key| !keys.contains(&key.as_str())) {
        return Err(rule_error(
            field,
            "match_unknown_key",
            "含有不支持的字段。",
            fix,
        ));
    }
    Ok(object)
}

fn checked_topic<'value>(value: &'value Value, field: &str) -> Result<&'value str, EngineError> {
    bounded_text(value, MAX_TOPIC_BYTES)
        .filter(|trimmed| trimmed.chars().count() <= MAX_TOPIC_CHARS)
        .ok_or_else(|| {
            rule_error(
                field,
                "match_bad_topic",
                "主题模式为空、过长或含控制字符。",
                "请使用不超过 256 字符（≤512 字节）的主题模式；「*」匹配一段，「**」可跨段。",
            )
        })
}

fn checked_path<'value>(
    value: Option<&'value Value>,
    field: &str,
) -> Result<&'value str, EngineError> {
    let invalid = || {
        rule_error(
            field,
            "match_bad_field",
            "字段路径为空、过长、含空段或使用保留段。",
            "请用点号分隔不超过 16 段的字段名，例如 payload.status；不要使用原型属性名。",
        )
    };
    let path = value
        .and_then(|value| bounded_text(value, MAX_FIELD_BYTES))
        .ok_or_else(invalid)?;
    if path.split('.').count() > MAX_FIELD_DEPTH
        || path.split('.').any(|segment| {
            segment.is_empty() || matches!(segment, "__proto__" | "constructor" | "prototype")
        })
    {
        return Err(invalid());
    }
    Ok(path)
}

enum Topics<'rule> {
    Single(&'rule str),
    Multiple(Vec<&'rule str>),
}

impl Topics<'_> {
    fn matches(&self, topic: &str) -> bool {
        match self {
            Self::Single(pattern) => match_topic_pattern(pattern, topic),
            Self::Multiple(patterns) => patterns
                .iter()
                .any(|pattern| match_topic_pattern(pattern, topic)),
        }
    }

    fn normalized(&self) -> Value {
        match self {
            Self::Single(pattern) => json!(pattern),
            Self::Multiple(patterns) => json!(patterns),
        }
    }
}

#[derive(Default)]
struct MatchRule<'rule> {
    topics: Option<Topics<'rule>>,
    conditions: Option<Vec<Condition<'rule>>>,
    threshold: Option<Threshold<'rule>>,
    ignored_authors: Option<Vec<&'rule str>>,
    ignored_by_topic: Option<BTreeMap<&'rule str, Vec<&'rule str>>>,
}

impl<'rule> MatchRule<'rule> {
    fn parse(value: &'rule Value) -> Result<Self, EngineError> {
        if value.is_null() {
            return Ok(Self::default());
        }
        let object = checked_object(
            value,
            "match",
            &[
                "topic",
                "conditions",
                "threshold",
                "ignore_authors",
                "ignore_authors_by_topic",
            ],
            "请只使用 topic、conditions、threshold、ignore_authors、ignore_authors_by_topic。",
        )?;
        let topics = object
            .get("topic")
            .map(|value| match value.as_array() {
                None => checked_topic(value, "match.topic").map(Topics::Single),
                Some(entries) if (1..=MAX_TOPIC_PATTERNS).contains(&entries.len()) => entries
                    .iter()
                    .enumerate()
                    .map(|(index, entry)| checked_topic(entry, &format!("match.topic[{index}]")))
                    .collect::<Result<Vec<_>, _>>()
                    .map(Topics::Multiple),
                Some(_) => Err(rule_error(
                    "match.topic",
                    "match_bad_topic",
                    "主题模式列表为空或过长。",
                    "请填写一个主题模式，或填写 1 至 32 个主题模式的数组。",
                )),
            })
            .transpose()?;
        let conditions = object
            .get("conditions")
            .map(|value| {
                let entries = value
                    .as_array()
                    .filter(|entries| entries.len() <= MAX_CONDITIONS)
                    .ok_or_else(|| {
                        rule_error(
                            "match.conditions",
                            "match_bad_conditions",
                            "需要一个不超过 32 条的条件数组。",
                            "每条条件请用包含 field、op、value 的对象；exists 可省略 value。",
                        )
                    })?;
                entries
                    .iter()
                    .enumerate()
                    .map(|(index, entry)| Condition::parse(entry, index))
                    .collect::<Result<Vec<_>, _>>()
            })
            .transpose()?;
        let threshold = object.get("threshold").map(Threshold::parse).transpose()?;
        let ignored_authors = object
            .get("ignore_authors")
            .map(|value| checked_authors(value, "match.ignore_authors"))
            .transpose()?;
        let ignored_by_topic = object
            .get("ignore_authors_by_topic")
            .map(checked_topic_authors)
            .transpose()?;
        Ok(Self {
            topics,
            conditions,
            threshold,
            ignored_authors,
            ignored_by_topic,
        })
    }

    fn normalized(&self) -> Value {
        let mut normalized = Map::new();
        if let Some(topics) = &self.topics {
            normalized.insert("topic".into(), topics.normalized());
        }
        if let Some(conditions) = &self.conditions {
            normalized.insert(
                "conditions".into(),
                Value::Array(conditions.iter().map(Condition::normalized).collect()),
            );
        }
        if let Some(threshold) = &self.threshold {
            normalized.insert("threshold".into(), threshold.normalized());
        }
        if let Some(authors) = &self.ignored_authors {
            normalized.insert("ignore_authors".into(), json!(authors));
        }
        if let Some(authors) = &self.ignored_by_topic {
            normalized.insert("ignore_authors_by_topic".into(), json!(authors));
        }
        Value::Object(normalized)
    }

    fn ignores(&self, event: &EventMatchInput<'_>) -> bool {
        let Some(author) = event
            .author
            .or(event.emitter)
            .or_else(|| event.payload.get("author").and_then(Value::as_str))
            .map(str::trim)
            .filter(|author| !author.is_empty())
        else {
            return false;
        };
        if self.ignored_authors.is_none() && self.ignored_by_topic.is_none() {
            return false;
        }
        let author = author.to_lowercase();
        let listed = |entries: &[&str]| entries.iter().any(|entry| entry.to_lowercase() == author);
        self.ignored_authors
            .as_ref()
            .is_some_and(|entries| listed(entries))
            || self.ignored_by_topic.as_ref().is_some_and(|rules| {
                rules.iter().any(|(pattern, entries)| {
                    match_topic_pattern(pattern, event.topic) && listed(entries)
                })
            })
    }
}

fn checked_authors<'value>(
    value: &'value Value,
    field: &str,
) -> Result<Vec<&'value str>, EngineError> {
    let invalid = |position: &str| {
        rule_error(
            position,
            "match_bad_authors",
            "忽略作者需要一个字符串数组，且每项必须是非空的作者名。",
            "请填写最多 64 项，每项不超过 256 字节，不要填空值或控制字符。",
        )
    };
    let entries = value
        .as_array()
        .filter(|entries| entries.len() <= MAX_AUTHOR_ENTRIES)
        .ok_or_else(|| invalid(field))?;
    entries
        .iter()
        .enumerate()
        .map(|(index, entry)| {
            bounded_text(entry, MAX_AUTHOR_BYTES)
                .ok_or_else(|| invalid(&format!("{field}[{index}]")))
        })
        .collect()
}

fn checked_topic_authors(value: &Value) -> Result<BTreeMap<&str, Vec<&str>>, EngineError> {
    let field = "match.ignore_authors_by_topic";
    let entries = value
        .as_object()
        .filter(|entries| entries.len() <= MAX_TOPIC_PATTERNS)
        .ok_or_else(|| {
            rule_error(
                field,
                "match_bad_topic_authors",
                "需要以主题模式为键、作者数组为值的对象。",
                "请输入最多 32 个主题模式，每个模式使用一个作者字符串数组。",
            )
        })?;
    let mut normalized = BTreeMap::new();
    for (index, (pattern, authors)) in entries.iter().enumerate() {
        let position = format!("{field}[第 {} 项]", index + 1);
        if pattern.trim().is_empty()
            || pattern.len() > MAX_TOPIC_BYTES
            || pattern.trim().chars().count() > MAX_TOPIC_CHARS
            || has_control(pattern.trim())
        {
            return Err(rule_error(
                &position,
                "match_bad_topic",
                "主题模式键为空、过长或含控制字符。",
                "请使用不超过 256 字符（≤512 字节）的非空主题模式作为键。",
            ));
        }
        if normalized
            .insert(pattern.trim(), checked_authors(authors, &position)?)
            .is_some()
        {
            return Err(rule_error(
                &position,
                "match_duplicate_topic",
                "去掉首尾空白后与另一主题模式重复。",
                "请把相同主题模式的作者合并为一个数组。",
            ));
        }
    }
    Ok(normalized)
}

#[derive(Clone, Copy)]
enum FieldValue<'value> {
    Json(&'value Value),
    Text(&'value str),
}

impl<'value> FieldValue<'value> {
    fn as_str(self) -> Option<&'value str> {
        match self {
            Self::Json(value) => value.as_str(),
            Self::Text(text) => Some(text),
        }
    }

    fn as_number(self) -> Option<f64> {
        match self {
            Self::Json(value) => finite_number(value),
            Self::Text(_) => None,
        }
    }

    fn is_present(self) -> bool {
        !matches!(self, Self::Json(Value::Null))
    }

    fn equals(self, expected: &Value) -> bool {
        match self {
            Self::Json(value) => scalar_equal(value, expected),
            Self::Text(text) => expected.as_str() == Some(text),
        }
    }
}

fn read_path<'payload>(root: &'payload Value, path: &str) -> Option<&'payload Value> {
    let mut current = root;
    for segment in path.split('.') {
        current = match current {
            Value::Object(object) => object.get(segment)?,
            Value::Array(array) => {
                if !(segment.bytes().all(|byte| byte.is_ascii_digit())
                    && (segment == "0" || !segment.starts_with('0')))
                {
                    return None;
                }
                array.get(segment.parse::<usize>().ok()?)?
            }
            _ => return None,
        };
    }
    Some(current)
}

fn field_value<'value>(event: &EventMatchInput<'value>, path: &str) -> Option<FieldValue<'value>> {
    if let Some(path) = path.strip_prefix("payload.") {
        return read_path(event.payload, path).map(FieldValue::Json);
    }
    match path {
        "payload" => return Some(FieldValue::Json(event.payload)),
        "author" => return event.author.map(FieldValue::Text),
        "emitter" => return event.emitter.map(FieldValue::Text),
        _ if path.starts_with("author.") || path.starts_with("emitter.") => return None,
        _ => {}
    }
    if let Some(value) = read_path(event.payload, path) {
        return Some(FieldValue::Json(value));
    }
    match path {
        "topic" => Some(event.topic),
        "title" => event.title,
        "summary" => event.summary,
        "external_event_id" => event.external_event_id,
        _ => None,
    }
    .map(FieldValue::Text)
}

fn finite_number(value: &Value) -> Option<f64> {
    value.as_f64().filter(|number| number.is_finite())
}

fn scalar(value: &Value) -> bool {
    match value {
        Value::Null | Value::Bool(_) => true,
        Value::Number(_) => finite_number(value).is_some(),
        Value::String(text) => text.len() <= MAX_VALUE_BYTES,
        _ => false,
    }
}

fn integer(number: &Number) -> Option<i128> {
    number
        .as_i64()
        .map(i128::from)
        .or_else(|| number.as_u64().map(i128::from))
}

fn integral_float_equals(number: &Number, integer: i128) -> bool {
    number
        .as_f64()
        .is_some_and(|number| number.fract() == 0.0 && number as i128 == integer)
}

fn scalar_equal(left: &Value, right: &Value) -> bool {
    if left == right {
        return true;
    }
    match (left, right) {
        (Value::Number(left), Value::Number(right)) => match (integer(left), integer(right)) {
            (Some(exact), None) => integral_float_equals(right, exact),
            (None, Some(exact)) => integral_float_equals(left, exact),
            _ => false,
        },
        _ => false,
    }
}

fn number_compare(actual: f64, operator: &str, expected: f64) -> bool {
    match operator {
        "gt" => actual > expected,
        "gte" => actual >= expected,
        "lt" => actual < expected,
        "lte" => actual <= expected,
        _ => false,
    }
}

struct Condition<'rule> {
    field: &'rule str,
    operator: &'rule str,
    expected: &'rule Value,
    regex: Option<Regex>,
}

impl<'rule> Condition<'rule> {
    fn parse(value: &'rule Value, index: usize) -> Result<Self, EngineError> {
        let label = format!("match.conditions[{index}]");
        let object = checked_object(
            value,
            &label,
            &["field", "op", "value"],
            "请只填写 field、op 和 value；exists 可以省略 value。",
        )?;
        let field = checked_path(object.get("field"), &format!("{label}.field"))?;
        let operator = object
            .get("op")
            .and_then(Value::as_str)
            .filter(|operator| {
                matches!(
                    *operator,
                    "eq" | "ne"
                        | "in"
                        | "not_in"
                        | "contains"
                        | "starts_with"
                        | "gt"
                        | "gte"
                        | "lt"
                        | "lte"
                        | "exists"
                        | "regex"
                )
            })
            .ok_or_else(|| {
                rule_error(
                    &format!("{label}.op"),
                    "match_unknown_op",
                    "缺少或使用了不支持的操作符。",
                    "请选择 eq、ne、in、not_in、contains、starts_with、gt、gte、lt、lte、exists 或 regex。",
                )
            })?;

        let value_label = format!("{label}.value");
        let invalid = |fix: &str| {
            rule_error(
                &value_label,
                "match_bad_value",
                "该值的类型或范围不符合操作符要求。",
                fix,
            )
        };
        let expected = object
            .get("value")
            .or_else(|| (operator == "exists").then_some(&EXISTS_DEFAULT))
            .ok_or_else(|| invalid("请按操作符补填 value；仅 exists 可以省略此项。"))?;
        let regex = match operator {
            "exists" if !expected.is_boolean() => {
                return Err(invalid(
                    "请填写 true 或 false，或省略 value 以判断字段存在。",
                ));
            }
            "eq" | "ne" if !scalar(expected) => {
                return Err(invalid(
                    "请填写 null、布尔值、有限数字或不超过 1024 字节的字符串。",
                ));
            }
            "in" | "not_in"
                if !expected.as_array().is_some_and(|entries| {
                    (1..=MAX_LIST_VALUES).contains(&entries.len()) && entries.iter().all(scalar)
                }) =>
            {
                return Err(invalid(
                    "请填写 1 至 128 项标量值的数组；不要用对象或嵌套数组。",
                ));
            }
            "contains" if expected.is_null() || !scalar(expected) => {
                return Err(invalid(
                    "请填写有限数字、布尔值或不超过 1024 字节的字符串。",
                ));
            }
            "starts_with"
                if !expected
                    .as_str()
                    .is_some_and(|text| text.len() <= MAX_VALUE_BYTES) =>
            {
                return Err(invalid("请填写不超过 1024 字节的字符串。"));
            }
            "gt" | "gte" | "lt" | "lte" if finite_number(expected).is_none() => {
                return Err(invalid("请直接填写有限数字，不要把数字写成字符串。"));
            }
            "regex" => Some(checked_regex(expected, &value_label)?),
            _ => None,
        };

        Ok(Self {
            field,
            operator,
            expected,
            regex,
        })
    }

    fn normalized(&self) -> Value {
        json!({"field": self.field, "op": self.operator, "value": self.expected})
    }

    fn matches(&self, event: &EventMatchInput<'_>) -> bool {
        let actual = field_value(event, self.field);
        let expected = self.expected;
        let equals = || actual.is_some_and(|actual| actual.equals(expected));
        let in_list = || {
            expected.as_array().is_some_and(|entries| {
                actual.is_some_and(|actual| entries.iter().any(|entry| actual.equals(entry)))
            })
        };
        match self.operator {
            "exists" => expected.as_bool() == Some(actual.is_some_and(FieldValue::is_present)),
            "eq" => equals(),
            "ne" => !equals(),
            "in" => in_list(),
            "not_in" => !in_list(),
            "contains" => match actual {
                Some(FieldValue::Json(Value::Array(entries))) => {
                    entries.iter().any(|entry| scalar_equal(entry, expected))
                }
                Some(actual) => actual
                    .as_str()
                    .zip(expected.as_str())
                    .is_some_and(|(text, needle)| text.contains(needle)),
                None => false,
            },
            "starts_with" => actual
                .and_then(FieldValue::as_str)
                .zip(expected.as_str())
                .is_some_and(|(text, prefix)| text.starts_with(prefix)),
            "gt" | "gte" | "lt" | "lte" => actual
                .and_then(FieldValue::as_number)
                .zip(finite_number(expected))
                .is_some_and(|(actual, target)| number_compare(actual, self.operator, target)),
            "regex" => actual
                .and_then(FieldValue::as_str)
                .zip(self.regex.as_ref())
                .is_some_and(|(text, regex)| {
                    (text.len() <= MAX_REGEX_TEXT_CHARS
                        || text.chars().nth(MAX_REGEX_TEXT_CHARS).is_none())
                        && regex.is_match(text)
                }),
            _ => false,
        }
    }
}

#[derive(Clone, Copy, Default)]
struct RegexGroup {
    has_quantifier: bool,
    has_alternation: bool,
}

fn count_repeat(body: &str) -> Option<(usize, usize)> {
    fn parse_digits(value: &str) -> Option<usize> {
        (!value.is_empty() && value.bytes().all(|byte| byte.is_ascii_digit()))
            .then(|| value.parse().unwrap_or(usize::MAX))
    }
    match body.split_once(',') {
        Some((minimum, "")) => Some((parse_digits(minimum)?, MAX_REGEX_REPEAT_BOUND)),
        Some((minimum, maximum)) => Some((parse_digits(minimum)?, parse_digits(maximum)?)),
        None => parse_digits(body).map(|exact| (exact, exact)),
    }
}

fn check_regex_repetitions(pattern: &str, field: &str) -> Result<(), EngineError> {
    let rejection = || {
        rule_error(
            field,
            "match_regex_complexity",
            "正则的重复结构超出安全限制。",
            "请减少重复量词（最多 3 个、次数上限 100），不要重复含量词或分支的分组。",
        )
    };
    let bytes = pattern.as_bytes();
    let mut index = 0;
    let mut class_depth = 0usize;
    let mut repeats = 0;
    let mut groups = Vec::<RegexGroup>::new();
    let mut group_atom = None::<RegexGroup>;

    while let Some(&token) = bytes.get(index) {
        if token == b'\\' {
            index += 2;
            group_atom = None;
            continue;
        }
        if token == b'[' {
            class_depth += 1;
            group_atom = None;
            index += 1;
            continue;
        }
        if class_depth != 0 {
            if token == b']' {
                class_depth -= 1;
            }
            index += 1;
            continue;
        }
        let quantifier = match token {
            b'*' | b'+' => Some((index, true)),
            b'?' => Some((index, false)),
            b'{' => {
                let rest = &pattern[index + 1..];
                match rest
                    .split_once('}')
                    .and_then(|(body, _)| count_repeat(body).map(|range| (body.len(), range)))
                {
                    Some((length, (minimum, maximum))) => {
                        if minimum > maximum || maximum > MAX_REGEX_REPEAT_BOUND {
                            return Err(rejection());
                        }
                        Some((index + length + 1, maximum > 1))
                    }
                    None => None,
                }
            }
            _ => None,
        };
        if let Some((end, repeats_atom)) = quantifier {
            if let Some(group) = groups.last_mut() {
                group.has_quantifier = true;
            }
            if repeats_atom {
                repeats += 1;
                if repeats > MAX_REGEX_REPETITIONS
                    || group_atom.is_some_and(|group| group.has_quantifier || group.has_alternation)
                {
                    return Err(rejection());
                }
            }
            index = end + 1 + usize::from(bytes.get(end + 1) == Some(&b'?'));
            group_atom = None;
            continue;
        }
        group_atom = match token {
            b'(' => {
                groups.push(RegexGroup::default());
                if bytes.get(index + 1) == Some(&b'?') {
                    index += 1;
                }
                None
            }
            b')' => {
                let closed = groups.pop();
                if let (Some(group), Some(parent)) = (closed, groups.last_mut()) {
                    parent.has_quantifier |= group.has_quantifier;
                    parent.has_alternation |= group.has_alternation;
                }
                closed
            }
            b'|' => {
                if let Some(group) = groups.last_mut() {
                    group.has_alternation = true;
                }
                None
            }
            _ => None,
        };
        index += 1;
    }
    Ok(())
}

fn checked_regex(value: &Value, field: &str) -> Result<Regex, EngineError> {
    let pattern = value
        .as_str()
        .filter(|pattern| {
            !pattern.is_empty() && pattern.len() <= MAX_REGEX_BYTES && !has_control(pattern)
        })
        .ok_or_else(|| {
            rule_error(
                field,
                "match_regex_length",
                "正则为空、过长或含控制字符。",
                "请填写 1 至 128 字节的正则字符串；控制字符用转义表示。",
            )
        })?;
    check_regex_repetitions(pattern, field)?;
    RegexBuilder::new(pattern)
        .nest_limit(16)
        .size_limit(REGEX_MEMORY_LIMIT)
        .dfa_size_limit(REGEX_MEMORY_LIMIT)
        .build()
        .map_err(|_| {
            rule_error(
                field,
                "match_regex_invalid",
                "正则语法不支持或编译大小超限。",
                "请简化表达式，不要使用前后瞻或反向引用；仅需查字面文本时用 contains。",
            )
        })
}

struct Threshold<'rule> {
    field: &'rule str,
    operator: &'rule str,
    value: &'rule Value,
    mode: &'rule str,
    step: Option<&'rule Value>,
    run_key_field: Option<&'rule str>,
    reset_below: Option<bool>,
}

impl<'rule> Threshold<'rule> {
    fn parse(value: &'rule Value) -> Result<Self, EngineError> {
        let object = checked_object(
            value,
            "match.threshold",
            &[
                "field",
                "op",
                "value",
                "mode",
                "step",
                "run_key_field",
                "reset_below",
            ],
            "请只用 field、op、value、mode、step、run_key_field、reset_below。",
        )?;
        let field = checked_path(object.get("field"), "match.threshold.field")?;
        let operator = object
            .get("op")
            .and_then(Value::as_str)
            .filter(|operator| matches!(*operator, "gt" | "gte" | "lt" | "lte"))
            .ok_or_else(|| {
                rule_error(
                    "match.threshold.op",
                    "match_threshold_op",
                    "阈值只支持大小比较。",
                    "请填写 gt、gte、lt 或 lte。",
                )
            })?;
        let value = object
            .get("value")
            .filter(|value| finite_number(value).is_some())
            .ok_or_else(|| {
                rule_error(
                    "match.threshold.value",
                    "match_threshold_value",
                    "阈值必须是有限数字。",
                    "请直接填写数字，不要把数字写成字符串。",
                )
            })?;
        let mode = match object.get("mode") {
            None | Some(Value::Null) => "first_crossing",
            Some(value) => value
                .as_str()
                .filter(|mode| matches!(*mode, "first_crossing" | "every" | "step"))
                .ok_or_else(|| {
                    rule_error(
                        "match.threshold.mode",
                        "match_threshold_mode",
                        "阈值触发方式不受支持。",
                        "请选首次跨过 first_crossing、每次满足 every，或按步进 step。",
                    )
                })?,
        };
        let step = object.get("step");
        if (mode == "step" || step.is_some())
            && !step.and_then(finite_number).is_some_and(|size| size > 0.0)
        {
            return Err(rule_error(
                "match.threshold.step",
                "match_threshold_step",
                "步长缺失或不是有限正数。",
                "使用 step 模式时请填写正数步长，例如 0.1。",
            ));
        }
        let run_key_field = object
            .get("run_key_field")
            .map(|value| checked_path(Some(value), "match.threshold.run_key_field"))
            .transpose()?;
        let reset_below = match object.get("reset_below") {
            None => None,
            Some(Value::Null) => Some(false),
            Some(value) => Some(value.as_bool().ok_or_else(|| {
                rule_error(
                    "match.threshold.reset_below",
                    "match_threshold_reset",
                    "重置设置必须为布尔值。",
                    "填 true 时，数值离开满足区间后可再次触发；否则填 false 或省略。",
                )
            })?),
        };
        Ok(Self {
            field,
            operator,
            value,
            mode,
            step,
            run_key_field,
            reset_below,
        })
    }

    fn normalized(&self) -> Value {
        let mut value = Map::from_iter([
            ("field".into(), json!(self.field)),
            ("op".into(), json!(self.operator)),
            ("value".into(), self.value.clone()),
            ("mode".into(), json!(self.mode)),
        ]);
        if let Some(step) = self.step {
            value.insert("step".into(), step.clone());
        }
        if let Some(run_key_field) = self.run_key_field {
            value.insert("run_key_field".into(), json!(run_key_field));
        }
        if let Some(reset_below) = self.reset_below {
            value.insert("reset_below".into(), json!(reset_below));
        }
        Value::Object(value)
    }

    fn evaluate(&self, event: &EventMatchInput<'_>, next_state: &mut Map<String, Value>) -> bool {
        let Some((actual, target)) = field_value(event, self.field)
            .and_then(FieldValue::as_number)
            .zip(finite_number(self.value))
        else {
            return false;
        };
        let crossed = number_compare(actual, self.operator, target);
        if self.mode == "every" {
            return crossed;
        }

        let run_key = run_key(self.run_key_field.and_then(|path| field_value(event, path)));
        let mut threshold = take_object(next_state, "threshold");
        let runs = take_object(&mut threshold, "runs");
        let reset = !crossed && self.reset_below == Some(true);
        let previous = runs.get(&run_key);

        let (matched, next_run) = match self.mode {
            "first_crossing" => {
                let was_triggered = previous
                    .and_then(|run| run.get("triggered"))
                    .and_then(Value::as_bool)
                    == Some(true);
                (
                    crossed && !was_triggered,
                    json!({
                        "triggered": crossed || (was_triggered && !reset), "last_value": actual,
                    }),
                )
            }
            "step" => {
                let Some(step) = self.step.and_then(finite_number) else {
                    return false;
                };
                let previous = previous
                    .and_then(|run| run.get("last_step_index"))
                    .and_then(Value::as_i64)
                    .filter(|index| (-1..=MAX_STEP_INDEX).contains(index))
                    .unwrap_or(-1);
                let current = if crossed {
                    let descending = matches!(self.operator, "lt" | "lte");
                    let (upper, lower) = if descending {
                        (target, actual)
                    } else {
                        (actual, target)
                    };
                    let delta = upper - lower;
                    let distance = if delta.is_finite() {
                        delta / step
                    } else {
                        upper / step - lower / step
                    };
                    let index = (distance + STEP_EPSILON).floor() as i64;
                    previous.max(index.min(MAX_STEP_INDEX))
                } else if reset {
                    -1
                } else {
                    previous
                };
                (
                    crossed && current > previous,
                    json!({"last_step_index": current, "last_value": actual}),
                )
            }
            _ => return false,
        };

        remember_run(&mut threshold, runs, run_key, next_run);
        next_state.insert("threshold".into(), Value::Object(threshold));
        matched
    }
}

fn take_object(state: &mut Map<String, Value>, key: &str) -> Map<String, Value> {
    match state.remove(key) {
        Some(Value::Object(value)) => value,
        _ => Map::new(),
    }
}

fn run_key(value: Option<FieldValue<'_>>) -> String {
    let raw = match value {
        Some(FieldValue::Text(text)) => return normalized_run_key(text),
        Some(FieldValue::Json(Value::String(text))) => return normalized_run_key(text),
        Some(FieldValue::Json(Value::Bool(flag))) => flag.to_string(),
        Some(FieldValue::Json(Value::Number(number))) => match integer(number) {
            Some(exact) => exact.to_string(),
            None => number
                .as_f64()
                .filter(|value| value.fract() == 0.0 && value.abs() <= MAX_STEP_INDEX as f64)
                .map_or_else(|| number.to_string(), |value| (value as i64).to_string()),
        },
        _ => return "default".to_owned(),
    };
    normalized_run_key(&raw)
}

fn normalized_run_key(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        "default".to_owned()
    } else if trimmed.len() > MAX_RUN_KEY_BYTES
        || trimmed.chars().nth(MAX_RUN_KEY_CHARS).is_some()
        || has_control(trimmed)
    {
        format!("sha256:{}", hex::encode(Sha256::digest(trimmed.as_bytes())))
    } else {
        trimmed.to_owned()
    }
}

fn remember_run(
    threshold: &mut Map<String, Value>,
    mut runs: Map<String, Value>,
    run_key: String,
    next_run: Value,
) {
    let mut order: Vec<String> = Vec::with_capacity(MAX_RUNS + 1);
    if let Some(Value::Array(existing_order)) = threshold.remove("run_order") {
        for key in existing_order.iter().rev().filter_map(Value::as_str) {
            if key != run_key && runs.contains_key(key) && !order.iter().any(|seen| seen == key) {
                order.push(key.to_owned());
                if order.len() == MAX_RUNS - 1 {
                    break;
                }
            }
        }
    }
    for key in runs.keys().rev() {
        if order.len() == MAX_RUNS - 1 {
            break;
        }
        if key != &run_key && !order.contains(key) {
            order.push(key.clone());
        }
    }
    order.reverse();
    order.push(run_key.clone());
    runs.retain(|key, _| order.contains(key));
    runs.insert(run_key, next_run);
    threshold.insert("runs".into(), Value::Object(runs));
    threshold.insert("run_order".into(), json!(order));
}
