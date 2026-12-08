use crate::config::{Config, ToolError, ToolOutcome};
use chrono::DateTime;
use serde_json::{json, Map, Value};
use std::collections::HashSet;
use std::fs;

const CACHE_BYTES_LIMIT: usize = 1024 * 1024;
const PAGE_SIZE_LIMIT: usize = 50;
const CURSOR_BYTES_LIMIT: usize = 4096;
const REGISTRATION_RECEIPTS_LIMIT: usize = 128;
const MAX_SAFE_INTEGER: i64 = 9_007_199_254_740_991;

enum StateRead {
    V6(Value),
    Fallback,
}

fn parse_iso_ms(val: Option<&Value>, optional: bool) -> Result<Option<i64>, ()> {
    match val {
        Some(Value::Null) if optional => Ok(None),
        Some(Value::String(s)) => DateTime::parse_from_rfc3339(s)
            .map(|dt| Some(dt.timestamp_millis()))
            .map_err(|_| ()),
        _ => Err(()),
    }
}

fn is_valid_iso_date(val: Option<&Value>, optional: bool) -> bool {
    parse_iso_ms(val, optional).is_ok()
}

fn is_non_empty_str(val: Option<&Value>) -> bool {
    val.and_then(Value::as_str)
        .map_or(false, |s| !s.trim().is_empty())
}

fn is_optional_non_empty_str(val: Option<&Value>) -> bool {
    match val {
        Some(Value::Null) => true,
        Some(Value::String(s)) => !s.trim().is_empty(),
        _ => false,
    }
}

fn validate_control_state_v6(parsed: &Value) -> Result<(), &'static str> {
    if parsed.get("schemaVersion").and_then(Value::as_i64) != Some(6) {
        return Err("schemaVersion != 6");
    }
    if !is_valid_iso_date(parsed.get("businessReceiptBootstrapAt"), true) {
        return Err("invalid businessReceiptBootstrapAt");
    }
    let Some(deliveries) = parsed.get("deliveries").and_then(Value::as_object) else {
        return Err("missing deliveries");
    };
    let Some(conn_reqs) = parsed.get("connectionRequests").and_then(Value::as_object) else {
        return Err("missing connectionRequests");
    };
    let Some(routes) = parsed.get("ownerRoutes").and_then(Value::as_object) else {
        return Err("missing ownerRoutes");
    };
    let Some(alerts) = parsed.get("ownerAlertMessages").and_then(Value::as_object) else {
        return Err("missing ownerAlertMessages");
    };
    let Some(seen_arr) = parsed.get("seenControlMessages").and_then(Value::as_array) else {
        return Err("missing seenControlMessages");
    };
    // If alerts exceed DEFAULT_MAX_SEEN (2048), let cold bridge handle exact JS sentAt trimming
    if alerts.len() > 2048 {
        return Err("ownerAlertMessages > 2048");
    }

    for (did, d) in deliveries {
        let Some(obj) = d.as_object() else { return Err("delivery not object"); };
        if obj.get("deliveryId").and_then(Value::as_str) != Some(did.as_str()) {
            return Err("deliveryId key mismatch");
        }
        for f in ["deliveryId", "taskId", "sourceMachine", "targetMachine"] {
            if !is_non_empty_str(obj.get(f)) {
                return Err("delivery required field missing");
            }
        }
        if is_safe_int(obj.get("messageSeq"), 0).is_none() {
            return Err("delivery messageSeq invalid");
        }
        let status = obj.get("status").and_then(Value::as_str).unwrap_or("");
        let rank = match status {
            "pending" => 0,
            "machine_received" => 1,
            "conversation_received" => 2,
            _ => return Err("delivery status invalid"),
        };
        let Ok(m_at) = parse_iso_ms(obj.get("machineReceivedAt"), true) else {
            return Err("delivery machineReceivedAt invalid");
        };
        let Ok(c_at) = parse_iso_ms(obj.get("conversationReceivedAt"), true) else {
            return Err("delivery conversationReceivedAt invalid");
        };
        if parse_iso_ms(obj.get("sentAt"), true).is_err() {
            return Err("delivery sentAt invalid");
        }
        if (rank == 0 && (m_at.is_some() || c_at.is_some()))
            || (rank == 1 && (m_at.is_none() || c_at.is_some()))
            || (rank == 2 && (m_at.is_none() || c_at.is_none()))
        {
            return Err("delivery stage/timestamp mismatch");
        }
        if let (Some(m), Some(c)) = (m_at, c_at) {
            if c < m {
                return Err("conversationReceivedAt < machineReceivedAt");
            }
        }
        for (alerted_f, resolved_f) in [
            ("machineIncidentAlertedAt", "machineIncidentResolvedAt"),
            ("conversationIncidentAlertedAt", "conversationIncidentResolvedAt"),
        ] {
            let Ok(a_ms) = parse_iso_ms(obj.get(alerted_f), true) else {
                return Err("delivery incident alertedAt invalid");
            };
            let Ok(r_ms) = parse_iso_ms(obj.get(resolved_f), true) else {
                return Err("delivery incident resolvedAt invalid");
            };
            if r_ms.is_some() && a_ms.is_none() {
                return Err("incident resolved without alerted");
            }
            if let (Some(a), Some(r)) = (a_ms, r_ms) {
                if r < a {
                    return Err("incident resolved < alerted");
                }
            }
        }
    }

    for (rid, r) in conn_reqs {
        let Some(obj) = r.as_object() else { return Err("connReq not object"); };
        if obj.get("requestId").and_then(Value::as_str) != Some(rid.as_str()) {
            return Err("requestId mismatch");
        }
        for f in ["requestId", "targetConversationId", "proposedTaskId", "sourceMachine", "targetMachine"] {
            if !is_non_empty_str(obj.get(f)) {
                return Err("connReq required field missing");
            }
        }
        if obj.contains_key("sourceConversationId") && !is_optional_non_empty_str(obj.get("sourceConversationId")) {
            return Err("connReq sourceConversationId invalid");
        }
        if obj.contains_key("previousTaskId") && !is_optional_non_empty_str(obj.get("previousTaskId")) {
            return Err("connReq previousTaskId invalid");
        }
        let status = obj.get("status").and_then(Value::as_str).unwrap_or("");
        let rank = match status {
            "received" => 0,
            "wake_accepted" => 1,
            _ => return Err("connReq status invalid"),
        };
        let Ok(Some(recv_ms)) = parse_iso_ms(obj.get("receivedAt"), false) else {
            return Err("connReq receivedAt invalid");
        };
        let Ok(wake_ms) = parse_iso_ms(obj.get("wakeAcceptedAt"), true) else {
            return Err("connReq wakeAcceptedAt invalid");
        };
        if (rank == 0 && wake_ms.is_some()) || (rank == 1 && wake_ms.is_none()) {
            return Err("connReq stage/timestamp mismatch");
        }
        if let Some(w) = wake_ms {
            if w < recv_ms {
                return Err("connReq wakeAcceptedAt < receivedAt");
            }
        }
    }

    for (rk, r) in routes {
        let Some(obj) = r.as_object() else { return Err("route not object"); };
        if obj.get("routeKey").and_then(Value::as_str) != Some(rk.as_str()) {
            return Err("routeKey mismatch");
        }
        for f in ["routeKey", "conversationId", "targetKey"] {
            if !is_non_empty_str(obj.get(f)) {
                return Err("route required field missing");
            }
        }
        if !is_optional_non_empty_str(obj.get("taskId")) {
            return Err("route taskId invalid");
        }
        let status = obj.get("status").and_then(Value::as_str).unwrap_or("");
        if status != "open" && status != "closed" {
            return Err("route status invalid");
        }
        let Ok(Some(open_ms)) = parse_iso_ms(obj.get("openedAt"), false) else {
            return Err("route openedAt invalid");
        };
        let Ok(close_ms) = parse_iso_ms(obj.get("closedAt"), true) else {
            return Err("route closedAt invalid");
        };
        if (status == "open" && close_ms.is_some()) || (status == "closed" && close_ms.is_none()) {
            return Err("route open/close mismatch");
        }
        if let Some(c) = close_ms {
            if c < open_ms {
                return Err("route closedAt < openedAt");
            }
        }
        if is_safe_int(obj.get("lastInboundMessageSeq"), 0).is_none() {
            return Err("route lastInboundMessageSeq invalid");
        }
        let Some(base_keys) = obj.get("baselineMessageKeys").and_then(Value::as_array) else {
            return Err("route baselineMessageKeys missing");
        };
        if base_keys.len() > 50 || base_keys.iter().any(|k| !is_non_empty_str(Some(k))) {
            return Err("route baselineMessageKeys invalid");
        }
        if !obj.get("baselineInitialized").map_or(false, Value::is_boolean) {
            return Err("route baselineInitialized invalid");
        }
        if obj.contains_key("windowCapture") && validate_owner_window_route(r).is_err() {
            return Err("route windowCapture invalid");
        }
        if obj.contains_key("replyDelivery") && obj.get("windowCapture").and_then(Value::as_bool) != Some(true) {
            if obj.get("replyDelivery").and_then(Value::as_str) != Some("events_only")
                || is_safe_int(obj.get("ownerEventGeneration"), 1).is_none()
                || validate_owner_event_route_fields(r).is_err()
            {
                return Err("route replyDelivery invalid");
            }
        }
        let Some(buf_msgs) = obj.get("bufferedOwnerMessages").and_then(Value::as_array) else {
            return Err("route bufferedOwnerMessages missing");
        };
        if buf_msgs.len() > 50 {
            return Err("route bufferedOwnerMessages > 50");
        }
        for m in buf_msgs {
            let Some(mobj) = m.as_object() else { return Err("buffered msg not object"); };
            if !is_non_empty_str(mobj.get("messageKey"))
                || is_safe_int(mobj.get("messageSeq"), 0).is_none()
                || !is_valid_iso_date(mobj.get("time"), true)
                || mobj.get("text").and_then(Value::as_str).is_none()
                || mobj.get("attachments").and_then(Value::as_array).is_none()
            {
                return Err("buffered msg invalid");
            }
            let Some(ctypes) = mobj.get("contentTypes").and_then(Value::as_array) else {
                return Err("buffered msg contentTypes missing");
            };
            if ctypes.iter().any(|t| !is_non_empty_str(Some(t))) {
                return Err("buffered msg contentTypes invalid");
            }
        }
    }

    for (mid, a) in alerts {
        let Some(obj) = a.as_object() else { return Err("alert not object"); };
        if obj.get("messageId").and_then(Value::as_str) != Some(mid.as_str()) {
            return Err("alert messageId mismatch");
        }
        for f in ["messageId", "routeKey", "targetKey"] {
            if !is_non_empty_str(obj.get(f)) {
                return Err("alert required field missing");
            }
        }
        if !is_valid_iso_date(obj.get("sentAt"), false) {
            return Err("alert sentAt invalid");
        }
    }

    let mut seen_set = HashSet::with_capacity(seen_arr.len());
    for item in seen_arr {
        let Some(s) = item.as_str() else { return Err("seen item not string"); };
        if s.trim().is_empty() || !seen_set.insert(s) {
            return Err("seen item empty or duplicate");
        }
    }
    Ok(())
}

