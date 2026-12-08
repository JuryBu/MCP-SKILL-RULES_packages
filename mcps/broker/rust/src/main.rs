mod builtin_exa;
mod builtin_sequential;
mod config;
mod control;
mod lifecycle;
mod logging;
mod mcp_http;
mod stdio_backend;

use crate::config::BrokerConfig;
use crate::control::{handle_health, handle_reload_backend};
use crate::logging::BrokerLogger;
use crate::mcp_http::{handle_mcp_request, json_response, write_broker_state, BoxBody, EndpointRuntime};
use chrono::Utc;
use hyper::server::conn::http1;
use hyper::service::service_fn;
use hyper::{Request, Response, StatusCode};
use hyper_util::rt::TokioIo;
use serde_json::json;
use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::Arc;
use tokio::net::TcpListener;
use tokio::sync::watch;

struct AppState {
    config: Arc<BrokerConfig>,
    logger: Arc<BrokerLogger>,
    endpoints: Arc<HashMap<String, Arc<EndpointRuntime>>>,
}

async fn route_request(
    remote_addr: SocketAddr,
    req: Request<hyper::body::Incoming>,
    state: Arc<AppState>,
) -> Result<Response<BoxBody>, std::convert::Infallible> {
    let uri_str = req.uri().to_string();
    let path = req.uri().path().to_string();

    if path == "/__control/reload-backend" {
        return Ok(handle_reload_backend(
            remote_addr,
            req,
            &state.config,
            &state.endpoints,
            &state.logger,
        )
        .await);
    }

    if path == "/health" {
        return Ok(handle_health(
            remote_addr,
            &uri_str,
            &state.config,
            &state.endpoints,
            &state.logger,
        )
        .await);
    }

    let matched = state
        .endpoints
        .values()
        .find(|ep| path == ep.path() || path.starts_with(&format!("{}/", ep.path())))
        .cloned();

    let Some(ep) = matched else {
        return Ok(json_response(
            StatusCode::NOT_FOUND,
            &json!({ "error": "Unknown MCP endpoint" }),
            None,
        ));
    };

    let resp = handle_mcp_request(ep, req).await;
    write_broker_state(&state.config, &state.endpoints, &state.logger);
    Ok(resp)
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let config = Arc::new(BrokerConfig::load());
    let logger = Arc::new(BrokerLogger::new(
        config.log_path.clone(),
        Some(config.max_log_bytes),
    ));

    let mut endpoints_map: HashMap<String, Arc<EndpointRuntime>> = HashMap::new();
    for ep_cfg in &config.endpoints {
        let rt = Arc::new(EndpointRuntime::new(
            ep_cfg.clone(),
            config.clone(),
            logger.clone(),
        ));
        endpoints_map.insert(ep_cfg.name.clone(), rt);
    }
    let endpoints = Arc::new(endpoints_map);

    let state = Arc::new(AppState {
        config: config.clone(),
        logger: logger.clone(),
        endpoints: endpoints.clone(),
    });

    let bind_addr = format!("{}:{}", config.host, config.port);
    let listener = TcpListener::bind(&bind_addr).await?;
    logger.log(
        "broker listening",
        Some(json!({
            "host": config.host,
            "port": config.port,
            "pid": std::process::id(),
            "engine": "rust",
            "endpoints": config.endpoints.iter().map(|e| &e.name).collect::<Vec<_>>(),
        })),
    );
    write_broker_state(&config, &endpoints, &logger);

    let (shutdown_tx, mut shutdown_rx) = watch::channel(false);

    // Background periodic cleanup: idle frontend sessions + optional idle stdio backend recycling
    {
        let bg_state = state.clone();
        let mut bg_rx = shutdown_rx.clone();
        let interval_ms = config.session_idle_ms.min(10 * 60 * 1000).max(5_000);
        tokio::spawn(async move {
            let mut ticker = tokio::time::interval(tokio::time::Duration::from_millis(interval_ms));
            ticker.tick().await;
            loop {
                tokio::select! {
                    _ = ticker.tick() => {
                        let now_ms = Utc::now().timestamp_millis();
                        for ep in bg_state.endpoints.values() {
                            ep.cleanup_idle_sessions(now_ms);
                            ep.maybe_idle_shutdown_backend(now_ms).await;
                        }
                        write_broker_state(&bg_state.config, &bg_state.endpoints, &bg_state.logger);
                    }
                    _ = bg_rx.changed() => {
                        if *bg_rx.borrow() {
                            break;
                        }
                    }
                }
            }
        });
    }

    // Signal handler (Ctrl+C / Windows Ctrl+Break)
    {
        let tx = shutdown_tx.clone();
        let sig_logger = logger.clone();
        tokio::spawn(async move {
            #[cfg(windows)]
            {
                let mut ctrl_break = tokio::signal::windows::ctrl_break().ok();
                tokio::select! {
                    _ = tokio::signal::ctrl_c() => {
                        sig_logger.log("shutting down", Some(json!({ "signal": "SIGINT" })));
                    }
                    _ = async {
                        if let Some(ref mut cb) = ctrl_break {
                            cb.recv().await;
                        } else {
                            std::future::pending::<()>().await;
                        }
                    } => {
                        sig_logger.log("shutting down", Some(json!({ "signal": "SIGBREAK" })));
                    }
                }
            }
            #[cfg(not(windows))]
            {
                let _ = tokio::signal::ctrl_c().await;
                sig_logger.log("shutting down", Some(json!({ "signal": "SIGINT" })));
            }
            let _ = tx.send(true);
        });
    }

    loop {
        tokio::select! {
            accept_res = listener.accept() => {
                match accept_res {
                    Ok((stream, remote_addr)) => {
                        let io = TokioIo::new(stream);
                        let conn_state = state.clone();
                        tokio::spawn(async move {
                            let svc = service_fn(move |req| {
                                route_request(remote_addr, req, conn_state.clone())
                            });
                            if let Err(err) = http1::Builder::new()
                                .keep_alive(true)
                                .serve_connection(io, svc)
                                .await
                            {
                                if !err.is_incomplete_message() {
                                    eprintln!("[codex-mcp-broker] http connection error: {}", err);
                                }
                            }
                        });
                    }
                    Err(err) => {
                        logger.log("accept error", Some(json!({ "error": err.to_string() })));
                    }
                }
            }
            _ = shutdown_rx.changed() => {
                if *shutdown_rx.borrow() {
                    break;
                }
            }
        }
    }

    // Graceful cleanup of all managed child process trees
    let close_futs: Vec<_> = endpoints.values().map(|ep| ep.close()).collect();
    futures_util::future::join_all(close_futs).await;
    write_broker_state(&config, &endpoints, &logger);
    Ok(())
}
