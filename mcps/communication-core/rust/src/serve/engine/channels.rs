//! Channel tools (`communication_read_channel_messages`, `communication_download_attachment`,
//! `communication_manage_channel_binding`) backed by native NapCat MCP + OneBot v11 HTTP + CoreStore.

use chrono::{SecondsFormat, Utc};
use serde_json::{json, Value};

use crate::serve::channels::napcat_mcp::NapcatMcpError;
use crate::serve::channels::onebot::OneBotError;
use crate::serve::config::{PrincipalConfig, TargetConfig};
use crate::serve::engine::auth::sha256_hex;
use crate::serve::engine::errors::EngineError;
use crate::serve::engine::CoreEngine;
use crate::serve::store::{identity_key, StoreIdentity};

fn now_iso() -> String {
    Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true)
}

fn resolve_channel_binding<'a>(
    engine: &'a CoreEngine,
    args: &Value,
) -> Result<(&'a TargetConfig, String), EngineError> {
    // Prefer official MCP schema `{ channel, window_type, window_id }`,
    // resolving via `config.channel_windows`; also support direct `binding_id`.
    let binding_id = if let Some(bid) = args
        .get("binding_id")
        .or_else(|| args.pointer("/target/binding_id"))
        .and_then(Value::as_str)
    {
        bid.to_string()
    } else {
        let channel = args
            .get("channel")
            .and_then(Value::as_str)
            .ok_or_else(|| EngineError::invalid_input("缺少 channel"))?;
        let window_type = args
            .get("window_type")
            .and_then(Value::as_str)
            .ok_or_else(|| EngineError::invalid_input("缺少 window_type"))?;
        let window_id = args
            .get("window_id")
            .and_then(Value::as_str)
            .ok_or_else(|| EngineError::invalid_input("缺少 window_id"))?;
        let win = engine
            .config
            .channel_windows
            .iter()
            .find(|w| w.channel == channel && w.window_type == window_type && w.window_id == window_id)
            .ok_or_else(|| EngineError::new("channel_not_enabled", "未找到获准的聊天窗口配置"))?;
        win.binding_id.clone()
    };

    let target = engine
        .config
        .targets
        .iter()
        .find(|t| t.binding_id == binding_id)
        .ok_or_else(|| EngineError::new("target_not_found", "未找到对应的渠道绑定"))?;
    Ok((target, binding_id))
}

fn map_channel_read_napcat_error(err: NapcatMcpError) -> EngineError {
    match err {
        NapcatMcpError::GatewayUnavailable(_) => EngineError::new(
            "channel_content_unavailable",
            "本机 QQ 网关暂不可达或未启动，无法读取最近消息",
        )
        .with_reason_code("gateway_unavailable")
        .with_next_step("请检查本机 QQ 网关服务运行状态后再试。"),
        NapcatMcpError::InvalidConfig(_) => EngineError::new(
            "channel_content_unavailable",
            "本机 QQ 网关连接配置无效，无法读取最近消息",
        )
        .with_reason_code("invalid_config")
        .with_next_step("请核对本机 QQ 网关配置后再试。"),
        NapcatMcpError::ToolRejected {
            code,
            outcome_unknown,
            ..
        } => {
            if outcome_unknown {
                return EngineError::new(
                    "channel_content_unavailable",
                    "本机 QQ 网关读取窗口消息超时或响应未确认",
                )
                .with_reason_code("upstream_unconfirmed")
                .with_next_step("请稍后重试并检查本机 QQ 网关状态。");
            }
            match code.as_deref() {
                Some("HISTORY_CURSOR_UNVERIFIED") => EngineError::new(
                    "invalid_cursor",
                    "当前 QQ 窗口历史游标未获支持或无效，请省略 cursor 读取最近消息",
                )
                .with_next_step("省略 cursor 参数重新调用 communication_read_channel_messages。"),
                Some("INVALID_ARGUMENT") => EngineError::invalid_input(
                    "读取 QQ 窗口消息参数未通过网关校验，请核对窗口标识与条数范围",
                ),
                _ => EngineError::new(
                    "channel_content_unavailable",
                    "本机 QQ 网关拒绝了窗口消息读取请求，请核对获准目标与登录状态",
                )
                .with_reason_code("upstream_rejected")
                .with_next_step("请核对获准窗口配置与 QQ 登录状态后再试。"),
            }
        }
        NapcatMcpError::Unconfirmed(_) => EngineError::new(
            "channel_content_unavailable",
            "读取 QQ 窗口最近消息超时或连接中断，未取得完整响应",
        )
        .with_reason_code("upstream_unconfirmed")
        .with_next_step("请稍后重试或检查本机 QQ 网关运行状态。"),
    }
}

