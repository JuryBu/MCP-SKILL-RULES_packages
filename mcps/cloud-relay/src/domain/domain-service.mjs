import crypto from "node:crypto";
import { createRelayError, NODE_STATES } from "../protocol.mjs";
import { verifyDeviceCert } from "../social/identity-crypto.mjs";
import {
  DEFAULT_OPERATOR_PERMS,
  decodeArrayAccessPassA1,
  deriveDomainSafetyCode,
  encodeArrayAccessPassA1,
  signAuthV3,
  signDelegationCert,
  signDomainControl,
  signDomainTopology,
  signTenantKickNotice,
  verifyDelegationCert,
  verifyDomainTopology,
  verifyTenantGrantCert,
  verifyTenantKickNotice,
} from "./domain-crypto.mjs";

const TOPOLOGY_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
const TOPOLOGY_AUTO_RENEW_THRESHOLD_MS = 7 * 24 * 60 * 60 * 1000; // renew silently 7 days before expiry
const GRANT_AUTO_REFRESH_THRESHOLD_MS = 48 * 60 * 60 * 1000; // refresh tenant grant <48h before expiry
const MAINTENANCE_INTERVAL_MS = 30 * 60 * 1000; // 30 minutes
const DEFAULT_TENANT_QUOTA_BYTES = 256 * 1024 * 1024;
const DEFAULT_GUEST_POOL_QUOTA_BYTES = 512 * 1024 * 1024;

const FULL_ROOT_PERMS = Object.freeze([
  "issue_pass",
  "kick_tenant",
  "manage_delegations",
  "manage_federation",
  "manage_nodes",
  "revoke_pass",
  "set_quota",
]);

function zeroBuf(buf) {
  if (Buffer.isBuffer(buf)) {
    try {
      buf.fill(0);
    } catch {}
  }
}

function selectPreferredEndpoint(node) {
  const eps = Array.isArray(node?.endpoints) ? node.endpoints.filter((e) => e && e.host && e.port) : [];
  if (eps.length === 0) return null;
  const hi = eps.find((e) => Boolean(e.high_bandwidth));
  return hi ?? eps[0];
}

function buildBootstrapRelaysFromTopology(topo) {
  const out = [];
  for (const n of Array.isArray(topo?.nodes) ? topo.nodes : []) {
    if (!n || (n.state && n.state !== NODE_STATES.ACTIVE && n.state !== "ACTIVE")) continue;
    const ep = selectPreferredEndpoint(n);
    if (!ep || !n.cert_sha256) continue;
    out.push({
      node_id: n.node_id,
      host: ep.host,
      port: Number(ep.port),
      cert_sha256: String(n.cert_sha256).toLowerCase(),
      sni: ep.servername || ep.sni || "catrelay-v1.internal",
    });
  }
  return out;
}

/**
 * CatLink v3.0 Logical Array & Zero-Trust Multi-Tenant Coordinator (`DomainService`).
 *
 * Security invariants:
 * - Local `domain_root_sk` is strictly unlocked ONLY on loopback admin invocations (enforced by router).
 * - Secondary/mobile devices NEVER receive `domain_root_sk`; they receive a revocable `AdminDelegationCert`
 *   delivered via E2EE `account_sync_v2(op="sync_domain_operator_cert")` and talk directly to clouds via `0x60`.
 * - Secretless tenants join via `catlink://a1#`, persist `TenantGrantCert` + verified `DomainTopology`,
 *   auto-follow cloud hot-swaps, and can self-service leave while keeping 100% of local chat history.
 */
export class DomainService {
  #pool;
  #store;
  #socialService;
  #broadcastWs;
  #poolHandlers = [];
  #maintenanceTimer = null;
  #pendingJoinPass = null; // { uri, decoded }
  #lastJoinAuthError = null;
  #closed = false;

  constructor({ pool, store, socialService = null, broadcastWs = () => {} }) {
    if (!pool || !store) {
      throw createRelayError("DOMAIN_SERVICE_INVALID", "DomainService requires pool and store");
    }
    this.#pool = pool;
    this.#store = store;
    this.#socialService = socialService ?? null;
    this.#broadcastWs = typeof broadcastWs === "function" ? broadcastWs : () => {};
  }

  get store() {
    return this.#store;
  }

  /**
   * Returns the active domain_id known to this Bridge (from local root key, active tenant membership,
   * stored topology, or live cloud hello metadata).
   */
  getActiveDomainId() {
    if (this.#pendingJoinPass?.decoded?.domain_id) {
      return this.#pendingJoinPass.decoded.domain_id;
    }
    const membership = this.#store.getActiveTenantMembership();
    if (membership?.domain_id) return membership.domain_id;
    const rootRec = this.#store.getPrimaryRootRecord();
    if (rootRec?.domain_id) return rootRec.domain_id;
    // In secretless tenant mode, do NOT treat left/kicked historical topologies as an active domain!
    if (!this.#pool.hasClusterSecret && this.#pool.isTenantMode) {
      const id = this.#socialService?.store?.getIdentity?.() ?? null;
      if (id?.device_cert?.device_ed25519_pk) {
        const activeDel = this.#store
          .listDelegations()
          .find(
            (d) =>
              !d.revoked &&
              String(d.delegatee_pk || "").toLowerCase() === String(id.device_cert.device_ed25519_pk).toLowerCase()
          );
        if (activeDel?.domain_id) return activeDel.domain_id;
      }
      return null;
    }
    const topos = this.#store.listTopologies();
    if (topos.length > 0) return topos[0].domain_id;
    for (const n of this.#pool.getNodeHelloMetadata()) {
      if (n.authenticated && n.domain_id) return n.domain_id;
    }
    return null;
  }

  getActiveTopology() {
    const domainId = this.getActiveDomainId();
    if (!domainId) return null;
    const saved = this.#store.getTopology(domainId);
    if (saved?.topology) return saved.topology;
    for (const n of this.#pool.getNodeHelloMetadata()) {
      if (n.authenticated && n.domain_context?.domain_topology?.domain_id === domainId) {
        return n.domain_context.domain_topology;
      }
    }
    return null;
  }

