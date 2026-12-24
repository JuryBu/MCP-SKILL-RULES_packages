//! Structured business error handling & graceful Markdown formatting (`src/mcp-server.mjs` parity).
//! Routine business errors return `isError: false` with sanitized Markdown + `structuredContent: { ok: false, error: {...} }`
//! so client UIs do not flash harsh red error banners or split collapsed tool groups.

use serde_json::{json, Value};

use crate::serve::http::ToolCallOutput;
use crate::serve::store::StoreError;

#[derive(Debug, Clone)]
pub struct EngineError {
    pub code: String,
    pub message: String,
    pub reason_code: Option<String>,
    pub next_step: Option<String>,
    pub details: Option<Value>,
    pub known_unsent: bool,
    pub expose_message: bool,
}

impl EngineError {
    pub fn new(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
            reason_code: None,
            next_step: None,
            details: None,
            known_unsent: false,
            expose_message: true,
        }
    }

    pub fn with_reason_code(mut self, reason_code: impl Into<String>) -> Self {
        self.reason_code = Some(reason_code.into());
        self
    }

    pub fn with_expose_message(mut self, expose: bool) -> Self {
        self.expose_message = expose;
        self
    }

    pub fn with_known_unsent(mut self, known_unsent: bool) -> Self {
        self.known_unsent = known_unsent;
        self
    }

    pub fn with_next_step(mut self, step: impl Into<String>) -> Self {
        self.next_step = Some(step.into());
        self
    }

    pub fn with_details(mut self, details: Value) -> Self {
        self.details = Some(details);
        self
    }

    pub fn invalid_input(msg: impl Into<String>) -> Self {
        Self::new("invalid_input", msg)
    }

    pub fn forbidden(msg: impl Into<String>) -> Self {
        Self::new("forbidden", msg)
    }

    pub fn not_found(msg: impl Into<String>) -> Self {
        Self::new("message_not_found", msg)
    }

    pub fn from_store(err: StoreError) -> Self {
        match err {
            StoreError::Invalid(raw) => {
                let code = map_store_code(raw);
                let msg = store_detail_message(raw).unwrap_or_else(|| default_message(code).to_string());
                Self::new(code, msg)
            }
            StoreError::Conflict(raw) => {
                let code = map_store_code(raw);
                let msg = store_detail_message(raw).unwrap_or_else(|| default_message(code).to_string());
                Self::new(code, msg)
            }
            StoreError::Schema(msg) => Self::new("internal_error", format!("存储结构校验失败：{msg}"))
                .with_expose_message(false),
            StoreError::Json(_) => Self::new("invalid_input", "参数或存储 JSON 格式无效"),
            StoreError::Sqlite(_) => Self::new("internal_error", "持久化存储暂时不可用，请核对原消息状态"),
        }
    }

    pub fn to_tool_output(&self) -> ToolCallOutput {
        let code = self.code.as_str();
        let next_step = self
            .next_step
            .as_deref()
            .unwrap_or_else(|| default_next_step(code));
        let mut err_obj = serde_json::Map::new();
        err_obj.insert("code".to_string(), json!(self.code));
        err_obj.insert("message".to_string(), json!(self.message));
        if self.expose_message {
            err_obj.insert("expose_message".to_string(), json!(true));
        }
        if let Some(ref rc) = self.reason_code {
            err_obj.insert("reason_code".to_string(), json!(rc));
        }
        if let Some(ref ns) = self.next_step {
            err_obj.insert("next_step".to_string(), json!(ns));
        }
        if let Some(ref d) = self.details {
            err_obj.insert("details".to_string(), d.clone());
        }
        let structured = json!({
            "ok": false,
            "error": Value::Object(err_obj),
        });
        let label = match self.reason_code.as_deref() {
            Some(rc) if !rc.is_empty() => format!("{}:{rc}", self.code),
            _ => self.code.clone(),
        };
        let text = format!(
            "**操作未完成**\n\n{}\n\n- 错误码：`{}`\n- 下一步：{}",
            self.message, label, next_step
        );
        ToolCallOutput {
            // Upstream HTTP MCP server returns `isError: true` (matching `src/mcp-server.mjs`),
            // allowing `comm-core facade` to transform allowlisted business codes into graceful
            // `isError: false` Markdown while preserving true protocol/unknown failures.
            is_error: true,
            structured_content: structured,
            text,
        }
    }
}

pub fn ok_output(payload: Value) -> ToolCallOutput {
    let serialized = serde_json::to_string(&payload).unwrap_or_else(|_| "{}".to_string());
    ToolCallOutput {
        is_error: false,
        structured_content: payload,
        text: format!("交流操作结果：\n{serialized}"),
    }
}

pub fn ok_output_with_text(payload: Value, text: String) -> ToolCallOutput {
    ToolCallOutput {
        is_error: false,
        structured_content: payload,
        text,
    }
}

