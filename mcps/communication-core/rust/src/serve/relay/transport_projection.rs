use chrono::{DateTime, SecondsFormat, Utc};
use serde_json::{json, Value};

use super::super::channels::relay_envelope::ALLOWED_RELAY_OPS;
use super::{
    crypto::{encrypt_relay_payload, sha256_hex},
    protocol::delivery_stage,
    RelayError, RelayInboundEvent, RelayPeerConfig, RelayResult, RelayRouteIdentity,
    RelaySendRequest,
};

pub fn deterministic_relay_id(
    local_machine: &str,
    target_machine: &str,
    dedupe_key: &str,
) -> String {
    let digest = sha256_hex(
        format!("CATRELAY-ID-V1|{local_machine}|{target_machine}|{dedupe_key}").as_bytes(),
    );
    format!("crly_{}", &digest[..32])
}

pub(super) struct PayloadEnvelope<'fields> {
    pub local_machine: &'fields str,
    pub local_peer: &'fields str,
    pub target_peer: &'fields str,
    pub secret: &'fields str,
    pub id: &'fields str,
    pub dedupe_key: &'fields str,
    pub payload: &'fields Value,
    pub origin: &'fields str,
    pub ttl_sec: u64,
    pub created_at_ms: i64,
    pub access_token: Option<&'fields str>,
}

pub(super) fn build_envelope(fields: PayloadEnvelope<'_>) -> RelayResult<Value> {
    let mut envelope = json!({
        "msg_id":fields.id,"dedupe_key":fields.dedupe_key,"from_peer":fields.local_peer,
        "from_machine":fields.local_machine,"target_entity":fields.target_peer,
        "origin_kind":fields.origin,"external_event_id":null,"created_at_ms":fields.created_at_ms,
        "ttl_sec":fields.ttl_sec,"backfill":false,"drain_handoff":false,
    });
    if let Some(token) = fields.access_token.filter(|token| !token.is_empty()) {
        envelope["access_token"] = token.into();
    }
    let encoded = serde_json::to_vec(fields.payload)?;
    let encrypted = encrypt_relay_payload(fields.secret, &envelope, &encoded, "auto")?;
    let fields = encrypted
        .as_object()
        .ok_or_else(|| RelayError::new("ENVELOPE_INVALID", "invalid encrypted field set"))?;
    envelope
        .as_object_mut()
        .expect("constructed envelope")
        .extend(fields.clone());
    Ok(envelope)
}

pub(super) fn valid_op(op: &str) -> bool {
    ALLOWED_RELAY_OPS.contains(&op)
        || matches!(op, "directory_query" | "directory_reply" | "external_event" | "webhook")
}

pub(super) fn project_external_webhook(
    local_machine: &str,
    envelope: &Value,
    payload: &Value,
) -> RelayResult<RelayInboundEvent> {
    let relay_id = required_text(envelope, "msg_id", 128)?;
    let from_peer = envelope["from_peer"]
        .as_str()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or("cloud-webhook");
    let raw_body = payload
        .get("summary")
        .or_else(|| payload.get("body"))
        .and_then(Value::as_str)
        .map(str::to_string)
        .unwrap_or_else(|| serde_json::to_string(payload).unwrap_or_default());
    let frame = json!({
        "relay_id": relay_id,
        "op": "external_event",
        "from_machine": from_peer,
        "to_machine": local_machine,
        "source": format!("cloud/webhook/{from_peer}"),
        "recipients": [],
        "body": raw_body,
        "payload": payload,
        "meta": {
            "msg_id": relay_id,
            "target_entity": envelope["target_entity"],
            "from_peer": from_peer,
            "created_at_ms": envelope["created_at_ms"],
        },
        "origin": {
            "kind": "external_event",
            "channel": "cloud_relay",
            "source_ref": relay_id,
        }
    });
    Ok(RelayInboundEvent {
        seq: 0,
        relay_id: relay_id.into(),
        from_machine: from_peer.to_string(),
        op: "external_event".to_string(),
        frame,
        attachments: Vec::new(),
        received_at: iso(envelope["created_at_ms"].as_i64()),
        transport_mode: "cloud".into(),
    })
}

