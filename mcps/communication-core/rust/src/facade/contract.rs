use std::borrow::Cow;

use serde_json::{json, Map, Value};

use super::FACADE_CONTRACT_JSON;

pub(super) struct Catalog {
    instructions: String,
    server_info: Value,
    entries: Vec<Entry>,
}

struct Entry {
    definition: Value,
    echo_caller: bool,
}

#[derive(Debug)]
pub(super) struct Prepared {
    pub args: Value,
    pub submitted_caller: Option<Value>,
}

impl Catalog {
    pub(super) fn load(
        contacts: bool,
        multi_recipient: bool,
        board: bool,
        events: bool,
    ) -> Result<Self, ()> {
        let asset: Value = serde_json::from_str(FACADE_CONTRACT_JSON).map_err(|_| ())?;
        if asset["version"].as_u64() != Some(1) {
            return Err(());
        }
        let instructions = asset["instructions"].as_str().ok_or(())?.to_owned();
        let server_info = json!({
            "name": asset["server_name"].as_str().ok_or(())?,
            "version": asset["server_version"].as_str().ok_or(())?,
        });
        let mut entries: Vec<Entry> = Vec::new();
        for tool in asset["tools"].as_array().ok_or(())? {
            let name = tool["name"].as_str().ok_or(())?;
            let feature = tool.get("feature").ok_or(())?;
            let enabled = match feature.as_str() {
                Some("contacts") => contacts,
                Some("board") => board,
                Some("events") => events,
                None if feature.is_null() => true,
                _ => return Err(()),
            };
            if !enabled {
                continue;
            }
            let definition = if multi_recipient && name == "communication_send_message" {
                &tool["multi_recipient_definition"]
            } else {
                &tool["definition"]
            };
            if definition["name"].as_str() != Some(name)
                || definition["inputSchema"]["type"].as_str() != Some("object")
                || !supported_schema(&definition["inputSchema"])
                || entries.iter().any(|entry| entry.definition["name"] == name)
            {
                return Err(());
            }
            entries.push(Entry {
                definition: definition.clone(),
                echo_caller: !feature.is_null(),
            });
        }
        Ok(Self {
            instructions,
            server_info,
            entries,
        })
    }

    pub(super) fn definitions(&self) -> Vec<Value> {
        self.entries
            .iter()
            .map(|entry| entry.definition.clone())
            .collect()
    }

    pub(super) fn instructions(&self) -> &str {
        &self.instructions
    }

    pub(super) fn server_info(&self) -> Value {
        self.server_info.clone()
    }

    pub(super) fn prepare(&self, name: &str, arguments: Option<&Value>) -> Result<Prepared, Value> {
        let entry = self
            .entries
            .iter()
            .find(|entry| entry.definition["name"] == name)
            .ok_or_else(|| failure("invalid_input"))?;
        let invalid = || project(failure("invalid_input"), None);
        let input = arguments
            .filter(|value| value.is_object())
            .ok_or_else(invalid)?;
        let mut args = Cow::Borrowed(input);
        if input.get("__proto__").is_some() {
            strip_record_prototype(args.to_mut());
        }
        let rule = if name == "communication_ack_processing" {
            if let Some(note) = input.get("note") {
                let raw = note
                    .as_str()
                    .filter(|note| note.len() <= 1200)
                    .ok_or_else(invalid)?;
                let trimmed = trim_js(raw);
                if trimmed.is_empty() || trimmed.chars().count() > 280 {
                    return Err(invalid());
                }
                if raw != trimmed {
                    args.to_mut()["note"] = Value::String(trimmed.to_owned());
                }
            }
            SchemaRule::AckArguments
        } else {
            SchemaRule::Standard
        };
        let schema = &entry.definition["inputSchema"];
        let caller = args.get("caller").ok_or_else(invalid)?;
        if caller["conversation_id"].as_str() == Some("*") || !matches_schema(schema, &args, rule) {
            return Err(invalid());
        }
        let submitted_caller = entry.echo_caller.then(|| caller.clone());
        for (name, field) in schema["properties"].as_object().into_iter().flatten() {
            if field["additionalProperties"].as_bool() == Some(true)
                && args
                    .get(name)
                    .and_then(|value| value.get("__proto__"))
                    .is_some()
            {
                strip_record_prototype(&mut args.to_mut()[name]);
            }
        }
        Ok(Prepared {
            args: args.into_owned(),
            submitted_caller,
        })
    }
}

fn supported_schema(schema: &Value) -> bool {
    schema.as_object().is_some_and(|keywords| {
        keywords
            .iter()
            .all(|(keyword, constraint)| match keyword.as_str() {
                "type" => matches!(
                    constraint.as_str(),
                    Some("object" | "array" | "string" | "integer" | "boolean" | "null")
                ),
                "properties" => constraint
                    .as_object()
                    .is_some_and(|fields| fields.values().all(supported_schema)),
                "required" | "enum" => constraint
                    .as_array()
                    .is_some_and(|items| items.iter().all(Value::is_string)),
                "additionalProperties" => constraint.is_boolean(),
                "minLength" | "maxLength" | "minItems" | "maxItems" => {
                    constraint.as_u64().is_some()
                }
                "minimum" | "maximum" => safe_integer(constraint),
                "items" => supported_schema(constraint),
                "anyOf" | "oneOf" => constraint.as_array().is_some_and(|variants| {
                    !variants.is_empty() && variants.iter().all(supported_schema)
                }),
                "description" | "default" => true,
                _ => false,
            })
    })
}

