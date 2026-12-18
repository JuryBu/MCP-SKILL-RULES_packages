//! Channel tools (`communication_read_channel_messages`, `communication_download_attachment`,
//! `communication_manage_channel_binding`) backed by native NapCat MCP + OneBot v11 HTTP + CoreStore.

use chrono::{SecondsFormat, Utc};
use serde_json::{json, Value};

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
            .map_err(|e| EngineError::new("channel_content_unavailable", e.to_string()))?;
        let messages = data.get("messages").cloned().unwrap_or(data);
        // Register issued attachment_refs into short-lived in-memory ledger scoped to principal+caller
        if let Some(arr) = messages.as_array() {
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
        }
        return Ok(json!({
            "binding_id": binding_id,
            "channel": "qq",
            "window_type": target.surface,
            "observed_at": now_iso(),
            "messages": messages,
        }));
    }

    // 2) Direct OneBot v11 HTTP fallback
    let Some(client) = engine.onebot_clients.get(&target.adapter_id) else {
        return Err(EngineError::new(
            "channel_content_unavailable",
            "QQ 最近内容入口尚未就绪，请核对提供方状态",
        ));
    };

    if target.surface == "group" {
        let group_id = target
            .conversation_id
            .strip_prefix("owner-members-")
            .unwrap_or(&target.conversation_id);
        let data = client
            .get_group_msg_history(group_id, None, count)
            .await
            .map_err(|e| EngineError::new("channel_content_unavailable", e.to_string()))?;
        return Ok(json!({
            "binding_id": binding_id,
            "channel": "qq",
            "window_type": "group",
            "observed_at": now_iso(),
            "messages": data.get("messages").cloned().unwrap_or(data),
        }));
    }

    let data = client
        .call_action(
            "get_friend_msg_history",
            json!({ "user_id": target.conversation_id, "count": count }),
        )
        .await
        .map_err(|e| EngineError::new("channel_content_unavailable", e.to_string()))?;
    Ok(json!({
        "binding_id": binding_id,
        "channel": "qq",
        "window_type": "private",
        "observed_at": now_iso(),
        "messages": data.get("messages").cloned().unwrap_or(data),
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
            .map_err(|_| {
                EngineError::new("invalid_attachment_ref", "经本机 QQ 网关下载附件失败，请先重新读取窗口消息获取新引用")
                    .with_expose_message(false)
            })?;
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
        .map_err(|_| {
            EngineError::new("invalid_attachment_ref", "经本机 OneBot 下载附件失败，请核对附件引用")
                .with_expose_message(false)
        })?;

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