fn map_channel_read_onebot_error(err: OneBotError) -> EngineError {
    match err {
        OneBotError::Unavailable(_) => EngineError::new(
            "channel_content_unavailable",
            "本机 OneBot 接口暂不可达或未启动，无法读取最近消息",
        )
        .with_reason_code("gateway_unavailable")
        .with_next_step("请检查本机 OneBot / NapCat 服务状态后再试。"),
        OneBotError::InvalidConfig(_) => EngineError::new(
            "channel_content_unavailable",
            "本机 OneBot 连接配置无效，无法读取最近消息",
        )
        .with_reason_code("invalid_config")
        .with_next_step("请核对本机 OneBot 连接配置后再试。"),
        OneBotError::ApiError { .. } => EngineError::new(
            "channel_content_unavailable",
            "本机 OneBot 接口拒绝了消息历史查询，请核对窗口与登录状态",
        )
        .with_reason_code("upstream_rejected")
        .with_next_step("请核对 QQ 登录状态及目标窗口后再试。"),
        OneBotError::Transport(_) | OneBotError::InvalidResponse(_) => EngineError::new(
            "channel_content_unavailable",
            "读取本机 OneBot 窗口消息超时或响应异常",
        )
        .with_reason_code("upstream_unconfirmed")
        .with_next_step("请稍后重试或检查本机 OneBot 运行状态。"),
    }
}