#[derive(Clone, Copy)]
enum SchemaRule {
    Standard,
    AckArguments,
    AckNote,
}

fn matches_schema(schema: &Value, value: &Value, rule: SchemaRule) -> bool {
    let Some(keywords) = schema.as_object() else {
        return false;
    };
    keywords
        .iter()
        .all(|(keyword, constraint)| match keyword.as_str() {
            "type" => match constraint.as_str() {
                Some("object") => value.is_object(),
                Some("array") => value.is_array(),
                Some("string") => value.is_string(),
                Some("integer") => safe_integer(value),
                Some("boolean") => value.is_boolean(),
                Some("null") => value.is_null(),
                _ => false,
            },
            "enum" => constraint.as_array().unwrap().contains(value),
            "properties" => optional(value.as_object(), |object| {
                constraint.as_object().unwrap().iter().all(|(name, field)| {
                    let child = match (rule, name.as_str()) {
                        (SchemaRule::AckArguments, "note") => SchemaRule::AckNote,
                        _ => SchemaRule::Standard,
                    };
                    optional(object.get(name), |provided| {
                        matches_schema(field, provided, child)
                    })
                })
            }),
            "required" => optional(value.as_object(), |object| {
                constraint
                    .as_array()
                    .unwrap()
                    .iter()
                    .all(|name| object.contains_key(name.as_str().unwrap()))
            }),
            "additionalProperties" => {
                constraint.as_bool() == Some(true)
                    || optional(value.as_object(), |object| {
                        object
                            .keys()
                            .all(|name| schema["properties"].get(name).is_some())
                    })
            }
            "items" => optional(value.as_array(), |items| {
                items
                    .iter()
                    .all(|item| matches_schema(constraint, item, SchemaRule::Standard))
            }),
            "minItems" => optional(value.as_array(), |items| {
                items.len() as u64 >= constraint.as_u64().unwrap()
            }),
            "maxItems" => optional(value.as_array(), |items| {
                items.len() as u64 <= constraint.as_u64().unwrap()
            }),
            "minLength" => optional(value.as_str(), |text| {
                let minimum = constraint.as_u64().unwrap();
                if minimum == 1 && schema.get("maxLength").is_some() {
                    !trim_js(text).is_empty()
                } else {
                    text.chars().count() as u64 >= minimum
                }
            }),
            "maxLength" => optional(value.as_str(), |text| {
                let length = if matches!(rule, SchemaRule::Standard)
                    && schema["minLength"].as_u64() == Some(1)
                {
                    text.len()
                } else {
                    text.chars().count()
                };
                length as u64 <= constraint.as_u64().unwrap()
            }),
            "minimum" => optional(value.as_f64(), |number| {
                number >= constraint.as_f64().unwrap()
            }),
            "maximum" => optional(value.as_f64(), |number| {
                number <= constraint.as_f64().unwrap()
            }),
            "anyOf" => constraint
                .as_array()
                .unwrap()
                .iter()
                .any(|branch| matches_schema(branch, value, rule)),
            "oneOf" => {
                constraint
                    .as_array()
                    .unwrap()
                    .iter()
                    .filter(|branch| matches_schema(branch, value, rule))
                    .count()
                    == 1
            }
            "description" | "default" => true,
            _ => false,
        })
}

fn optional<T>(value: Option<T>, valid: impl FnOnce(T) -> bool) -> bool {
    value.map_or(true, valid)
}

fn safe_integer(value: &Value) -> bool {
    value
        .as_f64()
        .is_some_and(|number| number.fract() == 0.0 && number.abs() <= 9_007_199_254_740_991.0)
}

fn trim_js(text: &str) -> &str {
    text.trim_matches(|character| {
        matches!(
            character,
            '\u{0009}'..='\u{000d}' | '\u{0020}' | '\u{00a0}' | '\u{1680}'
                | '\u{2000}'..='\u{200a}' | '\u{2028}' | '\u{2029}' | '\u{202f}'
                | '\u{205f}' | '\u{3000}' | '\u{feff}'
        )
    })
}

pub(super) fn failure(code: &str) -> Value {
    let message = match code {
        "invalid_input" => {
            "调用参数无效，请填写真实的 caller.host 与 caller.conversation_id，并补全该工具所需字段"
        }
        "caller_unregistered" => "当前caller全身份未获唯一登记授权",
        "caller_unverified" => "当前入口仅能查看共有通讯录",
        "facade_config_invalid" => "门面登记、连接或端点配置无效，请联系本机维护任务",
        "facade_closed" => "门面已关闭，请查询原请求状态",
        "core_connect_failed" => "未能连接原核心，本次工具操作尚未转交",
        "core_call_failed" => "核心调用未取得结果，请只查询原请求并保持原去重键",
        "request_cancelled" => "本次等待已取消，请查询原请求状态并保持原去重键",
        _ => {
            return json!({
                "isError": true,
                "structuredContent": { "error": { "code": code } },
                "content": text_content(format!("undefined（{code}）")),
            });
        }
    };
    json!({
        "isError": true,
        "structuredContent": { "error": { "code": code, "message": message } },
        "content": text_content(format!("{message}（{code}）")),
    })
}

