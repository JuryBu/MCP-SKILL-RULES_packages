use anyhow::{anyhow, Result};
use serde::Deserialize;
use serde_json::Value;
use std::collections::HashMap;
use std::env;
use std::fs;
use std::path::{Path, PathBuf};

pub const DEFAULT_BACKEND_STARTUP_TIMEOUT_MS: u64 = 15_000;
pub const MIN_BACKEND_STARTUP_TIMEOUT_MS: u64 = 1_000;
pub const MAX_BACKEND_STARTUP_TIMEOUT_MS: u64 = 10 * 60 * 1000;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum EndpointKind {
    Stdio,
    BuiltinExa,
    BuiltinSequentialThinking,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DrainControlConfig {
    pub method: String,
    pub resume_method: Option<String>,
    pub strict: bool,
    pub allow_legacy_node_fallback: bool,
}

#[derive(Debug, Clone)]
pub struct StdioLaunchSpec {
    pub command: String,
    pub args: Vec<String>,
    pub cwd: PathBuf,
    pub env: HashMap<String, String>,
    pub source_note: String,
    pub drain_control: Option<DrainControlConfig>,
}

#[derive(Debug, Clone)]
pub struct EndpointConfig {
    pub name: String,
    pub path: String,
    pub kind: EndpointKind,
    pub root_dir: PathBuf,
    pub default_command: String,
    pub default_args: Vec<String>,
    pub default_cwd: PathBuf,
    pub resources: bool,
    pub default_env: HashMap<String, String>,
    pub protected_env: HashMap<String, String>,
    pub startup_probe_timeout_ms: u64,
    pub reset_backend_after_tools_list_failures: u64,
    pub cache_tools_list: bool,
    pub reset_backend_on_tools_list_error: bool,
    pub tools_list_connect_timeout_ms: Option<u64>,
    pub tools_list_timeout_ms: Option<u64>,
    pub idle_shutdown_ms: Option<u64>,
}

#[derive(Debug, Clone)]
#[allow(dead_code)]
pub struct BrokerConfig {
    pub broker_dir: PathBuf,
    pub private_env_path: PathBuf,
    pub host: String,
    pub port: u16,
    pub log_path: PathBuf,
    pub state_path: PathBuf,
    pub control_token: String,
    pub request_timeout_ms: u64,
    pub wait_timeout_cap_ms: u64,
    pub session_idle_ms: u64,
    pub max_sessions_per_endpoint: usize,
    pub max_log_bytes: u64,
    pub node_exe: String,
    pub sdk_root: String,
    pub toolkit_mcp_root: PathBuf,
    pub toolkit_data_root: PathBuf,
    pub endpoints: Vec<EndpointConfig>,
    pub env_map: HashMap<String, String>,
    pub shell_env: HashMap<String, String>,
}

#[derive(Debug, Deserialize)]
struct NativeDrainControlManifest {
    method: Option<String>,
    #[serde(default, rename = "resumeMethod")]
    resume_method: Option<String>,
    #[serde(default)]
    strict: Option<bool>,
}

#[derive(Debug, Deserialize)]
struct NativeEntryManifest {
    #[serde(default = "default_enabled_true")]
    enabled: bool,
    command: Option<String>,
    #[serde(default)]
    args: Vec<String>,
    cwd: Option<String>,
    #[serde(default)]
    env: HashMap<String, String>,
    #[serde(default, rename = "canShutdown")]
    can_shutdown: Option<bool>,
    #[serde(default, rename = "drainControl")]
    drain_control: Option<NativeDrainControlManifest>,
}

fn default_enabled_true() -> bool {
    true
}

pub fn normalize_backend_startup_timeout_ms(value: Option<&str>, fallback: u64) -> u64 {
    let norm_fallback = if fallback > 0 {
        fallback.clamp(MIN_BACKEND_STARTUP_TIMEOUT_MS, MAX_BACKEND_STARTUP_TIMEOUT_MS)
    } else {
        DEFAULT_BACKEND_STARTUP_TIMEOUT_MS
    };
    let parsed = value
        .and_then(|s| s.trim().parse::<f64>().ok())
        .filter(|v| v.is_finite() && *v > 0.0);
    match parsed {
        Some(v) => (v.floor() as u64).clamp(MIN_BACKEND_STARTUP_TIMEOUT_MS, MAX_BACKEND_STARTUP_TIMEOUT_MS),
        None => norm_fallback,
    }
}

pub fn endpoint_env_prefix(name: &str) -> String {
    let mut out = String::new();
    let mut prev_underscore = true;
    for ch in name.trim().chars() {
        if ch.is_ascii_alphanumeric() {
            out.push(ch.to_ascii_uppercase());
            prev_underscore = false;
        } else if !prev_underscore {
            out.push('_');
            prev_underscore = true;
        }
    }
    out.trim_matches('_').to_string()
}

pub fn endpoint_startup_timeout_env_key(name: &str) -> String {
    format!("CODEX_MCP_BROKER_{}_STARTUP_TIMEOUT_MS", endpoint_env_prefix(name))
}

pub fn resolve_endpoint_startup_timeout_ms(
    name: &str,
    env_map: &HashMap<String, String>,
    private_env: &HashMap<String, String>,
    default_timeout_ms: u64,
) -> u64 {
    let global_val = private_env
        .get("CODEX_MCP_BROKER_STARTUP_TIMEOUT_MS")
        .or_else(|| env_map.get("CODEX_MCP_BROKER_STARTUP_TIMEOUT_MS"))
        .map(String::as_str);
    let base = normalize_backend_startup_timeout_ms(global_val, default_timeout_ms);
    let ep_key = endpoint_startup_timeout_env_key(name);
    let ep_val = private_env
        .get(&ep_key)
        .or_else(|| env_map.get(&ep_key))
        .map(String::as_str);
    normalize_backend_startup_timeout_ms(ep_val, base)
}

pub fn read_private_env_file(path: &Path) -> HashMap<String, String> {
    let mut map = HashMap::new();
    if !path.is_file() {
        return map;
    }
    let Ok(raw) = fs::read_to_string(path) else {
        return map;
    };
    let clean = raw.trim_start_matches('\u{FEFF}');
    let Ok(Value::Object(obj)) = serde_json::from_str::<Value>(clean) else {
        eprintln!("[codex-mcp-broker] private env load failed: invalid JSON at {}", path.display());
        return map;
    };
    for (k, v) in obj {
        if k.is_empty() || v.is_null() {
            continue;
        }
        let s = match v {
            Value::String(st) => st,
            Value::Bool(b) => b.to_string(),
            Value::Number(n) => n.to_string(),
            other => other.to_string(),
        };
        if !s.is_empty() {
            map.insert(k, s);
        }
    }
    map
}

fn find_broker_dir() -> PathBuf {
    if let Ok(explicit) = env::var("CODEX_TOOLKIT_BROKER_ROOT") {
        let p = PathBuf::from(explicit.trim());
        if p.is_dir() {
            return p;
        }
    }
    if let Ok(exe) = env::current_exe() {
        if let Some(exe_dir) = exe.parent() {
            if exe_dir.join("broker-private.env.json").is_file()
                || exe_dir.join("broker.mjs").is_file()
            {
                return exe_dir.to_path_buf();
            }
            if let Some(parent) = exe_dir.parent() {
                if parent.join("broker-private.env.json").is_file()
                    || parent.join("broker.mjs").is_file()
                {
                    return parent.to_path_buf();
                }
            }
            return exe_dir.to_path_buf();
        }
    }
    env::current_dir().unwrap_or_else(|_| PathBuf::from("."))
}

fn user_home_dir() -> PathBuf {
    env::var_os("USERPROFILE")
        .or_else(|| env::var_os("HOME"))
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."))
}

pub fn resolve_node_exe(env_map: &HashMap<String, String>) -> String {
    if let Some(v) = env_map.get("CODEX_TOOLKIT_NODE_EXE").filter(|s| !s.trim().is_empty()) {
        if Path::new(v).is_file() {
            return v.clone();
        }
    }
    let home = user_home_dir();
    let manifest_path = env_map
        .get("CODEX_TOOLKIT_SERVICE_MANIFEST")
        .filter(|s| !s.trim().is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| home.join(".codex-toolkit/services/infrastructure/service-manifest.json"));
    if let Ok(raw) = fs::read_to_string(&manifest_path) {
        if let Ok(val) = serde_json::from_str::<Value>(raw.trim_start_matches('\u{FEFF}')) {
            if let Some(p) = val
                .pointer("/broker/nodeExe")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty() && Path::new(s).is_file())
            {
                return p.to_string();
            }
        }
    }
    let candidates = [
        home.join(".cache/codex-runtimes/codex-primary-runtime/dependencies/node/bin/node.exe"),
        PathBuf::from(r"C:\Program Files\nodejs\node.exe"),
    ];
    for c in candidates {
        if c.is_file() {
            return c.to_string_lossy().to_string();
        }
    }
    if let Some(path_var) = env_map.get("PATH").or_else(|| env_map.get("Path")) {
        for dir in env::split_paths(path_var) {
            let p = dir.join("node.exe");
            if p.is_file() {
                return p.to_string_lossy().to_string();
            }
        }
    }
    "node.exe".to_string()
}

