use std::process;

use cat_relay_server::remote_relay::{RemoteRelayConfig, RemoteRelayServer};
use cat_relay_server::tls_cert::ensure_certificate;

fn main() {
    let config = match RemoteRelayConfig::parse_args(std::env::args()) {
        Ok(cfg) => cfg,
        Err(msg) => {
            if msg.starts_with("Usage:") || msg.starts_with("cat-remote-relay ") {
                println!("{msg}");
                process::exit(0);
            }
            eprintln!("error: {msg}");
            process::exit(2);
        }
    };

    if config.print_fingerprint {
        let san_hosts = config.san_hosts();
        match ensure_certificate(&config.data_dir, &config.node_id, &san_hosts) {
            Ok(cert) => {
                let out = serde_json::json!({
                    "node_id": config.node_id,
                    "sni": config.sni,
                    "cert_sha256": cert.cert_sha256,
                    "cert_path": cert.cert_path.to_string_lossy(),
                });
                println!("{out}");
                process::exit(0);
            }
            Err(e) => {
                eprintln!("error: {e}");
                process::exit(1);
            }
        }
    }

    let rt = match tokio::runtime::Builder::new_multi_thread()
        .worker_threads(config.worker_threads)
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
        let sni = config.sni.clone();
        let node_id = config.node_id.clone();
        let server = RemoteRelayServer::bind(config).await?;
        let startup_info = serde_json::json!({
            "event": "listening",
            "service": "cat-remote-relay",
            "node_id": node_id,
            "sni": sni,
            "listen": server.local_addr().to_string(),
            "cert_sha256": server.cert_sha256(),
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