pub(super) fn outgoing_payload(
    request: &RelaySendRequest,
    via_bundle: bool,
    bundle: Value,
    hint: Option<Value>,
) -> Value {
    let meta = if let Some(obj) = request.meta.as_object() {
        let filtered: serde_json::Map<String, Value> = obj
            .iter()
            .filter(|(k, _)| !k.starts_with("__local_"))
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect();
        Value::Object(filtered)
    } else {
        json!({})
    };
    let mut payload = json!({
        "op":request.op,"source":request.source,"recipients":request.recipients,
        "in_reply_to":request.in_reply_to,"body":request.body,"meta":meta,
        "bundle_ref":bundle,
    });
    if via_bundle {
        payload["via_bundle"] = true.into();
        let mut raw = json!({
            "op":request.op,"source":request.source,"recipients":request.recipients,
            "in_reply_to":request.in_reply_to,"body":request.body,"meta":meta,
        });
        if let Some(data) = request.meta.get("relay_data") {
            raw["data"] = data.clone();
            payload["data"] = data.clone();
        }
        payload["raw_payload_json"] = raw;
    }
    if let Some(lan) = hint {
        payload["lan_hint"] = lan;
    }
    payload
}

pub(super) fn verified_sender<'peers>(
    peers: &'peers [RelayPeerConfig],
    local_peer: &str,
    envelope: &Value,
) -> Option<&'peers RelayPeerConfig> {
    if envelope["target_entity"] != local_peer {
        return None;
    }
    let from_peer = envelope["from_peer"].as_str()?;
    let peer = peers.iter().find(|peer| peer.peer_id == from_peer)?;
    if envelope
        .get("from_machine")
        .is_some_and(|machine| machine.as_str() != Some(peer.machine_id.as_str()))
    {
        return None;
    }
    Some(peer)
}

pub(super) fn project_message(
    local_machine: &str,
    peer: &RelayPeerConfig,
    envelope: &Value,
    payload: &Value,
) -> RelayResult<RelayInboundEvent> {
    let relay_id = required_text(envelope, "msg_id", 128)?;
    let op = required_text(payload, "op", 64)?;
    let is_external = envelope["origin_kind"] == "external_event";
    if !valid_op(op)
        || !matches!(
            envelope["origin_kind"].as_str(),
            Some("agent_peer" | "human_owner" | "external_event")
        )
    {
        return Err(RelayError::new(
            "RELAY_PAYLOAD_INVALID",
            "unrecognized relay message operation or origin",
        ));
    }
    let source = required_text(payload, "source", 2048)?;
    let body = payload["body"].as_str().unwrap_or_default();
    let recipients = payload
        .get("recipients")
        .and_then(Value::as_array)
        .filter(|values| values.len() <= 16)
        .ok_or_else(|| RelayError::new("RELAY_PAYLOAD_INVALID", "invalid relay recipients"))?;
    if body.len() > 256 * 1024 {
        return Err(RelayError::new(
            "RELAY_PAYLOAD_INVALID",
            "relay text exceeds the transport limit",
        ));
    }
    let mut frame = json!({
        "relay_id":relay_id,"op":op,"from_machine":peer.machine_id,"to_machine":local_machine,
        "source":source,"recipients":recipients,"body":body,
        "body_sha256":body_hash(body),
        "route_binding":RelayRouteIdentity::from(peer),
        "meta":payload.get("meta").filter(|value| value.is_object()).cloned().unwrap_or_else(|| json!({})),
    });
    if let Some(reply_to) = payload["in_reply_to"]
        .as_str()
        .filter(|value| !value.is_empty() && value.len() <= 128)
    {
        frame["in_reply_to"] = reply_to.into();
    }
    if let Some(data) = payload
        .get("data")
        .or_else(|| payload.pointer("/raw_payload_json/data"))
    {
        frame["data"] = data.clone();
    }
    if is_external {
        frame["origin"] =
            json!({"kind":"external_event","channel":"cloud_relay","source_ref":relay_id});
    }
    Ok(RelayInboundEvent {
        seq: 0,
        relay_id: relay_id.into(),
        from_machine: peer.machine_id.clone(),
        op: op.into(),
        frame,
        attachments: Vec::new(),
        received_at: iso(envelope["created_at_ms"].as_i64()),
        transport_mode: if payload
            .pointer("/bundle_ref/transport")
            .and_then(Value::as_str)
            == Some("lan_direct")
        {
            "lan".into()
        } else {
            "cloud".into()
        },
    })
}

