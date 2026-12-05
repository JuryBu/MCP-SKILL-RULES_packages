import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { MAX_CLIENT_DIAGNOSTICS_BYTES, MAX_CLIENT_DIAGNOSTICS_FILES } from "./http-utils.mjs";

function sanitizeSlug(val, fallback, maxLen = 32) {
  const cleaned = String(val ?? "")
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, maxLen);
  return cleaned || fallback;
}

/**
 * Rolling bounded storage for client diagnostic/crash log reports (`POST/GET /api/v1/diagnostics/client-logs`).
 * Caps individual reports at 512 KiB and retains only the newest 20 files atomically on disk.
 */
export class CatLinkDiagnosticsStore {
  #diagnosticsRoot;
  #writeQueue = Promise.resolve();

  constructor({ diagnosticsRoot }) {
    this.#diagnosticsRoot = path.resolve(diagnosticsRoot);
  }

  get diagnosticsRoot() {
    return this.#diagnosticsRoot;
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
    const reason = sanitizeSlug(body.reason, "manual", 32).toLowerCase();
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
    const filename = `${tsTag}_${platform}_${deviceId}_${reason}_${crypto.randomBytes(3).toString("hex")}.json`;

    const writeResult = await (this.#writeQueue = this.#writeQueue
      .catch(() => {})
      .then(async () => {
        await fs.mkdir(this.#diagnosticsRoot, { recursive: true });
        const destPath = path.join(this.#diagnosticsRoot, filename);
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
}
