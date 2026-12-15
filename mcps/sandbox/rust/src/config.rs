use std::path::PathBuf;

pub const SERVER_NAME: &str = "sandbox-mcp-server";
pub const SERVER_VERSION: &str = env!("CARGO_PKG_VERSION");

pub const MIN_PROCESS_TREE_MEMORY_MB: u64 = 16;
pub const DEFAULT_PROCESS_TREE_MAX_MEMORY_MB: u64 = 4096;
pub const DEFAULT_TOOL_MEMORY_MB: u64 = 256;
pub const DEFAULT_OUTPUT_ARTIFACT_TTL_MS: u64 = 6 * 60 * 60 * 1000;
pub const DEFAULT_HARD_RESPONSE_BYTES: usize = 1024 * 1024;
pub const DEFAULT_INLINE_ESTIMATED_TOKEN_LIMIT: u64 = 100_000;
pub const DEFAULT_INLINE_COMBINED_LINE_LIMIT: usize = 2_000;
pub const DEFAULT_METADATA_RESERVE_BYTES: usize = 16 * 1024;
pub const DEFAULT_COLD_WORKER_STARTUP_TIMEOUT_MS: u64 = 20_000;
pub const MIN_COLD_WORKER_STARTUP_TIMEOUT_MS: u64 = 5_000;
pub const MAX_COLD_WORKER_STARTUP_TIMEOUT_MS: u64 = 60_000;

#[derive(Debug, Clone)]
pub struct SandboxConfig {
    pub data_root: PathBuf,
    pub temp_dir: PathBuf,
    pub output_artifact_root: PathBuf,
    pub launches_dir: PathBuf,
    pub bg_tasks_dir: PathBuf,
    pub council_tasks_dir: PathBuf,
    #[allow(dead_code)]
    pub council_artifacts_dir: PathBuf,
    pub sandbox_root: PathBuf,
    pub process_tree_max_memory_mb: u64,
    pub output_artifact_ttl_ms: u64,
    pub hard_response_bytes: usize,
    pub cold_worker_idle_secs: u64,
    pub cold_worker_startup_timeout_ms: u64,
    pub cold_worker_node_cmd: String,
    pub cold_worker_entry: PathBuf,
    #[allow(dead_code)]
    pub enable_duplicate_retirement: bool,
}

impl SandboxConfig {
    pub fn from_env() -> Self {
        let home = std::env::var_os("USERPROFILE")
            .or_else(|| std::env::var_os("HOME"))
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from("."));

        let sandbox_root = std::env::var_os("SANDBOX_MCP_ROOT")
            .map(PathBuf::from)
            .unwrap_or_else(|| {
                std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."))
            });

        let data_root = std::env::var_os("SANDBOX_DATA_ROOT")
            .map(PathBuf::from)
            .unwrap_or_else(|| {
                if let Some(tk) = std::env::var_os("CODEX_TOOLKIT_DATA_ROOT") {
                    PathBuf::from(tk).join("sandbox-data")
                } else {
                    home.join(".codex-toolkit").join("sandbox-data")
                }
            });

        let process_tree_max_memory_mb = read_env_u64(
            "SANDBOX_PROCESS_TREE_MAX_MEMORY_MB",
            DEFAULT_PROCESS_TREE_MAX_MEMORY_MB,
            MIN_PROCESS_TREE_MEMORY_MB,
            65536,
        );

        let output_artifact_ttl_ms = read_env_u64(
            "SANDBOX_OUTPUT_ARTIFACT_TTL_MS",
            DEFAULT_OUTPUT_ARTIFACT_TTL_MS,
            60_000,
            7 * 24 * 60 * 60 * 1000,
        );

        let hard_response_bytes = read_env_u64(
            "SANDBOX_OUTPUT_HARD_RESPONSE_BYTES",
            DEFAULT_HARD_RESPONSE_BYTES as u64,
            64 * 1024,
            16 * 1024 * 1024,
        ) as usize;

        let cold_worker_idle_secs = read_env_u64("SANDBOX_COLD_WORKER_IDLE_SECS", 180, 15, 3600);

        let cold_worker_startup_timeout_ms = read_env_u64(
            "SANDBOX_COLD_WORKER_STARTUP_TIMEOUT_MS",
            DEFAULT_COLD_WORKER_STARTUP_TIMEOUT_MS,
            MIN_COLD_WORKER_STARTUP_TIMEOUT_MS,
            MAX_COLD_WORKER_STARTUP_TIMEOUT_MS,
        );

        let cold_worker_node_cmd = std::env::var("SANDBOX_COLD_NODE_CMD")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| detect_node_binary(&home));

        let cold_worker_entry = std::env::var_os("SANDBOX_COLD_WORKER_ENTRY")
            .map(PathBuf::from)
            .unwrap_or_else(|| resolve_cold_worker_entry(&sandbox_root));

        let enable_duplicate_retirement = std::env::var("SANDBOX_ENABLE_DUPLICATE_RETIREMENT")
            .map(|v| v.trim() != "0" && v.trim().to_lowercase() != "false")
            .unwrap_or(true);

        let council_tasks_dir = std::env::var_os("SANDBOX_COUNCIL_TASK_ROOT")
            .filter(|v| !v.is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| data_root.join("temp").join("council-tasks"));

        Self {
            temp_dir: data_root.join("temp"),
            output_artifact_root: data_root.join("output-artifacts"),
            launches_dir: data_root.join("launches"),
            bg_tasks_dir: data_root.join("bg-tasks"),
            council_tasks_dir,
            council_artifacts_dir: data_root.join("council-artifacts"),
            data_root,
            sandbox_root,
            process_tree_max_memory_mb,
            output_artifact_ttl_ms,
            hard_response_bytes,
            cold_worker_idle_secs,
            cold_worker_startup_timeout_ms,
            cold_worker_node_cmd,
            cold_worker_entry,
            enable_duplicate_retirement,
        }
    }

    pub fn ensure_dirs(&self) {
        for d in [
            &self.data_root,
            &self.temp_dir,
            &self.output_artifact_root,
            &self.launches_dir,
            &self.launches_dir.join("tasks"),
            &self.bg_tasks_dir,
        ] {
            let _ = std::fs::create_dir_all(d);
        }
    }
}