  /**
   * Composes v2 social auth with v3 `tenant_ed25519_v3` & `operator_delegation_cert`
   * so `CloudNodeConnection` seamlessly authenticates as:
   * - `owner_dual_v2` (when `pool.hasClusterSecret`)
   * - `tenant_ed25519_v3` (when secretless and joining via `a1#` or holding an active `TenantGrantCert`)
   * - `user_ed25519_v2` (plain social friend fallback)
   */
  getCombinedAuthProvider() {
    const baseProvider = this.#socialService?.getSocialAuthProvider?.() ?? null;
    return async (ctx) => {
      const base = baseProvider ? await baseProvider(ctx) : null;
      if (!base) return null;
      const id = this.#socialService?.store?.getIdentity?.({ includeSecrets: true }) ?? null;
      const activeDomainId = this.getActiveDomainId();
      let operatorCert = null;
      if (activeDomainId && id?.device_cert?.device_ed25519_pk) {
        const candidate = this.#store.getActiveDelegationForDelegatee(
          activeDomainId,
          id.device_cert.device_ed25519_pk
        );
        if (candidate) {
          const topo = this.#store.getTopology(activeDomainId)?.topology;
          const revoked = Array.isArray(topo?.revoked_delegations) && topo.revoked_delegations.includes(candidate.delegation_id);
          if (!revoked) operatorCert = candidate;
        }
      }

      if (this.#pool.hasClusterSecret) {
        return {
          ...base,
          ...(operatorCert ? { operator_delegation_cert: operatorCert } : {}),
        };
      }

      // Secretless tenant mode: attach pending a1# pass OR persisted TenantGrantCert.
      // During explicit joinArray(), NEVER reuse a stale pre-existing grant_cert from store;
      // only reuse a brand-new TenantGrantCert returned by the first node authenticated in THIS join attempt
      // so sibling nodes roam without double-consuming a max_uses=1 a1# pass.
      const pendingPass = this.#pendingJoinPass;
      const membership = !pendingPass ? this.#store.getActiveTenantMembership() : null;
      const liveGrantFromFirstNode = pendingPass
        ? this.#pool
            .getNodeHelloMetadata()
            .find(
              (n) =>
                n.authenticated &&
                n.auth_mode === "tenant_ed25519_v3" &&
                n.domain_id === pendingPass.decoded.domain_id &&
                n.domain_context?.tenant_grant_cert?.uid === id?.uid
            )?.domain_context?.tenant_grant_cert ?? null
        : null;
      const grantCert = pendingPass
        ? liveGrantFromFirstNode
        : membership?.status === "active" && membership?.grant_cert?.exp_ms > Date.now()
          ? membership.grant_cert
          : null;
      const usePendingPass = Boolean(pendingPass && !grantCert);
      const targetDomainId = pendingPass?.decoded?.domain_id ?? membership?.domain_id ?? null;

      if ((usePendingPass || grantCert) && targetDomainId && id?.device_sk_raw) {
        return {
          ...base,
          auth_mode: "tenant_ed25519_v3",
          domain_id: targetDomainId,
          pass_or_grant_id: usePendingPass ? pendingPass.decoded.pass_id : grantCert?.grant_id ?? "",
          ...(usePendingPass ? { access_pass_a1: pendingPass.uri } : {}),
          ...(!usePendingPass && grantCert ? { tenant_grant_cert: grantCert } : {}),
          ...(operatorCert ? { operator_delegation_cert: operatorCert } : {}),
          signTenantAuthV3: (params) => signAuthV3(id.device_sk_raw, params),
        };
      }

      return {
        ...base,
        ...(operatorCert ? { operator_delegation_cert: operatorCert } : {}),
      };
    };
  }

  start() {
    this.#unbindPool();
    const bind = (ev, fn) => {
      this.#pool.on(ev, fn);
      this.#poolHandlers.push({ ev, fn });
    };

    bind("domain_topology_update", ({ nodeId, topology, fromAuthOk, domainContext }) => {
      if (this.#closed) return;
      void this.#handleInboundTopology({ nodeId, topology, fromAuthOk, domainContext }).catch(() => {});
    });

    bind("domain_event", (ev) => {
      if (this.#closed) return;
      void this.#handleInboundDomainEvent(ev).catch(() => {});
    });

    bind("node_connect_error", ({ nodeId, error }) => {
      if (this.#closed || !this.#pendingJoinPass) return;
      if (error) {
        this.#lastJoinAuthError = error;
      }
    });

    if (this.#socialService && typeof this.#socialService.setDomainOperatorCertHandler === "function") {
      this.#socialService.setDomainOperatorCertHandler((payload) => this.handleInboundOperatorCertSync(payload));
    }

    this.#maintenanceTimer = setInterval(() => {
      if (this.#closed) return;
      void this.#runMaintenanceTick().catch(() => {});
    }, MAINTENANCE_INTERVAL_MS);
    this.#maintenanceTimer.unref?.();
  }

  close() {
    this.#closed = true;
    this.#unbindPool();
    this.#socialService?.setDomainOperatorCertHandler?.(null);
    if (this.#maintenanceTimer) {
      clearInterval(this.#maintenanceTimer);
      this.#maintenanceTimer = null;
    }
  }

  #unbindPool() {
    for (const { ev, fn } of this.#poolHandlers) {
      this.#pool.off(ev, fn);
    }
    this.#poolHandlers = [];
  }

  // ---- Inbound Pool & Account Sync Handlers ----

  async #handleInboundTopology({ nodeId = null, topology, fromAuthOk = false, domainContext = null }) {
    if (!topology || typeof topology !== "object" || !topology.domain_id) return;

    // Hard anti-hijack anchor check: NEVER accept TOFU topology for an unanchored/foreign domain_id!
    let anchorDomainId = null;
    let expectedRootPk = null;
    if (this.#pendingJoinPass?.decoded?.domain_id) {
      anchorDomainId = this.#pendingJoinPass.decoded.domain_id;
      expectedRootPk = this.#pendingJoinPass.decoded.domain_root_pk;
    } else {
      const rootRec = this.#store.getPrimaryRootRecord();
      const activeMem = this.#store.getActiveTenantMembership();
      if (rootRec?.domain_id) {
        anchorDomainId = rootRec.domain_id;
        expectedRootPk = rootRec.domain_root_pk;
      } else if (activeMem?.domain_id) {
        anchorDomainId = activeMem.domain_id;
        expectedRootPk = activeMem.domain_root_pk;
      } else if (this.#pool.hasClusterSecret) {
        // Owner secondary host (e.g. Training PC) without local root_sk: anchor to already-stored topology or owner_dual_v2 AuthOkV2
        const existing = this.#store.getTopology(topology.domain_id);
        if (existing?.domain_root_pk) {
          anchorDomainId = existing.domain_id;
          expectedRootPk = existing.domain_root_pk;
        } else if (fromAuthOk && this.#store.listTopologies().length === 0 && topology.domain_root_pk) {
          anchorDomainId = topology.domain_id;
          expectedRootPk = topology.domain_root_pk;
        }
      }
    }

    if (!anchorDomainId || !expectedRootPk || topology.domain_id !== anchorDomainId) {
      return;
    }

    let saved;
    try {
      saved = this.#store.saveVerifiedTopology(topology, { expectedRootPkHex: expectedRootPk });
    } catch {
      return;
    }

    // Only update live CloudNodeConnection domain metadata AFTER signature & trust-root verification passes!
    this.#pool.acceptVerifiedDomainTopology?.(nodeId, saved.current);

    // If CloudNodeConnection received a fresh TenantGrantCert inside AuthOkV2.domain_context, persist it!
    const uid = this.#socialService?.uid ?? null;
    if (fromAuthOk && domainContext?.tenant_grant_cert && uid) {
      const grant = domainContext.tenant_grant_cert;
      const allowedPks = this.#collectAllowedNodePks(saved.current);
      if (
        verifyTenantGrantCert(grant, allowedPks) &&
        grant.uid === uid &&
        grant.domain_id === topology.domain_id &&
        Number(grant.exp_ms || 0) > Date.now()
      ) {
        this.#store.upsertTenantMembership({
          domainId: topology.domain_id,
          domainRootPk: topology.domain_root_pk,
          displayName: topology.display_name || "",
          uid,
          status: "active",
          scope: grant.scope || "full_tenant",
          allowRemoteRelay: Boolean(grant.allow_remote_relay),
          grantCert: grant,
          bootstrapRelays: buildBootstrapRelaysFromTopology(saved.current),
          quotaUsage: domainContext.quota_usage ?? {},
        });
      }
    }

    // Check if any locally stored delegations were revoked in the updated topology
    if (Array.isArray(saved.current?.revoked_delegations)) {
      for (const did of saved.current.revoked_delegations) {
        this.#store.revokeDelegation(did, { domainId: saved.current.domain_id });
      }
    }

    if (saved.accepted) {
      // During explicit joinArray(), persist verified topology/grant first and defer pool topology reconciliation
      // until joinArray() finishes persisting membership and clearing #pendingJoinPass (avoids tearing down Node 1 mid-join).
      if (!this.#pendingJoinPass) {
        await this.#pool.applyDomainTopology(saved.current, { awaitFirst: false }).catch(() => {});
      }
      this.#broadcastWs({ type: "domain_topology_updated", data: saved.current });
      this.#broadcastWs({ type: "array_status_updated", data: this.getArrayStatus() });
    }
  }

  async #handleInboundDomainEvent(ev) {
    const kind = String(ev?.event ?? ev?.event_type ?? ev?.kind ?? "");
    const domainId = String(ev?.domain_id ?? this.getActiveDomainId() ?? "");
    const data =
      ev?.payload && typeof ev.payload === "object"
        ? ev.payload
        : ev?.data && typeof ev.data === "object"
          ? ev.data
          : {};

    if (kind === "tenant_grant_updated") {
      const grant = data.tenant_grant_cert;
      const topo = this.#store.getTopology(domainId)?.topology ?? this.getActiveTopology();
      const uid = this.#socialService?.uid ?? null;
      const prev = domainId ? this.#store.getTenantMembership(domainId) : null;
      const prevRejoinEpoch = Number(prev?.grant_cert?.rejoin_epoch ?? 0);
      if (
        grant &&
        topo &&
        uid &&
        grant.uid === uid &&
        grant.domain_id === topo.domain_id &&
        Number(grant.exp_ms || 0) > Date.now() &&
        Number(grant.rejoin_epoch ?? 0) >= prevRejoinEpoch
      ) {
        const allowedPks = this.#collectAllowedNodePks(topo);
        if (verifyTenantGrantCert(grant, allowedPks)) {
          this.#store.upsertTenantMembership({
            domainId: topo.domain_id,
            domainRootPk: topo.domain_root_pk,
            displayName: topo.display_name || "",
            uid,
            status: "active",
            scope: grant.scope || "full_tenant",
            allowRemoteRelay: Boolean(grant.allow_remote_relay),
            grantCert: grant,
            bootstrapRelays: buildBootstrapRelaysFromTopology(topo),
          });
        }
      }
      this.#broadcastWs({ type: "array_status_updated", data: this.getArrayStatus() });
      return;
    }

    if (kind === "tenant_kicked") {
      const targetUid = String(data.target_uid ?? data.uid ?? "");
      const selfUid = this.#socialService?.uid ?? null;
      if (!selfUid || (targetUid && targetUid !== selfUid)) return;
      const activeDomainId = this.getActiveDomainId();
      if (!activeDomainId || (domainId && domainId !== activeDomainId)) return;
      const topo = this.#store.getTopology(activeDomainId)?.topology ?? this.getActiveTopology();
      const rootPk = topo?.domain_root_pk ?? this.#store.getTenantMembership(activeDomainId)?.domain_root_pk ?? null;
      if (!rootPk) return;

      // Cryptographically verify signed TenantKickNotice against anchored domain_root_pk so a single compromised
      // cloud node CANNOT forge an unsigned 0x63 event to disconnect a healthy tenant from all sibling clouds!
      const notice = data.kick_notice;
      const nowSec = Math.floor(Date.now() / 1000);
      const verified =
        notice &&
        notice.target_uid === selfUid &&
        notice.domain_id === activeDomainId &&
        verifyTenantKickNotice(notice, rootPk, {
          nowSec,
          revokedDelegations: topo?.revoked_delegations ?? [],
        });
      if (!verified) {
        return;
      }

      this.#store.markTenantMembershipLeft(activeDomainId, { kicked: true, nowMs: Date.now() });
      if (this.#pool.isTenantMode) {
        await this.#pool.disconnectAllNodes({ clearManifest: true }).catch(() => {});
      }
      this.#broadcastWs({
        type: "tenant_kicked",
        data: { domain_id: activeDomainId, target_uid: selfUid, kicked_at_ms: Number(notice.kicked_at_ms || Date.now()) },
      });
      this.#broadcastWs({ type: "array_status_updated", data: this.getArrayStatus() });
      return;
    }

    if (kind === "delegation_revoked") {
      const delegationId = String(data.delegation_id ?? "");
      if (!delegationId) return;
      const activeDomainId = this.getActiveDomainId();
      // Only commit local revocation if corroborated by a verified signed topology or by an explicit multi-cloud check
      if (data.domain_topology && activeDomainId) {
        await this.#handleInboundTopology({ nodeId: ev?.nodeId ?? null, topology: data.domain_topology, fromAuthOk: false });
      }
      const topo = activeDomainId ? this.#store.getTopology(activeDomainId)?.topology : null;
      const inSignedTopo = Array.isArray(topo?.revoked_delegations) && topo.revoked_delegations.includes(delegationId);
      if (inSignedTopo) {
        this.#store.revokeDelegation(delegationId, { domainId: activeDomainId });
        this.#broadcastWs({
          type: "delegation_revoked",
          data: { domain_id: activeDomainId, delegation_id: delegationId, delegatee_pk: data.delegatee_pk ?? null },
        });
        this.#broadcastWs({ type: "array_status_updated", data: this.getArrayStatus() });
      }
    }
  }

  /**
   * Handles inbound E2EE `account_sync_v2(op="sync_domain_operator_cert")` from the owner's primary PC
   * so secondary/mobile devices automatically receive their verified `AdminDelegationCert`.
   */
  async handleInboundOperatorCertSync(payload) {
    const cert = payload?.delegation_cert;
    if (!cert || typeof cert !== "object" || !cert.domain_id || !cert.delegator_root_pk) return false;
    // Strictly enforce kind === "domain_operator" (never accept cross_domain_delegate / manage_delegations via account sync!)
    if (cert.kind !== "domain_operator") return false;
    const id = this.#socialService?.store?.getIdentity?.() ?? null;
    const selfDevPk = id?.device_cert?.device_ed25519_pk ? String(id.device_cert.device_ed25519_pk).toLowerCase() : "";
    if (!selfDevPk || String(cert.delegatee_pk || "").toLowerCase() !== selfDevPk) return false;

    // Anchor check: do NOT let a compromised sibling device overwrite our anchored root/tenant domain!
    const existingRoot = this.#store.getPrimaryRootRecord();
    const existingMem = this.#store.getActiveTenantMembership();
    if (existingRoot && existingRoot.domain_id !== cert.domain_id) return false;
    if (existingMem && existingMem.domain_id !== cert.domain_id) return false;

    const existingTopo = this.#store.getTopology(cert.domain_id);
    const knownRootPk =
      existingRoot?.domain_root_pk ??
      existingMem?.domain_root_pk ??
      existingTopo?.domain_root_pk ??
      (this.#pool.hasClusterSecret ? cert.delegator_root_pk : null);
    if (!knownRootPk || String(cert.delegator_root_pk).toLowerCase() !== String(knownRootPk).toLowerCase()) {
      return false;
    }

    const topo = payload?.domain_topology;
    if (topo && topo.domain_id === cert.domain_id && verifyDomainTopology(topo, knownRootPk)) {
      try {
        this.#store.saveVerifiedTopology(topo, { expectedRootPkHex: knownRootPk });
      } catch {
        // Ignore stale topology
      }
    }
    const latestTopo = this.#store.getTopology(cert.domain_id)?.topology ?? null;
    if (Array.isArray(latestTopo?.revoked_delegations) && latestTopo.revoked_delegations.includes(cert.delegation_id)) {
      this.#store.revokeDelegation(cert.delegation_id, { domainId: cert.domain_id });
      return false;
    }
    const existingLocal = this.#store.listDelegations(cert.domain_id).find((d) => d.delegation_id === cert.delegation_id);
    if (existingLocal?.revoked) return false;

    const nowSec = Math.floor(Date.now() / 1000);
    const ver = verifyDelegationCert(cert, knownRootPk, { nowSec });
    if (!ver.ok) return false;

    this.#store.saveDelegation(cert);
    this.#broadcastWs({ type: "array_status_updated", data: this.getArrayStatus() });
    const hasLiveRole = this.#pool
      .getNodeHelloMetadata()
      .some((n) => n.authenticated && n.domain_context?.admin_role && n.domain_context.admin_role !== "none");
    if (!hasLiveRole && typeof this.#pool.reconnectAllNodes === "function") {
      void this.#pool.reconnectAllNodes({ sequentialFirst: false }).catch(() => {});
    }
    return true;
  }

  #collectAllowedNodePks(topo) {
    const compromised = new Set(
      (Array.isArray(topo?.compromised_node_pks) ? topo.compromised_node_pks : []).map((s) => String(s).toLowerCase())
    );
    const allowed = [];
    for (const n of Array.isArray(topo?.nodes) ? topo.nodes : []) {
      for (const pk of [n?.node_ed25519_pk, n?.prev_node_ed25519_pk]) {
        if (typeof pk === "string" && pk.length === 64) {
          const norm = pk.toLowerCase();
          if (!compromised.has(norm)) allowed.push(norm);
        }
      }
    }
    return allowed;
  }

  async #runMaintenanceTick() {
    const now = Date.now();
    // 1. Auto-renew DomainTopology silently 7 days before expiry when local domain_root_sk is present
    const rootRec = this.#store.getPrimaryRootRecord();
    if (rootRec && this.#pool.getV2AuthenticatedConnections().length > 0) {
      const saved = this.#store.getTopology(rootRec.domain_id);
      if (saved?.topology?.expires_at_ms && saved.topology.expires_at_ms - now < TOPOLOGY_AUTO_RENEW_THRESHOLD_MS) {
        await this.syncTopology().catch(() => {});
      }
    }
    // 2. Auto-refresh TenantGrantCert silently when <48h remaining
    const membership = this.#store.getActiveTenantMembership();
    if (
      membership?.grant_cert?.exp_ms &&
      membership.grant_cert.exp_ms - now < GRANT_AUTO_REFRESH_THRESHOLD_MS &&
      this.#pool.getV2AuthenticatedConnections().length > 0
    ) {
      const res = await this.#pool.sendDomainControl("refresh_tenant_grant", {}).catch(() => null);
      const nextGrant = res?.data?.tenant_grant_cert;
      const topo = this.#store.getTopology(membership.domain_id)?.topology;
      if (nextGrant && topo && verifyTenantGrantCert(nextGrant, this.#collectAllowedNodePks(topo))) {
        this.#store.upsertTenantMembership({
          domainId: membership.domain_id,
          domainRootPk: membership.domain_root_pk,
          displayName: membership.display_name,
          uid: membership.uid,
          status: "active",
          scope: nextGrant.scope || membership.scope,
          allowRemoteRelay: Boolean(nextGrant.allow_remote_relay),
          grantCert: nextGrant,
          bootstrapRelays: membership.bootstrap_relays,
          quotaUsage: membership.quota_usage,
        });
      }
    }
  }

  // ---- Public / Tenant Views (`GET /api/v1/array/status`, `bootstrap.array_summary`, `pass/inspect`, `join`, `leave`) ----

  #resolveLocalRoleAndPermissions(domainId, topo) {
    if (!domainId) return { admin_role: "none", admin_permissions: [] };
    const hasLocalRoot = Boolean(this.#store.getRootRecord(domainId));
    if (hasLocalRoot || this.#pool.hasClusterSecret) {
      return { admin_role: "domain_root", admin_permissions: [...FULL_ROOT_PERMS] };
    }
    const id = this.#socialService?.store?.getIdentity?.() ?? null;
    if (id?.device_cert?.device_ed25519_pk) {
      const del = this.#store.getActiveDelegationForDelegatee(domainId, id.device_cert.device_ed25519_pk);
      if (del) {
        const revoked = Array.isArray(topo?.revoked_delegations) && topo.revoked_delegations.includes(del.delegation_id);
        if (!revoked) {
          return {
            admin_role: del.kind === "cross_domain_delegate" ? "delegated_admin" : "domain_operator",
            admin_permissions: Array.isArray(del.permissions) ? [...del.permissions] : [],
          };
        }
      }
    }
    for (const n of this.#pool.getNodeHelloMetadata()) {
      if (n.authenticated && n.domain_context?.admin_role && n.domain_context.admin_role !== "none") {
        return {
          admin_role: n.domain_context.admin_role,
          admin_permissions: Array.isArray(n.domain_context.admin_permissions)
            ? [...n.domain_context.admin_permissions]
            : [],
        };
      }
    }
    return { admin_role: "none", admin_permissions: [] };
  }

  getArrayStatus() {
    const domainId = this.getActiveDomainId();
    const topo = this.getActiveTopology();
    const rootRec = domainId ? this.#store.getRootRecord(domainId) : this.#store.getPrimaryRootRecord();
    const membership = domainId ? this.#store.getTenantMembership(domainId) : this.#store.getActiveTenantMembership();
    const nodesMeta = this.#pool.getNodeHelloMetadata();
    const connectedNodes = nodesMeta.filter((n) => n.authenticated);
    const { admin_role, admin_permissions } = this.#resolveLocalRoleAndPermissions(domainId, topo);

    const domainRootPk = topo?.domain_root_pk ?? rootRec?.domain_root_pk ?? membership?.domain_root_pk ?? null;
    const safetyCode = domainRootPk ? deriveDomainSafetyCode(domainRootPk) : null;
    const displayName = topo?.display_name || rootRec?.display_name || membership?.display_name || "";

    let quotaUsage = membership?.quota_usage ?? null;
    for (const n of connectedNodes) {
      if (n.domain_context?.quota_usage) {
        quotaUsage = n.domain_context.quota_usage;
        break;
      }
    }

    const scope = this.#pool.hasClusterSecret
      ? "owner"
      : membership?.scope ?? (membership?.grant_cert?.scope || "none");
    const allowRemoteRelay = this.#pool.hasClusterSecret
      ? true
      : Boolean(membership?.allow_remote_relay ?? membership?.grant_cert?.allow_remote_relay);

    return {
      initialized: Boolean(topo || domainId),
      mode: this.#pool.hasClusterSecret ? "owner_root" : this.#pool.isTenantMode ? "tenant" : "uninitialized",
      domain_id: domainId,
      domain_root_pk: domainRootPk,
      domain_safety_code: safetyCode,
      display_name: displayName,
      epoch: topo ? Number(topo.epoch) : 0,
      has_local_root_key: Boolean(rootRec),
      admin_role,
      admin_permissions,
      status: this.#pool.hasClusterSecret ? "active" : membership?.status ?? "unjoined",
      scope,
      allow_remote_relay: allowRemoteRelay,
      connected_nodes_count: connectedNodes.length,
      nodes: nodesMeta.map((n) => ({
        node_id: n.node_id,
        state: n.state,
        connected: n.connected,
        authenticated: n.authenticated,
        auth_mode: n.auth_mode,
        node_ed25519_pk: n.node_ed25519_pk,
        domain_id: n.domain_id,
        domain_epoch: n.domain_epoch,
      })),
      quota_usage: quotaUsage,
      grant_cert_expires_at_ms: membership?.grant_cert?.exp_ms ?? null,
      topology_expires_at_ms: topo?.expires_at_ms ?? null,
    };
  }

  getBootstrapArraySummary() {
    const st = this.getArrayStatus();
    return {
      domain_id: st.domain_id,
      display_name: st.display_name,
      domain_safety_code: st.domain_safety_code,
      admin_role: st.admin_role,
      admin_permissions: st.admin_permissions,
      scope: st.scope,
      allow_remote_relay: st.allow_remote_relay,
      connected_nodes_count: st.connected_nodes_count,
    };
  }

  inspectAccessPass(a1Uri) {
    const decoded = decodeArrayAccessPassA1(a1Uri);
    const nowSec = Math.floor(Date.now() / 1000);
    const expired = nowSec > decoded.exp_sec;
    const notYetValid = decoded.issued_at_sec > nowSec + 300;
    return {
      valid: !expired && !notYetValid,
      expired,
      not_yet_valid: notYetValid,
      ttl_remaining_sec: Math.max(0, decoded.exp_sec - nowSec),
      domain_id: decoded.domain_id,
      domain_root_pk: decoded.domain_root_pk,
      domain_safety_code: decoded.domain_safety_code,
      domain_name: decoded.domain_name,
      pass_id: decoded.pass_id,
      label: decoded.label,
      scope: decoded.scope,
      allow_full_tenant: decoded.allow_full_tenant,
      allow_remote_relay: decoded.allow_remote_relay,
      quota_mb: decoded.quota_mb,
      max_uses: decoded.max_uses,
      bound_uid: decoded.bound_uid,
      issued_at_sec: decoded.issued_at_sec,
      exp_sec: decoded.exp_sec,
      signed_by_operator: decoded.signed_by_operator,
      bootstrap_nodes: decoded.bootstrap_nodes,
    };
  }

  async joinArray({ accessPassA1 }) {
    if (this.#pool.hasClusterSecret) {
      throw createRelayError(
        "OWNER_MODE_CANNOT_JOIN_AS_TENANT",
        "Owner Bridge holding cluster_secret cannot join another logical array as a guest tenant"
      );
    }
    const rawUri = String(accessPassA1 ?? "").trim();
    if (!rawUri) {
      throw createRelayError("A1_INVALID", "access_pass_a1 is required");
    }
    const decoded = decodeArrayAccessPassA1(rawUri);
    const nowSec = Math.floor(Date.now() / 1000);
    if (nowSec > decoded.exp_sec) {
      throw createRelayError("PASS_EXPIRED", "Array access pass has expired");
    }
    if (decoded.issued_at_sec > nowSec + 300) {
      throw createRelayError("A1_INVALID", "Array access pass issued_at_sec is too far in the future");
    }
    const id = this.#socialService?.store?.getIdentity?.() ?? null;
    if (!id?.uid) {
      throw createRelayError("SOCIAL_IDENTITY_NOT_INITIALIZED", "Local social identity is required to join a logical array");
    }
    if (decoded.bound_uid && decoded.bound_uid !== id.uid) {
      throw createRelayError(
        "PASS_BOUND_UID_MISMATCH",
        `Access pass is bound to ${decoded.bound_uid}, but local uid is ${id.uid}`
      );
    }

    this.#pendingJoinPass = { uri: rawUri, decoded };
    this.#lastJoinAuthError = null;
    try {
      this.#pool.setTenantMode(true);
      await this.#pool.disconnectAllNodes({ clearManifest: true });
      await this.#pool.setBootstrapRelays(decoded.bootstrap_nodes, {
        awaitFirst: true,
        sequentialFirst: true,
      });

      const connected = this.#pool.getNodeHelloMetadata().filter((n) => n.authenticated && n.auth_mode === "tenant_ed25519_v3");
      if (connected.length === 0) {
        const err = this.#lastJoinAuthError;
        if (err) throw err;
        throw createRelayError("NO_ACTIVE_V2_CLOUD_NODES", "Failed to authenticate to any bootstrap relay node");
      }

      const firstCtx = connected.find((n) => n.domain_context?.domain_topology)?.domain_context ?? null;
      const topo = firstCtx?.domain_topology ?? null;
      if (!topo) {
        throw createRelayError("DOMAIN_TOPOLOGY_MISSING", "Bootstrap relay did not return a signed DomainTopology");
      }
      const savedTopo = this.#store.saveVerifiedTopology(topo, { expectedRootPkHex: decoded.domain_root_pk });
      const verifiedTopo = savedTopo.current;
      const grantCert = firstCtx?.tenant_grant_cert ?? null;
      const allowedPks = this.#collectAllowedNodePks(verifiedTopo);
      if (
        !grantCert ||
        !verifyTenantGrantCert(grantCert, allowedPks) ||
        grantCert.uid !== id.uid ||
        grantCert.domain_id !== decoded.domain_id ||
        Number(grantCert.exp_ms || 0) <= Date.now()
      ) {
        throw createRelayError("TENANT_GRANT_INVALID", "Bootstrap relay returned missing or invalid TenantGrantCert");
      }
      this.#store.upsertTenantMembership({
        domainId: decoded.domain_id,
        domainRootPk: decoded.domain_root_pk,
        displayName: verifiedTopo.display_name || decoded.domain_name || "",
        uid: id.uid,
        status: "active",
        scope: grantCert.scope || decoded.scope,
        allowRemoteRelay: Boolean(grantCert.allow_remote_relay ?? decoded.allow_remote_relay),
        grantCert,
        bootstrapRelays: buildBootstrapRelaysFromTopology(verifiedTopo),
        quotaUsage: firstCtx?.quota_usage ?? {},
      });

      // Clear pending join pass BEFORE applying topology so sibling connections use persisted grant_cert
      this.#pendingJoinPass = null;
      this.#lastJoinAuthError = null;
      await this.#pool.applyDomainTopology(verifiedTopo, { awaitFirst: false }).catch(() => {});

      const status = this.getArrayStatus();
      this.#broadcastWs({ type: "array_status_updated", data: status });
      return {
        joined: true,
        domain_id: decoded.domain_id,
        display_name: status.display_name,
        domain_safety_code: decoded.domain_safety_code,
        scope: status.scope,
        allow_remote_relay: status.allow_remote_relay,
        connected_nodes_count: connected.length,
        grant_cert: grantCert,
        status,
      };
    } catch (err) {
      await this.#pool.disconnectAllNodes({ clearManifest: true }).catch(() => {});
      throw err;
    } finally {
      this.#pendingJoinPass = null;
      this.#lastJoinAuthError = null;
    }
  }

  async leaveArray({ domainId = null } = {}) {
    if (this.#pool.hasClusterSecret) {
      throw createRelayError("FORBIDDEN", "Primary owner host cannot leave its own logical array");
    }
    const targetDomainId = String(domainId || this.getActiveDomainId() || "").trim();
    if (!targetDomainId) {
      throw createRelayError("DOMAIN_NOT_INITIALIZED", "No active logical array membership to leave");
    }
    const id = this.#socialService?.store?.getIdentity?.({ includeSecrets: true }) ?? null;
    if (!id?.device_sk_raw) {
      throw createRelayError("SOCIAL_IDENTITY_NOT_INITIALIZED", "Local device signing key unavailable");
    }

    let cloudLeft = false;
    let cloudNotice = null;
    const prevMembership = this.#store.getTenantMembership(targetDomainId);
    const leaveTs = Math.max(Date.now(), Number(prevMembership?.updated_at_ms || 0) + 1);
    const v2Conns = this.#pool.getV2AuthenticatedConnections();
    if (v2Conns.length > 0) {
      const targetNodeId = v2Conns[0].nodeId;
      const signed = signDomainControl(id.device_sk_raw, {
        domainId: targetDomainId,
        targetNodeId,
        action: "leave_tenant",
        timestampMs: leaveTs,
        params: {},
      });
      try {
        await this.#pool.sendDomainControl("leave_tenant", signed, { targetNodeId, timeoutMs: 8_000 });
        cloudLeft = true;
      } catch (err) {
        if (err?.code === "EPOCH_CONFLICT") {
          const stRes = await this.#pool.sendDomainControl("get_array_status", {}, { targetNodeId, timeoutMs: 5_000 }).catch(() => null);
          const remoteTs = Number(stRes?.data?.tenant?.updated_at_ms || 0);
          if (remoteTs > 0) {
            const retrySigned = signDomainControl(id.device_sk_raw, {
              domainId: targetDomainId,
              targetNodeId,
              action: "leave_tenant",
              timestampMs: Math.max(Date.now(), remoteTs + 1),
              params: {},
            });
            try {
              await this.#pool.sendDomainControl("leave_tenant", retrySigned, { targetNodeId, timeoutMs: 8_000 });
              cloudLeft = true;
            } catch (retryErr) {
              if (retryErr?.code === "CONNECTION_CLOSED") {
                cloudLeft = true;
                cloudNotice = "CONNECTION_CLOSED_AFTER_LEAVE";
              } else {
                cloudNotice = retryErr?.code || retryErr?.message || "CLOUD_LEAVE_UNREACHABLE";
              }
            }
          } else {
            cloudNotice = "EPOCH_CONFLICT";
          }
        } else if (err?.code === "CONNECTION_CLOSED") {
          cloudLeft = true;
          cloudNotice = "CONNECTION_CLOSED_AFTER_LEAVE";
        } else {
          cloudNotice = err?.code || err?.message || "CLOUD_LEAVE_UNREACHABLE";
        }
      }
    }

    this.#store.markTenantMembershipLeft(targetDomainId, { kicked: false, nowMs: Date.now() });
    await this.#pool.disconnectAllNodes({ clearManifest: true });
    const status = this.getArrayStatus();
    this.#broadcastWs({ type: "array_status_updated", data: status });
    return {
      left: true,
      domain_id: targetDomainId,
      cloud_purged: cloudLeft,
      ...(cloudNotice ? { cloud_notice: cloudNotice } : {}),
      local_history_preserved: true,
      status,
    };
  }

  async registerTenantWebhook({ targetEntity, githubSecret = null } = {}) {
    const domainId = this.getActiveDomainId();
    if (!domainId) {
      throw createRelayError("DOMAIN_NOT_INITIALIZED", "Logical array is not initialized");
    }
    const id = this.#socialService?.store?.getIdentity?.({ includeSecrets: true }) ?? null;
    if (!id?.device_sk_raw) {
      throw createRelayError("SOCIAL_IDENTITY_NOT_INITIALIZED", "Local device signing key unavailable");
    }
    const v2Conns = this.#pool.getV2AuthenticatedConnections();
    if (v2Conns.length === 0) {
      throw createRelayError("NO_ACTIVE_V2_CLOUD_NODES", "No authenticated v2 cloud node available");
    }
    const targetNodeId = v2Conns[0].nodeId;
    const signed = signDomainControl(id.device_sk_raw, {
      domainId,
      targetNodeId,
      action: "register_tenant_webhook",
      timestampMs: Date.now(),
      params: {
        target_entity: String(targetEntity || "").trim(),
        ...(githubSecret ? { github_secret: String(githubSecret) } : {}),
      },
    });
    const res = await this.#pool.sendDomainControl("register_tenant_webhook", signed, { targetNodeId });
    return res?.data ?? {};
  }

  // ---- Loopback-Only Domain Admin Controls (`/api/v1/admin/domain/*`) ----

  #requireLocalRootKey() {
    const rootRec = this.#store.getPrimaryRootRecord();
    if (!rootRec) {
      throw createRelayError("DOMAIN_NOT_INITIALIZED", "Logical array domain root key is not initialized on this host");
    }
    const rootSeed = this.#store.getRootSeed(rootRec.domain_id);
    if (!rootSeed) {
      throw createRelayError("DOMAIN_NOT_INITIALIZED", "Local domain_root_sk is not available on this host");
    }
    return { rootRec, rootSeed };
  }

  #pickTargetV2Node(preferredNodeId = null) {
    const v2Conns = this.#pool.getV2AuthenticatedConnections();
    if (v2Conns.length === 0) {
      throw createRelayError("NO_ACTIVE_V2_CLOUD_NODES", "No authenticated v2 cloud nodes available");
    }
    if (preferredNodeId) {
      const hit = v2Conns.find((c) => c.nodeId === preferredNodeId);
      if (!hit) throw createRelayError("NODE_NOT_CONNECTED", `Node ${preferredNodeId} is not connected on v2`);
      return hit.nodeId;
    }
    return v2Conns[0].nodeId;
  }

  async #callRootSignedAction(action, params = {}, { targetNodeId = null, timeoutMs = 15_000 } = {}) {
    const { rootRec, rootSeed } = this.#requireLocalRootKey();
    try {
      const nodeId = this.#pickTargetV2Node(targetNodeId);
      const signed = signDomainControl(rootSeed, {
        domainId: rootRec.domain_id,
        targetNodeId: nodeId,
        action,
        timestampMs: Date.now(),
        params,
      });
      return await this.#pool.sendDomainControl(action, signed, { targetNodeId: nodeId, timeoutMs });
    } catch (err) {
      if (err?.code === "EPOCH_CONFLICT" && err?.data?.domain_topology) {
        try {
          this.#store.saveVerifiedTopology(err.data.domain_topology, { expectedRootPkHex: rootRec.domain_root_pk });
        } catch {}
      }
      throw err;
    } finally {
      zeroBuf(rootSeed);
    }
  }

  #buildTopologyNodesFromLiveCluster(prevTopo = null) {
    const effective = this.#pool.getEffectiveCloudNodes();
    const activeNodes = effective.filter((n) => !n.state || n.state === NODE_STATES.ACTIVE || n.state === "ACTIVE");
    if (activeNodes.length === 0) {
      throw createRelayError("DOMAIN_INIT_INCOMPLETE_NODES", "No ACTIVE cloud nodes in ClusterManifest");
    }
    const helloById = new Map(this.#pool.getNodeHelloMetadata().map((m) => [m.node_id, m]));
    const prevById = new Map(
      (Array.isArray(prevTopo?.nodes) ? prevTopo.nodes : []).filter((n) => n?.node_id).map((n) => [n.node_id, n])
    );
    const missing = [];
    const topoNodes = [];
    for (const n of activeNodes) {
      const meta = helloById.get(n.node_id);
      if (!meta || !meta.authenticated || !meta.is_v2 || !meta.node_ed25519_pk) {
        missing.push(n.node_id);
        continue;
      }
      const prevNode = prevById.get(n.node_id);
      let prevPk = null;
      if (prevNode?.node_ed25519_pk) {
        if (String(prevNode.node_ed25519_pk).toLowerCase() !== String(meta.node_ed25519_pk).toLowerCase()) {
          prevPk = String(prevNode.node_ed25519_pk).toLowerCase();
        } else if (prevNode.prev_node_ed25519_pk) {
          prevPk = String(prevNode.prev_node_ed25519_pk).toLowerCase();
        }
      }
      topoNodes.push({
        node_id: n.node_id,
        node_ed25519_pk: meta.node_ed25519_pk,
        prev_node_ed25519_pk: prevPk,
        endpoints: (Array.isArray(n.endpoints) ? n.endpoints : []).map((ep) => ({
          host: ep.host,
          port: Number(ep.port),
          servername: ep.servername || "catrelay-v1.internal",
          high_bandwidth: Boolean(ep.high_bandwidth),
        })),
        cert_sha256: String(n.cert_sha256).toLowerCase(),
        state: n.state || NODE_STATES.ACTIVE,
        priority: Number(n.priority ?? 100),
      });
    }
    if (missing.length > 0) {
      throw createRelayError(
        "DOMAIN_INIT_INCOMPLETE_NODES",
        `All ACTIVE nodes must be authenticated on v2 with node_ed25519_pk before init/sync; missing: ${missing.join(", ")}`,
        { missing_nodes: missing }
      );
    }
    return topoNodes;
  }

  async initDomain({
    displayName = "CatLink Logical Array",
    defaultTenantQuotaBytes = DEFAULT_TENANT_QUOTA_BYTES,
    guestPoolQuotaBytes = DEFAULT_GUEST_POOL_QUOTA_BYTES,
  } = {}) {
    if (!this.#pool.hasClusterSecret) {
      throw createRelayError("ADMIN_SIGNATURE_REQUIRED", "init_domain requires owner_dual_v2 host with cluster_secret");
    }
    const topoNodes = this.#buildTopologyNodesFromLiveCluster();
    const cleanName = String(displayName || "CatLink Logical Array").trim().slice(0, 64);

    // Prevent overwriting an already-initialized cloud domain with a different root key
    const existingRoot = this.#store.getPrimaryRootRecord();
    for (const meta of this.#pool.getNodeHelloMetadata()) {
      if (meta.authenticated && meta.domain_id && (!existingRoot || existingRoot.domain_id !== meta.domain_id)) {
        throw createRelayError(
          "DOMAIN_ALREADY_INITIALIZED",
          `Cloud node ${meta.node_id} is already initialized to domain ${meta.domain_id}`
        );
      }
    }

    const rootRec = this.#store.ensureOrImportRootKey({ displayName: cleanName });
    const rootSeed = this.#store.getRootSeed(rootRec.domain_id);
    try {
      const now = Date.now();
      const topo = signDomainTopology(rootSeed, {
        display_name: cleanName,
        epoch: 1,
        updated_at_ms: now,
        expires_at_ms: now + TOPOLOGY_TTL_MS,
        default_routing_policy: "home_first_failover",
        default_tenant_quota_bytes: Math.max(32 * 1024 * 1024, Math.floor(Number(defaultTenantQuotaBytes) || DEFAULT_TENANT_QUOTA_BYTES)),
        guest_pool_quota_bytes: Math.max(64 * 1024 * 1024, Math.floor(Number(guestPoolQuotaBytes) || DEFAULT_GUEST_POOL_QUOTA_BYTES)),
        nodes: topoNodes,
        compromised_node_pks: [],
        revoked_passes: [],
        revoked_tenants: [],
        revoked_delegations: [],
        local_blocked_uids: [],
        federation_links: [],
      });

      const primaryNodeId = topoNodes[0].node_id;
      const signed = signDomainControl(rootSeed, {
        domainId: rootRec.domain_id,
        targetNodeId: primaryNodeId,
        action: "init_domain",
        timestampMs: Date.now(),
        params: { domain_topology: topo },
      });
      const res = await this.#pool.sendDomainControl("init_domain", signed, { targetNodeId: primaryNodeId });
      this.#store.saveVerifiedTopology(topo, { expectedRootPkHex: rootRec.domain_root_pk });
      await this.#pool.applyDomainTopology(topo, { awaitFirst: false }).catch(() => {});
      this.#broadcastWs({ type: "domain_topology_updated", data: topo });
      this.#broadcastWs({ type: "array_status_updated", data: this.getArrayStatus() });

      return {
        initialized: true,
        domain_id: rootRec.domain_id,
        domain_root_pk: rootRec.domain_root_pk,
        domain_safety_code: rootRec.domain_safety_code,
        display_name: cleanName,
        epoch: 1,
        nodes_count: topoNodes.length,
        primary_node_id: primaryNodeId,
        domain_topology: topo,
        cloud_result: res?.data ?? null,
      };
    } finally {
      zeroBuf(rootSeed);
    }
  }

  async getDomainOverview() {
    const status = this.getArrayStatus();
    let cloudOverview = null;
    if (this.#pool.getV2AuthenticatedConnections().length > 0 && status.domain_id) {
      const res = await this.#pool.sendDomainControl("get_domain_overview", {}).catch(() => null);
      cloudOverview = res?.data ?? null;
    }
    return {
      ...status,
      domain_topology: this.getActiveTopology(),
      local_delegations: this.#store.listDelegations(status.domain_id),
      cloud_overview: cloudOverview,
    };
  }

  async createAccessPass({
    label = "",
    scope = "full_tenant",
    allowFullTenant = undefined,
    allowRemoteRelay = false,
    quotaMb = 0,
    quotaBytes = undefined,
    maxUses = 1,
    ttlSec = 86_400,
    boundUid = null,
    registerOnCloud = true,
  } = {}) {
    const { rootRec, rootSeed } = this.#requireLocalRootKey();
    const topo = this.#store.getTopology(rootRec.domain_id)?.topology;
    if (!topo) {
      zeroBuf(rootSeed);
      throw createRelayError("DOMAIN_NOT_INITIALIZED", "DomainTopology missing; run POST /api/v1/admin/domain/init first");
    }
    try {
      const bootstrapNodes = buildBootstrapRelaysFromTopology(topo);
      if (bootstrapNodes.length === 0) {
        throw createRelayError("NO_ACTIVE_CLOUD_NODES", "No ACTIVE nodes available in DomainTopology");
      }
      const resolvedFullTenant =
        typeof allowFullTenant === "boolean" ? allowFullTenant : String(scope || "full_tenant") === "full_tenant";
      let resolvedQuotaMb = Number(quotaMb || 0);
      if (quotaBytes !== undefined && quotaBytes !== null && Number(quotaBytes) > 0 && !resolvedQuotaMb) {
        resolvedQuotaMb = Math.max(32, Math.min(8192, Math.round(Number(quotaBytes) / (1024 * 1024))));
      }
      const nowSec = Math.floor(Date.now() / 1000);
      const cleanBoundUid = boundUid && String(boundUid).trim() ? String(boundUid).trim() : null;
      const maxAllowedTtl = cleanBoundUid ? 365 * 86_400 : 86_400;
      const clampedTtl = Math.max(60, Math.min(maxAllowedTtl, Math.floor(Number(ttlSec) || 86_400)));

      const encoded = encodeArrayAccessPassA1({
        domainRootPkHex: rootRec.domain_root_pk,
        signerSeed: rootSeed,
        issuedAtSec: nowSec,
        expSec: nowSec + clampedTtl,
        maxUses: Math.max(1, Math.min(65_535, Math.floor(Number(maxUses) || 1))),
        quotaMb: Math.floor(resolvedQuotaMb),
        allowFullTenant: resolvedFullTenant,
        allowRemoteRelay: Boolean(allowRemoteRelay),
        boundUid: cleanBoundUid,
        label: String(label || "").trim(),
        domainName: topo.display_name || rootRec.display_name || "",
        bootstrapNodes,
      });

      let registeredOnCloud = false;
      if (registerOnCloud !== false && this.#pool.getV2AuthenticatedConnections().length > 0) {
        const nodeId = this.#pickTargetV2Node();
        const signed = signDomainControl(rootSeed, {
          domainId: rootRec.domain_id,
          targetNodeId: nodeId,
          action: "register_access_pass",
          timestampMs: Date.now(),
          params: { access_pass_a1: encoded.uri },
        });
        await this.#pool.sendDomainControl("register_access_pass", signed, { targetNodeId: nodeId });
        registeredOnCloud = true;
      }

      return {
        uri: encoded.uri,
        pass_id: encoded.pass_id,
        domain_id: encoded.domain_id,
        domain_safety_code: encoded.domain_safety_code,
        domain_name: topo.display_name || rootRec.display_name || "",
        label: String(label || "").trim(),
        scope: resolvedFullTenant ? "full_tenant" : "chat_only",
        allow_full_tenant: resolvedFullTenant,
        allow_remote_relay: Boolean(allowRemoteRelay),
        quota_mb: Math.floor(resolvedQuotaMb),
        max_uses: Math.max(1, Math.min(65_535, Math.floor(Number(maxUses) || 1))),
        bound_uid: cleanBoundUid,
        issued_at_sec: nowSec,
        exp_sec: nowSec + clampedTtl,
        char_length: encoded.char_length,
        registered_on_cloud: registeredOnCloud,
      };
    } finally {
      zeroBuf(rootSeed);
    }
  }

  async listPasses() {
    const res = await this.#pool.sendDomainControl("list_passes", {});
    return { passes: Array.isArray(res?.data?.passes) ? res.data.passes : [] };
  }

  async revokeAccessPass(passId, { pushTopology = true } = {}) {
    const cleanId = String(passId ?? "").trim();
    if (!cleanId) throw createRelayError("DOMAIN_FIELD_INVALID", "pass_id is required");
    const res = await this.#callRootSignedAction("revoke_access_pass", { pass_id: cleanId });
    let topologySynced = false;
    let topologySyncError = null;
    if (pushTopology !== false) {
      try {
        await this.syncTopology({ extraRevokedPasses: [cleanId] });
        topologySynced = true;
      } catch (err) {
        topologySyncError = err?.code || err?.message || "TOPOLOGY_SYNC_FAILED";
      }
    }
    return {
      pass_id: cleanId,
      revoked: true,
      topology_synced: topologySynced,
      ...(topologySyncError ? { topology_sync_error: topologySyncError } : {}),
      ...(res?.data ?? {}),
    };
  }

  async listTenants() {
    const res = await this.#pool.sendDomainControl("list_tenants", {});
    const rawList = Array.isArray(res?.data?.tenants) ? res.data.tenants : [];
    const tenants = rawList.map((entry) => {
      if (entry && typeof entry === "object" && entry.tenant && typeof entry.tenant === "object") {
        return {
          ...entry.tenant,
          tenant: entry.tenant,
          quota_usage: entry.quota_usage ?? null,
        };
      }
      return entry;
    });
    return { tenants };
  }

  async updateTenantPolicy(targetUid, { quotaBytes = undefined, quotaMb = undefined, scope = undefined, allowRemoteRelay = undefined } = {}) {
    const uid = String(targetUid ?? "").trim();
    if (!uid) throw createRelayError("DOMAIN_FIELD_INVALID", "target_uid is required");
    const params = { target_uid: uid };
    if (quotaBytes !== undefined && quotaBytes !== null) {
      const n = Number(quotaBytes);
      if (!Number.isFinite(n) || n <= 0) {
        throw createRelayError("DOMAIN_FIELD_INVALID", "quota_bytes must be a positive finite number");
      }
      params.quota_bytes = Math.floor(n);
    } else if (quotaMb !== undefined && quotaMb !== null) {
      const n = Number(quotaMb);
      if (!Number.isFinite(n) || n <= 0) {
        throw createRelayError("DOMAIN_FIELD_INVALID", "quota_mb must be a positive finite number");
      }
      params.quota_bytes = Math.floor(n * 1024 * 1024);
    }
    if (scope !== undefined && scope !== null && String(scope).trim()) {
      params.scope = String(scope).trim();
    }
    if (typeof allowRemoteRelay === "boolean") {
      params.allow_remote_relay = allowRemoteRelay;
    }
    const res = await this.#callRootSignedAction("update_tenant_policy", params);
    return res?.data ?? { target_uid: uid, updated: true };
  }

  async kickTenant(targetUid, { purgeCloudData = true } = {}) {
    const uid = String(targetUid ?? "").trim();
    if (!uid) throw createRelayError("DOMAIN_FIELD_INVALID", "target_uid is required");
    const { rootRec, rootSeed } = this.#requireLocalRootKey();
    try {
      let rejoinEpoch = 0;
      let prevUpdatedAtMs = 0;
      const listRes = await this.listTenants();
      const tenants = Array.isArray(listRes?.tenants) ? listRes.tenants : [];
      const found = tenants.find((t) => (t?.uid ?? t?.tenant?.uid) === uid);
      const foundTenant = found?.tenant ?? found ?? null;
      if (foundTenant && Number.isSafeInteger(foundTenant.rejoin_epoch)) {
        rejoinEpoch = foundTenant.rejoin_epoch;
      }
      if (foundTenant && Number.isSafeInteger(foundTenant.updated_at_ms)) {
        prevUpdatedAtMs = foundTenant.updated_at_ms;
      }

      const nowMs = Date.now();
      const kickTs = Math.max(nowMs, prevUpdatedAtMs + 1);
      if (Math.abs(kickTs - nowMs) > 55_000) {
        throw createRelayError(
          "CLOCK_SKEW_TOO_LARGE",
          `Cannot sign kick_tenant: remote tenant.updated_at_ms skews ${kickTs - nowMs}ms beyond ±55s auth window`
        );
      }
      const notice = signTenantKickNotice(rootSeed, {
        domain_id: rootRec.domain_id,
        target_uid: uid,
        rejoin_epoch: rejoinEpoch,
        kicked_at_ms: kickTs,
        purge_cloud_data: Boolean(purgeCloudData),
      });
      const nodeId = this.#pickTargetV2Node();
      const signed = signDomainControl(rootSeed, {
        domainId: rootRec.domain_id,
        targetNodeId: nodeId,
        action: "kick_tenant",
        timestampMs: kickTs,
        params: {
          target_uid: uid,
          purge_cloud_data: Boolean(purgeCloudData),
          kick_notice: notice,
        },
      });
      const res = await this.#pool.sendDomainControl("kick_tenant", signed, { targetNodeId: nodeId });
      return {
        target_uid: uid,
        kicked: true,
        purge_cloud_data: Boolean(purgeCloudData),
        kick_notice: notice,
        ...(res?.data ?? {}),
      };
    } finally {
      zeroBuf(rootSeed);
    }
  }

  async issueOperatorDelegation({
    deviceId = null,
    delegateePk = null,
    label = "",
    permissions = DEFAULT_OPERATOR_PERMS,
    ttlSec = 365 * 86_400,
    syncViaAccountSync = true,
  } = {}) {
    const { rootRec, rootSeed } = this.#requireLocalRootKey();
    try {
      let resolvedPk = typeof delegateePk === "string" && delegateePk.trim() ? delegateePk.trim().toLowerCase() : null;
      let resolvedLabel = String(label || "").trim();
      if (!resolvedPk && deviceId) {
        if (!this.#socialService) {
          throw createRelayError("SOCIAL_SERVICE_UNAVAILABLE", "SocialService required to resolve device_id");
        }
        const targetDevId = String(deviceId).trim();
        const selfId = this.#socialService.store?.getIdentity?.() ?? null;
        if (!selfId?.uid || !selfId?.ed25519_pk) {
          throw createRelayError("SOCIAL_IDENTITY_NOT_INITIALIZED", "Local social identity required to verify DeviceCert");
        }
        const selfAcctPk = String(selfId.ed25519_pk).toLowerCase();
        const verifyOwnCert = (cert) =>
          Boolean(
            cert &&
              typeof cert === "object" &&
              cert.uid === selfId.uid &&
              cert.device_id === targetDevId &&
              String(cert.account_ed25519_pk || "").toLowerCase() === selfAcctPk &&
              verifyDeviceCert(cert)
          );

        let verifiedCert = null;
        if (selfId.device_id === targetDevId && verifyOwnCert(selfId.device_cert)) {
          verifiedCert = selfId.device_cert;
        }
        if (!verifiedCert) {
          const devices = await this.#socialService.listDevices();
          const hit = devices.find((d) => d?.device_id === targetDevId && !d?.revoked);
          if (hit?.cert && verifyOwnCert(hit.cert)) {
            verifiedCert = hit.cert;
          } else if (typeof this.#socialService.store?.listPeerDevices === "function") {
            // Fall back ONLY to locally verified peer device cache (signed by our own account_ed25519_pk)
            const peerDevs = this.#socialService.store.listPeerDevices(selfId.uid);
            const cached = peerDevs.find((d) => d?.device_id === targetDevId && !d?.revoked && verifyOwnCert(d.cert));
            if (cached?.cert) verifiedCert = cached.cert;
          }
          if (!resolvedLabel && hit?.label) resolvedLabel = String(hit.label);
        }
        if (!verifiedCert?.device_ed25519_pk) {
          throw createRelayError(
            "DEVICE_CERT_VERIFICATION_FAILED",
            `Active device ${deviceId} lacks a DeviceCert validly signed by local account_ed25519_pk`
          );
        }
        resolvedPk = String(verifiedCert.device_ed25519_pk).toLowerCase();
        if (!resolvedLabel && verifiedCert.label) resolvedLabel = String(verifiedCert.label);
      }
      if (!resolvedPk || !/^[a-f0-9]{64}$/.test(resolvedPk)) {
        throw createRelayError("DOMAIN_FIELD_INVALID", "Valid delegatee_pk (64-hex) or device_id is required");
      }

      const nowSec = Math.floor(Date.now() / 1000);
      const clampedTtl = Math.max(300, Math.min(5 * 365 * 86_400, Math.floor(Number(ttlSec) || 365 * 86_400)));
      const cert = signDelegationCert({
        domainRootSeed: rootSeed,
        delegateePkHex: resolvedPk,
        kind: "domain_operator",
        label: resolvedLabel || "Operator Device",
        scopeNodes: ["*"],
        permissions: Array.isArray(permissions) && permissions.length > 0 ? permissions : DEFAULT_OPERATOR_PERMS,
        issuedAtSec: nowSec,
        expSec: nowSec + clampedTtl,
      });

      this.#store.saveDelegation(cert);

      let syncedViaAccountSync = false;
      if (syncViaAccountSync !== false && typeof this.#socialService?.sendAccountSyncPayload === "function") {
        const topo = this.#store.getTopology(rootRec.domain_id)?.topology ?? null;
        await this.#socialService
          .sendAccountSyncPayload({
            op: "sync_domain_operator_cert",
            domain_id: cert.domain_id,
            delegation_cert: cert,
            ...(topo ? { domain_topology: topo } : {}),
            updated_at_ms: Date.now(),
          })
          .then(() => {
            syncedViaAccountSync = true;
          })
          .catch(() => {});
      }

      return {
        delegation: cert,
        delegation_cert: cert,
        synced_via_account_sync: syncedViaAccountSync,
      };
    } finally {
      zeroBuf(rootSeed);
    }
  }

  async listDelegations() {
    const domainId = this.getActiveDomainId();
    const local = this.#store.listDelegations(domainId);
    let cloudRevoked = [];
    if (this.#pool.getV2AuthenticatedConnections().length > 0 && domainId) {
      const res = await this.#pool.sendDomainControl("list_delegations", {}).catch(() => null);
      if (Array.isArray(res?.data?.revoked_delegations)) {
        cloudRevoked = res.data.revoked_delegations;
      }
    }
    const revokedSet = new Set(cloudRevoked);
    return {
      delegations: local.map((d) => ({
        ...d,
        revoked: Boolean(d.revoked || revokedSet.has(d.delegation_id)),
      })),
      revoked_delegations: [...new Set([...cloudRevoked, ...local.filter((d) => d.revoked).map((d) => d.delegation_id)])],
    };
  }

  async revokeDelegation(delegationId, { pushTopology = true } = {}) {
    const cleanId = String(delegationId ?? "").trim();
    if (!cleanId) throw createRelayError("DOMAIN_FIELD_INVALID", "delegation_id is required");
    const domainId = this.getActiveDomainId();
    const existing = this.#store.listDelegations().find((d) => d.delegation_id === cleanId);

    // Execute authoritative cloud revocation BEFORE mutating local SQLite so network errors do not split state
    const res = await this.#callRootSignedAction("revoke_delegation", {
      delegation_id: cleanId,
      ...(existing?.delegatee_pk ? { delegatee_pk: existing.delegatee_pk } : {}),
    });
    this.#store.revokeDelegation(cleanId, { domainId: domainId || "" });

    let topology = null;
    let topologySynced = false;
    let topologySyncError = null;
    if (pushTopology !== false) {
      try {
        const synced = await this.syncTopology({ extraRevokedDelegations: [cleanId] });
        topology = synced?.domain_topology ?? null;
        topologySynced = Boolean(topology);
      } catch (err) {
        topologySyncError = err?.code || err?.message || "TOPOLOGY_SYNC_FAILED";
      }
    }

    this.#broadcastWs({
      type: "delegation_revoked",
      data: { domain_id: domainId, delegation_id: cleanId, delegatee_pk: existing?.delegatee_pk ?? null },
    });
    return {
      delegation_id: cleanId,
      revoked: true,
      topology_synced: topologySynced,
      ...(topologySyncError ? { topology_sync_error: topologySyncError } : {}),
      ...(topology ? { domain_topology: topology } : {}),
      ...(res?.data ?? {}),
    };
  }

  async syncTopology({
    displayName = null,
    defaultTenantQuotaBytes = null,
    guestPoolQuotaBytes = null,
    extraRevokedDelegations = [],
    extraRevokedPasses = [],
  } = {}) {
    const { rootRec, rootSeed } = this.#requireLocalRootKey();
    try {
      const attemptSync = async (baseTopo) => {
        const topoNodes = this.#buildTopologyNodesFromLiveCluster(baseTopo);
        const localRevokedDels = this.#store
          .listDelegations(rootRec.domain_id)
          .filter((d) => d.revoked)
          .map((d) => d.delegation_id);
        const mergedRevokedDels = [
          ...new Set([
            ...(Array.isArray(baseTopo.revoked_delegations) ? baseTopo.revoked_delegations : []),
            ...localRevokedDels,
            ...(Array.isArray(extraRevokedDelegations) ? extraRevokedDelegations : []),
          ].filter(Boolean)),
        ].sort();
        const mergedRevokedPasses = [
          ...new Set([
            ...(Array.isArray(baseTopo.revoked_passes) ? baseTopo.revoked_passes : []),
            ...(Array.isArray(extraRevokedPasses) ? extraRevokedPasses : []),
          ].filter(Boolean)),
        ].sort();

        const now = Date.now();
        const nextTopo = signDomainTopology(rootSeed, {
          ...baseTopo,
          display_name: displayName ? String(displayName).trim().slice(0, 64) : baseTopo.display_name,
          epoch: Number(baseTopo.epoch) + 1,
          updated_at_ms: Math.max(now, Number(baseTopo.updated_at_ms || 0) + 1),
          expires_at_ms: now + TOPOLOGY_TTL_MS,
          default_tenant_quota_bytes:
            defaultTenantQuotaBytes !== null && defaultTenantQuotaBytes !== undefined
              ? Math.max(32 * 1024 * 1024, Math.floor(Number(defaultTenantQuotaBytes)))
              : baseTopo.default_tenant_quota_bytes,
          guest_pool_quota_bytes:
            guestPoolQuotaBytes !== null && guestPoolQuotaBytes !== undefined
              ? Math.max(64 * 1024 * 1024, Math.floor(Number(guestPoolQuotaBytes)))
              : baseTopo.guest_pool_quota_bytes,
          nodes: topoNodes,
          revoked_passes: mergedRevokedPasses,
          revoked_delegations: mergedRevokedDels,
        });

        const nodeId = this.#pickTargetV2Node();
        const signed = signDomainControl(rootSeed, {
          domainId: rootRec.domain_id,
          targetNodeId: nodeId,
          action: "push_domain_topology",
          timestampMs: Math.max(Date.now(), Number(nextTopo.updated_at_ms)),
          params: { domain_topology: nextTopo },
        });
        await this.#pool.sendDomainControl("push_domain_topology", signed, { targetNodeId: nodeId });
        return { nextTopo, topoNodes };
      };

      const cur = this.#store.getTopology(rootRec.domain_id)?.topology;
      if (!cur) {
        throw createRelayError("DOMAIN_NOT_INITIALIZED", "No existing DomainTopology to sync; call init first");
      }

      let syncRes;
      try {
        syncRes = await attemptSync(cur);
      } catch (err) {
        if (err?.code === "EPOCH_CONFLICT" && err?.data?.domain_topology) {
          const saved = this.#store.saveVerifiedTopology(err.data.domain_topology, {
            expectedRootPkHex: rootRec.domain_root_pk,
          });
          syncRes = await attemptSync(saved.current);
        } else {
          throw err;
        }
      }

      const { nextTopo, topoNodes } = syncRes;
      this.#store.saveVerifiedTopology(nextTopo, { expectedRootPkHex: rootRec.domain_root_pk });
      await this.#pool.applyDomainTopology(nextTopo, { awaitFirst: false }).catch(() => {});
      this.#broadcastWs({ type: "domain_topology_updated", data: nextTopo });
      this.#broadcastWs({ type: "array_status_updated", data: this.getArrayStatus() });

      return {
        synced: true,
        epoch: nextTopo.epoch,
        nodes_count: topoNodes.length,
        domain_topology: nextTopo,
      };
    } finally {
      zeroBuf(rootSeed);
    }
  }
}