pub(super) fn project_state(
    local_machine: &str,
    local_peer: &str,
    peer: &RelayPeerConfig,
    state: &Value,
    original: &Value,
) -> Option<RelayInboundEvent> {
    let msg_id = state["msg_id"].as_str()?;
    let reporter = state["reporter_peer"].as_str()?;
    if state["from_peer"] != local_peer
        || state["target_entity"] != peer.peer_id
        || original["msg_id"] != msg_id
        || original["from_peer"] != local_peer
        || original["target_entity"] != peer.peer_id
        || reporter.split('#').next()? != peer.peer_id
    {
        return None;
    }
    let stage = state["stage"].as_u64()?;
    let ack_seq = state["ack_seq"].as_u64().filter(|sequence| *sequence > 0)?;
    let meta = &state["meta"];
    let mut source = meta["source_endpoint"]
        .as_str()
        .unwrap_or("antigravity/desktop/relay-ack");
    if source.len() > 2048 {
        source = "antigravity/desktop/relay-ack";
    }
    let recipient = meta
        .get("reply_recipient")
        .filter(|value| !value.is_null())
        .cloned()
        .unwrap_or_else(|| json!("antigravity/desktop/relay-ack"));
    let (op, id, event_meta) = match stage {
        stage
            if stage == u64::from(delivery_stage::CORE_INGESTED)
                || stage == u64::from(delivery_stage::HOST_DELIVERED) =>
        {
            if reporter != peer.peer_id {
                return None;
            }
            let mut deliveries = meta["recipient_deliveries"]
                .as_array()
                .cloned()
                .unwrap_or_default();
            if deliveries.len() > 16 || deliveries.iter().any(|item| !item.is_object()) {
                return None;
            }
            if stage == u64::from(delivery_stage::HOST_DELIVERED) {
                for item in &mut deliveries {
                    item["delivery_status"] = "accepted".into();
                }
            }
            let mut projected = json!({
                "ok":meta["ok"] != false, "origin_relay_id":msg_id,
                "request_id":meta["request_id"],"recipient_deliveries":deliveries,
            });
            if let Some(error) = meta.get("error") {
                projected["error"] = error.clone();
            }
            (
                "delivery_ack",
                format!("ack_{msg_id}_s{stage}_{ack_seq}"),
                projected,
            )
        }
        stage if stage == u64::from(delivery_stage::PROCESSED) => {
            let result = state["result"].as_str()?;
            if !matches!(result, "processing" | "done" | "failed") {
                return None;
            }
            if let Some((_, reporter_message)) = reporter.split_once('#') {
                if meta["local_message_id"].as_str() != Some(reporter_message) {
                    return None;
                }
            }
            (
                "processing_ack",
                format!("pack_{msg_id}_{ack_seq}_{result}"),
                json!({
                    "origin_relay_id":msg_id,"origin_message_id":meta["origin_message_id"],
                    "local_message_id":meta["local_message_id"],"processing":result,
                    "ack_seq":ack_seq,"note":state["note"],"reply_message_id":meta["reply_message_id"],
                }),
            )
        }
        _ => return None,
    };
    Some(RelayInboundEvent {
        seq: 0,
        relay_id: id.clone(),
        from_machine: peer.machine_id.clone(),
        transport_mode: "cloud".into(),
        op: op.into(),
        frame: json!({"relay_id":id,"op":op,"from_machine":peer.machine_id,"to_machine":local_machine,
            "source":source,"recipients":[recipient],"in_reply_to":msg_id,"body":"","body_sha256":body_hash(""),
            "route_binding":RelayRouteIdentity::from(peer),"meta":event_meta}),
        attachments: Vec::new(),
        received_at: iso(state["updated_at_ms"].as_i64()),
    })
}