pub fn read_env_u64(key: &str, default: u64, min: u64, max: u64) -> u64 {
    std::env::var(key)
        .ok()
        .and_then(|v| v.trim().parse::<u64>().ok())
        .map(|v| v.clamp(min, max))
        .unwrap_or(default)
}

pub fn read_env_f64(key: &str, default: f64, min: f64, max: f64) -> f64 {
    std::env::var(key)
        .ok()
        .and_then(|v| v.trim().parse::<f64>().ok())
        .filter(|v| v.is_finite())
        .map(|v| v.clamp(min, max))
        .unwrap_or(default)
}

pub fn normalize_owner_id(owner_id: Option<&str>, session_id: Option<&str>) -> String {
    if let Some(s) = owner_id {
        let t = s.trim();
        if !t.is_empty() {
            return t.chars().take(200).collect();
        }
    }
    if let Some(s) = session_id {
        let t = s.trim();
        if !t.is_empty() {
            return t.chars().take(200).collect();
        }
    }
    "global".to_string()
}

fn detect_node_binary(home: &PathBuf) -> String {
    let codex_node = home
        .join(".cache")
        .join("codex-runtimes")
        .join("codex-primary-runtime")
        .join("dependencies")
        .join("node")
        .join("bin")
        .join("node.exe");
    if codex_node.is_file() {
        return codex_node.to_string_lossy().to_string();
    }
    "node".to_string()
}

fn resolve_cold_worker_entry(sandbox_root: &PathBuf) -> PathBuf {
    if let Ok(exe) = std::env::current_exe() {
        // releases/<ver>/bin/sandbox-mcp.exe -> releases/<ver>/dist/cold-worker-entry.js
        if let Some(rel_root) = exe.parent().and_then(|p| p.parent()) {
            let sibling_entry = rel_root.join("dist").join("cold-worker-entry.js");
            if sibling_entry.is_file() {
                return sibling_entry;
            }
        }
    }
    sandbox_root.join("dist").join("cold-worker-entry.js")
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::ffi::OsString;
    use std::sync::Mutex;

    static ENV_LOCK: Mutex<()> = Mutex::new(());

    struct EnvVarGuard {
        key: &'static str,
        previous: Option<OsString>,
    }

    impl EnvVarGuard {
        fn set(key: &'static str, value: Option<&str>) -> Self {
            let previous = std::env::var_os(key);
            match value {
                Some(v) => std::env::set_var(key, v),
                None => std::env::remove_var(key),
            }
            Self { key, previous }
        }
    }

    impl Drop for EnvVarGuard {
        fn drop(&mut self) {
            match &self.previous {
                Some(v) => std::env::set_var(self.key, v),
                None => std::env::remove_var(self.key),
            }
        }
    }

    #[test]
    fn cold_worker_startup_timeout_reads_env_and_clamps() {
        let _lock = ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        const KEY: &str = "SANDBOX_COLD_WORKER_STARTUP_TIMEOUT_MS";

        {
            let _g = EnvVarGuard::set(KEY, None);
            assert_eq!(
                SandboxConfig::from_env().cold_worker_startup_timeout_ms,
                DEFAULT_COLD_WORKER_STARTUP_TIMEOUT_MS
            );
        }
        {
            let _g = EnvVarGuard::set(KEY, Some("1000"));
            assert_eq!(
                SandboxConfig::from_env().cold_worker_startup_timeout_ms,
                MIN_COLD_WORKER_STARTUP_TIMEOUT_MS
            );
        }
        {
            let _g = EnvVarGuard::set(KEY, Some("0"));
            assert_eq!(
                SandboxConfig::from_env().cold_worker_startup_timeout_ms,
                MIN_COLD_WORKER_STARTUP_TIMEOUT_MS
            );
        }
        {
            let _g = EnvVarGuard::set(KEY, Some("120000"));
            assert_eq!(
                SandboxConfig::from_env().cold_worker_startup_timeout_ms,
                MAX_COLD_WORKER_STARTUP_TIMEOUT_MS
            );
        }
        {
            let _g = EnvVarGuard::set(KEY, Some(" 32500 "));
            assert_eq!(
                SandboxConfig::from_env().cold_worker_startup_timeout_ms,
                32_500
            );
        }
        {
            let _g = EnvVarGuard::set(KEY, Some("not-a-number"));
            assert_eq!(
                SandboxConfig::from_env().cold_worker_startup_timeout_ms,
                DEFAULT_COLD_WORKER_STARTUP_TIMEOUT_MS
            );
        }
        {
            let _g = EnvVarGuard::set(KEY, Some(""));
            assert_eq!(
                SandboxConfig::from_env().cold_worker_startup_timeout_ms,
                DEFAULT_COLD_WORKER_STARTUP_TIMEOUT_MS
            );
        }
    }
}
