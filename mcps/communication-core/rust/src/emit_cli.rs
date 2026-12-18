//! Zero-dependency native CLI emitter (`comm-core emit`) for pushing local events
//! into the active `communication-core` HTTP MCP server in milliseconds.

use std::fs;
use std::path::{Path, PathBuf};
use std::time::Duration;

use bytes::Bytes;
use clap::Args;
use http::{header, Method, Request};
use http_body_util::{BodyExt, Full};
use hyper_util::client::legacy::connect::HttpConnector;
use hyper_util::client::legacy::Client;
use hyper_util::rt::TokioExecutor;
use serde_json::{json, Value};

#[derive(Debug, Args)]
pub struct EmitArgs {
    /// Event topic (e.g. `devin.blind.opus55.done` or `sandbox.run.succeeded`).
    #[arg(long)]
    pub topic: String,

    /// Event title (defaults to topic if omitted).
    #[arg(long)]
    pub title: Option<String>,

    /// Short human-readable summary.
    #[arg(long, default_value = "")]
    pub summary: String,

    /// Inline JSON object payload (max 16 KiB).
    #[arg(long)]
    pub payload: Option<String>,

    /// Path to a JSON file containing the object payload (max 16 KiB).
    #[arg(long = "payload-file")]
    pub payload_file: Option<PathBuf>,

    /// Optional idempotent event ID (auto-generated if omitted).
    #[arg(long = "event-id")]
    pub event_id: Option<String>,

    /// Optional trace ID for correlating related events.
    #[arg(long = "trace-id")]
    pub trace_id: Option<String>,

    /// Optional causal hop count (default 0, blocked at >= 4).
    #[arg(long = "hop-count", default_value_t = 0)]
    pub hop_count: i64,

    /// Optional caller machine_id override.
    #[arg(long = "machine-id")]
    pub machine_id: Option<String>,

    /// Optional caller host override (default: synced with discovered principal, or `antigravity`).
    #[arg(long = "caller-host")]
    pub caller_host: Option<String>,

    /// Optional caller surface override (default: synced with discovered principal, or `desktop`).
    #[arg(long = "caller-surface")]
    pub caller_surface: Option<String>,

    /// Optional caller conversation/emitter ID (default: local-cli-emitter).
    #[arg(long = "caller-id", default_value = "local-cli-emitter")]
    pub caller_id: String,

    /// Explicit core HTTP MCP URL (overrides auto-discovery).
    #[arg(long)]
    pub url: Option<String>,

    /// Explicit Bearer token (overrides auto-discovery; NEVER echoed to logs).
    #[arg(long)]
    pub token: Option<String>,

    /// Explicit active-service.endpoint.json path.
    #[arg(long = "endpoint-file")]
    pub endpoint_file: Option<PathBuf>,

    /// Explicit active-service.config.json path.
    #[arg(long = "config-file")]
    pub config_file: Option<PathBuf>,

    /// Preferred principal ID when reading token from config (default: authorized-antigravity-host).
    #[arg(long = "principal-id")]
    pub principal_id: Option<String>,

    /// Request timeout in milliseconds (default: 10000).
    #[arg(long = "timeout-ms", default_value_t = 10_000)]
    pub timeout_ms: u64,
}

struct DiscoveredEndpoint {
    url: String,
    token: String,
    machine_id: String,
    caller_host: String,
    caller_surface: String,
}

fn read_json_file(path: &Path) -> Option<Value> {
    let raw = fs::read_to_string(path).ok()?;
    serde_json::from_str(raw.trim_start_matches('\u{feff}')).ok()
}

fn host_from_principal_id(id: &str) -> Option<&'static str> {
    match id {
        "authorized-antigravity-host" => Some("antigravity"),
        "authorized-codex-host" => Some("codex"),
        "authorized-windsurf-host" => Some("windsurf"),
        _ => None,
    }
}