fn text_content(text: String) -> Value {
    json!([{ "type": "text", "text": text }])
}

const CHECK_INPUT: &str = "核对参数、对象或状态，修正后再发起一次调用；不要自动重试原请求。";
const CHECK_CALLER: &str = "核对本次实际调用的对话及登记范围，不要换身份重试。";
const CHECK_AUTHORIZATION: &str = "核对当前连接的授权范围；不要重试这笔被拒的请求。";
const CHECK_ORIGINAL: &str = "先查询原操作及对象状态，不要另发一笔来替代原请求。";

fn business_guide(code: &str) -> Option<(&'static str, &'static str)> {
    Some(match code {
        "invalid_input" => ("本次工具参数未通过校验。", CHECK_INPUT),
        "invalid_cursor" => (
            "本次查询的游标无效。",
            "使用原查询返回的有效游标，不要自动重试这个游标。",
        ),
        "caller_unregistered" => ("当前对话未获唯一登记授权。", CHECK_CALLER),
        "caller_unverified" => ("当前连接没有核实到可执行此操作的对话身份。", CHECK_CALLER),
        "caller_mismatch" => ("来源对话与当前连接授权不一致。", CHECK_CALLER),
        "forbidden" => ("当前连接没有这项操作的授权。", CHECK_AUTHORIZATION),
        "target_not_found" => ("未找到指定的目标。", CHECK_INPUT),
        "message_not_found" => ("未找到指定的原消息。", CHECK_ORIGINAL),
        "contact_not_found" => ("没有找到指定的联系人或分组。", CHECK_INPUT),
        "board_not_found" => ("未找到可访问的交流板。", CHECK_INPUT),
        "board_archived" => ("指定的交流板已归档。", CHECK_ORIGINAL),
        "board_post_conflict" => ("发帖标识与已有内容冲突。", CHECK_ORIGINAL),
        "board_quota_exceeded" => (
            "交流板文件容量已达上限。",
            "先核对已有文件用量，不要自动重试。",
        ),
        "contact_alias_conflict" => ("联系人别名与已有条目冲突。", CHECK_ORIGINAL),
        "shared_alias_reserved" => ("这个别名已用于本机共有联系人或分组。", CHECK_INPUT),
        "event_subscription_not_found" => ("未找到指定的事件订阅。", CHECK_ORIGINAL),
        "event_subscription_paused" => ("指定的事件订阅已暂停。", CHECK_ORIGINAL),
        "event_subscription_limit" => (
            "当前对话的事件订阅数已达上限。",
            "先查看本对话已有的订阅；不要自动重试。",
        ),
        "event_alias_conflict" => ("订阅别名与已有订阅冲突。", CHECK_ORIGINAL),
        "dedupe_conflict" => ("本次参数与同一去重键下的原请求不一致。", CHECK_ORIGINAL),
        "processing_conflict" => (
            "原消息已有完成状态，不能改为此次请求的状态。",
            CHECK_ORIGINAL,
        ),
        "invalid_state" => ("原对象的当前状态不允许这项操作。", CHECK_ORIGINAL),
        _ => return None,
    })
}

fn denial_description(reason: &str) -> Option<&'static str> {
    Some(match reason {
        "target_not_authorized" => "当前来源没有对目标对话执行该操作的授权。",
        "board_member_required" => "这项操作只对交流板的活跃成员或管理员开放。",
        "board_subscription_required" => "当前对话未订阅这块交流板，不能调整它的个人偏好。",
        "board_remote_contact_alias_unsupported" => "跨机交流板调用不接受本机通讯录别名。",
        "relay_route_forbidden" => "这条跨机路线或目标对话未获授权。",
        "relay_route_not_authorized" => "当前连接未获目标机器或中继路线的授权。",
        _ => return None,
    })
}

const CALLER_ORDER: [&str; 4] = ["machine_id", "host", "surface", "conversation_id"];

fn caller_json(caller: &Value) -> String {
    if caller.as_object().is_some_and(|fields| {
        fields
            .keys()
            .all(|key| CALLER_ORDER.contains(&key.as_str()))
    }) {
        let entries: Vec<_> = CALLER_ORDER
            .iter()
            .filter_map(|key| caller.get(*key).map(|value| format!("\"{key}\":{value}")))
            .collect();
        format!("{{{}}}", entries.join(","))
    } else {
        caller.to_string()
    }
}

fn js_truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(value) => *value,
        Value::Number(value) => value.as_f64() != Some(0.0),
        Value::String(value) => !value.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

fn js_string(value: Option<&Value>) -> String {
    match value {
        Some(Value::String(text)) => text.clone(),
        Some(Value::Object(_)) => "[object Object]".to_owned(),
        Some(Value::Array(items)) => items
            .iter()
            .map(|item| {
                if item.is_null() {
                    String::new()
                } else {
                    js_string(Some(item))
                }
            })
            .collect::<Vec<_>>()
            .join(","),
        Some(value) => value.to_string(),
        None => "undefined".to_owned(),
    }
}

