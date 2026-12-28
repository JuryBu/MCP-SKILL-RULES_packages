import crypto from "node:crypto";
import fs from "node:fs/promises";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { LocalAppGateway } from "./app-gateway.mjs";
import { CommunicationCoreBridge, DEFAULT_CATLINK_CALLER } from "./catlink-core-bridge.mjs";
import { MemoryStoreMetadataBridge } from "./catlink-metadata-bridge.mjs";
import {
  CATLINK_OWNER_ENTITY,
  CATLINK_PEER_SYNC_ENTITY,
  CATLINK_RPC_ENTITY,
  CatLinkRpcResponder,
  getMachineRpcEntity,
  mapGatewayErrorToStatus,
} from "./catlink-rpc.mjs";
import { createRelayError } from "./protocol.mjs";
import { CloudRelayPool } from "./relay-pool.mjs";
import { RelayRingStore } from "./ring-store.mjs";
import { SocialStore } from "./social/social-store.mjs";
import { SocialService } from "./social/social-service.mjs";
import { DomainStore } from "./domain/domain-store.mjs";
import { DomainService } from "./domain/domain-service.mjs";
import { createEnvelopeCryptoProvider } from "./domain/envelope-crypto-provider.mjs";
import { deriveLanAuthKeyV3, encodePairingQrV3 } from "./domain/domain-crypto.mjs";
import {
  PrelogonRescueController,
  formatPrelogonPeerId,
  getCachedPrelogonRescueInstalled,
  getDefaultPrelogonControlFilePath,
  isPrelogonTaskProbeStale,
  probePrelogonRescueTaskInstalled,
  probePrimaryBridgeHealth,
  removePrelogonControlFileIfOwner,
  requestPrelogonHandoff,
  sanitizeMachineSegment,
  writePrelogonControlFileAtomic,
} from "./gateway/prelogon-rescue.mjs";

function normalizeIpv4Address(raw) {
  if (typeof raw !== "string") return "";
  if (raw.startsWith("::ffff:")) return raw.slice(7);
  return raw;
}

function isPrivateLanIpv4Internal(ip) {
  const clean = normalizeIpv4Address(ip);
  const parts = clean.split(".").map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [a, b] = parts;
  if (a === 127 || a === 0) return false;
  if (a === 169 && b === 254) return false; // APIPA
  if (a === 198 && (b === 18 || b === 19)) return false; // Virtual TUN Fake-IP range
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  return false;
}

function isAllowedLanClientAddress(remoteAddr) {
  const clean = normalizeIpv4Address(remoteAddr);
  return clean === "127.0.0.1" || clean === "::1" || isPrivateLanIpv4Internal(clean);
}

const DEFAULT_BRIDGE_RING_TTL_MS = 365 * 24 * 60 * 60 * 1000; // 365 days local owner history retention (cloud range-sync still bounded to 7d)
const DEFAULT_BRIDGE_RING_MAX_ENTRIES = 65_536;
const DEFAULT_BRIDGE_RING_MAX_BYTES = 256 * 1024 * 1024; // 256 MiB SQLite WAL envelope store (real chat strictly protected from system_control)
const DEFAULT_BRIDGE_UPLOAD_BUDGET_BYTES = 512 * 1024 * 1024; // 512 MiB chat original media LRU cap
const DEFAULT_BRIDGE_CHAT_THUMBS_BUDGET_BYTES = 128 * 1024 * 1024; // 128 MiB persistent light thumbnail LRU cap

function isKnownVirtualSubnet(ip) {
  const clean = normalizeIpv4Address(ip);
  const parts = clean.split(".").map(Number);
  if (parts.length !== 4) return false;
  const [a, b, c] = parts;
  // VirtualBox Host-Only (192.168.56.x), libvirt default (192.168.122.x), QEMU/Android Emulator NAT (10.0.2.x)
  if (a === 192 && b === 168 && (c === 56 || c === 122)) return true;
  if (a === 10 && b === 0 && c === 2) return true;
  return false;
}

function positiveFiniteInt(value, fallback, min = 1) {
  const n = Number(value);
  return Number.isFinite(n) && n >= min ? Math.floor(n) : fallback;
}