fn read_control_state_v6(cfg: &Config) -> StateRead {
    if !cfg.control_state_path.exists() {
        return StateRead::V6(json!({
            "schemaVersion": 6,
            "businessReceiptBootstrapAt": null,
            "deliveries": {},
            "connectionRequests": {},
            "ownerRoutes": {},
            "ownerAlertMessages": {},
            "seenControlMessages": []
        }));
    }
    let raw = match fs::read_to_string(&cfg.control_state_path) {
        Ok(s) => s,
        Err(e) => {
            eprintln!("[napcat-mcp] control-state read fallback: {e}");
            return StateRead::Fallback;
        }
    };
    let stripped = raw.strip_prefix('\u{FEFF}').unwrap_or(&raw);
    let parsed: Value = match serde_json::from_str(stripped) {
        Ok(v) => v,
        Err(e) => {
            eprintln!("[napcat-mcp] control-state json parse fallback: {e}");
            return StateRead::Fallback;
        }
    };
    if let Err(reason) = validate_control_state_v6(&parsed) {
        eprintln!("[napcat-mcp] control-state validate fallback: {reason}");
        return StateRead::Fallback;
    }
    StateRead::V6(parsed)
}

pub fn base64url_encode(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let mut out = String::with_capacity((input.len() * 4).div_ceil(3));
    let mut i = 0;
    while i + 3 <= input.len() {
        let n = ((input[i] as u32) << 16) | ((input[i + 1] as u32) << 8) | (input[i + 2] as u32);
        out.push(TABLE[((n >> 18) & 63) as usize] as char);
        out.push(TABLE[((n >> 12) & 63) as usize] as char);
        out.push(TABLE[((n >> 6) & 63) as usize] as char);
        out.push(TABLE[(n & 63) as usize] as char);
        i += 3;
    }
    let rem = input.len() - i;
    if rem == 1 {
        let n = (input[i] as u32) << 16;
        out.push(TABLE[((n >> 18) & 63) as usize] as char);
        out.push(TABLE[((n >> 12) & 63) as usize] as char);
    } else if rem == 2 {
        let n = ((input[i] as u32) << 16) | ((input[i + 1] as u32) << 8);
        out.push(TABLE[((n >> 18) & 63) as usize] as char);
        out.push(TABLE[((n >> 12) & 63) as usize] as char);
        out.push(TABLE[((n >> 6) & 63) as usize] as char);
    }
    out
}

pub fn base64url_decode(input: &str) -> Result<Vec<u8>, ()> {
    fn val(b: u8) -> Result<u8, ()> {
        match b {
            b'A'..=b'Z' => Ok(b - b'A'),
            b'a'..=b'z' => Ok(b - b'a' + 26),
            b'0'..=b'9' => Ok(b - b'0' + 52),
            b'-' => Ok(62),
            b'_' => Ok(63),
            _ => Err(()),
        }
    }
    let bytes = input.as_bytes();
    if bytes.len() % 4 == 1 {
        return Err(());
    }
    let mut out = Vec::with_capacity((bytes.len() * 3) / 4);
    let mut i = 0;
    while i + 4 <= bytes.len() {
        let a = val(bytes[i])? as u32;
        let b = val(bytes[i + 1])? as u32;
        let c = val(bytes[i + 2])? as u32;
        let d = val(bytes[i + 3])? as u32;
        let n = (a << 18) | (b << 12) | (c << 6) | d;
        out.push(((n >> 16) & 0xff) as u8);
        out.push(((n >> 8) & 0xff) as u8);
        out.push((n & 0xff) as u8);
        i += 4;
    }
    let rem = bytes.len() - i;
    if rem == 2 {
        let a = val(bytes[i])? as u32;
        let b = val(bytes[i + 1])? as u32;
        let n = (a << 18) | (b << 12);
        out.push(((n >> 16) & 0xff) as u8);
    } else if rem == 3 {
        let a = val(bytes[i])? as u32;
        let b = val(bytes[i + 1])? as u32;
        let c = val(bytes[i + 2])? as u32;
        let n = (a << 18) | (b << 12) | (c << 6);
        out.push(((n >> 16) & 0xff) as u8);
        out.push(((n >> 8) & 0xff) as u8);
    }
    Ok(out)
}