fn with_submitted_caller(result: &mut Map<String, Value>, caller: &Value) {
    let state = result
        .remove("structuredContent")
        .and_then(|fields| match fields {
            Value::Object(fields) => Some(fields),
            _ => None,
        });
    let had_state = state.is_some();
    let mut state = state.unwrap_or_default();
    state.insert("caller".to_owned(), caller.clone());
    let rendered_caller = caller_json(caller);
    let caller_text = format!("本次传入的对话：{rendered_caller}");
    let error = state.get("error").filter(|error| js_truthy(error));
    let content = match (result.get("isError").and_then(Value::as_bool), error) {
        (Some(true), Some(error)) => {
            let code = js_string(error.get("code"));
            let code = match error.get("reason_code").filter(|reason| js_truthy(reason)) {
                Some(reason) => format!("{code}:{}", js_string(Some(reason))),
                None => code,
            };
            text_content(format!(
                "{}（{code}）\n{caller_text}",
                js_string(error.get("message"))
            ))
        }
        _ if had_state => {
            let mut entries: Vec<_> = state
                .iter()
                .filter(|(key, _)| key.as_str() != "caller")
                .map(|(key, value)| format!("{}:{value}", Value::String(key.clone())))
                .collect();
            entries.push(format!("\"caller\":{rendered_caller}"));
            text_content(format!("交流操作结果：\n{{{}}}", entries.join(",")))
        }
        _ => {
            let mut content = result
                .remove("content")
                .and_then(|blocks| match blocks {
                    Value::Array(blocks) => Some(blocks),
                    _ => None,
                })
                .unwrap_or_default();
            content.push(json!({ "type": "text", "text": caller_text }));
            Value::Array(content)
        }
    };
    result.insert("structuredContent".to_owned(), Value::Object(state));
    result.insert("content".to_owned(), content);
}

fn business_failure_text(result: &Map<String, Value>) -> Option<String> {
    let state = result.get("structuredContent")?;
    let error = state.get("error")?;
    let code = error["code"].as_str()?;
    let (mut description, next) = business_guide(code)?;
    if result.get("isError").and_then(Value::as_bool) != Some(true)
        || state["ok"].as_bool() == Some(true)
    {
        return None;
    }
    let details = &error["details"];
    if [state, error, details].iter().any(|fields| {
        fields["request_sent"].as_bool() == Some(true)
            || fields["outcome_unknown"].as_bool() == Some(true)
            || fields["outcomeUnknown"].as_bool() == Some(true)
            || fields["status"].as_str() == Some("unknown")
            || fields["outcome"].as_str() == Some("unknown")
    }) || state.get("reason_code").is_some()
        || details.get("reason_code").is_some()
    {
        return None;
    }
    let label = match error.get("reason_code") {
        None => code.to_owned(),
        Some(reason) if code == "forbidden" => {
            let reason = reason.as_str()?;
            description = denial_description(reason)?;
            format!("{code}:{reason}")
        }
        _ => return None,
    };
    let mut text =
        format!("**操作未完成**\n\n{description}\n\n- 错误码：`{label}`\n- 下一步：{next}");
    if let Some(caller) = state.get("caller").filter(|caller| js_truthy(caller)) {
        text.push_str(&format!(
            "\n\n本次传入的对话：\n```json\n{}\n```",
            caller_json(caller)
        ));
    }
    Some(text)
}

pub(super) fn project(mut result: Value, submitted_caller: Option<&Value>) -> Value {
    let Some(fields) = result.as_object_mut() else {
        return result;
    };
    fields.remove("__proto__");
    fields
        .entry("content")
        .or_insert_with(|| Value::Array(Vec::new()));
    if let Some(blocks) = fields.get_mut("content").and_then(Value::as_array_mut) {
        blocks.iter_mut().for_each(normalize_block);
    }
    if let Some(state) = fields.get_mut("structuredContent") {
        strip_record_prototype(state);
    }
    if let Some(meta) = fields.get_mut("_meta") {
        strip_record_prototype(meta);
        if let Some(task) = meta.get_mut("io.modelcontextprotocol/related-task") {
            retain_fields(task, &["taskId"]);
        }
    }
    if let Some(caller) = submitted_caller.filter(|caller| js_truthy(caller)) {
        with_submitted_caller(fields, caller);
    }
    if let Some(text) = business_failure_text(fields) {
        fields.get_mut("structuredContent").unwrap()["ok"] = Value::Bool(false);
        fields.insert("isError".to_owned(), Value::Bool(false));
        fields.insert("content".to_owned(), text_content(text));
    }
    result
}

pub(super) fn valid_call_result(result: &Value) -> bool {
    result.is_object()
        && optional(result.get("structuredContent"), Value::is_object)
        && optional(result.get("isError"), Value::is_boolean)
        && optional(result.get("_meta"), valid_result_meta)
        && optional(result.get("content"), |content| {
            content
                .as_array()
                .is_some_and(|blocks| blocks.iter().all(valid_block))
        })
}

fn valid_result_meta(meta: &Value) -> bool {
    meta.is_object()
        && optional(meta.get("progressToken"), |token| {
            token.is_string() || safe_integer(token)
        })
        && optional(meta.get("io.modelcontextprotocol/related-task"), |task| {
            task["taskId"].is_string()
        })
}