export function discoverPhysicalLanIpv4s(networkInterfacesFn = os.networkInterfaces) {
  const ifaces = networkInterfacesFn();
  const preferred = [];
  const skipPattern =
    /(?:^|[\s_\-(])(?:vethernet|veth\d*|hyper-v|wsl|docker|virtualbox|vmware|vmnet\d*|vbox|virbr\d*|br-[a-f0-9]+|podman|lxc|tailscale|wireguard|wg\d*|zerotier|zt\w*|hamachi|radmin|oray|pgy|tun\d*|tap\d*|utun\d*|loopback|catcloud|clash|mihomo|sing-box|meta|bluetooth|npcap)/i;
  for (const [name, list] of Object.entries(ifaces)) {
    if (!Array.isArray(list)) continue;
    if (skipPattern.test(name)) continue;
    for (const addr of list) {
      if (!addr || addr.internal || addr.family !== "IPv4") continue;
      if (!isPrivateLanIpv4Internal(addr.address)) continue;
      if (isKnownVirtualSubnet(addr.address)) continue;
      preferred.push(addr.address);
    }
  }
  return [...new Set(preferred)];
}

async function writeFileAtomic(filePath, content, { mode = 0o600 } = {}) {
  const dir = path.dirname(filePath);
  await fs.mkdir(dir, { recursive: true });
  const tmp = `${filePath}.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}`;
  try {
    await fs.writeFile(tmp, content, { encoding: "utf8", mode });
    if (process.platform !== "win32" && typeof mode === "number") {
      await fs.chmod(tmp, mode).catch(() => {});
    }
    await fs.rename(tmp, filePath);
  } catch (err) {
    await fs.unlink(tmp).catch(() => {});
    throw err;
  }
}

function computeCertPemSha256(certPem) {
  const x509 = new crypto.X509Certificate(certPem);
  return x509.fingerprint256.replace(/:/g, "").toLowerCase();
}

/**
 * Starts a standalone CatLink Bridge daemon:
 * - Loopback HTTP+WS gateway (desktop Tauri UI + internal communication-core owner-outbound)
 * - Optional LAN-only pinned-TLS HTTPS+WSS listener (RFC 1918 private LAN clients only; never exposes /internal/* or /pairing/qr)
 * - Dual-cloud TCP 443 encrypted 5G RPC responder (strict allowlist + V2 proof + anti-replay)
 * - Dynamic communication-core MCP bridge + QR pairing provider + optional desktop bootstrap file
 */
export async function startCatLinkBridge(config) {
  if (!config || typeof config !== "object") {
    throw createRelayError("CATLINK_BRIDGE_CONFIG_INVALID", "Bridge config object is required");
  }
  const cloudCfgPath = config.cloud_config_path ? path.resolve(config.cloud_config_path) : null;
  let cloudCfg = config.cloud_config ?? null;
  if (!cloudCfg && cloudCfgPath) {
    const raw = await fs.readFile(cloudCfgPath, "utf8");
    cloudCfg = JSON.parse(raw.replace(/^\uFEFF/, ""));
  }
  const isSecretlessTenant =
    config.domain_mode === "tenant" ||
    cloudCfg?.domain_mode === "tenant" ||
    (!cloudCfg?.cluster_secret && config.allow_secretless_tenant === true);
  if (!cloudCfg?.cluster_secret && !isSecretlessTenant) {
    throw createRelayError("CATLINK_BRIDGE_CLOUD_CONFIG_INVALID", "cloud_config with cluster_secret is required");
  }
  if (!cloudCfg) {
    cloudCfg = {};
  }

  const fallbackHostnameId = String(os.hostname() || "")
    .replace(/[^a-zA-Z0-9._-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 32);
  const explicitMachineId = typeof config.machine_id === "string" ? config.machine_id.trim() : "";
  const machineId = explicitMachineId || fallbackHostnameId || "local";
  const prelogonRescue = config.prelogon_rescue === true;
  const basePeerId = config.peer_id || `P_${machineId}_catlink_bridge`;
  const peerId = prelogonRescue ? formatPrelogonPeerId(basePeerId) : basePeerId;
  const displayName =
    String(config.display_name ?? config.remote_control?.display_name ?? "").trim() ||
    (machineId === "development" ? "开发机" : machineId === "training" ? "训练机" : os.hostname() || machineId);
  const stagingIdentityRe = /(?:^|[_\-.\s:])(?:staging|smoke|dry[_-]?run)\d*(?:$|[_\-.\s:])/i;
  const isStagingIdentity =
    (typeof config.peer_id === "string" && stagingIdentityRe.test(config.peer_id)) ||
    (explicitMachineId && stagingIdentityRe.test(explicitMachineId));
  if (isStagingIdentity && config.connect_cloud !== false && config.allow_staging_cloud_connect !== true) {
    throw createRelayError(
      "CATLINK_STAGING_CLOUD_FORBIDDEN",
      `Staging/smoke bridge identity (${peerId} / ${machineId}) must set connect_cloud: false to prevent production cloud contamination`
    );
  }
  const primaryListenHost = config.listen_host || "127.0.0.1";
  const primaryListenPort = Number(config.listen_port ?? 19800);
  const prelogonControlFile = config.prelogon_rescue_runtime_file
    ? path.resolve(config.prelogon_rescue_runtime_file)
    : getDefaultPrelogonControlFilePath(machineId);

  // Guard: If the primary Session 1 full Bridge is already alive on primaryListenPort,
  // a pre-logon rescue launch exits cleanly without connecting to cloud or claiming resources.
  if (prelogonRescue && config.skip_primary_probe !== true && primaryListenPort > 0) {
    const primaryHealth = await probePrimaryBridgeHealth({
      host: primaryListenHost,
      port: primaryListenPort,
      timeoutMs: Number(config.prelogon_primary_probe_timeout_ms ?? 800),
    });
    if (primaryHealth.running && !primaryHealth.lockscreen_rescue) {
      return {
        skipped: true,
        reason: "primary_bridge_already_running",
        runtimeInfo: {
          version: 1,
          state: "skipped",
          reason: "primary_bridge_already_running",
          lockscreen_rescue: true,
          pid: process.pid,
          peer_id: peerId,
          machine_id: machineId,
        },
        close: async () => {},
      };
    }
  }

  const ownerEntity = config.owner_entity || CATLINK_OWNER_ENTITY;
  const rpcEntity = config.rpc_entity || CATLINK_RPC_ENTITY;
  // Pre-logon lockscreen rescue NEVER claims the global `L_catlink_rpc` primary queue so it cannot
  // hijack 5G chat/file traffic away from another online full Bridge (e.g. Training PC failover).
  const rpcPrimary = prelogonRescue ? false : config.rpc_primary !== false;
  const machineRpcEntity = config.machine_rpc_entity || getMachineRpcEntity(machineId);
  const activeRpcEntities = [
    ...new Set([
      ...(rpcPrimary ? [rpcEntity] : []),
      machineRpcEntity,
    ]),
  ];
  const authToken = config.auth_token;
  const internalToken = config.internal_token ?? null;
  const primaryWorkDir = path.resolve(config.work_dir || path.join(os.tmpdir(), "catlink-bridge-work"));
  const safeMachineDirSlug = sanitizeMachineSegment(machineId);
  const workDir = prelogonRescue
    ? path.resolve(config.prelogon_rescue_work_dir || path.join(path.dirname(prelogonControlFile), `work-${safeMachineDirSlug}`))
    : primaryWorkDir;
  const ringStorePath = prelogonRescue
    ? ":memory:"
    : config.ring_store_path
      ? path.resolve(config.ring_store_path)
      : path.join(primaryWorkDir, "catlink-ring.sqlite");

  await fs.mkdir(workDir, { recursive: true });
  const ringStore = new RelayRingStore({
    dbPath: ringStorePath,
    maxEntries: prelogonRescue ? 256 : positiveFiniteInt(config.ring_max_entries, DEFAULT_BRIDGE_RING_MAX_ENTRIES, 64),
    maxBytes: prelogonRescue ? 2 * 1024 * 1024 : positiveFiniteInt(config.ring_max_bytes, DEFAULT_BRIDGE_RING_MAX_BYTES, 1024 * 1024),
    ttlMs: positiveFiniteInt(config.ring_ttl_ms, DEFAULT_BRIDGE_RING_TTL_MS, 60_000),
  });
  // Self-heal legacy SQLite stores polluted by pre-v1.10.4 RangeSync system_control frames
  if (!prelogonRescue) {
    try {
      ringStore.purgeEphemeralSystemControl({
        recordIgnored: true,
        vacuum: true,
        vacuumMinRows: 256,
        vacuumMinBytes: 4 * 1024 * 1024,
      });
    } catch {
      // Non-fatal startup hygiene
    }
  }

  const subscribed = [
    ...new Set([
      ownerEntity,
      ...(prelogonRescue ? [] : [CATLINK_PEER_SYNC_ENTITY]),
      ...activeRpcEntities,
      ...(Array.isArray(config.extra_subscribed_entities) ? config.extra_subscribed_entities : []),
    ]),
  ];

  const pool = new CloudRelayPool({
    peerId,
    machineId,
    role: config.role || "machine",
    clusterSecret: cloudCfg.cluster_secret || "",
    tenantMode: prelogonRescue ? false : isSecretlessTenant,
    ringStore,
    autoRangeSync: prelogonRescue ? false : undefined,
    initialManifest: cloudCfg.manifest ?? null,
    endpointOverrides: cloudCfg.endpoint_overrides ?? null,
    subscribedEntities: subscribed,
    connectTimeoutMs: Number(config.connect_timeout_ms ?? 5000),
  });

  // CatLink v2.0.0 Social Domain (physically isolated social.sqlite + owner_dual_v2 / tenant_ed25519_v3 auth + dedicated social_read_token)
  // Pre-logon lockscreen rescue mode skips CurrentUser DPAPI social/domain stores so SYSTEM Session 0 boots cleanly.
  const socialEnabled = prelogonRescue ? false : isSecretlessTenant ? true : config.social_enabled !== false;
  const domainEnabled = prelogonRescue ? false : config.domain_enabled !== false && socialEnabled;
  let socialStore = null;
  let socialService = null;
  let socialReadToken = null;
  let domainStore = null;
  let domainService = null;
  let wsBroadcaster = null;
  if (socialEnabled) {
    const socialDbPath = config.social_store_path
      ? path.resolve(config.social_store_path)
      : path.join(workDir, "social.sqlite");
    const socialMediaDir = config.social_media_root
      ? path.resolve(config.social_media_root)
      : path.join(workDir, "social-media");
    let masterSeed = null;
    let seedLoadedFromFile = false;
    if (typeof config.social_master_seed_hex === "string" && /^[a-f0-9]{64}$/i.test(config.social_master_seed_hex.trim())) {
      masterSeed = Buffer.from(config.social_master_seed_hex.trim(), "hex");
    } else if (config.social_master_seed_path) {
      const seedFile = path.resolve(config.social_master_seed_path);
      try {
        const rawSeed = (await fs.readFile(seedFile, "utf8")).trim();
        if (/^[a-f0-9]{64}$/i.test(rawSeed)) {
          masterSeed = Buffer.from(rawSeed, "hex");
          seedLoadedFromFile = true;
        }
      } catch {
        // File does not exist yet; create after ensureIdentity below
      }
    }
    socialStore = new SocialStore({
      dbPath: socialDbPath,
      mediaDir: socialMediaDir,
      mediaBudgetBytes: positiveFiniteInt(config.social_media_budget_bytes, 512 * 1024 * 1024, 16 * 1024 * 1024),
      localWrapSalt: `${machineId}|${peerId}`,
    });
    // Zero-Knowledge E2EE invariant: NEVER derive `account_master_seed` from `cluster_secret`
    // (which cloud VPS nodes hold). When no explicit seed is provided and social.sqlite has no
    // identity yet, `SocialStore.ensureIdentity()` generates a fresh 32-byte CSPRNG master seed.
    // Additional owner hosts (e.g. Training PC) join the same UID via `catlink://d1#` migration QR,
    // `import-recovery`, or an explicit out-of-repo private `social_master_seed_path`.
    socialService = new SocialService({
      pool,
      store: socialStore,
      broadcastWs: (ev, tgt, opts) => {
        if (wsBroadcaster && ev?.type) {
          wsBroadcaster(ev.type, ev.data, tgt, opts);
        }
      },
      workDir,
      masterSeed,
      displayName: config.social_display_name || displayName,
      deviceLabel: config.social_device_label || `${displayName} Bridge`,
      platform: process.platform === "win32" ? "windows" : process.platform,
    });
    if (config.social_master_seed_path && !seedLoadedFromFile) {
      const idWithSecrets = socialStore.getIdentity({ includeSecrets: true });
      if (idWithSecrets?.master_seed) {
        await writeFileAtomic(
          path.resolve(config.social_master_seed_path),
          `${idWithSecrets.master_seed.toString("hex")}\n`,
          { mode: 0o600 }
        ).catch(() => {});
      }
    }
    pool.setSocialAuthProvider(socialService.getSocialAuthProvider());

    // CatLink v3.0.0 Logical Array & Zero-Trust Multi-Tenant Coordinator (`domain.sqlite`)
    if (domainEnabled) {
      const domainDbPath = config.domain_store_path
        ? path.resolve(config.domain_store_path)
        : path.join(workDir, "domain.sqlite");
      domainStore = new DomainStore({
        dbPath: domainDbPath,
        localWrapSalt: `${machineId}|${peerId}`,
      });
      domainService = new DomainService({
        pool,
        store: domainStore,
        socialService,
        broadcastWs: (ev, tgt, opts) => {
          if (wsBroadcaster && ev?.type) {
            wsBroadcaster(ev.type, ev.data, tgt, opts);
          }
        },
      });
      const envelopeCryptoProvider = createEnvelopeCryptoProvider({
        getClusterSecret: () => cloudCfg.cluster_secret || null,
        getDomainId: () => domainService?.getActiveDomainId?.() || null,
        getFallbackDomainIds: () => (domainStore?.listTopologies?.() ?? []).map((t) => t.domain_id).filter(Boolean),
        getAccountIdentity: () => {
          const id = socialStore?.getIdentity?.({ includeSecrets: true });
          if (!id) return null;
          return {
            uid: id.uid,
            deviceId: id.device_id,
            accountMasterSeed: id.master_seed,
            accountEd25519Pk: id.ed25519_pk,
            accountX25519SkRaw: id.derived.x25519Sk,
            deviceEd25519Seed: id.device_sk_raw,
            deviceCert: id.device_cert,
          };
        },
        getWriteScheme: () => (cloudCfg.cluster_secret ? "v1" : "v3_tenant_aead"),
        getDeviceRevocation: (devId) => {
          const uid = socialStore?.getIdentity?.()?.uid;
          return uid ? socialStore.getPeerDevice(uid, devId) : null;
        },
      });
      pool.setEnvelopeCryptoProvider(envelopeCryptoProvider);
      pool.setPreRangeSyncHook(({ conn }) => socialService.refreshSelfDevices({ conn }));
      pool.setSocialAuthProvider(domainService.getCombinedAuthProvider());
      pool.setLanAuthKeyProvider(() => {
        const id = socialStore?.getIdentity?.({ includeSecrets: true });
        return id?.master_seed && id?.uid ? deriveLanAuthKeyV3(id.master_seed, id.uid) : null;
      });
      if (isSecretlessTenant && socialService.socialPeerId) {
        pool.setPeerId(socialService.socialPeerId);
      }
    }

    // Dedicated minimal-privilege social_read_token (strictly separate from auth_token & internal_token)
    const socialTokenFile = config.social_read_token_file
      ? path.resolve(config.social_read_token_file)
      : path.join(workDir, "social-read-token.json");
    if (typeof config.social_read_token === "string" && config.social_read_token.trim().length >= 24) {
      socialReadToken = config.social_read_token.trim();
    } else {
      try {
        const existingTokObj = JSON.parse((await fs.readFile(socialTokenFile, "utf8")).replace(/^\uFEFF/, ""));
        if (
          typeof existingTokObj?.social_read_token === "string" &&
          existingTokObj.social_read_token.length >= 24 &&
          existingTokObj.social_read_token !== authToken &&
          existingTokObj.social_read_token !== internalToken
        ) {
          socialReadToken = existingTokObj.social_read_token;
        }
      } catch {
        // Generate fresh token below
      }
      if (!socialReadToken) {
        socialReadToken = `srd_${crypto.randomBytes(24).toString("hex")}`;
      }
    }
  }

  let coreBridge = null;
  if (!prelogonRescue && config.core_bridge && (config.core_bridge.endpoint_file || config.core_bridge.endpoint_url)) {
    coreBridge = new CommunicationCoreBridge({
      endpointFile: config.core_bridge.endpoint_file ?? null,
      endpointUrl: config.core_bridge.endpoint_url ?? null,
      bearerToken: config.core_bridge.bearer_token ?? "",
      caller: config.core_bridge.caller ?? { ...DEFAULT_CATLINK_CALLER, machine_id: machineId },
      localMachineId: machineId,
    });
  }

  let metadataBridge = null;
  if (!prelogonRescue && config.metadata_bridge?.endpoint_url) {
    metadataBridge = new MemoryStoreMetadataBridge({
      endpointUrl: config.metadata_bridge.endpoint_url,
      callerConversationId: config.metadata_bridge.caller_conversation_id ?? "catlink-metadata-reader",
      localMachineId: machineId,
      dataChains: Array.isArray(config.metadata_bridge.data_chains)
        ? config.metadata_bridge.data_chains
        : ["antigravity", "codex", "windsurf", "claude-code", "dsh"],
      cacheTtlMs: Number(config.metadata_bridge.cache_ttl_ms ?? 90_000),
      maxEntries: Number(config.metadata_bridge.max_entries ?? 300),
      timeoutMs: Number(config.metadata_bridge.timeout_ms ?? 10_000),
      antigravityBrainRoot: config.metadata_bridge.antigravity_brain_root ?? undefined,
    });
  }

  let lanTlsInfo = null;
  let lanServer = null;
  const lanSockets = new Set();

  const pairingProvider = async ({ cloudNodes, epoch }) => {
    const lanIps = discoverPhysicalLanIpv4s();
    const sni = config.pairing?.sni || "catrelay-v1.internal";
    const lanPort = lanTlsInfo?.port ?? Number(config.pairing?.lan_port ?? 0);
    const lanCertSha256 = lanTlsInfo?.cert_sha256 ?? "";

    // Build client-importable endpoints list (compatible with CatLink Desktop/Android SettingsPage)
    const activeCloudNodes = cloudNodes.filter((n) => n && n.state !== "DRAINING");
    const endpoints = [];
    if (lanPort > 0 && lanCertSha256) {
      for (const ip of lanIps) {
        endpoints.push({
          url: `https://${ip}:${lanPort}`,
          sni: "catlink-lan.internal",
          cert_sha256: lanCertSha256,
          label: `局域网直连 (${ip})`,
          mode: "http",
        });
      }
    }
    for (const node of activeCloudNodes) {
      const ep = Array.isArray(node.endpoints) ? node.endpoints[0] : null;
      if (ep?.host && ep?.port) {
        endpoints.push({
          url: `tls://${ep.host}:${ep.port}`,
          sni: ep.servername || sni,
          cert_sha256: node.cert_sha256 ?? "",
          label: `云节点 ${node.node_id}`,
          mode: "cloud_rpc",
          node_id: node.node_id,
        });
      }
    }

    if (!pool.hasClusterSecret) {
      const domainId = domainService?.getActiveDomainId?.() || "";
      const uid = socialService?.uid || "";
      const lanEndpoints =
        lanPort > 0 && lanCertSha256 ? lanIps.map((host) => ({ host, port: lanPort, cert_sha256: lanCertSha256 })) : [];
      const cloudNodeEntries = [];
      for (const node of activeCloudNodes) {
        const eps = Array.isArray(node.endpoints) ? node.endpoints.filter((e) => e?.host && e?.port) : [];
        const ep = eps.find((e) => Boolean(e.high_bandwidth)) ?? eps[0] ?? null;
        if (ep?.host && ep?.port) {
          cloudNodeEntries.push({
            node_id: node.node_id,
            host: ep.host,
            port: Number(ep.port),
            cert_sha256: node.cert_sha256 ?? "",
          });
        }
      }
      const compactUri = encodePairingQrV3({
        domainId,
        uid,
        authToken,
        ownerEntity,
        sni,
        lanEndpoints,
        cloudNodes: cloudNodeEntries,
        bridgePeerId: pool.peerId,
      });
      const v3Payload = {
        v: 3,
        domain_id: domainId,
        uid,
        machine_id: machineId,
        bridge_peer_id: pool.peerId,
        owner_entity: ownerEntity,
        rpc_entity: rpcEntity,
        sni,
        lan_endpoints: lanEndpoints,
        cloud_nodes: activeCloudNodes,
        auth_token: authToken,
        issued_at_ms: Date.now(),
      };
      const importableJson = JSON.stringify(
        {
          version: 3,
          domain_id: domainId,
          uid,
          endpoints,
          auth_token: authToken,
          owner_peer_id: ownerEntity,
          bridge_peer_id: pool.peerId,
          rpc_entity: rpcEntity,
          sni,
        },
        null,
        2
      );
      return {
        version: 3,
        domain_id: domainId,
        uid,
        endpoints,
        auth_token: authToken,
        owner_peer_id: ownerEntity,
        bridge_peer_id: pool.peerId,
        qr_text: importableJson,
        uri: compactUri,
        compact_uri: compactUri,
        payload: v3Payload,
      };
    }

    const payload = {
      v: 1,
      cluster_id: cloudCfg.manifest?.cluster_id || "catlink-cluster",
      epoch,
      machine_id: machineId,
      bridge_peer_id: peerId,
      owner_entity: ownerEntity,
      rpc_entity: rpcEntity,
      sni,
      lan_endpoints:
        lanPort > 0 && lanCertSha256 ? lanIps.map((host) => ({ host, port: lanPort, cert_sha256: lanCertSha256 })) : [],
      cloud_nodes: activeCloudNodes,
      auth_token: authToken,
      cluster_secret: cloudCfg.cluster_secret,
      issued_at_ms: Date.now(),
    };
    const encodedPayload = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
    const uri = `catlink://pair/v1?machine=${encodeURIComponent(machineId)}&epoch=${epoch}#p=${encodedPayload}`;

    // v1.4 ultra-compact zero-dependency QR payload (no zlib, ~520-600 chars for fast mobile scanning)
    const compactLan = lanPort > 0 && lanCertSha256 ? lanIps.map((host) => [host, lanPort, lanCertSha256]) : [];
    const compactClouds = [];
    for (const node of activeCloudNodes) {
      const ep = Array.isArray(node.endpoints) ? node.endpoints[0] : null;
      if (ep?.host && ep?.port) {
        compactClouds.push([node.node_id, ep.host, Number(ep.port), node.cert_sha256 ?? ""]);
      }
    }
    const compactObj = {
      v: 2,
      t: authToken,
      s: cloudCfg.cluster_secret,
      o: ownerEntity,
      n: sni,
      l: compactLan,
      c: compactClouds,
      ...(peerId && peerId !== "P_dev_catlink_bridge" ? { b: peerId } : {}),
    };
    const compactUri = `catlink://p2#${Buffer.from(JSON.stringify(compactObj), "utf8").toString("base64url")}`;

    // Export both top-level SettingsPage-compatible JSON fields AND structured URI/payload
    const importableJson = JSON.stringify(
      {
        version: 1,
        endpoints,
        auth_token: authToken,
        cluster_secret: cloudCfg.cluster_secret,
        owner_peer_id: ownerEntity,
        bridge_peer_id: peerId,
        rpc_entity: rpcEntity,
        sni,
      },
      null,
      2
    );

    return {
      version: 1,
      endpoints,
      auth_token: authToken,
      cluster_secret: cloudCfg.cluster_secret,
      owner_peer_id: ownerEntity,
      bridge_peer_id: peerId,
      qr_text: importableJson,
      uri,
      compact_uri: compactUri,
      payload,
    };
  };

  const prelogonTaskNames = Array.isArray(config.prelogon_rescue_task_names)
    ? config.prelogon_rescue_task_names
    : null;
  const prelogonInstalledOverride =
    typeof config.prelogon_rescue_installed_override === "boolean"
      ? config.prelogon_rescue_installed_override
      : null;
  let prelogonRescueInstalledCached =
    prelogonInstalledOverride !== null
      ? prelogonInstalledOverride
      : prelogonRescue
        ? true
        : getCachedPrelogonRescueInstalled(machineId, prelogonTaskNames);
  let gatewayRef = null;
  const refreshPrelogonInstalledBg = (forceRefresh = false) => {
    if (prelogonInstalledOverride !== null) {
      prelogonRescueInstalledCached = prelogonInstalledOverride;
      return;
    }
    if (prelogonRescue) {
      prelogonRescueInstalledCached = true;
      return;
    }
    void probePrelogonRescueTaskInstalled({
      machineId,
      taskNames: prelogonTaskNames,
      forceRefresh,
    })
      .then((val) => {
        const nextVal = Boolean(val);
        const changed = nextVal !== prelogonRescueInstalledCached;
        prelogonRescueInstalledCached = nextVal;
        if (changed) {
          void gatewayRef?.peerSync?.broadcastLocalPresence?.({ forceRefresh: false, requestReply: false }).catch(() => {});
        }
      })
      .catch(() => {});
  };
  refreshPrelogonInstalledBg(false);

  const prelogonInstanceId = prelogonRescue ? crypto.randomBytes(12).toString("hex") : null;
  let prelogonRescueController = null;
  const listenHost = prelogonRescue ? "127.0.0.1" : primaryListenHost;
  const listenPort = prelogonRescue ? Number(config.prelogon_rescue_listen_port ?? 0) : primaryListenPort;

  const baseRemoteCfg = config.remote_control && typeof config.remote_control === "object" ? { ...config.remote_control } : {};
  if (prelogonRescue) {
    // Defense-in-depth: strip arbitrary command/executable overrides in SYSTEM pre-logon rescue mode
    delete baseRemoteCfg.managed_start_cmd;
    delete baseRemoteCfg.managed_stop_cmd;
    delete baseRemoteCfg.apollo_exe;
    delete baseRemoteCfg.apollo_args;
    delete baseRemoteCfg.ffmpeg_path;
  }

  const gateway = new LocalAppGateway({
    pool,
    authToken,
    internalToken,
    socialReadToken,
    socialService,
    domainService,
    host: listenHost,
    port: listenPort,
    bundleWorkDir: workDir,
    uploadRoot: prelogonRescue
      ? path.join(workDir, "uploads")
      : config.upload_root
        ? path.resolve(config.upload_root)
        : path.join(workDir, "uploads"),
    transferRoot: prelogonRescue
      ? path.join(workDir, "transfer")
      : config.transfer_root
        ? path.resolve(config.transfer_root)
        : path.join(workDir, "transfer"),
    chatThumbsRoot: prelogonRescue
      ? path.join(workDir, "chat-thumbs")
      : config.chat_thumbs_root
        ? path.resolve(config.chat_thumbs_root)
        : path.join(workDir, "chat-thumbs"),
    diagnosticsRoot: prelogonRescue
      ? path.join(workDir, "diagnostics")
      : config.diagnostics_root
        ? path.resolve(config.diagnostics_root)
        : path.join(workDir, "diagnostics"),
    bundleCacheRoot: prelogonRescue
      ? path.join(workDir, "preview-cache")
      : config.bundle_cache_root
        ? path.resolve(config.bundle_cache_root)
        : path.join(workDir, "preview-cache"),
    maxUploadBytes: Number(config.max_upload_bytes ?? 64 * 1024 * 1024),
    uploadCacheBudgetBytes: Number(config.upload_cache_budget_bytes ?? DEFAULT_BRIDGE_UPLOAD_BUDGET_BYTES),
    oversizedUploadBudgetBytes: config.oversized_upload_budget_bytes ?? null,
    transferBudgetBytes: Number(config.transfer_budget_bytes ?? 512 * 1024 * 1024),
    oversizedTransferBudgetBytes: config.oversized_transfer_budget_bytes ?? null,
    chatThumbsBudgetBytes: Number(config.chat_thumbs_budget_bytes ?? DEFAULT_BRIDGE_CHAT_THUMBS_BUDGET_BYTES),
    bundleCacheBudgetBytes: Number(config.bundle_cache_budget_bytes ?? 128 * 1024 * 1024),
    catlinkBundleTtlSec: Number(config.catlink_bundle_ttl_sec ?? 21_600),
    coreBridge,
    metadataBridge,
    pairingProvider,
    ownerSyncEntity: ownerEntity,
    allowedStagedRoots: Array.isArray(config.allowed_staged_roots) ? config.allowed_staged_roots : null,
    ...(typeof config.skip_temp_origin_refs === "boolean" ? { skipTempOriginRefs: config.skip_temp_origin_refs } : {}),
    ...(Array.isArray(config.temp_origin_roots) ? { tempOriginRoots: config.temp_origin_roots } : {}),
    ...(Number.isFinite(Number(config.max_file_origin_refs)) && Number(config.max_file_origin_refs) >= 10
      ? { maxFileOriginRefs: Math.floor(Number(config.max_file_origin_refs)) }
      : {}),
    ...(Number.isFinite(Number(config.max_staged_attachment_bytes)) && Number(config.max_staged_attachment_bytes) >= 1024
      ? { maxStagedAttachmentBytes: Math.floor(Number(config.max_staged_attachment_bytes)) }
      : {}),
    ...(Number.isFinite(Number(config.direct_origin_threshold_bytes)) && Number(config.direct_origin_threshold_bytes) >= 1024
      ? { directOriginThresholdBytes: Math.floor(Number(config.direct_origin_threshold_bytes)) }
      : {}),
    localDisplayName: displayName,
    remoteHostAdapter: config.remote_host_adapter ?? null,
    remoteConfig: {
      ...baseRemoteCfg,
      display_name: displayName,
      ...(prelogonRescue
        ? {
            // Point RemoteHostAdapter at the host's real Apollo manifest directory (read-only)
            // while isolating any temporary cache writes inside the rescue workDir.
            work_dir: baseRemoteCfg.work_dir
              ? path.resolve(baseRemoteCfg.work_dir)
              : path.join(primaryWorkDir, "remote"),
            cache_dir: path.join(workDir, "remote-cache"),
            apollo_service_name: "ApolloService",
            exec_enabled: false,
            terminal_enabled: false,
            ssh_enabled: false,
            aerodesk_handoff_enabled: false,
          }
        : {}),
    },
    lanIpsProvider: discoverPhysicalLanIpv4s,
    lanTlsInfoProvider: () => {
      if (!lanTlsInfo) return null;
      if (lanTlsInfo.is_loopback) return lanTlsInfo;
      return { ...lanTlsInfo, lan_ips: discoverPhysicalLanIpv4s() };
    },
    peerSyncConfig: config.peer_sync && typeof config.peer_sync === "object" ? config.peer_sync : {},
    lockscreenRescue: prelogonRescue,
    prelogonInstanceId,
    prelogonRescueInstalledProvider: ({ forceRefresh = false } = {}) => {
      if (
        forceRefresh ||
        (prelogonInstalledOverride === null &&
          !prelogonRescue &&
          isPrelogonTaskProbeStale(machineId, { taskNames: prelogonTaskNames }))
      ) {
        refreshPrelogonInstalledBg(forceRefresh);
      }
      return prelogonRescueInstalledCached;
    },
    prelogonHandoffHandler: prelogonRescue
      ? async (payload) => {
          if (!prelogonRescueController) return { status: "not_ready", active_tunnels: 0 };
          return await prelogonRescueController.triggerHandoff({
            reason: typeof payload?.reason === "string" && payload.reason.trim() ? payload.reason.trim() : "primary_handoff_post",
          });
        }
      : null,
  });

  gatewayRef = gateway;

  const rpcResponder = new CatLinkRpcResponder({
    pool,
    gateway,
    authToken,
    rpcEntity: rpcPrimary ? rpcEntity : machineRpcEntity,
    rpcEntities: activeRpcEntities,
    rpcPrimary,
    lockscreenRescue: prelogonRescue,
    ownerEntity,
  });

  // Start local gateway, LAN TLS, RPC responder & peerSync BEFORE connecting cloud pool
  // so zero inbound 5G RPC / device presence / RangeSync frames are missed during boot reconciliation.
  await gateway.start();

  // Optional LAN-only pinned-TLS HTTPS+WSS listener for in-home Android/phone instant connectivity
  // Pre-logon rescue mode intentionally skips LAN :19843 so Session 1 full Bridge never hits port conflicts on sign-in.
  if (!prelogonRescue && config.lan_tls?.enabled && config.lan_tls?.key_pem_path && config.lan_tls?.cert_pem_path) {
    const [keyPem, certPem] = await Promise.all([
      fs.readFile(path.resolve(config.lan_tls.key_pem_path), "utf8"),
      fs.readFile(path.resolve(config.lan_tls.cert_pem_path), "utf8"),
    ]);
    const certSha256 = computeCertPemSha256(certPem);
    const srv = https.createServer({ key: keyPem, cert: certPem, minVersion: "TLSv1.2" }, (req, res) => {
      if (!isAllowedLanClientAddress(req.socket?.remoteAddress)) {
        res.writeHead(403, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: false, error_code: "LAN_ONLY", error_message: "Private LAN client required" }));
        return;
      }
      gateway.handleClientHttpRequest(req, res, { source: "lan_tls" }).catch((err) => {
        if (!res.headersSent) {
          const status = mapGatewayErrorToStatus(err);
          res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
          res.end(
            JSON.stringify({
              ok: false,
              error_code: err?.code ?? "INTERNAL_ERROR",
              error_message: err?.message ?? "Error",
              ...(typeof err?.source_machine === "string" && err.source_machine
                ? { source_machine: err.source_machine }
                : {}),
            })
          );
        }
      });
    });
    srv.keepAliveTimeout = 65_000;
    srv.headersTimeout = 70_000;
    srv.requestTimeout = 330_000;
    srv.on("connection", (sock) => {
      lanSockets.add(sock);
      sock.once("close", () => lanSockets.delete(sock));
    });
    srv.on("upgrade", (req, socket, head) => {
      if (!isAllowedLanClientAddress(req.socket?.remoteAddress)) {
        socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
        socket.destroy();
        return;
      }
      gateway.handleClientWsUpgrade(req, socket, head, { source: "lan_tls" });
    });
    const lanPort = Number(config.lan_tls.port ?? 19843);
    const lanHost = config.lan_tls.host || "0.0.0.0";
    await new Promise((resolve, reject) => {
      srv.once("error", reject);
      srv.listen(lanPort, lanHost, () => {
        srv.off("error", reject);
        const addr = srv.address();
        lanServer = srv;
        const isLoopback = lanHost === "127.0.0.1" || lanHost === "::1";
        lanTlsInfo = {
          host: addr.address,
          port: addr.port,
          cert_sha256: certSha256,
          is_loopback: isLoopback,
          lan_ips: isLoopback ? [addr.address] : discoverPhysicalLanIpv4s(),
        };
        resolve();
      });
    });
  }

  wsBroadcaster = (type, data, tgt, opts) => gateway.broadcastExternalEvent(type, data, tgt, opts);

  rpcResponder.start();
  socialService?.start?.();
  domainService?.start?.();
  gateway.peerSync?.start?.();
  if (!prelogonRescue) {
    gateway.warmupAeroDeskHandoff?.();
  }
  metadataBridge?.start();

  // When Session 1 full Bridge starts, immediately signal any running pre-logon rescue process to yield cloud ownership.
  if (!prelogonRescue && config.skip_prelogon_handoff !== true) {
    await requestPrelogonHandoff({
      controlFilePath: prelogonControlFile,
      authToken,
      internalToken,
      machineId,
      reason: "primary_bridge_started",
      timeoutMs: Number(config.prelogon_handoff_timeout_ms ?? 1_500),
    }).catch(() => {});
  }

  // Persist minimal-privilege social_read_token file (NEVER writes auth_token) for local AI read-only CLI
  if (socialEnabled && socialReadToken) {
    const socialTokenFile = config.social_read_token_file
      ? path.resolve(config.social_read_token_file)
      : path.join(workDir, "social-read-token.json");
    await writeFileAtomic(
      socialTokenFile,
      JSON.stringify(
        {
          version: 1,
          machine_id: machineId,
          uid: socialService?.uid ?? null,
          base_url: gateway.baseUrl,
          social_read_token: socialReadToken,
          updated_at: new Date().toISOString(),
        },
        null,
        2
      ) + "\n"
    ).catch(() => {});
  }

  const runtimeInfo = {
    version: 1,
    state: "listening",
    lockscreen_rescue: prelogonRescue,
    ...(prelogonInstanceId ? { instance_id: prelogonInstanceId } : {}),
    pid: process.pid,
    peer_id: pool.peerId,
    machine_id: machineId,
    rpc_primary: rpcPrimary,
    rpc_entities: activeRpcEntities,
    host: gateway.address.address,
    port: gateway.address.port,
    base_url: gateway.baseUrl,
    ws_url: gateway.wsUrl,
    ...(lanTlsInfo ? { lan_tls: lanTlsInfo } : {}),
    started_at: new Date().toISOString(),
  };

  const runtimeFile = !prelogonRescue && config.runtime_file ? path.resolve(config.runtime_file) : null;
  const bootstrapFile = !prelogonRescue && config.bootstrap_file ? path.resolve(config.bootstrap_file) : null;

  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    prelogonRescueController?.close?.();
    coreBridge?.close?.();
    metadataBridge?.close();
    rpcResponder.stop();
    domainService?.close?.();
    socialService?.close?.();
    if (lanServer) {
      for (const s of [...lanSockets]) {
        try {
          s.destroy();
        } catch {}
      }
      lanSockets.clear();
      const srv = lanServer;
      lanServer = null;
      await new Promise((resolve) => srv.close(() => resolve()));
    }
    await gateway.close().catch(() => {});
    await pool.close().catch(() => {});
    domainStore?.close?.();
    socialStore?.close?.();
    ringStore.close();
    if (prelogonRescue) {
      await removePrelogonControlFileIfOwner(prelogonControlFile, process.pid, prelogonInstanceId || "").catch(() => {});
    }
    if (runtimeFile) {
      await writeFileAtomic(
        runtimeFile,
        JSON.stringify({ ...runtimeInfo, state: "stopped", stopped_at: new Date().toISOString() }, null, 2) + "\n"
      ).catch(() => {});
    }
  };

  // Initialize prelogonRescueController & write control file BEFORE pool.start() so an early Session 1 boot
  // during the up-to-3.5s cloud connect window immediately finds and hands off the rescue daemon (zero race).
  if (prelogonRescue) {
    prelogonRescueController = new PrelogonRescueController({
      primaryHost: primaryListenHost,
      primaryPort: config.skip_primary_probe === true ? 0 : primaryListenPort,
      probeIntervalMs: Number(config.prelogon_primary_probe_interval_ms ?? 5_000),
      drainPollMs: Number(config.prelogon_drain_poll_ms ?? 1_500),
      ...(Number.isFinite(Number(config.prelogon_max_drain_ms)) && Number(config.prelogon_max_drain_ms) > 0
        ? { maxDrainMs: Number(config.prelogon_max_drain_ms) }
        : {}),
      enterRemoteHandoffDrain: () => gateway.remoteControl?.enterHandoffDrainMode?.(),
      hasActiveRemoteWork: () => Boolean(gateway.remoteControl?.hasActiveRelayTunnels?.()),
      getActiveRemoteWorkCount: () => Number(gateway.remoteControl?.getActiveRelayTunnelCount?.() ?? 0),
      yieldCloudControl: async () => {
        rpcResponder.stop();
        gateway.peerSync?.close?.();
        await pool.close().catch(() => {});
      },
      onReadyToExit: async ({ reason }) => {
        await close();
        if (typeof config.on_prelogon_exit === "function") {
          config.on_prelogon_exit({ reason });
        }
      },
    });
    gateway.remoteControl?.setOnTunnelIdleCallback?.(() => {
      prelogonRescueController?.notifyRemoteWorkDrained?.();
    });
    await writePrelogonControlFileAtomic(prelogonControlFile, {
      instance_id: prelogonInstanceId,
      machine_id: machineId,
      peer_id: pool.peerId,
      pid: process.pid,
      host: gateway.address.address,
      port: gateway.address.port,
      started_at_ms: Date.now(),
    }).catch(() => {});
    prelogonRescueController.start();
  }

  // Connect cloud pool best-effort after all listeners & rescue handoff hooks are bound (never block loopback startup)
  if (!closed && config.connect_cloud !== false) {
    if (cloudCfg.manifest?.nodes?.length > 0) {
      await pool.start({ waitForAny: true, timeoutMs: Number(config.startup_cloud_wait_ms ?? 3500) }).catch(() => {});
    } else if (isSecretlessTenant) {
      const activeMembership = domainStore?.getActiveTenantMembership?.() ?? null;
      const savedTopo =
        activeMembership?.status === "active"
          ? domainStore?.getTopology?.(activeMembership.domain_id)?.topology ?? null
          : null;
      if (activeMembership?.status === "active" && savedTopo?.nodes?.length > 0) {
        await pool.applyDomainTopology(savedTopo, { awaitFirst: false });
        await pool.start({ waitForAny: true, timeoutMs: Number(config.startup_cloud_wait_ms ?? 3500) }).catch(() => {});
      } else if (activeMembership?.status === "active" && activeMembership?.bootstrap_relays?.length > 0) {
        await pool.setBootstrapRelays(activeMembership.bootstrap_relays, { awaitFirst: false });
        await pool.start({ waitForAny: true, timeoutMs: Number(config.startup_cloud_wait_ms ?? 3500) }).catch(() => {});
      } else if (!activeMembership && Array.isArray(cloudCfg.bootstrap_nodes) && cloudCfg.bootstrap_nodes.length > 0) {
        await pool.setBootstrapRelays(cloudCfg.bootstrap_nodes, { awaitFirst: false });
        await pool.start({ waitForAny: true, timeoutMs: Number(config.startup_cloud_wait_ms ?? 3500) }).catch(() => {});
      } else {
        await pool.start({ waitForAny: false }).catch(() => {});
      }
    }
  }

  // Post-cloud-connect recheck: if Session 1 booted while pool.start() was waiting, trigger immediate handoff now
  if (prelogonRescue && !closed && prelogonRescueController) {
    await prelogonRescueController.checkPrimaryOnce().catch(() => {});
  }

  if (runtimeFile && !closed) {
    await writeFileAtomic(runtimeFile, JSON.stringify(runtimeInfo, null, 2) + "\n");
  }

  // Optional local desktop Tauri auto-discovery bootstrap file (out-of-repo private dir only)
  if (bootstrapFile && !closed) {
    await writeFileAtomic(
      bootstrapFile,
      JSON.stringify(
        {
          gateway_url: gateway.baseUrl,
          auth_token: authToken,
          machine_id: machineId,
          updated_at: new Date().toISOString(),
        },
        null,
        2
      ) + "\n"
    );
  }

  return {
    pool,
    gateway,
    rpcResponder,
    socialService,
    socialStore,
    socialReadToken,
    domainService,
    domainStore,
    coreBridge,
    metadataBridge,
    prelogonRescueController,
    runtimeInfo,
    lanTlsInfo,
    close,
  };
}

