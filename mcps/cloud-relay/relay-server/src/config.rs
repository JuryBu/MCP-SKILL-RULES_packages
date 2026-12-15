use std::collections::BTreeSet;
use std::env;
use std::fs;
use std::net::{IpAddr, SocketAddr};
use std::path::PathBuf;

use crate::protocol::EndpointDescriptor;

#[derive(Clone, Debug)]
pub struct ServerConfig {
    pub listen: SocketAddr,
    pub data_dir: PathBuf,
    pub node_id: String,
    pub cluster_secret: String,
    pub public_endpoints: Vec<EndpointDescriptor>,
    pub ttl_days: u64,
    pub max_disk_mb: u64,
    pub print_fingerprint: bool,
    pub priority: u32,
    pub worker_threads: usize,
    pub gc_interval_secs: u64,
    pub owner_ed25519_pk: Option<String>,
    pub social_retention_days: u64,
    pub social_max_disk_mb: u64,
    pub mixed_rooms_enabled: bool,
    pub domain_root_pk: Option<String>,
    pub disable_v1_admin_write: bool,
    pub tenant_default_quota_mb: u64,
    pub guest_pool_quota_mb: u64,
    pub v2_idle_timeout_ms: u64,
}

impl Default for ServerConfig {
    fn default() -> Self {
        Self {
            listen: "127.0.0.1:19443".parse().expect("valid default listen addr"),
            data_dir: PathBuf::from("./data"),
            node_id: "cloud-node-1".to_string(),
            cluster_secret: String::new(),
            public_endpoints: Vec::new(),
            ttl_days: 7,
            max_disk_mb: 2048,
            print_fingerprint: false,
            priority: 100,
            worker_threads: 2,
            gc_interval_secs: 60,
            owner_ed25519_pk: None,
            social_retention_days: 14,
            social_max_disk_mb: 512,
            mixed_rooms_enabled: false,
            domain_root_pk: None,
            disable_v1_admin_write: false,
            tenant_default_quota_mb: 256,
            guest_pool_quota_mb: 512,
            v2_idle_timeout_ms: 180_000,
        }
    }
}

