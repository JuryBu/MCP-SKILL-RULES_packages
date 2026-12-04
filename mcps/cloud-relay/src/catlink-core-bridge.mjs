import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { createRelayError } from "./protocol.mjs";

const DEFAULT_TIMEOUT_MS = 12_000;
const DEFAULT_DIRECTORY_CACHE_MS = 5_000;
const MAX_CORE_RESPONSE_BYTES = 4 * 1024 * 1024; // 4 MiB bounded read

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

function shouldReloadEndpointOnError(err) {
  if (!err) return false;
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

/**
 * Zero-intrusion bridge client talking to a local communication-core HTTP MCP endpoint
 * (strictly loopback 127.0.0.1 / localhost). Supports dynamic runtime endpoint file discovery
 * with automatic reload after core hot-swaps.
 */
export class CommunicationCoreBridge {
  #endpointUrl;
  #endpointFile;
  #bearerToken;
  #caller;
  #localMachineId;
  #timeoutMs;
  #directoryCacheMs;
  #cachedDirectory = null;
  #cachedDirectoryAt = 0;
  #inflightDirectory = null;
  #surfaceByEntityId = new Map();
  #reqSeq = 1;

  constructor({
    endpointUrl = null,
    endpointFile = null,
    bearerToken = "",
    caller = DEFAULT_CATLINK_CALLER,
    localMachineId = "development",
    timeoutMs = DEFAULT_TIMEOUT_MS,
    directoryCacheMs = DEFAULT_DIRECTORY_CACHE_MS,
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
    this.#caller = { ...caller };
    this.#localMachineId = localMachineId;
    this.#timeoutMs = Math.max(1000, Number(timeoutMs) || DEFAULT_TIMEOUT_MS);
    this.#directoryCacheMs = Math.max(0, Number(directoryCacheMs) || DEFAULT_DIRECTORY_CACHE_MS);
  }

  get caller() {
    return { ...this.#caller };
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
    const headers = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    };
    if (this.#bearerToken) {
      headers.Authorization = `Bearer ${this.#bearerToken}`;
    }
    const timeoutSig = AbortSignal.timeout(timeoutMs);
    const combinedSignal = signal ? AbortSignal.any([signal, timeoutSig]) : timeoutSig;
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
  }

  async callTool(toolName, args = {}, { timeoutMs = this.#timeoutMs, signal = null } = {}) {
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

    const url = await this.resolveEndpointUrl({ forceReload: false });
    try {
      return await this.#postRpcOnce(url, body, timeoutMs, signal);
    } catch (err) {
      if (this.#endpointFile && shouldReloadEndpointOnError(err) && !signal?.aborted) {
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

    const task = (async () => {
      const [contactsRes, bindingsRes, boardsRes] = await Promise.allSettled([
        this.callTool("communication_contacts", { action: "list", expand_groups: true }),
        this.callTool("communication_list_conversations", { scope: "bindings", limit: 100 }),
        this.callTool("communication_board", { action: "list", limit: 50 }),
      ]);

      const anySuccess =
        contactsRes.status === "fulfilled" ||
        bindingsRes.status === "fulfilled" ||
        boardsRes.status === "fulfilled";

      const conversations = [];
      const seenConvKeys = new Set();
      const boards = [];
      const seenBoardKeys = new Set();

      const pushConv = (item) => {
        if (!item?.conversation_id || !item?.host) return;
        const machineId = item.machine_id || this.#localMachineId;
        const surface = item.surface || "desktop";
        const entityId = `conv:${machineId}:${item.host}:${item.conversation_id}`;
        this.#surfaceByEntityId.set(entityId, surface);
        if (seenConvKeys.has(entityId)) return;
        seenConvKeys.add(entityId);
        conversations.push({
          entity_id: entityId,
          kind: "conversation",
          machine_id: machineId,
          host: item.host,
          surface,
          conversation_id: item.conversation_id,
          title: item.title || item.alias || item.conversation_id,
          alias: item.alias || null,
          note: item.note || null,
          group: item.group || null,
          online: item.online ?? null,
          running: item.running ?? null,
        });
      };

      const pushBoard = (b) => {
        const boardId = b?.board_id;
        if (!boardId) return;
        const machineId = b.host_machine_id || b.machine_id || this.#localMachineId;
        const entityId = `board:${machineId}:${boardId}`;
        if (seenBoardKeys.has(entityId)) return;
        seenBoardKeys.add(entityId);
        const latestFloor = Number(b.board_seq ?? b.last_seq ?? b.latest_floor ?? 0);
        boards.push({
          entity_id: entityId,
          board_id: boardId,
          machine_id: machineId,
          kind: "board",
          title: b.title || b.alias || boardId,
          alias: b.alias || null,
          status: b.status || "active",
          member_count: Number(b.member_count ?? 0),
          last_seq: latestFloor,
          latest_floor: latestFloor,
          unread_count: Number(b.unread_count ?? 0),
          delivery_mode: b.delivery_mode ?? null,
          subscription_state: b.subscription_state ?? null,
          last_active_at: b.last_active_at ?? null,
        });
      };

      if (contactsRes.status === "fulfilled") {
        const cData = contactsRes.value ?? {};
        // Real communication-core returns `contacts[]`; also accept legacy mock keys.
        const lists = [
          ...(Array.isArray(cData.contacts) ? cData.contacts : []),
          ...(Array.isArray(cData.shared) ? cData.shared : []),
          ...(Array.isArray(cData.personal) ? cData.personal : []),
          ...(Array.isArray(cData.entries) ? cData.entries : []),
        ];
        for (const entry of lists) {
          if (!entry || typeof entry !== "object") continue;
          if (entry.entry_kind === "group" || entry.entry_kind === "subscription") continue;
          const tgt = entry.target;
          if (!tgt || typeof tgt !== "object") continue;
          if (entry.entry_kind === "board" || tgt.board_id) {
            pushBoard({
              board_id: tgt.board_id,
              host_machine_id: tgt.machine_id || tgt.host_machine_id,
              title: entry.alias || entry.note || tgt.board_id,
              alias: entry.alias,
            });
            continue;
          }
          if (!tgt.conversation_id || !tgt.host) continue;
          if (tgt.host === "qq" || tgt.host === "board") continue;
          pushConv({
            ...tgt,
            alias: entry.alias,
            title: entry.alias || entry.note || tgt.conversation_id,
            note: entry.note,
            group: entry.group ?? (Array.isArray(entry.group_path) ? entry.group_path.join(" / ") : null),
          });
        }
      }

      if (bindingsRes.status === "fulfilled") {
        const bData = bindingsRes.value ?? {};
        // Real communication-core returns `targets[]`; also accept legacy keys.
        const items = Array.isArray(bData.targets)
          ? bData.targets
          : Array.isArray(bData.conversations)
            ? bData.conversations
            : Array.isArray(bData.bindings)
              ? bData.bindings
              : [];
        for (const item of items) {
          const tgt = item?.target ?? item;
          if (!tgt?.conversation_id || !tgt?.host || tgt.host === "qq" || tgt.host === "catlink") continue;
          pushConv({
            ...tgt,
            title: item.title || item.display_name || tgt.conversation_id,
          });
        }
      }

      if (boardsRes.status === "fulfilled") {
        const rawBoards = Array.isArray(boardsRes.value?.boards) ? boardsRes.value.boards : [];
        for (const b of rawBoards) {
          pushBoard(b);
        }
      }

      const out = {
        conversations,
        boards,
        updated_at_ms: Date.now(),
      };
      if (anySuccess) {
        this.#cachedDirectory = out;
        this.#cachedDirectoryAt = out.updated_at_ms;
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
   * Respects core adapter boundaries:
   * - Local AG/Codex/WSF targets reject `attachment_refs`, so verified local attachment
   *   paths + SHA-256 digests are cleanly appended to the message body instead.
   * - Cross-machine targets receive `attachment_refs` (verified paths under allowed root).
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
  }) {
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
          (att, i) => `${i + 1}. ${att.name ?? path.basename(att.filePath)} (${att.bytes ?? 0} B, sha256=${att.sha256 ?? "unknown"})\n   本地路径：${att.filePath}`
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
    return await this.callTool("communication_send_message", args);
  }

  async waitForMessageStatus({ messageId, afterCursor = null, waitMs = 25_000, signal = null }) {
    return await this.callTool(
      "communication_wait",
      {
        message_id: messageId,
        ...(afterCursor ? { after_cursor: afterCursor } : {}),
        wait_ms: Math.max(500, Math.min(45_000, Number(waitMs) || 25_000)),
      },
      { timeoutMs: Math.max(5_000, Number(waitMs) + 5_000), signal }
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

  async postBoardMessage({ machineId = this.#localMachineId, boardId, body, mentions = [], files = [], clientPostId = null }) {
    return await this.callTool("communication_board", {
      action: "post",
      board: { machine_id: machineId, board_id: boardId },
      body,
      ...(Array.isArray(mentions) && mentions.length > 0 ? { mentions } : {}),
      ...(Array.isArray(files) && files.length > 0 ? { files } : {}),
      ...(clientPostId ? { client_post_id: clientPostId } : {}),
    });
  }
}