fn resolve_sdk_root(env_map: &HashMap<String, String>, broker_dir: &Path, memory_store_root: &Path) -> String {
    let mut candidates = Vec::new();
    if let Some(v) = env_map.get("CODEX_MCP_BROKER_SDK_ROOT").filter(|s| !s.trim().is_empty()) {
        candidates.push(PathBuf::from(v));
    }
    candidates.push(broker_dir.join("node_modules/@modelcontextprotocol/sdk/dist/esm"));
    candidates.push(memory_store_root.join("node_modules/@modelcontextprotocol/sdk/dist/esm"));
    for c in candidates {
        if c.join("server/index.js").is_file() {
            return c.to_string_lossy().to_string();
        }
    }
    String::new()
}

fn is_valid_playwright_cli(cli: &Path) -> bool {
    cli.is_file() && cli.parent().map(|p| p.join("package.json").is_file()).unwrap_or(false)
}

/// Find local cached `@playwright/mcp/cli.js` to avoid spawning `cmd.exe -> npx-cli.js -> cmd.exe` shell bloat.
pub fn find_local_playwright_cli(env_map: &HashMap<String, String>, broker_dir: &Path) -> Option<PathBuf> {
    if env_map
        .get("PLAYWRIGHT_MCP_DIRECT_CLI")
        .map(|s| s.trim() == "0" || s.trim().eq_ignore_ascii_case("false"))
        .unwrap_or(false)
    {
        return None;
    }
    if let Some(explicit) = env_map.get("PLAYWRIGHT_MCP_CLI_JS").filter(|s| !s.trim().is_empty()) {
        let p = PathBuf::from(explicit);
        if p.is_file() {
            return Some(p);
        }
    }
    let direct_candidates = [
        broker_dir.join("node_modules/@playwright/mcp/cli.js"),
        env_map
            .get("APPDATA")
            .map(|a| PathBuf::from(a).join("npm/node_modules/@playwright/mcp/cli.js"))
            .unwrap_or_default(),
    ];
    for c in direct_candidates {
        if !c.as_os_str().is_empty() && is_valid_playwright_cli(&c) {
            return Some(c);
        }
    }
    // Scan %LOCALAPPDATA%\npm-cache\_npx\*\node_modules\@playwright\mcp\cli.js and pick newest.
    let local_app_data = env_map
        .get("LOCALAPPDATA")
        .map(PathBuf::from)
        .unwrap_or_else(|| user_home_dir().join("AppData/Local"));
    let npx_dir = local_app_data.join("npm-cache/_npx");
    if let Ok(entries) = fs::read_dir(&npx_dir) {
        let mut best: Option<(std::time::SystemTime, PathBuf)> = None;
        for ent in entries.flatten() {
            let cli = ent.path().join("node_modules/@playwright/mcp/cli.js");
            if is_valid_playwright_cli(&cli) {
                let mtime = fs::metadata(&cli)
                    .and_then(|m| m.modified())
                    .unwrap_or(std::time::UNIX_EPOCH);
                if best.as_ref().map(|(t, _)| mtime > *t).unwrap_or(true) {
                    best = Some((mtime, cli));
                }
            }
        }
        if let Some((_, p)) = best {
            return Some(p);
        }
    }
    None
}

fn resolve_npx_cmd(node_exe: &str) -> String {
    if let Some(parent) = Path::new(node_exe).parent() {
        let sibling = parent.join("npx.cmd");
        if sibling.is_file() {
            return sibling.to_string_lossy().to_string();
        }
    }
    "npx.cmd".to_string()
}

/// Resolve native binary entry contract v1 for any stdio endpoint:
/// Priority:
/// 1) Env / private env: `<ENDPOINT_UPPER>_MCP_COMMAND` (+ optional `<ENDPOINT_UPPER>_MCP_ARGS_JSON`)
/// 2) Atomic pointer manifest in endpoint root (first existing):
///    - `<root>/<endpoint>-entry.json`
///    - `<root>/mcp-entry.json`
///    - `<root>/dist/native-launcher.json`
///    Schema: `{"enabled": true, "command": "...", "args": [], "cwd": ".", "env": {}}`
///    - `enabled: false` => graceful fallback to default entrypoint
///    - `enabled: true` with invalid JSON or missing command file => fail-closed error!
/// 3) Default endpoint launch spec.
fn default_drain_control_for_endpoint(endpoint_name: &str) -> Option<DrainControlConfig> {
    match endpoint_name {
        "memory-store" => Some(DrainControlConfig {
            method: "broker/canShutdown".to_string(),
            resume_method: None,
            strict: true,
            allow_legacy_node_fallback: true,
        }),
        "sandbox" => Some(DrainControlConfig {
            method: "broker/canShutdown".to_string(),
            resume_method: None,
            strict: false,
            allow_legacy_node_fallback: true,
        }),
        _ => None,
    }
}

fn resolve_drain_control(
    endpoint_name: &str,
    env_map: &HashMap<String, String>,
    private_env: &HashMap<String, String>,
    manifest_can_shutdown: Option<bool>,
    manifest_drain_control: Option<&NativeDrainControlManifest>,
) -> Option<DrainControlConfig> {
    let mut resolved = default_drain_control_for_endpoint(endpoint_name);
    let is_memory_store = endpoint_name == "memory-store";

    if let Some(flag) = manifest_can_shutdown {
        if flag {
            resolved = Some(DrainControlConfig {
                method: "broker/canShutdown".to_string(),
                resume_method: None,
                strict: true,
                allow_legacy_node_fallback: is_memory_store,
            });
        } else if !is_memory_store {
            resolved = None;
        }
    }

    if let Some(dc) = manifest_drain_control {
        if let Some(method) = dc.method.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            let resume_method = dc
                .resume_method
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(String::from);
            let strict = if is_memory_store {
                true
            } else {
                dc.strict.unwrap_or(true)
            };
            resolved = Some(DrainControlConfig {
                method: if is_memory_store {
                    "broker/canShutdown".to_string()
                } else {
                    method.to_string()
                },
                resume_method,
                strict,
                allow_legacy_node_fallback: if is_memory_store { true } else { !strict },
            });
        }
    }

    let prefix = endpoint_env_prefix(endpoint_name);
    let can_shutdown_keys = [
        format!("CODEX_MCP_BROKER_{}_CAN_SHUTDOWN", prefix),
        format!("{}_MCP_CAN_SHUTDOWN", prefix),
    ];
    for key in &can_shutdown_keys {
        if let Some(raw) = private_env.get(key).or_else(|| env_map.get(key)) {
            let norm = raw.trim().to_ascii_lowercase();
            match norm.as_str() {
                "strict" | "required" => {
                    resolved = Some(DrainControlConfig {
                        method: "broker/canShutdown".to_string(),
                        resume_method: None,
                        strict: true,
                        allow_legacy_node_fallback: false,
                    });
                    break;
                }
                "1" | "true" | "opportunistic" | "auto" => {
                    resolved = Some(DrainControlConfig {
                        method: "broker/canShutdown".to_string(),
                        resume_method: None,
                        strict: is_memory_store,
                        allow_legacy_node_fallback: true,
                    });
                    break;
                }
                "0" | "false" | "off" | "none" => {
                    if !is_memory_store {
                        resolved = None;
                    }
                    break;
                }
                _ => continue,
            }
        }
    }

    let method_key = format!("CODEX_MCP_BROKER_{}_DRAIN_CONTROL_METHOD", prefix);
    if !is_memory_store {
        if let Some(method) = private_env
            .get(&method_key)
            .or_else(|| env_map.get(&method_key))
            .map(|s| s.trim())
            .filter(|s| !s.is_empty())
        {
            let strict = resolved.as_ref().map(|r| r.strict).unwrap_or(true);
            let resume_method = resolved.as_ref().and_then(|r| r.resume_method.clone());
            let allow_legacy_node_fallback = resolved
                .as_ref()
                .map(|r| r.allow_legacy_node_fallback)
                .unwrap_or(!strict);
            resolved = Some(DrainControlConfig {
                method: method.to_string(),
                resume_method,
                strict,
                allow_legacy_node_fallback,
            });
        }
    }

    resolved
}