impl ServerConfig {
    pub fn parse_args<I, S>(args: I) -> Result<Self, String>
    where
        I: IntoIterator<Item = S>,
        S: Into<String>,
    {
        let mut cfg = Self::default();
        let mut secret_file: Option<PathBuf> = None;
        let raw: Vec<String> = args.into_iter().map(Into::into).collect();
        let mut i = 1; // skip argv[0]

        while i < raw.len() {
            let arg = raw[i].as_str();
            match arg {
                "-h" | "--help" => {
                    return Err(Self::usage());
                }
                "--version" => {
                    return Err(format!("cat-relay-server {}", env!("CARGO_PKG_VERSION")));
                }
                "--print-fingerprint" => {
                    cfg.print_fingerprint = true;
                }
                "--listen" => {
                    i += 1;
                    let val = raw.get(i).ok_or("--listen requires a value")?;
                    cfg.listen = val
                        .parse::<SocketAddr>()
                        .map_err(|e| format!("invalid --listen '{val}': {e}"))?;
                }
                "--data-dir" => {
                    i += 1;
                    let val = raw.get(i).ok_or("--data-dir requires a value")?;
                    cfg.data_dir = PathBuf::from(val);
                }
                "--node-id" => {
                    i += 1;
                    let val = raw.get(i).ok_or("--node-id requires a value")?;
                    if val.trim().is_empty() {
                        return Err("--node-id cannot be empty".to_string());
                    }
                    cfg.node_id = val.trim().to_string();
                }
                "--cluster-secret" => {
                    i += 1;
                    let val = raw.get(i).ok_or("--cluster-secret requires a value")?;
                    cfg.cluster_secret = val.trim().to_string();
                }
                "--cluster-secret-file" => {
                    i += 1;
                    let val = raw.get(i).ok_or("--cluster-secret-file requires a value")?;
                    secret_file = Some(PathBuf::from(val));
                }
                "--public-endpoint" => {
                    i += 1;
                    let val = raw.get(i).ok_or("--public-endpoint requires a value")?;
                    cfg.public_endpoints.push(parse_public_endpoint(val)?);
                }
                "--ttl-days" => {
                    i += 1;
                    let val = raw.get(i).ok_or("--ttl-days requires a value")?;
                    cfg.ttl_days = val
                        .parse::<u64>()
                        .map_err(|e| format!("invalid --ttl-days '{val}': {e}"))?;
                    if cfg.ttl_days == 0 {
                        return Err("--ttl-days must be >= 1".to_string());
                    }
                }
                "--max-disk-mb" => {
                    i += 1;
                    let val = raw.get(i).ok_or("--max-disk-mb requires a value")?;
                    cfg.max_disk_mb = val
                        .parse::<u64>()
                        .map_err(|e| format!("invalid --max-disk-mb '{val}': {e}"))?;
                    if cfg.max_disk_mb == 0 {
                        return Err("--max-disk-mb must be >= 1".to_string());
                    }
                }
                "--priority" => {
                    i += 1;
                    let val = raw.get(i).ok_or("--priority requires a value")?;
                    cfg.priority = val
                        .parse::<u32>()
                        .map_err(|e| format!("invalid --priority '{val}': {e}"))?;
                }
                "--worker-threads" => {
                    i += 1;
                    let val = raw.get(i).ok_or("--worker-threads requires a value")?;
                    cfg.worker_threads = val
                        .parse::<usize>()
                        .map_err(|e| format!("invalid --worker-threads '{val}': {e}"))?;
                    if cfg.worker_threads == 0 {
                        return Err("--worker-threads must be >= 1".to_string());
                    }
                }
                "--gc-interval-secs" => {
                    i += 1;
                    let val = raw.get(i).ok_or("--gc-interval-secs requires a value")?;
                    cfg.gc_interval_secs = val
                        .parse::<u64>()
                        .map_err(|e| format!("invalid --gc-interval-secs '{val}': {e}"))?;
                    if cfg.gc_interval_secs == 0 {
                        return Err("--gc-interval-secs must be >= 1".to_string());
                    }
                }
                "--owner-ed25519-pk" => {
                    i += 1;
                    let val = raw.get(i).ok_or("--owner-ed25519-pk requires a value")?;
                    let norm = val.trim().to_ascii_lowercase();
                    if norm.len() != 64 || !norm.bytes().all(|b| b.is_ascii_hexdigit()) {
                        return Err(format!(
                            "invalid --owner-ed25519-pk '{val}': must be 64 hex characters (32-byte Ed25519 pubkey)"
                        ));
                    }
                    cfg.owner_ed25519_pk = Some(norm);
                }
                "--social-retention-days" => {
                    i += 1;
                    let val = raw.get(i).ok_or("--social-retention-days requires a value")?;
                    cfg.social_retention_days = val
                        .parse::<u64>()
                        .map_err(|e| format!("invalid --social-retention-days '{val}': {e}"))?
                        .max(1);
                }
                "--social-max-disk-mb" => {
                    i += 1;
                    let val = raw.get(i).ok_or("--social-max-disk-mb requires a value")?;
                    cfg.social_max_disk_mb = val
                        .parse::<u64>()
                        .map_err(|e| format!("invalid --social-max-disk-mb '{val}': {e}"))?
                        .max(64);
                }
                "--mixed-rooms-enabled" => {
                    cfg.mixed_rooms_enabled = true;
                }
                "--domain-root-pk" => {
                    i += 1;
                    let val = raw.get(i).ok_or("--domain-root-pk requires a value")?;
                    let norm = val.trim().to_ascii_lowercase();
                    if norm.len() != 64 || !norm.bytes().all(|b| b.is_ascii_hexdigit()) {
                        return Err(format!(
                            "invalid --domain-root-pk '{val}': must be 64 hex characters (32-byte Ed25519 pubkey)"
                        ));
                    }
                    cfg.domain_root_pk = Some(norm);
                }
                "--disable-v1-admin-write" => {
                    cfg.disable_v1_admin_write = true;
                }
                "--tenant-default-quota-mb" => {
                    i += 1;
                    let val = raw.get(i).ok_or("--tenant-default-quota-mb requires a value")?;
                    cfg.tenant_default_quota_mb = val
                        .parse::<u64>()
                        .map_err(|e| format!("invalid --tenant-default-quota-mb '{val}': {e}"))?
                        .clamp(32, 8192);
                }
                "--guest-pool-quota-mb" => {
                    i += 1;
                    let val = raw.get(i).ok_or("--guest-pool-quota-mb requires a value")?;
                    cfg.guest_pool_quota_mb = val
                        .parse::<u64>()
                        .map_err(|e| format!("invalid --guest-pool-quota-mb '{val}': {e}"))?
                        .max(64);
                }
                "--v2-idle-timeout-secs" => {
                    i += 1;
                    let val = raw.get(i).ok_or("--v2-idle-timeout-secs requires a value")?;
                    let secs = val
                        .parse::<u64>()
                        .map_err(|e| format!("invalid --v2-idle-timeout-secs '{val}': {e}"))?;
                    if secs < 5 {
                        return Err("--v2-idle-timeout-secs must be >= 5".to_string());
                    }
                    cfg.v2_idle_timeout_ms = secs.saturating_mul(1000);
                }
                other => {
                    return Err(format!("unknown argument '{other}'\n{}", Self::usage()));
                }
            }
            i += 1;
        }

        if let Some(path) = secret_file {
            let content = fs::read_to_string(&path)
                .map_err(|e| format!("failed to read --cluster-secret-file '{}': {e}", path.display()))?;
            cfg.cluster_secret = content.trim().to_string();
        } else if cfg.cluster_secret.is_empty() {
            if let Ok(env_secret) = env::var("CAT_RELAY_CLUSTER_SECRET") {
                cfg.cluster_secret = env_secret.trim().to_string();
            }
        }

        if !cfg.print_fingerprint && cfg.cluster_secret.is_empty() {
            return Err(
                "missing cluster secret: pass --cluster-secret, --cluster-secret-file, or CAT_RELAY_CLUSTER_SECRET"
                    .to_string(),
            );
        }

        Ok(cfg)
    }

