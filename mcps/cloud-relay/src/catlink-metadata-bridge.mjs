import path from "node:path";
import { createRelayError } from "./protocol.mjs";

const DEFAULT_CACHE_TTL_MS = 90_000;
const DEFAULT_FAILURE_COOLDOWN_MS = 15_000;
const DEFAULT_MAX_ENTRIES = 300;
const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_CONCURRENT_BODY_SEARCH = 2;
const BODY_SEARCH_CACHE_TTL_MS = 10_000;
const MAX_BODY_SEARCH_CACHE = 32;
const SUPPORTED_HOSTS = ["antigravity", "codex", "windsurf", "claude-code", "dsh"];

export function normalizeMetadataHost(rawHost) {
  const h = String(rawHost ?? "").trim().toLowerCase();
  if (h === "ag" || h === "antigravity") return "antigravity";
  if (h === "wsf" || h === "windsurf" || h === "devin") return "windsurf";
  if (h === "cc" || h === "claude-code" || h === "claude") return "claude-code";
  if (h === "dsh" || h === "deepseek-harness") return "dsh";
  return h;
}

function assertLoopbackUrl(urlStr) {
  const parsed = new URL(urlStr);
  const host = parsed.hostname.toLowerCase();
  if (host !== "127.0.0.1" && host !== "localhost" && host !== "::1" && host !== "[::1]") {
    throw createRelayError("METADATA_BRIDGE_LOOPBACK_ONLY", `Metadata bridge URL must be loopback (got ${host})`);
  }
  return parsed.toString();
}

export function splitWorkspaceLabels(workspacePath) {
  if (typeof workspacePath !== "string") return [];
  const raw = workspacePath.trim();
  if (!raw) return [];
  // Handle multi-root workspace strings joined by CJK ideographic comma `、` or `;`
  const segments = raw.split(/[、;]+/).map((s) => s.trim()).filter(Boolean);
  const labels = [];
  for (const seg of segments) {
    const cleaned = seg.replace(/^\\\\\?\\/, "").replace(/[\\/]+$/, "");
    if (!cleaned) continue;
    const parts = cleaned.split(/[\\/]/).filter(Boolean);
    const label = parts.length > 0 ? parts[parts.length - 1] : cleaned;
    if (label && !labels.includes(label)) {
      labels.push(label);
    }
  }
  return labels;
}

export function extractWorkspaceLabel(workspacePath) {
  const labels = splitWorkspaceLabels(workspacePath);
  return labels.length > 0 ? labels[0] : null;
}

function extractJsonFromMcpText(rawBody, contentType = "") {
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
    if (!lastData) throw createRelayError("METADATA_MCP_EMPTY_SSE", "Empty SSE response");
    return JSON.parse(lastData);
  }
  return JSON.parse(String(rawBody));
}

async function readBoundedText(resp, maxBytes) {
  if (!resp.body || typeof resp.body.getReader !== "function") {
    const t = await resp.text();
    if (Buffer.byteLength(t, "utf8") > maxBytes) {
      throw createRelayError("METADATA_RESPONSE_TOO_LARGE", "Metadata response exceeded size cap");
    }
    return t;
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
        throw createRelayError("METADATA_RESPONSE_TOO_LARGE", "Metadata response exceeded size cap");
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total).toString("utf8");
}

/**
 * Parses the structured markdown list output produced by memory-store's
 * `conversation_read_original(action="list")` into clean normalized conversation metadata.
 */