fn map_channel_download_napcat_error(err: NapcatMcpError) -> EngineError {
    match err {
        NapcatMcpError::GatewayUnavailable(_) => EngineError::new(
            "channel_download_state_unavailable",
            "本机 QQ 网关暂不可达或未启动，本次附件下载尚未发出",
        )
        .with_reason_code("gateway_unavailable")
        .with_next_step("请检查本机 QQ 网关服务运行状态后再试。"),
        NapcatMcpError::InvalidConfig(_) => EngineError::new(
            "channel_download_state_unavailable",
            "本机 QQ 网关连接配置无效，本次附件下载尚未发出",
        )
        .with_reason_code("invalid_config")
        .with_next_step("请核对本机 QQ 网关配置后再试。"),
        NapcatMcpError::ToolRejected {
            code,
            outcome_unknown,
            ..
        } => {
            if outcome_unknown
                || matches!(
                    code.as_deref(),
                    Some(
                        "FILE_DOWNLOAD_TIMEOUT"
                            | "CONFIGURED_OPERATION_TIMEOUT"
                            | "CONFIGURED_OPERATION_CANCELLED"
                            | "FILE_PUBLICATION_UNKNOWN"
                    )
                )
            {
                return EngineError::new(
                    "channel_download_outcome_unknown",
                    "本机 QQ 网关附件下载已开始但未确认最终落盘结果",
                )
                .with_reason_code("upstream_unconfirmed")
                .with_details(json!({ "outcome_unknown": true }))
                .with_next_step(
                    "请先检查 destination_dir 与原消息状态，确认未落盘后再决定下一步，勿盲目自动重下。",
                );
            }
            match code.as_deref() {
                Some(
                    "INVALID_ATTACHMENT_REF"
                    | "ATTACHMENT_REF_MISMATCH"
                    | "MESSAGE_TARGET_MISMATCH"
                    | "MESSAGE_TARGET_UNVERIFIED"
                    | "MESSAGE_ID_MISMATCH",
                ) => EngineError::new(
                    "invalid_attachment_ref",
                    "附件引用无效、已过期或与原窗口消息不匹配，请先重新读取窗口消息获取新引用",
                ),
                Some("DOWNLOAD_TARGET_EXISTS") => EngineError::invalid_input(
                    "目标目录已存在同名文件，已保留原文件拒绝覆盖，请改传新的 name 或目录",
                )
                .with_reason_code("download_target_exists"),
                Some("FILE_TOO_LARGE") => EngineError::invalid_input(
                    "目标附件超过本机 QQ 网关允许的单文件下载大小上限",
                )
                .with_reason_code("file_too_large"),
                Some("DOWNLOAD_DIRECTORY_NOT_ABSOLUTE" | "INVALID_FILE_NAME" | "INVALID_ARGUMENT") => {
                    EngineError::invalid_input(
                        "下载参数未通过本机 QQ 网关校验，请核对 destination_dir、name 与目标窗口",
                    )
                }
                Some("FILE_SIZE_MISMATCH") => EngineError::new(
                    "channel_download_state_unavailable",
                    "下载文件字节数与原附件不一致，网关已中止写入",
                )
                .with_reason_code("upstream_rejected")
                .with_next_step("请核对原消息附件状态后再决定是否重新读取窗口消息。"),
                _ => EngineError::new(
                    "channel_download_state_unavailable",
                    "本机 QQ 网关拒绝了附件下载请求，请核对目标窗口、登录状态与目的目录",
                )
                .with_reason_code("upstream_rejected")
                .with_next_step("请检查目标目录与本机 QQ 网关登录状态后再试。"),
            }
        }
        NapcatMcpError::Unconfirmed(_) => EngineError::new(
            "channel_download_outcome_unknown",
            "附件下载请求已发往本机 QQ 网关，但超时或断流导致结果未确认",
        )
        .with_reason_code("upstream_unconfirmed")
        .with_details(json!({ "outcome_unknown": true }))
        .with_next_step(
            "请先检查 destination_dir 与原消息状态，确认未落盘后再决定下一步，勿盲目自动重下。",
        ),
    }
}

fn map_channel_download_onebot_error(err: OneBotError) -> EngineError {
    match err {
        OneBotError::Unavailable(_) => EngineError::new(
            "channel_download_state_unavailable",
            "本机 OneBot 接口暂不可达或未启动，本次附件下载尚未发出",
        )
        .with_reason_code("gateway_unavailable")
        .with_next_step("请检查本机 OneBot / NapCat 服务状态后再试。"),
        OneBotError::InvalidConfig(_) => EngineError::new(
            "channel_download_state_unavailable",
            "本机 OneBot 连接配置无效，本次附件下载尚未发出",
        )
        .with_reason_code("invalid_config")
        .with_next_step("请核对本机 OneBot 连接配置后再试。"),
        OneBotError::ApiError { .. } => EngineError::new(
            "channel_download_state_unavailable",
            "本机 OneBot 接口拒绝了附件获取请求，请核对附件引用与登录状态",
        )
        .with_reason_code("upstream_rejected")
        .with_next_step("请先核对原消息附件引用与本机 OneBot 状态后再试。"),
        OneBotError::Transport(_) | OneBotError::InvalidResponse(_) => EngineError::new(
            "channel_download_outcome_unknown",
            "附件下载请求已发往本机 OneBot，但超时或响应异常导致结果未确认",
        )
        .with_reason_code("upstream_unconfirmed")
        .with_details(json!({ "outcome_unknown": true }))
        .with_next_step("请先检查目标目录与原消息状态，勿盲目自动重下。"),
    }
}