fn map_store_code(raw: &str) -> &str {
    match raw {
        "ack_processing_not_recipient" => "forbidden",
        "contact_not_found" => "contact_not_found",
        "contact_limit" => "contact_limit",
        "contact_alias_conflict" => "contact_alias_conflict",
        "shared_alias_reserved" => "shared_alias_reserved",
        "invalid_cursor" => "invalid_cursor",
        "dedupe_conflict" => "dedupe_conflict",
        "invalid_reply" => "invalid_reply",
        "reply_not_found" => "reply_not_found",
        "delivery_mismatch" => "delivery_mismatch",
        "processing_conflict" => "processing_conflict",
        "invalid_state" => "invalid_state",
        "binding_changed" => "binding_changed",
        "message_not_found" => "message_not_found",
        "board_not_found" => "board_not_found",
        "board_archived" | "board_already_archived" | "board_not_archived" => "board_archived",
        "board_post_conflict" => "board_post_conflict",
        "board_quota_exceeded" => "board_quota_exceeded",
        "board_file_too_large" => "board_file_too_large",
        "board_deleted_tombstone" => "board_not_found",
        "event_subscription_not_found" => "event_subscription_not_found",
        "event_subscription_completed" => "event_subscription_completed",
        "event_subscription_limit" => "event_subscription_limit",
        "event_alias_conflict" => "event_alias_conflict",
        "event_backpressure" => "event_backpressure",
        "subscription_unsubscribed" => "subscription_unsubscribed",
        "relay_outbox_full" => "relay_outbox_full",
        "contact_group_not_direct_target" => "contact_group_not_direct_target",
        "forbidden" | "invalid_input" | "unsupported_op" | "target_not_found" => raw,
        _ => "invalid_input",
    }
}

fn store_detail_message(raw: &str) -> Option<String> {
    let msg = match raw {
        "board_body_too_large" => "交流板正文超出允许大小上限",
        "board_too_many_files" => "交流板单帖附件数量超出上限",
        "board_post_empty" => "交流板发帖正文与附件不能同时为空",
        "board_member_not_active" => "当前对话在交流板中未处于活跃订阅状态",
        "board_member_limit" => "交流板成员数量已达上限",
        "board_member_not_found" => "交流板中未找到指定成员",
        "board_already_exists" => "交流板标识已存在",
        "board_outbox_full" => "跨机交流板同步队列已满，请稍后重试",
        "board_version_mismatch" => "交流板状态版本已变化，请先读取最新状态后再试",
        "board_seq_gap" => "交流板帖子序号不连续，等待补齐同步",
        "board_host_mismatch" => "交流板宿主机器信息与本地记录不一致",
        "event_backpressure" => "事件投递队列积压已达上限，请先消费或清理积压投递",
        "event_subscription_completed" => "该一次性事件订阅已完成触发配额并自动收尾，如需再次监听请新建订阅",
        "event_subscription_stale" => "事件订阅已被并发修改，请重新读取后再操作",
        "event_target_count" => "事件订阅目标数量须在 1 至 16 之间",
        "cancel_pending_on_unsubscribe_self_only" => {
            "cancel_pending_on_unsubscribe 仅限目标为当前对话本人的自提醒订阅"
        }
        "invalid_contact_note" => "联系人备注格式无效或超出长度上限",
        "invalid_contact_address" => "联系人目标地址格式无效",
        "channel_binding_conflict" | "binding_conflict" => "窗口或对话绑定代次已变更，请先 get 核对最新 generation",
        "note" => "备注 note 文本为空或超出字节上限",
        "processing" => "processing 状态值无效（仅支持 processing/done/failed）",
        "batch_record_size" => "单批事件记录条数超出上限",
        "max_triggers" => "max_triggers 须为大于等于 1 的整数",
        _ => {
            // Preserve concrete field/reason identifier when store rejects a specific parameter name.
            if !raw.is_empty()
                && raw.len() <= 64
                && raw.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | ' '))
                && map_store_code(raw) == "invalid_input"
                && raw != "invalid_input"
            {
                return Some(format!("参数或字段 `{raw}` 未通过校验，请核对取值与大小限制"));
            }
            return None;
        }
    };
    Some(msg.to_string())
}