export function parseConversationListMarkdown(rawText, localMachineId = "development") {
  const entries = [];
  if (typeof rawText !== "string" || !rawText.trim()) return entries;

  const lines = rawText.split(/\r?\n/);
  let current = null;

  const flush = () => {
    if (current && current.conversation_id && current.host) {
      const ws = current.workspace || current.related_workspaces[0] || null;
      entries.push({
        entity_id: `conv:${localMachineId}:${current.host}:${current.conversation_id}`,
        machine_id: localMachineId,
        host: current.host,
        surface: "desktop",
        conversation_id: current.conversation_id,
        title: current.title || current.conversation_id,
        workspace: ws,
        workspace_label: extractWorkspaceLabel(ws),
        related_workspaces: current.related_workspaces,
        last_active_at: current.updated_at_ms || null,
        updated_at: current.updated_at || null,
        source: "recent_live",
      });
    }
    current = null;
  };

  for (const rawLine of lines) {
    const line = rawLine.trim();
    const headerMatch = /^\d+\.\s+\[([^\]]+)\]\s+(.+)$/.exec(line);
    if (headerMatch) {
      flush();
      const host = normalizeMetadataHost(headerMatch[1]);
      current = {
        host,
        title: headerMatch[2].trim(),
        conversation_id: "",
        updated_at: null,
        updated_at_ms: 0,
        workspace: null,
        related_workspaces: [],
      };
      continue;
    }
    if (!current) continue;

    if (line.startsWith("ID:")) {
      current.conversation_id = line.slice(3).trim();
    } else if (line.startsWith("更新时间:")) {
      const tsPart = line.slice(5).split("|")[0].trim();
      current.updated_at = tsPart;
      const ms = Date.parse(tsPart);
      if (Number.isFinite(ms)) current.updated_at_ms = ms;
    } else if (line.startsWith("工作区:")) {
      const ws = line.slice(4).trim().replace(/^\\\\\?\\/, "");
      if (ws) current.workspace = ws;
    } else if (line.startsWith("关联工作区:")) {
      const parts = line
        .slice(6)
        .split("|")
        .map((s) => s.trim().replace(/^\\\\\?\\/, ""))
        .filter(Boolean);
      current.related_workspaces.push(...parts);
    }
  }
  flush();
  return entries;
}

/**
 * Optional loopback MCP metadata bridge to a local memory-store HTTP gateway.
 * Enriches CatLink directory entries with real human titles, workspaces, and activity timestamps
 * via non-blocking background TTL refresh, and supports fast full-machine conversation search.
 * Zero host paths or private identifiers are hardcoded; degrades gracefully if unavailable.
 */
export class MemoryStoreMetadataBridge {
  #endpointUrl;
  #callerConversationId;
  #localMachineId;
  #dataChains;
  #cacheTtlMs;
  #failureCooldownMs;
  #maxEntries;
  #timeoutMs;
  #sessionId = null;
  #sessionInitPromise = null;
  #reqSeq = 1;
  #entries = [];
  #byHostAndId = new Map();
  #byId = new Map();
  #lastRefreshMs = 0;
  #lastAttemptMs = 0;
  #refreshPromise = null;
  #refreshTimer = null;
  #closed = false;
  #activeControllers = new Set();
  #activeBodySearches = 0;
  #inflightBodySearches = new Map();
  #bodySearchCache = new Map();

  constructor({
    endpointUrl,
    callerConversationId = "catlink-metadata-reader",
    localMachineId = "development",
    dataChains = ["antigravity", "codex", "windsurf", "claude-code", "dsh"],
    cacheTtlMs = DEFAULT_CACHE_TTL_MS,
    failureCooldownMs = DEFAULT_FAILURE_COOLDOWN_MS,
    maxEntries = DEFAULT_MAX_ENTRIES,
    timeoutMs = DEFAULT_TIMEOUT_MS,
  }) {
    if (!endpointUrl) {
      throw createRelayError("METADATA_BRIDGE_INVALID", "endpointUrl is required");
    }
    this.#endpointUrl = assertLoopbackUrl(endpointUrl);
    this.#callerConversationId = String(callerConversationId || "catlink-metadata-reader");
    this.#localMachineId = String(localMachineId || "development");
    const filteredChains = Array.isArray(dataChains)
      ? dataChains.map((c) => normalizeMetadataHost(c)).filter((c) => SUPPORTED_HOSTS.includes(c))
      : [];
    this.#dataChains =
      filteredChains.length > 0 ? [...new Set(filteredChains)] : ["antigravity", "codex", "windsurf", "claude-code", "dsh"];
    this.#cacheTtlMs = Math.max(10_000, Number(cacheTtlMs) || DEFAULT_CACHE_TTL_MS);
    this.#failureCooldownMs = Math.max(1_000, Number(failureCooldownMs) || DEFAULT_FAILURE_COOLDOWN_MS);
    this.#maxEntries = Math.max(20, Math.min(500, Number(maxEntries) || DEFAULT_MAX_ENTRIES));
    this.#timeoutMs = Math.max(2_000, Number(timeoutMs) || DEFAULT_TIMEOUT_MS);
  }