fn valid_block(block: &Value) -> bool {
    if !optional(block.get("annotations"), valid_annotations)
        || !optional(block.get("_meta"), Value::is_object)
    {
        return false;
    }
    match block["type"].as_str() {
        Some("text") => block["text"].is_string(),
        Some("image" | "audio") => block["mimeType"].is_string() && valid_base64(&block["data"]),
        Some("resource") => {
            let resource = &block["resource"];
            resource["uri"].is_string()
                && optional(resource.get("mimeType"), Value::is_string)
                && optional(resource.get("_meta"), Value::is_object)
                && (resource["text"].is_string() || valid_base64(&resource["blob"]))
        }
        Some("resource_link") => {
            block["name"].is_string()
                && block["uri"].is_string()
                && ["title", "description", "mimeType"]
                    .iter()
                    .all(|key| optional(block.get(*key), Value::is_string))
                && optional(block.get("icons"), |icons| {
                    icons
                        .as_array()
                        .is_some_and(|icons| icons.iter().all(valid_icon))
                })
        }
        _ => false,
    }
}

fn retain_fields(value: &mut Value, allowed: &[&str]) {
    if let Some(fields) = value.as_object_mut() {
        fields.retain(|name, _| allowed.contains(&name.as_str()));
    }
}

fn strip_record_prototype(value: &mut Value) {
    if let Some(fields) = value.as_object_mut() {
        fields.remove("__proto__");
    }
}

fn normalize_block(block: &mut Value) {
    let fields: &[&str] = match block["type"].as_str() {
        Some("text") => &["type", "text", "annotations", "_meta"],
        Some("image" | "audio") => &["type", "data", "mimeType", "annotations", "_meta"],
        Some("resource") => {
            if let Some(resource) = block.get_mut("resource") {
                let payload = if resource["text"].is_string() {
                    "text"
                } else {
                    "blob"
                };
                retain_fields(resource, &["uri", "mimeType", "_meta", payload]);
                if let Some(meta) = resource.get_mut("_meta") {
                    strip_record_prototype(meta);
                }
            }
            &["type", "resource", "annotations", "_meta"]
        }
        Some("resource_link") => {
            if let Some(icons) = block.get_mut("icons").and_then(Value::as_array_mut) {
                for icon in icons {
                    retain_fields(icon, &["src", "mimeType", "sizes", "theme"]);
                }
            }
            &[
                "type",
                "name",
                "uri",
                "title",
                "description",
                "mimeType",
                "icons",
                "annotations",
                "_meta",
            ]
        }
        _ => return,
    };
    if let Some(annotations) = block.get_mut("annotations") {
        retain_fields(annotations, &["audience", "priority", "lastModified"]);
    }
    if let Some(meta) = block.get_mut("_meta") {
        strip_record_prototype(meta);
    }
    retain_fields(block, fields);
}

fn valid_icon(icon: &Value) -> bool {
    icon["src"].is_string()
        && optional(icon.get("mimeType"), Value::is_string)
        && optional(icon.get("sizes"), |sizes| {
            sizes
                .as_array()
                .is_some_and(|sizes| sizes.iter().all(Value::is_string))
        })
        && optional(icon.get("theme"), |theme| {
            matches!(theme.as_str(), Some("light" | "dark"))
        })
}

fn valid_annotations(annotations: &Value) -> bool {
    annotations.is_object()
        && optional(annotations.get("audience"), |audience| {
            audience.as_array().is_some_and(|roles| {
                roles
                    .iter()
                    .all(|role| matches!(role.as_str(), Some("user" | "assistant")))
            })
        })
        && optional(annotations.get("priority"), |priority| {
            priority
                .as_f64()
                .is_some_and(|number| (0.0..=1.0).contains(&number))
        })
        && optional(annotations.get("lastModified"), |timestamp| {
            timestamp.as_str().is_some_and(valid_timestamp)
        })
}

fn valid_base64(value: &Value) -> bool {
    let Some(text) = value.as_str() else {
        return false;
    };
    let mut digits = 0usize;
    let mut padding = 0usize;
    for byte in text.bytes() {
        match byte {
            b'\t' | b'\n' | b'\x0c' | b'\r' | b' ' => {}
            b'=' if padding < 2 => padding += 1,
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'+' | b'/' if padding == 0 => digits += 1,
            _ => return false,
        }
    }
    digits % 4 != 1 && (padding == 0 || (digits + padding) % 4 == 0)
}

fn digits(text: &str, length: usize) -> Option<u32> {
    if text.len() == length && text.bytes().all(|byte| byte.is_ascii_digit()) {
        text.parse().ok()
    } else {
        None
    }
}

