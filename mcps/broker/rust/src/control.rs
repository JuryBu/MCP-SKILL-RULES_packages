use crate::config::BrokerConfig;
use crate::logging::BrokerLogger;
use crate::mcp_http::{json_response, write_broker_state, BoxBody, EndpointRuntime};
use http_body_util::BodyExt;
use hyper::{header, Method, Request, Response, StatusCode};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::net::{IpAddr, SocketAddr};
use std::sync::Arc;
use url::Url;

fn is_loopback(addr: SocketAddr) -> bool {
    match addr.ip() {
        IpAddr::V4(v4) => v4.is_loopback(),
        IpAddr::V6(v6) => {
            v6.is_loopback() || v6.to_ipv4_mapped().map(|v4| v4.is_loopback()).unwrap_or(false)
        }
    }
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    let max_len = a.len().max(b.len());
    let mut diff: u8 = (a.len() ^ b.len()) as u8;
    if a.len() != b.len() {
        diff |= 1;
    }
    for i in 0..max_len {
        let ba = if i < a.len() { a[i] } else { 0 };
        let bb = if i < b.len() { b[i] } else { 0 };
        diff |= ba ^ bb;
    }
    diff == 0
}

pub async fn handle_health(
    remote_addr: SocketAddr,
    req_uri: &str,
    config: &BrokerConfig,
    endpoints: &HashMap<String, Arc<EndpointRuntime>>,
    logger: &BrokerLogger,
) -> Response<BoxBody> {
    write_broker_state(config, endpoints, logger);

    let full_url = format!("http://localhost{}", req_uri);
    let parsed = match Url::parse(&full_url) {
        Ok(u) => u,
        Err(_) => {
            return json_response(
                StatusCode::BAD_REQUEST,
                &json!({ "ok": false, "healthy": false, "error": "Invalid URL" }),
                None,
            );
        }
    };

    let mut endpoint_name: Option<String> = None;
    let mut deep = false;
    for (k, v) in parsed.query_pairs() {
        if k == "endpoint" {
            endpoint_name = Some(v.into_owned());
        } else if k == "deep" && v == "1" {
            deep = true;
        }
    }

    if !deep {
        let ep_names: Vec<String> = config.endpoints.iter().map(|e| e.name.clone()).collect();
        return json_response(
            StatusCode::OK,
            &json!({
                "ok": true,
                "healthy": true,
                "pid": std::process::id(),
                "engine": "rust",
                "endpoints": ep_names,
            }),
            None,
        );
    }

    if !is_loopback(remote_addr) {
        return json_response(
            StatusCode::FORBIDDEN,
            &json!({ "ok": false, "healthy": false, "error": "Deep health is loopback-only" }),
            None,
        );
    }

    let ep = match endpoint_name.as_deref().and_then(|n| endpoints.get(n)) {
        Some(e) => e.clone(),
        None => {
            return json_response(
                StatusCode::BAD_REQUEST,
                &json!({ "ok": false, "healthy": false, "error": "Deep health requires a known endpoint" }),
                None,
            );
        }
    };

    let ep_name = endpoint_name.unwrap_or_default();
    match ep.probe_backend().await {
        Ok(mut probe) => {
            write_broker_state(config, endpoints, logger);
            if let Some(obj) = probe.as_object_mut() {
                obj.insert("ok".into(), json!(true));
                obj.insert("healthy".into(), json!(true));
                obj.insert("pid".into(), json!(std::process::id()));
                obj.insert("endpoint".into(), json!(ep_name));
            }
            json_response(StatusCode::OK, &probe, None)
        }
        Err(err) => {
            write_broker_state(config, endpoints, logger);
            let startup_timeout = ep.config.read().unwrap().startup_probe_timeout_ms;
            json_response(
                StatusCode::OK,
                &json!({
                    "ok": false,
                    "healthy": false,
                    "pid": std::process::id(),
                    "endpoint": ep_name,
                    "error": err,
                    "startupProbeTimeoutMs": startup_timeout,
                    "backend": ep.backend_status(),
                }),
                None,
            )
        }
    }
}

