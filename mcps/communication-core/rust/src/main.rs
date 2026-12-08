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
}

#[tokio::main]
async fn main() {
    let cli = Cli::parse();
    let code = match cli.command {
        Commands::Facade(args) => comm_core::facade::run(args).await,
        Commands::Launch(args) => comm_core::launch::run(args).await,
        Commands::DiscoverAg(args) => comm_core::win32_discover::run(args).await,
    };
    if code != 0 {
        std::process::exit(code);
    }
}
