use clap::Args;
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::{Arc, Mutex, MutexGuard};
use tokio::sync::watch;
use tokio::time::timeout;
use tokio_util::sync::CancellationToken;

mod contract;
mod http_client;
mod registry;
mod stdio;

use contract::{failure, project, Catalog};
use http_client::{CallError, Session, CONNECT_TIMEOUT};
use registry::{Connection, Registry};

/// Embedded JS-exported contract (instructions + 14 tool schemas + multi_recipient variant).
/// Regenerated via `node mcps/communication-core/scripts/export-facade-contract.mjs`.
pub const FACADE_CONTRACT_JSON: &str = include_str!("../../assets/facade-contract.json");

#[derive(Debug, Clone, Args)]
pub struct FacadeArgs {
    /// Path to facade registry JSON file (defaults to COMMUNICATION_CORE_FACADE_REGISTRY env var).
    #[arg(long, env = "COMMUNICATION_CORE_FACADE_REGISTRY")]
    pub registry: Option<PathBuf>,

    /// Optional strict path pinning: require COMMUNICATION_CORE_FACADE_REGISTRY to canonically match this path
    /// (preserves antigravity-scoped-stdio.mjs pinning without hardcoding private paths in repo).
    #[arg(long)]
    pub expect_registry: Option<PathBuf>,

    /// Optional strict connection file pinning: require registry to have exactly 1 connection matching this path.
    #[arg(long)]
    pub expect_connection: Option<PathBuf>,

    /// Enable communication_contacts tool (env COMMUNICATION_CORE_FACADE_CONTACTS=1).
    #[arg(long, env = "COMMUNICATION_CORE_FACADE_CONTACTS", value_parser = parse_env_flag, default_value_t = false)]
    pub include_contacts: bool,

    /// Enable targets[] multi-recipient schema on communication_send_message (env COMMUNICATION_CORE_FACADE_MULTI_RECIPIENT=1).
    #[arg(long, env = "COMMUNICATION_CORE_FACADE_MULTI_RECIPIENT", value_parser = parse_env_flag, default_value_t = false)]
    pub include_multi_recipient: bool,

    /// Enable communication_board tool (env COMMUNICATION_CORE_FACADE_BOARD=1).
    #[arg(long, env = "COMMUNICATION_CORE_FACADE_BOARD", value_parser = parse_env_flag, default_value_t = false)]
    pub include_board: bool,

    /// Enable communication_events tool (env COMMUNICATION_CORE_FACADE_EVENTS=1).
    #[arg(long, env = "COMMUNICATION_CORE_FACADE_EVENTS", value_parser = parse_env_flag, default_value_t = false)]
    pub include_events: bool,
}

fn parse_env_flag(raw: &str) -> Result<bool, String> {
    Ok(raw == "1")
}

/// Entrypoint owned by Codex partner (`src/facade/*` and `tests/facade_*.rs`).
/// Returns process exit code (0 = clean shutdown, 1 = startup/config failure).
pub async fn run(args: FacadeArgs) -> i32 {
    match Facade::open(&args).await {
        Ok(facade) => stdio::serve(Arc::new(facade)).await,
        Err(()) => {
            eprintln!("communication-core facade startup failed");
            1
        }
    }
}

struct Facade {
    registry: Registry,
    catalog: Catalog,
    entries: Mutex<HashMap<String, Arc<Entry>>>,
    lifetime: CancellationToken,
}

type SessionResult = Result<Arc<Session>, CallError>;

struct Entry {
    ready: watch::Receiver<Option<SessionResult>>,
}

impl Entry {
    fn is_failed(&self) -> bool {
        self.ready.borrow().as_ref().is_some_and(Result::is_err)
    }

    async fn get(&self) -> SessionResult {
        let mut ready = self.ready.clone();
        let resolved = ready
            .wait_for(Option::is_some)
            .await
            .map_err(|_| CallError::Failed)?;
        resolved.as_ref().cloned().unwrap_or(Err(CallError::Failed))
    }
}

impl Facade {
    async fn open(args: &FacadeArgs) -> Result<Self, ()> {
        let registry = Registry::from_args(args).await.map_err(|_| ())?;
        registry.read().await.map_err(|_| ())?;
        let catalog = Catalog::load(
            args.include_contacts,
            args.include_multi_recipient,
            args.include_board,
            args.include_events,
        )?;
        Ok(Self {
            registry,
            catalog,
            entries: Mutex::new(HashMap::new()),
            lifetime: CancellationToken::new(),
        })
    }