pub(super) fn create_state_update(
    request: &RelaySendRequest,
    local_peer: &str,
    peer: &RelayPeerConfig,
    original: &Value,
) -> Option<Value> {
    let original_id = original["msg_id"].as_str()?;
    if original["from_peer"] != peer.peer_id || original["target_entity"] != local_peer {
        return None;
    }
    let recipient = request.recipients.first().cloned().unwrap_or(Value::Null);
    let meta = &request.meta;
    let now = Utc::now().timestamp_millis();
    match request.op.as_str() {
        "delivery_ack" => {
            let deliveries = meta["recipient_deliveries"]
                .as_array()
                .cloned()
                .unwrap_or_default();
            if deliveries.len() > 16 || deliveries.iter().any(|item| !item.is_object()) {
                return None;
            }
            let ok = meta["ok"] != false;
            let delivered = ok
                && !deliveries.is_empty()
                && deliveries
                    .iter()
                    .all(|item| item["delivery_status"] == "accepted");
            let mut details = json!({
                "ok":ok,"origin_relay_id":original_id,"request_id":meta["request_id"],
                "recipient_deliveries":deliveries,"source_endpoint":request.source,"reply_recipient":recipient,
            });
            if let Some(error) = meta.get("error") {
                details["error"] = error.clone();
            }
            Some(json!({
                "msg_id":original_id,"target_entity":local_peer,"from_peer":peer.peer_id,"reporter_peer":local_peer,
                "stage":if delivered {delivery_stage::HOST_DELIVERED} else {delivery_stage::CORE_INGESTED},
                "ack_seq":1,"result":null,"note":null,"meta":details,"updated_at_ms":now,
            }))
        }
        "processing_ack" => {
            let id = required_text(meta, "local_message_id", 128).ok()?;
            if id.contains('#') {
                return None;
            }
            let status = meta["processing"].as_str()?;
            if !matches!(status, "processing" | "done" | "failed") {
                return None;
            }
            let seq = meta["ack_seq"].as_u64().filter(|seq| *seq > 0).unwrap_or(1);
            Some(json!({
                "msg_id":original_id,"target_entity":local_peer,"from_peer":peer.peer_id,
                "reporter_peer":format!("{local_peer}#{id}"),"stage":delivery_stage::PROCESSED,
                "ack_seq":seq,"result":status,"note":meta["note"],"meta":{
                    "origin_relay_id":original_id,"origin_message_id":meta["origin_message_id"],
                    "local_message_id":id,"reply_message_id":meta["reply_message_id"],
                    "source_endpoint":request.source,"reply_recipient":recipient,
                },"updated_at_ms":now,
            }))
        }
        _ => None,
    }
}

pub(super) fn valid_tag(value: &str, max: usize) -> bool {
    !value.is_empty()
        && value.len() <= max
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"._:-".contains(&byte))
}

fn required_text<'value>(
    record: &'value Value,
    field: &'static str,
    limit: usize,
) -> RelayResult<&'value str> {
    record[field]
        .as_str()
        .filter(|value| {
            !value.is_empty() && value.len() <= limit && !value.chars().any(char::is_control)
        })
        .ok_or_else(|| {
            RelayError::new("RELAY_PAYLOAD_INVALID", "a required relay field is invalid")
        })
}

fn body_hash(body: &str) -> String {
    sha256_hex(body.replace("\r\n", "\n").replace('\r', "\n").as_bytes())
}

fn iso(ms: Option<i64>) -> String {
    ms.and_then(DateTime::from_timestamp_millis)
        .unwrap_or_else(Utc::now)
        .to_rfc3339_opts(SecondsFormat::Millis, true)
}
