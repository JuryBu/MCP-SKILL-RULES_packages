use std::process;

use cat_relay_server::config::ServerConfig;
use cat_relay_server::domain_crypto::ensure_node_ed25519_key;
use cat_relay_server::server::RelayServer;
use cat_relay_server::tls_cert::ensure_certificate;

fn main() {
    let config = match ServerConfig::parse_args(std::env::args()) {
        Ok(cfg) => cfg,
        Err(msg) => {
            if msg.starts_with("Usage:") || msg.starts_with("cat-relay-server ") {
                println!("{msg}");
                process::exit(0);
            }
            eprintln!("error: {msg}");
            process::exit(2);
        }
    };

    if config.print_fingerprint {
        let san_hosts = config.san_hosts();
        match (
            ensure_certificate(&config.data_dir, &config.node_id, &san_hosts),
            ensure_node_ed25519_key(&config.data_dir),
        ) {
            (Ok(cert), Ok(node_key)) => {
                let out = serde_json::json!({
                    "node_id": config.node_id,
                    "cert_sha256": cert.cert_sha256,
                    "cert_path": cert.cert_path.to_string_lossy(),
                    "node_ed25519_pk": node_key.pk_hex,
                    "node_key_path": node_key.key_path.to_string_lossy(),
                });
                println!("{out}");
                process::exit(0);
            }
            (Err(e), _) | (_, Err(e)) => {
                eprintln!("error: {e}");
                process::exit(1);
            }
        }
    }

    let rt = match tokio::runtime::Builder::new_multi_thread()
        .worker_threads(config.worker_threads)
        .max_blocking_threads(24)
        .enable_all()
        .build()
    {
        Ok(r) => r,
        Err(e) => {
            eprintln!("error: failed to start tokio runtime: {e}");
            process::exit(1);
        }
    };

    let result = rt.block_on(async move {
        let server = RelayServer::bind(config).await?;
        let state = server.state();
        let manifest = state.cluster.current_manifest().await;
        let startup_info = serde_json::json!({
            "event": "listening",
            "node_id": state.cluster.node_id(),
            "listen": server.local_addr().to_string(),
            "cert_sha256": state.cert.cert_sha256,
            "epoch": manifest.epoch,
            "state": manifest.node_state(state.cluster.node_id()).as_str(),
        });
        println!("{startup_info}");
        server.run_until(shutdown_signal()).await
    });

    if let Err(e) = result {
        eprintln!("error: {e}");
        process::exit(1);
    }
}

async fn shutdown_signal() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{signal, SignalKind};
        let mut sigterm =
            signal(SignalKind::terminate()).expect("failed to install SIGTERM handler");
        tokio::select! {
            _ = tokio::signal::ctrl_c() => {}
            _ = sigterm.recv() => {}
        }
    }

    #[cfg(not(unix))]
    {
        let _ = tokio::signal::ctrl_c().await;
    }
}
