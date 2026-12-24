import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { createRelayError } from "./protocol.mjs";
import { extractWorkspaceLabel } from "./catlink-metadata-bridge.mjs";

const DEFAULT_TIMEOUT_MS = 12_000;
const DEFAULT_DIRECTORY_CACHE_MS = 5_000;
const DEFAULT_RESTART_RETRY_BUDGET_MS = 22_000;
const DEFAULT_RESTART_RETRY_DELAYS_MS = Object.freeze([300, 600, 1_000, 1_500, 2_000]);
const MAX_CORE_RESPONSE_BYTES = 4 * 1024 * 1024; // 4 MiB bounded read
const SOURCE_RANK = Object.freeze({ shared_contact: 3, recent_live: 2, binding: 1 });

export const DEFAULT_CATLINK_CALLER = Object.freeze({
  machine_id: "development",
  host: "catlink",
  surface: "bridge",
  conversation_id: "owner-catlink",
});

function assertLoopbackUrl(urlStr) {
  const parsed = new URL(urlStr);
  const host = parsed.hostname.toLowerCase();
  if (host !== "127.0.0.1" && host !== "localhost" && host !== "::1" && host !== "[::1]") {
    throw createRelayError("CORE_BRIDGE_LOOPBACK_ONLY", `Core bridge endpoint must be loopback (got ${host})`);
  }
  return parsed.toString();
}

function extractJsonFromMcpResponse(rawBody, contentType = "") {
  const ct = String(contentType).toLowerCase();
  if (ct.includes("text/event-stream")) {
    const lines = String(rawBody).split(/\r?\n/);
    let lastData = null;
    for (const line of lines) {
      if (line.startsWith("data:")) {
        const trimmed = line.slice(5).trim();
        if (trimmed) lastData = trimmed;
      }
    }
    if (!lastData) {
      throw createRelayError("CORE_MCP_EMPTY_SSE", "Empty SSE response from communication-core");
    }
    return JSON.parse(lastData);
  }
  return JSON.parse(String(rawBody));
}

function parseCoreToolResult(rpcResponse) {
  if (rpcResponse?.error) {
    throw createRelayError(
      "CORE_MCP_RPC_ERROR",
      rpcResponse.error.message ?? "communication-core JSON-RPC error",
      { rpcCode: rpcResponse.error.code }
    );
  }
  const result = rpcResponse?.result;
  if (!result || typeof result !== "object") {
    throw createRelayError("CORE_MCP_BAD_RESULT", "Invalid tool result from communication-core");
  }
  const textPart = Array.isArray(result.content)
    ? result.content.find((c) => c?.type === "text" && typeof c.text === "string")?.text ?? ""
    : "";
  const sc = result.structuredContent && typeof result.structuredContent === "object"
    ? result.structuredContent
    : null;

  if (result.isError || sc?.ok === false || sc?.error) {
    const errObj = sc?.error && typeof sc.error === "object" ? sc.error : {};
    throw createRelayError(
      errObj.code ?? "CORE_TOOL_ERROR",
      errObj.message ?? (textPart || "communication-core returned tool error"),
      { details: sc ?? undefined }
    );
  }
  if (sc) {
    return sc;
  }
  const jsonStart = textPart.indexOf("{");
  if (jsonStart >= 0) {
    try {
      return JSON.parse(textPart.slice(jsonStart));
    } catch {
      // fall through
    }
  }
  return { raw_text: textPart };
}

const PRE_CONNECT_REFUSED_CODES = new Set([
  "ECONNREFUSED",
  "ENOTFOUND",
  "EHOSTUNREACH",
  "UND_ERR_CONNECT_TIMEOUT",
]);

function isPreConnectRefusedError(err, depth = 0) {
  if (!err || depth > 4) return false;
  const code = String(err.code ?? "");
  if (
    PRE_CONNECT_REFUSED_CODES.has(code) ||
    code === "ENOENT" ||
    code === "CORE_BRIDGE_ENDPOINT_INVALID"
  ) {
    return true;
  }
  if (err instanceof SyntaxError && depth === 0) {
    return true;
  }
  if (Array.isArray(err.errors) && err.errors.length > 0) {
    return err.errors.every((sub) => isPreConnectRefusedError(sub, depth + 1));
  }
  if (err.cause) {
    return isPreConnectRefusedError(err.cause, depth + 1);
  }
  const msg = String(err.message ?? "");
  return /ECONNREFUSED/i.test(msg);
}

function shouldReloadEndpointOnError(err) {
  if (!err) return false;
  if (isPreConnectRefusedError(err)) return true;
  const code = err.code ?? err.cause?.code ?? "";
  if (
    code === "ECONNREFUSED" ||
    code === "ECONNRESET" ||
    code === "UND_ERR_SOCKET" ||
    code === "CORE_MCP_HTTP_404" ||
    code === "CORE_MCP_HTTP_401"
  ) {
    return true;
  }
  const msg = String(err.message ?? "");
  return /ECONNREFUSED|fetch failed|socket/i.test(msg);
}

async function readBoundedResponseText(resp, maxBytes) {
  if (!resp.body || typeof resp.body.getReader !== "function") {
    const text = await resp.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      throw createRelayError("CORE_MCP_RESPONSE_TOO_LARGE", `communication-core response exceeded ${maxBytes} bytes`);
    }
    return text;
  }
  const reader = resp.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw createRelayError("CORE_MCP_RESPONSE_TOO_LARGE", `communication-core response exceeded ${maxBytes} bytes`);
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total).toString("utf8");
}

function parseAuthorKey(authorKey) {
  if (typeof authorKey !== "string") return { machine_id: "", host: "board" };
  try {
    const arr = JSON.parse(authorKey);
    if (Array.isArray(arr)) {
      return { machine_id: String(arr[0] ?? ""), host: String(arr[1] ?? "board") };
    }
  } catch {}
  return { machine_id: "", host: "board" };
}

