use std::io::Write;
use std::time::Duration;

use clap::{Parser, Subcommand};

#[derive(Debug, Parser)]
#[command(name = "comm-core", version, about = "Lightweight native runtime for communication-core")]
struct Cli {
    #[command(subcommand)]
    command: Commands,
}

#[derive(Debug, Subcommand)]
enum Commands {
    /// Run MCP stdio-to-HTTP shared facade (replaces antigravity-scoped-stdio / broker-stdio).
    Facade(comm_core::facade::FacadeArgs),
    /// Run or inspect the local communication-core service lifecycle (replaces launch-core.mjs).
    Launch(comm_core::launch::LaunchArgs),
    /// Discover local Antigravity language_server processes via native Win32 APIs (replaces PowerShell discovery).
    #[command(name = "discover-ag")]
    DiscoverAg(comm_core::win32_discover::DiscoverAgArgs),
    /// Run the consolidated native Rust communication-core HTTP/MCP server (Phase 2).
    Serve(comm_core::serve::ServeArgs),
    /// Push a local event directly into the running communication-core service (zero Node dependency).
    Emit(comm_core::emit_cli::EmitArgs),
}

fn main() {
    let cli = Cli::parse();
    let is_serve = matches!(cli.command, Commands::Serve(_));
    let rt = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .expect("failed to build tokio runtime");

    let code = rt.block_on(async move {
        match cli.command {
            Commands::Facade(args) => comm_core::facade::run(args).await,
            Commands::Launch(args) => comm_core::launch::run(args).await,
            Commands::DiscoverAg(args) => comm_core::win32_discover::run(args).await,
            Commands::Serve(args) => comm_core::serve::run(args).await,
            Commands::Emit(args) => comm_core::emit_cli::run(args).await,
        }
    });

    if is_serve {
        // Core resources (HTTP server, CloudRelay, CoreEngine/SQLite, and runtime lease)
        // have already been drained, closed, and dropped inside `serve::run`.
        // Bound runtime shutdown and exit explicitly so a detached OS stdin watcher thread
        // cannot hold the process alive after clean shutdown.
        rt.shutdown_timeout(Duration::from_millis(500));
        let _ = std::io::stdout().flush();
        let _ = std::io::stderr().flush();
        std::process::exit(code);
    }

    drop(rt);
    if code != 0 {
        std::process::exit(code);
    }
}
