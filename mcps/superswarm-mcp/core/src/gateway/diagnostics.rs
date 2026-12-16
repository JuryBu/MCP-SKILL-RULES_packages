use axum::{extract::Request, middleware::Next, response::Response};
use serde_json::{Value, json};
use std::{
    io::Write,
    sync::atomic::{AtomicUsize, Ordering},
};

static REMAINING: AtomicUsize = AtomicUsize::new(512);

#[derive(Clone)]
pub(super) struct Enabled;

#[derive(Clone)]
pub(super) struct Summary(Value);

fn label(value: Option<&str>, choices: &'static [&'static str]) -> &'static str {
    match value {
        None => "absent",
        Some(raw) => choices
            .iter()
            .copied()
            .find(|known| *known == raw)
            .unwrap_or("other"),
    }
}

fn version(raw: Option<&str>) -> &'static str {
    label(
        raw,
        &["2025-03-26", "2025-06-18", "2025-11-25", "2026-07-28"],
    )
}

pub(super) fn summary(body: &[u8], reply: Option<&Value>) -> Summary {
    let request = serde_json::from_slice::<Value>(body).unwrap_or(Value::Null);
    let method = label(
        request["method"].as_str(),
        &[
            "initialize",
            "notifications/initialized",
            "server/discover",
            "ping",
            "tools/list",
            "tools/call",
            "events/list",
            "events/subscribe",
            "events/unsubscribe",
            "resources/list",
            "resources/templates/list",
            "prompts/list",
        ],
    );
    let params = &request["params"];
    let known = [
        "_meta",
        "protocolVersion",
        "capabilities",
        "clientInfo",
        "name",
        "arguments",
        "cursor",
        "delivery",
        "ttlMs",
    ];
    let keys = known
        .into_iter()
        .filter(|key| params.get(*key).is_some())
        .collect::<Vec<_>>();
    let response = reply.unwrap_or(&Value::Null);
    let result = &response["result"];
    Summary(json!({
        "method":method,
        "params":keys,
        "extra_keys":params.as_object().is_some_and(|map|map.len()>keys.len()),
        "requested":version(params["protocolVersion"].as_str()),
        "negotiated":version(result["protocolVersion"].as_str()),
        "events":result.get("capabilities").map(|caps|caps["events"].is_object()),
        "event_count":result["events"].as_array().map(Vec::len),
        "error":response["error"]["code"].as_i64(),
    }))
}

pub(super) async fn observe(mut request: Request, next: Next) -> Response {
    let path = match request.uri().path() {
        "/oauth/token" => "oauth_token",
        "/mcp" => "mcp",
        path if path.starts_with("/mcp/") => "mcp_subpath",
        _ => return next.run(request).await,
    };
    if REMAINING
        .fetch_update(Ordering::Relaxed, Ordering::Relaxed, |count| {
            count.checked_sub(1)
        })
        .is_err()
    {
        return next.run(request).await;
    }
    let http = label(
        Some(request.method().as_str()),
        &["GET", "POST", "DELETE", "HEAD", "OPTIONS", "PUT", "PATCH"],
    );
    let protocol = version(
        request
            .headers()
            .get("mcp-protocol-version")
            .and_then(|header| header.to_str().ok()),
    );
    request.extensions_mut().insert(Enabled);
    let mut response = next.run(request).await;
    let rpc = response
        .extensions_mut()
        .remove::<Summary>()
        .map(|value| value.0);
    let mut record =
        json!({"time_ms":crate::now(),"http":http,"path":path,"status":response.status().as_u16()});
    if path != "oauth_token" {
        record["protocol"] = json!(protocol);
        record["rpc"] = json!(rpc);
    }
    let _ = tokio::task::spawn_blocking(move || {
        let _ = writeln!(std::io::stderr().lock(), "superswarm_rpc {record}");
    })
    .await;
    response
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_public_protocol_labels_survive() {
        let sample = json!({"id":"private-id","method":"private-method","params":{
            "private-key":"private-value","protocolVersion":"private-version",
            "arguments":{"queue":"private-queue"},"_meta":{"private-metadata":"private-content"},
            "delivery":{"url":"private-url","secret":"private-secret"}
        }});
        let answer = json!({"error":{"code":-32601,"message":"private-message"}});
        let record = summary(sample.to_string().as_bytes(), Some(&answer)).0;
        assert_eq!(record["method"], "other");
        assert_eq!(record["extra_keys"], true);
        assert_eq!(record["requested"], "other");
        assert_eq!(record["error"], -32601);
        assert!(!record.to_string().contains("private"));
        assert_eq!(version(Some("private-header")), "other");
    }
}