fn is_safe_int(val: Option<&Value>, min: i64) -> Option<i64> {
    let v = val?;
    let n = if let Some(i) = v.as_i64() {
        i
    } else if let Some(f) = v.as_f64() {
        if !f.is_finite() || f.fract() != 0.0 || f < (i64::MIN as f64) || f > (i64::MAX as f64) {
            return None;
        }
        f as i64
    } else {
        return None;
    };
    if n >= min && n <= MAX_SAFE_INTEGER {
        Some(n)
    } else {
        None
    }
}

fn is_hex64(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

fn is_native_id_signed(s: &str) -> bool {
    let rest = s.strip_prefix('-').unwrap_or(s);
    is_native_id_unsigned(rest)
}

fn is_native_id_unsigned(s: &str) -> bool {
    let bytes = s.as_bytes();
    if bytes.is_empty() || bytes.len() > 20 {
        return false;
    }
    if !(b'1'..=b'9').contains(&bytes[0]) {
        return false;
    }
    bytes[1..].iter().all(|b| b.is_ascii_digit())
}

fn has_ctrl_chars(s: &str) -> bool {
    s.chars().any(|c| {
        let code = c as u32;
        code <= 0x1f || code == 0x7f
    })
}

fn is_base64url_chars(s: &str) -> bool {
    !s.is_empty()
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

fn required_string(val: Option<&Value>, name: &str, max_len: usize) -> Result<String, ToolError> {
    let s = val.and_then(Value::as_str).ok_or_else(|| {
        ToolError::new("INVALID_ARGUMENT", format!("{name} 必须是非空字符串"))
    })?;
    let trimmed = s.trim();
    if trimmed.is_empty() || trimmed.chars().count() > max_len {
        return Err(ToolError::new(
            "INVALID_ARGUMENT",
            format!("{name} 必须是 1..{max_len} 字符的非空字符串"),
        ));
    }
    Ok(trimmed.to_string())
}

// ---------- 1. napcat_delivery_status ----------

pub fn handle_napcat_delivery_status(cfg: &Config, args: &Value) -> ToolOutcome {
    let state = match read_control_state_v6(cfg) {
        StateRead::V6(s) => s,
        StateRead::Fallback => return ToolOutcome::FallbackToCold,
    };
    let deliveries = state
        .get("deliveries")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();

    let has_delivery_id = match args.get("delivery_id") {
        None | Some(Value::Null) => false,
        Some(Value::Bool(false)) => false,
        Some(Value::String(s)) => !s.is_empty(),
        Some(Value::Number(n)) => n.as_f64().map_or(true, |f| f != 0.0 && !f.is_nan()),
        Some(_) => true,
    };
    if has_delivery_id {
        let id = match required_string(args.get("delivery_id"), "deliveryId", 128) {
            Ok(s) => s,
            Err(e) => return ToolOutcome::Error(e),
        };
        let found = deliveries.get(&id).cloned().unwrap_or(Value::Null);
        ToolOutcome::Value(json!({ "ok": true, "delivery": found }))
    } else {
        let list: Vec<Value> = deliveries.into_values().collect();
        ToolOutcome::Value(json!({ "ok": true, "deliveries": list }))
    }
}

// ---------- 2. napcat_owner_events_read ----------

fn reply_identifier(val: Option<&Value>, name: &str) -> Result<String, ToolError> {
    let s = val.and_then(Value::as_str).ok_or_else(|| {
        ToolError::new("OWNER_EVENTS_INVALID_ARGUMENT", format!("{name} 无效"))
    })?;
    if s.is_empty() || s.trim() != s || s.chars().count() > 256 || has_ctrl_chars(s) {
        return Err(ToolError::new(
            "OWNER_EVENTS_INVALID_ARGUMENT",
            format!("{name} 无效"),
        ));
    }
    Ok(s.to_string())
}

fn validate_owner_event_route_fields(route: &Value) -> Result<(), ToolError> {
    let Some(gen_val) = route.get("ownerEventGeneration") else {
        return Ok(());
    };
    if gen_val.is_null() {
        return Err(ToolError::new(
            "OWNER_EVENTS_STATE_INVALID",
            "引用回复事件状态无效",
        ));
    }
    let Some(gen) = is_safe_int(Some(gen_val), 1) else {
        return Err(ToolError::new(
            "OWNER_EVENTS_STATE_INVALID",
            "引用回复事件状态无效",
        ));
    };
    let Some(counter) = is_safe_int(route.get("ownerReplyEventCounter"), 0) else {
        return Err(ToolError::new(
            "OWNER_EVENTS_STATE_INVALID",
            "引用回复事件状态无效",
        ));
    };
    let Some(evicted) = is_safe_int(route.get("ownerReplyEvictedThrough"), 0) else {
        return Err(ToolError::new(
            "OWNER_EVENTS_STATE_INVALID",
            "引用回复事件状态无效",
        ));
    };
    let Some(events) = route.get("ownerReplyEvents").and_then(Value::as_array) else {
        return Err(ToolError::new(
            "OWNER_EVENTS_STATE_INVALID",
            "引用回复事件状态无效",
        ));
    };
    if evicted > counter || gen > MAX_SAFE_INTEGER {
        return Err(ToolError::new(
            "OWNER_EVENTS_STATE_INVALID",
            "引用回复事件状态无效",
        ));
    }
    let mut prior = evicted;
    for ev in events {
        let Some(seq) = is_safe_int(ev.get("sequence"), 0) else {
            return Err(ToolError::new(
                "OWNER_EVENTS_STATE_INVALID",
                "引用回复事件的持久顺序无效",
            ));
        };
        if seq <= prior || seq > counter || ev.get("event_id").and_then(Value::as_str).is_none() {
            return Err(ToolError::new(
                "OWNER_EVENTS_STATE_INVALID",
                "引用回复事件的持久顺序无效",
            ));
        }
        prior = seq;
    }
    Ok(())
}

pub fn handle_napcat_owner_events_read(cfg: &Config, args: &Value) -> ToolOutcome {
    let binding = match cfg.load_binding() {
        Ok(b) => b,
        Err(e) => return ToolOutcome::Error(e),
    };
    if !binding.control_plane.enabled {
        return ToolOutcome::Error(ToolError::new(
            "OWNER_EVENTS_UNSUPPORTED",
            "主人通知通道未启用",
        ));
    }
    let state = match read_control_state_v6(cfg) {
        StateRead::V6(s) => s,
        StateRead::Fallback => return ToolOutcome::FallbackToCold,
    };

    let res = (|| -> Result<Value, ToolError> {
        let route_key = reply_identifier(args.get("route_key"), "route_key")?;
        let conversation_id = reply_identifier(args.get("conversation_id"), "conversation_id")?;
        let original_id =
            reply_identifier(args.get("original_qq_message_id"), "original_qq_message_id")?;
        let expected_gen = is_safe_int(args.get("expected_route_generation"), 1).ok_or_else(|| {
            ToolError::new(
                "OWNER_EVENTS_INVALID_ARGUMENT",
                "原QQ消息ID或预期事件代次无效",
            )
        })?;
        if !is_native_id_signed(&original_id) {
            return Err(ToolError::new(
                "OWNER_EVENTS_INVALID_ARGUMENT",
                "原QQ消息ID或预期事件代次无效",
            ));
        }

        let route = state
            .get("ownerRoutes")
            .and_then(Value::as_object)
            .and_then(|m| m.get(&route_key));
        let Some(route) = route else {
            return Err(ToolError::new(
                "OWNER_EVENTS_SCOPE_MISMATCH",
                "路由未打开或当前对话与绑定不符",
            ));
        };
        if route.get("routeKey").and_then(Value::as_str) != Some(route_key.as_str())
            || route.get("status").and_then(Value::as_str) != Some("open")
            || route.get("conversationId").and_then(Value::as_str) != Some(conversation_id.as_str())
        {
            return Err(ToolError::new(
                "OWNER_EVENTS_SCOPE_MISMATCH",
                "路由未打开或当前对话与绑定不符",
            ));
        }
        let Some(route_gen) = is_safe_int(route.get("ownerEventGeneration"), 1) else {
            return Err(ToolError::new(
                "OWNER_EVENTS_UNSUPPORTED",
                "本路由尚未显式启用结构化回复事件保留",
            ));
        };
        validate_owner_event_route_fields(route)?;
        if route_gen != expected_gen {
            return Err(ToolError::new(
                "OWNER_EVENTS_GENERATION_MISMATCH",
                "路由事件代次已变化",
            ));
        }

        let target_key = route
            .get("targetKey")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string();

        let alert = state
            .get("ownerAlertMessages")
            .and_then(Value::as_object)
            .and_then(|m| m.get(&original_id));
        let Some(alert) = alert else {
            return Err(ToolError::new(
                "OWNER_EVENTS_ORIGINAL_MISMATCH",
                "原通知没有匹配当前路由、目标和事件代次的持久记录",
            ));
        };
        let alert_start_seq = is_safe_int(alert.get("ownerEventStartSequence"), 0);
        if alert.get("routeKey").and_then(Value::as_str) != Some(route_key.as_str())
            || alert.get("targetKey").and_then(Value::as_str) != Some(target_key.as_str())
            || alert.get("conversationId").and_then(Value::as_str) != Some(conversation_id.as_str())
            || alert.get("messageId").and_then(Value::as_str) != Some(original_id.as_str())
            || is_safe_int(alert.get("ownerEventGeneration"), 1) != Some(route_gen)
            || alert_start_seq.is_none()
        {
            return Err(ToolError::new(
                "OWNER_EVENTS_ORIGINAL_MISMATCH",
                "原通知没有匹配当前路由、目标和事件代次的持久记录",
            ));
        }
        let alert_start_seq = alert_start_seq.unwrap();

        let binding_tuple = json!([
            1,
            route_key,
            conversation_id,
            target_key,
            route_gen,
            original_id
        ]);
        let all_events: Vec<&Value> = route
            .get("ownerReplyEvents")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter(|ev| {
                        ev.get("quoted_message_id").and_then(Value::as_str)
                            == Some(original_id.as_str())
                    })
                    .collect()
            })
            .unwrap_or_default();

        let evicted_through =
            is_safe_int(route.get("ownerReplyEvictedThrough"), 0).unwrap_or(0);

        let start: usize = if let Some(cursor_val) = args.get("cursor") {
            let cursor_str = cursor_val.as_str().ok_or_else(|| {
                ToolError::new("OWNER_EVENTS_CURSOR_INVALID", "事件游标无效")
            })?;
            if !is_base64url_chars(cursor_str) || cursor_str.len() > CURSOR_BYTES_LIMIT {
                return Err(ToolError::new(
                    "OWNER_EVENTS_CURSOR_INVALID",
                    "事件游标无效",
                ));
            }
            let decoded = base64url_decode(cursor_str).map_err(|_| {
                ToolError::new("OWNER_EVENTS_CURSOR_INVALID", "事件游标无法解析")
            })?;
            let decoded_str = String::from_utf8(decoded).map_err(|_| {
                ToolError::new("OWNER_EVENTS_CURSOR_INVALID", "事件游标无法解析")
            })?;
            let cursor_json: Value = serde_json::from_str(&decoded_str).map_err(|_| {
                ToolError::new("OWNER_EVENTS_CURSOR_INVALID", "事件游标无法解析")
            })?;
            let Some(arr) = cursor_json.as_array() else {
                return Err(ToolError::new(
                    "OWNER_EVENTS_CURSOR_SCOPE_MISMATCH",
                    "事件游标属于其它路由、原通知或代次",
                ));
            };
            if arr.len() != 7 || Value::Array(arr[0..6].to_vec()) != binding_tuple {
                return Err(ToolError::new(
                    "OWNER_EVENTS_CURSOR_SCOPE_MISMATCH",
                    "事件游标属于其它路由、原通知或代次",
                ));
            }
            let Some(prev_ev_id) = arr[6].as_str() else {
                return Err(ToolError::new(
                    "OWNER_EVENTS_CURSOR_EXPIRED",
                    "游标指向的事件已不在保留范围",
                ));
            };
            let Some(pos) = all_events
                .iter()
                .position(|ev| ev.get("event_id").and_then(Value::as_str) == Some(prev_ev_id))
            else {
                return Err(ToolError::new(
                    "OWNER_EVENTS_CURSOR_EXPIRED",
                    "游标指向的事件已不在保留范围",
                ));
            };
            pos + 1
        } else if evicted_through > alert_start_seq {
            return Err(ToolError::new(
                "OWNER_EVENTS_HISTORY_EXPIRED",
                "原通知之后的事件保留已出现缺口",
            ));
        } else {
            0
        };

        let limit: usize = match args.get("limit") {
            None | Some(Value::Null) => PAGE_SIZE_LIMIT,
            Some(v) => {
                let n = is_safe_int(Some(v), 1).ok_or_else(|| {
                    ToolError::new("OWNER_EVENTS_INVALID_ARGUMENT", "limit须为1至50的整数")
                })?;
                if n > PAGE_SIZE_LIMIT as i64 {
                    return Err(ToolError::new(
                        "OWNER_EVENTS_INVALID_ARGUMENT",
                        "limit须为1至50的整数",
                    ));
                }
                n as usize
            }
        };

        let end = (start + limit).min(all_events.len());
        let selected = if start < all_events.len() {
            &all_events[start..end]
        } else {
            &[]
        };

        if selected.iter().any(|ev| {
            ev.get("unavailable")
                .map_or(false, |u| !u.is_null() && u.as_bool() != Some(false) && u.as_str() != Some(""))
        }) {
            return Err(ToolError::new(
                "OWNER_EVENTS_CONTENT_UNAVAILABLE",
                "此原通知存在未完整保留的原生回复，未确认或消费任何消息",
            ));
        }

        let mut out_events = Vec::with_capacity(selected.len());
        for ev in selected {
            let Some(ev_id) = ev.get("event_id").and_then(Value::as_str) else {
                return Err(ToolError::new(
                    "OWNER_EVENTS_STATE_INVALID",
                    "保留的原生回复字段无效",
                ));
            };
            let Some(msg_id) = ev.get("message_id").and_then(Value::as_str) else {
                return Err(ToolError::new(
                    "OWNER_EVENTS_STATE_INVALID",
                    "保留的原生回复字段无效",
                ));
            };
            let Some(sender_id) = ev.get("sender_id").and_then(Value::as_str) else {
                return Err(ToolError::new(
                    "OWNER_EVENTS_STATE_INVALID",
                    "保留的原生回复字段无效",
                ));
            };
            let Some(msg_seq) = is_safe_int(ev.get("message_seq"), 0) else {
                return Err(ToolError::new(
                    "OWNER_EVENTS_STATE_INVALID",
                    "保留的原生回复字段无效",
                ));
            };
            let Some(text) = ev.get("text").and_then(Value::as_str) else {
                return Err(ToolError::new(
                    "OWNER_EVENTS_STATE_INVALID",
                    "保留的原生回复字段无效",
                ));
            };
            if !is_hex64(ev_id) || !is_native_id_signed(msg_id) || !is_native_id_signed(sender_id) {
                return Err(ToolError::new(
                    "OWNER_EVENTS_STATE_INVALID",
                    "保留的原生回复字段无效",
                ));
            }
            out_events.push(json!({
                "event_id": ev_id,
                "message_id": msg_id,
                "message_seq": msg_seq,
                "quoted_message_id": ev.get("quoted_message_id").and_then(Value::as_str).unwrap_or(&original_id),
                "sender_id": sender_id,
                "text": text
            }));
        }

        if !binding.control_plane.targets.contains_key(&target_key) {
            return Err(ToolError::new(
                "OWNER_EVENTS_SCOPE_MISMATCH",
                "原通知目标已不在当前binding",
            ));
        }

        let partial = start + selected.len() < all_events.len();
        let next_cursor = if partial {
            let last_ev_id = selected
                .last()
                .and_then(|e| e.get("event_id"))
                .and_then(Value::as_str)
                .unwrap_or_default();
            let cursor_arr = json!([
                1,
                route_key,
                conversation_id,
                target_key,
                route_gen,
                original_id,
                last_ev_id
            ]);
            Value::String(base64url_encode(
                serde_json::to_string(&cursor_arr)
                    .unwrap_or_default()
                    .as_bytes(),
            ))
        } else {
            Value::Null
        };

        Ok(json!({
            "ok": true,
            "route": {
                "route_key": route_key,
                "conversation_id": conversation_id,
                "target_key": target_key,
                "generation": route_gen
            },
            "original_qq_message_id": original_id,
            "events": out_events,
            "next_cursor": next_cursor,
            "partial": partial
        }))
    })();

    match res {
        Ok(v) => ToolOutcome::Value(v),
        Err(e) => ToolOutcome::Error(e),
    }
}