pub fn default_message(code: &str) -> &'static str {
    match code {
        "invalid_input" => "调用参数无效，请核对工具参数与大小限制",
        "invalid_cursor" => "游标无效，请使用当前消息返回的游标",
        "caller_mismatch" => "来源对话与当前连接授权不一致",
        "contacts_unavailable" => "本机通讯录尚未启用",
        "shared_alias_reserved" => "此别名已用于本机共有联系人或分组，请另取个人别名",
        "contact_alias_conflict" => "别名有重名或已用于另一地址，请核对原联系人",
        "contact_not_found" => "这本通讯录里没有该联系人或分组",
        "contact_group_not_direct_target" => "这是通讯录分组，请先用 communication_contacts 展开选择具体对话，不能直接作为目标或收件人",
        "contact_limit" => "个人通讯录已达到容量上限，请先移除不用的联系人",
        "board_not_direct_target" => "交流板需要使用交流板入口，不能作为对话收件人",
        "board_unavailable" => "本机尚未启用交流板",
        "board_not_found" => "没有可访问的交流板，请核对板代号或地址",
        "board_archived" => "交流板已归档，请核对已有权限与板状态",
        "board_post_conflict" => "这条发帖标识已用于另一份内容，请查原帖",
        "board_file_too_large" => "附件超过交流板单文件限制",
        "board_quota_exceeded" => "交流板已达到文件容量上限，请核对现有用量",
        "events_unavailable" => "本机事件订阅尚未启用",
        "event_subscription_not_found" => "未找到本对话的事件订阅",
        "event_subscription_completed" => "该一次性事件订阅已完成触发配额并自动收尾，如需再次监听请新建订阅",
        "event_subscription_paused" => "该事件订阅已暂停，请先恢复后再拉取",
        "event_subscription_limit" => "本对话事件订阅数已达上限，请先退订不用的订阅",
        "event_alias_conflict" => "此事件订阅别名已被本对话其它订阅占用",
        "event_loop_detected" => "自定义事件因果链跳数超过上限(4)，已拦截防循环",
        "provider_unavailable" => "本机未启用此事件来源",
        "forbidden" => "当前连接没有这项操作的授权",
        "binding_changed" => "目标绑定已经变化，请重新解析目标",
        "dedupe_conflict" => "去重键与已有消息参数不一致，请更换新的 dedupe_key 或保持原请求参数查询",
        "invalid_reply" => "in_reply_to 只能填写当前对话作为接收方收到的有效入站 message_id（不可填自己发出的消息，且 target 须对应原发送方）；普通发送可省略 in_reply_to",
        "reply_not_found" => "未找到 in_reply_to 指定的原消息，请核对入站 message_id",
        "delivery_mismatch" => "处理确认的 delivery_id 与当前接收对话的原投递记录不一致，请先用 get_message 核对",
        "processing_conflict" => "该消息已完成终态处理确认，不可逆转修改为其它状态",
        "invalid_state" => "当前投递状态尚不支持该处理确认操作，请先用 get_message 核对投递状态",
        "target_not_found" => "未找到匹配的目标对话或地址需要明确 surface，请核对 host 与 conversation_id",
        "message_not_found" | "not_found" => "没有找到可访问的消息或目标",
        "unsupported_op" => "当前对端还不支持这项操作",
        "server_closed" => "服务正在关闭，等待已经结束",
        "request_cancelled" => "请求已取消，已持久化的消息可继续查询原投递状态",
        _ => "服务暂时无法完成操作，请核对原消息状态",
    }
}

fn default_next_step(code: &str) -> &'static str {
    match code {
        "invalid_input" => "核对参数、对象或状态，修正后再发起一次调用；不要自动重试原请求。",
        "dedupe_conflict" => "保留原去重键查询原消息，或更换新的 dedupe_key 发起新消息。",
        "target_not_found" | "binding_changed" => "请先用 communication_resolve_target 或 communication_contacts 核对目标地址。",
        "contact_group_not_direct_target" => "请先用 communication_contacts(action=\"list\", group=\"...\") 展开选择具体对话。",
        "forbidden" => "核对 caller 身份与目标授权范围后再试。",
        "processing_conflict" | "invalid_state" | "delivery_mismatch" => "先调用 communication_get_message 核对当前消息与投递状态。",
        "file_locked" | "file_changed" | "file_json_incomplete" => "等待文件写入完成后由下次轮询自动重读，无需重建订阅。",
        "file_too_large" => "请缩小目标 JSON 文件体积，或改用 format=\"modified\" 监听变更。",
        _ => "核对参数与原消息状态后再决定下一步，避免盲目换键重发。",
    }
}

pub fn send_status_hint(status: &str) -> &'static str {
    match status {
        "accepted" => "传输已接纳（尚未代表对端处理完成，可按 query_hint.get_message 或 query_hint.wait 查询处理与回复）",
        "prepared" => "消息已持久化入队，尚未证实对端收到（可按 query_hint.get_message 或 query_hint.wait 跟进投递状态）",
        "dispatching" => "消息正在投递中，尚未证实对端收到（可按 query_hint.get_message 或 query_hint.wait 跟进投递状态）",
        "unknown" => "投递结果尚未确认，请保持原去重键并按 query_hint.get_message 或 query_hint.wait 查询原消息状态，勿盲目重发",
        "failed_before_send" => "消息在发送前已失败，尚未送达对端（可按 query_hint.get_message 查看失败原因）",
        "expired" => "消息已超过有效期，未继续投递（可按 query_hint.get_message 查看状态）",
        "unsupported" => "目标当前暂不支持该投递策略，消息已保存（可按 query_hint.get_message 查看状态）",
        _ => "消息投递失败（可按 query_hint.get_message 查看失败原因）",
    }
}