fn pick_token_from_config(
    cfg: &Value,
    preferred_principal: Option<&str>,
    preferred_host: Option<&str>,
) -> Option<(String, String, String, String)> {
    let machine_id = cfg
        .get("local_machine_id")
        .and_then(Value::as_str)
        .unwrap_or("development")
        .to_string();
    let principals = cfg.get("principals").and_then(Value::as_array)?;
    let mut candidates: Vec<&str> = Vec::new();
    let trimmed_principal = preferred_principal.map(str::trim).filter(|s| !s.is_empty());
    let trimmed_host = preferred_host.map(str::trim).filter(|s| !s.is_empty());
    if let Some(p) = trimmed_principal {
        candidates.push(p);
    } else if let Some(h) = trimmed_host {
        match h {
            "codex" => candidates.push("authorized-codex-host"),
            "windsurf" => candidates.push("authorized-windsurf-host"),
            "antigravity" => candidates.push("authorized-antigravity-host"),
            _ => {}
        }
    } else {
        candidates.extend_from_slice(&[
            "authorized-antigravity-host",
            "authorized-codex-host",
            "authorized-windsurf-host",
        ]);
    }
    let extract = |p: &Value| -> Option<(String, String, String, String)> {
        let tok = p.get("token").and_then(Value::as_str).filter(|t| !t.is_empty())?;
        let host = p
            .pointer("/caller_scope/host")
            .or_else(|| p.pointer("/identity/host"))
            .and_then(Value::as_str)
            .or_else(|| p.get("id").and_then(Value::as_str).and_then(host_from_principal_id))
            .unwrap_or("antigravity")
            .to_string();
        if let Some(wanted) = trimmed_host {
            if host != wanted {
                return None;
            }
        }
        let surface = p
            .pointer("/caller_scope/surface")
            .or_else(|| p.pointer("/identity/surface"))
            .and_then(Value::as_str)
            .unwrap_or("desktop")
            .to_string();
        Some((tok.to_string(), machine_id.clone(), host, surface))
    };
    for wanted in candidates {
        if let Some(p) = principals
            .iter()
            .find(|p| p.get("id").and_then(Value::as_str) == Some(wanted))
        {
            if let Some(found) = extract(p) {
                return Some(found);
            }
        }
    }
    if trimmed_principal.is_some() {
        return None;
    }
    // When caller explicitly requested a host (`--caller-host`), match ONLY principals for that host
    // so we never borrow another host's token to claim an unrelated caller.host.
    if let Some(h) = trimmed_host {
        for p in principals {
            let p_host = p
                .pointer("/caller_scope/host")
                .or_else(|| p.pointer("/identity/host"))
                .and_then(Value::as_str);
            if p.pointer("/identity/conversation_id").and_then(Value::as_str) == Some("*")
                && p_host == Some(h)
            {
                if let Some(found) = extract(p) {
                    return Some(found);
                }
            }
        }
        return None;
    }
    for p in principals {
        if p.pointer("/identity/conversation_id").and_then(Value::as_str) == Some("*") {
            if let Some(found) = extract(p) {
                return Some(found);
            }
        }
    }
    None
}

struct RegistryCandidate {
    endpoint_file: PathBuf,
    token: Option<String>,
    machine_id: Option<String>,
    caller_host: Option<String>,
    caller_surface: Option<String>,
}