    pub fn usage() -> String {
        [
            "Usage: cat-relay-server [OPTIONS]",
            "  --listen <ip:port>                     Bind address (default: 127.0.0.1:19443)",
            "  --data-dir <dir>                       Persistent data directory (default: ./data)",
            "  --node-id <id>                         Node identifier (default: cloud-node-1)",
            "  --cluster-secret <secret>              Shared cluster HMAC/AEAD secret",
            "  --cluster-secret-file <path>           Read cluster secret from file",
            "  --public-endpoint <host:port[:high_bw]> Public endpoint (repeatable)",
            "  --ttl-days <days>                      Message retention days (default: 7)",
            "  --max-disk-mb <mb>                     Max disk usage watermark in MiB (default: 2048)",
            "  --priority <num>                       Node routing priority (default: 100)",
            "  --worker-threads <num>                 Tokio worker threads (default: 2)",
            "  --gc-interval-secs <secs>              GC interval in seconds (default: 60)",
            "  --owner-ed25519-pk <hex64>             Bind owner Ed25519 public key anchor for v2 social",
            "  --social-retention-days <days>         Social encrypted envelope retention days (default: 14)",
            "  --social-max-disk-mb <mb>              Global social disk quota in MiB (default: 512)",
            "  --mixed-rooms-enabled                  Enable Phase 2 mixed human+Agent rooms (default: off)",
            "  --domain-root-pk <hex64>               Pre-anchor logical array domain_root_pk for v3",
            "  --disable-v1-admin-write               Disable legacy v1 ADMIN_CONTROL writes (exempts cloud_peer)",
            "  --tenant-default-quota-mb <mb>         Default per-tenant disk quota in MiB (default: 256)",
            "  --guest-pool-quota-mb <mb>             Total guest pool disk quota in MiB (default: 512)",
            "  --v2-idle-timeout-secs <secs>          V2/V3 session read idle timeout in seconds (default: 180)",
            "  --print-fingerprint                    Ensure cert & node key, print JSON fingerprint, and exit",
        ]
        .join("\n")
    }

    pub fn effective_endpoints(&self, actual_listen: SocketAddr) -> Vec<EndpointDescriptor> {
        if !self.public_endpoints.is_empty() {
            return self.public_endpoints.clone();
        }
        let host = match actual_listen.ip() {
            IpAddr::V4(ip) if ip.is_unspecified() => "127.0.0.1".to_string(),
            IpAddr::V6(ip) if ip.is_unspecified() => "::1".to_string(),
            ip => ip.to_string(),
        };
        vec![EndpointDescriptor {
            host,
            port: actual_listen.port(),
            high_bandwidth: false,
            servername: None,
        }]
    }

    pub fn san_hosts(&self) -> Vec<String> {
        let mut set = BTreeSet::new();
        set.insert("127.0.0.1".to_string());
        set.insert("::1".to_string());
        set.insert("localhost".to_string());
        if !self.listen.ip().is_unspecified() {
            set.insert(self.listen.ip().to_string());
        }
        for ep in &self.public_endpoints {
            if !ep.host.is_empty() {
                set.insert(ep.host.clone());
            }
        }
        set.into_iter().collect()
    }
}