// ---------- 3 & 4. owner_window_route_get & owner_window_events_read ----------

fn win_fail(code: &str, message: &str) -> ToolError {
    ToolError::new(format!("OWNER_WINDOW_{code}"), message)
}

fn win_fail_details(code: &str, message: &str, details: Value) -> ToolError {
    ToolError::new(format!("OWNER_WINDOW_{code}"), message).with_details(details)
}

fn win_text(val: Option<&Value>, name: &str, max_len: usize) -> Result<String, ToolError> {
    let s = val
        .and_then(Value::as_str)
        .ok_or_else(|| win_fail("INVALID_ARGUMENT", &format!("{name}无效")))?;
    if s.is_empty()
        || s.trim() != s
        || s.chars().count() > max_len
        || has_ctrl_chars(s)
        || matches!(s, "__proto__" | "constructor" | "prototype" | "*")
    {
        return Err(win_fail("INVALID_ARGUMENT", &format!("{name}无效")));
    }
    Ok(s.to_string())
}

fn exact_object<'a>(
    val: Option<&'a Value>,
    fields: &[&str],
    name: &str,
) -> Result<&'a Map<String, Value>, ToolError> {
    let map = val
        .and_then(Value::as_object)
        .ok_or_else(|| win_fail("INVALID_ARGUMENT", &format!("{name}必须是字段受限的普通对象")))?;
    for k in map.keys() {
        if !fields.contains(&k.as_str()) {
            return Err(win_fail(
                "INVALID_ARGUMENT",
                &format!("{name}必须是字段受限的普通对象"),
            ));
        }
    }
    Ok(map)
}