fn push_registry_candidates(reg_path: &Path, out: &mut Vec<RegistryCandidate>) {
    let Some(reg) = read_json_file(reg_path) else {
        return;
    };
    let Some(conns) = reg.get("connections").and_then(Value::as_array) else {
        return;
    };
    for c in conns {
        // Real production registries store `connections[].connection_file` pointing to a second
        // JSON holding `endpoint_file`, `token`, and `caller_scope`; also support inline `endpoint_file`.
        let conn_doc = c
            .get("connection_file")
            .and_then(Value::as_str)
            .and_then(|p| read_json_file(Path::new(p)));
        let ep_str = c
            .get("endpoint_file")
            .and_then(Value::as_str)
            .or_else(|| conn_doc.as_ref().and_then(|d| d.get("endpoint_file").and_then(Value::as_str)));
        let Some(ep) = ep_str else {
            continue;
        };
        let token = conn_doc
            .as_ref()
            .and_then(|d| d.get("token").and_then(Value::as_str))
            .filter(|t| !t.is_empty())
            .map(str::to_string);
        let scope = conn_doc
            .as_ref()
            .and_then(|d| d.get("caller_scope"))
            .or_else(|| c.get("caller_scope"));
        let machine_id = scope
            .and_then(|s| s.get("machine_id").and_then(Value::as_str))
            .map(str::to_string);
        let caller_host = scope
            .and_then(|s| s.get("host").and_then(Value::as_str))
            .map(str::to_string);
        let caller_surface = scope
            .and_then(|s| s.get("surface").and_then(Value::as_str))
            .map(str::to_string);
        out.push(RegistryCandidate {
            endpoint_file: PathBuf::from(ep),
            token,
            machine_id,
            caller_host,
            caller_surface,
        });
    }
}

fn scan_workstate_endpoints(base: &Path, out: &mut Vec<RegistryCandidate>) {
    let Ok(entries) = fs::read_dir(base) else {
        return;
    };
    let mut push_ep = |p: PathBuf| {
        out.push(RegistryCandidate {
            endpoint_file: p,
            token: None,
            machine_id: None,
            caller_host: None,
            caller_surface: None,
        });
    };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().to_ascii_lowercase();
        if !name.starts_with("communication-core") {
            continue;
        }
        let dir = entry.path();
        if !dir.is_dir() {
            continue;
        }
        let direct = dir.join("active-service.endpoint.json");
        if direct.is_file() {
            push_ep(direct);
        }
        if let Ok(sub_entries) = fs::read_dir(&dir) {
            for sub in sub_entries.flatten() {
                let sp = sub.path();
                if sp.is_dir() {
                    let nested = sp.join("active-service.endpoint.json");
                    if nested.is_file() {
                        push_ep(nested);
                    }
                }
            }
        }
    }
}

fn candidate_endpoints() -> Vec<RegistryCandidate> {
    let mut out = Vec::new();
    if let Ok(reg_path) = std::env::var("COMMUNICATION_CORE_FACADE_REGISTRY") {
        push_registry_candidates(Path::new(reg_path.trim()), &mut out);
    }
    if let Some(home) = std::env::var_os("USERPROFILE").or_else(|| std::env::var_os("HOME")) {
        let h = PathBuf::from(home);
        // Probe MCP client config to auto-discover registered facade registries (portable across machines).
        if let Some(ag_cfg) = read_json_file(&h.join(".gemini").join("config").join("mcp_config.json")) {
            if let Some(cc) = ag_cfg.pointer("/mcpServers/communication-core") {
                if let Some(reg) = cc.pointer("/env/COMMUNICATION_CORE_FACADE_REGISTRY").and_then(Value::as_str) {
                    push_registry_candidates(Path::new(reg), &mut out);
                }
                if let Some(args) = cc.get("args").and_then(Value::as_array) {
                    let mut iter = args.iter().filter_map(Value::as_str);
                    while let Some(arg) = iter.next() {
                        if arg == "--expect-registry" {
                            if let Some(reg) = iter.next() {
                                push_registry_candidates(Path::new(reg), &mut out);
                            }
                        }
                    }
                }
            }
        }
        // Generic scan of standard workstate directories (zero hardcoded instance IDs).
        scan_workstate_endpoints(&h.join(".codex").join("workstate"), &mut out);
        scan_workstate_endpoints(&h.join(".gemini").join("workstate"), &mut out);
        for reg_cand in [
            h.join(".gemini").join("config").join("communication-core-facade-registry.json"),
            h.join(".gemini").join("workstate").join("communication-core-agy").join("facade-registry.json"),
        ] {
            push_registry_candidates(&reg_cand, &mut out);
        }
    }
    out
}

enum DiscoverError {
    Config(String),
    Runtime(String),
}