pub async fn handle_read_channel_messages(
    engine: &CoreEngine,
    principal: &PrincipalConfig,
    caller: &StoreIdentity,
    args: &Value,
) -> Result<Value, EngineError> {
    let (target, binding_id) = resolve_channel_binding(engine, args)?;
    if !principal.allowed_channel_reads.iter().any(|b| b == &binding_id) {
        return Err(EngineError::forbidden("当前连接无权读取该渠道最近消息"));
    }
    let caller_key = identity_key(caller).map_err(EngineError::from_store)?;

    let count = args
        .get("count")
        .or_else(|| args.get("limit"))
        .and_then(Value::as_u64)
        .unwrap_or(20)
        .clamp(1, 50) as u32;
    let cursor = args.get("cursor").and_then(Value::as_str);

    // 1) Production NapCat MCP gateway (`http://127.0.0.1:14588/napcat/mcp`)
    if let Some(mcp_client) = engine.napcat_mcp_clients.get(&target.adapter_id) {
        let data = mcp_client
            .read_configured_recent(&target.conversation_id, count, cursor)
            .await
            .map_err(map_channel_read_napcat_error)?;
        let Some(arr) = data.get("messages").and_then(Value::as_array) else {
            return Err(EngineError::new(
                "channel_content_unavailable",
                "本机 QQ 网关返回的窗口消息格式异常（缺少有效 messages 数组）",
            )
            .with_reason_code("upstream_unconfirmed")
            .with_next_step("请稍后重试并检查本机 QQ 网关状态。"));
        };
        // Register issued attachment_refs into short-lived in-memory ledger scoped to principal+caller
        for msg in arr {
            let msg_id = msg
                .get("messageId")
                .or_else(|| msg.get("message_id"))
                .or_else(|| msg.get("id"))
                .and_then(|v| v.as_str().map(str::to_string).or_else(|| v.as_i64().map(|n| n.to_string())))
                .unwrap_or_default();
            if msg_id.is_empty() {
                continue;
            }
            if let Some(atts) = msg.get("attachments").and_then(Value::as_array) {
                for att in atts {
                    if let Some(aref) = att.get("attachment_ref").and_then(Value::as_str) {
                        engine.register_channel_attachment_ref(
                            aref.to_string(),
                            binding_id.clone(),
                            target.conversation_id.clone(),
                            msg_id.clone(),
                            principal.id.clone(),
                            caller_key.clone(),
                        );
                    }
                }
            }
        }
        return Ok(json!({
            "binding_id": binding_id,
            "channel": "qq",
            "window_type": target.surface,
            "observed_at": now_iso(),
            "messages": Value::Array(arr.clone()),
        }));
    }

    // 2) Direct OneBot v11 HTTP fallback
    let Some(client) = engine.onebot_clients.get(&target.adapter_id) else {
        return Err(EngineError::new(
            "channel_content_unavailable",
            "QQ 最近内容入口尚未就绪，请核对提供方状态",
        ));
    };

    if cursor.is_some_and(|c| !c.trim().is_empty()) {
        return Err(EngineError::new(
            "invalid_cursor",
            "当前 OneBot 直连暂不支持按 cursor 翻页，请省略 cursor 读取最近消息",
        )
        .with_next_step("省略 cursor 参数重新调用 communication_read_channel_messages。"));
    }

    if target.surface == "group" {
        let group_id = target
            .conversation_id
            .strip_prefix("owner-members-")
            .unwrap_or(&target.conversation_id);
        let data = client
            .get_group_msg_history(group_id, None, count)
            .await
            .map_err(map_channel_read_onebot_error)?;
        let Some(messages) = data.get("messages").filter(|v| v.is_array()).cloned() else {
            return Err(EngineError::new(
                "channel_content_unavailable",
                "本机 OneBot 返回的群消息历史格式异常（缺少有效 messages 数组）",
            )
            .with_reason_code("upstream_unconfirmed")
            .with_next_step("请稍后重试并检查本机 OneBot 运行状态。"));
        };
        return Ok(json!({
            "binding_id": binding_id,
            "channel": "qq",
            "window_type": "group",
            "observed_at": now_iso(),
            "messages": messages,
        }));
    }

    let data = client
        .call_action(
            "get_friend_msg_history",
            json!({ "user_id": target.conversation_id, "count": count }),
        )
        .await
        .map_err(map_channel_read_onebot_error)?;
    let Some(messages) = data.get("messages").filter(|v| v.is_array()).cloned() else {
        return Err(EngineError::new(
            "channel_content_unavailable",
            "本机 OneBot 返回的私聊消息历史格式异常（缺少有效 messages 数组）",
        )
        .with_reason_code("upstream_unconfirmed")
        .with_next_step("请稍后重试并检查本机 OneBot 运行状态。"));
    };
    Ok(json!({
        "binding_id": binding_id,
        "channel": "qq",
        "window_type": "private",
        "observed_at": now_iso(),
        "messages": messages,
    }))
}