fn native_window_id(val: Option<&Value>, signed: bool) -> Option<String> {
    let s = match val? {
        Value::String(s) => s.clone(),
        Value::Number(n) => {
            let i = n.as_i64()?;
            if i < -MAX_SAFE_INTEGER || i > MAX_SAFE_INTEGER {
                return None;
            }
            i.to_string()
        }
        _ => return None,
    };
    let ok = if signed {
        is_native_id_signed(&s)
    } else {
        is_native_id_unsigned(&s)
    };
    if ok {
        Some(s)
    } else {
        None
    }
}

fn validate_window_binding(val: Option<&Value>) -> Result<(), ToolError> {
    let obj = exact_object(val, &["generation", "owner_key", "target"], "window_binding")?;
    if is_safe_int(obj.get("generation"), 1).is_none() {
        return Err(win_fail(
            "INVALID_ARGUMENT",
            "window_binding.generation须为正安全整数",
        ));
    }
    let fields = [
        "machine_id",
        "host",
        "surface",
        "conversation_id",
        "binding_id",
        "binding_generation",
    ];
    let target = exact_object(obj.get("target"), &fields, "window_binding.target")?;
    let machine_id = win_text(target.get("machine_id"), "machine_id", 128)?;
    let host = win_text(target.get("host"), "host", 64)?;
    let surface = win_text(target.get("surface"), "surface", 64)?;
    let conversation_id = win_text(target.get("conversation_id"), "conversation_id", 256)?;
    let _binding_id = win_text(target.get("binding_id"), "binding_id", 128)?;
    if is_safe_int(target.get("binding_generation"), 1).is_none() {
        return Err(win_fail(
            "INVALID_ARGUMENT",
            "binding_generation须为正安全整数",
        ));
    }
    let expected_owner_key = serde_json::to_string(&json!([
        machine_id,
        host,
        surface,
        conversation_id
    ]))
    .unwrap_or_default();
    if obj.get("owner_key").and_then(Value::as_str) != Some(expected_owner_key.as_str()) {
        return Err(win_fail(
            "BINDING_IDENTITY_MISMATCH",
            "owner_key与模型四元身份不一致",
        ));
    }
    Ok(())
}

#[derive(Debug, PartialEq, Eq)]
struct WindowPolicy {
    target_type: String,
    target_id: String,
    self_id: String,
    allowlist: Vec<String>,
}

fn validate_route_window_policy(route: &Value) -> Result<WindowPolicy, ToolError> {
    let target = exact_object(route.get("windowTarget"), &["type", "id"], "窗口目标")?;
    let t_type = target
        .get("type")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let t_id = native_window_id(target.get("id"), false);
    let self_id = native_window_id(route.get("windowSelfId"), false);
    if (t_type != "private" && t_type != "group") || t_id.is_none() || self_id.is_none() {
        return Err(win_fail(
            "TRUST_UNAVAILABLE",
            "缺少可信窗口或本机账号身份",
        ));
    }
    let t_id = t_id.unwrap();
    let self_id = self_id.unwrap();
    let mut allowlist: Vec<String> = Vec::new();
    let mut seen = HashSet::new();
    if let Some(arr) = route
        .get("windowOwnerSenderAllowlist")
        .and_then(Value::as_array)
    {
        for item in arr {
            let Some(s) = item.as_str() else {
                return Err(win_fail(
                    "TRUST_UNAVAILABLE",
                    "窗口缺少严格约束的本人sender映射",
                ));
            };
            if native_window_id(Some(item), false).as_deref() != Some(s) {
                return Err(win_fail(
                    "TRUST_UNAVAILABLE",
                    "窗口缺少严格约束的本人sender映射",
                ));
            }
            if seen.insert(s.to_string()) {
                allowlist.push(s.to_string());
            }
        }
    }
    allowlist.sort();
    if allowlist.is_empty()
        || (t_type == "private" && (allowlist.len() != 1 || allowlist[0] != t_id))
    {
        return Err(win_fail(
            "TRUST_UNAVAILABLE",
            "窗口缺少严格约束的本人sender映射",
        ));
    }
    Ok(WindowPolicy {
        target_type: t_type.to_string(),
        target_id: t_id,
        self_id,
        allowlist,
    })
}

