import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { ORIGIN_KINDS } from "../protocol.mjs";
import { CATLINK_OP_REQUEST_CLIENT_LOGS, computeSyncProofV2 } from "../catlink-rpc.mjs";
import { MAX_CLIENT_DIAGNOSTICS_BYTES, MAX_CLIENT_DIAGNOSTICS_FILES } from "./http-utils.mjs";

const MAX_WAIT_TIMEOUT_MS = 30_000;
const MAX_PENDING_LOG_REQUESTS = 32;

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
  #writeQueue = Promise.resolve();
  #pendingRequests = new Map(); // requestId -> { requestId, targetDeviceId, targetPlatform, minReports, matchedReports, timer, finish }

  constructor({ diagnosticsRoot }) {
    this.#diagnosticsRoot = path.resolve(diagnosticsRoot);
  }

  get diagnosticsRoot() {
    return this.#diagnosticsRoot;
  }

  #notifyPendingRequests(reportSummary) {
    if (this.#pendingRequests.size === 0) return;
    for (const entry of [...this.#pendingRequests.values()]) {
      let matched = false;
      if (reportSummary.request_id) {
        matched = reportSummary.request_id.toLowerCase() === entry.requestId.toLowerCase();
      } else {
        const deviceOk = !entry.targetDeviceId || entry.targetDeviceId.toLowerCase() === reportSummary.device_id.toLowerCase();
        const platOk = !entry.targetPlatform || entry.targetPlatform.toLowerCase() === reportSummary.platform.toLowerCase();
        matched = deviceOk && platOk;
      }
      if (!matched) continue;
      entry.matchedReports.push(reportSummary);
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

    const deviceId = sanitizeSlug(body.device_id, "unknown-device", 48);
    const platform = sanitizeSlug(body.platform, "unknown", 24).toLowerCase();
    const appVersion = String(body.app_version ?? "").trim().slice(0, 48) || "unknown";
    const reason = sanitizeSlug(body.reason, "manual", 64).toLowerCase();
    const requestId = extractRequestId(body, reason);
    const logs = body.logs;
    const hasValidLogs =
      (typeof logs === "string" && logs.length > 0) ||
      (Array.isArray(logs) && logs.length > 0);
    const crashTrace = typeof body.crash_trace === "string" ? body.crash_trace : null;
    if (!hasValidLogs && !crashTrace) {
      return {
        status: 400,
        body: { ok: false, error_code: "DIAGNOSTICS_INVALID", error_message: "logs or crash_trace is required" },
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
      logs: logs ?? [],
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
    const destPath = path.join(this.#diagnosticsRoot, filename);

    const writeResult = await (this.#writeQueue = this.#writeQueue
      .catch(() => {})
      .then(async () => {
        await fs.mkdir(this.#diagnosticsRoot, { recursive: true });
        const tmpPath = path.join(
          this.#diagnosticsRoot,
          `${filename}.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}`
        );
        await fs.writeFile(tmpPath, serialized, "utf8");
        try {
          await fs.rename(tmpPath, destPath);
        } catch (err) {
          await fs.unlink(tmpPath).catch(() => {});
          throw err;
        }
        const ents = await fs.readdir(this.#diagnosticsRoot, { withFileTypes: true }).catch(() => []);
        const jsonFiles = [];
        for (const ent of ents) {
          if (!ent.isFile() || !ent.name.endsWith(".json") || ent.name.includes(".tmp.")) continue;
          const full = path.join(this.#diagnosticsRoot, ent.name);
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
      while (this.#pendingRequests.size >= MAX_PENDING_LOG_REQUESTS) {
        const oldestKey = this.#pendingRequests.keys().next().value;
        const oldest = this.#pendingRequests.get(oldestKey);
        oldest?.finish(true);
      }
      waitPromise = new Promise((resolve) => {
        const entry = {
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
            this.#pendingRequests.delete(requestId);
            resolve({ reports: [...entry.matchedReports], timedOut });
          },
        };
        entry.timer = setTimeout(() => entry.finish(true), waitTimeoutMs);
        entry.timer.unref?.();
        this.#pendingRequests.set(requestId, entry);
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
  }
}