function parseTimestampMs(raw) {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) return raw;
  if (typeof raw === "string" && raw.trim()) {
    const ms = Date.parse(raw.trim());
    if (Number.isFinite(ms)) return ms;
  }
  return null;
}

/**
 * Zero-intrusion bridge client talking to a local communication-core HTTP MCP endpoint
 * (strictly loopback 127.0.0.1 / localhost). Supports dynamic runtime endpoint file discovery
 * with automatic reload after core hot-swaps, per-conversation ordered delivery, live host
 * discovery (antigravity/codex/windsurf), and full 5-stage event tracking.
 */
export class CommunicationCoreBridge {
  #endpointUrl;
  #endpointFile;
  #bearerToken;
  #caller;
  #localMachineId;
  #timeoutMs;
  #directoryCacheMs;
  #restartRetryBudgetMs;
  #restartRetryDelaysMs;
  #closeController = new AbortController();
  #cachedDirectory = null;
  #cachedDirectoryAt = 0;
  #cachedDirGen = 0;
  #nextDirGen = 1;
  #inflightDirectory = null;
  #lastBoardsSnapshot = null;
  #lastContactsSnapshot = null;
  #lastBindingsSnapshot = null;
  #lastLiveByKey = new Map();
  #surfaceByEntityId = new Map();
  #sendChains = new Map(); // targetKey -> Promise tail (guarantees FIFO burst ordering per conversation)
  #boardMembersCache = new Map(); // `${machineId}:${boardId}` -> { members, fetchedAtMs }
  #inflightBoardMembers = new Map(); // `${machineId}:${boardId}` -> Promise
  #activeControllers = new Set();
  #maxRemoteMachines = 16;
  #closed = false;
  #reqSeq = 1;

  constructor({
    endpointUrl = null,
    endpointFile = null,
    bearerToken = "",
    caller = DEFAULT_CATLINK_CALLER,
    localMachineId = "local",
    maxRemoteMachines = 16,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    directoryCacheMs = DEFAULT_DIRECTORY_CACHE_MS,
    restartRetryBudgetMs = DEFAULT_RESTART_RETRY_BUDGET_MS,
    restartRetryDelaysMs = DEFAULT_RESTART_RETRY_DELAYS_MS,
  }) {
    if (!endpointUrl && !endpointFile) {
      throw createRelayError("CORE_BRIDGE_CONFIG_INVALID", "Either endpointUrl or endpointFile is required");
    }
    if (endpointUrl) {
      this.#endpointUrl = assertLoopbackUrl(endpointUrl);
    } else {
      this.#endpointUrl = null;
    }
    this.#endpointFile = endpointFile ? path.resolve(endpointFile) : null;
    if (!caller?.host || !caller?.conversation_id) {
      throw createRelayError("CORE_BRIDGE_CALLER_INVALID", "caller with host and conversation_id is required");
    }
    this.#bearerToken = bearerToken ?? "";
    this.#localMachineId = localMachineId;
    const resolvedCaller = { ...caller };
    if (
      caller === DEFAULT_CATLINK_CALLER ||
      !resolvedCaller.machine_id ||
      (resolvedCaller.machine_id === DEFAULT_CATLINK_CALLER.machine_id && localMachineId && localMachineId !== "development")
    ) {
      resolvedCaller.machine_id = localMachineId || "local";
    }
    this.#caller = resolvedCaller;
    this.#maxRemoteMachines = Math.max(1, Math.min(64, Number(maxRemoteMachines) || 16));
    this.#timeoutMs = Math.max(1000, Number(timeoutMs) || DEFAULT_TIMEOUT_MS);
    this.#directoryCacheMs = Math.max(0, Number(directoryCacheMs) || DEFAULT_DIRECTORY_CACHE_MS);
    this.#restartRetryBudgetMs = Math.max(0, Number(restartRetryBudgetMs ?? DEFAULT_RESTART_RETRY_BUDGET_MS) || 0);
    const parsedDelays = Array.isArray(restartRetryDelaysMs)
      ? restartRetryDelaysMs.map((d) => Math.max(10, Number(d) || 0)).filter((d) => Number.isFinite(d) && d > 0)
      : [];
    this.#restartRetryDelaysMs = parsedDelays.length > 0 ? parsedDelays : [...DEFAULT_RESTART_RETRY_DELAYS_MS];
  }

