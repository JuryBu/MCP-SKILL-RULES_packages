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
                echo_caller: !feature.is_null() || name == "communication_manage_pending",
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
        let invalid_with = |reason: &str| {
            project(failure_with_detail("invalid_input", reason, None), None)
        };
        let input = arguments
            .filter(|value| value.is_object())
            .ok_or_else(|| invalid_with("工具参数必须是 JSON 对象"))?;
        let mut args = Cow::Borrowed(input);
        if input.get("__proto__").is_some() {
            strip_record_prototype(args.to_mut());
        }
        let rule = if name == "communication_ack_processing" {
            if let Some(note) = input.get("note") {
                let raw = note
                    .as_str()
                    .filter(|note| note.len() <= 1200)
                    .ok_or_else(|| invalid_with("字段 `note` 必须是长度不超过 1200 字节的字符串"))?;
                let trimmed = trim_js(raw);
                if trimmed.is_empty() || trimmed.chars().count() > 280 {
                    return Err(invalid_with("字段 `note` 去除空白后须为 1～280 个字符"));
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
        let caller = args
            .get("caller")
            .ok_or_else(|| invalid_with("缺少必填字段 `caller`（须包含 host 与 conversation_id）"))?;
        if caller["conversation_id"].as_str() == Some("*") {
            return Err(invalid_with("字段 `caller.conversation_id` 必须填写真实对话 ID，不能传 `*`"));
        }
        if let Err(reason) = validate_schema(schema, &args, rule, "") {
            return Err(invalid_with(&reason));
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

fn join_field_path(base: &str, seg: &str) -> String {
    if base.is_empty() {
        seg.to_owned()
    } else {
        format!("{base}.{seg}")
    }
}

fn validate_schema(schema: &Value, value: &Value, rule: SchemaRule, path: &str) -> Result<(), String> {
    let Some(keywords) = schema.as_object() else {
        return Err("工具 Schema 配置无效".to_owned());
    };
    let field_label = if path.is_empty() { "参数" } else { path };
    for (keyword, constraint) in keywords {
        match keyword.as_str() {
            "type" => {
                let ok = match constraint.as_str() {
                    Some("object") => value.is_object(),
                    Some("array") => value.is_array(),
                    Some("string") => value.is_string(),
                    Some("integer") => safe_integer(value),
                    Some("boolean") => value.is_boolean(),
                    Some("null") => value.is_null(),
                    _ => false,
                };
                if !ok {
                    let expected = constraint.as_str().unwrap_or("valid");
                    return Err(format!("字段 `{field_label}` 类型不符，期望 `{expected}`"));
                }
            }
            "enum" => {
                let arr = constraint.as_array().unwrap();
                if !arr.contains(value) {
                    let choices: Vec<String> = arr
                        .iter()
                        .take(10)
                        .filter_map(|v| v.as_str().map(|s| format!("`{s}`")))
                        .collect();
                    return Err(if choices.is_empty() {
                        format!("字段 `{field_label}` 取值不在允许枚举内")
                    } else {
                        format!("字段 `{field_label}` 取值无效，仅支持：{}", choices.join(" / "))
                    });
                }
            }
            "required" => {
                if let Some(object) = value.as_object() {
                    for name in constraint.as_array().unwrap() {
                        let req = name.as_str().unwrap();
                        if !object.contains_key(req) {
                            let full = join_field_path(path, req);
                            return Err(format!("缺少必填字段 `{full}`"));
                        }
                    }
                }
            }
            "additionalProperties" => {
                if constraint.as_bool() != Some(true) {
                    if let Some(object) = value.as_object() {
                        for name in object.keys() {
                            if schema["properties"].get(name).is_none() {
                                let full = join_field_path(path, name);
                                return Err(format!("包含未定义的多余字段 `{full}`"));
                            }
                        }
                    }
                }
            }
            "properties" => {
                if let Some(object) = value.as_object() {
                    for (name, field) in constraint.as_object().unwrap() {
                        if let Some(provided) = object.get(name) {
                            let child = match (rule, name.as_str()) {
                                (SchemaRule::AckArguments, "note") => SchemaRule::AckNote,
                                _ => SchemaRule::Standard,
                            };
                            let full = join_field_path(path, name);
                            validate_schema(field, provided, child, &full)?;
                        }
                    }
                }
            }
            "items" => {
                if let Some(items) = value.as_array() {
                    for (idx, item) in items.iter().enumerate() {
                        let full = format!("{field_label}[{idx}]");
                        validate_schema(constraint, item, SchemaRule::Standard, &full)?;
                    }
                }
            }
            "minItems" => {
                if let Some(items) = value.as_array() {
                    let min = constraint.as_u64().unwrap();
                    if (items.len() as u64) < min {
                        return Err(format!("数组 `{field_label}` 至少需要 {min} 项"));
                    }
                }
            }
            "maxItems" => {
                if let Some(items) = value.as_array() {
                    let max = constraint.as_u64().unwrap();
                    if (items.len() as u64) > max {
                        return Err(format!("数组 `{field_label}` 最多允许 {max} 项"));
                    }
                }
            }
            "minLength" => {
                if let Some(text) = value.as_str() {
                    let minimum = constraint.as_u64().unwrap();
                    let ok = if minimum == 1 && schema.get("maxLength").is_some() {
                        !trim_js(text).is_empty()
                    } else {
                        text.chars().count() as u64 >= minimum
                    };
                    if !ok {
                        return Err(format!("字段 `{field_label}` 不能为空（最少 {minimum} 个字符）"));
                    }
                }
            }
            "maxLength" => {
                if let Some(text) = value.as_str() {
                    let max = constraint.as_u64().unwrap();
                    let length = text.chars().count();
                    if (length as u64) > max {
                        return Err(format!("字段 `{field_label}` 字符数超出上限（最大 {max} 字）"));
                    }
                }
            }
            "minimum" => {
                if let Some(number) = value.as_f64() {
                    let min = constraint.as_f64().unwrap();
                    if number < min {
                        return Err(format!("字段 `{field_label}` 数值不能小于 {min}"));
                    }
                }
            }
            "maximum" => {
                if let Some(number) = value.as_f64() {
                    let max = constraint.as_f64().unwrap();
                    if number > max {
                        return Err(format!("字段 `{field_label}` 数值不能大于 {max}"));
                    }
                }
            }
            "anyOf" => {
                let variants = constraint.as_array().unwrap();
                if !variants
                    .iter()
                    .any(|branch| validate_schema(branch, value, rule, path).is_ok())
                {
                    return Err(format!("字段 `{field_label}` 不符合任一允许的格式定义"));
                }
            }
            "oneOf" => {
                let variants = constraint.as_array().unwrap();
                let hits = variants
                    .iter()
                    .filter(|branch| validate_schema(branch, value, rule, path).is_ok())
                    .count();
                if hits != 1 {
                    return Err(format!("字段 `{field_label}` 格式不符合唯一匹配要求"));
                }
            }
            "description" | "default" => {}
            _ => return Err(format!("字段 `{field_label}` 校验规则不受支持")),
        }
    }
    Ok(())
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

pub(super) fn failure_with_detail(code: &str, message: &str, next_step: Option<&str>) -> Value {
    let mut err_obj = Map::new();
    err_obj.insert("code".to_owned(), json!(code));
    err_obj.insert("message".to_owned(), json!(message));
    err_obj.insert("expose_message".to_owned(), json!(true));
    if let Some(next) = next_step {
        err_obj.insert("next_step".to_owned(), json!(next));
    }
    json!({
        "isError": true,
        "structuredContent": { "error": Value::Object(err_obj) },
        "content": text_content(format!("{message}（{code}）")),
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
        "event_subscription_completed" => (
            "该一次性事件订阅已完成触发配额并自动收尾。",
            "如需继续监听请新建事件订阅，无需恢复已完成的旧订阅。",
        ),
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
        "binding_changed" => ("目标绑定已变更，请先核对最新绑定信息。", CHECK_ORIGINAL),
        "delivery_in_flight" => (
            "消息正在投递途中，暂不可编辑或撤回。",
            "稍后调用 communication_get_message 核对消息是否已送达或回到待发队列。",
        ),
        "revision_conflict" => (
            "消息版本已变化，与期望的 edit_revision 不一致。",
            "先调用 communication_manage_pending(action=\"list\") 或 communication_get_message 核对最新 edit_revision 后再试。",
        ),
        "control_id_conflict" => (
            "相同 control_id 已被不同参数或操作占用，拒绝重复执行。",
            "请更换新的 control_id，或严格保持原参数重试。",
        ),
        "remote_not_staged" => (
            "远端收件机队列中未找到对应待发消息，可能已投递、已撤回或尚未到达。",
            "请先调用 communication_get_message 核对原消息状态。",
        ),
        "control_route_unavailable" => (
            "跨机消息控制通道（云中转/局域网）暂不可用，且禁止降级走 QQ 控制。",
            "请等待云中转恢复后重试，或核对跨机中继通道状态。",
        ),
        "invalid_reply" => ("引用回复目标无效（仅可强回复发给当前对话的原入站消息；回复猫猫连线或软引用请改用 reference_message_id）。", CHECK_INPUT),
        "reply_not_found" => ("未找到 in_reply_to 指定的原消息。", CHECK_INPUT),
        "delivery_mismatch" => ("处理确认的 delivery_id 与原投递记录不一致。", CHECK_ORIGINAL),
        "contact_limit" => ("个人通讯录已达到容量上限。", CHECK_ORIGINAL),
        "contact_group_not_direct_target" => ("这是通讯录分组，请先展开选择具体对话。", CHECK_INPUT),
        "board_file_too_large" => ("附件超过交流板单文件大小上限。", CHECK_INPUT),
        "board_not_direct_target" => ("交流板不能作为私聊消息收件人，请改用 communication_board。", CHECK_INPUT),
        "board_unavailable" => ("本机尚未启用交流板功能。", CHECK_ORIGINAL),
        "contacts_unavailable" => ("本机尚未启用通讯录功能。", CHECK_ORIGINAL),
        "events_unavailable" => ("本机尚未启用事件订阅功能。", CHECK_ORIGINAL),
        "event_backpressure" => ("事件投递队列积压已达上限，请先消费或清理积压投递。", CHECK_ORIGINAL),
        "event_emit_partial_failure" => (
            "事件写入部分订阅时发生存储失败，已命中的其他订阅保留生效。",
            "先检查返回的 event_id 与已入队统计，切勿更换 event_id 整组重发。",
        ),
        "event_loop_detected" => ("自定义事件因果链跳数超过上限，已拦截防循环。", CHECK_INPUT),
        "provider_unavailable" => ("本机未启用或不支持该事件来源。", CHECK_INPUT),
        "file_locked" => ("目标事件文件正被占用，本次未推进读取位置。", "稍等后重试或等待下次轮询自动重读。"),
        "file_read_failed" => ("无法读取事件文件，请检查路径是否存在及文件权限。", CHECK_INPUT),
        "file_json_incomplete" => ("事件 JSON 文件尚未写完整或格式有误，已保留原读取位置。", "稍等写完后由下次轮询自动重读。"),
        "file_too_large" => ("事件 JSON 文件超过 16 MiB 流式校验上限，已跳过读取并进入退避。", "请缩小目标 JSON 文件，或改用 format=\"modified\" 监听变更。"),
        "file_changed" => ("读取事件文件时内容被改写，已保留原读取位置。", "稍等下次轮询自动重读。"),
        "message_not_recipient" => ("当前对话不是该消息的接收方，无法提交处理确认。", CHECK_CALLER),
        "channel_not_enabled" => ("本机尚未启用该外部消息渠道。", CHECK_ORIGINAL),
        "channel_content_unavailable" => (
            "暂无法读取该渠道窗口内容，请检查网关状态。",
            "请检查本机 QQ 网关或 OneBot 运行状态后再试。",
        ),
        "invalid_attachment_ref" => ("附件引用无效或已过期，请先重新读取窗口消息获取新引用。", CHECK_INPUT),
        "channel_download_state_unavailable" => (
            "本机渠道附件下载入口暂不可用。",
            "请检查本机 QQ 网关运行状态或目标目录后再试。",
        ),
        "relay_transport_busy" => ("跨机中继通道暂时繁忙，本次请求尚未发出，请稍后重试。", "等待几秒后重试。"),
        "relay_route_not_found" => ("未找到目标机器的跨机中继路由。", CHECK_INPUT),
        "host_snapshot_unavailable" => (
            "暂无法读取目标对话近期快照，请核对宿主运行状态与读取授权。",
            "请核对目标宿主状态或读取权限；读取本机对话原文可改用 memory-store 的 conversation_read_original。",
        ),
        "host_list_unavailable" => (
            "暂无法读取目标宿主对话列表，请核对宿主运行状态与读取授权。",
            "请核对目标宿主是否运行；读取本机对话列表也可改用 memory-store 的 conversation_read_original。",
        ),
        "remote_timeout" => ("跨机查询超时，未确认远端返回结果。", "稍后重新查询目标状态。"),
        "relay_provider_error" => ("跨机中继服务返回错误，请核对通道状态。", CHECK_ORIGINAL),
        "unsupported_op" => ("当前目标或事件来源不支持此操作。", CHECK_INPUT),
        "mixed_channel_recipients_not_allowed" => ("单次群发不能同时混排人类聊天窗口与模型对话。", CHECK_INPUT),
        "subscription_unsubscribed" => ("原事件订阅已退订，对应待发提醒已自动取消。", CHECK_ORIGINAL),
        "relay_outbox_full" => ("跨机发件队列已满，请等待积压投递消化后再试。", CHECK_ORIGINAL),
        "payload_too_large" => ("请求体超过单次传输上限，本次调用尚未执行。", CHECK_INPUT),
        "core_busy" => ("交流核心当前繁忙或正在热切，本次请求尚未执行，可稍后重试。", "等待几秒后重试，或确认本机交流核心状态。"),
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
        "sensitive_path_blocked" => "目标路径命中敏感凭据、密钥或数据库保护规则，已禁止外发或监听。",
        "path_not_in_allowed_roots" => "目标路径不在当前显式收窄的允许目录范围内。",
        "unc_or_device_path_blocked" => "不允许访问网络共享、映射网络盘或设备路径。",
        "symlink_not_allowed" => "不允许读取或监听符号链接或重解析点路径。",
        "private_storage_blocked" => "不允许直接读取交流板内部私有存储目录内的文件。",
        "host_list_not_authorized" => "当前连接未获读取该宿主对话列表的授权。",
        "host_snapshot_not_authorized" => "当前连接未获读取该对话近期快照的授权。",
        "events_not_authorized" => "当前连接未获事件订阅使用授权。",
        "boards_not_authorized" => "当前连接未获交流板使用授权。",
        "channel_not_authorized" => "当前连接无权读取或下载该渠道内容。",
        _ => return None,
    })
}

fn is_safe_display_text(msg: &str, max_chars: usize) -> bool {
    if msg.is_empty() || msg.chars().count() > max_chars {
        return false;
    }
    let lower = msg.to_ascii_lowercase();
    const FORBIDDEN_MARKERS: [&str; 17] = [
        "bearer ",
        "authorization:",
        "stack backtrace",
        "panicked at",
        "sqlite",
        "rusqlite",
        "constraint failed",
        "token=",
        "secret=",
        "\\\\?\\",
        "c:\\",
        "d:\\",
        "c:/",
        "d:/",
        "/users/",
        "/home/",
        "os error ",
    ];
    !FORBIDDEN_MARKERS.iter().any(|m| lower.contains(m))
}

fn safe_exposed_message(error: &Value) -> Option<&str> {
    if error.get("expose_message").and_then(Value::as_bool) != Some(true) {
        return None;
    }
    let msg = error.get("message").and_then(Value::as_str)?.trim();
    is_safe_display_text(msg, 600).then_some(msg)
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

fn business_failure_text(result: &Map<String, Value>) -> Option<(String, String)> {
    let state = result.get("structuredContent")?;
    let error = state.get("error")?;
    let code = error["code"].as_str()?;
    let (mut description, default_next) = business_guide(code)?;
    let next = error
        .get("next_step")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| is_safe_display_text(s, 300))
        .unwrap_or(default_next);
    if result.get("isError").and_then(Value::as_bool) != Some(true)
        || state["ok"].as_bool() == Some(true)
    {
        return None;
    }
    let details = &error["details"];
    if code == "control_outcome_unknown"
        || [state, error, details].iter().any(|fields| {
            fields["request_sent"].as_bool() == Some(true)
                || fields["outcome_unknown"].as_bool() == Some(true)
                || fields["outcomeUnknown"].as_bool() == Some(true)
                || fields["status"].as_str() == Some("unknown")
                || fields["outcome"].as_str() == Some("unknown")
                || fields["outcome"].as_str() == Some("control_outcome_unknown")
        })
        || state.get("reason_code").is_some()
        || details.get("reason_code").is_some()
    {
        return None;
    }
    let exposed = safe_exposed_message(error);
    let label = match error.get("reason_code") {
        None => {
            if let Some(msg) = exposed {
                description = msg;
            }
            code.to_owned()
        }
        Some(reason) if code == "forbidden" => {
            let reason = reason.as_str()?;
            let fallback_desc = denial_description(reason)?;
            description = exposed.unwrap_or(fallback_desc);
            format!("{code}:{reason}")
        }
        Some(reason) => {
            let reason = reason.as_str().filter(|r| !r.trim().is_empty())?;
            if let Some(msg) = exposed {
                description = msg;
            } else {
                return None;
            }
            format!("{code}:{reason}")
        }
    };
    let mut text =
        format!("**操作未完成**\n\n{description}\n\n- 错误码：`{label}`\n- 下一步：{next}");
    if let Some(caller) = state.get("caller").filter(|caller| js_truthy(caller)) {
        text.push_str(&format!(
            "\n\n本次传入的对话：\n```json\n{}\n```",
            caller_json(caller)
        ));
    }
    Some((text, description.to_owned()))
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
    if let Some((text, safe_desc)) = business_failure_text(fields) {
        let sc = fields.get_mut("structuredContent").unwrap();
        sc["ok"] = Value::Bool(false);
        if let Some(err_obj) = sc.get_mut("error").and_then(Value::as_object_mut) {
            // Ensure unsafe raw backend error strings never remain in structuredContent.error.message.
            let raw_msg = err_obj.get("message").and_then(Value::as_str).unwrap_or("");
            if !is_safe_display_text(raw_msg, 600) {
                err_obj.insert("message".to_owned(), Value::String(safe_desc));
            }
            if let Some(ns) = err_obj.get("next_step").and_then(Value::as_str) {
                if !is_safe_display_text(ns, 300) {
                    err_obj.remove("next_step");
                }
            }
        }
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
        for (bad, expected_hint) in [
            (None, "JSON 对象"),
            (Some(json!([])), "JSON 对象"),
            (Some(arguments), "action"),
            (
                Some(json!({"caller":{"host":"codex","conversation_id":"*"}})),
                "caller.conversation_id",
            ),
        ] {
            let err = base
                .prepare("communication_get_status", bad.as_ref())
                .unwrap_err();
            assert_eq!(err["isError"], false);
            assert_eq!(err["structuredContent"]["ok"], false);
            assert_eq!(err["structuredContent"]["error"]["code"], "invalid_input");
            assert!(err["structuredContent"].get("caller").is_none());
            assert!(
                err["content"][0]["text"]
                    .as_str()
                    .unwrap_or("")
                    .contains(expected_hint),
                "expected field hint `{expected_hint}` in {}",
                err["content"][0]["text"]
            );
        }
        let wildcard = json!({"action":"list","caller":{"host":"codex","conversation_id":"*"}});
        let wc_err = catalog()
            .prepare("communication_contacts", Some(&wildcard))
            .unwrap_err();
        assert_eq!(wc_err["isError"], false);
        assert_eq!(wc_err["structuredContent"]["ok"], false);
        assert_eq!(wc_err["structuredContent"]["error"]["code"], "invalid_input");
        assert!(wc_err["structuredContent"].get("caller").is_none());
        assert!(wc_err["content"][0]["text"]
            .as_str()
            .unwrap_or("")
            .contains("caller.conversation_id"));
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
        let mut args = json!({"caller":{"host":"界".repeat(64),"conversation_id":"id"}});
        assert!(catalog
            .prepare("communication_get_status", Some(&args))
            .is_ok());
        for host in ["界".repeat(65), "\u{feff}".to_owned()] {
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

    #[test]
    fn exposed_backend_messages_and_schema_field_errors_are_transparent() {
        let catalog = catalog();
        // 1) Schema failure must point to the exact offending field rather than a blind generic message
        let bad_enum = catalog
            .prepare(
                "communication_events",
                Some(&json!({
                    "caller": caller(),
                    "action": "subscribe",
                    "provider": "bad_provider"
                })),
            )
            .unwrap_err();
        let text = bad_enum["content"][0]["text"].as_str().unwrap();
        assert!(text.contains("provider"), "expected offending field name in: {text}");
        assert_eq!(bad_enum["isError"], false);
        assert_eq!(bad_enum["structuredContent"]["ok"], false);

        let extra_field = catalog
            .prepare(
                "communication_events",
                Some(&json!({
                    "caller": caller(),
                    "action": "list",
                    "mystery_param": 1
                })),
            )
            .unwrap_err();
        let extra_text = extra_field["content"][0]["text"].as_str().unwrap();
        assert!(extra_text.contains("mystery_param"), "expected extra field name in: {extra_text}");

        // 2) New Plan 16 schema fields pass facade preparation
        assert!(catalog
            .prepare(
                "communication_events",
                Some(&json!({
                    "caller": caller(),
                    "action": "subscribe",
                    "alias": "中文任务完成钩子",
                    "provider": "webhook",
                    "note": "",
                    "summary": "",
                    "max_triggers": 1,
                    "source": { "topic_pattern": "devin.blind.**" }
                }))
            )
            .is_ok());
        assert!(catalog
            .prepare(
                "communication_events",
                Some(&json!({
                    "caller": caller(),
                    "action": "test_match",
                    "topic": "sandbox.run.succeeded",
                    "payload": { "state": "succeeded" },
                    "match": { "conditions": [{ "field": "state", "op": "eq", "value": "succeeded" }] }
                }))
            )
            .is_ok());
        assert!(catalog
            .prepare(
                "communication_send_message",
                Some(&json!({
                    "caller": caller(),
                    "target": { "contact": "主人私聊" },
                    "text": "hello",
                    "delivery_policy": "when_idle",
                    "expires_at": null,
                    "reference_message_id": "msg-soft-ref-1"
                }))
            )
            .is_ok());
        assert!(catalog
            .prepare(
                "communication_list_conversations",
                Some(&json!({ "caller": caller(), "query": "巡查" }))
            )
            .is_ok());
        assert!(catalog
            .prepare(
                "communication_board",
                Some(&json!({ "caller": caller(), "action": "list", "status": "active", "offset": 0 }))
            )
            .is_ok());

        // 3) Upstream exposed error message surfaces cleanly instead of getting wiped into generic text
        let exposed_err = json!({
            "isError": true,
            "structuredContent": {
                "error": {
                    "code": "forbidden",
                    "reason_code": "sensitive_path_blocked",
                    "message": "文件命中敏感凭据保护规则，请改用普通事件文件",
                    "expose_message": true,
                    "next_step": "请改选非敏感路径后再订阅。"
                }
            },
            "content": []
        });
        let projected = project(exposed_err, Some(&caller()));
        assert_eq!(projected["isError"], false);
        assert_eq!(projected["structuredContent"]["ok"], false);
        let projected_text = projected["content"][0]["text"].as_str().unwrap();
        assert!(projected_text.contains("文件命中敏感凭据保护规则"));
        assert!(projected_text.contains("forbidden:sensitive_path_blocked"));
        assert!(projected_text.contains("请改选非敏感路径后再订阅"));

        // 4) Plan 19 local_file json transient / oversized error codes project as soft business Markdown
        for code in ["file_json_incomplete", "file_too_large"] {
            let err_payload = json!({
                "isError": true,
                "structuredContent": {
                    "error": {
                        "code": code,
                        "message": "detail"
                    }
                },
                "content": []
            });
            let out = project(err_payload, Some(&caller()));
            assert_eq!(out["isError"], false, "expected soft markdown for {code}");
            assert_eq!(out["structuredContent"]["ok"], false);
            assert_eq!(out["structuredContent"]["error"]["code"], code);
        }

        // 5) Host snapshot / list structured reason_code errors project as soft business Markdown,
        //    while download outcome_unknown MUST stay hard `isError: true`.
        for (code, reason_code, msg, next) in [
            (
                "host_snapshot_unavailable",
                "codex_snapshot_not_allowed",
                "Codex 本地控制代理未放行该对话快照读取",
                "读取本机对话原文可改用 memory-store 的 conversation_read_original。",
            ),
            (
                "host_list_unavailable",
                "host_unsupported",
                "当前交流核心暂不支持列出 Windsurf/Devin 对话列表",
                "读取本机 Windsurf 对话列表请改用 memory-store（dataChain=\"windsurf\"）。",
            ),
            (
                "host_list_unavailable",
                "antigravity_rpc_failed",
                "Antigravity 本地服务全部查询失败，暂无法获取对话列表",
                "请检查 Antigravity 服务状态后重试。",
            ),
        ] {
            let err_payload = json!({
                "isError": true,
                "structuredContent": {
                    "error": {
                        "code": code,
                        "reason_code": reason_code,
                        "message": msg,
                        "expose_message": true,
                        "next_step": next
                    }
                },
                "content": []
            });
            let out = project(err_payload, Some(&caller()));
            assert_eq!(out["isError"], false, "expected soft markdown for {code}:{reason_code}");
            assert_eq!(out["structuredContent"]["ok"], false);
            let txt = out["content"][0]["text"].as_str().unwrap();
            assert!(txt.contains(&format!("{code}:{reason_code}")));
            assert!(txt.contains(msg));
            assert!(txt.contains(next));
        }

        let unknown_dl = json!({
            "isError": true,
            "structuredContent": {
                "error": {
                    "code": "channel_download_outcome_unknown",
                    "reason_code": "upstream_unconfirmed",
                    "message": "附件下载请求已发往本机 QQ 网关，但超时或断流导致结果未确认",
                    "expose_message": true,
                    "details": { "outcome_unknown": true },
                    "next_step": "请先检查 destination_dir 与原消息状态，勿盲目自动重下。"
                }
            },
            "content": []
        });
        let projected_dl = project(unknown_dl, Some(&caller()));
        assert_eq!(
            projected_dl["isError"], true,
            "outcome_unknown download failure must stay hard isError: true"
        );
    }
}
