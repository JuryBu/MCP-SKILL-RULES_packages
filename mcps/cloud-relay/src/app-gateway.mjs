import crypto from "node:crypto";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { ORIGIN_KINDS, STAGE_NAMES, createRelayError } from "./protocol.mjs";
import { extractPureDataBundle } from "./pure-data-bundle.mjs";

const WS_MAGIC_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const MAX_HTTP_BODY_BYTES = 2 * 1024 * 1024;
const MAX_WS_FRAME_BYTES = 2 * 1024 * 1024;

function isLoopbackHost(host) {
  return host === "127.0.0.1" || host === "localhost" || host === "::1";
}

function formatHostForUrl(host) {
  if (typeof host === "string" && host.includes(":") && !host.startsWith("[")) {
    return `[${host}]`;
  }
  return host;
}

function isAllowedLocalCorsOrigin(origin) {
  if (typeof origin !== "string" || origin.length === 0) return false;
  if (origin === "tauri://localhost") return true;
  try {
    const parsed = new URL(origin);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:" && parsed.protocol !== "tauri:") {
      return false;
    }
    const hostname = parsed.hostname.toLowerCase();
    return (
      hostname === "127.0.0.1" ||
      hostname === "localhost" ||
      hostname === "[::1]" ||
      hostname === "::1" ||
      hostname === "tauri.localhost"
    );
  } catch {
    return false;
  }
}

function timingSafeTokenEqual(provided, expected) {
  if (typeof provided !== "string" || typeof expected !== "string" || expected.length === 0) {
    return false;
  }
  const a = Buffer.from(provided, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function extractBearerToken(req, urlObj) {
  const auth = req.headers.authorization;
  if (typeof auth === "string" && auth.startsWith("Bearer ")) {
    return auth.slice(7).trim();
  }
  const queryToken = urlObj?.searchParams?.get("token");
  return queryToken ?? "";
}

export function encodeWsFrame(opcode, payload = Buffer.alloc(0)) {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), "utf8");
  const len = body.length;
  let header;
  if (len < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = len;
  } else if (len <= 0xffff) {
    header = Buffer.allocUnsafe(4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, body]);
}

export function decodeWsFrames(state, chunk) {
  state.buffer = state.buffer.length === 0 ? chunk : Buffer.concat([state.buffer, chunk]);
  const frames = [];

  while (state.buffer.length >= 2) {
    const b0 = state.buffer[0];
    const b1 = state.buffer[1];
    const fin = Boolean(b0 & 0x80);
    const opcode = b0 & 0x0f;
    const masked = Boolean(b1 & 0x80);
    let payloadLen = b1 & 0x7f;
    let offset = 2;

    if (payloadLen === 126) {
      if (state.buffer.length < 4) break;
      payloadLen = state.buffer.readUInt16BE(2);
      offset = 4;
    } else if (payloadLen === 127) {
      if (state.buffer.length < 10) break;
      const bigLen = state.buffer.readBigUInt64BE(2);
      if (bigLen > BigInt(MAX_WS_FRAME_BYTES)) {
        throw createRelayError("WS_FRAME_TOO_LARGE", `WebSocket frame exceeds ${MAX_WS_FRAME_BYTES} bytes`);
      }
      payloadLen = Number(bigLen);
      offset = 10;
    }

    if (payloadLen > MAX_WS_FRAME_BYTES) {
      throw createRelayError("WS_FRAME_TOO_LARGE", `WebSocket frame exceeds ${MAX_WS_FRAME_BYTES} bytes`);
    }

    const maskLen = masked ? 4 : 0;
    const totalLen = offset + maskLen + payloadLen;
    if (state.buffer.length < totalLen) break;

    const payload = Buffer.allocUnsafe(payloadLen);
    if (masked) {
      const maskStart = offset;
      const dataStart = offset + 4;
      for (let i = 0; i < payloadLen; i++) {
        payload[i] = state.buffer[dataStart + i] ^ state.buffer[maskStart + (i & 3)];
      }
    } else {
      state.buffer.copy(payload, 0, offset, offset + payloadLen);
    }

    state.buffer = state.buffer.subarray(totalLen);
    frames.push({ fin, opcode, masked, payload });
  }

  return frames;
}