async function runMainFromCli() {
  const args = process.argv.slice(2);
  let configPath = null;
  let prelogonRescueFlag = false;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--config" && args[i + 1]) {
      configPath = args[++i];
    } else if (args[i] === "--prelogon-rescue") {
      prelogonRescueFlag = true;
    }
  }
  if (!configPath) {
    console.error("Usage: node src/catlink-bridge.mjs --config <path-to-private-config.json> [--prelogon-rescue]");
    process.exit(2);
  }
  const raw = await fs.readFile(path.resolve(configPath), "utf8");
  const cfg = JSON.parse(raw.replace(/^\uFEFF/, ""));
  if (prelogonRescueFlag) {
    cfg.prelogon_rescue = true;
    cfg.on_prelogon_exit = ({ reason }) => {
      console.log(JSON.stringify({ event: "catlink_prelogon_rescue_exited", ts: new Date().toISOString(), reason }));
      process.exit(0);
    };
  }
  const bridge = await startCatLinkBridge(cfg);
  if (bridge.skipped) {
    console.log(JSON.stringify({ event: "catlink_prelogon_rescue_skipped", ts: new Date().toISOString(), ...bridge.runtimeInfo }));
    process.exit(0);
  }
  console.log(JSON.stringify({ event: "catlink_bridge_listening", ...bridge.runtimeInfo }));

  // Lightweight throttled cloud-pool diagnostics in bridge.log for rapid WAN-flap forensics
  const lastErrLogAt = new Map();
  bridge.pool.on("node_connected", ({ nodeId, endpoint, promoted }) => {
    lastErrLogAt.delete(nodeId);
    console.error(
      JSON.stringify({
        event: "cloud_node_connected",
        ts: new Date().toISOString(),
        node_id: nodeId,
        port: endpoint?.port ?? null,
        ...(promoted ? { promoted: true } : {}),
      })
    );
  });
  bridge.pool.on("node_disconnected", ({ nodeId, reason }) => {
    console.error(
      JSON.stringify({
        event: "cloud_node_disconnected",
        ts: new Date().toISOString(),
        node_id: nodeId,
        ...(reason ? { reason } : {}),
      })
    );
  });
  bridge.pool.on("node_connect_error", ({ nodeId, error }) => {
    const code = error?.code ?? "CONNECT_ERROR";
    const key = `${nodeId}:${code}`;
    const now = Date.now();
    if (now - (lastErrLogAt.get(key) ?? 0) < 60_000) return;
    lastErrLogAt.set(key, now);
    console.error(
      JSON.stringify({
        event: "cloud_node_connect_error",
        ts: new Date().toISOString(),
        node_id: nodeId,
        code,
        message: String(error?.message ?? "").slice(0, 200),
      })
    );
  });
  bridge.pool.on("primary_probe_error", ({ nodeId, endpoint, code, message, failures }) => {
    const errCode = code ?? "PRIMARY_PROBE_FAILED";
    const key = `probe:${nodeId}:${errCode}`;
    const now = Date.now();
    if (now - (lastErrLogAt.get(key) ?? 0) < 60_000) return;
    lastErrLogAt.set(key, now);
    console.error(
      JSON.stringify({
        event: "cloud_primary_probe_error",
        ts: new Date().toISOString(),
        node_id: nodeId,
        port: endpoint?.port ?? null,
        code: errCode,
        failures: Number(failures ?? 0),
        message: String(message ?? "").slice(0, 200),
      })
    );
  });
  bridge.pool.on("security_warning", (warn) => {
    console.error(
      JSON.stringify({
        event: "cloud_security_warning",
        ts: new Date().toISOString(),
        code: warn?.code ?? "SECURITY_WARNING",
        node_id: warn?.nodeId ?? null,
        port: warn?.endpoint?.port ?? null,
      })
    );
  });

  // Zero-overhead event-loop stall watchdog (silent when healthy; logs once per 30s if lag >= 3s)
  let lastTickAt = performance.now();
  let lastStallLogAt = 0;
  const stallWatchdog = setInterval(() => {
    const nowPerf = performance.now();
    const lagMs = Math.round(nowPerf - lastTickAt - 5_000);
    lastTickAt = nowPerf;
    if (lagMs >= 3_000) {
      const nowWall = Date.now();
      if (nowWall - lastStallLogAt >= 30_000) {
        lastStallLogAt = nowWall;
        const mem = process.memoryUsage();
        console.error(
          JSON.stringify({
            event: "event_loop_stall",
            ts: new Date(nowWall).toISOString(),
            lag_ms: lagMs,
            rss_mib: Number((mem.rss / (1024 * 1024)).toFixed(1)),
            heap_mib: Number((mem.heapUsed / (1024 * 1024)).toFixed(1)),
          })
        );
      }
    }
  }, 5_000);
  stallWatchdog.unref?.();

  let shuttingDown = false;
  const handleExit = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    clearInterval(stallWatchdog);
    void bridge.close().finally(() => process.exit(0));
  };
  process.once("SIGINT", handleExit);
  process.once("SIGTERM", handleExit);
}

const isDirectEntry =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isDirectEntry) {
  runMainFromCli().catch((err) => {
    console.error(JSON.stringify({ event: "catlink_bridge_fatal", code: err?.code ?? "FATAL", message: err?.message ?? String(err) }));
    process.exit(1);
  });
}