fn non_empty_env(name: &str) -> Option<String> {
    std::env::var(name)
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

fn resolve_explicit_endpoint_file(
    ep_path: &Path,
    token_override: Option<String>,
    config_override: Option<PathBuf>,
    args: &EmitArgs,
    wanted_host: Option<&str>,
) -> Result<DiscoveredEndpoint, DiscoverError> {
    let ep = read_json_file(ep_path).ok_or_else(|| {
        DiscoverError::Runtime(format!(
            "显式指定的端点文件不可读或不是有效 JSON: {}",
            ep_path.display()
        ))
    })?;
    let state = ep.get("state").and_then(Value::as_str).unwrap_or("");
    if state != "listening" {
        return Err(DiscoverError::Runtime(format!(
            "显式指定的端点未处于 listening 状态 (state={state})，拒绝回退至其它实例"
        )));
    }
    let url = ep
        .get("url")
        .and_then(Value::as_str)
        .map(str::to_string)
        .ok_or_else(|| DiscoverError::Runtime("显式指定的端点文件缺少 url 字段".to_string()))?;
    if !is_loopback_url(&url) {
        return Err(DiscoverError::Config(
            "显式指定的端点 url 不是本机回环 http:// 地址".to_string(),
        ));
    }
    if let Some(tok) = token_override {
        return Ok(DiscoveredEndpoint {
            url,
            token: tok,
            machine_id: args
                .machine_id
                .clone()
                .unwrap_or_else(|| "development".to_string()),
            caller_host: args
                .caller_host
                .clone()
                .unwrap_or_else(|| "antigravity".to_string()),
            caller_surface: args
                .caller_surface
                .clone()
                .unwrap_or_else(|| "desktop".to_string()),
        });
    }
    let cfg_path = config_override
        .or_else(|| ep.get("config_path").and_then(Value::as_str).map(PathBuf::from))
        .ok_or_else(|| {
            DiscoverError::Runtime(
                "显式指定的端点文件缺少配对 config_path，且未提供配对 --token / --config-file"
                    .to_string(),
            )
        })?;
    let cfg = read_json_file(&cfg_path)
        .ok_or_else(|| DiscoverError::Runtime("无法读取显式端点配对的配置文件".to_string()))?;
    let (tok, mid, host, surf) =
        pick_token_from_config(&cfg, args.principal_id.as_deref(), wanted_host).ok_or_else(
            || {
                DiscoverError::Runtime(
                    "显式端点配对配置文件中未找到匹配的访问凭证，拒绝混用其它实例凭据"
                        .to_string(),
                )
            },
        )?;
    Ok(DiscoveredEndpoint {
        url,
        token: tok,
        machine_id: args.machine_id.clone().unwrap_or(mid),
        caller_host: host,
        caller_surface: args.caller_surface.clone().unwrap_or(surf),
    })
}

fn discover_endpoint(args: &EmitArgs) -> Result<DiscoveredEndpoint, DiscoverError> {
    let cli_url = args
        .url
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let cli_token = args
        .token
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let cli_endpoint_file = args.endpoint_file.clone();
    let cli_config_file = args.config_file.clone();
    let wanted_host = args
        .caller_host
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());

    // Reject conflicting explicit CLI endpoint selectors immediately.
    if cli_url.is_some() && cli_endpoint_file.is_some() {
        return Err(DiscoverError::Config(
            "不能同时传入 --url 与 --endpoint-file，请只保留一种显式端点参数".to_string(),
        ));
    }

    // Layer 1A: Explicit CLI `--url` — STRICTLY ignores parent env URL/TOKEN/CONFIG/REGISTRY so
    // an ambient parent environment pointing at another instance can never leak credentials across.
    if let Some(url) = cli_url {
        if !is_loopback_url(&url) {
            return Err(DiscoverError::Config(
                "仅允许向本机回环 http:// 地址发送事件".to_string(),
            ));
        }
        let Some(token) = cli_token else {
            return Err(DiscoverError::Config(
                "命令行传入 --url 时必须同时通过命令行 --token 传入配对凭据，禁止混用环境变量或其它实例凭据"
                    .to_string(),
            ));
        };
        return Ok(DiscoveredEndpoint {
            url,
            token,
            machine_id: args
                .machine_id
                .clone()
                .unwrap_or_else(|| "development".to_string()),
            caller_host: args
                .caller_host
                .clone()
                .unwrap_or_else(|| "antigravity".to_string()),
            caller_surface: args
                .caller_surface
                .clone()
                .unwrap_or_else(|| "desktop".to_string()),
        });
    }

    // Layer 1B: Explicit CLI `--endpoint-file` — STRICTLY ignores parent env URL/TOKEN/CONFIG/REGISTRY!
    // Only CLI `--token`, CLI `--config-file`, or this endpoint file's own `config_path` may supply credentials.
    if let Some(ep_path) = cli_endpoint_file {
        return resolve_explicit_endpoint_file(
            &ep_path,
            cli_token,
            cli_config_file,
            args,
            wanted_host,
        );
    }

    // Layer 2: Environment-specified endpoint (only when no CLI `--url` or `--endpoint-file` was given).
    let env_url = non_empty_env("COMMUNICATION_CORE_URL");
    let env_token = non_empty_env("COMMUNICATION_CORE_TOKEN");
    let env_endpoint_file = non_empty_env("COMMUNICATION_CORE_ENDPOINT_FILE").map(PathBuf::from);
    let env_config_file = non_empty_env("COMMUNICATION_CORE_CONFIG_PATH").map(PathBuf::from);

    if env_url.is_some() && env_endpoint_file.is_some() {
        return Err(DiscoverError::Config(
            "环境变量 COMMUNICATION_CORE_URL 与 COMMUNICATION_CORE_ENDPOINT_FILE 不能同时设置"
                .to_string(),
        ));
    }
    if let Some(url) = env_url {
        if !is_loopback_url(&url) {
            return Err(DiscoverError::Config(
                "仅允许向本机回环 http:// 地址发送事件".to_string(),
            ));
        }
        let Some(token) = cli_token.or(env_token) else {
            return Err(DiscoverError::Config(
                "设置 COMMUNICATION_CORE_URL 时必须同时提供配对的 COMMUNICATION_CORE_TOKEN（或 --token）"
                    .to_string(),
            ));
        };
        return Ok(DiscoveredEndpoint {
            url,
            token,
            machine_id: args
                .machine_id
                .clone()
                .unwrap_or_else(|| "development".to_string()),
            caller_host: args
                .caller_host
                .clone()
                .unwrap_or_else(|| "antigravity".to_string()),
            caller_surface: args
                .caller_surface
                .clone()
                .unwrap_or_else(|| "desktop".to_string()),
        });
    }
    if let Some(ep_path) = env_endpoint_file {
        return resolve_explicit_endpoint_file(
            &ep_path,
            cli_token.or(env_token),
            cli_config_file.or(env_config_file),
            args,
            wanted_host,
        );
    }

    // Layer 3: Zero-argument local auto-discovery (only when neither CLI nor env fixed an endpoint).
    let token_override = cli_token.or(env_token);
    let config_override = cli_config_file.or(env_config_file);
    let mut candidates = candidate_endpoints();
    if let Some(wh) = wanted_host {
        candidates.sort_by_key(|c| usize::from(c.caller_host.as_deref() != Some(wh)));
    }

    for cand in candidates {
        let Some(ep) = read_json_file(&cand.endpoint_file) else {
            continue;
        };
        let state = ep.get("state").and_then(Value::as_str).unwrap_or("");
        if state != "listening" {
            continue;
        }
        let Some(url) = ep.get("url").and_then(Value::as_str).map(str::to_string) else {
            continue;
        };
        if !is_loopback_url(&url) {
            continue;
        }
        if let Some(tok) = token_override.clone() {
            return Ok(DiscoveredEndpoint {
                url,
                token: tok,
                machine_id: args
                    .machine_id
                    .clone()
                    .or(cand.machine_id)
                    .unwrap_or_else(|| "development".to_string()),
                caller_host: args
                    .caller_host
                    .clone()
                    .or(cand.caller_host)
                    .unwrap_or_else(|| "antigravity".to_string()),
                caller_surface: args
                    .caller_surface
                    .clone()
                    .or(cand.caller_surface)
                    .unwrap_or_else(|| "desktop".to_string()),
            });
        }
        if config_override.is_none() && args.principal_id.is_none() {
            let host_matches = wanted_host.is_none() || cand.caller_host.as_deref() == wanted_host;
            if host_matches {
                if let Some(tok) = cand.token.clone() {
                    return Ok(DiscoveredEndpoint {
                        url,
                        token: tok,
                        machine_id: args
                            .machine_id
                            .clone()
                            .or(cand.machine_id)
                            .unwrap_or_else(|| "development".to_string()),
                        caller_host: args
                            .caller_host
                            .clone()
                            .or(cand.caller_host)
                            .unwrap_or_else(|| "antigravity".to_string()),
                        caller_surface: args
                            .caller_surface
                            .clone()
                            .or(cand.caller_surface)
                            .unwrap_or_else(|| "desktop".to_string()),
                    });
                }
            }
        }
        let cfg_path = config_override
            .clone()
            .or_else(|| ep.get("config_path").and_then(Value::as_str).map(PathBuf::from));
        if let Some(cp) = cfg_path {
            if let Some(cfg) = read_json_file(&cp) {
                if let Some((tok, mid, host, surf)) =
                    pick_token_from_config(&cfg, args.principal_id.as_deref(), wanted_host)
                {
                    return Ok(DiscoveredEndpoint {
                        url,
                        token: tok,
                        machine_id: args.machine_id.clone().unwrap_or(mid),
                        caller_host: host,
                        caller_surface: args.caller_surface.clone().unwrap_or(surf),
                    });
                }
            }
        }
    }

    Err(DiscoverError::Runtime(
        "未能自动发现运行中的本机交流核心端点与凭证；请确认核心已启动，或传入 --endpoint-file / --url + --token"
            .to_string(),
    ))
}