fn validate_owner_window_route(route: &Value) -> Result<(), ToolError> {
    if route.get("windowCapture").and_then(Value::as_bool) != Some(true)
        || route.get("replyDelivery").and_then(Value::as_str) != Some("events_only")
    {
        return Err(win_fail("STATE_INVALID", "窗口事件账本结构无效"));
    }
    let Some(win_gen) = is_safe_int(route.get("windowRouteGeneration"), 1) else {
        return Err(win_fail("STATE_INVALID", "窗口事件账本结构无效"));
    };
    let Some(counter) = is_safe_int(route.get("ownerWindowEventCounter"), 0) else {
        return Err(win_fail("STATE_INVALID", "窗口事件账本结构无效"));
    };
    let Some(evicted) = is_safe_int(route.get("ownerWindowEvictedThrough"), 0) else {
        return Err(win_fail("STATE_INVALID", "窗口事件账本结构无效"));
    };
    let Some(events) = route.get("ownerWindowEvents").and_then(Value::as_array) else {
        return Err(win_fail("STATE_INVALID", "窗口事件账本结构无效"));
    };
    let Some(seen_keys) = route.get("windowSeenMessageKeys").and_then(Value::as_array) else {
        return Err(win_fail("STATE_INVALID", "窗口事件账本结构无效"));
    };
    let Some(receipts) = route
        .get("windowRegistrationReceipts")
        .and_then(Value::as_array)
    else {
        return Err(win_fail("STATE_INVALID", "窗口事件账本结构无效"));
    };
    if evicted > counter
        || seen_keys.len() > 50
        || receipts.len() > REGISTRATION_RECEIPTS_LIMIT
    {
        return Err(win_fail("STATE_INVALID", "窗口事件账本结构无效"));
    }
    validate_window_binding(route.get("windowBinding"))?;
    let policy = validate_route_window_policy(route)?;
    for k in seen_keys {
        win_text(Some(k), "windowSeenMessageKeys", 768)?;
    }

    let route_key = route.get("routeKey").and_then(Value::as_str).unwrap_or("");
    let conv_id = route
        .get("conversationId")
        .and_then(Value::as_str)
        .unwrap_or("");
    let target_key = route.get("targetKey").and_then(Value::as_str).unwrap_or("");

    let mut previous = evicted;
    let mut event_ids = HashSet::new();
    for ev in events {
        let Some(seq) = is_safe_int(ev.get("sequence"), 1) else {
            return Err(win_fail("STATE_INVALID", "窗口事件的持久顺序或来源无效"));
        };
        let Some(ev_id) = ev.get("event_id").and_then(Value::as_str) else {
            return Err(win_fail("STATE_INVALID", "窗口事件的持久顺序或来源无效"));
        };
        let Some(ev_route_gen) = is_safe_int(ev.get("route_generation"), 1) else {
            return Err(win_fail("STATE_INVALID", "窗口事件的持久顺序或来源无效"));
        };
        let Some(win_obj) = ev.get("window").and_then(Value::as_object) else {
            return Err(win_fail("STATE_INVALID", "窗口事件的持久顺序或来源无效"));
        };
        let win_match = win_obj.len() == 4
            && win_obj.get("channel").and_then(Value::as_str) == Some("qq")
            && win_obj.get("type").and_then(Value::as_str) == Some(policy.target_type.as_str())
            && win_obj.get("id").and_then(Value::as_str) == Some(policy.target_id.as_str())
            && win_obj.get("self_id").and_then(Value::as_str) == Some(policy.self_id.as_str());

        if seq != previous + 1
            || seq > counter
            || !is_hex64(ev_id)
            || event_ids.contains(ev_id)
            || ev_route_gen > win_gen
            || ev.get("route_key").and_then(Value::as_str) != Some(route_key)
            || ev.get("conversation_id").and_then(Value::as_str) != Some(conv_id)
            || ev.get("target_key").and_then(Value::as_str) != Some(target_key)
            || !win_match
        {
            return Err(win_fail("STATE_INVALID", "窗口事件的持久顺序或来源无效"));
        }

        validate_window_binding(ev.get("window_binding"))?;

        let Some(ev_allow) = ev
            .get("owner_sender_allowlist")
            .and_then(Value::as_array)
        else {
            return Err(win_fail("STATE_INVALID", "窗口事件的本人映射快照无效"));
        };
        if ev_allow.is_empty()
            || ev_allow
                .iter()
                .any(|s| native_window_id(Some(s), false).is_none())
            || (policy.target_type == "private"
                && (ev_allow.len() != 1
                    || ev_allow[0].as_str() != Some(policy.target_id.as_str())))
        {
            return Err(win_fail("STATE_INVALID", "窗口事件的本人映射快照无效"));
        }

        match ev.get("unavailable") {
            None => {
                let msg_id_ok = native_window_id(ev.get("message_id"), true).is_some();
                let sender_id = native_window_id(ev.get("sender_id"), false);
                let sender_in_allow = sender_id.as_ref().map_or(false, |sid| {
                    ev_allow.iter().any(|a| a.as_str() == Some(sid.as_str()))
                });
                let seq_ok = is_safe_int(ev.get("message_seq"), 0).is_some();
                let text_ok = ev.get("text").and_then(Value::as_str).is_some();
                if !msg_id_ok || !sender_in_allow || !seq_ok || !text_ok {
                    return Err(win_fail("STATE_INVALID", "窗口原生事件字段无效"));
                }
            }
            Some(v) => {
                if !v.is_string() {
                    return Err(win_fail("STATE_INVALID", "窗口内容缺失标记无效"));
                }
            }
        }
        previous = seq;
        event_ids.insert(ev_id.to_string());
    }

    let events_bytes = serde_json::to_string(events)
        .map(|s| s.len())
        .unwrap_or(usize::MAX);
    if previous != counter || events_bytes > CACHE_BYTES_LIMIT {
        return Err(win_fail("STATE_INVALID", "窗口事件保留范围或大小无效"));
    }

    let mut receipt_keys = HashSet::new();
    for rec in receipts {
        let dk = win_text(rec.get("dedupe_key"), "dedupe_key", 200)?;
        let fp = rec
            .get("fingerprint")
            .and_then(Value::as_str)
            .unwrap_or("");
        let exp = is_safe_int(rec.get("expected_generation"), 0);
        let app = is_safe_int(rec.get("applied_generation"), 1);
        if receipt_keys.contains(&dk)
            || !is_hex64(fp)
            || exp.is_none()
            || app.map_or(true, |a| a > win_gen)
        {
            return Err(win_fail("STATE_INVALID", "窗口注册回执无效"));
        }
        receipt_keys.insert(dk);
    }

    Ok(())
}

fn scoped_route<'a>(
    state: &'a Value,
    route_key_val: Option<&Value>,
    conv_id_val: Option<&Value>,
    require_open: bool,
) -> Result<&'a Value, ToolError> {
    let route_key = win_text(route_key_val, "route_key", 256)?;
    let conv_id = win_text(conv_id_val, "conversation_id", 256)?;
    let route = state
        .get("ownerRoutes")
        .and_then(Value::as_object)
        .and_then(|m| m.get(&route_key));
    let Some(route) = route else {
        return Err(win_fail(
            "SCOPE_MISMATCH",
            "窗口路由、组件对话或打开状态不匹配",
        ));
    };
    if route.get("windowCapture").and_then(Value::as_bool) != Some(true)
        || route.get("routeKey").and_then(Value::as_str) != Some(route_key.as_str())
        || route.get("conversationId").and_then(Value::as_str) != Some(conv_id.as_str())
        || (require_open && route.get("status").and_then(Value::as_str) != Some("open"))
    {
        return Err(win_fail(
            "SCOPE_MISMATCH",
            "窗口路由、组件对话或打开状态不匹配",
        ));
    }
    validate_owner_window_route(route)?;
    Ok(route)
}