fn valid_timestamp(text: &str) -> bool {
    let Some((date, clock)) = text.split_once('T') else {
        return false;
    };
    let mut date = date.split('-');
    let (Some(year), Some(month), Some(day), None) = (
        date.next().and_then(|part| digits(part, 4)),
        date.next().and_then(|part| digits(part, 2)),
        date.next().and_then(|part| digits(part, 2)),
        date.next(),
    ) else {
        return false;
    };
    let month_days = match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 if year % 400 == 0 || (year % 4 == 0 && year % 100 != 0) => 29,
        2 => 28,
        _ => return false,
    };
    if day == 0 || day > month_days {
        return false;
    }
    let time = if let Some(utc_time) = clock.strip_suffix('Z') {
        utc_time
    } else {
        let Some(time) = clock.get(..clock.len().saturating_sub(6)) else {
            return false;
        };
        let offset = &clock.as_bytes()[time.len()..];
        if !matches!(
            offset,
            [
                b'+' | b'-',
                b'0'..=b'9',
                b'0'..=b'9',
                b':',
                b'0'..=b'9',
                b'0'..=b'9'
            ]
        ) {
            return false;
        }
        time
    };
    let mut time = time.split(':');
    let hour = time.next().and_then(|part| digits(part, 2));
    let minute = time.next().and_then(|part| digits(part, 2));
    let second = time.next();
    matches!(hour, Some(0..=23))
        && matches!(minute, Some(0..=59))
        && time.next().is_none()
        && optional(second, |second| {
            let (seconds, fraction) = second
                .split_once('.')
                .map_or((second, None), |(whole, decimal)| (whole, Some(decimal)));
            matches!(digits(seconds, 2), Some(0..=59))
                && optional(fraction, |digits| {
                    !digits.is_empty() && digits.bytes().all(|byte| byte.is_ascii_digit())
                })
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn caller() -> Value {
        json!({"host": "codex", "conversation_id": "local-example"})
    }

    fn catalog() -> Catalog {
        Catalog::load(true, true, true, true).unwrap()
    }

    #[test]
    fn catalog_identity_and_every_flag_combination_follow_the_asset() {
        let asset: Value = serde_json::from_str(FACADE_CONTRACT_JSON).unwrap();
        for flags in 0..16 {
            let contacts = flags & 1 != 0;
            let multi = flags & 2 != 0;
            let board = flags & 4 != 0;
            let events = flags & 8 != 0;
            let catalog = Catalog::load(contacts, multi, board, events).unwrap();
            assert_eq!(
                catalog.instructions(),
                asset["instructions"].as_str().unwrap()
            );
            assert_eq!(
                catalog.server_info(),
                json!({"name": asset["server_name"], "version": asset["server_version"]})
            );
            let expected: Vec<_> = asset["tools"]
                .as_array()
                .unwrap()
                .iter()
                .filter(|tool| match tool["feature"].as_str() {
                    Some("contacts") => contacts,
                    Some("board") => board,
                    Some("events") => events,
                    _ => true,
                })
                .map(|tool| {
                    if multi && tool["name"] == "communication_send_message" {
                        tool["multi_recipient_definition"].clone()
                    } else {
                        tool["definition"].clone()
                    }
                })
                .collect();
            assert_eq!(catalog.definitions(), expected);
        }
    }

    #[test]
    fn unknown_tools_stay_raw_and_known_validation_errors_do_not_echo() {
        let base = Catalog::load(false, false, false, false).unwrap();
        let arguments = json!({"caller": caller(), "action": "list"});
        for unknown in [
            "unlisted",
            "communication_contacts",
            "communication_board",
            "communication_events",
        ] {
            assert_eq!(
                base.prepare(unknown, Some(&arguments)).err(),
                Some(failure("invalid_input"))
            );
        }
        let expected = project(failure("invalid_input"), None);
        for bad in [
            None,
            Some(json!([])),
            Some(arguments),
            Some(json!({"caller":{"host":"codex","conversation_id":"*"}})),
        ] {
            assert_eq!(
                base.prepare("communication_get_status", bad.as_ref()).err(),
                Some(expected.clone())
            );
        }
        let wildcard = json!({"action":"list","caller":{"host":"codex","conversation_id":"*"}});
        assert_eq!(
            catalog()
                .prepare("communication_contacts", Some(&wildcard))
                .err(),
            Some(expected)
        );
    }

    #[test]
    fn caller_omissions_values_and_server_side_defaults_are_preserved() {
        let catalog = catalog();
        let submitted = json!({"host": " codex ", "conversation_id": " scope "});
        for name in [
            "communication_contacts",
            "communication_board",
            "communication_events",
        ] {
            let args = json!({"action":"list","caller":submitted});
            let prepared = catalog.prepare(name, Some(&args)).unwrap();
            assert_eq!(prepared.args, args);
            assert_eq!(prepared.submitted_caller.as_ref(), Some(&submitted));
        }
        let args = json!({"caller":submitted,"target":{"contact":"teammate"},"text":" example ","in_reply_to":null});
        let prepared = catalog
            .prepare("communication_send_message", Some(&args))
            .unwrap();
        assert_eq!(prepared.args, args);
        assert!(prepared.submitted_caller.is_none());
        assert!(prepared.args.get("delivery_policy").is_none());
        let prepared = catalog
            .prepare(
                "communication_list_conversations",
                Some(&json!({"caller":caller()})),
            )
            .unwrap();
        assert!(prepared.args.get("scope").is_none());
    }

    #[test]
    fn send_variants_receipt_integers_and_nested_objects_use_the_exported_schema() {
        let catalog = catalog();
        let name = "communication_send_message";
        let target = json!({"host":"codex","conversation_id":"other"});
        let mut args = json!({"caller":caller(),"text":"example","targets":[target]});
        assert!(catalog.prepare(name, Some(&args)).is_ok());
        let base = Catalog::load(false, false, false, false).unwrap();
        assert!(base.prepare(name, Some(&args)).is_err());
        args["target"] = target.clone();
        assert!(catalog.prepare(name, Some(&args)).is_err());
        args.as_object_mut().unwrap().remove("targets");
        assert!(catalog.prepare(name, Some(&args)).is_ok());
        args["target"]["unexpected"] = json!(true);
        assert!(catalog.prepare(name, Some(&args)).is_err());
        args["target"] = target;
        args["origin_receipt_binding"] = json!({
            "component":"test","resource_id":"example","generation":1.0,
            "wake_id":"wake","notification_id":null,"event_ids":["", -1, 9007199254740991u64],
        });
        assert!(catalog.prepare(name, Some(&args)).is_ok());
        args["origin_receipt_binding"]["event_ids"][2] = json!(9007199254740992u64);
        assert!(catalog.prepare(name, Some(&args)).is_err());
        args.as_object_mut().unwrap().remove("target");
        for targets in [vec![], vec![json!({"contact":"teammate"}); 17]] {
            args["targets"] = json!(targets);
            assert!(catalog.prepare(name, Some(&args)).is_err());
        }
    }

    #[test]
    fn text_and_note_refinements_match_node_rather_than_advertised_lengths() {
        let catalog = catalog();
        let ack = "communication_ack_processing";
        let mut args = json!({"caller":caller(),"message_id":"msg","processing":"processing"});
        let padded = format!("{}{}", " ".repeat(1199), "x");
        args["note"] = json!(padded);
        assert_eq!(catalog.prepare(ack, Some(&args)).unwrap().args["note"], "x");
        args["note"] = json!(format!("{padded} "));
        assert!(catalog.prepare(ack, Some(&args)).is_err());
        args["note"] = json!(format!("\u{feff}{}\u{00a0}", "🎈".repeat(280)));
        assert_eq!(
            catalog.prepare(ack, Some(&args)).unwrap().args["note"],
            "🎈".repeat(280)
        );
        for note in ["🎈".repeat(281), "\u{feff}\u{00a0}".to_owned()] {
            args["note"] = json!(note);
            assert!(catalog.prepare(ack, Some(&args)).is_err());
        }
        let mut args = json!({"caller":{"host":"界".repeat(21),"conversation_id":"id"}});
        assert!(catalog
            .prepare("communication_get_status", Some(&args))
            .is_ok());
        for host in ["界".repeat(22), "\u{feff}".to_owned()] {
            args["caller"]["host"] = json!(host);
            assert!(catalog
                .prepare("communication_get_status", Some(&args))
                .is_err());
        }
        args["caller"]["host"] = json!("\u{0085}");
        assert!(catalog
            .prepare("communication_get_status", Some(&args))
            .is_ok());
        let mut args = json!({"caller":caller(),"action":"set_note","note":"🎈".repeat(256)});
        let contacts = "communication_contacts";
        assert!(catalog.prepare(contacts, Some(&args)).is_ok());
        args["note"] = json!("🎈".repeat(257));
        assert!(catalog.prepare(contacts, Some(&args)).is_err());
        args["note"] = json!("  ");
        assert_eq!(
            catalog.prepare(contacts, Some(&args)).unwrap().args["note"],
            "  "
        );
    }

    #[test]
    fn only_schema_validation_is_local_for_open_events_and_action_requirements() {
        let catalog = catalog();
        let events = "communication_events";
        let input = json!({"caller":caller(),"action":"emit","payload":{"local":{"list":[null,42,"sample"]}},"ttl_ms":null});
        assert_eq!(catalog.prepare(events, Some(&input)).unwrap().args, input);
        let mut bad = input.clone();
        bad["payload"] = json!([]);
        assert!(catalog.prepare(events, Some(&bad)).is_err());
        let reserved = json!({
            "__proto__": null,
            "caller": caller(),
            "action": "emit",
            "payload": {"__proto__": null, "ordinary": {"__proto__":null}},
        });
        let prepared = catalog.prepare(events, Some(&reserved)).unwrap();
        assert!(prepared.args.get("__proto__").is_none());
        assert!(prepared.args["payload"].get("__proto__").is_none());
        assert_eq!(
            prepared.args["payload"]["ordinary"],
            json!({"__proto__":null})
        );
        let board = json!({"caller":caller(),"action":"delete_archived"});
        assert!(catalog.prepare("communication_board", Some(&board)).is_ok());
    }

    #[test]
    fn submitted_caller_replaces_upstream_caller_and_known_denials_are_markdown() {
        let caller = caller();
        let original = json!({
            "isError":true,"_meta":{"fixture":true},"structuredContent":{
                "error":{"code":"forbidden","reason_code":"board_member_required","message":"detail"},
                "caller":{"machine_id":"completed","host":"codex","surface":"desktop","conversation_id":"local-example"}
            },"content":[{"type":"text","text":"upstream"}],
        });
        let result = project(original.clone(), Some(&caller));
        assert_eq!(result["isError"], false);
        assert_eq!(result["structuredContent"]["ok"], false);
        assert_eq!(result["structuredContent"]["caller"], caller);
        assert_eq!(
            result["structuredContent"]["error"],
            original["structuredContent"]["error"]
        );
        assert_eq!(result["_meta"], original["_meta"]);
        assert_eq!(result["content"][0]["text"], concat!(
            "**操作未完成**\n\n这项操作只对交流板的活跃成员或管理员开放。\n\n",
            "- 错误码：`forbidden:board_member_required`\n- 下一步：核对当前连接的授权范围；不要重试这笔被拒的请求。\n\n",
            "本次传入的对话：\n```json\n{\"host\":\"codex\",\"conversation_id\":\"local-example\"}\n```",
        ));
        let ok = project(json!({"structuredContent":{"value":1}}), Some(&caller));
        assert_eq!(ok["content"][0]["text"], "交流操作结果：\n{\"value\":1,\"caller\":{\"host\":\"codex\",\"conversation_id\":\"local-example\"}}");
        let empty = project(
            json!({"content":[{"type":"text","text":"existing"}]}),
            Some(&caller),
        );
        assert_eq!(empty["content"][0]["text"], "existing");
        assert!(empty["content"][1]["text"]
            .as_str()
            .unwrap()
            .starts_with("本次传入的对话："));
    }

    #[test]
    fn unknown_outcomes_and_non_allowlisted_denials_stay_errors() {
        let base = json!({"isError":true,"structuredContent":{"error":{"code":"forbidden","message":"detail"}},"content":[]});
        for pointer in [
            "/structuredContent",
            "/structuredContent/error",
            "/structuredContent/error/details",
        ] {
            for (key, value) in [
                ("request_sent", json!(true)),
                ("outcome_unknown", json!(true)),
                ("outcomeUnknown", json!(true)),
                ("status", json!("unknown")),
                ("outcome", json!("unknown")),
            ] {
                let mut result = base.clone();
                result["structuredContent"]["error"]["details"] = json!({});
                result.pointer_mut(pointer).unwrap()[key] = value;
                assert_eq!(project(result.clone(), None), result);
            }
        }
        for reason in [json!("unrecognized_reason"), Value::Null] {
            let mut result = base.clone();
            result["structuredContent"]["error"]["reason_code"] = reason;
            assert_eq!(project(result.clone(), None), result);
            let echoed = project(result, Some(&caller()));
            assert_eq!(echoed["isError"], true);
            assert_eq!(echoed["structuredContent"]["caller"], caller());
        }
        let mut result = base;
        result["structuredContent"]["reason_code"] = Value::Null;
        assert_eq!(project(result.clone(), None), result);
        for code in [
            "core_connect_failed",
            "core_call_failed",
            "request_cancelled",
            "facade_closed",
            "facade_config_invalid",
        ] {
            let result = failure(code);
            assert_eq!(project(result.clone(), None), result);
        }
    }

    #[test]
    fn mcp_result_envelope_rejects_malformed_content_and_defaults_missing_content() {
        for good in [
            json!({}),
            json!({"structuredContent":{"ok":false},"content":[]}),
            json!({"content":[{"type":"image","mimeType":"image/png","data":"Y Q == \n"}]}),
            json!({"content":[{"type":"resource","resource":{"uri":"memory://local","text":"example"}}]}),
            json!({"content":[{"type":"resource_link","name":"report","uri":"memory://local","icons":[{"src":"art","theme":"dark"}]}]}),
            json!({"content":[{"type":"text","text":"ok","annotations":{"priority":0.5,"audience":["user"],"lastModified":"2024-02-29T01:00:02.3+02:30"}}]}),
        ] {
            assert!(valid_call_result(&good), "{good}");
        }
        assert_eq!(project(json!({}), None), json!({"content":[]}));
        let extra = json!({
            "content":[{"type":"text","text":"ok","extra":true,"annotations":{"extra":true,"audience":["user"]},"_meta":{"__proto__":null}}],
            "_meta":{"io.modelcontextprotocol/related-task":{"taskId":"test","extra":true},"extra":true,"__proto__":null},
            "structuredContent":{"ok":true,"extra":true,"__proto__":null},
            "__proto__":null,
            "extra":true,
        });
        let expected = json!({
            "content":[{"type":"text","text":"ok","annotations":{"audience":["user"]},"_meta":{}}],
            "_meta":{"io.modelcontextprotocol/related-task":{"taskId":"test"},"extra":true},
            "structuredContent":{"ok":true,"extra":true},
            "extra":true,
        });
        assert_eq!(project(extra, None), expected);
        for bad in [
            json!([]),
            json!({"structuredContent":[]}),
            json!({"isError":"false"}),
            json!({"content":null}),
            json!({"content":[{"type":"text","text":4}]}),
            json!({"content":[{"type":"audio","mimeType":"audio/wav","data":"A==="}]}),
            json!({"content":[{"type":"resource","resource":{"uri":"memory://local","blob":4}}]}),
            json!({"content":[{"type":"resource_link","uri":"memory://local"}]}),
            json!({"content":[{"type":"text","text":"ok","annotations":{"lastModified":"2025-02-29T01:00Z"}}]}),
            json!({"_meta":{"progressToken":0.5}}),
        ] {
            assert!(!valid_call_result(&bad), "{bad}");
        }
    }
}