fn is_loopback_url(raw: &str) -> bool {
    url::Url::parse(raw).ok().is_some_and(|u| {
        u.scheme() == "http"
            && matches!(
                u.host_str().map(str::to_ascii_lowercase).as_deref(),
                Some("127.0.0.1" | "localhost" | "::1" | "[::1]")
            )
    })
}

fn parse_any_json_or_sse(bytes: &[u8]) -> Option<Value> {
    if let Ok(v) = serde_json::from_slice::<Value>(bytes) {
        return Some(v);
    }
    let text = std::str::from_utf8(bytes).ok()?;
    let mut last_json: Option<Value> = None;
    for line in text.lines() {
        let trimmed = line.trim();
        if let Some(data) = trimmed.strip_prefix("data:") {
            if let Ok(v) = serde_json::from_str::<Value>(data.trim()) {
                last_json = Some(v);
            }
        }
    }
    last_json
}

fn parse_json_or_sse_response_for_id(bytes: &[u8], expected_id: &str) -> Option<Value> {
    if let Ok(v) = serde_json::from_slice::<Value>(bytes) {
        return (v.get("id").and_then(Value::as_str) == Some(expected_id)).then_some(v);
    }
    let text = std::str::from_utf8(bytes).ok()?;
    for line in text.lines() {
        let trimmed = line.trim();
        if let Some(data) = trimmed.strip_prefix("data:") {
            if let Ok(v) = serde_json::from_str::<Value>(data.trim()) {
                if v.get("id").and_then(Value::as_str) == Some(expected_id) {
                    return Some(v);
                }
            }
        }
    }
    None
}

