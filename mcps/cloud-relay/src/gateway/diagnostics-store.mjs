import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { ORIGIN_KINDS } from "../protocol.mjs";
import { CATLINK_OP_PHONE_DIAG_REQUEST, CATLINK_OP_REQUEST_CLIENT_LOGS, computeSyncProofV2 } from "../catlink-rpc.mjs";
import { MAX_CLIENT_DIAGNOSTICS_BYTES, MAX_CLIENT_DIAGNOSTICS_FILES } from "./http-utils.mjs";

const MAX_WAIT_TIMEOUT_MS = 30_000;
const MAX_PENDING_LOG_REQUESTS = 32;
export const MAX_PHONE_DIAG_RESPONSE_BYTES = 512 * 1024;
const PHONE_DIAG_RATE_LIMIT_WINDOW_MS = 10_000;
const PHONE_DIAG_RATE_LIMIT_MAX = 15;
const FORBIDDEN_OBJECT_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function hasForbiddenKeysOrExcessDepth(value, maxDepth = 12) {
  const visiting = new Set();
  const walk = (node, depth) => {
    if (node === null || node === undefined || typeof node !== "object") {
      return false;
    }
    if (depth > maxDepth) {
      return true;
    }
    if (visiting.has(node)) {
      return true;
    }
    visiting.add(node);
    try {
      const ownNames = Object.getOwnPropertyNames(node);
      for (const key of ownNames) {
        if (FORBIDDEN_OBJECT_KEYS.has(key) && Object.prototype.hasOwnProperty.call(node, key)) {
          return true;
        }
      }
      if (Array.isArray(node)) {
        for (let i = 0; i < node.length; i += 1) {
          if (walk(node[i], depth + 1)) return true;
        }
        return false;
      }
      const keys = new Set([...Object.keys(node), ...ownNames]);
      for (const key of keys) {
        if (FORBIDDEN_OBJECT_KEYS.has(key) && Object.prototype.hasOwnProperty.call(node, key)) {
          return true;
        }
        if (walk(node[key], depth + 1)) return true;
      }
      return false;
    } finally {
      visiting.delete(node);
    }
  };
  return walk(value, 1);
}

function isNonEmptyPlainObject(value) {
  return Boolean(value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).length > 0);
}

function sanitizeSlug(val, fallback, maxLen = 32) {
  const cleaned = String(val ?? "")
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, maxLen);
  return cleaned || fallback;
}

function extractRequestId(body, normalizedReason) {
  const direct = typeof body?.request_id === "string" ? body.request_id.trim() : "";
  if (direct) return sanitizeSlug(direct, "", 48) || null;
  const fromExtra = typeof body?.extra?.request_id === "string" ? body.extra.request_id.trim() : "";
  if (fromExtra) return sanitizeSlug(fromExtra, "", 48) || null;
  const rawReason = String(body?.reason ?? normalizedReason ?? "").trim();
  const match = /^remote_fetch_([a-zA-Z0-9._-]{1,48})$/i.exec(rawReason);
  return match ? match[1] : null;
}

/**
 * Rolling bounded storage and active remote-fetch coordinator for client diagnostic/crash log reports
 * (`POST/GET /api/v1/diagnostics/client-logs` and loopback-only `POST /api/v1/diagnostics/request-logs`).
 * Caps individual reports at 512 KiB and retains only the newest 20 files atomically on disk.
 */
export class CatLinkDiagnosticsStore {
  #diagnosticsRoot;
  #rateLimitDisabled;
  #rpcPrimary;
  #peerSync = null;
  #writeQueue = Promise.resolve();
  #waiterSeq = 0;
  #pendingRequests = new Map(); // waiterKey -> { waiterKey, kind, requestId, targetDeviceId, targetPlatform, minReports, matchedReports, timer, settled, finish }
  #phoneDiagRequestTimestamps = [];

  constructor({ diagnosticsRoot, rateLimitDisabled = false, rpcPrimary = true }) {
    this.#diagnosticsRoot = path.resolve(diagnosticsRoot);
    this.#rateLimitDisabled = rateLimitDisabled === true;
    this.#rpcPrimary = rpcPrimary !== false;
  }

  setPeerSync(peerSync) {
    this.#peerSync = peerSync ?? null;
  }

  get diagnosticsRoot() {
    return this.#diagnosticsRoot;
  }