fn public_owner_window_route(route: &Value) -> Value {
    let target_type = route
        .get("windowTarget")
        .and_then(|t| t.get("type"))
        .and_then(Value::as_str)
        .unwrap_or("");
    let target_id = route
        .get("windowTarget")
        .and_then(|t| t.get("id"))
        .and_then(Value::as_str)
        .unwrap_or("");
    let self_id = route
        .get("windowSelfId")
        .and_then(Value::as_str)
        .unwrap_or("");
    let baseline_count = route
        .get("baselineMessageKeys")
        .and_then(Value::as_array)
        .map(|a| a.len())
        .unwrap_or(0);
    json!({
        "route_key": route.get("routeKey").cloned().unwrap_or(Value::Null),
        "conversation_id": route.get("conversationId").cloned().unwrap_or(Value::Null),
        "target_key": route.get("targetKey").cloned().unwrap_or(Value::Null),
        "route_generation": route.get("windowRouteGeneration").cloned().unwrap_or(Value::Null),
        "status": route.get("status").cloned().unwrap_or(Value::Null),
        "capture_owner_events": true,
        "reply_delivery": "events_only",
        "window_capture": true,
        "window": {
            "channel": "qq",
            "type": target_type,
            "id": target_id,
            "self_id": self_id
        },
        "window_binding": route.get("windowBinding").cloned().unwrap_or(Value::Null),
        "owner_sender_allowlist": route.get("windowOwnerSenderAllowlist").cloned().unwrap_or_else(|| json!([])),
        "baseline_message_count": baseline_count,
        "opened_at": route.get("openedAt").cloned().unwrap_or(Value::Null),
        "closed_at": route.get("closedAt").cloned().unwrap_or(Value::Null)
    })
}