pub async fn handle_reload_backend(
    remote_addr: SocketAddr,
    req: Request<hyper::body::Incoming>,
    config: &BrokerConfig,
    endpoints: &HashMap<String, Arc<EndpointRuntime>>,
    logger: &BrokerLogger,
) -> Response<BoxBody> {
    if config.control_token.is_empty() {
        return json_response(
            StatusCode::NOT_FOUND,
            &json!({ "error": "Broker control endpoint is disabled" }),
            None,
        );
    }
    if !is_loopback(remote_addr) {
        return json_response(
            StatusCode::FORBIDDEN,
            &json!({ "error": "Broker control endpoint is loopback-only" }),
            None,
        );
    }
    if req.method() != Method::POST {
        return json_response(
            StatusCode::METHOD_NOT_ALLOWED,
            &json!({ "error": "Method not allowed" }),
            None,
        );
    }

    let expected_auth = format!("Bearer {}", config.control_token);
    let actual_auth = req
        .headers()
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    if !constant_time_eq(actual_auth.as_bytes(), expected_auth.as_bytes()) {
        return json_response(
            StatusCode::UNAUTHORIZED,
            &json!({ "error": "Unauthorized" }),
            None,
        );
    }

    let bytes = match req.into_body().collect().await {
        Ok(c) => c.to_bytes(),
        Err(_) => {
            return json_response(
                StatusCode::BAD_REQUEST,
                &json!({ "error": "Invalid JSON request body" }),
                None,
            );
        }
    };

    let input: Value = match serde_json::from_slice(&bytes) {
        Ok(v) => v,
        Err(_) => {
            return json_response(
                StatusCode::BAD_REQUEST,
                &json!({ "error": "Invalid JSON request body" }),
                None,
            );
        }
    };

    let ep_name = input
        .get("endpoint")
        .and_then(Value::as_str)
        .unwrap_or("");
    let ep = match endpoints.get(ep_name) {
        Some(e) => e.clone(),
        None => {
            return json_response(
                StatusCode::BAD_REQUEST,
                &json!({ "error": "Unknown or disabled backend endpoint" }),
                None,
            );
        }
    };

    let timeout_ms = match input.get("timeoutMs") {
        None | Some(Value::Null) => 30_000,
        Some(v) => match v.as_u64() {
            Some(ms) => ms,
            None => {
                return json_response(
                    StatusCode::BAD_REQUEST,
                    &json!({ "ok": false, "error": "timeoutMs must be a non-negative integer" }),
                    None,
                );
            }
        },
    };
    let force = match input.get("force") {
        None | Some(Value::Null) => false,
        Some(v) => match v.as_bool() {
            Some(b) => b,
            None => {
                return json_response(
                    StatusCode::BAD_REQUEST,
                    &json!({ "ok": false, "error": "force must be a boolean" }),
                    None,
                );
            }
        },
    };
    let drain = match input.get("drain") {
        None | Some(Value::Null) => false,
        Some(v) => match v.as_bool() {
            Some(b) => b,
            None => {
                return json_response(
                    StatusCode::BAD_REQUEST,
                    &json!({ "ok": false, "error": "drain must be a boolean" }),
                    None,
                );
            }
        },
    };

    match ep.reload_backend(timeout_ms, force, drain).await {
        Ok(mut res) => {
            write_broker_state(config, endpoints, logger);
            if let Some(obj) = res.as_object_mut() {
                obj.insert("ok".into(), json!(true));
                obj.insert("brokerPid".into(), json!(std::process::id()));
            }
            json_response(StatusCode::OK, &res, None)
        }
        Err(rej) => {
            write_broker_state(config, endpoints, logger);
            json_response(rej.status, &rej.payload, None)
        }
    }
}