  isInCooldown() {
    return this.#lastAttemptMs > 0 && this.#entries.length === 0 && Date.now() - this.#lastAttemptMs < this.#failureCooldownMs;
  }

  start() {
    if (this.#closed) return;
    // Non-blocking warmup + periodic background refresh so GET /api/v1/directory stays instant (<5ms)
    void this.refresh({ force: true }).catch(() => {});
    if (!this.#refreshTimer) {
      this.#refreshTimer = setInterval(() => {
        if (!this.#closed) {
          void this.refresh({ force: true }).catch(() => {});
        }
      }, this.#cacheTtlMs);
      this.#refreshTimer.unref?.();
    }
  }

  close() {
    this.#closed = true;
    if (this.#refreshTimer) {
      clearInterval(this.#refreshTimer);
      this.#refreshTimer = null;
    }
    for (const ac of [...this.#activeControllers]) {
      try {
        ac.abort();
      } catch {}
    }
    this.#activeControllers.clear();
    this.#inflightBodySearches.clear();
    this.#bodySearchCache.clear();
  }

  async #postMcp(payload, { timeoutMs = this.#timeoutMs, useSession = true } = {}) {
    if (this.#closed) {
      throw createRelayError("METADATA_BRIDGE_CLOSED", "MemoryStoreMetadataBridge is closed");
    }
    const safeTimeout = Math.max(1_000, Number(timeoutMs) || this.#timeoutMs);
    const ac = new AbortController();
    this.#activeControllers.add(ac);
    const timeoutSig = AbortSignal.timeout(safeTimeout);
    const combined = AbortSignal.any([ac.signal, timeoutSig]);
    try {
      const headers = {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      };
      if (useSession && this.#sessionId) {
        headers["mcp-session-id"] = this.#sessionId;
      }
      const resp = await fetch(this.#endpointUrl, {
        method: "POST",
        headers,
        body: JSON.stringify(payload),
        redirect: "error",
        signal: combined,
      });
      const returnedSid = resp.headers.get("mcp-session-id");
      if (returnedSid) this.#sessionId = returnedSid;
      const text = await readBoundedText(resp, MAX_RESPONSE_BYTES);
      if (!resp.ok) {
        throw createRelayError(`METADATA_HTTP_${resp.status}`, `Metadata MCP HTTP ${resp.status}: ${text.slice(0, 160)}`);
      }
      return extractJsonFromMcpText(text, resp.headers.get("content-type") ?? "");
    } finally {
      this.#activeControllers.delete(ac);
    }
  }

  async #ensureSession() {
    if (this.#closed) {
      throw createRelayError("METADATA_BRIDGE_CLOSED", "MemoryStoreMetadataBridge is closed");
    }
    if (this.#sessionId) return this.#sessionId;
    if (this.#sessionInitPromise) return await this.#sessionInitPromise;
    const initTask = (async () => {
      const initPayload = {
        jsonrpc: "2.0",
        id: this.#reqSeq++,
        method: "initialize",
        params: {
          protocolVersion: "2024-11-05",
          capabilities: {},
          clientInfo: { name: "catlink-bridge", version: "1.2" },
        },
      };
      await this.#postMcp(initPayload, { timeoutMs: 5_000, useSession: false });
      // Best-effort MCP Streamable HTTP initialized notification per spec
      if (this.#sessionId && !this.#closed) {
        await this.#postMcp(
          { jsonrpc: "2.0", method: "notifications/initialized", params: {} },
          { timeoutMs: 2_000, useSession: true }
        ).catch(() => {});
      }
      return this.#sessionId;
    })();
    this.#sessionInitPromise = initTask;
    try {
      return await initTask;
    } finally {
      if (this.#sessionInitPromise === initTask) this.#sessionInitPromise = null;
    }
  }

  async #callTool(name, args, { timeoutMs = this.#timeoutMs } = {}) {
    const usedSid = await this.#ensureSession();
    const rpcPayload = {
      jsonrpc: "2.0",
      id: this.#reqSeq++,
      method: "tools/call",
      params: { name, arguments: args },
    };
    try {
      return await this.#postMcp(rpcPayload, { timeoutMs, useSession: true });
    } catch (err) {
      if (!this.#closed && (err?.code === "METADATA_HTTP_400" || err?.code === "METADATA_HTTP_404")) {
        // Re-initialize stale MCP session once (guarded against concurrent re-init race)
        if (this.#sessionId === usedSid) {
          this.#sessionId = null;
        }
        await this.#ensureSession();
        return await this.#postMcp(rpcPayload, { timeoutMs, useSession: true });
      }
      throw err;
    }
  }

  async refresh({ force = false } = {}) {
    if (this.#closed) return this.#entries;
    const now = Date.now();
    if (!force && this.#entries.length > 0 && now - this.#lastRefreshMs < this.#cacheTtlMs) {
      return this.#entries;
    }
    if (!force && this.#entries.length === 0 && this.#lastAttemptMs > 0 && now - this.#lastAttemptMs < this.#failureCooldownMs) {
      return this.#entries;
    }
    if (this.#refreshPromise) return await this.#refreshPromise;

    this.#lastAttemptMs = now;
    const task = (async () => {
      try {
        const rpc = await this.#callTool(
          "conversation_read_original",
          {
            action: "list",
            conversationId: this.#callerConversationId,
            dataChains: this.#dataChains,
            threadMode: "main",
            limit: this.#maxEntries,
          },
          { timeoutMs: this.#timeoutMs }
        );
        const result = rpc?.result ?? {};
        const sc = result.structuredContent;
        let parsed = [];
        if (sc && Array.isArray(sc.candidates)) {
          parsed = sc.candidates
            .filter((c) => c?.conversationId && c?.dataChain)
            .map((c) => {
              const host = normalizeMetadataHost(c.dataChain);
              const ws = c.workspace || (Array.isArray(c.workspaces) ? c.workspaces[0] : null);
              return {
                entity_id: `conv:${this.#localMachineId}:${host}:${c.conversationId}`,
                machine_id: this.#localMachineId,
                host,
                surface: "desktop",
                conversation_id: c.conversationId,
                title: c.title || c.conversationId,
                workspace: ws,
                workspace_label: extractWorkspaceLabel(ws),
                related_workspaces: Array.isArray(c.workspaces) ? c.workspaces : [],
                last_active_at: c.updatedAt ? Date.parse(c.updatedAt) || null : null,
                updated_at: c.updatedAt || null,
                source: "recent_live",
              };
            });
        } else {
          const textPart = Array.isArray(result.content)
            ? result.content.find((c) => c?.type === "text" && typeof c.text === "string")?.text ?? ""
            : "";
          parsed = parseConversationListMarkdown(textPart, this.#localMachineId);
        }

        if (parsed.length > 0) {
          parsed.sort((a, b) => (b.last_active_at ?? 0) - (a.last_active_at ?? 0));
          this.#entries = parsed;
          this.#byHostAndId.clear();
          this.#byId.clear();
          for (const item of parsed) {
            this.#byHostAndId.set(`${item.host}:${item.conversation_id}`, item);
            if (!this.#byId.has(item.conversation_id)) {
              this.#byId.set(item.conversation_id, item);
            }
          }
          this.#lastRefreshMs = Date.now();
        }
        return this.#entries;
      } catch {
        this.#lastAttemptMs = Date.now();
        return this.#entries;
      }
    })();

    this.#refreshPromise = task;
    try {
      return await task;
    } finally {
      if (this.#refreshPromise === task) this.#refreshPromise = null;
    }
  }

  getCachedEntries() {
    const now = Date.now();
    if (
      !this.#closed &&
      !this.#refreshPromise &&
      now - this.#lastRefreshMs >= this.#cacheTtlMs &&
      now - this.#lastAttemptMs >= this.#failureCooldownMs
    ) {
      void this.refresh({ force: false }).catch(() => {});
    }
    return this.#entries;
  }

  lookup(host, conversationId) {
    if (!conversationId) return null;
    if (host) {
      const normHost = normalizeMetadataHost(host);
      return this.#byHostAndId.get(`${normHost}:${conversationId}`) ?? null;
    }
    return this.#byId.get(conversationId) ?? null;
  }

  /**
   * Optional bounded body search for old conversations when user explicitly asks to search message bodies.
   * Protected by concurrency cap (<=2), singleflight dedupe, and 10s bounded cache.
   */
  async searchBody({ query, host = null, deadlineMs = 5_000, limit = 15 } = {}) {
    const q = String(query ?? "").trim();
    if (!q || q.length < 2 || this.#closed) return [];
    const normHostFilter = host ? normalizeMetadataHost(host) : "";
    const chains = normHostFilter && SUPPORTED_HOSTS.includes(normHostFilter) ? [normHostFilter] : this.#dataChains;
    const safeDeadline = Math.max(1500, Math.min(8000, Number(deadlineMs) || 5000));
    const safeLimit = Math.max(1, Math.min(30, Number(limit) || 15));
    const cacheKey = `${q.toLowerCase()}|${chains.join(",")}|${safeLimit}`;

    const cached = this.#bodySearchCache.get(cacheKey);
    if (cached && Date.now() - cached.atMs < BODY_SEARCH_CACHE_TTL_MS) {
      return cached.hits;
    }
    if (this.#inflightBodySearches.has(cacheKey)) {
      return await this.#inflightBodySearches.get(cacheKey);
    }
    if (this.#activeBodySearches >= MAX_CONCURRENT_BODY_SEARCH) {
      return [];
    }

    const task = (async () => {
      this.#activeBodySearches += 1;
      let startedTaskId = null;
      try {
        const parseToolData = (rpc) => {
          const result = rpc?.result ?? {};
          const textPart = Array.isArray(result.content)
            ? result.content.find((c) => c?.type === "text" && typeof c.text === "string")?.text ?? ""
            : "";
          let data = result.structuredContent ?? null;
          if (!data && textPart.trim().startsWith("{")) {
            try {
              data = JSON.parse(textPart);
            } catch {}
          }
          return data ?? {};
        };

        const terms = q
          .split(/\s+/)
          .map((t) => t.trim())
          .filter(Boolean);
        const startTime = Date.now();
        const rpc = await this.#callTool(
          "conversation_read_original",
          {
            action: "search_all",
            conversationId: this.#callerConversationId,
            dataChains: chains,
            anyTerms: terms.length > 0 ? terms : [q],
            deadlineMs: safeDeadline,
            maxFiles: 60,
            limit: safeLimit,
            format: "json",
          },
          { timeoutMs: Math.max(3000, safeDeadline + 2500) }
        );
        let data = parseToolData(rpc);

        // Real memory-store `search_all` runs asynchronously and returns `{ taskId, status: "running", results: [] }`.
        // Poll `search_all_status` within our remaining deadline budget, then cancel if still running to prevent orphan tasks.
        const taskId = typeof data?.taskId === "string" && data.taskId ? data.taskId : null;
        if (taskId && (data.status === "running" || data.status === "queued")) {
          startedTaskId = taskId;
          const remainingMs = Math.max(500, safeDeadline - (Date.now() - startTime));
          const waitSec = Math.max(1, Math.min(8, Math.ceil(remainingMs / 1000)));
          const statusRpc = await this.#callTool(
            "conversation_read_original",
            {
              action: "search_all_status",
              conversationId: this.#callerConversationId,
              taskId,
              waitSeconds: waitSec,
              format: "json",
            },
            { timeoutMs: Math.max(3000, waitSec * 1000 + 2500) }
          ).catch(() => null);
          if (statusRpc) {
            data = parseToolData(statusRpc);
          }
          if (data.status === "running" || data.status === "queued") {
            void this.#callTool(
              "conversation_read_original",
              {
                action: "search_all_cancel",
                conversationId: this.#callerConversationId,
                taskId,
              },
              { timeoutMs: 2500 }
            ).catch(() => {});
          }
          startedTaskId = null;
        }

        const rawItems = Array.isArray(data?.results)
          ? data.results
          : Array.isArray(data?.hits)
            ? data.hits
            : Array.isArray(data?.conversations)
              ? data.conversations
              : [];

        const out = [];
        for (const h of rawItems) {
          // Support BOTH real memory-store nested `{ conversation: { id, source, title, workspace, updatedAt }, snippets: [{ text }] }`
          // AND legacy flat `{ conversationId, dataChain, title, workspace, snippet }`!
          const conv = h?.conversation && typeof h.conversation === "object" ? h.conversation : h;
          const cid = conv?.id ?? conv?.conversationId ?? conv?.conversation_id;
          const normHost = normalizeMetadataHost(conv?.source ?? conv?.dataChain ?? conv?.host ?? "");
          if (!cid || !normHost) continue;
          const cachedMeta = this.lookup(normHost, cid);
          const ws = conv?.workspace || cachedMeta?.workspace || null;
          const firstSnippet =
            Array.isArray(h?.snippets) && h.snippets.length > 0
              ? h.snippets[0]?.text ?? h.snippets[0]?.snippet ?? null
              : h?.snippet ?? h?.excerpt ?? h?.preview ?? null;
          out.push({
            entity_id: `conv:${this.#localMachineId}:${normHost}:${cid}`,
            machine_id: this.#localMachineId,
            host: normHost,
            surface: "desktop",
            conversation_id: cid,
            title: conv?.title || cachedMeta?.title || cid,
            workspace: ws,
            workspace_label: extractWorkspaceLabel(ws),
            last_active_at:
              cachedMeta?.last_active_at ??
              (conv?.updatedAt ? Date.parse(conv.updatedAt) || null : h?.latestMatchAt ? Date.parse(h.latestMatchAt) || null : null),
            source: "recent_live",
            match_snippet: typeof firstSnippet === "string" ? firstSnippet.replace(/\s+/g, " ").trim().slice(0, 180) : null,
          });
        }
        if (this.#bodySearchCache.size >= MAX_BODY_SEARCH_CACHE) {
          const oldestKey = this.#bodySearchCache.keys().next().value;
          if (oldestKey) this.#bodySearchCache.delete(oldestKey);
        }
        this.#bodySearchCache.set(cacheKey, { atMs: Date.now(), hits: out });
        return out;
      } catch {
        if (startedTaskId && !this.#closed) {
          void this.#callTool(
            "conversation_read_original",
            { action: "search_all_cancel", conversationId: this.#callerConversationId, taskId: startedTaskId },
            { timeoutMs: 2000 }
          ).catch(() => {});
        }
        return [];
      } finally {
        this.#activeBodySearches = Math.max(0, this.#activeBodySearches - 1);
      }
    })();

    this.#inflightBodySearches.set(cacheKey, task);
    try {
      return await task;
    } finally {
      if (this.#inflightBodySearches.get(cacheKey) === task) {
        this.#inflightBodySearches.delete(cacheKey);
      }
    }
  }

  /**
   * Reads the most recent N clean Q&A rounds (user + model/assistant only, zero tool noise)
   * of a local conversation via memory-store `read_fast` (`prepareCache: false`) for `@` context refs.
   * Bounded by strict timeout and byte budget; gracefully degrades to null if unavailable.
   */
  async readRecentRounds({ host, conversationId, rounds = 3, maxBytes = 3600, timeoutMs = 3_800 } = {}) {
    if (this.#closed) return null;
    const normHost = normalizeMetadataHost(host);
    const cid = String(conversationId ?? "").trim();
    if (!cid || !SUPPORTED_HOSTS.includes(normHost)) return null;
    const safeRounds = Math.max(1, Math.min(5, Math.floor(Number(rounds) || 3)));
    const safeMaxBytes = Math.max(256, Math.min(4096, Math.floor(Number(maxBytes) || 3600)));
    const safeTimeout = Math.max(1500, Math.min(6000, Math.floor(Number(timeoutMs) || 3800)));

    try {
      const rpc = await this.#callTool(
        "conversation_read_original",
        {
          action: "read_fast",
          conversationId: this.#callerConversationId,
          conversationIds: [cid],
          dataChain: normHost,
          lastRounds: safeRounds,
          depth: "normal",
          messageRoles: ["user", "model", "assistant"],
          prepareCache: false,
          format: "markdown",
          deadlineMs: Math.max(1000, safeTimeout - 400),
        },
        { timeoutMs: safeTimeout }
      );

      const result = rpc?.result ?? {};
      const sc = result.structuredContent;
      let rawText = "";
      if (sc && typeof sc === "object") {
        if (sc.ok === false || sc.error) return null;
        if (typeof sc.markdown === "string" && sc.markdown.trim()) {
          rawText = sc.markdown;
        } else if (typeof sc.content === "string" && sc.content.trim()) {
          rawText = sc.content;
        } else if (Array.isArray(sc.rounds) && sc.rounds.length > 0) {
          rawText = sc.rounds
            .map((r, idx) => {
              const msgs = Array.isArray(r.messages) ? r.messages : [];
              const lines = msgs
                .map((m) => {
                  const role = m.role === "user" ? "主人" : "助手";
                  const txt = String(m.text ?? m.content ?? "").trim();
                  return txt ? `${role}：${txt}` : "";
                })
                .filter(Boolean);
              return lines.length > 0 ? `[第 ${r.round ?? idx + 1} 轮]\n${lines.join("\n")}` : "";
            })
            .filter(Boolean)
            .join("\n\n");
        }
      }
      if (!rawText && Array.isArray(result.content)) {
        rawText = result.content.find((c) => c?.type === "text" && typeof c.text === "string")?.text ?? "";
      }
      const cleaned = String(rawText ?? "").trim();
      if (!cleaned) return null;

      // Byte-accurate UTF-8 truncation (never splits multi-byte CJK chars)
      let truncated = false;
      let excerpt = cleaned;
      if (Buffer.byteLength(cleaned, "utf8") > safeMaxBytes) {
        truncated = true;
        const suffix = "\n…（已按 4 KiB 上限截断）";
        const budget = Math.max(64, safeMaxBytes - Buffer.byteLength(suffix, "utf8"));
        let acc = "";
        let accBytes = 0;
        for (const ch of cleaned) {
          const chBytes = Buffer.byteLength(ch, "utf8");
          if (accBytes + chBytes > budget) break;
          acc += ch;
          accBytes += chBytes;
        }
        excerpt = acc.trimEnd() + suffix;
      }

      return {
        excerpt,
        rounds_requested: safeRounds,
        truncated,
      };
    } catch {
      return null;
    }
  }
}