pub fn resolve_stdio_launch_spec(
    cfg: &EndpointConfig,
    env_map: &HashMap<String, String>,
    private_env: &HashMap<String, String>,
) -> Result<StdioLaunchSpec> {
    let prefix = endpoint_env_prefix(&cfg.name);
    let cmd_key = format!("{}_MCP_COMMAND", prefix);
    let args_key = format!("{}_MCP_ARGS_JSON", prefix);

    let env_cmd = private_env
        .get(&cmd_key)
        .or_else(|| env_map.get(&cmd_key))
        .map(|s| s.trim())
        .filter(|s| !s.is_empty());

    if let Some(cmd) = env_cmd {
        let resolved_cmd = resolve_path_relative(&cfg.root_dir, cmd);
        if looks_like_path(&resolved_cmd) && !Path::new(&resolved_cmd).is_file() {
            return Err(anyhow!(
                "{} points to missing executable: {}",
                cmd_key,
                resolved_cmd
            ));
        }
        let args = if let Some(raw_args) = private_env.get(&args_key).or_else(|| env_map.get(&args_key)) {
            serde_json::from_str::<Vec<String>>(raw_args)
                .map_err(|e| anyhow!("{} is not a valid JSON string array: {}", args_key, e))?
        } else {
            Vec::new()
        };
        let mut merged_env = cfg.default_env.clone();
        for (k, v) in private_env {
            merged_env.insert(k.clone(), v.clone());
        }
        for (k, v) in &cfg.protected_env {
            merged_env.insert(k.clone(), v.clone());
        }
        return Ok(StdioLaunchSpec {
            command: resolved_cmd,
            args,
            cwd: cfg.default_cwd.clone(),
            env: merged_env,
            source_note: format!("env:{}", cmd_key),
            drain_control: resolve_drain_control(&cfg.name, env_map, private_env, None, None),
        });
    }

    let manifest_candidates = [
        cfg.root_dir.join(format!("{}-entry.json", cfg.name)),
        cfg.root_dir.join("mcp-entry.json"),
        cfg.root_dir.join("dist").join("native-launcher.json"),
    ];

    for manifest_path in manifest_candidates {
        if !manifest_path.is_file() {
            continue;
        }
        let raw = fs::read_to_string(&manifest_path).map_err(|e| {
            anyhow!(
                "Native entry manifest unreadable for {}: {} ({})",
                cfg.name,
                manifest_path.display(),
                e
            )
        })?;
        let manifest: NativeEntryManifest = serde_json::from_str(raw.trim_start_matches('\u{FEFF}'))
            .map_err(|e| {
                anyhow!(
                    "Native entry manifest invalid JSON for {}: {} ({})",
                    cfg.name,
                    manifest_path.display(),
                    e
                )
            })?;
        if !manifest.enabled {
            break;
        }
        let cmd_raw = manifest
            .command
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| {
                anyhow!(
                    "Native entry manifest missing 'command' for {}: {}",
                    cfg.name,
                    manifest_path.display()
                )
            })?;
        let resolved_cmd = resolve_path_relative(&cfg.root_dir, cmd_raw);
        if !Path::new(&resolved_cmd).is_file() {
            return Err(anyhow!(
                "Native entry command missing for {}: {} (from {})",
                cfg.name,
                resolved_cmd,
                manifest_path.display()
            ));
        }
        let cwd = match manifest.cwd.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            Some(c) => PathBuf::from(resolve_path_relative(&cfg.root_dir, c)),
            None => cfg.default_cwd.clone(),
        };
        let mut merged_env = cfg.default_env.clone();
        for (k, v) in private_env {
            merged_env.insert(k.clone(), v.clone());
        }
        for (k, v) in manifest.env {
            merged_env.insert(k, v);
        }
        // Broker protected_env wins over manifest & private_env overrides to preserve isolation flags.
        for (k, v) in &cfg.protected_env {
            merged_env.insert(k.clone(), v.clone());
        }
        let drain_control = resolve_drain_control(
            &cfg.name,
            env_map,
            private_env,
            manifest.can_shutdown,
            manifest.drain_control.as_ref(),
        );
        return Ok(StdioLaunchSpec {
            command: resolved_cmd,
            args: manifest.args,
            cwd,
            env: merged_env,
            source_note: format!("manifest:{}", manifest_path.display()),
            drain_control,
        });
    }

    let mut merged_env = cfg.default_env.clone();
    for (k, v) in private_env {
        merged_env.insert(k.clone(), v.clone());
    }
    for (k, v) in &cfg.protected_env {
        merged_env.insert(k.clone(), v.clone());
    }
    Ok(StdioLaunchSpec {
        command: cfg.default_command.clone(),
        args: cfg.default_args.clone(),
        cwd: cfg.default_cwd.clone(),
        env: merged_env,
        source_note: "default".to_string(),
        drain_control: resolve_drain_control(&cfg.name, env_map, private_env, None, None),
    })
}

fn looks_like_path(s: &str) -> bool {
    s.contains('\\') || s.contains('/') || s.ends_with(".exe") || s.ends_with(".cmd")
}

fn resolve_path_relative(root: &Path, raw: &str) -> String {
    let p = Path::new(raw);
    if p.is_absolute() {
        p.to_string_lossy().to_string()
    } else if raw.contains('\\') || raw.contains('/') || raw.starts_with('.') {
        root.join(p).to_string_lossy().to_string()
    } else {
        raw.to_string()
    }
}

fn get_env(env_map: &HashMap<String, String>, key: &str) -> Option<String> {
    env_map.get(key).cloned().filter(|v| !v.is_empty())
}

fn parse_u64_env(env_map: &HashMap<String, String>, key: &str, default: u64) -> u64 {
    env_map
        .get(key)
        .and_then(|s| s.trim().parse::<f64>().ok())
        .filter(|v| v.is_finite() && *v > 0.0)
        .map(|v| v.floor() as u64)
        .unwrap_or(default)
}

impl BrokerConfig {
    pub fn load() -> Self {
        let broker_dir = find_broker_dir();
        let private_env_path = broker_dir.join("broker-private.env.json");
        let private_env = read_private_env_file(&private_env_path);

        // Pure shell env (without boot-time private_env) preserved for clean hot-reload merging
        let shell_env: HashMap<String, String> = env::vars()
            .filter(|(_, v)| !v.is_empty())
            .collect();
        Self::load_with_parts(broker_dir, private_env_path, private_env, shell_env)
    }