function formatStateEntry(st) {
  return {
    msg_id: st.msg_id,
    target_entity: st.target_entity,
    from_peer: st.from_peer,
    reporter_peer: st.reporter_peer,
    stage: st.stage,
    stage_name: STAGE_NAMES[st.stage] ?? "UNKNOWN",
    ack_seq: st.ack_seq,
    result: st.result ?? null,
    note: st.note ?? null,
    meta: st.meta ?? {},
    updated_at_ms: st.updated_at_ms,
  };
}

export function formatCleanMessage(record) {
  const payload = record.payload && typeof record.payload === "object" ? record.payload : {};
  return {
    msg_id: record.msg_id,
    dedupe_key: record.dedupe_key,
    target_entity: record.target_entity,
    from_peer: record.from_peer,
    from_machine: record.from_machine,
    origin_kind: record.origin_kind,
    external_event_id: record.external_event_id ?? null,
    created_at_ms: record.created_at_ms,
    local_cursor_seq: record.local_cursor_seq ?? null,
    plain_sha256: record.plain_sha256 ?? null,
    op: payload.op ?? "message",
    source: payload.source ?? record.from_peer,
    recipients: Array.isArray(payload.recipients) ? payload.recipients : [],
    in_reply_to: payload.in_reply_to ?? null,
    body: typeof payload.body === "string" ? payload.body : "",
    meta: payload.meta && typeof payload.meta === "object" ? payload.meta : {},
    bundle_ref: payload.bundle_ref ?? null,
    sender_display: payload.sender_display ?? {
      title: record.from_peer,
      host: "cloud_relay",
      machine_id: record.from_machine ?? "",
    },
    states: Array.isArray(record.states) ? record.states.map(formatStateEntry) : [],
  };
}

async function readJsonBody(req) {
  return await new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > MAX_HTTP_BODY_BYTES) {
        reject(createRelayError("HTTP_BODY_TOO_LARGE", `Request body exceeds ${MAX_HTTP_BODY_BYTES} bytes`));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (chunks.length === 0) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks, total).toString("utf8")));
      } catch (err) {
        reject(createRelayError("HTTP_JSON_INVALID", `Invalid JSON body: ${err.message}`));
      }
    });
    req.on("error", reject);
  });
}

function writeJson(res, statusCode, obj) {
  const body = Buffer.from(JSON.stringify(obj), "utf8");
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": String(body.length),
    "Cache-Control": "no-store",
  });
  res.end(body);
}

export class LocalAppGateway {
  #pool;
  #authToken;
  #host;
  #port;
  #bundleWorkDir;
  #server = null;
  #httpSockets = new Set();
  #wsClients = new Set();
  #poolHandlers = [];
  #boundAddress = null;
  #closed = false;
  #closingPromise = null;

  constructor({
    pool,
    authToken,
    host = "127.0.0.1",
    port = 0,
    bundleWorkDir = os.tmpdir(),
  }) {
    if (!pool) {
      throw createRelayError("GATEWAY_CONFIG_INVALID", "LocalAppGateway requires a CloudRelayPool instance");
    }
    if (!isLoopbackHost(host)) {
      throw createRelayError(
        "GATEWAY_NON_LOOPBACK_FORBIDDEN",
        `LocalAppGateway must bind to loopback only (got ${host})`
      );
    }
    if (typeof authToken !== "string" || authToken.length < 8) {
      throw createRelayError("GATEWAY_TOKEN_INVALID", "LocalAppGateway requires an authToken (>= 8 chars)");
    }
    this.#pool = pool;
    this.#authToken = authToken;
    this.#host = host;
    this.#port = Number(port);
    this.#bundleWorkDir = bundleWorkDir;
  }

  get address() {
    return this.#boundAddress;
  }