    fn entries(&self) -> MutexGuard<'_, HashMap<String, Arc<Entry>>> {
        self.entries
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    fn retain(&self, connections: &[Connection]) {
        let keys: HashSet<&str> = connections.iter().map(|item| item.key.as_str()).collect();
        self.entries().retain(|key, _| keys.contains(key.as_str()));
    }

    fn retire(&self, key: &str, entry: &Arc<Entry>) {
        let mut entries = self.entries();
        if entries
            .get(key)
            .is_some_and(|cached| Arc::ptr_eq(cached, entry))
        {
            entries.remove(key);
        }
    }

    fn client(&self, connection: &Connection) -> Arc<Entry> {
        let mut entries = self.entries();
        if let Some(existing) = entries
            .get(&connection.key)
            .filter(|entry| !entry.is_failed())
        {
            return Arc::clone(existing);
        }
        let (publish, ready) = watch::channel(None);
        let entry = Arc::new(Entry { ready });
        entries.insert(connection.key.clone(), Arc::clone(&entry));
        let url = connection.url.clone();
        let token = connection.token.clone();
        let lifetime = self.lifetime.clone();
        let info = self.catalog.server_info();
        tokio::spawn(async move {
            let result = tokio::select! {
                _ = lifetime.cancelled() => Err(CallError::Cancelled),
                value = timeout(CONNECT_TIMEOUT, Session::connect(url, token, info)) => {
                    value.unwrap_or(Err(CallError::Failed)).map(Arc::new)
                }
            };
            publish.send_replace(Some(result));
        });
        entry
    }

    async fn snapshot(&self, stop: &CancellationToken) -> Result<Vec<Connection>, &'static str> {
        let snapshot = tokio::select! {
            biased;
            _ = stop.cancelled() => return Err("request_cancelled"),
            value = self.registry.read() => value,
        };
        match snapshot {
            Ok(connections) => {
                self.retain(&connections);
                Ok(connections)
            }
            Err(_) => {
                self.entries().clear();
                Err("facade_config_invalid")
            }
        }
    }

    async fn call_tool(
        &self,
        name: &str,
        input: Option<&Value>,
        stop: &CancellationToken,
    ) -> Value {
        if self.lifetime.is_cancelled() {
            return failure("facade_closed");
        }
        let request = match self.catalog.prepare(name, input) {
            Ok(request) => request,
            Err(result) => return result,
        };
        let submitted = request.submitted_caller.as_ref();
        let fail = |code| project(failure(code), submitted);
        let snapshot = match self.snapshot(stop).await {
            Ok(snapshot) => snapshot,
            Err(code) => return fail(code),
        };
        let caller = &request.args["caller"];
        let Some((identity, connection)) = registry::select(&snapshot, caller) else {
            return fail("caller_unregistered");
        };
        let key = connection.key.clone();
        let entry = self.client(connection);
        drop(snapshot);
        let client = tokio::select! {
            biased;
            _ = stop.cancelled() => return fail("request_cancelled"),
            value = entry.get() => match value {
                Ok(client) => client,
                Err(_) => {
                    self.retire(&key, &entry);
                    return fail(if stop.is_cancelled() { "request_cancelled" } else { "core_connect_failed" });
                }
            }
        };
        let confirmed = match self.snapshot(stop).await {
            Ok(confirmed) => confirmed,
            Err(code) => return fail(code),
        };
        if !registry::select(&confirmed, caller)
            .is_some_and(|(current, connection)| current == identity && connection.key == key)
        {
            self.retire(&key, &entry);
            return fail("caller_unregistered");
        }
        drop(confirmed);
        let mut args = request.args;
        args["caller"] = match serde_json::to_value(identity) {
            Ok(value) => value,
            Err(_) => return fail("caller_unregistered"),
        };
        match client.call(name, args, stop).await {
            Ok(result) if contract::valid_call_result(&result) => project(result, submitted),
            Err(CallError::Cancelled) => fail("request_cancelled"),
            Err(CallError::Rejected {
                code,
                message,
                retire_session,
                ..
            }) => {
                if retire_session {
                    self.retire(&key, &entry);
                }
                project(contract::failure_with_detail(&code, &message, None), submitted)
            }
            _ => {
                self.retire(&key, &entry);
                fail("core_call_failed")
            }
        }
    }
}

impl Drop for Facade {
    fn drop(&mut self) {
        self.lifetime.cancel();
    }
}