pub async fn run(args: EmitArgs) -> i32 {
    if args.topic.trim().is_empty() {
        eprintln!("comm-core emit: --topic 不能为空");
        return 2;
    }
    if args.hop_count < 0 {
        eprintln!("comm-core emit: --hop-count 不能为负数");
        return 2;
    }
    if args.payload.is_some() && args.payload_file.is_some() {
        eprintln!("comm-core emit: --payload 与 --payload-file 不能同时传入");
        return 2;
    }
    let payload: Value = if let Some(ref pf) = args.payload_file {
        match fs::metadata(pf) {
            Ok(meta) if meta.len() > 16 * 1024 => {
                eprintln!("comm-core emit: --payload-file 超过 16 KiB 上限");
                return 2;
            }
            Err(e) => {
                eprintln!("comm-core emit: 读取 --payload-file 失败: {e}");
                return 2;
            }
            Ok(_) => {}
        }
        match fs::read_to_string(pf) {
            Ok(raw) => match serde_json::from_str::<Value>(raw.trim_start_matches('\u{feff}')) {
                Ok(v) if v.is_object() => v,
                Ok(_) => {
                    eprintln!("comm-core emit: --payload-file 内容必须是 JSON 对象");
                    return 2;
                }
                Err(e) => {
                    eprintln!("comm-core emit: 解析 --payload-file JSON 失败: {e}");
                    return 2;
                }
            },
            Err(e) => {
                eprintln!("comm-core emit: 读取 --payload-file 失败: {e}");
                return 2;
            }
        }
    } else if let Some(ref raw) = args.payload {
        if raw.len() > 16 * 1024 {
            eprintln!("comm-core emit: --payload 超过 16 KiB 上限");
            return 2;
        }
        match serde_json::from_str::<Value>(raw) {
            Ok(v) if v.is_object() => v,
            Ok(_) => {
                eprintln!("comm-core emit: --payload 必须是 JSON 对象");
                return 2;
            }
            Err(e) => {
                eprintln!("comm-core emit: 解析 --payload JSON 失败: {e}");
                return 2;
            }
        }
    } else {
        json!({})
    };

    if let Some(ref u) = args.url {
        if !is_loopback_url(u) {
            eprintln!("comm-core emit: 仅允许向本机回环 http:// 地址发送事件");
            return 2;
        }
    }
    let discovered = match discover_endpoint(&args) {
        Ok(d) => d,
        Err(DiscoverError::Config(msg)) => {
            eprintln!("comm-core emit: {msg}");
            return 2;
        }
        Err(DiscoverError::Runtime(msg)) => {
            eprintln!("comm-core emit: {msg}");
            return 1;
        }
    };
    if !is_loopback_url(&discovered.url) {
        eprintln!("comm-core emit: 仅允许向本机回环 http:// 地址发送事件");
        return 2;
    }

    let title = args
        .title
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| args.topic.trim());

    let mut tool_args = json!({
        "caller": {
            "machine_id": discovered.machine_id,
            "host": discovered.caller_host.trim(),
            "surface": discovered.caller_surface.trim(),
            "conversation_id": args.caller_id.trim(),
        },
        "action": "emit",
        "topic": args.topic.trim(),
        "title": title,
        "summary": args.summary,
        "payload": payload,
        "hop_count": args.hop_count,
    });
    if let Some(eid) = args.event_id.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        tool_args["event_id"] = json!(eid);
    }
    if let Some(tid) = args.trace_id.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        tool_args["trace_id"] = json!(tid);
    }

    let request_id = format!("emit-cli-{}", std::process::id());
    let body = json!({
        "jsonrpc": "2.0",
        "id": request_id,
        "method": "tools/call",
        "params": {
            "name": "communication_events",
            "arguments": tool_args,
        }
    });
    let Ok(body_bytes) = serde_json::to_vec(&body) else {
        eprintln!("comm-core emit: 序列化请求失败");
        return 2;
    };

    let mut connector = HttpConnector::new();
    connector.set_connect_timeout(Some(Duration::from_secs(3)));
    let client = Client::builder(TokioExecutor::new())
        .pool_max_idle_per_host(0)
        .build(connector);

    let req = match Request::builder()
        .method(Method::POST)
        .uri(&discovered.url)
        .header(header::CONTENT_TYPE, "application/json")
        .header(header::ACCEPT, "application/json, text/event-stream")
        .header(header::AUTHORIZATION, format!("Bearer {}", discovered.token))
        .header(header::CONNECTION, "close")
        .body(Full::new(Bytes::from(body_bytes)))
    {
        Ok(r) => r,
        Err(e) => {
            eprintln!("comm-core emit: 构造 HTTP 请求失败: {e}");
            return 2;
        }
    };

    let timeout_dur = Duration::from_millis(args.timeout_ms.clamp(500, 60_000));
    let resp = match tokio::time::timeout(timeout_dur, client.request(req)).await {
        Ok(Ok(r)) => r,
        Ok(Err(e)) => {
            eprintln!("comm-core emit: 连接本机交流核心失败: {e}");
            return 1;
        }
        Err(_) => {
            eprintln!("comm-core emit: 请求本机交流核心超时");
            return 1;
        }
    };

    let status = resp.status().as_u16();
    let collected = match tokio::time::timeout(
        timeout_dur,
        http_body_util::Limited::new(resp.into_body(), 1024 * 1024).collect(),
    )
    .await
    {
        Ok(Ok(c)) => c.to_bytes(),
        _ => {
            eprintln!("comm-core emit: 读取核心响应失败 (HTTP {status})");
            return 1;
        }
    };
    if status < 200 || status >= 300 {
        let msg = parse_any_json_or_sse(&collected)
            .and_then(|v| v.pointer("/error/message").and_then(Value::as_str).map(str::to_string))
            .unwrap_or_else(|| "request rejected".to_string());
        eprintln!("comm-core emit: 核心返回 HTTP {status}: {msg}");
        return 1;
    }
    let Some(parsed) = parse_json_or_sse_response_for_id(&collected, &request_id) else {
        eprintln!("comm-core emit: 核心响应缺少匹配请求 ID ({request_id}) 的 JSON-RPC 结果");
        return 1;
    };
    if parsed.get("error").is_some_and(|e| !e.is_null()) {
        eprintln!(
            "comm-core emit: RPC 错误: {}",
            parsed
                .pointer("/error/message")
                .and_then(Value::as_str)
                .unwrap_or("rpc error")
        );
        return 1;
    }
    let Some(result_obj) = parsed.get("result").and_then(Value::as_object) else {
        eprintln!("comm-core emit: 核心响应缺少有效的 result 对象");
        return 1;
    };
    let result_is_error = result_obj
        .get("isError")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let Some(sc_val) = result_obj.get("structuredContent") else {
        eprintln!("comm-core emit: 核心响应缺少 structuredContent 业务回执");
        return 1;
    };
    let Some(sc) = sc_val.as_object() else {
        eprintln!("comm-core emit: 核心响应的 structuredContent 不是有效对象");
        return 1;
    };
    let is_err = result_is_error
        || sc.get("ok").and_then(Value::as_bool) == Some(false)
        || sc.get("error").is_some_and(|e| !e.is_null());
    println!("{}", serde_json::to_string(sc_val).unwrap_or_else(|_| "{}".to_string()));
    if is_err {
        return 1;
    }
    let has_valid_receipt = sc
        .get("event_id")
        .and_then(Value::as_str)
        .is_some_and(|s| !s.trim().is_empty())
        && sc.get("evaluated_subscriptions").and_then(Value::as_u64).is_some()
        && sc.get("matched_subscriptions").and_then(Value::as_u64).is_some()
        && sc.get("queued_deliveries").and_then(Value::as_u64).is_some();
    if !has_valid_receipt {
        eprintln!(
            "comm-core emit: 核心响应缺少完整 emit 业务回执字段 (event_id / evaluated_subscriptions / matched_subscriptions / queued_deliveries)"
        );
        return 1;
    }
    0
}