  get baseUrl() {
    if (!this.#boundAddress) return null;
    return `http://${formatHostForUrl(this.#boundAddress.address)}:${this.#boundAddress.port}`;
  }

  get wsUrl() {
    if (!this.#boundAddress) return null;
    return `ws://${formatHostForUrl(this.#boundAddress.address)}:${this.#boundAddress.port}/api/v1/ws`;
  }

  async start() {
    if (this.#server) return this.#boundAddress;
    this.#closed = false;

    this.#server = http.createServer((req, res) => {
      this.#handleHttpRequest(req, res).catch((err) => {
        if (!res.headersSent) {
          const status = err.code === "HTTP_BODY_TOO_LARGE"
            ? 413
            : err.code === "HTTP_JSON_INVALID"
              ? 400
              : 500;
          writeJson(res, status, {
            ok: false,
            error_code: err.code ?? "INTERNAL_ERROR",
            error_message: err.message ?? "Internal gateway error",
          });
        }
      });
    });

    this.#server.on("connection", (socket) => {
      this.#httpSockets.add(socket);
      socket.once("close", () => this.#httpSockets.delete(socket));
    });

    this.#server.on("upgrade", (req, socket, head) => {
      this.#handleWsUpgrade(req, socket, head);
    });

    this.#bindPoolEvents();

    await new Promise((resolve, reject) => {
      this.#server.once("error", reject);
      this.#server.listen(this.#port, this.#host, () => {
        this.#server.off("error", reject);
        this.#boundAddress = this.#server.address();
        resolve();
      });
    });

    return this.#boundAddress;
  }

  #bindPoolEvents() {
    const bind = (eventName, handler) => {
      this.#pool.on(eventName, handler);
      this.#poolHandlers.push({ eventName, handler });
    };

    bind("message", (record) => {
      const states = this.#pool.ringStore.getStatesForMessage(record.msg_id);
      const clean = formatCleanMessage({ ...record, states });
      this.#broadcastWs({ type: "message", data: clean }, clean.target_entity);
    });

    bind("state_update", (state) => {
      const formatted = formatStateEntry(state);
      this.#broadcastWs({ type: "state_update", data: formatted }, formatted.target_entity);
    });

    bind("topology_updated", (manifest) => {
      this.#broadcastWs({
        type: "topology_updated",
        data: {
          epoch: manifest.epoch,
          nodes: manifest.nodes,
          updated_at_ms: manifest.updated_at_ms,
        },
      });
    });

    bind("drain_notice", ({ nodeId, notice }) => {
      this.#broadcastWs({ type: "drain_notice", data: { node_id: nodeId, ...notice } });
    });

    bind("peer_presence", (presence) => {
      this.#broadcastWs({ type: "peer_presence", data: presence });
    });

    bind("range_sync_complete", (summary) => {
      this.#broadcastWs({ type: "range_sync_complete", data: summary });
    });
  }

  #broadcastWs(eventObj, targetEntity = null) {
    if (this.#wsClients.size === 0) return;
    const frame = encodeWsFrame(0x1, JSON.stringify(eventObj));
    for (const client of this.#wsClients) {
      if (client.socket.destroyed || !client.socket.writable) continue;
      if (targetEntity && client.entities && client.entities.size > 0 && !client.entities.has(targetEntity)) {
        continue;
      }
      try {
        client.socket.write(frame);
      } catch {
        // Closed client will be removed on close event.
      }
    }
  }

  #handleWsUpgrade(req, socket, head) {
    socket.on("error", () => {});
    let urlObj;
    try {
      urlObj = new URL(req.url ?? "/", "http://127.0.0.1");
    } catch {
      socket.write("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    if (urlObj.pathname !== "/api/v1/ws") {
      socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }

    const token = extractBearerToken(req, urlObj);
    if (!timingSafeTokenEqual(token, this.#authToken)) {
      socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }

    const upgrade = String(req.headers.upgrade ?? "").toLowerCase();
    const wsKey = req.headers["sec-websocket-key"];
    if (upgrade !== "websocket" || typeof wsKey !== "string" || !wsKey) {
      socket.write("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }

    const accept = crypto.createHash("sha1").update(wsKey + WS_MAGIC_GUID).digest("base64");
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\n" +
      "Upgrade: websocket\r\n" +
      "Connection: Upgrade\r\n" +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
    );

    const client = {
      socket,
      entities: null,
      decoderState: { buffer: Buffer.alloc(0) },
    };
    this.#wsClients.add(client);

    const removeClient = () => {
      this.#wsClients.delete(client);
    };
    socket.once("close", removeClient);
    socket.once("error", removeClient);

    const processChunk = (chunk) => {
      if (!chunk || chunk.length === 0) return;
      let frames;
      try {
        frames = decodeWsFrames(client.decoderState, chunk);
      } catch {
        try {
          socket.write(encodeWsFrame(0x8, Buffer.alloc(0)));
        } catch {
          // ignore
        }
        socket.destroy();
        return;
      }

      for (const frame of frames) {
        if (frame.opcode === 0x8) {
          try {
            socket.write(encodeWsFrame(0x8, Buffer.alloc(0)));
          } catch {
            // ignore
          }
          socket.end();
          return;
        }
        if (frame.opcode === 0x9) {
          try {
            socket.write(encodeWsFrame(0xA, frame.payload));
          } catch {
            // ignore
          }
          continue;
        }
        if (frame.opcode === 0x1) {
          let cmd;
          try {
            cmd = JSON.parse(frame.payload.toString("utf8"));
          } catch {
            continue;
          }
          if (cmd?.type === "ping") {
            socket.write(encodeWsFrame(0x1, JSON.stringify({ type: "pong", ts_ms: Date.now() })));
          } else if (cmd?.type === "subscribe") {
            const list = Array.isArray(cmd.entities) ? cmd.entities.filter((x) => typeof x === "string") : [];
            client.entities = list.length > 0 ? new Set(list) : null;
            socket.write(encodeWsFrame(0x1, JSON.stringify({ type: "subscribed", entities: list })));
          }
        }
      }
    };

    socket.on("data", processChunk);
    if (head && head.length > 0) {
      processChunk(head);
    }

    // Send initial hello snapshot.
    const hello = {
      type: "hello",
      data: this.#pool.getPoolStatus(),
    };
    socket.write(encodeWsFrame(0x1, JSON.stringify(hello)));
  }

  async #handleHttpRequest(req, res) {
    let urlObj;
    try {
      urlObj = new URL(req.url ?? "/", "http://127.0.0.1");
    } catch {
      writeJson(res, 400, {
        ok: false,
        error_code: "URL_INVALID",
        error_message: "Malformed request URL",
      });
      return;
    }
    const method = req.method ?? "GET";
    const pathname = urlObj.pathname;

    // Strict hostname-parsed localhost CORS support for browser/Tauri UI clients.
    const origin = req.headers.origin;
    if (isAllowedLocalCorsOrigin(origin)) {
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type");
      res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    }
    if (method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    if (method === "GET" && pathname === "/api/v1/health") {
      writeJson(res, 200, {
        ok: true,
        service: "cloud-relay-app-gateway",
        version: "1.0",
        epoch: this.#pool.epoch,
      });
      return;
    }

    const token = extractBearerToken(req, urlObj);
    if (!timingSafeTokenEqual(token, this.#authToken)) {
      writeJson(res, 401, {
        ok: false,
        error_code: "UNAUTHORIZED",
        error_message: "Missing or invalid Bearer token",
      });
      return;
    }

    if (method === "GET" && pathname === "/api/v1/status") {
      writeJson(res, 200, { ok: true, data: this.#pool.getPoolStatus() });
      return;
    }

    if (method === "GET" && pathname === "/api/v1/nodes") {
      const status = this.#pool.getPoolStatus();
      writeJson(res, 200, {
        ok: true,
        data: {
          epoch: status.epoch,
          nodes: status.nodes,
          manifest_nodes: status.manifest_nodes,
        },
      });
      return;
    }

    if (method === "GET" && pathname === "/api/v1/contacts") {
      writeJson(res, 200, { ok: true, data: this.#pool.getContacts() });
      return;
    }

    if (method === "POST" && pathname === "/api/v1/contacts") {
      const body = await readJsonBody(req);
      const saved = this.#pool.saveContacts(body);
      writeJson(res, 200, { ok: true, data: saved });
      return;
    }

    if (method === "GET" && pathname === "/api/v1/messages") {
      const targetEntity = urlObj.searchParams.get("target_entity") || null;
      const sinceCursor = Number(urlObj.searchParams.get("since_cursor") ?? 0);
      const limit = Number(urlObj.searchParams.get("limit") ?? 50);
      const order = urlObj.searchParams.get("order") === "desc" ? "desc" : "asc";
      const rows = this.#pool.queryMessages({ targetEntity, sinceCursor, limit, order });
      writeJson(res, 200, {
        ok: true,
        data: {
          messages: rows.map(formatCleanMessage),
          next_cursor: rows.length > 0 ? Math.max(...rows.map((r) => r.local_cursor_seq)) : sinceCursor,
        },
      });
      return;
    }

    if (method === "POST" && pathname === "/api/v1/messages") {
      const body = await readJsonBody(req);
      const targetEntity = body.target_entity;
      if (typeof targetEntity !== "string" || !targetEntity) {
        writeJson(res, 400, {
          ok: false,
          error_code: "TARGET_ENTITY_REQUIRED",
          error_message: "target_entity is required",
        });
        return;
      }

      let bundleRef = body.bundle_ref ?? null;
      if (Array.isArray(body.files) && body.files.length > 0) {
        const uploaded = await this.#pool.uploadBundle({
          files: body.files,
          workDir: this.#bundleWorkDir,
          targetEntity,
          expectedReceivers: Array.isArray(body.expected_receivers) ? body.expected_receivers : [],
        });
        bundleRef = {
          bundle_id: uploaded.bundle_id,
          bundle_sha256: uploaded.bundle_sha256,
          total_bytes: uploaded.total_bytes,
          node_id: uploaded.node_id,
          entries: uploaded.entries,
        };
      }

      const plainPayload = {
        op: body.op ?? "message",
        source: body.source ?? this.#pool.peerId,
        recipients: Array.isArray(body.recipients) ? body.recipients : [targetEntity],
        in_reply_to: body.in_reply_to ?? null,
        body: typeof body.body === "string" ? body.body : "",
        meta: body.meta && typeof body.meta === "object" ? body.meta : {},
        bundle_ref: bundleRef,
        sender_display: body.sender_display ?? {
          title: this.#pool.peerId,
          host: "cloud_app",
          machine_id: this.#pool.machineId,
        },
      };

      const sent = await this.#pool.sendMessage({
        targetEntity,
        payload: plainPayload,
        originKind: body.origin_kind ?? ORIGIN_KINDS.HUMAN_OWNER,
        dedupeKey: body.dedupe_key,
        msgId: body.msg_id,
      });

      const states = this.#pool.ringStore.getStatesForMessage(sent.msg_id);
      const clean = formatCleanMessage({
        msg_id: sent.msg_id,
        dedupe_key: sent.dedupe_key,
        target_entity: targetEntity,
        from_peer: this.#pool.peerId,
        from_machine: this.#pool.machineId,
        origin_kind: sent.envelope.origin_kind,
        created_at_ms: sent.envelope.created_at_ms,
        local_cursor_seq: sent.local_cursor_seq ?? null,
        plain_sha256: sent.plain_sha256,
        payload: plainPayload,
        states,
      });

      this.#broadcastWs({ type: "message", data: clean }, targetEntity);
      writeJson(res, 200, {
        ok: true,
        data: {
          message: clean,
          node_id: sent.node_id,
          ack: sent.ack,
        },
      });
      return;
    }

    const stateMatch = /^\/api\/v1\/messages\/([^/]+)\/state$/.exec(pathname);
    if (method === "POST" && stateMatch) {
      const msgId = decodeURIComponent(stateMatch[1]);
      const body = await readJsonBody(req);
      const stage = Number(body.stage);
      if (!Number.isInteger(stage) || stage < 1 || stage > 5) {
        writeJson(res, 400, {
          ok: false,
          error_code: "STAGE_INVALID",
          error_message: "stage must be an integer between 1 and 5",
        });
        return;
      }
      const existing = this.#pool.ringStore.getEnvelope(msgId);
      const targetEntity = body.target_entity ?? existing?.envelope?.target_entity ?? "";
      const fromPeer = body.from_peer ?? existing?.envelope?.from_peer ?? "";
      const updated = this.#pool.reportStateTrack({
        msgId,
        targetEntity,
        fromPeer,
        reporterPeer: body.reporter_peer ?? this.#pool.peerId,
        stage,
        ackSeq: Number(body.ack_seq ?? 1),
        result: body.result ?? null,
        note: body.note ?? null,
        meta: body.meta ?? {},
      });
      writeJson(res, 200, { ok: true, data: updated });
      return;
    }

    if (method === "POST" && pathname === "/api/v1/nodes/add") {
      const body = await readJsonBody(req);
      const node = body.node ?? body;
      if (!node?.node_id || !Array.isArray(node.endpoints) || !node.cert_sha256) {
        writeJson(res, 400, {
          ok: false,
          error_code: "NODE_DESCRIPTOR_INVALID",
          error_message: "node_id, endpoints[], and cert_sha256 are required",
        });
        return;
      }
      const result = await this.#pool.addNode(node, { targetNodeId: body.target_node_id ?? null });
      writeJson(res, 200, { ok: true, data: result });
      return;
    }

    if (method === "POST" && pathname === "/api/v1/nodes/replace") {
      const body = await readJsonBody(req);
      if (!body.old_node_id || !body.new_node) {
        writeJson(res, 400, {
          ok: false,
          error_code: "REPLACE_PARAMS_INVALID",
          error_message: "old_node_id and new_node are required",
        });
        return;
      }
      const result = await this.#pool.replaceNode({
        oldNodeId: body.old_node_id,
        newNode: body.new_node,
        targetNodeId: body.target_node_id ?? null,
      });
      writeJson(res, 200, { ok: true, data: result });
      return;
    }

    if (method === "POST" && pathname === "/api/v1/webhooks") {
      const body = await readJsonBody(req);
      if (!body.hook_token || !body.target_entity) {
        writeJson(res, 400, {
          ok: false,
          error_code: "WEBHOOK_PARAMS_INVALID",
          error_message: "hook_token and target_entity are required",
        });
        return;
      }
      const result = await this.#pool.registerWebhook({
        hookToken: body.hook_token,
        targetEntity: body.target_entity,
        githubSecret: body.github_secret ?? null,
        targetNodeId: body.target_node_id ?? null,
      });
      writeJson(res, 200, { ok: true, data: result });
      return;
    }

    if (method === "POST" && (pathname === "/api/v1/nodes/drain" || pathname === "/api/v1/cluster/drain")) {
      const body = await readJsonBody(req);
      if (!body.old_node_id) {
        writeJson(res, 400, {
          ok: false,
          error_code: "DRAIN_PARAMS_INVALID",
          error_message: "old_node_id is required",
        });
        return;
      }
      const result = await this.#pool.drainNode({
        oldNodeId: body.old_node_id,
        targetNodeId: body.target_node_id ?? null,
      });
      writeJson(res, 200, { ok: true, data: result });
      return;
    }

    if (method === "POST" && pathname === "/api/v1/bundles/download") {
      const body = await readJsonBody(req);
      if (!body.bundle_id || (!body.out_file_path && !body.extract_dir)) {
        writeJson(res, 400, {
          ok: false,
          error_code: "BUNDLE_DOWNLOAD_PARAMS_INVALID",
          error_message: "bundle_id and either out_file_path or extract_dir are required",
        });
        return;
      }
      const tempBundlePath = body.out_file_path
        ? path.resolve(body.out_file_path)
        : path.join(this.#bundleWorkDir, `dl_${Date.now()}_${crypto.randomBytes(6).toString("hex")}.v2`);
      await fs.mkdir(path.dirname(tempBundlePath), { recursive: true });
      try {
        const dlRes = await this.#pool.downloadBundle({
          bundleId: body.bundle_id,
          outFilePath: tempBundlePath,
          preferredNodeId: body.preferred_node_id ?? null,
          expectedSha256: body.expected_sha256 ?? null,
          releaseAfterDownload: body.release_after_download !== false,
        });
        let extracted = null;
        if (body.extract_dir) {
          const outDir = path.resolve(body.extract_dir);
          await fs.mkdir(outDir, { recursive: true });
          extracted = await extractPureDataBundle({ bundlePath: tempBundlePath, outDir });
        }
        writeJson(res, 200, {
          ok: true,
          data: {
            ...dlRes,
            bundle_path: body.out_file_path ? tempBundlePath : null,
            extracted_files: extracted?.files ?? null,
          },
        });
      } finally {
        if (!body.out_file_path) {
          await fs.unlink(tempBundlePath).catch(() => {});
        }
      }
      return;
    }

    if (method === "POST" && pathname === "/api/v1/sync") {
      const body = await readJsonBody(req);
      const result = await this.#pool.triggerRangeSyncAll({
        entities: Array.isArray(body.entities) ? body.entities : undefined,
      });
      writeJson(res, 200, { ok: true, data: result });
      return;
    }

    if (method === "POST" && pathname === "/api/v1/entities/pin") {
      const body = await readJsonBody(req);
      if (!body.entity_id) {
        writeJson(res, 400, {
          ok: false,
          error_code: "ENTITY_ID_REQUIRED",
          error_message: "entity_id is required",
        });
        return;
      }
      const result = await this.#pool.setEntityPin({
        entityId: body.entity_id,
        accessPin: body.access_pin ?? null,
        pinVerifierHash: body.pin_verifier_hash ?? null,
        targetNodeId: body.target_node_id ?? null,
      });
      writeJson(res, 200, { ok: true, data: result });
      return;
    }

    if (method === "POST" && pathname === "/api/v1/subscriptions") {
      const body = await readJsonBody(req);
      if (!Array.isArray(body.entities)) {
        writeJson(res, 400, {
          ok: false,
          error_code: "SUBSCRIPTIONS_INVALID",
          error_message: "entities[] is required",
        });
        return;
      }
      const result = await this.#pool.updateSubscriptions(body.entities, {
        accessTokens: body.access_tokens ?? null,
      });
      writeJson(res, 200, { ok: true, data: result });
      return;
    }

    if (method === "POST" && pathname === "/api/v1/tombstones") {
      const body = await readJsonBody(req);
      const normalizedKind = body.kind === "msg" ? "message" : body.kind;
      if ((normalizedKind !== "entity" && normalizedKind !== "message") || !body.target_id) {
        writeJson(res, 400, {
          ok: false,
          error_code: "TOMBSTONE_PARAMS_INVALID",
          error_message: "kind ('entity'|'message') and target_id are required",
        });
        return;
      }
      const result = await this.#pool.addTombstone({
        kind: normalizedKind,
        targetId: body.target_id,
        targetNodeId: body.target_node_id ?? null,
      });
      writeJson(res, 200, { ok: true, data: result });
      return;
    }

    writeJson(res, 404, {
      ok: false,
      error_code: "NOT_FOUND",
      error_message: `No route for ${method} ${pathname}`,
    });
  }

  async close() {
    if (this.#closingPromise) return await this.#closingPromise;
    if (this.#closed) return;
    this.#closed = true;

    this.#closingPromise = (async () => {
      for (const { eventName, handler } of this.#poolHandlers) {
        this.#pool.off(eventName, handler);
      }
      this.#poolHandlers = [];

      const closeSockets = [];
      for (const client of [...this.#wsClients]) {
        this.#wsClients.delete(client);
        const sock = client.socket;
        if (!sock.destroyed) {
          try {
            sock.write(encodeWsFrame(0x8, Buffer.alloc(0)));
          } catch {
            // ignore
          }
          closeSockets.push(
            new Promise((resolve) => {
              const t = setTimeout(resolve, 150);
              sock.once("close", () => {
                clearTimeout(t);
                resolve();
              });
              sock.destroy();
            })
          );
        }
      }

      for (const sock of [...this.#httpSockets]) {
        this.#httpSockets.delete(sock);
        if (!sock.destroyed) {
          closeSockets.push(
            new Promise((resolve) => {
              const t = setTimeout(resolve, 150);
              sock.once("close", () => {
                clearTimeout(t);
                resolve();
              });
              sock.destroy();
            })
          );
        }
      }

      await Promise.allSettled(closeSockets);

      if (this.#server) {
        const srv = this.#server;
        this.#server = null;
        await new Promise((resolve) => {
          srv.close(() => resolve());
        });
      }
      this.#boundAddress = null;
    })();

    return await this.#closingPromise;
  }
}