  #checkPhoneDiagRateLimit() {
    if (this.#rateLimitDisabled) return true;
    const now = Date.now();
    const cutoff = now - PHONE_DIAG_RATE_LIMIT_WINDOW_MS;
    while (this.#phoneDiagRequestTimestamps.length > 0 && this.#phoneDiagRequestTimestamps[0] <= cutoff) {
      this.#phoneDiagRequestTimestamps.shift();
    }
    if (this.#phoneDiagRequestTimestamps.length >= PHONE_DIAG_RATE_LIMIT_MAX) {
      return false;
    }
    this.#phoneDiagRequestTimestamps.push(now);
    return true;
  }

  #findOnlinePrimaryPeer(localMachineId = "") {
    const ps = this.#peerSync;
    if (!ps || typeof ps.callPeerRpc !== "function") return null;

    let candidates = [];
    if (typeof ps.listRemoteDevices === "function") {
      const list = ps.listRemoteDevices();
      if (Array.isArray(list)) candidates = list;
    } else if (typeof ps.listPeers === "function") {
      const list = ps.listPeers();
      if (Array.isArray(list)) candidates = list;
    } else if (typeof ps.getOnlinePeers === "function") {
      const list = ps.getOnlinePeers();
      if (Array.isArray(list)) candidates = list;
    }

    const onlinePeers = candidates.filter((p) => {
      if (!p || typeof p !== "object") return false;
      if (p.lockscreen_rescue === true) return false;
      const mId = typeof p.machine_id === "string" ? p.machine_id.trim() : "";
      if (!mId) return false;
      if (localMachineId && mId === localMachineId) return false;
      if (typeof ps.isPeerOnline === "function") {
        const raw = typeof ps.getRemotePeer === "function" ? ps.getRemotePeer(mId) : null;
        if (raw) {
          if (raw.lockscreen_rescue === true) return false;
          return ps.isPeerOnline(raw);
        }
      }
      return p.online !== false;
    });

    if (onlinePeers.length === 0) return null;

    const explicitPrimary = onlinePeers.find((p) => {
      if (p.rpc_primary === true) return true;
      const raw = typeof ps.getRemotePeer === "function" ? ps.getRemotePeer(p.machine_id) : null;
      return raw?.rpc_primary === true;
    });
    if (explicitPrimary) return explicitPrimary;