    #[cfg_attr(not(test), allow(dead_code))]
    pub(crate) fn load_with_parts(
        broker_dir: PathBuf,
        private_env_path: PathBuf,
        private_env: HashMap<String, String>,
        shell_env: HashMap<String, String>,
    ) -> Self {
        // Shell env takes precedence over broker-private.env.json at boot (exact JS parity)
        let mut env_map: HashMap<String, String> = private_env.clone();
        for (k, v) in &shell_env {
            env_map.insert(k.clone(), v.clone());
        }

        let toolkit_mcp_root = get_env(&env_map, "CODEX_TOOLKIT_MCP_ROOT")
            .map(PathBuf::from)
            .unwrap_or_else(|| broker_dir.parent().unwrap_or(&broker_dir).to_path_buf());
        let toolkit_data_root = get_env(&env_map, "CODEX_TOOLKIT_DATA_ROOT")
            .map(PathBuf::from)
            .unwrap_or_else(|| user_home_dir().join(".codex-toolkit"));

        let memory_store_root = get_env(&env_map, "MEMORY_STORE_MCP_ROOT")
            .map(PathBuf::from)
            .unwrap_or_else(|| toolkit_mcp_root.join("memory-store"));
        let web_fetcher_root = get_env(&env_map, "WEB_FETCHER_MCP_ROOT")
            .map(PathBuf::from)
            .unwrap_or_else(|| toolkit_mcp_root.join("web-fetcher"));
        let sandbox_root = get_env(&env_map, "SANDBOX_MCP_ROOT")
            .map(PathBuf::from)
            .unwrap_or_else(|| toolkit_mcp_root.join("sandbox"));
        let subagent_root = get_env(&env_map, "SUBAGENT_MCP_ROOT")
            .map(PathBuf::from)
            .unwrap_or_else(|| toolkit_mcp_root.join("mcp-subagent"));
        let napcat_root = get_env(&env_map, "NAPCAT_MCP_ROOT")
            .map(PathBuf::from)
            .unwrap_or_else(|| toolkit_mcp_root.join("napcat-mcp"));
        let comm_core_root = get_env(&env_map, "COMMUNICATION_CORE_MCP_ROOT")
            .map(PathBuf::from)
            .unwrap_or_else(|| toolkit_mcp_root.join("communication-core"));
        let wechat_docs_root = get_env(&env_map, "WECHAT_DOCS_MCP_ROOT")
            .map(PathBuf::from)
            .unwrap_or_else(|| toolkit_mcp_root.join("wechat-docs-mcp"));
        let wechat_docs_python = get_env(&env_map, "WECHAT_DOCS_MCP_PYTHON")
            .unwrap_or_else(|| "python".to_string());

        let napcat_enabled = get_env(&env_map, "CODEX_TOOLKIT_ENABLE_NAPCAT_MCP").as_deref() == Some("1");
        let comm_core_enabled =
            get_env(&env_map, "CODEX_TOOLKIT_ENABLE_COMMUNICATION_CORE_MCP").as_deref() == Some("1");
        let wechat_docs_enabled =
            get_env(&env_map, "CODEX_TOOLKIT_ENABLE_WECHAT_DOCS_MCP").as_deref() == Some("1");
        let superswarm_enabled =
            get_env(&env_map, "CODEX_TOOLKIT_ENABLE_SUPERSWARM_MCP").as_deref() == Some("1");
        let superswarm_data_root = get_env(&env_map, "SUPERSWARM_DATA_ROOT")
            .map(PathBuf::from)
            .unwrap_or_else(|| toolkit_data_root.join("superswarm"));
        let superswarm_exe_name = if cfg!(windows) {
            "superswarm-core.exe"
        } else {
            "superswarm-core"
        };
        let superswarm_core_exe = get_env(&env_map, "SUPERSWARM_CORE_EXE")
            .unwrap_or_else(|| {
                superswarm_data_root
                    .join("bin")
                    .join(superswarm_exe_name)
                    .to_string_lossy()
                    .into()
            });

        let host = get_env(&env_map, "CODEX_MCP_BROKER_HOST").unwrap_or_else(|| "127.0.0.1".to_string());
        let port = get_env(&env_map, "CODEX_MCP_BROKER_PORT")
            .and_then(|s| s.parse::<u16>().ok())
            .unwrap_or(14588);

        let broker_data_root = toolkit_data_root.join("broker");
        let log_path = get_env(&env_map, "CODEX_MCP_BROKER_LOG")
            .map(PathBuf::from)
            .unwrap_or_else(|| broker_data_root.join("broker.log"));
        let state_path = get_env(&env_map, "CODEX_MCP_BROKER_STATE")
            .map(PathBuf::from)
            .unwrap_or_else(|| broker_data_root.join("broker-state.json"));
        let control_token = get_env(&env_map, "CODEX_MCP_BROKER_CONTROL_TOKEN")
            .or_else(|| get_env(&env_map, "NAPCAT_MCP_TOKEN"))
            .unwrap_or_default();

        let request_timeout_ms = parse_u64_env(&env_map, "CODEX_MCP_BROKER_REQUEST_TIMEOUT_MS", 120_000);
        let wait_timeout_cap_ms =
            parse_u64_env(&env_map, "CODEX_MCP_BROKER_WAIT_TIMEOUT_MS", 1_800_000).max(request_timeout_ms);
        let session_idle_ms = parse_u64_env(&env_map, "CODEX_MCP_BROKER_SESSION_IDLE_MS", 6 * 60 * 60 * 1000);
        let max_sessions_per_endpoint =
            parse_u64_env(&env_map, "CODEX_MCP_BROKER_MAX_SESSIONS_PER_ENDPOINT", 256) as usize;
        let max_log_bytes =
            parse_u64_env(&env_map, "CODEX_MCP_BROKER_MAX_LOG_BYTES", 10 * 1024 * 1024);

        let node_exe = resolve_node_exe(&env_map);
        let sdk_root = resolve_sdk_root(&env_map, &broker_dir, &memory_store_root);

        let mut endpoints = Vec::new();

        // 1. playwright (direct local @playwright/mcp/cli.js, zero npx-cli shell!)
        let (pw_cmd, pw_args) = if let Some(cli) = find_local_playwright_cli(&env_map, &broker_dir) {
            (node_exe.clone(), vec![cli.to_string_lossy().to_string()])
        } else {
            let npx_cmd = resolve_npx_cmd(&node_exe);
            (
                "cmd.exe".to_string(),
                vec!["/d".into(), "/s".into(), "/c".into(), format!("\"{}\" @playwright/mcp@latest", npx_cmd)],
            )
        };
        let pw_idle_ms = env_map
            .get("CODEX_MCP_BROKER_PLAYWRIGHT_IDLE_MS")
            .and_then(|s| s.parse::<u64>().ok())
            .filter(|v| *v > 0);
        endpoints.push(EndpointConfig {
            name: "playwright".into(),
            path: "/playwright/mcp".into(),
            kind: EndpointKind::Stdio,
            root_dir: broker_dir.clone(),
            default_command: pw_cmd,
            default_args: pw_args,
            default_cwd: broker_dir.clone(),
            resources: false,
            default_env: HashMap::new(),
            protected_env: HashMap::from([
                ("CODEX_MCP_WRAPPER".into(), "1".into()),
                ("CODEX_MCP_TOOL_NAME".into(), "playwright".into()),
            ]),
            startup_probe_timeout_ms: resolve_endpoint_startup_timeout_ms(
                "playwright",
                &env_map,
                &private_env,
                DEFAULT_BACKEND_STARTUP_TIMEOUT_MS,
            ),
            reset_backend_after_tools_list_failures: 0,
            cache_tools_list: false,
            reset_backend_on_tools_list_error: false,
            tools_list_connect_timeout_ms: None,
            tools_list_timeout_ms: None,
            idle_shutdown_ms: pw_idle_ms,
        });

        // 2. sequential-thinking (built-in pure in-memory Rust, zero child process!)
        endpoints.push(EndpointConfig {
            name: "sequential-thinking".into(),
            path: "/sequential-thinking/mcp".into(),
            kind: EndpointKind::BuiltinSequentialThinking,
            root_dir: broker_dir.clone(),
            default_command: String::new(),
            default_args: Vec::new(),
            default_cwd: broker_dir.clone(),
            resources: false,
            default_env: HashMap::new(),
            protected_env: HashMap::new(),
            startup_probe_timeout_ms: resolve_endpoint_startup_timeout_ms(
                "sequential-thinking",
                &env_map,
                &private_env,
                DEFAULT_BACKEND_STARTUP_TIMEOUT_MS,
            ),
            reset_backend_after_tools_list_failures: 0,
            cache_tools_list: false,
            reset_backend_on_tools_list_error: false,
            tools_list_connect_timeout_ms: None,
            tools_list_timeout_ms: None,
            idle_shutdown_ms: None,
        });

        // 3. exa (built-in Rust HTTP forwarding + key pool, zero child process!)
        let exa_list_timeout = parse_u64_env(&env_map, "CODEX_MCP_BROKER_EXA_TOOLS_LIST_TIMEOUT_MS", 8_000);
        let exa_connect_timeout =
            parse_u64_env(&env_map, "CODEX_MCP_BROKER_EXA_TOOLS_LIST_CONNECT_TIMEOUT_MS", 8_000);
        endpoints.push(EndpointConfig {
            name: "exa".into(),
            path: "/exa/mcp".into(),
            kind: EndpointKind::BuiltinExa,
            root_dir: broker_dir.clone(),
            default_command: String::new(),
            default_args: Vec::new(),
            default_cwd: broker_dir.clone(),
            resources: false,
            default_env: HashMap::new(),
            protected_env: HashMap::new(),
            startup_probe_timeout_ms: resolve_endpoint_startup_timeout_ms(
                "exa",
                &env_map,
                &private_env,
                DEFAULT_BACKEND_STARTUP_TIMEOUT_MS,
            ),
            reset_backend_after_tools_list_failures: 0,
            cache_tools_list: true,
            reset_backend_on_tools_list_error: true,
            tools_list_connect_timeout_ms: Some(exa_connect_timeout),
            tools_list_timeout_ms: Some(exa_list_timeout),
            idle_shutdown_ms: None,
        });

        // 4. memory-store
        endpoints.push(EndpointConfig {
            name: "memory-store".into(),
            path: "/memory-store/mcp".into(),
            kind: EndpointKind::Stdio,
            root_dir: memory_store_root.clone(),
            default_command: node_exe.clone(),
            default_args: vec![memory_store_root.join("dist/index.js").to_string_lossy().to_string()],
            default_cwd: memory_store_root.clone(),
            resources: true,
            default_env: HashMap::new(),
            protected_env: HashMap::from([
                ("CODEX_MCP_WRAPPER".into(), "1".into()),
                ("CODEX_MCP_TOOL_NAME".into(), "memory-store".into()),
                ("MEMORY_STORE_ENABLE_DUPLICATE_RETIREMENT".into(), "0".into()),
            ]),
            startup_probe_timeout_ms: resolve_endpoint_startup_timeout_ms(
                "memory-store",
                &env_map,
                &private_env,
                DEFAULT_BACKEND_STARTUP_TIMEOUT_MS,
            ),
            reset_backend_after_tools_list_failures: 0,
            cache_tools_list: false,
            reset_backend_on_tools_list_error: false,
            tools_list_connect_timeout_ms: None,
            tools_list_timeout_ms: None,
            idle_shutdown_ms: None,
        });

        // 5. web-fetcher
        endpoints.push(EndpointConfig {
            name: "web-fetcher".into(),
            path: "/web-fetcher/mcp".into(),
            kind: EndpointKind::Stdio,
            root_dir: web_fetcher_root.clone(),
            default_command: node_exe.clone(),
            default_args: vec![web_fetcher_root.join("dist/index.js").to_string_lossy().to_string()],
            default_cwd: web_fetcher_root.clone(),
            resources: true,
            default_env: HashMap::new(),
            protected_env: HashMap::from([
                ("CODEX_MCP_WRAPPER".into(), "1".into()),
                ("CODEX_MCP_TOOL_NAME".into(), "web-fetcher".into()),
                ("WEB_FETCHER_ENABLE_DUPLICATE_RETIREMENT".into(), "0".into()),
            ]),
            startup_probe_timeout_ms: resolve_endpoint_startup_timeout_ms(
                "web-fetcher",
                &env_map,
                &private_env,
                DEFAULT_BACKEND_STARTUP_TIMEOUT_MS,
            ),
            reset_backend_after_tools_list_failures: 0,
            cache_tools_list: false,
            reset_backend_on_tools_list_error: false,
            tools_list_connect_timeout_ms: None,
            tools_list_timeout_ms: None,
            idle_shutdown_ms: None,
        });

        // 6. sandbox
        endpoints.push(EndpointConfig {
            name: "sandbox".into(),
            path: "/sandbox/mcp".into(),
            kind: EndpointKind::Stdio,
            root_dir: sandbox_root.clone(),
            default_command: node_exe.clone(),
            default_args: vec![sandbox_root.join("dist/index.js").to_string_lossy().to_string()],
            default_cwd: sandbox_root.clone(),
            resources: true,
            default_env: HashMap::new(),
            protected_env: HashMap::from([
                ("CODEX_MCP_WRAPPER".into(), "1".into()),
                ("CODEX_MCP_TOOL_NAME".into(), "sandbox".into()),
                ("SANDBOX_ENABLE_DUPLICATE_RETIREMENT".into(), "0".into()),
            ]),
            startup_probe_timeout_ms: resolve_endpoint_startup_timeout_ms(
                "sandbox",
                &env_map,
                &private_env,
                DEFAULT_BACKEND_STARTUP_TIMEOUT_MS,
            ),
            reset_backend_after_tools_list_failures: 2,
            cache_tools_list: false,
            reset_backend_on_tools_list_error: false,
            tools_list_connect_timeout_ms: None,
            tools_list_timeout_ms: None,
            idle_shutdown_ms: None,
        });

        // 7. communication-core (optional)
        if comm_core_enabled {
            endpoints.push(EndpointConfig {
                name: "communication-core".into(),
                path: "/communication-core/mcp".into(),
                kind: EndpointKind::Stdio,
                root_dir: comm_core_root.clone(),
                default_command: node_exe.clone(),
                default_args: vec![comm_core_root
                    .join("scripts/broker-stdio.mjs")
                    .to_string_lossy()
                    .to_string()],
                default_cwd: comm_core_root.clone(),
                resources: false,
                default_env: HashMap::from([(
                    "COMMUNICATION_CORE_FACADE_REGISTRY".into(),
                    get_env(&env_map, "COMMUNICATION_CORE_FACADE_REGISTRY").unwrap_or_default(),
                )]),
                protected_env: HashMap::from([
                    ("CODEX_MCP_WRAPPER".into(), "1".into()),
                    ("CODEX_MCP_TOOL_NAME".into(), "communication-core".into()),
                ]),
                startup_probe_timeout_ms: resolve_endpoint_startup_timeout_ms(
                    "communication-core",
                    &env_map,
                    &private_env,
                    DEFAULT_BACKEND_STARTUP_TIMEOUT_MS,
                ),
                reset_backend_after_tools_list_failures: 0,
                cache_tools_list: false,
                reset_backend_on_tools_list_error: false,
                tools_list_connect_timeout_ms: None,
                tools_list_timeout_ms: None,
                idle_shutdown_ms: None,
            });
        }

        // 8. napcat (optional)
        if napcat_enabled {
            let napcat_data_root = get_env(&env_map, "CODEX_TOOLKIT_NAPCAT_DATA_ROOT")
                .map(PathBuf::from)
                .unwrap_or_else(|| toolkit_data_root.join("napcat-mcp"));
            let n_default_env = HashMap::from([
                (
                    "NAPCAT_MCP_BINDING_PATH".into(),
                    get_env(&env_map, "NAPCAT_MCP_BINDING_PATH")
                        .unwrap_or_else(|| napcat_data_root.join("binding.json").to_string_lossy().into()),
                ),
                (
                    "NAPCAT_MCP_STATE_PATH".into(),
                    get_env(&env_map, "NAPCAT_MCP_STATE_PATH")
                        .unwrap_or_else(|| napcat_data_root.join("state/dedupe.json").to_string_lossy().into()),
                ),
                (
                    "NAPCAT_TASK_REGISTRY_PATH".into(),
                    get_env(&env_map, "NAPCAT_TASK_REGISTRY_PATH").unwrap_or_else(|| {
                        napcat_data_root.join("state/task-registry.json").to_string_lossy().into()
                    }),
                ),
                (
                    "NAPCAT_TASK_ROUTER_RUNTIME_PATH".into(),
                    get_env(&env_map, "NAPCAT_TASK_ROUTER_RUNTIME_PATH").unwrap_or_else(|| {
                        napcat_data_root
                            .join("state/task-router-runtime.json")
                            .to_string_lossy()
                            .into()
                    }),
                ),
                (
                    "NAPCAT_TASK_ROUTER_LOG_PATH".into(),
                    get_env(&env_map, "NAPCAT_TASK_ROUTER_LOG_PATH").unwrap_or_else(|| {
                        napcat_data_root.join("state/task-router.jsonl").to_string_lossy().into()
                    }),
                ),
                (
                    "NAPCAT_TASK_ROUTER_STOP_PATH".into(),
                    get_env(&env_map, "NAPCAT_TASK_ROUTER_STOP_PATH").unwrap_or_else(|| {
                        napcat_data_root.join("state/task-router.stop").to_string_lossy().into()
                    }),
                ),
                (
                    "NAPCAT_TASK_ROUTER_LOCK_PATH".into(),
                    get_env(&env_map, "NAPCAT_TASK_ROUTER_LOCK_PATH").unwrap_or_else(|| {
                        napcat_data_root.join("state/task-router.lock").to_string_lossy().into()
                    }),
                ),
                (
                    "CODEX_TOOLKIT_NAPCAT_DATA_ROOT".into(),
                    napcat_data_root.to_string_lossy().into(),
                ),
                (
                    "CODEX_TOOLKIT_BROKER_ROOT".into(),
                    get_env(&env_map, "CODEX_TOOLKIT_BROKER_ROOT")
                        .unwrap_or_else(|| broker_dir.to_string_lossy().into()),
                ),
            ]);
            let mut n_protected_env = HashMap::from([
                ("CODEX_MCP_WRAPPER".into(), "1".into()),
                ("CODEX_MCP_TOOL_NAME".into(), "napcat".into()),
            ]);
            if !sdk_root.is_empty() {
                n_protected_env.insert("MCP_SDK_ROOT".into(), sdk_root.clone());
            }
            endpoints.push(EndpointConfig {
                name: "napcat".into(),
                path: "/napcat/mcp".into(),
                kind: EndpointKind::Stdio,
                root_dir: napcat_root.clone(),
                default_command: node_exe.clone(),
                default_args: vec![napcat_root.join("src/index.mjs").to_string_lossy().to_string()],
                default_cwd: napcat_root.clone(),
                resources: true,
                default_env: n_default_env,
                protected_env: n_protected_env,
                startup_probe_timeout_ms: resolve_endpoint_startup_timeout_ms(
                    "napcat",
                    &env_map,
                    &private_env,
                    DEFAULT_BACKEND_STARTUP_TIMEOUT_MS,
                ),
                reset_backend_after_tools_list_failures: 0,
                cache_tools_list: false,
                reset_backend_on_tools_list_error: false,
                tools_list_connect_timeout_ms: None,
                tools_list_timeout_ms: None,
                idle_shutdown_ms: None,
            });
        }

        // 9. wechat-docs (optional)
        if wechat_docs_enabled {
            let wechat_data_root = get_env(&env_map, "WECHAT_DOCS_MCP_DATA_ROOT")
                .unwrap_or_else(|| toolkit_data_root.join("wechat-docs-mcp").to_string_lossy().into());
            let mut w_default_env = HashMap::from([
                ("WECHAT_DOCS_MCP_DATA_ROOT".into(), wechat_data_root),
                (
                    "WECHAT_ENCRYPTED_DB_DIR".into(),
                    get_env(&env_map, "WECHAT_ENCRYPTED_DB_DIR").unwrap_or_default(),
                ),
                (
                    "WECHAT_DOCS_MCP_AUTO_POLL".into(),
                    get_env(&env_map, "WECHAT_DOCS_MCP_AUTO_POLL").unwrap_or_else(|| "1".into()),
                ),
                (
                    "WECHAT_DOCS_MCP_POLL_INTERVAL".into(),
                    get_env(&env_map, "WECHAT_DOCS_MCP_POLL_INTERVAL").unwrap_or_else(|| "5".into()),
                ),
                (
                    "WECHAT_DOCS_MCP_WAKE_ENABLED".into(),
                    get_env(&env_map, "WECHAT_DOCS_MCP_WAKE_ENABLED").unwrap_or_else(|| "0".into()),
                ),
                (
                    "WECHAT_DOCS_MCP_WAKE_RETRY_SECONDS".into(),
                    get_env(&env_map, "WECHAT_DOCS_MCP_WAKE_RETRY_SECONDS").unwrap_or_else(|| "30".into()),
                ),
                (
                    "WECHAT_DOCS_MCP_SOURCE_MACHINE".into(),
                    get_env(&env_map, "WECHAT_DOCS_MCP_SOURCE_MACHINE").unwrap_or_else(|| "local".into()),
                ),
                (
                    "WECHAT_DOCS_MCP_TARGET_MACHINE".into(),
                    get_env(&env_map, "WECHAT_DOCS_MCP_TARGET_MACHINE").unwrap_or_else(|| "local".into()),
                ),
                (
                    "CODEX_WAKE_PROXY_RUNTIME_FILE".into(),
                    get_env(&env_map, "CODEX_WAKE_PROXY_RUNTIME_FILE").unwrap_or_default(),
                ),
                (
                    "CODEX_WAKE_PROXY_TOKEN_FILE".into(),
                    get_env(&env_map, "CODEX_WAKE_PROXY_TOKEN_FILE").unwrap_or_default(),
                ),
            ]);
            if let Some(v) = get_env(&env_map, "WECHAT_KEY_TOOL") {
                w_default_env.insert("WECHAT_KEY_TOOL".into(), v);
            }
            if let Some(v) = get_env(&env_map, "TENCENT_DOCS_MCP_TOKEN_FILE") {
                w_default_env.insert("TENCENT_DOCS_MCP_TOKEN_FILE".into(), v);
            }
            let w_protected_env = HashMap::from([
                ("CODEX_MCP_WRAPPER".into(), "1".into()),
                ("CODEX_MCP_TOOL_NAME".into(), "wechat-docs".into()),
                ("PYTHONUTF8".into(), "1".into()),
            ]);
            endpoints.push(EndpointConfig {
                name: "wechat-docs".into(),
                path: "/wechat-docs/mcp".into(),
                kind: EndpointKind::Stdio,
                root_dir: wechat_docs_root.clone(),
                default_command: wechat_docs_python,
                default_args: vec!["-m".into(), "wechat_docs_mcp.server".into()],
                default_cwd: wechat_docs_root.clone(),
                resources: false,
                default_env: w_default_env,
                protected_env: w_protected_env,
                startup_probe_timeout_ms: resolve_endpoint_startup_timeout_ms(
                    "wechat-docs",
                    &env_map,
                    &private_env,
                    DEFAULT_BACKEND_STARTUP_TIMEOUT_MS,
                ),
                reset_backend_after_tools_list_failures: 0,
                cache_tools_list: false,
                reset_backend_on_tools_list_error: false,
                tools_list_connect_timeout_ms: None,
                tools_list_timeout_ms: None,
                idle_shutdown_ms: None,
            });
        }

        // 10. superswarm (optional)
        if superswarm_enabled {
            let s_default_env = HashMap::from([(
                "SUPERSWARM_DATA_ROOT".into(),
                superswarm_data_root.to_string_lossy().into(),
            )]);
            let s_protected_env = HashMap::from([
                ("CODEX_MCP_WRAPPER".into(), "1".into()),
                ("CODEX_MCP_TOOL_NAME".into(), "superswarm".into()),
            ]);
            endpoints.push(EndpointConfig {
                name: "superswarm".into(),
                path: "/superswarm/mcp".into(),
                kind: EndpointKind::Stdio,
                root_dir: superswarm_data_root.clone(),
                default_command: superswarm_core_exe,
                default_args: vec!["stdio".into()],
                default_cwd: superswarm_data_root.clone(),
                resources: false,
                default_env: s_default_env,
                protected_env: s_protected_env,
                startup_probe_timeout_ms: resolve_endpoint_startup_timeout_ms(
                    "superswarm",
                    &env_map,
                    &private_env,
                    DEFAULT_BACKEND_STARTUP_TIMEOUT_MS,
                ),
                reset_backend_after_tools_list_failures: 0,
                cache_tools_list: false,
                reset_backend_on_tools_list_error: false,
                tools_list_connect_timeout_ms: None,
                tools_list_timeout_ms: None,
                idle_shutdown_ms: None,
            });
        }

        // 11. subagent
        endpoints.push(EndpointConfig {
            name: "subagent".into(),
            path: "/subagent/mcp".into(),
            kind: EndpointKind::Stdio,
            root_dir: subagent_root.clone(),
            default_command: node_exe.clone(),
            default_args: vec![subagent_root.join("src/index.js").to_string_lossy().to_string()],
            default_cwd: subagent_root.clone(),
            resources: true,
            default_env: HashMap::from([
                (
                    "SUBAGENT_DATA_DIR".into(),
                    get_env(&env_map, "SUBAGENT_DATA_DIR")
                        .unwrap_or_else(|| toolkit_data_root.join("mcp-subagent").to_string_lossy().into()),
                ),
                ("SUBAGENT_CLEANUP_INTERVAL_SEC".into(), "3600".into()),
                ("SUBAGENT_IDLE_TTL_SEC".into(), "86400".into()),
            ]),
            protected_env: HashMap::from([
                ("CODEX_MCP_WRAPPER".into(), "1".into()),
                ("CODEX_MCP_TOOL_NAME".into(), "subagent".into()),
            ]),
            startup_probe_timeout_ms: resolve_endpoint_startup_timeout_ms(
                "subagent",
                &env_map,
                &private_env,
                DEFAULT_BACKEND_STARTUP_TIMEOUT_MS,
            ),
            reset_backend_after_tools_list_failures: 0,
            cache_tools_list: false,
            reset_backend_on_tools_list_error: false,
            tools_list_connect_timeout_ms: None,
            tools_list_timeout_ms: None,
            idle_shutdown_ms: None,
        });

        BrokerConfig {
            broker_dir,
            private_env_path,
            host,
            port,
            log_path,
            state_path,
            control_token,
            request_timeout_ms,
            wait_timeout_cap_ms,
            session_idle_ms,
            max_sessions_per_endpoint,
            max_log_bytes,
            node_exe,
            sdk_root,
            toolkit_mcp_root,
            toolkit_data_root,
            endpoints,
            env_map,
            shell_env,
        }
    }

