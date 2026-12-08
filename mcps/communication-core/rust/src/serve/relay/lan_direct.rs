use super::lan_cert;
use super::{RelayError, RelayResult};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap};
use std::future::Future;
use std::net::{IpAddr, Ipv4Addr, SocketAddr, SocketAddrV4};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{Mutex as AsyncMutex, Notify, OwnedMutexGuard, OwnedSemaphorePermit, Semaphore};
use tokio::time::{self, Instant};
use tokio_rustls::{TlsAcceptor, TlsStream};
use tokio_util::sync::CancellationToken;

mod cache;
mod handshake;
mod session;

const DEFAULT_LISTEN_PORT: u16 = 19443;
const MAX_UNAUTHENTICATED: usize = 16;
const MAX_ADVERTISED_ADDRESSES: usize = 8;
const AUTH_SKEW_MS: u64 = 300_000;
const MIB: u64 = 1024 * 1024;

pub const LAN_ANNOUNCE_OP: &str = "__cloud_relay_lan_announce";
pub const LAN_TRANSPORT: &str = "lan_direct";

pub struct LanDirectOptions {
    pub local_machine_id: String,
    pub local_peer_id: String,
    pub cluster_secret: String,
    pub staging_dir: PathBuf,
    pub allowed_peers: BTreeMap<String, String>,
    pub bind_addr: SocketAddrV4,
    pub advertised_addrs: Vec<Ipv4Addr>,
    pub allow_loopback: bool,
    pub strict_port: bool,
    pub connect_timeout: Duration,
    pub handshake_timeout: Duration,
    pub idle_timeout: Duration,
    pub heartbeat_interval: Duration,
    pub max_bundle_bytes: u64,
    pub max_cache_bytes: u64,
    pub bundle_ttl: Duration,
    pub announce_max_age: Duration,
    pub evict_protect: Duration,
    pub reconnect_check_interval: Duration,
}

impl LanDirectOptions {
    pub fn new(
        local_machine_id: impl Into<String>,
        local_peer_id: impl Into<String>,
        cluster_secret: impl Into<String>,
        staging_dir: impl Into<PathBuf>,
    ) -> Self {
        Self {
            local_machine_id: local_machine_id.into(),
            local_peer_id: local_peer_id.into(),
            cluster_secret: cluster_secret.into(),
            staging_dir: staging_dir.into(),
            allowed_peers: BTreeMap::new(),
            bind_addr: SocketAddrV4::new(Ipv4Addr::UNSPECIFIED, DEFAULT_LISTEN_PORT),
            advertised_addrs: Vec::new(),
            allow_loopback: false,
            strict_port: false,
            connect_timeout: Duration::from_millis(800),
            handshake_timeout: Duration::from_secs(3),
            idle_timeout: Duration::from_secs(30),
            heartbeat_interval: Duration::from_secs(25),
            max_bundle_bytes: 512 * MIB,
            max_cache_bytes: 1024 * MIB,
            bundle_ttl: Duration::from_secs(7200),
            announce_max_age: Duration::from_secs(3600),
            evict_protect: Duration::from_secs(300),
            reconnect_check_interval: Duration::from_secs(30),
        }
    }