    const nonSecondary = onlinePeers.find((p) => {
      if (p.rpc_primary === false) return false;
      const raw = typeof ps.getRemotePeer === "function" ? ps.getRemotePeer(p.machine_id) : null;
      return raw?.rpc_primary !== false;
    });
    return nonSecondary ?? onlinePeers[0];
  }

  #registerWaiter({ kind, requestId, targetDeviceId = "", targetPlatform = "", minReports = 1, waitTimeoutMs }) {
    while (this.#pendingRequests.size >= MAX_PENDING_LOG_REQUESTS) {
      const oldestKey = this.#pendingRequests.keys().next().value;
      const oldest = this.#pendingRequests.get(oldestKey);
      if (!oldest) {
        this.#pendingRequests.delete(oldestKey);
        break;
      }
      oldest.finish(true);
    }
    const waiterKey = `w_${++this.#waiterSeq}`;
    return new Promise((resolve) => {
      const entry = {
        waiterKey,
        kind,
        requestId,
        targetDeviceId,
        targetPlatform,
        minReports,
        matchedReports: [],
        timer: null,
        settled: false,
        finish: (timedOut) => {
          if (entry.settled) return;
          entry.settled = true;
          if (entry.timer) clearTimeout(entry.timer);
          this.#pendingRequests.delete(waiterKey);
          resolve({ reports: [...entry.matchedReports], timedOut });
        },
      };
      entry.timer = setTimeout(() => entry.finish(true), waitTimeoutMs);
      entry.timer.unref?.();
      this.#pendingRequests.set(waiterKey, entry);
    });
  }

  #notifyPendingRequests(reportSummary) {
    if (this.#pendingRequests.size === 0) return;
    for (const entry of [...this.#pendingRequests.values()]) {
      let matched = false;
      if (entry.kind === "phone_diag") {
        matched =
          reportSummary.probe != null &&
          Boolean(reportSummary.request_id) &&
          reportSummary.request_id.toLowerCase() === entry.requestId.toLowerCase();
      } else {
        if (reportSummary.request_id) {
          matched = reportSummary.request_id.toLowerCase() === entry.requestId.toLowerCase();
        } else if (reportSummary.probe != null && reportSummary.has_logs === false) {
          matched = false;
        } else {
          const deviceOk = !entry.targetDeviceId || entry.targetDeviceId.toLowerCase() === reportSummary.device_id.toLowerCase();
          const platOk = !entry.targetPlatform || entry.targetPlatform.toLowerCase() === reportSummary.platform.toLowerCase();
          matched = deviceOk && platOk;
        }
      }
      if (!matched) continue;
      entry.matchedReports.push({ ...reportSummary });
      if (entry.matchedReports.length >= entry.minReports) {
        entry.finish(false);
      }
    }
  }

  async handlePost({ body, source = "local_http", context = {} }) {
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return {
        status: 400,
        body: { ok: false, error_code: "DIAGNOSTICS_INVALID", error_message: "JSON diagnostics object is required" },
      };
    }

    for (const key of Object.getOwnPropertyNames(body)) {
      if (FORBIDDEN_OBJECT_KEYS.has(key) && Object.prototype.hasOwnProperty.call(body, key)) {
        return {
          status: 400,
          body: { ok: false, error_code: "DIAGNOSTICS_INVALID", error_message: "Forbidden object key in diagnostics payload" },
        };
      }
    }
    if (
      hasForbiddenKeysOrExcessDepth(body.probe, 12) ||
      hasForbiddenKeysOrExcessDepth(body.extra, 12) ||
      hasForbiddenKeysOrExcessDepth(body.logs, 12)
    ) {
      return {
        status: 400,
        body: {
          ok: false,
          error_code: "DIAGNOSTICS_INVALID",
          error_message: "Diagnostics payload contains forbidden keys or exceeds maximum nesting depth",
        },
      };
    }

    const deviceId = sanitizeSlug(body.device_id, "unknown-device", 48);
    const platform = sanitizeSlug(body.platform, "unknown", 24).toLowerCase();
    const appVersion = String(body.app_version ?? "").trim().slice(0, 48) || "unknown";
    const reason = sanitizeSlug(body.reason, "manual", 64).toLowerCase();
    const requestId = extractRequestId(body, reason);
    const logs = typeof body.logs === "string" || Array.isArray(body.logs) ? body.logs : [];
    const hasValidLogs =
      (typeof logs === "string" && logs.length > 0) ||
      (Array.isArray(logs) && logs.length > 0);
    const crashTrace = typeof body.crash_trace === "string" ? body.crash_trace : null;
    const hasValidCrashTrace = typeof crashTrace === "string" && crashTrace.length > 0;
    const probe = isNonEmptyPlainObject(body.probe) ? body.probe : null;
    if (!hasValidLogs && !hasValidCrashTrace && !probe) {
      return {
        status: 400,
        body: { ok: false, error_code: "DIAGNOSTICS_INVALID", error_message: "logs, crash_trace, or probe is required" },
      };
    }

    const receivedAt = new Date().toISOString();
    const reportId = `diag_${Date.now().toString(36)}_${crypto.randomBytes(4).toString("hex")}`;
    const recordObj = {
      report_id: reportId,
      received_at: receivedAt,
      source,
      ...(context?.callerPeerId ? { caller_peer_id: context.callerPeerId } : {}),
      device_id: deviceId,
      platform,
      app_version: appVersion,
      reason,
      ...(requestId ? { request_id: requestId } : {}),
      ...(crashTrace !== null ? { crash_trace: crashTrace } : {}),
      ...(probe !== null ? { probe } : {}),
      logs,
      ...(body.extra && typeof body.extra === "object" && !Array.isArray(body.extra) ? { extra: body.extra } : {}),
    };

    const serialized = JSON.stringify(recordObj, null, 2) + "\n";
    const bytes = Buffer.byteLength(serialized, "utf8");
    if (bytes > MAX_CLIENT_DIAGNOSTICS_BYTES) {
      return {
        status: 413,
        body: {
          ok: false,
          error_code: "DIAGNOSTICS_TOO_LARGE",
          error_message: `Diagnostics payload (${bytes} bytes) exceeds ${MAX_CLIENT_DIAGNOSTICS_BYTES} bytes cap`,
        },
      };
    }

    const tsTag = receivedAt.replace(/[-:]/g, "").replace("T", "-").replace(/\.\d+Z$/, "");
    const filename = `${tsTag}_${platform}_${deviceId}_${reason.slice(0, 32)}_${crypto.randomBytes(3).toString("hex")}.json`;
    const resolvedRoot = path.resolve(this.#diagnosticsRoot);
    const destPath = path.resolve(resolvedRoot, filename);
    const relDest = path.relative(resolvedRoot, destPath);
    if (!relDest || relDest.startsWith("..") || path.isAbsolute(relDest)) {
      return {
        status: 400,
        body: {
          ok: false,
          error_code: "DIAGNOSTICS_INVALID",
          error_message: "Resolved diagnostics file path escaped diagnostics root",
        },
      };
    }

    const writeResult = await (this.#writeQueue = this.#writeQueue
      .catch(() => {})
      .then(async () => {
        await fs.mkdir(resolvedRoot, { recursive: true });
        const tmpPath = path.resolve(
          resolvedRoot,
          `${filename}.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}`
        );
        await fs.writeFile(tmpPath, serialized, "utf8");
        try {
          await fs.rename(tmpPath, destPath);
        } catch (err) {
          await fs.unlink(tmpPath).catch(() => {});
          throw err;
        }
        const ents = await fs.readdir(resolvedRoot, { withFileTypes: true }).catch(() => []);
        const jsonFiles = [];
        for (const ent of ents) {
          if (!ent.isFile() || !ent.name.endsWith(".json") || ent.name.includes(".tmp.")) continue;
          const full = path.join(resolvedRoot, ent.name);
          const st = await fs.stat(full).catch(() => null);
          if (st?.isFile()) jsonFiles.push({ name: ent.name, full, mtimeMs: st.mtimeMs });
        }
        jsonFiles.sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name));
        for (const stale of jsonFiles.slice(MAX_CLIENT_DIAGNOSTICS_FILES)) {
          await fs.unlink(stale.full).catch(() => {});
        }
        return { kept_files: Math.min(jsonFiles.length, MAX_CLIENT_DIAGNOSTICS_FILES) };
      }));

    this.#notifyPendingRequests({
      report_id: reportId,
      filename,
      file_path: destPath,
      bytes,
      platform,
      device_id: deviceId,
      app_version: appVersion,
      reason,
      request_id: requestId,
      stored_at: receivedAt,
      has_logs: hasValidLogs || hasValidCrashTrace,
      ...(probe !== null ? { probe } : {}),
    });

    return {
      status: 200,
      body: {
        ok: true,
        data: {
          report_id: reportId,
          filename,
          bytes,
          stored_at: receivedAt,
          kept_files: writeResult.kept_files,
          ...(requestId ? { request_id: requestId } : {}),
        },
      },
    };
  }

  /**
   * Actively requests diagnostic logs from online CatLink clients (LAN/loopback WS + optional 5G dual-cloud fanout)
   * and optionally waits up to `wait_timeout_ms` (<= 30s) for newly uploaded report filenames.
   * Strictly loopback-only (`isLocalHttp`).
   */
  async handleRequestLogs({
    body,
    isLocalHttp,
    pool,
    authToken,
    ownerSyncEntity,
    broadcastWs,
    getWsClientCount,
  }) {
    if (!isLocalHttp) {
      return {
        status: 403,
        body: {
          ok: false,
          error_code: "LOOPBACK_ONLY",
          error_message: "Active client diagnostics fetch is restricted to local loopback",
        },
      };
    }

    const payload = body && typeof body === "object" && !Array.isArray(body) ? body : {};
    const requestId =
      sanitizeSlug(payload.request_id, "", 32) || `dlog_${crypto.randomBytes(4).toString("hex")}`;
    const targetDeviceId =
      typeof payload.target_device_id === "string" && payload.target_device_id.trim()
        ? sanitizeSlug(payload.target_device_id, "", 48)
        : "";
    const targetPlatform =
      typeof payload.target_platform === "string" && payload.target_platform.trim()
        ? sanitizeSlug(payload.target_platform, "", 24).toLowerCase()
        : "";
    const reason =
      typeof payload.reason === "string" && payload.reason.trim()
        ? payload.reason.trim().slice(0, 64)
        : "assistant_fetch";
    const includeCloud = payload.include_cloud !== false;
    const rawWait = Number(payload.wait_timeout_ms ?? 0);
    const waitTimeoutMs = Number.isFinite(rawWait) && rawWait > 0 ? Math.min(MAX_WAIT_TIMEOUT_MS, Math.floor(rawWait)) : 0;
    const rawExpected = Number(payload.expected_count ?? 1);
    const minReports = Number.isFinite(rawExpected) && rawExpected >= 1 ? Math.min(8, Math.floor(rawExpected)) : 1;

    const requestedAtMs = Date.now();
    const eventData = {
      request_id: requestId,
      ...(targetDeviceId ? { target_device_id: targetDeviceId } : {}),
      ...(targetPlatform ? { target_platform: targetPlatform } : {}),
      reason,
      requested_at_ms: requestedAtMs,
    };

    // Register waiter BEFORE broadcasting so ultra-fast loopback/LAN uploads never race ahead of registration
    let waitPromise = null;
    if (waitTimeoutMs > 0) {
      waitPromise = this.#registerWaiter({
        kind: "client_logs",
        requestId,
        targetDeviceId,
        targetPlatform,
        minReports,
        waitTimeoutMs,
      });
    }

    // 1. Broadcast to all connected local & LAN TLS WebSocket clients
    const wsClientsNotified = typeof getWsClientCount === "function" ? Number(getWsClientCount()) || 0 : 0;
    broadcastWs({ type: "request_client_logs", data: eventData }, null);

    // 2. Fanout authenticated SYSTEM_CONTROL frame to all active clouds for 5G clients
    let cloudNodesNotified = [];
    if (includeCloud && ownerSyncEntity && pool.getAuthenticatedNodeIds().length > 0) {
      const proofFields = {
        target_device_id: targetDeviceId,
        target_platform: targetPlatform,
        reason,
        requested_at_ms: requestedAtMs,
      };
      const syncProofV2 = computeSyncProofV2(
        authToken,
        CATLINK_OP_REQUEST_CLIENT_LOGS,
        "diagnostics",
        requestId,
        proofFields
      );
      try {
        const sent = await pool.sendMessage({
          targetEntity: ownerSyncEntity,
          originKind: ORIGIN_KINDS.SYSTEM_CONTROL,
          dedupeKey: `req-logs:${requestId}`,
          fanoutAllNodes: true,
          payload: {
            op: CATLINK_OP_REQUEST_CLIENT_LOGS,
            source: pool.peerId,
            recipients: [ownerSyncEntity],
            body: "",
            meta: {
              ...eventData,
              target_device_id: targetDeviceId,
              target_platform: targetPlatform,
              sync_proof: syncProofV2,
              sync_proof_v2: syncProofV2,
            },
          },
        });
        cloudNodesNotified = Array.isArray(sent?.fanout_node_ids)
          ? sent.fanout_node_ids
          : sent?.node_id
            ? [sent.node_id]
            : [];
      } catch {
        cloudNodesNotified = [];
      }
    }

    let reports = [];
    let timedOut = false;
    if (waitPromise) {
      const waitRes = await waitPromise;
      reports = waitRes.reports;
      timedOut = waitRes.timedOut;
    }

    return {
      status: 200,
      body: {
        ok: true,
        data: {
          request_id: requestId,
          requested_at_ms: requestedAtMs,
          target_device_id: targetDeviceId || null,
          target_platform: targetPlatform || null,
          reason,
          ws_clients_notified: wsClientsNotified,
          cloud_nodes_notified: cloudNodesNotified,
          waited_ms: waitTimeoutMs > 0 ? Math.max(0, Date.now() - requestedAtMs) : 0,
          timed_out: timedOut,
          reports,
        },
      },
    };
  }

  /**
   * Batch 3 (v1.10.0): Dispatches an authenticated read-only network probe request
   * (`catlink_phone_diag_request`) to mobile clients over LAN WS and full-cloud `P_owner` fanout,
   * optionally waiting up to `wait_timeout_ms` (<= 30s) for structured `probe` reports via
   * `POST /api/v1/diagnostics/client-logs`.
   */
  async handlePhoneDiagRequest({
    body,
    isLocalHttp = true,
    isTrustedPeerBridge = false,
    rpcPrimary,
    pool,
    authToken,
    ownerSyncEntity,
    machineId = null,
    broadcastWs,
    getWsClientCount,
  }) {
    if (!isLocalHttp && !isTrustedPeerBridge) {
      return {
        status: 403,
        body: {
          ok: false,
          error_code: "LOOPBACK_ONLY",
          error_message: "Phone diagnostics request is restricted to local loopback or trusted peer bridge",
        },
      };
    }

    if (!this.#checkPhoneDiagRateLimit()) {
      return {
        status: 429,
        body: {
          ok: false,
          error_code: "RATE_LIMITED",
          error_message: `Too many phone diagnostics requests (limit ${PHONE_DIAG_RATE_LIMIT_MAX} per ${PHONE_DIAG_RATE_LIMIT_WINDOW_MS / 1000}s)`,
        },
      };
    }

    const payload = body && typeof body === "object" && !Array.isArray(body) ? body : {};
    const requestId =
      sanitizeSlug(payload.request_id, "", 36) || `pdiag_${Date.now().toString(36)}_${crypto.randomBytes(4).toString("hex")}`;
    const fromMachine =
      sanitizeSlug(payload.from_machine, "", 48) ||
      sanitizeSlug(machineId || pool?.machineId, "development", 48);

    const rawHosts = Array.isArray(payload.dns_hosts) ? payload.dns_hosts : [];
    const dnsHosts = [];
    const seenHosts = new Set();
    for (const h of rawHosts) {
      if (dnsHosts.length >= 16) break;
      const clean = String(h ?? "").trim().toLowerCase();
      if (!clean || clean.length > 253 || !/^[a-z0-9._-]+$/.test(clean)) continue;
      if (seenHosts.has(clean)) continue;
      seenHosts.add(clean);
      dnsHosts.push(clean);
    }

    const includeCloud = payload.include_cloud !== false;
    const rawWait = Number(payload.wait_timeout_ms ?? 0);
    const waitTimeoutMs = Number.isFinite(rawWait) && rawWait > 0 ? Math.min(MAX_WAIT_TIMEOUT_MS, Math.floor(rawWait)) : 0;

    const effectiveRpcPrimary = rpcPrimary !== undefined ? rpcPrimary !== false : this.#rpcPrimary;
    if (!payload._proxied && !effectiveRpcPrimary && this.#peerSync?.callPeerRpc) {
      const primaryPeer = this.#findOnlinePrimaryPeer(machineId || pool?.machineId || "");
      if (primaryPeer) {
        return await this.#peerSync.callPeerRpc(primaryPeer.machine_id, {
          method: "POST",
          path: "/api/v1/phone/diagnostics/request",
          body: {
            ...payload,
            from_machine: fromMachine,
            _proxied: true,
          },
          timeoutMs: Math.min(40_000, waitTimeoutMs + 10_000),
        });
      }
    }

    const requestedAtMs = Date.now();
    const eventData = {
      request_id: requestId,
      from_machine: fromMachine,
      dns_hosts: dnsHosts,
      requested_at_ms: requestedAtMs,
    };

    let waitPromise = null;
    if (waitTimeoutMs > 0) {
      waitPromise = this.#registerWaiter({
        kind: "phone_diag",
        requestId,
        minReports: 1,
        waitTimeoutMs,
      });
    }

    const wsClientsNotified = typeof getWsClientCount === "function" ? Number(getWsClientCount()) || 0 : 0;
    broadcastWs?.({ type: "phone_diag_request", data: eventData }, null);

    let cloudNodesNotified = [];
    if (includeCloud && ownerSyncEntity && pool?.getAuthenticatedNodeIds?.().length > 0) {
      const syncProofV2 = computeSyncProofV2(
        authToken,
        CATLINK_OP_PHONE_DIAG_REQUEST,
        "phone_diag",
        requestId,
        {
          from_machine: fromMachine,
          dns_hosts: dnsHosts,
          requested_at_ms: requestedAtMs,
        }
      );
      try {
        const sent = await pool.sendMessage({
          targetEntity: ownerSyncEntity,
          originKind: ORIGIN_KINDS.SYSTEM_CONTROL,
          dedupeKey: `phone-diag:${requestId}`,
          fanoutAllNodes: true,
          payload: {
            op: CATLINK_OP_PHONE_DIAG_REQUEST,
            source: pool.peerId,
            recipients: [ownerSyncEntity],
            body: "",
            meta: {
              ...eventData,
              sync_proof: syncProofV2,
              sync_proof_v2: syncProofV2,
            },
          },
        });
        cloudNodesNotified = Array.isArray(sent?.fanout_node_ids)
          ? sent.fanout_node_ids
          : sent?.node_id
            ? [sent.node_id]
            : [];
      } catch {
        cloudNodesNotified = [];
      }
    }

    let reports = [];
    let timedOut = false;
    if (waitPromise) {
      const waitRes = await waitPromise;
      reports = waitRes.reports;
      timedOut = waitRes.timedOut;
    }

    const outputReports = isLocalHttp
      ? reports
      : reports.map(({ file_path: _omittedPath, ...rest }) => rest);

    return {
      status: 200,
      body: {
        ok: true,
        data: {
          request_id: requestId,
          from_machine: fromMachine,
          dns_hosts: dnsHosts,
          requested_at_ms: requestedAtMs,
          ws_clients_notified: wsClientsNotified,
          cloud_nodes_notified: cloudNodesNotified,
          waited_ms: waitTimeoutMs > 0 ? Math.max(0, Date.now() - requestedAtMs) : 0,
          timed_out: timedOut,
          reports: outputReports,
        },
      },
    };
  }

  /**
   * Batch 3 (v1.10.0): Returns the latest structured mobile network probe report(s)
   * persisted via `POST /api/v1/diagnostics/client-logs`.
   */
  async handlePhoneDiagLatest({
    getParam,
    isLocalHttp = true,
    isTrustedPeerBridge = false,
    rpcPrimary,
  } = {}) {
    if (!isLocalHttp && !isTrustedPeerBridge) {
      return {
        status: 403,
        body: {
          ok: false,
          error_code: "LOOPBACK_ONLY",
          error_message: "Phone diagnostics lookup is restricted to local loopback or trusted peer bridge",
        },
      };
    }

    const readParam = typeof getParam === "function" ? getParam : () => "";
    const directOnly = readParam("direct_only") === "1" || readParam("direct_only") === "true";
    const reqIdFilter = sanitizeSlug(readParam("request_id"), "", 48).toLowerCase();
    const rawLimit = Number(readParam("limit") ?? 5);
    const limit = Number.isFinite(rawLimit) && rawLimit >= 1 ? Math.min(MAX_CLIENT_DIAGNOSTICS_FILES, Math.floor(rawLimit)) : 5;

    const effectiveRpcPrimary = rpcPrimary !== undefined ? rpcPrimary !== false : this.#rpcPrimary;
    if (!directOnly && !effectiveRpcPrimary && this.#peerSync?.callPeerRpc) {
      const primaryPeer = this.#findOnlinePrimaryPeer();
      if (primaryPeer) {
        const proxyQuery = { direct_only: "1" };
        if (reqIdFilter) proxyQuery.request_id = reqIdFilter;
        const rawLimitParam = readParam("limit");
        if (rawLimitParam !== undefined && rawLimitParam !== null && String(rawLimitParam).trim() !== "") {
          proxyQuery.limit = String(limit);
        }
        return await this.#peerSync.callPeerRpc(primaryPeer.machine_id, {
          method: "GET",
          path: "/api/v1/phone/diagnostics/latest",
          query: proxyQuery,
          timeoutMs: 10_000,
        });
      }
    }

    const includeLogs =
      isLocalHttp === true &&
      (readParam("include_logs") === "1" || readParam("include_logs") === "true");

    const ents = await fs.readdir(this.#diagnosticsRoot, { withFileTypes: true }).catch(() => []);
    const candidates = [];
    for (const ent of ents) {
      if (!ent.isFile() || !ent.name.endsWith(".json") || ent.name.includes(".tmp.")) continue;
      const full = path.join(this.#diagnosticsRoot, ent.name);
      const st = await fs.stat(full).catch(() => null);
      if (!st?.isFile()) continue;
      if (st.size > MAX_CLIENT_DIAGNOSTICS_BYTES + 4096) continue;
      candidates.push({ name: ent.name, full, mtimeMs: st.mtimeMs });
    }
    candidates.sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name));

    const envelopeOverheadBytes = Buffer.byteLength(
      JSON.stringify({
        ok: true,
        data: {
          request_id: reqIdFilter || null,
          count: MAX_CLIENT_DIAGNOSTICS_FILES,
          truncated: false,
          latest: null,
          reports: [],
        },
      }),
      "utf8"
    );
    let usedBytes = envelopeOverheadBytes;
    let latestItem = null;
    let truncated = false;
    const matched = [];

    for (const file of candidates) {
      if (matched.length >= limit) break;
      try {
        const raw = await fs.readFile(file.full, "utf8");
        const obj = JSON.parse(raw);
        if (!obj || typeof obj !== "object" || Array.isArray(obj)) continue;
        if (!isNonEmptyPlainObject(obj.probe)) continue;
        if (reqIdFilter && String(obj.request_id ?? "").toLowerCase() !== reqIdFilter) continue;

        const baseItem = {
          report_id: obj.report_id ?? null,
          request_id: obj.request_id ?? null,
          filename: file.name,
          received_at: obj.received_at ?? null,
          device_id: obj.device_id ?? null,
          platform: obj.platform ?? null,
          app_version: obj.app_version ?? null,
          reason: obj.reason ?? null,
          probe: obj.probe,
          logs_count: Array.isArray(obj.logs) ? obj.logs.length : typeof obj.logs === "string" && obj.logs ? 1 : 0,
        };
        const item = includeLogs ? { ...baseItem, logs: obj.logs ?? [] } : baseItem;
        const itemBytes = Buffer.byteLength(JSON.stringify(item), "utf8");

        if (matched.length === 0) {
          let candidateLatest = item;
          let candidateLatestBytes = itemBytes;
          if (includeLogs && usedBytes + itemBytes + candidateLatestBytes > MAX_PHONE_DIAG_RESPONSE_BYTES) {
            const summaryBytes = Buffer.byteLength(JSON.stringify(baseItem), "utf8");
            if (usedBytes + itemBytes + summaryBytes <= MAX_PHONE_DIAG_RESPONSE_BYTES) {
              candidateLatest = baseItem;
              candidateLatestBytes = summaryBytes;
            }
          }
          const deltaBytes = itemBytes + candidateLatestBytes;
          if (usedBytes + deltaBytes > MAX_PHONE_DIAG_RESPONSE_BYTES) {
            truncated = true;
            break;
          }
          usedBytes += deltaBytes;
          latestItem = candidateLatest;
          matched.push(item);
        } else {
          const deltaBytes = itemBytes + 1;
          if (usedBytes + deltaBytes > MAX_PHONE_DIAG_RESPONSE_BYTES) {
            truncated = true;
            break;
          }
          usedBytes += deltaBytes;
          matched.push(item);
        }
      } catch {}
    }

    return {
      status: 200,
      body: {
        ok: true,
        data: {
          request_id: reqIdFilter || null,
          count: matched.length,
          truncated,
          latest: latestItem,
          reports: matched,
        },
      },
    };
  }

  async handleList({ isLocalHttp }) {
    if (!isLocalHttp) {
      return {
        status: 403,
        body: {
          ok: false,
          error_code: "LOOPBACK_ONLY",
          error_message: "Diagnostics listing is restricted to local loopback",
        },
      };
    }
    const ents = await fs.readdir(this.#diagnosticsRoot, { withFileTypes: true }).catch(() => []);
    const files = [];
    for (const ent of ents) {
      if (!ent.isFile() || !ent.name.endsWith(".json") || ent.name.includes(".tmp.")) continue;
      const full = path.join(this.#diagnosticsRoot, ent.name);
      const st = await fs.stat(full).catch(() => null);
      if (st?.isFile()) {
        files.push({ filename: ent.name, bytes: st.size, updated_at_ms: Math.floor(st.mtimeMs) });
      }
    }
    files.sort((a, b) => b.updated_at_ms - a.updated_at_ms || b.filename.localeCompare(a.filename));
    return { status: 200, body: { ok: true, data: { files: files.slice(0, MAX_CLIENT_DIAGNOSTICS_FILES) } } };
  }

  close() {
    for (const entry of [...this.#pendingRequests.values()]) {
      entry.finish(true);
    }
    this.#pendingRequests.clear();
    this.#phoneDiagRequestTimestamps = [];
  }
}