fn current_owner_window_policy(cfg: &Config, target_key: &str) -> Result<WindowPolicy, ToolError> {
    let binding = cfg.load_binding()?;
    if !binding.control_plane.enabled {
        return Err(win_fail("UNSUPPORTED", "主人通知通道未启用"));
    }
    let raw = cfg.load_raw_binding_value().map_err(|_| {
        win_fail("TRUST_UNAVAILABLE", "无法从既有私有binding核对窗口授权")
    })?;
    let raw_cp = raw.get("controlPlane");
    let raw_enabled = raw_cp
        .and_then(|c| c.get("enabled"))
        .and_then(Value::as_bool)
        == Some(true);
    let raw_self_id = raw
        .get("expectedSelfId")
        .map(|v| match v {
            Value::String(s) => s.trim().to_string(),
            Value::Number(n) => n.to_string(),
            other => other.to_string().trim().to_string(),
        })
        .unwrap_or_default();
    if !raw_enabled || raw_self_id != binding.expected_self_id {
        return Err(win_fail(
            "TRUST_UNAVAILABLE",
            "私有binding与当前通知配置身份不一致",
        ));
    }
    let raw_targets = raw_cp
        .and_then(|c| c.get("targets"))
        .and_then(Value::as_object);
    let configured = binding.control_plane.targets.get(target_key);
    let raw_target = raw_targets.and_then(|m| m.get(target_key));
    let raw_type = raw_target
        .and_then(|t| t.get("type"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    let raw_id_val = raw_target.and_then(|t| t.get("id")).map(|v| match v {
        Value::String(s) => Value::String(s.trim().to_string()),
        other => other.clone(),
    });
    let id = native_window_id(raw_id_val.as_ref(), false);
    let self_id = native_window_id(
        Some(&Value::String(binding.expected_self_id.clone())),
        false,
    );
    let Some(configured) = configured else {
        return Err(win_fail(
            "TRUST_UNAVAILABLE",
            "target_key没有可信的预配置QQ窗口",
        ));
    };
    if configured.kind != raw_type
        || (raw_type != "private" && raw_type != "group")
        || id.is_none()
        || self_id.is_none()
    {
        return Err(win_fail(
            "TRUST_UNAVAILABLE",
            "target_key没有可信的预配置QQ窗口",
        ));
    }
    let id = id.unwrap();
    let self_id = self_id.unwrap();
    let allowlist = if raw_type == "private" {
        vec![id.clone()]
    } else {
        let mut set = HashSet::new();
        let mut list = Vec::new();
        for (k, v) in &binding.control_plane.targets {
            if v.kind == "private" {
                if let Some(rt) = raw_targets.and_then(|m| m.get(k)) {
                    let rt_type = rt
                        .get("type")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .trim()
                        .to_ascii_lowercase();
                    if rt_type == "private" {
                        let rid = rt.get("id").map(|iv| match iv {
                            Value::String(s) => Value::String(s.trim().to_string()),
                            other => other.clone(),
                        });
                        if let Some(nid) = native_window_id(rid.as_ref(), false) {
                            if set.insert(nid.clone()) {
                                list.push(nid);
                            }
                        }
                    }
                }
            }
        }
        list.sort();
        list
    };
    if allowlist.is_empty() {
        return Err(win_fail(
            "TRUST_UNAVAILABLE",
            "group窗口缺少预配置private目标中的可信本人映射",
        ));
    }
    if raw_type == "group" && allowlist.len() != 1 {
        return Err(win_fail(
            "TRUST_AMBIGUOUS",
            "多个不同private目标无法唯一确认group窗口的本人，须补充精确私有归属后接入",
        ));
    }
    Ok(WindowPolicy {
        target_type: raw_type,
        target_id: id,
        self_id,
        allowlist,
    })
}

pub fn handle_napcat_owner_window_route_get(cfg: &Config, args: &Value) -> ToolOutcome {
    let state = match read_control_state_v6(cfg) {
        StateRead::V6(s) => s,
        StateRead::Fallback => return ToolOutcome::FallbackToCold,
    };
    let res = (|| -> Result<Value, ToolError> {
        let route = scoped_route(&state, args.get("route_key"), args.get("conversation_id"), false)?;
        let receipt = match args.get("dedupe_key") {
            None => Value::Null,
            Some(dk_val) => {
                let dk = win_text(Some(dk_val), "dedupe_key", 200)?;
                route
                    .get("windowRegistrationReceipts")
                    .and_then(Value::as_array)
                    .and_then(|arr| {
                        arr.iter()
                            .find(|e| e.get("dedupe_key").and_then(Value::as_str) == Some(dk.as_str()))
                    })
                    .cloned()
                    .unwrap_or(Value::Null)
            }
        };
        Ok(json!({
            "ok": true,
            "route": public_owner_window_route(route),
            "registration": receipt
        }))
    })();
    match res {
        Ok(v) => ToolOutcome::Value(v),
        Err(e) => ToolOutcome::Error(e),
    }
}

pub fn handle_napcat_owner_window_events_read(cfg: &Config, args: &Value) -> ToolOutcome {
    let state = match read_control_state_v6(cfg) {
        StateRead::V6(s) => s,
        StateRead::Fallback => return ToolOutcome::FallbackToCold,
    };
    let res = (|| -> Result<Value, ToolError> {
        // Mirrors control-plane.mjs: getOwnerWindowRoute -> requireCurrentWindowPolicy -> readOwnerWindowEventsPage
        let route_any =
            scoped_route(&state, args.get("route_key"), args.get("conversation_id"), false)?;
        let target_key = route_any
            .get("targetKey")
            .and_then(Value::as_str)
            .unwrap_or("");
        let route_policy = validate_route_window_policy(route_any)?;
        let current_policy = current_owner_window_policy(cfg, target_key)?;
        if route_policy != current_policy {
            return Err(win_fail(
                "TRUST_CHANGED",
                "窗口或本人映射已变化，须核当前授权后重新CAS登记",
            ));
        }

        // Now requireOpen = true
        let route = scoped_route(&state, args.get("route_key"), args.get("conversation_id"), true)?;
        let win_gen = is_safe_int(route.get("windowRouteGeneration"), 1).unwrap();
        let expected_gen = is_safe_int(args.get("expected_route_generation"), 1);
        if expected_gen != Some(win_gen) {
            return Err(win_fail(
                "GENERATION_MISMATCH",
                "读取窗口路由的预期代次已变化",
            ));
        }
        let limit: usize = match args.get("limit") {
            None | Some(Value::Null) => PAGE_SIZE_LIMIT,
            Some(v) => {
                let n = is_safe_int(Some(v), 1)
                    .ok_or_else(|| win_fail("INVALID_ARGUMENT", "limit须为1至50的整数"))?;
                if n > PAGE_SIZE_LIMIT as i64 {
                    return Err(win_fail("INVALID_ARGUMENT", "limit须为1至50的整数"));
                }
                n as usize
            }
        };

        let route_key = route.get("routeKey").and_then(Value::as_str).unwrap_or("");
        let conv_id = route
            .get("conversationId")
            .and_then(Value::as_str)
            .unwrap_or("");
        let scope = json!([1, route_key, conv_id, target_key, win_gen]);
        let events = route
            .get("ownerWindowEvents")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let evicted = is_safe_int(route.get("ownerWindowEvictedThrough"), 0).unwrap_or(0);
        let counter = is_safe_int(route.get("ownerWindowEventCounter"), 0).unwrap_or(0);

        let cursor_input = args.get("cursor");
        let start: usize = if let Some(cv) = cursor_input {
            let cs = cv
                .as_str()
                .ok_or_else(|| win_fail("CURSOR_INVALID", "窗口事件游标无效"))?;
            if !is_base64url_chars(cs) || cs.chars().count() > CURSOR_BYTES_LIMIT {
                return Err(win_fail("CURSOR_INVALID", "窗口事件游标无效"));
            }
            let decoded = base64url_decode(cs)
                .map_err(|_| win_fail("CURSOR_INVALID", "窗口事件游标无法解析"))?;
            let decoded_str = String::from_utf8(decoded)
                .map_err(|_| win_fail("CURSOR_INVALID", "窗口事件游标无法解析"))?;
            let parsed: Value = serde_json::from_str(&decoded_str)
                .map_err(|_| win_fail("CURSOR_INVALID", "窗口事件游标无法解析"))?;
            let Some(arr) = parsed.as_array() else {
                return Err(win_fail(
                    "CURSOR_SCOPE_MISMATCH",
                    "窗口事件游标属于其它路由、组件或代次",
                ));
            };
            if arr.len() != 7 || Value::Array(arr[0..5].to_vec()) != scope {
                return Err(win_fail(
                    "CURSOR_SCOPE_MISMATCH",
                    "窗口事件游标属于其它路由、组件或代次",
                ));
            }
            let prev_seq = arr[5].as_i64();
            let prev_id = arr[6].as_str();
            let pos = events.iter().position(|ev| {
                ev.get("sequence").and_then(Value::as_i64) == prev_seq
                    && ev.get("event_id").and_then(Value::as_str) == prev_id
            });
            let Some(pos) = pos else {
                return Err(win_fail_details(
                    "CURSOR_EXPIRED",
                    "窗口游标锚点已不在保留范围",
                    json!({ "evicted_through": evicted }),
                ));
            };
            pos + 1
        } else if evicted > 0 {
            return Err(win_fail_details(
                "HISTORY_EXPIRED",
                "窗口事件保留已出现缺口",
                json!({ "evicted_through": evicted }),
            ));
        } else {
            0
        };

        let end = (start + limit).min(events.len());
        let selected = if start < events.len() {
            &events[start..end]
        } else {
            &[]
        };

        let unavailable: Vec<Value> = selected
            .iter()
            .filter(|ev| {
                ev.get("unavailable")
                    .map_or(false, |u| !u.is_null() && u.as_bool() != Some(false) && u.as_str() != Some(""))
            })
            .map(|ev| {
                json!({
                    "event_id": ev.get("event_id").cloned().unwrap_or(Value::Null),
                    "reason": ev.get("unavailable").cloned().unwrap_or(Value::Null)
                })
            })
            .collect();
        if !unavailable.is_empty() {
            return Err(win_fail_details(
                "CONTENT_UNAVAILABLE",
                "此页存在未完整保留的原生窗口消息",
                json!({ "events": unavailable }),
            ));
        }

        let mut out_events = Vec::with_capacity(selected.len());
        for ev in selected {
            let mut obj = ev.as_object().cloned().unwrap_or_default();
            obj.remove("sequence");
            let text_val = obj.get("text").cloned().unwrap_or(Value::Null);
            obj.insert("content".into(), text_val);
            obj.insert("source_kind".into(), Value::String("human_message".into()));
            out_events.push(Value::Object(obj));
        }

        let next_cursor = if let Some(last) = selected.last() {
            let last_seq = last.get("sequence").cloned().unwrap_or(Value::Null);
            let last_id = last.get("event_id").cloned().unwrap_or(Value::Null);
            let cur_arr = json!([1, route_key, conv_id, target_key, win_gen, last_seq, last_id]);
            Value::String(base64url_encode(
                serde_json::to_string(&cur_arr)
                    .unwrap_or_default()
                    .as_bytes(),
            ))
        } else {
            cursor_input.cloned().unwrap_or(Value::Null)
        };

        let first_seq = events
            .first()
            .and_then(|e| e.get("sequence"))
            .cloned()
            .unwrap_or(Value::Null);
        let cache_bytes = serde_json::to_string(&events).map(|s| s.len()).unwrap_or(0);

        Ok(json!({
            "ok": true,
            "route": public_owner_window_route(route),
            "events": out_events,
            "next_cursor": next_cursor,
            "partial": start + selected.len() < events.len(),
            "retention": {
                "first_sequence": first_seq,
                "last_sequence": counter,
                "evicted_through": evicted,
                "retained_count": events.len(),
                "cache_bytes": cache_bytes,
                "max_cache_bytes": CACHE_BYTES_LIMIT
            },
            "source": {
                "mode": "recent_history",
                "max_messages_per_poll": 50,
                "continuity": "not_guaranteed"
            }
        }))
    })();
    match res {
        Ok(v) => ToolOutcome::Value(v),
        Err(e) => ToolOutcome::Error(e),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_base64url_roundtrip() {
        let samples = [
            b"".as_slice(),
            b"a",
            b"ab",
            b"abc",
            br#"[1,"route-1","conv-1","owner",3,2,"cccc"]"#,
        ];
        for s in samples {
            let enc = base64url_encode(s);
            assert!(!enc.contains('='));
            assert!(!enc.contains('+'));
            assert!(!enc.contains('/'));
            let dec = base64url_decode(&enc).unwrap();
            assert_eq!(dec, s);
        }
        assert!(base64url_decode("abc=").is_err());
        assert!(base64url_decode("a").is_err());
    }

    #[test]
    fn test_native_id_rules() {
        assert!(is_native_id_unsigned("700000001"));
        assert!(!is_native_id_unsigned("0123"));
        assert!(!is_native_id_unsigned("-123"));
        assert!(is_native_id_signed("-123"));
        assert!(is_native_id_signed("90001"));
        assert!(!is_native_id_signed("-0"));
    }
}