pub async fn handle_download_attachment(
    engine: &CoreEngine,
    principal: &PrincipalConfig,
    caller: &StoreIdentity,
    args: &Value,
) -> Result<Value, EngineError> {
    let (target, binding_id) = resolve_channel_binding(engine, args)?;
    if !principal.allowed_channel_downloads.iter().any(|b| b == &binding_id) {
        return Err(EngineError::forbidden("当前连接无权下载该渠道附件"));
    }
    let caller_key = identity_key(caller).map_err(EngineError::from_store)?;
    let attachment_ref = args
        .get("attachment_ref")
        .or_else(|| args.get("file_id"))
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| EngineError::invalid_input("缺少 attachment_ref"))?;

    let dest_dir = if let Some(raw_dir) = args.get("destination_dir").and_then(Value::as_str) {
        if crate::serve::engine::auth::has_control_chars(raw_dir) {
            return Err(EngineError::invalid_input("destination_dir 路径格式无效"));
        }
        let expanded = crate::serve::engine::auth::expand_local_path_shortcuts(raw_dir);
        if expanded.starts_with(r"\\") || expanded.starts_with("//") {
            return Err(EngineError::forbidden("不允许下载到网络共享目录").with_reason_code("unc_or_device_path_blocked"));
        }
        let p = std::path::Path::new(&expanded);
        if !p.is_absolute() {
            return Err(EngineError::invalid_input("destination_dir 必须是本地绝对目录（支持 ~/ 或 %TEMP% 前缀）"));
        }
        if crate::serve::engine::auth::is_remote_or_network_drive(p) {
            return Err(EngineError::forbidden("不允许下载到网络映射盘或共享目录").with_reason_code("unc_or_device_path_blocked"));
        }
        std::fs::create_dir_all(p)
            .map_err(|_| EngineError::invalid_input("无法创建 destination_dir"))?;
        let canon = std::fs::canonicalize(p)
            .map_err(|_| EngineError::invalid_input("destination_dir 无法解析真实路径"))?;
        if canon.to_string_lossy().to_ascii_lowercase().starts_with(r"\\?\unc\")
            || crate::serve::engine::auth::is_remote_or_network_drive(&canon)
        {
            return Err(EngineError::forbidden("不允许下载到网络共享目录").with_reason_code("unc_or_device_path_blocked"));
        }
        canon.to_string_lossy().trim_start_matches(r"\\?\").to_string()
    } else {
        let d = engine.state_dir.join("channel-downloads");
        let _ = std::fs::create_dir_all(&d);
        d.to_string_lossy().to_string()
    };
    let name = args.get("name").and_then(Value::as_str);
    if let Some(n) = name {
        if n.contains(['\\', '/', ':', '*', '?', '"', '<', '>', '|']) || n == "." || n == ".." {
            return Err(EngineError::invalid_input("name 包含非法路径字符"));
        }
    }

    // 1) Production NapCat MCP gateway — require verified ledger ref issued by read_channel_messages
    if let Some(mcp_client) = engine.napcat_mcp_clients.get(&target.adapter_id) {
        let ledger_rec = engine
            .lookup_channel_attachment_ref(&principal.id, &caller_key, attachment_ref)
            .ok_or_else(|| {
                EngineError::new(
                    "invalid_attachment_ref",
                    "附件引用未由最近一次窗口消息读取签发或已过期，请先调用 communication_read_channel_messages 获取新引用",
                )
            })?;
        if ledger_rec.binding_id != binding_id
            || ledger_rec.principal_id != principal.id
            || ledger_rec.caller_key != caller_key
            || ledger_rec.message_id.is_empty()
        {
            return Err(EngineError::forbidden("附件引用不属于当前调用者或请求窗口"));
        }
        let data = mcp_client
            .download_configured_file(
                &ledger_rec.target_key,
                &ledger_rec.message_id,
                attachment_ref,
                &dest_dir,
                name,
            )
            .await
            .map_err(map_channel_download_napcat_error)?;
        let confirmed_downloaded = data.get("downloaded").and_then(Value::as_bool) == Some(true)
            && data.get("outcomeUnknown").and_then(Value::as_bool) != Some(true)
            && data.get("outcome_unknown").and_then(Value::as_bool) != Some(true)
            && data
                .get("filePath")
                .or_else(|| data.get("file_path"))
                .and_then(Value::as_str)
                .is_some_and(|s| !s.trim().is_empty());
        if !confirmed_downloaded {
            return Err(EngineError::new(
                "channel_download_outcome_unknown",
                "本机 QQ 网关下载回执未明确确认落盘完成（缺少 downloaded:true 或文件路径）",
            )
            .with_reason_code("upstream_unconfirmed")
            .with_details(json!({ "outcome_unknown": true }))
            .with_next_step(
                "请先检查 destination_dir 与原消息状态，确认未落盘后再决定下一步，勿盲目自动重下。",
            ));
        }
        return Ok(json!({
            "binding_id": binding_id,
            "attachment_ref": attachment_ref,
            "downloaded_at": now_iso(),
            "file": data,
        }));
    }

    // 2) Direct OneBot v11 fallback
    let Some(client) = engine.onebot_clients.get(&target.adapter_id) else {
        return Err(EngineError::new(
            "channel_download_state_unavailable",
            "本机 QQ 附件下载入口尚未就绪",
        ));
    };

    let data = client
        .call_action("get_file", json!({ "file_id": attachment_ref }))
        .await
        .map_err(map_channel_download_onebot_error)?;
    let valid_onebot_file = data.is_object()
        && ["file", "url", "base64"].iter().any(|k| {
            data.get(*k)
                .and_then(Value::as_str)
                .is_some_and(|s| !s.trim().is_empty())
        });
    if !valid_onebot_file {
        return Err(EngineError::new(
            "channel_download_outcome_unknown",
            "本机 OneBot 附件回执格式异常，未确认下载结果",
        )
        .with_reason_code("upstream_unconfirmed")
        .with_details(json!({ "outcome_unknown": true }))
        .with_next_step("请先检查目标目录与原消息状态，勿盲目自动重下。"));
    }

    Ok(json!({
        "binding_id": binding_id,
        "attachment_ref": attachment_ref,
        "downloaded_at": now_iso(),
        "file": data,
    }))
}

pub fn handle_manage_channel_binding(
    engine: &CoreEngine,
    caller: &StoreIdentity,
    args: &Value,
) -> Result<Value, EngineError> {
    let action = args
        .get("action")
        .and_then(Value::as_str)
        .ok_or_else(|| EngineError::invalid_input("缺少必填的 action"))?;
    let owner_key = identity_key(caller).map_err(EngineError::from_store)?;

    match action {
        "list" => {
            let limit = args.get("limit").and_then(Value::as_i64).unwrap_or(100).clamp(1, 100) as usize;
            let after_key = args.get("after_key").and_then(Value::as_str);
            let store = engine.lock_store();
            let bindings = store
                .list_channel_bindings(&owner_key, limit, after_key)
                .map_err(EngineError::from_store)?;
            Ok(json!({ "bindings": bindings }))
        }
        "get" => {
            let window_key = resolve_window_key(engine, args)?;
            let store = engine.lock_store();
            let binding = store
                .get_channel_binding(&window_key)
                .map_err(EngineError::from_store)?;
            Ok(json!({ "binding": binding }))
        }
        "bind" => {
            let window_key = resolve_window_key(engine, args)?;
            let expected_generation = args
                .get("expected_generation")
                .and_then(Value::as_i64)
                .unwrap_or(0);
            let claim_released = args
                .get("claim_released")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let record = json!({
                "window_key": window_key,
                "owner_key": owner_key,
                "channel": args.get("channel").and_then(Value::as_str).unwrap_or("qq"),
                "component": resolve_component(engine, args),
                "window_type": args.get("window_type").and_then(Value::as_str).unwrap_or("private"),
                "window_id": args.get("window_id").and_then(Value::as_str).unwrap_or(""),
                "updated_at": now_iso(),
            });
            let mut store = engine.lock_store();
            let saved = store
                .put_channel_binding(&record, &owner_key, expected_generation, claim_released)
                .map_err(EngineError::from_store)?;
            Ok(saved)
        }
        "remove" => {
            let window_key = resolve_window_key(engine, args)?;
            let expected_generation = args
                .get("expected_generation")
                .and_then(Value::as_i64)
                .unwrap_or(1);
            let mut store = engine.lock_store();
            let removed = store
                .delete_channel_binding(&window_key, &owner_key, expected_generation)
                .map_err(EngineError::from_store)?;
            Ok(json!({ "window_key": window_key, "removed": removed.is_some(), "binding": removed }))
        }
        _ => Err(EngineError::invalid_input(format!("不支持的渠道绑定操作: {action}"))),
    }
}

fn resolve_component(engine: &CoreEngine, args: &Value) -> String {
    if let Some(c) = args.get("component").and_then(Value::as_str) {
        return c.to_string();
    }
    let ch = args.get("channel").and_then(Value::as_str).unwrap_or("qq");
    let wt = args.get("window_type").and_then(Value::as_str).unwrap_or("");
    let wid = args.get("window_id").and_then(Value::as_str).unwrap_or("");
    if let Some(w) = engine
        .config
        .channel_windows
        .iter()
        .find(|w| w.channel == ch && w.window_type == wt && w.window_id == wid)
    {
        return w.component.clone();
    }
    "napcat".to_string()
}

fn resolve_window_key(engine: &CoreEngine, args: &Value) -> Result<String, EngineError> {
    if let Some(wk) = args.get("window_key").and_then(Value::as_str).filter(|s| !s.trim().is_empty()) {
        return Ok(wk.to_string());
    }
    let channel = args.get("channel").and_then(Value::as_str).unwrap_or("qq");
    let component = resolve_component(engine, args);
    let window_type = args
        .get("window_type")
        .and_then(Value::as_str)
        .ok_or_else(|| EngineError::invalid_input("缺少 window_key 或 window_type/window_id"))?;
    let window_id = args
        .get("window_id")
        .and_then(Value::as_str)
        .ok_or_else(|| EngineError::invalid_input("缺少 window_id"))?;
    let raw = serde_json::to_string(&[channel, component.as_str(), window_type, window_id]).unwrap_or_default();
    Ok(format!("window:{}", sha256_hex(raw.as_bytes())))
}