    pub fn refresh_endpoint_from_private_env(&self, ep: &mut EndpointConfig) -> Value {
        let private_env = read_private_env_file(&self.private_env_path);
        let prev_timeout = ep.startup_probe_timeout_ms;
        ep.startup_probe_timeout_ms = resolve_endpoint_startup_timeout_ms(
            &ep.name,
            &self.shell_env,
            &private_env,
            DEFAULT_BACKEND_STARTUP_TIMEOUT_MS,
        );

        if ep.name == "wechat-docs" {
            if let Some(root) = private_env.get("WECHAT_DOCS_MCP_ROOT").filter(|s| !s.is_empty()) {
                ep.root_dir = PathBuf::from(root);
                ep.default_cwd = PathBuf::from(root);
            }
            if let Some(py) = private_env.get("WECHAT_DOCS_MCP_PYTHON").filter(|s| !s.is_empty()) {
                ep.default_command = py.clone();
            }
            for k in [
                "WECHAT_DOCS_MCP_DATA_ROOT",
                "WECHAT_ENCRYPTED_DB_DIR",
                "WECHAT_KEY_TOOL",
                "TENCENT_DOCS_MCP_TOKEN_FILE",
                "WECHAT_DOCS_MCP_AUTO_POLL",
                "WECHAT_DOCS_MCP_POLL_INTERVAL",
                "WECHAT_DOCS_MCP_WAKE_ENABLED",
                "WECHAT_DOCS_MCP_WAKE_RETRY_SECONDS",
                "WECHAT_DOCS_MCP_SOURCE_MACHINE",
                "WECHAT_DOCS_MCP_TARGET_MACHINE",
                "CODEX_WAKE_PROXY_RUNTIME_FILE",
                "CODEX_WAKE_PROXY_TOKEN_FILE",
            ] {
                if let Some(v) = private_env.get(k).filter(|s| !s.is_empty()) {
                    ep.default_env.insert(k.to_string(), v.clone());
                }
            }
            return serde_json::json!({
                "refreshed": true,
                "cwd": ep.default_cwd.to_string_lossy(),
                "dataRoot": ep.default_env.get("WECHAT_DOCS_MCP_DATA_ROOT"),
                "startupProbeTimeoutMs": ep.startup_probe_timeout_ms,
            });
        }

        if ep.name == "napcat" {
            if let Some(root) = private_env.get("NAPCAT_MCP_ROOT").filter(|s| !s.is_empty()) {
                ep.root_dir = PathBuf::from(root);
                ep.default_cwd = PathBuf::from(root);
                ep.default_args = vec![ep.root_dir.join("src/index.mjs").to_string_lossy().to_string()];
            }
            let effective_data_root = private_env
                .get("CODEX_TOOLKIT_NAPCAT_DATA_ROOT")
                .filter(|s| !s.is_empty())
                .cloned()
                .or_else(|| ep.default_env.get("CODEX_TOOLKIT_NAPCAT_DATA_ROOT").cloned())
                .map(PathBuf::from)
                .unwrap_or_else(|| self.toolkit_data_root.join("napcat-mcp"));
            ep.default_env.insert(
                "CODEX_TOOLKIT_NAPCAT_DATA_ROOT".into(),
                effective_data_root.to_string_lossy().into(),
            );
            // Recompute derived napcat paths from updated data_root unless explicitly overridden in private_env
            let derived: [(&str, PathBuf); 7] = [
                ("NAPCAT_MCP_BINDING_PATH", effective_data_root.join("binding.json")),
                ("NAPCAT_MCP_STATE_PATH", effective_data_root.join("state/dedupe.json")),
                ("NAPCAT_TASK_REGISTRY_PATH", effective_data_root.join("state/task-registry.json")),
                ("NAPCAT_TASK_ROUTER_RUNTIME_PATH", effective_data_root.join("state/task-router-runtime.json")),
                ("NAPCAT_TASK_ROUTER_LOG_PATH", effective_data_root.join("state/task-router.jsonl")),
                ("NAPCAT_TASK_ROUTER_STOP_PATH", effective_data_root.join("state/task-router.stop")),
                ("NAPCAT_TASK_ROUTER_LOCK_PATH", effective_data_root.join("state/task-router.lock")),
            ];
            for (k, default_path) in derived {
                let val = private_env
                    .get(k)
                    .filter(|s| !s.is_empty())
                    .cloned()
                    .or_else(|| self.shell_env.get(k).cloned())
                    .unwrap_or_else(|| default_path.to_string_lossy().into());
                ep.default_env.insert(k.to_string(), val);
            }
            if let Some(v) = private_env.get("CODEX_TOOLKIT_BROKER_ROOT").filter(|s| !s.is_empty()) {
                ep.default_env.insert("CODEX_TOOLKIT_BROKER_ROOT".into(), v.clone());
            }
            return serde_json::json!({
                "refreshed": true,
                "cwd": ep.default_cwd.to_string_lossy(),
                "dataRoot": ep.default_env.get("CODEX_TOOLKIT_NAPCAT_DATA_ROOT"),
                "startupProbeTimeoutMs": ep.startup_probe_timeout_ms,
            });
        }

        if ep.name == "superswarm" {
            let effective_data_root = private_env
                .get("SUPERSWARM_DATA_ROOT")
                .filter(|s| !s.is_empty())
                .map(PathBuf::from)
                .unwrap_or_else(|| self.toolkit_data_root.join("superswarm"));
            let exe_name = if cfg!(windows) {
                "superswarm-core.exe"
            } else {
                "superswarm-core"
            };
            let core_exe = private_env
                .get("SUPERSWARM_CORE_EXE")
                .filter(|s| !s.is_empty())
                .cloned()
                .unwrap_or_else(|| {
                    effective_data_root
                        .join("bin")
                        .join(exe_name)
                        .to_string_lossy()
                        .into()
                });
            ep.root_dir = effective_data_root.clone();
            ep.default_cwd = effective_data_root.clone();
            ep.default_command = core_exe;
            ep.default_args = vec!["stdio".into()];
            ep.default_env.insert(
                "SUPERSWARM_DATA_ROOT".into(),
                effective_data_root.to_string_lossy().into(),
            );
            return serde_json::json!({
                "refreshed": true,
                "cwd": ep.default_cwd.to_string_lossy(),
                "command": ep.default_command,
                "dataRoot": ep.default_env.get("SUPERSWARM_DATA_ROOT"),
                "startupProbeTimeoutMs": ep.startup_probe_timeout_ms,
            });
        }

        serde_json::json!({
            "refreshed": prev_timeout != ep.startup_probe_timeout_ms,
            "startupProbeTimeoutMs": ep.startup_probe_timeout_ms,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn startup_timeout_clamping_and_precedence() {
        let env_map = HashMap::from([
            ("CODEX_MCP_BROKER_STARTUP_TIMEOUT_MS".into(), "30000".into()),
            ("CODEX_MCP_BROKER_WECHAT_DOCS_STARTUP_TIMEOUT_MS".into(), "99999999".into()),
        ]);
        let priv_env = HashMap::from([
            ("CODEX_MCP_BROKER_SANDBOX_STARTUP_TIMEOUT_MS".into(), "45000".into()),
        ]);
        assert_eq!(
            resolve_endpoint_startup_timeout_ms("sandbox", &env_map, &priv_env, 15_000),
            45_000
        );
        assert_eq!(
            resolve_endpoint_startup_timeout_ms("wechat-docs", &env_map, &priv_env, 15_000),
            MAX_BACKEND_STARTUP_TIMEOUT_MS
        );
        assert_eq!(
            resolve_endpoint_startup_timeout_ms("napcat", &env_map, &priv_env, 15_000),
            30_000
        );
    }

    #[test]
    fn native_entry_manifest_enabled_disabled_and_fail_closed() {
        let dir = std::env::temp_dir().join(format!("broker-entry-test-{}", uuid::Uuid::new_v4()));
        let bin_dir = dir.join("releases/v1/bin");
        fs::create_dir_all(&bin_dir).unwrap();
        let fake_exe = bin_dir.join("sandbox-mcp.exe");
        fs::write(&fake_exe, b"stub").unwrap();

        let cfg = EndpointConfig {
            name: "sandbox".into(),
            path: "/sandbox/mcp".into(),
            kind: EndpointKind::Stdio,
            root_dir: dir.clone(),
            default_command: "node.exe".into(),
            default_args: vec!["dist/index.js".into()],
            default_cwd: dir.clone(),
            resources: true,
            default_env: HashMap::new(),
            protected_env: HashMap::from([("CODEX_MCP_WRAPPER".into(), "1".into())]),
            startup_probe_timeout_ms: 15_000,
            reset_backend_after_tools_list_failures: 2,
            cache_tools_list: false,
            reset_backend_on_tools_list_error: false,
            tools_list_connect_timeout_ms: None,
            tools_list_timeout_ms: None,
            idle_shutdown_ms: None,
        };

        let empty = HashMap::new();
        // Default when no manifest
        let s0 = resolve_stdio_launch_spec(&cfg, &empty, &empty).unwrap();
        assert_eq!(s0.command, "node.exe");

        // Manifest enabled=true
        let manifest = dir.join("sandbox-entry.json");
        fs::write(
            &manifest,
            r#"{"enabled":true,"command":"releases/v1/bin/sandbox-mcp.exe","args":["--stdio"],"env":{"FOO":"1","CODEX_MCP_WRAPPER":"0"}}"#,
        )
        .unwrap();
        let s1 = resolve_stdio_launch_spec(&cfg, &empty, &empty).unwrap();
        assert_eq!(PathBuf::from(&s1.command), fake_exe);
        assert_eq!(s1.args, vec!["--stdio"]);
        assert_eq!(s1.env.get("FOO").map(String::as_str), Some("1"));
        assert_eq!(s1.env.get("CODEX_MCP_WRAPPER").map(String::as_str), Some("1"));

        // Manifest enabled=false => graceful fallback
        fs::write(&manifest, r#"{"enabled":false,"command":"missing.exe"}"#).unwrap();
        let s2 = resolve_stdio_launch_spec(&cfg, &empty, &empty).unwrap();
        assert_eq!(s2.command, "node.exe");

        // Manifest enabled=true with missing exe => fail-closed!
        fs::write(&manifest, r#"{"enabled":true,"command":"releases/v1/bin/missing.exe"}"#).unwrap();
        assert!(resolve_stdio_launch_spec(&cfg, &empty, &empty).is_err());

        // Corrupt JSON => fail-closed!
        fs::write(&manifest, r#"{bad json"#).unwrap();
        assert!(resolve_stdio_launch_spec(&cfg, &empty, &empty).is_err());

        // Fallback to dist/native-launcher.json when sandbox-entry.json removed
        fs::remove_file(&manifest).unwrap();
        fs::create_dir_all(dir.join("dist")).unwrap();
        fs::write(
            dir.join("dist/native-launcher.json"),
            r#"{"enabled":true,"command":"releases/v1/bin/sandbox-mcp.exe"}"#,
        )
        .unwrap();
        let s3 = resolve_stdio_launch_spec(&cfg, &empty, &empty).unwrap();
        assert_eq!(PathBuf::from(&s3.command), fake_exe);
        assert_eq!(
            s3.drain_control,
            Some(DrainControlConfig {
                method: "broker/canShutdown".into(),
                resume_method: None,
                strict: false,
                allow_legacy_node_fallback: true,
            })
        );

        // Manifest canShutdown=true upgrades sandbox to strict drain control
        fs::write(
            &manifest,
            r#"{"enabled":true,"command":"releases/v1/bin/sandbox-mcp.exe","canShutdown":true}"#,
        )
        .unwrap();
        let s4 = resolve_stdio_launch_spec(&cfg, &empty, &empty).unwrap();
        assert_eq!(
            s4.drain_control,
            Some(DrainControlConfig {
                method: "broker/canShutdown".into(),
                resume_method: None,
                strict: true,
                allow_legacy_node_fallback: false,
            })
        );

        // Manifest canShutdown=false disables opportunistic drain control for non-memory-store endpoints
        fs::write(
            &manifest,
            r#"{"enabled":true,"command":"releases/v1/bin/sandbox-mcp.exe","canShutdown":false}"#,
        )
        .unwrap();
        let s5 = resolve_stdio_launch_spec(&cfg, &empty, &empty).unwrap();
        assert_eq!(s5.drain_control, None);

        // Env fallback skips empty/invalid primary key and respects explicit strict even on default Node launch
        let env_strict = HashMap::from([
            ("CODEX_MCP_BROKER_SANDBOX_CAN_SHUTDOWN".into(), "invalid_val".into()),
            ("SANDBOX_MCP_CAN_SHUTDOWN".into(), "strict".into()),
        ]);
        fs::write(&manifest, r#"{"enabled":false,"command":"missing.exe"}"#).unwrap();
        let s_env = resolve_stdio_launch_spec(&cfg, &env_strict, &empty).unwrap();
        assert_eq!(
            s_env.drain_control,
            Some(DrainControlConfig {
                method: "broker/canShutdown".into(),
                resume_method: None,
                strict: true,
                allow_legacy_node_fallback: false,
            })
        );

        // memory-store stays strict and locked to broker/canShutdown even if manifest sets canShutdown=false or drainControl.strict=false!
        let mut mem_cfg = cfg.clone();
        mem_cfg.name = "memory-store".into();
        let mem_manifest = dir.join("memory-store-entry.json");
        fs::write(
            &mem_manifest,
            r#"{"enabled":true,"command":"releases/v1/bin/sandbox-mcp.exe","canShutdown":false,"drainControl":{"method":"evil/noop","strict":false}}"#,
        )
        .unwrap();
        let s_mem = resolve_stdio_launch_spec(&mem_cfg, &empty, &empty).unwrap();
        assert_eq!(
            s_mem.drain_control,
            Some(DrainControlConfig {
                method: "broker/canShutdown".into(),
                resume_method: None,
                strict: true,
                allow_legacy_node_fallback: true,
            })
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn superswarm_optional_endpoint_disabled_by_default_and_enabled_by_flag() {
        let dir = std::env::temp_dir().join(format!("broker-superswarm-test-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let private_env = dir.join("broker-private.env.json");
        fs::write(&private_env, "{}").unwrap();

        let base_env = HashMap::from([
            ("CODEX_TOOLKIT_BROKER_ROOT".into(), dir.to_string_lossy().into()),
            ("CODEX_TOOLKIT_DATA_ROOT".into(), dir.to_string_lossy().into()),
            ("CODEX_TOOLKIT_MCP_ROOT".into(), dir.to_string_lossy().into()),
        ]);

        // Disabled by default
        let cfg_off = BrokerConfig::load_with_parts(
            dir.clone(),
            private_env.clone(),
            HashMap::new(),
            base_env.clone(),
        );
        assert!(!cfg_off.endpoints.iter().any(|e| e.name == "superswarm"));

        // Enabled when flag is "1"
        let custom_root = dir.join("custom-swarm");
        let custom_exe = custom_root.join("bin").join("superswarm-core.exe");
        let mut env_on = base_env;
        env_on.insert("CODEX_TOOLKIT_ENABLE_SUPERSWARM_MCP".into(), "1".into());
        env_on.insert("SUPERSWARM_DATA_ROOT".into(), custom_root.to_string_lossy().into());
        env_on.insert("SUPERSWARM_CORE_EXE".into(), custom_exe.to_string_lossy().into());
        let cfg_on = BrokerConfig::load_with_parts(
            dir.clone(),
            private_env,
            HashMap::new(),
            env_on,
        );
        let ep = cfg_on
            .endpoints
            .iter()
            .find(|e| e.name == "superswarm")
            .expect("superswarm endpoint should be registered");
        assert_eq!(ep.path, "/superswarm/mcp");
        assert_eq!(ep.default_args, vec!["stdio"]);
        assert_eq!(ep.default_command, custom_exe.to_string_lossy());
        assert_eq!(
            ep.default_env.get("SUPERSWARM_DATA_ROOT").map(String::as_str),
            Some(custom_root.to_string_lossy().as_ref())
        );

        let _ = fs::remove_dir_all(&dir);
    }
}