  get caller() {
    return { ...this.#caller };
  }

  close() {
    this.#closed = true;
    try {
      this.#closeController.abort();
    } catch {}
    for (const ac of [...this.#activeControllers]) {
      try {
        ac.abort();
      } catch {}
    }
    this.#activeControllers.clear();
    this.#inflightBoardMembers.clear();
    this.#inflightDirectory = null;
  }

  getKnownSurface(entityId, fallback = "desktop") {
    return this.#surfaceByEntityId.get(entityId) ?? fallback;
  }

  async resolveEndpointUrl({ forceReload = false } = {}) {
    if (!forceReload && this.#endpointUrl) {
      return this.#endpointUrl;
    }
    if (!this.#endpointFile) {
      if (!this.#endpointUrl) {
        throw createRelayError("CORE_BRIDGE_ENDPOINT_MISSING", "No communication-core endpoint configured");
      }
      return this.#endpointUrl;
    }
    const raw = await fs.readFile(this.#endpointFile, "utf8");
    const parsed = JSON.parse(raw.replace(/^\uFEFF/, ""));
    const urlStr = parsed?.url;
    if (typeof urlStr !== "string" || !urlStr) {
      throw createRelayError("CORE_BRIDGE_ENDPOINT_INVALID", "Invalid url in core endpoint file");
    }
    this.#endpointUrl = assertLoopbackUrl(urlStr);
    return this.#endpointUrl;
  }

  async #postRpcOnce(url, body, timeoutMs, signal) {
    if (this.#closed) {
      throw createRelayError("CORE_BRIDGE_CLOSED", "CommunicationCoreBridge is closed");
    }
    const headers = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    };
    if (this.#bearerToken) {
      headers.Authorization = `Bearer ${this.#bearerToken}`;
    }
    const ac = new AbortController();
    this.#activeControllers.add(ac);
    const timeoutSig = AbortSignal.timeout(timeoutMs);
    const combinedSignal = signal ? AbortSignal.any([ac.signal, signal, timeoutSig]) : AbortSignal.any([ac.signal, timeoutSig]);
    try {
      const resp = await fetch(url, {
        method: "POST",
        headers,
        body,
        redirect: "error",
        signal: combinedSignal,
      });
      const text = await readBoundedResponseText(resp, MAX_CORE_RESPONSE_BYTES);
      if (!resp.ok) {
        const code = resp.status === 404 ? "CORE_MCP_HTTP_404" : resp.status === 401 ? "CORE_MCP_HTTP_401" : "CORE_MCP_HTTP_ERROR";
        throw createRelayError(code, `communication-core HTTP ${resp.status}: ${text.slice(0, 200)}`);
      }
      const rpc = extractJsonFromMcpResponse(text, resp.headers.get("content-type") ?? "");
      return parseCoreToolResult(rpc);
    } finally {
      this.#activeControllers.delete(ac);
    }
  }

  #sleepAbortable(ms, signal = null) {
    const delayMs = Math.max(1, Math.floor(Number(ms) || 0));
    if (this.#closed || signal?.aborted || this.#closeController.signal.aborted) {
      return Promise.resolve(false);
    }
    return new Promise((resolve) => {
      let settled = false;
      const done = (ok) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.#closeController.signal.removeEventListener("abort", onAbort);
        signal?.removeEventListener?.("abort", onAbort);
        resolve(ok);
      };
      const onAbort = () => done(false);
      const timer = setTimeout(() => done(true), delayMs);
      timer.unref?.();
      this.#closeController.signal.addEventListener("abort", onAbort, { once: true });
      signal?.addEventListener?.("abort", onAbort, { once: true });
    });
  }

  async callTool(
    toolName,
    args = {},
    { timeoutMs = this.#timeoutMs, signal = null, restartRetryBudgetMs = 0 } = {}
  ) {
    const id = this.#reqSeq++;
    const body = JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: {
        name: toolName,
        arguments: {
          caller: this.#caller,
          ...args,
        },
      },
    });

    const retryBudgetMs =
      this.#endpointFile && Number(restartRetryBudgetMs) > 0 ? Math.floor(Number(restartRetryBudgetMs)) : 0;
    const deadlineMs = retryBudgetMs > 0 ? Date.now() + retryBudgetMs : 0;

    let currentUrl = null;
    let lastErr = null;
    try {
      currentUrl = await this.resolveEndpointUrl({ forceReload: false });
      return await this.#postRpcOnce(currentUrl, body, timeoutMs, signal);
    } catch (err) {
      lastErr = err;
      if (!this.#endpointFile || signal?.aborted || this.#closed) {
        throw err;
      }

      // Bounded restart backoff ONLY for deterministic pre-connect refusal (ECONNREFUSED / endpoint file swap)
      // — NEVER retries post-send socket drops / timeouts across multiple attempts, preserving zero-duplicate safety.
      if (retryBudgetMs > 0 && isPreConnectRefusedError(err)) {
        let attempt = 0;
        while (!this.#closed && !signal?.aborted) {
          const remainingMs = deadlineMs - Date.now();
          if (remainingMs <= 0) break;

          let nextUrl = null;
          let reloadErr = null;
          try {
            nextUrl = await this.resolveEndpointUrl({ forceReload: true });
          } catch (rErr) {
            reloadErr = rErr;
            if (!isPreConnectRefusedError(rErr)) throw rErr;
          }

          const switchedPort = Boolean(!reloadErr && nextUrl && currentUrl && nextUrl !== currentUrl);
          if (!switchedPort) {
            const delayIdx = Math.min(attempt, this.#restartRetryDelaysMs.length - 1);
            const waitMs = Math.min(this.#restartRetryDelaysMs[delayIdx], remainingMs);
            attempt += 1;
            const woke = await this.#sleepAbortable(waitMs, signal);
            if (!woke || this.#closed || signal?.aborted) {
              throw createRelayError("CORE_BRIDGE_CLOSED", "CommunicationCoreBridge closed during restart retry");
            }
            try {
              nextUrl = await this.resolveEndpointUrl({ forceReload: true });
              reloadErr = null;
            } catch (rErr) {
              reloadErr = rErr;
              lastErr = rErr;
              if (!isPreConnectRefusedError(rErr)) throw rErr;
              continue;
            }
          }

          currentUrl = nextUrl;
          const postRemaining = deadlineMs - Date.now();
          if (postRemaining <= 0) break;
          const attemptTimeout = Math.max(1_000, Math.min(timeoutMs, postRemaining + 1_000));
          try {
            return await this.#postRpcOnce(currentUrl, body, attemptTimeout, signal);
          } catch (retryErr) {
            lastErr = retryErr;
            if (!isPreConnectRefusedError(retryErr)) {
              // Once TCP connected and core returned an HTTP/socket/business error, stop retrying immediately.
              throw retryErr;
            }
            if (switchedPort) {
              // The newly published port wasn't accepting yet -> advance into backoff on the next iteration
              const delayIdx = Math.min(attempt, this.#restartRetryDelaysMs.length - 1);
              const waitMs = Math.min(this.#restartRetryDelaysMs[delayIdx], Math.max(0, deadlineMs - Date.now()));
              attempt += 1;
              if (waitMs <= 0) break;
              const woke = await this.#sleepAbortable(waitMs, signal);
              if (!woke || this.#closed || signal?.aborted) {
                throw createRelayError("CORE_BRIDGE_CLOSED", "CommunicationCoreBridge closed during restart retry");
              }
            }
          }
        }
        throw createRelayError(
          "CORE_UNAVAILABLE",
          `communication-core unavailable after ${retryBudgetMs}ms restart wait (${lastErr?.message ?? "connection refused"})`,
          { cause: lastErr }
        );
      }

      if (shouldReloadEndpointOnError(err)) {
        const refreshedUrl = await this.resolveEndpointUrl({ forceReload: true });
        return await this.#postRpcOnce(refreshedUrl, body, timeoutMs, signal);
      }
      throw err;
    }
  }

  async getDirectory({ forceRefresh = false } = {}) {
    const now = Date.now();
    if (!forceRefresh && this.#cachedDirectory && now - this.#cachedDirectoryAt < this.#directoryCacheMs) {
      return this.#cachedDirectory;
    }
    if (!forceRefresh && this.#inflightDirectory) {
      return await this.#inflightDirectory;
    }

    const myGen = this.#nextDirGen++;
    const task = (async () => {
      const [contactsRes, bindingsRes, boardsRes, liveAgRes, liveCodexRes, liveWsfRes] = await Promise.allSettled([
        this.callTool("communication_contacts", { action: "list", expand_groups: true }),
        this.callTool("communication_list_conversations", { scope: "bindings", limit: 100 }),
        this.callTool("communication_board", { action: "list", limit: 50 }),
        this.callTool("communication_list_conversations", { scope: "host", host: "antigravity", limit: 50 }, { timeoutMs: 2_000 }),
        this.callTool("communication_list_conversations", { scope: "host", host: "codex", limit: 50 }, { timeoutMs: 2_000 }),
        this.callTool("communication_list_conversations", { scope: "host", host: "windsurf", limit: 50 }, { timeoutMs: 2_000 }),
      ]);

      const boardsOk = boardsRes.status === "fulfilled" && Array.isArray(boardsRes.value?.boards);
      const contactsData = contactsRes.status === "fulfilled" && contactsRes.value && typeof contactsRes.value === "object"
        ? contactsRes.value
        : null;
      const contactsOk = Boolean(
        contactsData &&
          (Array.isArray(contactsData.contacts) ||
            Array.isArray(contactsData.shared) ||
            Array.isArray(contactsData.personal) ||
            Array.isArray(contactsData.entries))
      );
      const bindingsData = bindingsRes.status === "fulfilled" && bindingsRes.value && typeof bindingsRes.value === "object"
        ? bindingsRes.value
        : null;
      const bindingsOk = Boolean(
        bindingsData &&
          (Array.isArray(bindingsData.targets) ||
            Array.isArray(bindingsData.conversations) ||
            Array.isArray(bindingsData.bindings))
      );
      const localLiveSpecs = [
        { host: "antigravity", res: liveAgRes },
        { host: "codex", res: liveCodexRes },
        { host: "windsurf", res: liveWsfRes },
      ];
      const liveAnyOk = localLiveSpecs.some(
        ({ res }) => res.status === "fulfilled" && Array.isArray(res.value?.conversations)
      );

      const anySuccess = boardsOk || contactsOk || bindingsOk || liveAnyOk;
      const partialFailures = [];
      if (!boardsOk) partialFailures.push("boards");
      if (!contactsOk) partialFailures.push("contacts");
      if (!bindingsOk) partialFailures.push("bindings");
      for (const { host, res } of localLiveSpecs) {
        if (!(res.status === "fulfilled" && Array.isArray(res.value?.conversations))) {
          partialFailures.push(`live:${host}`);
        }
      }

      // If every single core query failed and we already have a cached directory, return the stale cache
      // instead of wiping downstream DirectoryService caches with an empty snapshot!
      if (!anySuccess && this.#cachedDirectory) {
        return {
          ...this.#cachedDirectory,
          stale: true,
          partial_failures: partialFailures,
        };
      }

      const convMap = new Map();
      const boardMap = new Map();
      const nextSurfaces = new Map();
      const nextLiveUpdates = new Map();

      const mergeConv = (item, incomingSource) => {
        if (!item?.conversation_id || !item?.host) return;
        const machineId = item.machine_id || this.#localMachineId;
        const surface = item.surface || "desktop";
        const entityId = `conv:${machineId}:${item.host}:${item.conversation_id}`;
        nextSurfaces.set(entityId, surface);

        const ws = typeof item.workspace === "string" && item.workspace.trim() ? item.workspace.trim() : null;
        const wsLabel = extractWorkspaceLabel(ws);
        const activeMs = parseTimestampMs(item.last_active_at ?? item.updated_at);
        const rawTitle = typeof item.title === "string" && item.title.trim() ? item.title.trim() : null;
        const rawAlias = typeof item.alias === "string" && item.alias.trim() ? item.alias.trim() : null;
        const isRunning = item.running !== undefined ? Boolean(item.running) : item.status === "running" ? true : null;
        const isOnline =
          item.online !== undefined
            ? Boolean(item.online)
            : item.status === "running" || item.status === "idle"
              ? true
              : null;

        const existing = convMap.get(entityId);
        if (!existing) {
          convMap.set(entityId, {
            entity_id: entityId,
            kind: "conversation",
            machine_id: machineId,
            host: item.host,
            surface,
            conversation_id: item.conversation_id,
            title: rawAlias || rawTitle || item.conversation_id,
            has_real_title: Boolean(rawAlias || (rawTitle && rawTitle !== item.conversation_id)),
            alias: rawAlias,
            note: item.note || null,
            group: item.group || null,
            workspace: ws,
            workspace_label: wsLabel,
            last_active_at: activeMs,
            source: incomingSource,
            online: isOnline,
            running: isRunning,
          });
          return;
        }

        // Upgrade existing entry with richer metadata without losing higher-priority source/alias
        if ((SOURCE_RANK[incomingSource] ?? 0) > (SOURCE_RANK[existing.source] ?? 0)) {
          existing.source = incomingSource;
        }
        if (rawAlias && !existing.alias) {
          existing.alias = rawAlias;
          existing.title = rawAlias;
          existing.has_real_title = true;
        } else if (!existing.has_real_title && rawTitle && rawTitle !== item.conversation_id) {
          existing.title = rawTitle;
          existing.has_real_title = true;
        }
        if (!existing.note && item.note) existing.note = item.note;
        if (!existing.group && item.group) existing.group = item.group;
        if (!existing.workspace && ws) {
          existing.workspace = ws;
          existing.workspace_label = wsLabel;
        }
        if (activeMs && (!existing.last_active_at || activeMs > existing.last_active_at)) {
          existing.last_active_at = activeMs;
        }
        if (existing.running === null && isRunning !== null) existing.running = isRunning;
        if (existing.online === null && isOnline !== null) existing.online = isOnline;
      };

      const mergeBoard = (b, { authoritative = false } = {}) => {
        const boardId = b?.board_id;
        if (!boardId) return;
        const machineId = b.host_machine_id || b.machine_id || this.#localMachineId;
        const entityId = `board:${machineId}:${boardId}`;
        const latestFloor = Number(b.board_seq ?? b.last_seq ?? b.latest_floor ?? 0);
        const memberCount = Number(b.member_count ?? 0);
        const unreadCount = Number(b.unread_count ?? 0);
        const lastActiveAt = parseTimestampMs(b.last_active_at);
        const existing = boardMap.get(entityId);
        if (!existing) {
          boardMap.set(entityId, {
            entity_id: entityId,
            board_id: boardId,
            machine_id: machineId,
            kind: "board",
            title: b.title || b.alias || boardId,
            alias: b.alias || null,
            status: b.status || "active",
            member_count: memberCount,
            last_seq: latestFloor,
            latest_floor: latestFloor,
            unread_count: unreadCount,
            delivery_mode: b.delivery_mode ?? null,
            subscription_state: b.subscription_state ?? null,
            is_member: typeof b.is_member === "boolean" ? b.is_member : b.subscription_state === "active",
            last_active_at: lastActiveAt,
            source: "board",
          });
          return;
        }
        // Merge without ever zeroing authoritative floor/unread/member stats!
        if (b.alias && !existing.alias) existing.alias = b.alias;
        if (authoritative) {
          if (b.title) existing.title = b.title;
          if (b.status) existing.status = b.status;
          existing.member_count = memberCount;
          existing.last_seq = latestFloor;
          existing.latest_floor = latestFloor;
          existing.unread_count = unreadCount;
          existing.delivery_mode = b.delivery_mode ?? existing.delivery_mode;
          existing.subscription_state = b.subscription_state ?? existing.subscription_state;
          if (typeof b.is_member === "boolean") existing.is_member = b.is_member;
          else if (b.subscription_state !== undefined) existing.is_member = b.subscription_state === "active";
          if (lastActiveAt) existing.last_active_at = lastActiveAt;
        } else {
          if (existing.title === boardId && (b.title || b.alias)) existing.title = b.title || b.alias;
          if (memberCount > existing.member_count) existing.member_count = memberCount;
          if (latestFloor > existing.latest_floor) {
            existing.last_seq = latestFloor;
            existing.latest_floor = latestFloor;
          }
          if (unreadCount > existing.unread_count) existing.unread_count = unreadCount;
        }
      };

      // 0. Authoritative boards first so floor/unread/member_count are NEVER zeroed by contacts.
      // When boardsRes fails transiently while other sub-queries succeed, preserve last valid authoritative
      // boards instead of wiping all local boards to [].
      const rawBoards = boardsOk
        ? boardsRes.value.boards
        : Array.isArray(this.#lastBoardsSnapshot)
          ? this.#lastBoardsSnapshot
          : [];
      for (const b of rawBoards) {
        mergeBoard(b, { authoritative: true });
      }

      // 1. Shared & personal contacts (`shared_contact`)
      let nextContactsLists = null;
      if (contactsOk) {
        nextContactsLists = [
          ...(Array.isArray(contactsData.contacts) ? contactsData.contacts : []),
          ...(Array.isArray(contactsData.shared) ? contactsData.shared : []),
          ...(Array.isArray(contactsData.personal) ? contactsData.personal : []),
          ...(Array.isArray(contactsData.entries) ? contactsData.entries : []),
        ];
      }
      const contactLists = nextContactsLists ?? (Array.isArray(this.#lastContactsSnapshot) ? this.#lastContactsSnapshot : []);
      for (const entry of contactLists) {
        if (!entry || typeof entry !== "object") continue;
        if (entry.entry_kind === "group" || entry.entry_kind === "subscription") continue;
        const tgt = entry.target;
        if (!tgt || typeof tgt !== "object") continue;
        if (entry.entry_kind === "board" || tgt.board_id) {
          mergeBoard(
            {
              board_id: tgt.board_id,
              host_machine_id: tgt.machine_id || tgt.host_machine_id,
              title: entry.alias || entry.note || tgt.board_id,
              alias: entry.alias,
            },
            { authoritative: false }
          );
          continue;
        }
        if (!tgt.conversation_id || !tgt.host) continue;
        if (tgt.host === "qq" || tgt.host === "board") continue;
        mergeConv(
          {
            ...tgt,
            alias: entry.alias,
            title: entry.alias || entry.note || tgt.conversation_id,
            note: entry.note,
            group: entry.group ?? (Array.isArray(entry.group_path) ? entry.group_path.join(" / ") : null),
          },
          "shared_contact"
        );
      }

      // 2. Live host conversations across antigravity/codex/windsurf (`recent_live`), including discovered remote machines
      for (const { host, res } of localLiveSpecs) {
        const liveKey = `${this.#localMachineId}:${host}`;
        const ok = res.status === "fulfilled" && Array.isArray(res.value?.conversations);
        const list = ok ? res.value.conversations : (this.#lastLiveByKey.get(liveKey) ?? []);
        if (ok) nextLiveUpdates.set(liveKey, list);
        for (const item of list) {
          if (!item?.conversation_id || !item?.host || item.host === "qq" || item.host === "catlink") continue;
          mergeConv(item, "recent_live");
        }
      }

      // Discover remote machines mentioned in shared contacts (e.g. `training`) and best-effort pull their live hosts
      const remoteMachines = new Set();
      for (const c of convMap.values()) {
        if (c.machine_id && c.machine_id !== this.#localMachineId) {
          remoteMachines.add(c.machine_id);
        }
      }
      if (remoteMachines.size > 0) {
        const remoteSpecs = [];
        const maxRemote = Math.max(1, Number(this.#maxRemoteMachines ?? 16));
        const remoteHosts = ["antigravity", "codex", "windsurf", "claude-code", "dsh"];
        for (const rm of [...remoteMachines].slice(0, maxRemote)) {
          for (const h of remoteHosts) {
            remoteSpecs.push({ rm, h });
          }
        }
        const concurrency = 6;
        let cursor = 0;
        const worker = async () => {
          while (cursor < remoteSpecs.length) {
            const idx = cursor++;
            const { rm, h } = remoteSpecs[idx];
            const liveKey = `${rm}:${h}`;
            try {
              const val = await this.callTool(
                "communication_list_conversations",
                { scope: "host", machine_id: rm, host: h, limit: 30 },
                { timeoutMs: 1_800 }
              );
              const list = Array.isArray(val?.conversations) ? val.conversations : null;
              if (list) {
                nextLiveUpdates.set(liveKey, list);
                for (const item of list) {
                  if (!item?.conversation_id || !item?.host || item.host === "qq" || item.host === "catlink") continue;
                  mergeConv(item, "recent_live");
                }
              }
            } catch {
              // Best-effort remote host pull: preserve last valid entries on transient failure
              const fallbackList = this.#lastLiveByKey.get(liveKey) ?? [];
              for (const item of fallbackList) {
                if (!item?.conversation_id || !item?.host || item.host === "qq" || item.host === "catlink") continue;
                mergeConv(item, "recent_live");
              }
            }
          }
        };
        await Promise.all(Array.from({ length: Math.min(concurrency, remoteSpecs.length) }, () => worker()));
      }

      // 3. Historical bindings (`binding`)
      let nextBindingsItems = null;
      if (bindingsOk) {
        nextBindingsItems = Array.isArray(bindingsData.targets)
          ? bindingsData.targets
          : Array.isArray(bindingsData.conversations)
            ? bindingsData.conversations
            : Array.isArray(bindingsData.bindings)
              ? bindingsData.bindings
              : [];
      }
      const bindingItems = nextBindingsItems ?? (Array.isArray(this.#lastBindingsSnapshot) ? this.#lastBindingsSnapshot : []);
      for (const item of bindingItems) {
        const tgt = item?.target ?? item;
        if (!tgt?.conversation_id || !tgt?.host || tgt.host === "qq" || tgt.host === "catlink") continue;
        mergeConv(
          {
            ...tgt,
            title: item.title || item.display_name || tgt.conversation_id,
            workspace: item.workspace ?? null,
            updated_at: item.updated_at ?? null,
          },
          "binding"
        );
      }

      const out = {
        conversations: [...convMap.values()],
        boards: [...boardMap.values()],
        updated_at_ms: Date.now(),
        ...(partialFailures.length > 0 ? { partial_failures: partialFailures } : {}),
      };
      if (anySuccess && myGen >= this.#cachedDirGen) {
        if (boardsOk) this.#lastBoardsSnapshot = rawBoards;
        if (contactsOk) this.#lastContactsSnapshot = nextContactsLists;
        if (bindingsOk) this.#lastBindingsSnapshot = nextBindingsItems;
        for (const [k, v] of nextLiveUpdates.entries()) {
          this.#lastLiveByKey.set(k, v);
        }
        this.#cachedDirGen = myGen;
        this.#cachedDirectory = out;
        // On partial sub-source failures, shorten cache freshness so the failed slice recovers quickly
        this.#cachedDirectoryAt =
          partialFailures.length > 0
            ? Math.max(0, out.updated_at_ms - Math.max(0, this.#directoryCacheMs - 1_000))
            : out.updated_at_ms;
        this.#surfaceByEntityId = nextSurfaces;
      }
      return out;
    })();

    this.#inflightDirectory = task;
    try {
      return await task;
    } finally {
      if (this.#inflightDirectory === task) {
        this.#inflightDirectory = null;
      }
    }
  }

  /**
   * Sends a human_message (channel="catlink") to a local or remote conversation.
   * Serializes burst sends per target conversation so rapid multi-message bursts arrive strictly in FIFO order.
   */
  async sendToConversation({
    target,
    text,
    attachments = [],
    inReplyTo = null,
    dedupeKey = null,
    originKind = "human_message",
    channel = "catlink",
    sourceRef = "owner-catlink",
    restartRetryBudgetMs = null,
  }) {
    const chainKey = `${target?.machine_id || this.#localMachineId}:${target?.host ?? ""}:${target?.conversation_id ?? ""}`;
    const prev = this.#sendChains.get(chainKey) ?? Promise.resolve();
    const run = prev
      .catch(() => {})
      .then(async () => {
        const isRemote = Boolean(target?.machine_id && target.machine_id !== this.#localMachineId);
        let finalText = String(text ?? "");
        const remoteRefs = [];

        if (Array.isArray(attachments) && attachments.length > 0) {
          if (isRemote) {
            for (const att of attachments) {
              if (att?.filePath) remoteRefs.push(att.filePath);
            }
          } else {
            const lines = attachments.map(
              (att, i) =>
                `${i + 1}. ${att.name ?? path.basename(att.filePath)} (${att.bytes ?? 0} B, sha256=${att.sha256 ?? "unknown"})\n   本地路径：${att.filePath}`
            );
            finalText = `${finalText}${finalText ? "\n\n" : ""}【CatLink 附件】\n${lines.join("\n")}`;
          }
        }

        const args = {
          target,
          text: finalText || "（附件消息）",
          delivery_policy: "next_model_boundary",
          dedupe_key: dedupeKey || `catlink:${Date.now()}:${crypto.randomBytes(6).toString("hex")}`,
          origin: {
            kind: originKind,
            channel,
            source_ref: sourceRef,
          },
          ...(remoteRefs.length > 0 ? { attachment_refs: remoteRefs } : {}),
          ...(inReplyTo ? { in_reply_to: inReplyTo } : {}),
        };
        const effectiveRetryBudget =
          restartRetryBudgetMs === null || restartRetryBudgetMs === undefined
            ? this.#restartRetryBudgetMs
            : Math.max(0, Number(restartRetryBudgetMs) || 0);
        return await this.callTool("communication_send_message", args, {
          restartRetryBudgetMs: effectiveRetryBudget,
        });
      });

    const tail = run.then(() => {}, () => {});
    this.#sendChains.set(chainKey, tail);
    tail.finally(() => {
      if (this.#sendChains.get(chainKey) === tail) {
        this.#sendChains.delete(chainKey);
      }
    });
    return await run;
  }

  /**
   * Waits for ANY delivery / processing / reply event (explicitly `until: "any"` so stage 4 & 5
   * fire immediately instead of blocking on `until: "reply"` default).
   */
  async waitForMessageStatus({ messageId, afterCursor = null, waitMs = 15_000, until = "any", signal = null }) {
    const safeWaitMs = Math.max(500, Math.min(45_000, Number(waitMs) || 15_000));
    return await this.callTool(
      "communication_wait",
      {
        message_id: messageId,
        until,
        limit: 50,
        ...(afterCursor ? { after_cursor: afterCursor } : {}),
        wait_ms: safeWaitMs,
      },
      { timeoutMs: Math.max(5_000, safeWaitMs + 6_000), signal }
    );
  }

  async getMessageStatus({ messageId, signal = null }) {
    return await this.callTool("communication_get_message", { message_id: messageId }, { timeoutMs: 8_000, signal });
  }

  async getConversationStatus({ target, signal = null }) {
    if (!target?.host || !target?.conversation_id) return null;
    return await this.callTool(
      "communication_get_status",
      {
        machine_id: target.machine_id || this.#localMachineId,
        host: target.host,
        surface: target.surface || "desktop",
        conversation_id: target.conversation_id,
      },
      { timeoutMs: 6_000, signal }
    );
  }

  async readBoardPosts({ machineId = this.#localMachineId, boardId, afterSeq = 0, limit = 50 }) {
    const raw = await this.callTool("communication_board", {
      action: "read",
      board: { machine_id: machineId, board_id: boardId },
      after_seq: Math.max(0, Number(afterSeq) || 0),
      limit: Math.max(1, Math.min(100, Number(limit) || 50)),
    });
    const rawPosts = Array.isArray(raw?.posts) ? raw.posts : [];
    const posts = rawPosts.map((p) => {
      const parsedAuthor = parseAuthorKey(p.author_key);
      return {
        ...p,
        seq: Number(p.seq ?? 0),
        floor: Number(p.seq ?? p.floor ?? 0),
        post_id: p.post_id || `board_${boardId}_${p.seq ?? 0}`,
        author_title: p.author_display || p.author_title || p.author_key || "成员",
        author_host: p.author_host || parsedAuthor.host,
        author_machine: p.author_machine || parsedAuthor.machine_id || machineId,
        created_at_ms: p.created_at_ms || (p.created_at ? Date.parse(p.created_at) : Date.now()),
        attachments: Array.isArray(p.files)
          ? p.files.map((f) => ({
              file_id: f.file_id,
              name: f.safe_name || f.name || f.file_id,
              bytes: Number(f.bytes ?? 0),
              sha256: f.sha256,
              local_status: f.local_status,
            }))
          : [],
      };
    });
    return {
      ...raw,
      posts,
    };
  }

  async postBoardMessage({
    machineId = this.#localMachineId,
    boardId,
    body,
    mentions = [],
    files = [],
    clientPostId = null,
    restartRetryBudgetMs = null,
  }) {
    const stableClientPostId =
      typeof clientPostId === "string" && clientPostId.trim()
        ? clientPostId.trim()
        : `catlink_board_${Date.now()}_${crypto.randomBytes(6).toString("hex")}`;
    const effectiveRetryBudget =
      restartRetryBudgetMs === null || restartRetryBudgetMs === undefined
        ? this.#restartRetryBudgetMs
        : Math.max(0, Number(restartRetryBudgetMs) || 0);
    return await this.callTool(
      "communication_board",
      {
        action: "post",
        board: { machine_id: machineId, board_id: boardId },
        body,
        ...(Array.isArray(mentions) && mentions.length > 0 ? { mentions } : {}),
        ...(Array.isArray(files) && files.length > 0 ? { files } : {}),
        client_post_id: stableClientPostId,
      },
      { restartRetryBudgetMs: effectiveRetryBudget }
    );
  }

  async createBoard({ title, members = [], settings = null }) {
    const cleanTitle = String(title ?? "").replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 128);
    if (!cleanTitle) {
      throw createRelayError("BOARD_INVALID", "Board title is required");
    }
    const res = await this.callTool("communication_board", {
      action: "create",
      title: cleanTitle,
      ...(Array.isArray(members) && members.length > 0 ? { members } : {}),
      ...(settings && typeof settings === "object" && !Array.isArray(settings) ? { settings } : {}),
    });
    this.#cachedDirectory = null;
    this.#cachedDirectoryAt = 0;
    return res;
  }

  async inviteBoardMembers({ machineId = this.#localMachineId, boardId, members = [] }) {
    if (!boardId) {
      throw createRelayError("BOARD_ID_REQUIRED", "boardId is required");
    }
    const resolvedMachine = machineId || this.#localMachineId;
    const res = await this.callTool("communication_board", {
      action: "invite",
      board: { machine_id: resolvedMachine, board_id: boardId },
      members,
    });
    this.#boardMembersCache.delete(`${resolvedMachine}:${boardId}`);
    this.#cachedDirectory = null;
    this.#cachedDirectoryAt = 0;
    return res;
  }

  async subscribeBoard({ machineId = this.#localMachineId, boardId, deliveryMode = "poll", filterMode = "all" }) {
    if (!boardId) {
      throw createRelayError("BOARD_ID_REQUIRED", "boardId is required");
    }
    const resolvedMachine = machineId || this.#localMachineId;
    const res = await this.callTool("communication_board", {
      action: "subscribe",
      board: { machine_id: resolvedMachine, board_id: boardId },
      delivery_mode: deliveryMode === "event" ? "event" : "poll",
      filter_mode: filterMode === "mute" || filterMode === "only" ? filterMode : "all",
    });
    this.#boardMembersCache.delete(`${resolvedMachine}:${boardId}`);
    this.#cachedDirectory = null;
    this.#cachedDirectoryAt = 0;
    return res;
  }

  getCachedBoardMembers(machineId = this.#localMachineId, boardId = "") {
    if (!boardId) return null;
    const key = `${machineId || this.#localMachineId}:${boardId}`;
    const entry = this.#boardMembersCache.get(key);
    if (!entry) return null;
    return entry.members;
  }

  async queryBoardMembers({ machineId = this.#localMachineId, boardId, forceRefresh = false, signal = null } = {}) {
    if (!boardId) {
      throw createRelayError("BOARD_ID_REQUIRED", "boardId is required");
    }
    const resolvedMachine = machineId || this.#localMachineId;
    const cacheKey = `${resolvedMachine}:${boardId}`;
    const cached = this.#boardMembersCache.get(cacheKey);
    if (!forceRefresh && cached && Date.now() - cached.fetchedAtMs < 30_000) {
      return {
        board_id: boardId,
        host_machine_id: resolvedMachine,
        members: cached.members,
        cached: true,
      };
    }
    if (!forceRefresh && this.#inflightBoardMembers.has(cacheKey)) {
      return await this.#inflightBoardMembers.get(cacheKey);
    }

    const task = (async () => {
      const raw = await this.callTool(
        "communication_board",
        {
          action: "query_members",
          board: { machine_id: resolvedMachine, board_id: boardId },
        },
        { timeoutMs: 6_000, signal }
      );
      const rawMembers = Array.isArray(raw?.members) ? raw.members : [];
      const members = rawMembers.map((m) => {
        const id = m?.identity && typeof m.identity === "object" ? m.identity : m;
        const mMachine = id?.machine_id || resolvedMachine;
        const mHost = id?.host || "";
        const mSurface = id?.surface || "desktop";
        const mConvId = id?.conversation_id || "";
        const entityId = mMachine && mHost && mConvId ? `conv:${mMachine}:${mHost}:${mConvId}` : m?.member_key || "";
        const displayName =
          (typeof m?.display_name === "string" && m.display_name.trim()) ||
          (typeof m?.alias === "string" && m.alias.trim()) ||
          mConvId ||
          m?.member_key ||
          "成员";
        return {
          member_id: entityId || m?.member_key || displayName,
          entity_id: entityId || undefined,
          member_key: m?.member_key ?? undefined,
          alias: typeof m?.display_name === "string" && m.display_name.trim() ? m.display_name.trim() : undefined,
          title: displayName,
          display_name: displayName,
          machine_id: mMachine,
          host: mHost,
          surface: mSurface,
          conversation_id: mConvId,
          role: m?.role ?? (m?.subscription_state === "active" ? "member" : m?.subscription_state ?? "member"),
          subscription_state: m?.subscription_state ?? "active",
          delivery_mode: m?.effective_delivery_mode ?? m?.delivery_mode ?? null,
          filter_mode: m?.filter_mode ?? null,
          joined_at: m?.joined_at ?? null,
        };
      });

      this.#boardMembersCache.delete(cacheKey);
      if (this.#boardMembersCache.size >= 64) {
        const oldestKey = this.#boardMembersCache.keys().next().value;
        if (oldestKey) this.#boardMembersCache.delete(oldestKey);
      }
      this.#boardMembersCache.set(cacheKey, { members, fetchedAtMs: Date.now() });

      return {
        board_id: raw?.board_id ?? boardId,
        host_machine_id: raw?.host_machine_id ?? resolvedMachine,
        status: raw?.status ?? "active",
        members,
        cached: false,
      };
    })();

    this.#inflightBoardMembers.set(cacheKey, task);
    try {
      return await task;
    } finally {
      if (this.#inflightBoardMembers.get(cacheKey) === task) {
        this.#inflightBoardMembers.delete(cacheKey);
      }
    }
  }
}