    fn validate(&self) -> RelayResult<()> {
        if !identity_ok(&self.local_machine_id)
            || !identity_ok(&self.local_peer_id)
            || self.cluster_secret.is_empty()
            || self.staging_dir.as_os_str().is_empty()
            || self.allowed_peers.iter().any(|(machine, peer)| {
                !identity_ok(machine) || !identity_ok(peer) || machine == &self.local_machine_id
            })
            || (!self.bind_addr.ip().is_unspecified()
                && !is_private_lan_ipv4(*self.bind_addr.ip(), self.allow_loopback))
            || self.advertised_addrs.iter().any(|address| {
                !is_private_lan_ipv4(*address, self.allow_loopback)
                    || (!self.bind_addr.ip().is_unspecified() && self.bind_addr.ip() != address)
            })
            || self.max_bundle_bytes == 0
            || self.max_bundle_bytes > self.max_cache_bytes
            || self.max_bundle_bytes > ((1_u64 << 53) - 1)
            || self.connect_timeout.is_zero()
            || self.handshake_timeout.is_zero()
            || self.idle_timeout.is_zero()
            || self.bundle_ttl.is_zero()
            || self.announce_max_age.is_zero()
        {
            return Err(lan_error(
                "LAN_CONFIG_INVALID",
                "Invalid LAN direct configuration",
            ));
        }
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LanAnnouncement {
    pub v: u8,
    pub machine_id: String,
    pub peer_id: String,
    pub addrs: Vec<Ipv4Addr>,
    pub port: u16,
    pub cert_sha256: String,
    pub ts_ms: i64,
}

#[derive(Clone, Copy)]
pub struct LanBundlePush<'request> {
    pub target_machine: &'request str,
    pub bundle_id: &'request str,
    pub bundle_path: &'request Path,
    pub bundle_sha256: &'request str,
    pub total_bytes: u64,
    pub ttl_sec: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct LanBundleReceipt {
    pub bundle_id: String,
    pub bundle_sha256: String,
    pub total_bytes: u64,
    pub transport: &'static str,
    pub remote_addr: String,
    pub status: &'static str,
    pub skipped_upload: bool,
    pub duration_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct LanCachedFile {
    pub bundle_id: String,
    pub sha256: String,
    pub bytes: u64,
}

pub fn is_private_lan_ipv4(address: Ipv4Addr, allow_loopback: bool) -> bool {
    let [first, second, _, _] = address.octets();
    (allow_loopback && first == 127)
        || first == 10
        || (first == 172 && (16..=31).contains(&second))
        || (first == 192 && second == 168)
}

fn is_virtual_adapter_name(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    const PATS: &[&str] = &[
        "vmware",
        "vmnet",
        "virtualbox",
        "vbox",
        "hyper-v",
        "vethernet",
        "wsl",
        "docker",
        "tap",
        "tun",
        "catcloud",
        "mihomo",
        "zerotier",
        "tailscale",
        "wireguard",
        "bluetooth",
        "loopback",
        "isatap",
        "teredo",
    ];
    PATS.iter().any(|p| lower.contains(p))
}

fn private_lan_rank(ip: Ipv4Addr) -> u8 {
    match ip.octets() {
        [192, 168, _, _] => 0,
        [10, _, _, _] => 1,
        [172, b, _, _] if (16..=31).contains(&b) => 2,
        _ => 3,
    }
}

/// Automatically enumerate local UP private LAN IPv4 addresses (excluding loopback, APIPA,
/// CGNAT, TUN/VPN/virtual adapters unless no physical LAN NIC exists), matching Node `lan-direct.mjs`.
#[cfg(windows)]
pub fn detect_private_lan_ipv4s() -> Vec<Ipv4Addr> {
    use windows_sys::Win32::Foundation::{ERROR_BUFFER_OVERFLOW, ERROR_SUCCESS};
    use windows_sys::Win32::NetworkManagement::IpHelper::{
        GetAdaptersAddresses, GAA_FLAG_SKIP_ANYCAST, GAA_FLAG_SKIP_DNS_SERVER,
        GAA_FLAG_SKIP_MULTICAST, IP_ADAPTER_ADDRESSES_LH,
    };
    use windows_sys::Win32::NetworkManagement::Ndis::IfOperStatusUp;
    use windows_sys::Win32::Networking::WinSock::{AF_INET, SOCKADDR_IN};

    unsafe fn pwstr_to_string(ptr: *const u16) -> String {
        if ptr.is_null() {
            return String::new();
        }
        let mut len = 0usize;
        while len < 256 && *ptr.add(len) != 0 {
            len += 1;
        }
        String::from_utf16_lossy(std::slice::from_raw_parts(ptr, len))
    }

    let flags = GAA_FLAG_SKIP_ANYCAST | GAA_FLAG_SKIP_MULTICAST | GAA_FLAG_SKIP_DNS_SERVER;
    let mut buf_len: u32 = 32 * 1024;
    let mut buf: Vec<u8> = vec![0u8; buf_len as usize];
    for _ in 0..3 {
        let rc = unsafe {
            GetAdaptersAddresses(
                AF_INET as u32,
                flags,
                std::ptr::null(),
                buf.as_mut_ptr() as *mut IP_ADAPTER_ADDRESSES_LH,
                &mut buf_len,
            )
        };
        if rc == ERROR_SUCCESS {
            break;
        }
        if rc == ERROR_BUFFER_OVERFLOW && buf_len > 0 && buf_len <= 4 * 1024 * 1024 {
            buf.resize(buf_len as usize, 0);
            continue;
        }
        return Vec::new();
    }

    let mut physical: Vec<Ipv4Addr> = Vec::new();
    let mut virtual_fallback: Vec<Ipv4Addr> = Vec::new();
    let mut cur = buf.as_ptr() as *const IP_ADAPTER_ADDRESSES_LH;
    let mut guard = 0usize;
    while !cur.is_null() && guard < 256 {
        guard += 1;
        let adapter = unsafe { &*cur };
        cur = adapter.Next;
        // Skip non-UP or software loopback (IfType == 24) or tunnel (IfType == 131)
        if adapter.OperStatus != IfOperStatusUp || adapter.IfType == 24 {
            continue;
        }
        let friendly = unsafe { pwstr_to_string(adapter.FriendlyName) };
        let desc = unsafe { pwstr_to_string(adapter.Description) };
        let is_virt = adapter.IfType == 131
            || is_virtual_adapter_name(&friendly)
            || is_virtual_adapter_name(&desc);

        let mut uni = adapter.FirstUnicastAddress;
        let mut u_guard = 0usize;
        while !uni.is_null() && u_guard < 64 {
            u_guard += 1;
            let ua = unsafe { &*uni };
            uni = ua.Next;
            let sa = ua.Address.lpSockaddr;
            if sa.is_null() || (ua.Address.iSockaddrLength as usize) < std::mem::size_of::<SOCKADDR_IN>() {
                continue;
            }
            let sin = unsafe { &*(sa as *const SOCKADDR_IN) };
            if sin.sin_family != AF_INET {
                continue;
            }
            let b = unsafe { sin.sin_addr.S_un.S_un_b };
            let ip = Ipv4Addr::new(b.s_b1, b.s_b2, b.s_b3, b.s_b4);
            if !is_private_lan_ipv4(ip, false) {
                continue;
            }
            if is_virt {
                virtual_fallback.push(ip);
            } else {
                physical.push(ip);
            }
        }
    }

    let mut chosen = if !physical.is_empty() {
        physical
    } else {
        virtual_fallback
    };
    chosen.sort_by_key(|ip| (private_lan_rank(*ip), *ip));
    chosen.dedup();
    chosen.truncate(MAX_ADVERTISED_ADDRESSES);
    chosen
}

#[cfg(not(windows))]
pub fn detect_private_lan_ipv4s() -> Vec<Ipv4Addr> {
    Vec::new()
}

pub fn is_safe_lan_bundle_id(bundle_id: &str) -> bool {
    if bundle_id.is_empty()
        || bundle_id.len() > 128
        || bundle_id.ends_with('.')
        || !bundle_id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"._-".contains(&byte))
    {
        return false;
    }
    let base = bundle_id
        .split('.')
        .next()
        .unwrap_or("")
        .to_ascii_lowercase();
    !matches!(base.as_str(), "con" | "prn" | "aux" | "nul")
        && !(base.len() == 4
            && (base.starts_with("com") || base.starts_with("lpt"))
            && base.as_bytes()[3].is_ascii_digit())
}

pub struct LanDirectMesh {
    inner: Arc<Inner>,
}

impl LanDirectMesh {
    pub async fn start(mut options: LanDirectOptions) -> RelayResult<Self> {
        options.validate()?;
        let auto_detect_addrs =
            options.advertised_addrs.is_empty() && options.bind_addr.ip().is_unspecified();
        if auto_detect_addrs {
            options.advertised_addrs = detect_private_lan_ipv4s();
        } else if options.advertised_addrs.is_empty() && !options.bind_addr.ip().is_unspecified() {
            options.advertised_addrs.push(*options.bind_addr.ip());
        }
        let mut seen = std::collections::HashSet::new();
        options
            .advertised_addrs
            .retain(|address| seen.insert(*address));
        options.advertised_addrs.truncate(MAX_ADVERTISED_ADDRESSES);
        let (server, cert_sha256) =
            lan_cert::server_config(&format!("cat-relay-lan-{}", options.local_machine_id))?;
        let (listener, port_fallback) = match TcpListener::bind(options.bind_addr).await {
            Ok(listener) => (listener, false),
            Err(error)
                if error.kind() == std::io::ErrorKind::AddrInUse
                    && !options.strict_port
                    && options.bind_addr.port() != 0 =>
            {
                (
                    TcpListener::bind(SocketAddrV4::new(*options.bind_addr.ip(), 0)).await?,
                    true,
                )
            }
            Err(error) => return Err(error.into()),
        };
        let listen_port = listener.local_addr()?.port();
        let cache = cache::LanCache::open(&options).await?;
        let peers = options
            .allowed_peers
            .keys()
            .map(|machine| (machine.clone(), PeerState::default()))
            .collect();
        let session_limit = options.allowed_peers.len().saturating_mul(2).clamp(16, 128);
        let inner = Arc::new(Inner {
            options,
            auto_detect_addrs,
            cache,
            cert_sha256,
            listen_port,
            port_fallback,
            peers: Mutex::new(peers),
            closed: CancellationToken::new(),
            tasks: Arc::new(TaskGroup::default()),
            slots: Arc::new(Semaphore::new(session_limit)),
            stats: Stats::default(),
        });
        let supervisor = inner.clone();
        inner.spawn(async move { supervisor.serve(listener, TlsAcceptor::from(server)).await });
        let sweeper = inner.clone();
        inner.spawn(async move { sweeper.sweep_cache().await });
        let reconnector = inner.clone();
        inner.spawn(async move { reconnector.supervise_peers().await });
        Ok(Self { inner })
    }

    pub fn local_announcement(&self) -> Option<LanAnnouncement> {
        self.inner.announcement()
    }

    pub fn get_local_announcement(&self) -> Option<LanAnnouncement> {
        self.local_announcement()
    }

    pub fn listen_port(&self) -> u16 {
        self.inner.listen_port
    }

    pub fn is_started(&self) -> bool {
        !self.inner.closed.is_cancelled()
    }

    pub fn max_bundle_bytes(&self) -> u64 {
        self.inner.options.max_bundle_bytes
    }

    pub fn update_peer_announcement(
        &self,
        authenticated_machine: &str,
        raw: &Value,
        auto_dial: bool,
    ) -> bool {
        let Ok(mut announcement) = serde_json::from_value::<LanAnnouncement>(raw.clone()) else {
            return false;
        };
        let inner = &self.inner;
        let now = now_ms();
        if inner.closed.is_cancelled()
            || announcement.v != 1
            || announcement.machine_id != authenticated_machine
            || inner.options.allowed_peers.get(authenticated_machine) != Some(&announcement.peer_id)
            || announcement.port == 0
            || !valid_sha256(&announcement.cert_sha256)
            || now.saturating_sub(announcement.ts_ms) > millis(inner.options.announce_max_age)
            || announcement.ts_ms.saturating_sub(now) > AUTH_SKEW_MS as i64
        {
            return false;
        }
        announcement.cert_sha256.make_ascii_lowercase();
        let mut seen = std::collections::HashSet::new();
        announcement.addrs.retain(|address| {
            is_private_lan_ipv4(*address, inner.options.allow_loopback) && seen.insert(*address)
        });
        announcement.addrs.truncate(MAX_ADVERTISED_ADDRESSES);
        if announcement.addrs.is_empty() {
            return false;
        }
        let guard = {
            let mut peers = lock(&inner.peers);
            let Some(peer) = peers.get_mut(authenticated_machine) else {
                return false;
            };
            let changed = peer.announcement.as_ref().is_none_or(|prior| {
                let previous = &prior.value;
                previous.port != announcement.port
                    || previous.cert_sha256 != announcement.cert_sha256
                    || previous.addrs != announcement.addrs
            });
            if let Some(previous) = &peer.announcement {
                if announcement.ts_ms < previous.value.ts_ms
                    || (changed && announcement.ts_ms == previous.value.ts_ms)
                {
                    return false;
                }
            }
            if changed {
                peer.failures = 0;
                peer.retry_after = None;
                peer.last_error_code = None;
            }
            peer.announcement = Some(ReceivedAnnouncement {
                value: announcement,
                received_at: Instant::now(),
            });
            if auto_dial
                && peer.session().is_none()
                && peer
                    .retry_after
                    .is_none_or(|deadline| Instant::now() >= deadline)
            {
                peer.dial_gate.clone().try_lock_owned().ok()
            } else {
                None
            }
        };
        if let Some(gate) = guard {
            let worker = inner.clone();
            let machine = authenticated_machine.to_owned();
            inner.spawn(async move {
                let _ = worker.dial_locked(&machine, gate).await;
            });
        }
        true
    }

    pub fn has_active_session(&self, machine: &str) -> bool {
        self.inner.active_session(machine).is_some()
    }

    /// Returns `true` only when no active LAN session exists for `machine` AND either:
    /// - no fresh announcement is cached, or
    /// - peer certificate changed (`LAN_CERT_PIN_MISMATCH`), or
    /// - repeated reconnect dials failed (`failures >= 2`).
    /// Healthy active sessions always return `false` (zero idle traffic).
    pub fn peer_needs_reannounce(&self, machine: &str) -> bool {
        if self.inner.closed.is_cancelled() {
            return false;
        }
        let peers = lock(&self.inner.peers);
        let Some(peer) = peers.get(machine) else {
            return false;
        };
        if peer.session().is_some() {
            return false;
        }
        let fresh = peer.announcement.as_ref().is_some_and(|announcement| {
            announcement.received_at.elapsed() <= self.inner.options.announce_max_age
                && now_ms().saturating_sub(announcement.value.ts_ms)
                    <= millis(self.inner.options.announce_max_age)
        });
        if !fresh {
            return true;
        }
        peer.last_error_code.as_deref() == Some("LAN_CERT_PIN_MISMATCH") || peer.failures >= 2
    }

    pub async fn push_bundle_file(
        &self,
        request: LanBundlePush<'_>,
        cancellation: &CancellationToken,
    ) -> RelayResult<LanBundleReceipt> {
        if !is_safe_lan_bundle_id(request.bundle_id) || !valid_sha256(request.bundle_sha256) {
            return Err(
                lan_error("LAN_BUNDLE_INVALID", "Invalid LAN bundle metadata").before_send(),
            );
        }
        if request.total_bytes > self.inner.options.max_bundle_bytes {
            return Err(lan_error(
                "LAN_BUNDLE_TOO_LARGE",
                "LAN bundle exceeds the configured limit",
            )
            .before_send());
        }
        let sender = tokio::select! {
            biased;
            _ = cancellation.cancelled() => Err(aborted()),
            _ = self.inner.closed.cancelled() => Err(closed()),
            result = self.inner.connect_peer(request.target_machine) => result,
        }
        .map_err(RelayError::before_send)?;
        let receipt = sender
            .push(request, self.inner.options.idle_timeout, cancellation)
            .await?;
        self.inner
            .stats
            .bundles_sent
            .fetch_add(1, Ordering::Relaxed);
        if !receipt.skipped_upload {
            self.inner
                .stats
                .bytes_sent
                .fetch_add(receipt.total_bytes, Ordering::Relaxed);
            self.inner.stats.last_push_bps.store(
                receipt.total_bytes.saturating_mul(1000) / receipt.duration_ms.max(1),
                Ordering::Relaxed,
            );
        }
        Ok(receipt)
    }

    pub async fn claim_cached_file(
        &self,
        from_machine: &str,
        bundle_id: &str,
        expected_sha256: &str,
        dest_path: &Path,
    ) -> RelayResult<Option<LanCachedFile>> {
        self.publish_cached_file(
            from_machine,
            bundle_id,
            expected_sha256,
            dest_path,
            cache::CacheAccess::Consume,
        )
        .await
    }

    pub async fn copy_cached_file(
        &self,
        from_machine: &str,
        bundle_id: &str,
        expected_sha256: &str,
        dest_path: &Path,
    ) -> RelayResult<Option<LanCachedFile>> {
        self.publish_cached_file(
            from_machine,
            bundle_id,
            expected_sha256,
            dest_path,
            cache::CacheAccess::Copy,
        )
        .await
    }

    async fn publish_cached_file(
        &self,
        from_machine: &str,
        bundle_id: &str,
        expected_sha256: &str,
        dest_path: &Path,
        access: cache::CacheAccess,
    ) -> RelayResult<Option<LanCachedFile>> {
        if !is_safe_lan_bundle_id(bundle_id)
            || !valid_sha256(expected_sha256)
            || !self.inner.options.allowed_peers.contains_key(from_machine)
        {
            return Ok(None);
        }
        let _claim = self.inner.tasks.enter().ok_or_else(closed)?;
        self.inner
            .cache
            .publish(from_machine, bundle_id, expected_sha256, dest_path, access)
            .await
    }

    pub fn record_fallback(&self) {
        self.inner.stats.fallbacks.fetch_add(1, Ordering::Relaxed);
    }

    pub fn diagnostics(&self) -> Value {
        let inner = &self.inner;
        let peers = lock(&inner.peers);
        let sessions: Vec<Value> = peers
            .values()
            .filter_map(PeerState::session)
            .map(|session| session.diagnostics())
            .collect();
        let announced: Vec<Value> = peers
            .values()
            .filter_map(|peer| peer.announcement.as_ref())
            .map(|ann| {
                json!({
                    "machine_id": ann.value.machine_id,
                    "addrs": ann.value.addrs,
                    "port": ann.value.port,
                    "age_ms": millis(ann.received_at.elapsed()),
                })
            })
            .collect();
        let (cache_entries, cache_bytes, reserved_bytes) = inner.cache.snapshot();
        json!({
            "enabled": true,
            "started": !inner.closed.is_cancelled(),
            "listen_port": inner.listen_port,
            "port_fallback": inner.port_fallback,
            "local_addrs": inner.current_advertised_addrs(),
            "cert_sha256_prefix": &inner.cert_sha256[..16],
            "sessions": sessions,
            "announced_peers": announced,
            "cache_entries": cache_entries,
            "cache_bytes": cache_bytes,
            "reserved_bytes": reserved_bytes,
            "stats": inner.stats.diagnostics(),
        })
    }

    pub fn get_diagnostics(&self) -> Value {
        self.diagnostics()
    }

    pub async fn close(&self) {
        self.inner.shutdown();
        self.inner.tasks.drain().await;
        self.inner.cache.close();
    }
}

impl Drop for LanDirectMesh {
    fn drop(&mut self) {
        self.inner.shutdown();
    }
}

struct Inner {
    options: LanDirectOptions,
    auto_detect_addrs: bool,
    cache: cache::LanCache,
    cert_sha256: String,
    listen_port: u16,
    port_fallback: bool,
    peers: Mutex<HashMap<String, PeerState>>,
    closed: CancellationToken,
    tasks: Arc<TaskGroup>,
    slots: Arc<Semaphore>,
    stats: Stats,
}

#[derive(Default)]
struct PeerState {
    announcement: Option<ReceivedAnnouncement>,
    session: Option<Arc<session::Session>>,
    dial_gate: Arc<AsyncMutex<()>>,
    failures: u32,
    retry_after: Option<Instant>,
    last_error_code: Option<String>,
}

impl PeerState {
    fn session(&self) -> Option<Arc<session::Session>> {
        self.session
            .as_ref()
            .filter(|session| !session.is_closed())
            .cloned()
    }
}

#[derive(Clone)]
struct ReceivedAnnouncement {
    value: LanAnnouncement,
    received_at: Instant,
}

impl Inner {
    fn current_advertised_addrs(&self) -> Vec<Ipv4Addr> {
        if self.auto_detect_addrs {
            let live = detect_private_lan_ipv4s();
            if !live.is_empty() {
                return live;
            }
        }
        self.options.advertised_addrs.clone()
    }

    fn announcement(&self) -> Option<LanAnnouncement> {
        let addrs = self.current_advertised_addrs();
        if self.closed.is_cancelled() || addrs.is_empty() {
            return None;
        }
        Some(LanAnnouncement {
            v: 1,
            machine_id: self.options.local_machine_id.clone(),
            peer_id: self.options.local_peer_id.clone(),
            addrs,
            port: self.listen_port,
            cert_sha256: self.cert_sha256.clone(),
            ts_ms: now_ms(),
        })
    }

    fn active_session(&self, machine: &str) -> Option<Arc<session::Session>> {
        lock(&self.peers).get(machine).and_then(PeerState::session)
    }

    fn spawn(self: &Arc<Self>, task: impl Future<Output = ()> + Send + 'static) -> bool {
        let Some(guard) = self.tasks.enter() else {
            return false;
        };
        tokio::spawn(async move {
            let _guard = guard;
            task.await;
        });
        true
    }

    fn shutdown(&self) {
        lock(&self.tasks.state).closed = true;
        self.closed.cancel();
    }

    async fn sweep_cache(self: Arc<Self>) {
        let interval =
            (self.options.bundle_ttl / 4).clamp(Duration::from_secs(5), Duration::from_secs(60));
        let mut ticks = time::interval_at(Instant::now() + interval, interval);
        loop {
            tokio::select! {
                biased;
                _ = self.closed.cancelled() => return,
                _ = ticks.tick() => self.cache.sweep().await,
            }
        }
    }

    /// Lightweight self-healing supervisor: wakes periodically (default 30s) and dials only
    /// peers that have a fresh cached announcement, no active session, and whose backoff elapsed.
    /// Zero traffic / zero dials when sessions are healthy.
    async fn supervise_peers(self: Arc<Self>) {
        let interval = self
            .options
            .reconnect_check_interval
            .clamp(Duration::from_millis(50), Duration::from_secs(300));
        let mut ticks = time::interval_at(Instant::now() + interval, interval);
        ticks.set_missed_tick_behavior(time::MissedTickBehavior::Skip);
        loop {
            tokio::select! {
                biased;
                _ = self.closed.cancelled() => return,
                _ = ticks.tick() => {
                    self.trigger_due_reconnects();
                }
            }
        }
    }

    fn trigger_due_reconnects(self: &Arc<Self>) {
        if self.closed.is_cancelled() {
            return;
        }
        let now = Instant::now();
        let wall = now_ms();
        let max_age_ms = millis(self.options.announce_max_age);
        let due: Vec<(String, OwnedMutexGuard<()>)> = {
            let peers = lock(&self.peers);
            peers
                .iter()
                .filter_map(|(machine, peer)| {
                    if peer.session().is_some() {
                        return None;
                    }
                    if peer.retry_after.is_some_and(|deadline| now < deadline) {
                        return None;
                    }
                    let fresh = peer.announcement.as_ref().is_some_and(|ann| {
                        ann.received_at.elapsed() <= self.options.announce_max_age
                            && wall.saturating_sub(ann.value.ts_ms) <= max_age_ms
                    });
                    if !fresh {
                        return None;
                    }
                    peer.dial_gate
                        .clone()
                        .try_lock_owned()
                        .ok()
                        .map(|gate| (machine.clone(), gate))
                })
                .collect()
        };
        for (machine, gate) in due {
            let worker = self.clone();
            self.spawn(async move {
                let _ = worker.dial_locked(&machine, gate).await;
            });
        }
    }

    async fn serve(self: Arc<Self>, listener: TcpListener, acceptor: TlsAcceptor) {
        let unauthenticated = Arc::new(Semaphore::new(MAX_UNAUTHENTICATED));
        loop {
            let accepted = tokio::select! {
                biased;
                _ = self.closed.cancelled() => return,
                outcome = listener.accept() => outcome,
            };
            let (socket, address) = match accepted {
                Ok(pair) => pair,
                Err(_) => {
                    tokio::select! {
                        _ = self.closed.cancelled() => return,
                        _ = time::sleep(Duration::from_millis(50)) => continue,
                    }
                }
            };
            if !allowed_remote_ip(address.ip(), self.options.allow_loopback) {
                self.stats.auth_rejections.fetch_add(1, Ordering::Relaxed);
                continue;
            }
            let Ok(pending) = unauthenticated.clone().try_acquire_owned() else {
                self.stats.auth_rejections.fetch_add(1, Ordering::Relaxed);
                continue;
            };
            let Ok(slot) = self.slots.clone().try_acquire_owned() else {
                continue;
            };
            let worker = self.clone();
            let acceptor = acceptor.clone();
            self.spawn(async move {
                let outcome = tokio::select! {
                    biased;
                    _ = worker.closed.cancelled() => return,
                    outcome = time::timeout(worker.options.handshake_timeout,
                        handshake::accept(&worker, acceptor, socket)) => outcome,
                };
                drop(pending);
                if let Ok(Ok((socket, machine))) = outcome {
                    let _ = worker.install_session(machine, address, false, socket, slot);
                } else {
                    worker.stats.auth_rejections.fetch_add(1, Ordering::Relaxed);
                }
            });
        }
    }

    async fn connect_peer(self: &Arc<Self>, machine: &str) -> RelayResult<Arc<session::Session>> {
        let gate = {
            let peers = lock(&self.peers);
            let peer = peers.get(machine).ok_or_else(unknown_peer)?;
            if let Some(session) = peer.session() {
                return Ok(session);
            }
            peer.dial_gate.clone()
        };
        self.dial_locked(machine, gate.lock_owned().await).await
    }

    async fn dial_locked(
        self: &Arc<Self>,
        machine: &str,
        _gate: OwnedMutexGuard<()>,
    ) -> RelayResult<Arc<session::Session>> {
        let _dial = self.tasks.enter().ok_or_else(closed)?;
        let received = {
            let peers = lock(&self.peers);
            let peer = peers.get(machine).ok_or_else(unknown_peer)?;
            if let Some(session) = peer.session() {
                return Ok(session);
            }
            if peer
                .retry_after
                .is_some_and(|retry_after| Instant::now() < retry_after)
            {
                return Err(lan_error(
                    "LAN_BACKOFF_ACTIVE",
                    "LAN dial backoff is active",
                ));
            }
            peer.announcement
                .as_ref()
                .filter(|announcement| {
                    announcement.received_at.elapsed() <= self.options.announce_max_age
                        && now_ms().saturating_sub(announcement.value.ts_ms)
                            <= millis(self.options.announce_max_age)
                })
                .cloned()
                .ok_or_else(unknown_peer)?
        };
        let announcement = &received.value;
        let mut failure = lan_error(
            "LAN_UNREACHABLE",
            "No announced LAN address could be reached",
        );
        for address in &announcement.addrs {
            if let Some(active) = self.active_session(machine) {
                return Ok(active);
            }
            let Ok(slot) = self.slots.clone().try_acquire_owned() else {
                return Err(lan_error(
                    "LAN_SESSION_LIMIT",
                    "LAN connection limit reached",
                ));
            };
            let remote = SocketAddr::V4(SocketAddrV4::new(*address, announcement.port));
            let outcome = tokio::select! {
                biased;
                _ = self.closed.cancelled() => return Err(closed()),
                outcome = handshake::dial(self, announcement, remote) => outcome,
            };
            match outcome {
                Ok(socket) => {
                    let still_announced = lock(&self.peers)
                        .get(machine)
                        .and_then(|peer| peer.announcement.as_ref())
                        .is_some_and(|current| {
                            current.value.port == announcement.port
                                && current.value.cert_sha256 == announcement.cert_sha256
                                && current.value.addrs.contains(address)
                        });
                    if !still_announced {
                        return Err(lan_error(
                            "LAN_ANNOUNCEMENT_CHANGED",
                            "LAN announcement changed during dial",
                        ));
                    }
                    return self.install_session(machine.to_owned(), remote, true, socket, slot);
                }
                Err(error) => {
                    let reject = matches!(
                        error.code.as_str(),
                        "LAN_CERT_PIN_MISMATCH" | "LAN_SERVER_HMAC_INVALID" | "LAN_HELLO_INVALID"
                    );
                    failure = error;
                    if reject {
                        self.stats.auth_rejections.fetch_add(1, Ordering::Relaxed);
                        break;
                    }
                }
            }
        }
        if let Some(peer) = lock(&self.peers).get_mut(machine) {
            if let Some(session) = peer.session() {
                return Ok(session);
            }
            if peer.announcement.as_ref().is_some_and(|current| {
                current.value.cert_sha256 == announcement.cert_sha256
                    && current.value.port == announcement.port
                    && current.value.addrs == announcement.addrs
            }) {
                peer.failures = (peer.failures + 1).min(6);
                peer.last_error_code = Some(failure.code.clone());
                let base_ms = self
                    .options
                    .reconnect_check_interval
                    .min(Duration::from_secs(2))
                    .as_millis() as u64;
                let backoff_ms = base_ms
                    .max(50)
                    .saturating_mul(1_u64 << (peer.failures - 1))
                    .min(60_000);
                peer.retry_after = Some(Instant::now() + Duration::from_millis(backoff_ms));
            }
        }
        Err(failure)
    }

    fn install_session(
        self: &Arc<Self>,
        machine: String,
        address: SocketAddr,
        outbound: bool,
        socket: TlsStream<TcpStream>,
        slot: OwnedSemaphorePermit,
    ) -> RelayResult<Arc<session::Session>> {
        let permit = self.tasks.enter().ok_or_else(closed)?;
        let (reader, writer) = tokio::io::split(socket);
        let (session, controls) = session::Session::new(
            machine.clone(),
            address,
            outbound,
            self.closed.child_token(),
            writer,
        );
        let session = Arc::new(session);
        let retired = {
            let mut peers = lock(&self.peers);
            let peer = peers.get_mut(&machine).ok_or_else(unknown_peer)?;
            let previous = peer.session();
            if let Some(existing) = &previous {
                if existing.outbound != outbound
                    && (!existing.is_idle()
                        || existing.outbound == (self.options.local_machine_id < machine))
                {
                    return Ok(existing.clone());
                }
            }
            peer.session = Some(session.clone());
            peer.failures = 0;
            peer.retry_after = None;
            peer.last_error_code = None;
            previous
        };
        if let Some(retired) = retired {
            retired.retire();
            let worker = retired.clone();
            self.spawn(async move {
                tokio::select! {
                    _ = worker.cancelled() => {},
                    _ = time::sleep(Duration::from_secs(15)) => worker.cancel(),
                }
            });
        }
        let inner = self.clone();
        let worker = session.clone();
        tokio::spawn(async move {
            let _permit = permit;
            let _slot = slot;
            worker.run(&inner, reader, controls).await;
            let should_reconnect = {
                let mut peers = lock(&inner.peers);
                if let Some(peer) = peers.get_mut(&machine) {
                    if peer
                        .session
                        .as_ref()
                        .is_some_and(|saved| Arc::ptr_eq(saved, &worker))
                    {
                        peer.session = None;
                        !inner.closed.is_cancelled()
                            && !worker.is_retired()
                            && peer.announcement.is_some()
                    } else {
                        false
                    }
                } else {
                    false
                }
            };
            if should_reconnect {
                let delay = inner
                    .options
                    .reconnect_check_interval
                    .min(Duration::from_secs(2));
                let reconnector = inner.clone();
                let target_machine = machine.clone();
                inner.spawn(async move {
                    tokio::select! {
                        biased;
                        _ = reconnector.closed.cancelled() => return,
                        _ = time::sleep(delay) => {}
                    }
                    let gate = {
                        let peers = lock(&reconnector.peers);
                        peers
                            .get(&target_machine)
                            .filter(|p| {
                                p.session().is_none()
                                    && p.announcement.is_some()
                                    && p.retry_after.is_none_or(|d| Instant::now() >= d)
                            })
                            .and_then(|p| p.dial_gate.clone().try_lock_owned().ok())
                    };
                    if let Some(gate) = gate {
                        let _ = reconnector.dial_locked(&target_machine, gate).await;
                    }
                });
            }
        });
        Ok(session)
    }
}

#[derive(Default)]
struct Stats {
    bundles_sent: AtomicU64,
    bytes_sent: AtomicU64,
    bundles_received: AtomicU64,
    bytes_received: AtomicU64,
    fallbacks: AtomicU64,
    last_push_bps: AtomicU64,
    auth_rejections: AtomicU64,
}

impl Stats {
    fn diagnostics(&self) -> Value {
        let bps = self.last_push_bps.load(Ordering::Relaxed);
        json!({
            "lan_bundles_sent": self.bundles_sent.load(Ordering::Relaxed),
            "lan_bytes_sent": self.bytes_sent.load(Ordering::Relaxed),
            "lan_bundles_received": self.bundles_received.load(Ordering::Relaxed),
            "lan_bytes_received": self.bytes_received.load(Ordering::Relaxed),
            "lan_fallback_count": self.fallbacks.load(Ordering::Relaxed),
            "last_push_bps": (bps != 0).then_some(bps),
            "auth_rejections": self.auth_rejections.load(Ordering::Relaxed),
        })
    }
}

#[derive(Default)]
struct TaskGroup {
    state: Mutex<TaskState>,
    drained: Notify,
}

#[derive(Default)]
struct TaskState {
    active: usize,
    closed: bool,
}

struct TaskPermit(Arc<TaskGroup>);

impl TaskGroup {
    fn enter(self: &Arc<Self>) -> Option<TaskPermit> {
        let mut state = lock(&self.state);
        if state.closed {
            return None;
        }
        state.active += 1;
        Some(TaskPermit(self.clone()))
    }

    async fn drain(&self) {
        loop {
            let drained = self.drained.notified();
            if lock(&self.state).active == 0 {
                return;
            }
            drained.await;
        }
    }
}

impl Drop for TaskPermit {
    fn drop(&mut self) {
        let mut state = lock(&self.0.state);
        state.active -= 1;
        if state.active == 0 {
            self.0.drained.notify_waiters();
        }
    }
}

fn lock<Guard>(mutex: &Mutex<Guard>) -> MutexGuard<'_, Guard> {
    mutex
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

fn millis(duration: Duration) -> i64 {
    i64::try_from(duration.as_millis()).unwrap_or(i64::MAX)
}

fn identity_ok(identity: &str) -> bool {
    !identity.is_empty()
        && identity.len() <= 256
        && !identity.contains('|')
        && !identity.chars().any(char::is_control)
}

fn valid_sha256(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|byte| byte.is_ascii_hexdigit())
}

fn allowed_remote_ip(address: IpAddr, allow_loopback: bool) -> bool {
    match address {
        IpAddr::V4(address) => is_private_lan_ipv4(address, allow_loopback),
        IpAddr::V6(address) => address
            .to_ipv4_mapped()
            .is_some_and(|ipv4| is_private_lan_ipv4(ipv4, allow_loopback)),
    }
}

fn lan_error(code: &str, message: &str) -> RelayError {
    RelayError::new(code, message)
}

fn unknown_peer() -> RelayError {
    lan_error(
        "LAN_PEER_UNKNOWN",
        "No fresh verified LAN announcement for this peer",
    )
}

fn aborted() -> RelayError {
    lan_error("ABORT_ERR", "LAN operation cancelled")
}

fn closed() -> RelayError {
    lan_error("LAN_CONNECTION_CLOSED", "LAN connection is closed")
}