pub fn parse_public_endpoint(raw: &str) -> Result<EndpointDescriptor, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("empty --public-endpoint".to_string());
    }

    let (host, rest) = if let Some(after_open) = trimmed.strip_prefix('[') {
        let close_idx = after_open
            .find(']')
            .ok_or_else(|| format!("invalid IPv6 endpoint '{raw}': missing ']'"))?;
        let host = &after_open[..close_idx];
        let tail = after_open[close_idx + 1..]
            .strip_prefix(':')
            .ok_or_else(|| format!("invalid IPv6 endpoint '{raw}': missing ':port'"))?;
        (host.to_string(), tail)
    } else {
        let first_colon = trimmed
            .find(':')
            .ok_or_else(|| format!("invalid endpoint '{raw}': expected host:port[:high_bw]"))?;
        (
            trimmed[..first_colon].to_string(),
            &trimmed[first_colon + 1..],
        )
    };

    if host.is_empty() {
        return Err(format!("invalid endpoint '{raw}': empty host"));
    }

    let mut parts = rest.split(':');
    let port_str = parts
        .next()
        .ok_or_else(|| format!("invalid endpoint '{raw}': missing port"))?;
    let port = port_str
        .parse::<u16>()
        .map_err(|e| format!("invalid port in endpoint '{raw}': {e}"))?;
    if port == 0 {
        return Err(format!("invalid port 0 in endpoint '{raw}'"));
    }

    let high_bandwidth = match parts.next() {
        None => false,
        Some(flag) => match flag.to_ascii_lowercase().as_str() {
            "high_bw" | "high-bw" | "high" | "true" | "1" => true,
            "normal" | "low" | "false" | "0" => false,
            other => {
                return Err(format!(
                    "invalid bandwidth tag '{other}' in endpoint '{raw}' (expected high_bw)"
                ))
            }
        },
    };

    if parts.next().is_some() {
        return Err(format!("too many ':' segments in endpoint '{raw}'"));
    }

    Ok(EndpointDescriptor {
        host,
        port,
        high_bandwidth,
        servername: None,
    })
}

/// Returns current process resident set size (working set) in KiB.
pub fn read_rss_kb() -> u64 {
    #[cfg(target_os = "linux")]
    {
        if let Ok(status) = fs::read_to_string("/proc/self/status") {
            for line in status.lines() {
                if let Some(rest) = line.strip_prefix("VmRSS:") {
                    if let Some(num) = rest.split_whitespace().next() {
                        if let Ok(kb) = num.parse::<u64>() {
                            return kb;
                        }
                    }
                }
            }
        }
        0
    }

    #[cfg(windows)]
    {
        #[repr(C)]
        #[derive(Default)]
        struct ProcessMemoryCounters {
            cb: u32,
            page_fault_count: u32,
            peak_working_set_size: usize,
            working_set_size: usize,
            quota_peak_paged_pool_usage: usize,
            quota_paged_pool_usage: usize,
            quota_peak_non_paged_pool_usage: usize,
            quota_non_paged_pool_usage: usize,
            pagefile_usage: usize,
            peak_pagefile_usage: usize,
        }

        #[link(name = "kernel32")]
        extern "system" {
            fn GetCurrentProcess() -> *mut core::ffi::c_void;
            fn K32GetProcessMemoryInfo(
                process: *mut core::ffi::c_void,
                ppsmem_counters: *mut ProcessMemoryCounters,
                cb: u32,
            ) -> i32;
        }

        let mut counters = ProcessMemoryCounters {
            cb: std::mem::size_of::<ProcessMemoryCounters>() as u32,
            ..Default::default()
        };
        let ok = unsafe {
            K32GetProcessMemoryInfo(
                GetCurrentProcess(),
                &mut counters as *mut ProcessMemoryCounters,
                counters.cb,
            )
        };
        if ok != 0 {
            (counters.working_set_size / 1024) as u64
        } else {
            0
        }
    }

    #[cfg(not(any(target_os = "linux", windows)))]
    {
        0
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_public_endpoints_and_cli() {
        let ep1 = parse_public_endpoint("203.0.113.10:443:high_bw").unwrap();
        assert_eq!(ep1.host, "203.0.113.10");
        assert_eq!(ep1.port, 443);
        assert!(ep1.high_bandwidth);

        let ep2 = parse_public_endpoint("127.0.0.1:19443").unwrap();
        assert_eq!(ep2.host, "127.0.0.1");
        assert_eq!(ep2.port, 19443);
        assert!(!ep2.high_bandwidth);

        let ep3 = parse_public_endpoint("[::1]:8443:high_bw").unwrap();
        assert_eq!(ep3.host, "::1");
        assert_eq!(ep3.port, 8443);
        assert!(ep3.high_bandwidth);

        let cfg = ServerConfig::parse_args([
            "cat-relay-server",
            "--listen",
            "127.0.0.1:29443",
            "--node-id",
            "cloud-sh-1",
            "--cluster-secret",
            "test-secret",
            "--public-endpoint",
            "203.0.113.10:443:high_bw",
            "--ttl-days",
            "5",
            "--max-disk-mb",
            "512",
        ])
        .unwrap();
        assert_eq!(cfg.listen.port(), 29443);
        assert_eq!(cfg.node_id, "cloud-sh-1");
        assert_eq!(cfg.ttl_days, 5);
        assert_eq!(cfg.max_disk_mb, 512);
        assert_eq!(cfg.public_endpoints.len(), 1);
    }
}
