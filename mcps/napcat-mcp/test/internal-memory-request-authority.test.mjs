import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { createRequire } from "node:module";
import test from "node:test";
import { gzipSync } from "node:zlib";
import { classifyInternalMemoryPrewarmRequest, createInternalMemoryRequestAuthority, internalMemoryPayloadSha256 } from "../src/internal-memory-request-authority.mjs";

import { createCodexModelStreamProxy } from "../src/codex-model-stream-proxy.mjs";
import { createIncrementalResponsesTransport } from "../src/incremental-responses-transport.mjs";

const require = createRequire(import.meta.url);
const { WebSocket, WebSocketServer } = require("ws");
const privateHeader = "x-codex-internal-memory-connection";
const moduleUrl = new URL("../src/internal-memory-request-authority.mjs", import.meta.url);
const memoryMetadata = (kind = "extract") => ({ request_kind: kind === "extract" ? "memory" : kind === "consolidate" ? "turn" : "compaction",
  ...(kind === "extract" ? {} : { thread_id: "internal-fixture-thread" }), turn_id: `fixture-${kind === "compaction" ? "consolidate" : kind}`,
  thread_source: "memory_consolidation", turn_trigger: "memory_consolidation" });
const packet = (kind = "extract", text = "SYNTHETIC_ONLY") => ({ type: "response.create", model: "fixture-model", stream: true,
  input: [{ role: "user", content: text }], client_metadata: { thread_id: kind === "extract" ? "parent-fixture-thread" : "internal-fixture-thread",
    ...(kind === "extract" ? {} : { "x-openai-subagent": "memory_consolidation" }),
    "x-codex-turn-metadata": JSON.stringify(memoryMetadata(kind)) } });
const frame = event => `data: ${JSON.stringify(event)}\n\n`;
const protectedPrewarm = () => ({ type: "response.create", model: "fixture-model", stream: true, generate: false, input: [],
  client_metadata: { thread_id: "internal-fixture-thread", "x-openai-subagent": "memory_consolidation", "x-codex-turn-metadata": JSON.stringify({
    request_kind: "prewarm", thread_id: "internal-fixture-thread", turn_id: "", thread_source: "memory_consolidation" }) } });
const prewarmRegistration = (payload, token) => ({ connectionToken: token, nativeGeneration: "native-fixture-generation",
  nativePid: 12345, requestPath: "/v1/responses", payloadSha256: internalMemoryPayloadSha256(payload) });
const completed = id => ({ type: "response.completed", response: { id, status: "completed", output: [] } });
const permit = (payload, { token = "a".repeat(64), sequence = 1, operationId = "operation-fixture", kind = "extract", ...extra } = {}) => ({
  operationId, nativeGeneration: "native-fixture-generation", nativePid: 12345, connectionToken: token, sequence, kind,
  nativeThreadId: kind === "extract" ? null : "internal-fixture-thread", nativeTurnId: memoryMetadata(kind).turn_id,
  requestPath: kind === "compaction" ? "/v1/responses/compact" : "/v1/responses", metadata: memoryMetadata(kind),
  payloadSha256: null, expiresAt: Date.now() + 30000, ...extra,
});
const until = async predicate => {
  const deadline = Date.now() + 4000;
  while (!predicate()) { if (Date.now() > deadline) throw new Error("Fixture timed out"); await new Promise(resolve => setTimeout(resolve, 5)); }
};

async function fixture(context, { onHttp, onPacket, rejectWebsocket = false, proxyOptions = {}, statePath } = {}) {
  const calls = [];
  const events = [];
  const server = http.createServer((request, response) => {
    const chunks = [];
    request.on("data", chunk => chunks.push(chunk));
    request.on("end", () => {
      const entry = { protocol: "http", headers: request.headers, body: Buffer.concat(chunks) };
      calls.push(entry);
      if (onHttp) onHttp(request, response, entry);
      else { response.writeHead(200, { "content-type": "text/event-stream" }); response.end(frame(completed(`http-${calls.length}`))); }
    });
  });
  const upstream = new WebSocketServer({ noServer: true });
  server.on("upgrade", (request, socket, head) => {
    if (rejectWebsocket) {
      assert.equal(request.headers[privateHeader], undefined);
      socket.end("HTTP/1.1 426 Upgrade Required\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
      return;
    }
    upstream.handleUpgrade(request, socket, head, websocket => upstream.emit("connection", websocket, request));
  });
  upstream.on("connection", (socket, request) => {
    socket.on("error", () => {});
    socket.on("message", raw => {
      const entry = { protocol: "ws", headers: request.headers, payload: JSON.parse(raw), socket };
      calls.push(entry);
      if (onPacket) onPacket(entry);
      else socket.send(JSON.stringify(completed(`ws-${calls.length}`)));
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = `http://127.0.0.1:${server.address().port}`;
  const transport = createIncrementalResponsesTransport({ responseTimeoutMs: 500, maxSessions: 8 });
  const proxy = createCodexModelStreamProxy({ port: 0, upstreamOrigin: origin, managedRecovery: true,
    incrementalTransport: transport, incrementalUpstreamUrl: origin.replace("http:", "ws:") + "/v1/responses",
    nativeWebSocketEnabled: true, firstProgressTimeoutMs: 500, firstLastProgressTimeoutMs: 500, progressIdleTimeoutMs: 500,
    fastRetryDelayMs: 0, onEvent: event => events.push(event), internalMemoryStatePath: statePath ?? null, ...proxyOptions });
  await proxy.start();
  context.after(async () => {
    await proxy.stop();
    for (const socket of upstream.clients) socket.terminate();
    await new Promise(resolve => upstream.close(resolve));
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    assert.equal(proxy.status().requestBuffer.usedBytes, 0);
  });
  const url = `http://127.0.0.1:${proxy.status().port}`;
  return { proxy, calls, events, url,
    async post(payload, { token, headers = {}, requestPath = "/v1/responses", compressed = false } = {}) {
      const body = Buffer.from(JSON.stringify(payload));
      const response = await fetch(url + requestPath, { method: "POST", headers: { "content-type": "application/json",
        "x-codex-turn-metadata": payload.client_metadata?.["x-codex-turn-metadata"], ...(token ? { [privateHeader]: token } : {}),
        ...(compressed ? { "content-encoding": "gzip" } : {}), ...headers }, body: compressed ? gzipSync(body) : body });
      return { status: response.status, text: await response.text() };
    },
    async connect(token, headers = {}) {
      const socket = new WebSocket(url.replace("http:", "ws:") + "/v1/responses", { headers: { ...headers, ...(token ? { [privateHeader]: token } : {}) } });
      const received = [];
      socket.on("message", raw => received.push(JSON.parse(raw)));
      socket.on("error", () => {});
      context.after(() => socket.terminate());
      await once(socket, "open");
      return { socket, received };
    },
  };
}

test("HTTP memory without IPC grant is rejected before the fake upstream", async context => {
  const state = await fixture(context);
  const response = await state.post(packet());
  assert.equal(response.status, 403);
  assert.equal(state.calls.length, 0);
});

test("a forged private HTTP header is neither authorization nor public data", async context => {
  const state = await fixture(context);
  const token = "b".repeat(64);
  const response = await state.post(packet(), { token });
  assert.equal(response.status, 403);
  assert.equal(state.calls.length, 0);
  assert.ok(!JSON.stringify(state.events).includes(token));
  assert.ok(!response.text.includes(token));
});

test("worker exposes only the narrow protected registration surface", async context => {
  const state = await fixture(context);
  for (const name of ["authorizeInternalMemoryRequest", "revokeInternalMemoryConnection", "internalMemoryStatus"]) assert.equal(typeof state.proxy[name], "function");
});

test("classifier keeps Stage1 parent projection separate and hash keeps execution configuration", async () => {
  const { classifyInternalMemoryRequest, internalMemoryPayloadSha256 } = await import(moduleUrl);
  const payload = packet();
  const descriptor = classifyInternalMemoryRequest(payload, {});
  assert.equal(descriptor.kind, "extract");
  assert.equal(descriptor.nativeThreadId, null);
  assert.equal(descriptor.nativeTurnId, "fixture-extract");
  const unwrapped = structuredClone(payload);
  delete unwrapped.type;
  delete unwrapped.stream;
  unwrapped.client_metadata["x-codex-turn-metadata"] = memoryMetadata();
  assert.equal(internalMemoryPayloadSha256(payload), internalMemoryPayloadSha256(unwrapped));
  assert.notEqual(internalMemoryPayloadSha256(payload), internalMemoryPayloadSha256({ ...payload, reasoning: { effort: "high" } }));
  assert.throws(() => classifyInternalMemoryRequest({ ...payload, client_metadata: { ...payload.client_metadata,
    "x-codex-turn-metadata": JSON.stringify({ ...memoryMetadata(), turn_trigger: "user" }) } }, {}), /INTERNAL_MEMORY/u);
});

test("only the complete Internal marker selects consolidation; ordinary registered classifications remain ordinary", async () => {
  const { classifyInternalMemoryRequest } = await import(moduleUrl);
  const payload = packet("consolidate");
  assert.equal(classifyInternalMemoryRequest(payload, {}).kind, "consolidate");
  delete payload.client_metadata["x-openai-subagent"];
  assert.equal(classifyInternalMemoryRequest(payload, {}), null);
  assert.equal(classifyInternalMemoryRequest(null, { "x-codex-turn-metadata": JSON.stringify(memoryMetadata("consolidate")) }), null);
  payload.client_metadata["x-openai-subagent"] = "memory_consolidation";
  payload.client_metadata.thread_id = "forged-parent";
  assert.throws(() => classifyInternalMemoryRequest(payload, {}), /INTERNAL_MEMORY_METADATA_CONFLICT/u);
});

test("IPC permits are one-use, FIFO and sequence-checked, with explicit not-sent retry only", async () => {
  const { createInternalMemoryRequestAuthority, internalMemoryPayloadSha256 } = await import(moduleUrl);
  const authority = createInternalMemoryRequestAuthority();
  const first = packet();
  const second = packet("extract", "NEXT_SYNTHETIC_INPUT");
  const token = "c".repeat(64);
  const grant = permit(first, { token, payloadSha256: internalMemoryPayloadSha256(first) });
  const claim = payload => authority.claim({ connectionToken: token, socketId: "fixture-socket", requestPath: "/v1/responses", payload, headers: {} });
  assert.throws(() => claim(first), /AUTHORIZATION_REQUIRED/u);
  authority.authorize(grant);
  assert.throws(() => authority.authorize(grant), /SEQUENCE_MISMATCH/u);
  assert.throws(() => authority.authorize({ ...grant, sequence: 3 }), /SEQUENCE_MISMATCH/u);
  authority.authorize(permit(second, { token, sequence: 2, payloadSha256: internalMemoryPayloadSha256(second) }));
  assert.throws(() => claim(second), /REQUEST_MISMATCH/u);
  const context = claim(first);
  assert.equal(authority.status().sending, 1);
  assert.throws(() => claim(first), /REQUEST_MISMATCH/u);
  assert.throws(() => claim(second), /OPERATION_UNRESOLVED/u);
  authority.settle(context, { kind: "failed", requestStarted: false });
  const successor = claim(second);
  authority.settle(successor, { kind: "completed" });
  assert.equal(authority.status().retryable, 1);
  assert.equal(authority.status().completed, 1);
  assert.throws(() => authority.authorize(permit(second, { token, sequence: 3, payloadSha256: internalMemoryPayloadSha256(second) })), /REPLAY/u);
});

test("expiry, socket binding, Native instance, revocation and worker isolation cannot mint authority", async () => {
  const { createInternalMemoryRequestAuthority } = await import(moduleUrl);
  let now = Date.now();
  const authority = createInternalMemoryRequestAuthority({ now: () => now });
  const payload = packet();
  const input = permit(payload, { expiresAt: now + 10 });
  authority.authorize(input);
  now += 11;
  const request = { connectionToken: input.connectionToken, socketId: "socket-1", requestPath: input.requestPath, payload, headers: {} };
  assert.throws(() => authority.claim(request), /AUTHORIZATION_REQUIRED/u);
  assert.throws(() => authority.authorize({ ...input, sequence: 2 }), /GRANT_INVALID/u);
  authority.authorize({ ...input, sequence: 2, expiresAt: now + 10000 });
  assert.throws(() => createInternalMemoryRequestAuthority().claim(request), /AUTHORIZATION_REQUIRED/u);
  const context = authority.claim(request);
  authority.settle(context, { kind: "completed" });
  const next = packet("extract", "second-body");
  authority.authorize(permit(next, { sequence: 3, expiresAt: now + 10000 }));
  assert.throws(() => authority.claim({ ...request, socketId: "socket-2", payload: next }), /CONNECTION_MISMATCH/u);
  assert.throws(() => authority.authorize(permit(next, { sequence: 4, nativePid: 12346, expiresAt: now + 10000 })), /OPERATION_MISMATCH|CONNECTION_REVOKED/u);
  assert.equal(authority.revoke({ connectionToken: input.connectionToken, reason: "closed" }).revokedPermits, 1);
  assert.throws(() => authority.claim({ ...request, payload: next }), /AUTHORIZATION_REQUIRED/u);
  assert.equal(authority.status().completed, 1);
});

function temporaryState(context) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "internal-memory-authority-"));
  context.after(() => { assert.equal(path.dirname(path.resolve(directory)), path.resolve(os.tmpdir())); fs.rmSync(directory, { recursive: true, force: true }); });
  return path.join(directory, "ledger.json");
}

test("durable SENDING reloads UNKNOWN, preserves completed summaries, and never stores bodies or connection credentials", async context => {
  const { createInternalMemoryRequestAuthority } = await import(moduleUrl);
  const statePath = temporaryState(context);
  const authority = createInternalMemoryRequestAuthority({ statePath });
  const payload = packet();
  const grant = permit(payload);
  authority.authorize(grant);
  const intent = JSON.parse(fs.readFileSync(statePath, "utf8")).operations[0].steps[0];
  assert.equal(intent.state, "AUTHORIZED");
  assert.equal(intent.payloadSha256, null);
  const claimed = authority.claim({ connectionToken: grant.connectionToken, socketId: "socket", requestPath: grant.requestPath, payload, headers: {} });
  assert.equal(JSON.parse(fs.readFileSync(statePath, "utf8")).operations[0].steps[0].state, "SENDING");
  const restored = createInternalMemoryRequestAuthority({ statePath });
  assert.equal(restored.status().unknown, 1);
  restored.revoke({ connectionToken: grant.connectionToken });
  assert.throws(() => restored.authorize(permit(payload, { token: "d".repeat(64) })), /OPERATION_UNRESOLVED/u);
  assert.equal(restored.status().unknown, 1);
  authority.settle(claimed, { kind: "completed", responseId: "fixture-response" });
  const completedState = createInternalMemoryRequestAuthority({ statePath });
  assert.equal(completedState.status().completed, 1);
  completedState.authorize(permit(payload, { token: "e".repeat(64) }));
  assert.throws(() => completedState.claim({ connectionToken: "e".repeat(64), socketId: "next-socket", requestPath: grant.requestPath, payload, headers: {} }), /REPLAY/u);
  const disk = fs.readFileSync(statePath, "utf8");
  for (const secret of [grant.connectionToken, "SYNTHETIC_ONLY", grant.nativeGeneration, "fixture-response"]) assert.ok(!disk.includes(secret));
});

test("capacity rejects without dropping UNKNOWN; corrupt storage disables only the internal surface", async context => {
  const { createInternalMemoryRequestAuthority } = await import(moduleUrl);
  const authority = createInternalMemoryRequestAuthority({ maxOperations: 1 });
  const payload = packet();
  const grant = permit(payload);
  authority.authorize(grant);
  const claimed = authority.claim({ connectionToken: grant.connectionToken, socketId: "socket", requestPath: grant.requestPath, payload, headers: {} });
  authority.settle(claimed, { kind: "failed", requestStarted: true });
  assert.equal(authority.status().unknown, 1);
  const otherMetadata = { ...memoryMetadata(), turn_id: "other-turn" };
  assert.throws(() => authority.authorize({ ...grant, operationId: "other-operation", connectionToken: "f".repeat(64), nativeTurnId: "other-turn", metadata: otherMetadata }), /CAPACITY/u);
  assert.equal(authority.status().unknown, 1);
  const statePath = temporaryState(context);
  fs.writeFileSync(statePath, "{broken", "utf8");
  const state = await fixture(context, { statePath });
  assert.equal(state.proxy.internalMemoryStatus().blocked, true);
  const ordinary = packet("consolidate");
  delete ordinary.client_metadata["x-openai-subagent"];
  const response = await state.post(ordinary);
  assert.equal(response.status, 200);
  assert.equal(state.calls.length, 1);
});

test("authorized compressed HTTP preserves Native bytes and Stage1 projection, persists before upstream, and rejects replay", async context => {
  const statePath = temporaryState(context);
  const payload = packet();
  const nested = { ...memoryMetadata(), tool_namespaces_info: { fixture: "preserved" } };
  payload.client_metadata["x-codex-turn-metadata"] = JSON.stringify(nested);
  const state = await fixture(context, { statePath, onHttp(_request, response, entry) {
    const ledger = JSON.parse(fs.readFileSync(statePath, "utf8"));
    assert.equal(ledger.operations[0].steps[0].state, "SENDING");
    assert.equal(entry.headers[privateHeader], undefined);
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end(frame(completed("fixture-http-response")));
  } });
  const grant = permit(payload);
  state.proxy.authorizeInternalMemoryRequest(grant);
  const response = await state.post(payload, { token: grant.connectionToken, compressed: true,
    headers: { "x-codex-turn-metadata": JSON.stringify(memoryMetadata()) } });
  assert.equal(response.status, 200);
  assert.match(response.text, /response.completed/u);
  assert.equal(state.calls.length, 1);
  assert.deepEqual(state.calls[0].body, gzipSync(Buffer.from(JSON.stringify(payload))));
  assert.equal(state.proxy.internalMemoryStatus().completed, 1);
  assert.equal(state.proxy.status().operationLedger.protectedOperations, 0);
  state.proxy.authorizeInternalMemoryRequest(permit(payload, { sequence: 2 }));
  const replay = await state.post(payload, { token: grant.connectionToken, headers: { "x-codex-turn-metadata": JSON.stringify(memoryMetadata()) } });
  assert.equal(replay.status, 409);
  assert.equal(state.calls.length, 1);
  assert.equal(state.proxy.internalMemoryStatus().pendingPermits, 0);
  assert.ok(!JSON.stringify(state.events).includes(grant.connectionToken));
});

test("worker HTTP direct paths reject hidden memory, unknown kind and wrong path before any upstream bytes", async context => {
  const state = await fixture(context);
  const payload = packet();
  const ordinary = { thread_id: "registered", turn_id: "ordinary", request_kind: "turn" };
  assert.equal((await state.post(payload, { headers: { "x-codex-turn-metadata": JSON.stringify(ordinary) } })).status, 403);
  assert.equal((await state.post(payload, { requestPath: "/v1/unrelated" })).status, 403);
  const unknown = packet();
  unknown.client_metadata["x-codex-turn-metadata"] = JSON.stringify({ request_kind: "unrecognized", thread_id: "fixture", turn_id: "fixture" });
  assert.equal((await state.post(unknown)).status, 403);
  assert.equal(state.calls.length, 0);
});

test("authorized Stage1 WebSocket has no fabricated thread and each frame needs a fresh IPC permit", async context => {
  const { internalMemoryPayloadSha256 } = await import(moduleUrl);
  const state = await fixture(context);
  const payload = packet();
  const token = crypto.randomBytes(32).toString("hex");
  state.proxy.authorizeInternalMemoryRequest(permit(payload, { token, payloadSha256: internalMemoryPayloadSha256(payload) }));
  const client = await state.connect(token);
  client.socket.send(JSON.stringify(payload));
  await until(() => client.received.some(event => event.type === "response.completed"));
  assert.equal(state.calls.length, 1);
  assert.deepEqual(state.calls[0].payload, payload);
  assert.equal(state.calls[0].headers[privateHeader], undefined);
  assert.equal(JSON.parse(state.calls[0].payload.client_metadata["x-codex-turn-metadata"]).thread_id, undefined);
  client.socket.send(JSON.stringify(packet("extract", "unauthorized-next-frame")));
  await until(() => client.received.some(event => event.type === "error"));
  assert.equal(state.calls.length, 1);
  assert.equal(state.proxy.internalMemoryStatus().completed, 1);
  assert.ok(!JSON.stringify(state.events).includes(token));
});

test("one internal consolidation WS supports sequential permits and a tool-result successor", async context => {
  const { internalMemoryPayloadSha256 } = await import(moduleUrl);
  const tool = { type: "function_call", id: "fixture-tool", call_id: "fixture-call", name: "fixture_tool", arguments: "{}" };
  const state = await fixture(context, { onPacket(entry) {
    if (state.calls.length === 1) entry.socket.send(JSON.stringify({ type: "response.output_item.done", item: tool }));
    entry.socket.send(JSON.stringify(completed(`fixture-${state.calls.length}`)));
  } });
  const token = crypto.randomBytes(32).toString("hex");
  const client = await state.connect(token);
  for (let index = 1; index <= 3; index += 1) {
    const payload = packet("consolidate", `step-${index}`);
    if (index === 2) payload.input = [{ type: "function_call_output", call_id: "fixture-call", output: "fixture-tool-result" }];
    state.proxy.authorizeInternalMemoryRequest(permit(payload, { token, sequence: index, kind: "consolidate",
      payloadSha256: internalMemoryPayloadSha256(payload) }));
    client.socket.send(JSON.stringify(payload));
    await until(() => client.received.filter(event => event.type === "response.completed").length === index);
    const summary = state.proxy.internalMemoryStatus().operationSummaries[0];
    assert.equal(summary.awaitingToolContinuation, index === 1);
    assert.equal(summary.lastResponseCompletedWithoutTools, index !== 1);
  }
  assert.equal(state.calls.length, 3);
  assert.equal(state.calls[1].payload.input[0].type, "function_call_output");
  assert.equal(state.proxy.internalMemoryStatus().completed, 3);
  assert.equal(state.proxy.status().operationLedger.protectedOperations, 0);
});

test("after-send WS disconnect retains UNKNOWN and blocks both changed-body and HTTP replay", async context => {
  const state = await fixture(context, { onPacket(entry) { entry.socket.terminate(); } });
  const payload = packet();
  const grant = permit(payload);
  state.proxy.authorizeInternalMemoryRequest(grant);
  const client = await state.connect(grant.connectionToken);
  client.socket.send(JSON.stringify(payload));
  await until(() => state.proxy.internalMemoryStatus().unknown === 1);
  assert.throws(() => state.proxy.authorizeInternalMemoryRequest(permit(packet("extract", "changed"), { token: "c".repeat(64) })), /OPERATION_UNRESOLVED/u);
  assert.equal((await state.post(payload, { token: "d".repeat(64) })).status, 403);
  assert.equal(state.calls.length, 1);
  state.proxy.revokeInternalMemoryConnection({ connectionToken: grant.connectionToken, reason: "closed" });
  assert.equal(state.proxy.internalMemoryStatus().unknown, 1);
});

test("compaction is admitted only under an existing consolidation operation", async () => {
  const { createInternalMemoryRequestAuthority } = await import(moduleUrl);
  const authority = createInternalMemoryRequestAuthority();
  const compact = packet("compaction");
  assert.throws(() => authority.authorize(permit(compact, { kind: "compaction" })), /CONSOLIDATION_REQUIRED/u);
  const consolidate = packet("consolidate");
  const grant = permit(consolidate, { kind: "consolidate" });
  authority.authorize(grant);
  assert.throws(() => authority.authorize(permit(compact, { kind: "compaction", sequence: 2 })), /CONSOLIDATION_REQUIRED/u);
  const first = authority.claim({ connectionToken: grant.connectionToken, socketId: "socket", requestPath: grant.requestPath, payload: consolidate, headers: {} });
  authority.settle(first, { kind: "completed" });
  authority.authorize(permit(compact, { kind: "compaction", sequence: 2 }));
  const second = authority.claim({ connectionToken: grant.connectionToken, socketId: "socket", requestPath: "/v1/responses/compact", payload: compact, headers: {} });
  authority.settle(second, { kind: "completed" });
  assert.equal(authority.status().completed, 2);
});

test("a candidate IPC grant plus forged provider header still cannot replace the Core body Internal marker", async context => {
  const state = await fixture(context);
  const payload = packet("consolidate");
  delete payload.client_metadata["x-openai-subagent"];
  const grant = permit(payload, { kind: "consolidate" });
  state.proxy.authorizeInternalMemoryRequest(grant);
  const result = await state.post(payload, { token: grant.connectionToken, headers: { "x-openai-subagent": "memory_consolidation" } });
  assert.equal(result.status, 403);
  assert.match(result.text, /INTERNAL_MEMORY_SUBAGENT_REQUIRED/u);
  assert.equal(state.proxy.internalMemoryStatus().sending, 0);
  assert.equal(state.calls.length, 0);
  state.proxy.revokeInternalMemoryConnection({ connectionToken: grant.connectionToken, reason: "candidate-rejected" });
  const token = "b".repeat(64);
  state.proxy.authorizeInternalMemoryRequest(permit(payload, { token, kind: "consolidate" }));
  const client = await state.connect(token, { "x-openai-subagent": "memory_consolidation" });
  client.socket.send(JSON.stringify(payload));
  await until(() => client.received.some(event => event.type === "error"));
  assert.equal(client.received[0].error.code, "INTERNAL_MEMORY_SUBAGENT_REQUIRED");
  assert.equal(state.calls.length, 0);
});

test("internal compaction supports the WS responses route and an HTTP compact successor without changing ordinary ledger", async context => {
  const state = await fixture(context, { onPacket({ socket, payload }) {
    const event = completed("fixture-ws-" + state.calls.length);
    if (JSON.parse(payload.client_metadata["x-codex-turn-metadata"]).request_kind === "compaction") {
      event.response.output = [{ type: "compaction", encrypted_content: "fixture-ws-result" }];
    }
    socket.send(JSON.stringify(event));
  }, onHttp(_request, response) {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ id: "fixture-compact", output: [{ type: "compaction", encrypted_content: "fixture" }] }));
  } });
  const grant = permit(packet("consolidate"), { kind: "consolidate" });
  state.proxy.authorizeInternalMemoryRequest(grant);
  const client = await state.connect(grant.connectionToken);
  client.socket.send(JSON.stringify(packet("consolidate")));
  await until(() => state.proxy.internalMemoryStatus().completed === 1);
  const compactWs = packet("compaction", "WS_COMPACT_FIXTURE");
  state.proxy.authorizeInternalMemoryRequest(permit(compactWs, { kind: "compaction", sequence: 2, requestPath: "/v1/responses" }));
  client.socket.send(JSON.stringify(compactWs));
  await until(() => state.proxy.internalMemoryStatus().completed === 2);
  await until(() => client.received.some(event => event.response?.output?.[0]?.encrypted_content === "fixture-ws-result"));
  const compactHttp = packet("compaction", "HTTP_COMPACT_FIXTURE");
  compactHttp.stream = false;
  const token = "f".repeat(64);
  state.proxy.authorizeInternalMemoryRequest(permit(compactHttp, { kind: "compaction", token }));
  const result = await state.post(compactHttp, { token, requestPath: "/v1/responses/compact" });
  assert.equal(result.status, 200);
  assert.equal(state.proxy.internalMemoryStatus().completed, 3);
  assert.equal(state.proxy.status().operationLedger.protectedOperations, 0);
  assert.equal(state.calls.length, 3);
});

test("failed durable authorization is synchronous and never acknowledges or sends upstream", async context => {
  const statePath = temporaryState(context);
  const blocker = path.join(path.dirname(statePath), "not-a-directory");
  fs.writeFileSync(blocker, "fixture", "utf8");
  const state = await fixture(context, { statePath: path.join(blocker, "ledger.json") });
  assert.throws(() => state.proxy.authorizeInternalMemoryRequest(permit(packet())), /STATE_UNAVAILABLE/u);
  assert.equal(state.proxy.internalMemoryStatus().blocked, true);
  assert.equal((await state.post(packet(), { token: "a".repeat(64) })).status, 503);
  assert.equal(state.calls.length, 0);
});

test("one authenticated Stage1 socket can start a second separately authorized extraction without inventing a shared thread", async context => {
  const state = await fixture(context);
  const first = packet();
  const grant = permit(first);
  state.proxy.authorizeInternalMemoryRequest(grant);
  const client = await state.connect(grant.connectionToken);
  client.socket.send(JSON.stringify(first));
  await until(() => state.proxy.internalMemoryStatus().completed === 1);
  const second = packet("extract", "ANOTHER_DETACHED_EXTRACTION");
  const metadata = { ...memoryMetadata(), turn_id: "another-extract-turn" };
  second.client_metadata["x-codex-turn-metadata"] = JSON.stringify(metadata);
  state.proxy.authorizeInternalMemoryRequest(permit(second, { operationId: "another-extract-operation", sequence: 2,
    nativeTurnId: metadata.turn_id, metadata }));
  client.socket.send(JSON.stringify(second));
  await until(() => state.proxy.internalMemoryStatus().completed === 2);
  assert.equal(state.calls.length, 2);
  for (const call of state.calls) assert.equal(JSON.parse(call.payload.client_metadata["x-codex-turn-metadata"]).thread_id, undefined);
});

test("HTTP after-send disconnect preserves UNKNOWN and cannot be replayed with a new connection token", async context => {
  const state = await fixture(context, { onHttp(_request, response) { response.destroy(); } });
  const payload = packet();
  const grant = permit(payload);
  state.proxy.authorizeInternalMemoryRequest(grant);
  const result = await state.post(payload, { token: grant.connectionToken });
  assert.equal(result.status, 400);
  assert.match(result.text, /结果还无法确认.*停止自动重试/u);
  assert.doesNotMatch(result.text, /reconnect|INTERNAL_MEMORY_|127\.0\.0\.1/u);
  assert.equal(state.proxy.internalMemoryStatus().unknown, 1);
  assert.throws(() => state.proxy.authorizeInternalMemoryRequest(permit(payload, { token: "b".repeat(64) })), /OPERATION_UNRESOLVED/u);
  assert.equal(state.calls.length, 1);
});

test("explicit HTTP rejection allows a new one-use permission, and the successful body then stays completed", async context => {
  const state = await fixture(context, { onHttp(_request, response) {
    if (state.calls.length === 1) {
      response.writeHead(401, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { code: "invalid_api_key", message: "fixture-only rejection" } }));
    } else { response.writeHead(200, { "content-type": "text/event-stream" }); response.end(frame(completed("http-retry-fixture"))); }
  } });
  const payload = packet();
  const grant = permit(payload);
  state.proxy.authorizeInternalMemoryRequest(grant);
  await state.post(payload, { token: grant.connectionToken });
  assert.equal(state.proxy.internalMemoryStatus().retryable, 1);
  state.proxy.authorizeInternalMemoryRequest(permit(payload, { sequence: 2 }));
  assert.equal((await state.post(payload, { token: grant.connectionToken })).status, 200);
  assert.equal(state.proxy.internalMemoryStatus().completed, 1);
  assert.equal(state.calls.length, 2);
});

test("an unsent 426 WS failure continues the same operation over separately authorized HTTP exactly once", async context => {
  const state = await fixture(context, { rejectWebsocket: true });
  const payload = packet();
  const grant = permit(payload);
  state.proxy.authorizeInternalMemoryRequest(grant);
  const client = await state.connect(grant.connectionToken);
  context.after(() => context.diagnostic(JSON.stringify({ case: "unsent-426-terminal-evidence",
    terminalEvents: client.received.filter(event => ["error", "response.completed", "response.failed"].includes(event.type))
      .map(event => ({ type: event.type, code: event.error?.code ?? event.response?.error?.code ?? null,
        responseStatus: event.response?.status ?? null })),
    memory: state.proxy.internalMemoryStatus(), generatedBeforeHttp: state.calls.length })));
  client.socket.send(JSON.stringify(payload));
  await until(() => client.received.some(event => event.type === "error"));
  context.diagnostic(JSON.stringify({ case: "unsent-426", retryable: state.proxy.internalMemoryStatus().retryable,
    unknown: state.proxy.internalMemoryStatus().unknown, generatedBeforeHttp: state.calls.length }));
  assert.equal(state.proxy.internalMemoryStatus().retryable, 1);
  const token = "b".repeat(64);
  state.proxy.authorizeInternalMemoryRequest(permit(payload, { token }));
  const httpPayload = structuredClone(payload);
  delete httpPayload.type;
  assert.equal((await state.post(httpPayload, { token })).status, 200);
  assert.equal(state.calls.length, 1);
  assert.equal(state.proxy.internalMemoryStatus().completed, 1);
});

test("post-authorization thread binding failure releases budget and marks definitely-unsent work retryable", async context => {
  const state = await fixture(context);
  const payload = packet("consolidate");
  const grant = permit(payload, { kind: "consolidate" });
  state.proxy.authorizeInternalMemoryRequest(grant);
  const client = await state.connect(grant.connectionToken);
  client.socket.send(JSON.stringify(payload));
  await until(() => state.proxy.internalMemoryStatus().completed === 1);
  const next = packet("consolidate", "OTHER_INTERNAL_THREAD");
  const metadata = { ...memoryMetadata("consolidate"), thread_id: "another-internal-thread" };
  next.client_metadata.thread_id = metadata.thread_id;
  next.client_metadata["x-codex-turn-metadata"] = JSON.stringify(metadata);
  state.proxy.authorizeInternalMemoryRequest(permit(next, { kind: "consolidate", operationId: "other-internal-operation", sequence: 2,
    nativeThreadId: metadata.thread_id, metadata }));
  client.socket.send(JSON.stringify(next));
  await until(() => client.received.some(event => event.type === "error"));
  assert.equal(client.received.at(-1).error.code, "NATIVE_WS_THREAD_MISMATCH");
  assert.equal(state.proxy.internalMemoryStatus().retryable, 1);
  assert.equal(state.proxy.status().requestBuffer.usedBytes, 0);
  assert.equal(state.calls.length, 1);
});

test("opaque ordinary POST passthrough retains its bytes while internal JSON on that path still requires authorization", async context => {
  const state = await fixture(context);
  const body = Buffer.from("ordinary-binary-fixture\0\u00ff", "latin1");
  const response = await fetch(state.url + "/fixture/opaque", { method: "POST", headers: { "content-type": "application/octet-stream" }, body });
  assert.equal(response.status, 200);
  await response.text();
  assert.equal(state.calls.length, 1);
  assert.deepEqual(state.calls[0].body, body);
  assert.equal((await state.post(packet(), { requestPath: "/fixture/opaque" })).status, 403);
  assert.equal(state.calls.length, 1);
});

for (const protocol of ["http", "ws"]) {
  test(`${protocol} terminal-only tool output keeps the worker pin until a later tool-free completed response`, async context => {
    const terminal = index => ({ ...completed(`terminal-only-${index}`), response: { ...completed(`terminal-only-${index}`).response,
      output: index === 1 ? [{ type: "function_call", id: "fixture-only-tool", call_id: "fixture-call", name: "fixture", arguments: "{}" }] : [] } });
    const state = await fixture(context, { onHttp(_request, response) {
      response.writeHead(200, { "content-type": "text/event-stream" }); response.end(frame(terminal(state.calls.length)));
    }, onPacket(entry) { entry.socket.send(JSON.stringify(terminal(state.calls.length))); } });
    const token = "a".repeat(64);
    const client = protocol === "ws" ? await state.connect(token) : null;
    for (let sequence = 1; sequence <= 2; sequence += 1) {
      const payload = packet("consolidate", `terminal-only-step-${sequence}`);
      state.proxy.authorizeInternalMemoryRequest(permit(payload, { kind: "consolidate", token, sequence }));
      if (client) {
        client.socket.send(JSON.stringify(payload));
        await until(() => client.received.filter(event => event.type === "response.completed").length === sequence);
      } else assert.equal((await state.post(payload, { token })).status, 200);
      const summary = state.proxy.internalMemoryStatus().operationSummaries[0];
      assert.equal(summary.awaitingToolContinuation, sequence === 1);
      assert.equal(summary.lastResponseCompletedWithoutTools, sequence === 2);
      assert.equal(summary.pendingPermits + summary.sending + summary.unknown, 0);
    }
  });
}

test("candidate reclamation supports 300 revocations and rejects late token claims and IPC replay", async () => {
  const { createInternalMemoryRequestAuthority } = await import(moduleUrl);
  const authority = createInternalMemoryRequestAuthority();
  const payload = packet();
  const retired = [];
  for (let index = 0; index < 300; index += 1) {
    const grant = permit(payload, { token: crypto.randomBytes(32).toString("hex") });
    authority.authorize(grant);
    const result = authority.revoke({ connectionToken: grant.connectionToken });
    assert.deepEqual(result.reclaimedOperationIds, [grant.operationId]);
    assert.equal(result.reclaimedConnection, true);
    retired.push(grant);
  }
  assert.equal(authority.status().operations, 0);
  assert.equal(authority.status().steps, 0);
  for (const grant of retired) {
    assert.throws(() => authority.claim({ connectionToken: grant.connectionToken, socketId: "late-fixture", requestPath: grant.requestPath, payload, headers: {} }), /AUTHORIZATION_REQUIRED/u);
    assert.throws(() => authority.authorize(grant), /CONNECTION_REVOKED/u);
  }
  const retry = permit(payload, { token: crypto.randomBytes(32).toString("hex") });
  authority.authorize(retry);
  const context = authority.claim({ connectionToken: retry.connectionToken, socketId: "retry-fixture", requestPath: retry.requestPath, payload, headers: {} });
  authority.settle(context, { kind: "completed" });
  assert.equal(authority.status().completed, 1);
  authority.close();
});

test("candidate reclamation preserves another connection's concurrent permit", async () => {
  const { createInternalMemoryRequestAuthority } = await import(moduleUrl);
  const authority = createInternalMemoryRequestAuthority();
  const first = permit(packet());
  const second = permit(packet(), { token: "b".repeat(64) });
  authority.authorize(first);
  authority.authorize(second);
  assert.deepEqual(authority.revoke({ connectionToken: first.connectionToken }).reclaimedOperationIds, []);
  assert.equal(authority.status().operations, 1);
  assert.equal(authority.status().pendingPermits, 1);
  const context = authority.claim({ connectionToken: second.connectionToken, socketId: "concurrent-fixture", requestPath: second.requestPath, payload: packet(), headers: {} });
  assert.deepEqual(authority.revoke({ connectionToken: second.connectionToken }).reclaimedOperationIds, []);
  assert.equal(authority.status().sending, 1);
  authority.settle(context, { kind: "failed", requestStarted: true });
  assert.equal(authority.status().unknown, 1);
  authority.close();
});

for (const outcome of ["sending", "unknown", "completed", "retryable"]) {
  test(`candidate reclamation retains ${outcome} execution and replay protection`, async () => {
    const { createInternalMemoryRequestAuthority } = await import(moduleUrl);
    const authority = createInternalMemoryRequestAuthority();
    const grant = permit(packet());
    authority.authorize(grant);
    const context = authority.claim({ connectionToken: grant.connectionToken, socketId: "protected-fixture", requestPath: grant.requestPath, payload: packet(), headers: {} });
    if (outcome !== "sending") authority.settle(context, outcome === "completed" ? { kind: "completed" }
      : { kind: "failed", requestStarted: outcome !== "retryable" });
    assert.deepEqual(authority.revoke({ connectionToken: grant.connectionToken }).reclaimedOperationIds, []);
    assert.equal(authority.status().operations, 1);
    assert.equal(authority.status()[outcome], 1);
    const next = permit(packet(), { token: "f".repeat(64) });
    if (["sending", "unknown"].includes(outcome)) assert.throws(() => authority.authorize(next), /OPERATION_UNRESOLVED/u);
    if (outcome === "completed") {
      authority.authorize(next);
      assert.throws(() => authority.claim({ connectionToken: next.connectionToken, socketId: "replay-fixture", requestPath: next.requestPath, payload: packet(), headers: {} }), /REPLAY/u);
    }
    authority.close();
  });
}

test("candidate reclamation persists only revocation hashes and keeps late IPC tokens rejected after reload", async context => {
  const { createInternalMemoryRequestAuthority } = await import(moduleUrl);
  const statePath = temporaryState(context);
  const authority = createInternalMemoryRequestAuthority({ statePath });
  const grant = permit(packet());
  authority.authorize(grant);
  authority.revoke({ connectionToken: grant.connectionToken });
  const restored = createInternalMemoryRequestAuthority({ statePath });
  assert.equal(restored.status().operations, 0);
  assert.throws(() => restored.authorize(grant), /CONNECTION_REVOKED/u);
  assert.ok(!fs.readFileSync(statePath, "utf8").includes(grant.connectionToken));
  authority.close();
  restored.close();
});

test("protected prewarm accepts only the exact captured Core shape", () => {
  const original = protectedPrewarm();
  assert.equal(classifyInternalMemoryPrewarmRequest(original).kind, "prewarm");
  for (const change of [payload => { delete payload.generate; }, payload => { delete payload.input; },
    payload => { delete payload.client_metadata["x-openai-subagent"]; }, payload => { payload.client_metadata.turn_id = "not-prewarm"; },
    payload => { payload.input = [{ role: "user", content: "not empty" }]; },
    payload => { payload.client_metadata["x-codex-turn-metadata"] = JSON.stringify({ request_kind: "turn", thread_source: "memory_consolidation" }); },
    payload => { payload.client_metadata["x-codex-turn-metadata"] = JSON.stringify({ request_kind: "prewarm" }); },
    payload => { payload.client_metadata["x-codex-turn-metadata"] = JSON.stringify({ request_kind: "prewarm", turn_id: "turn", thread_source: "memory_consolidation" }); }]) {
    const payload = structuredClone(original);
    change(payload);
    assert.equal(classifyInternalMemoryPrewarmRequest(payload), null);
  }
});

test("protected prewarm requires registration, binds one socket and cannot mint generation authority", () => {
  const authority = createInternalMemoryRequestAuthority();
  const payload = protectedPrewarm();
  const token = crypto.randomBytes(32).toString("hex");
  const claim = (socketId = "prepared-worker-socket", body = payload) => authority.claimPrewarm({ connectionToken: token, socketId, requestPath: "/v1/responses", payload: body });
  assert.throws(() => claim(), /AUTHORIZATION_REQUIRED/u);
  assert.deepEqual(authority.prepareConnection(prewarmRegistration(payload, token)), { prepared: true });
  assert.deepEqual(authority.prepareConnection(prewarmRegistration(payload, token)), { prepared: true });
  assert.equal(authority.status().operations, 0);
  assert.equal(authority.status().pendingPermits, 0);
  assert.throws(() => claim("prepared-worker-socket", { ...payload, model: "tampered-model" }), /PREWARM_MISMATCH/u);
  assert.equal(claim().prewarm, true);
  assert.throws(() => claim("different-worker-socket"), /CONNECTION_MISMATCH/u);
  assert.throws(() => claim(), /PREWARM_REPLAY/u);
  assert.throws(() => authority.claim({ connectionToken: token, socketId: "prepared-worker-socket", requestPath: "/v1/responses", payload: packet("consolidate"), headers: {} }), /AUTHORIZATION_REQUIRED/u);
  const formal = packet("consolidate");
  authority.authorize(permit(formal, { token, kind: "consolidate", payloadSha256: internalMemoryPayloadSha256(formal) }));
  const context = authority.claim({ connectionToken: token, socketId: "prepared-worker-socket", requestPath: "/v1/responses", payload: formal, headers: {} });
  authority.revoke({ connectionToken: token });
  assert.equal(authority.status().sending, 1);
  authority.settle(context, { kind: "failed", requestStarted: true });
  assert.equal(authority.status().unknown, 1);
  authority.close();
});

test("protected prewarm returns capacity after 300 registered and prewarmed connections are retired", () => {
  const authority = createInternalMemoryRequestAuthority();
  const payload = protectedPrewarm();
  const retired = [];
  for (let index = 0; index < 300; index += 1) {
    const token = crypto.randomBytes(32).toString("hex");
    authority.prepareConnection(prewarmRegistration(payload, token));
    if (index % 2 === 0) authority.claimPrewarm({ connectionToken: token, socketId: `prepared-${index}`, requestPath: "/v1/responses", payload });
    assert.equal(authority.revoke({ connectionToken: token }).reclaimedConnection, true);
    retired.push(token);
  }
  assert.equal(authority.status().connections, 0);
  assert.equal(authority.status().operations, 0);
  assert.equal(authority.status().pendingPermits, 0);
  for (const token of retired) {
    assert.throws(() => authority.claimPrewarm({ connectionToken: token, socketId: "late-prewarm", requestPath: "/v1/responses", payload }), /AUTHORIZATION_REQUIRED/u);
    assert.throws(() => authority.prepareConnection(prewarmRegistration(payload, token)), /CONNECTION_REVOKED/u);
  }
  authority.prepareConnection(prewarmRegistration(payload, crypto.randomBytes(32).toString("hex")));
  assert.equal(authority.status().connections, 1);
  authority.close();
});

test("protected prewarm worker accepts registered empty prewarm then real consolidation on one socket", async context => {
  const state = await fixture(context);
  const warm = protectedPrewarm();
  const token = crypto.randomBytes(32).toString("hex");
  assert.equal(typeof state.proxy.prepareInternalMemoryConnection, "function");
  state.proxy.prepareInternalMemoryConnection(prewarmRegistration(warm, token));
  const client = await state.connect(token);
  client.socket.send(JSON.stringify(warm));
  try {
    await until(() => state.calls.length === 1 && client.received.some(event => event.type === "response.completed"));
  } catch (error) {
    context.diagnostic(JSON.stringify({ calls: state.calls.map(entry => ({ protocol: entry.protocol, generate: entry.payload?.generate,
      metadata: entry.payload?.client_metadata })), received: client.received,
      events: state.events.slice(-8).map(event => ({ type: event.type, code: event.code, reason: event.reason })) }));
    throw error;
  }
  assert.equal(state.proxy.internalMemoryStatus().operations, 0);
  const formal = packet("consolidate");
  state.proxy.authorizeInternalMemoryRequest(permit(formal, { token, kind: "consolidate", payloadSha256: internalMemoryPayloadSha256(formal) }));
  client.socket.send(JSON.stringify(formal));
  await until(() => client.received.filter(event => event.type === "response.completed").length === 2);
  assert.equal(state.calls.length, 2);
  assert.equal(state.calls[0].payload.generate, false);
  assert.equal(state.calls[1].payload.client_metadata["x-openai-subagent"], "memory_consolidation");
  assert.equal(state.calls[0].socket, state.calls[1].socket);
  assert.equal(state.proxy.internalMemoryStatus().completed, 1);
});

test("protected prewarm worker rejects a random unregistered token before zero upstream packets", async context => {
  const state = await fixture(context);
  const client = await state.connect(crypto.randomBytes(32).toString("hex"));
  client.socket.send(JSON.stringify(protectedPrewarm()));
  await until(() => state.calls.length > 0 || client.received.some(event => event.type === "error") || client.socket.readyState === WebSocket.CLOSED);
  assert.equal(state.calls.length, 0);
  assert.equal(state.proxy.internalMemoryStatus().operations, 0);
});

test("protected prewarm worker rejects a registered token with a changed payload before upstream", async context => {
  const state = await fixture(context);
  const warm = protectedPrewarm();
  const token = crypto.randomBytes(32).toString("hex");
  state.proxy.prepareInternalMemoryConnection(prewarmRegistration(warm, token));
  const client = await state.connect(token);
  client.socket.send(JSON.stringify({ ...warm, model: "changed-model" }));
  await until(() => state.calls.length > 0 || client.received.some(event => event.type === "error"));
  assert.equal(state.calls.length, 0);
  assert.equal(state.proxy.internalMemoryStatus().operations, 0);
});

test("candidate reclamation duplicate close proof never removes a recreated operation", () => {
  const authority = createInternalMemoryRequestAuthority();
  const first = permit(packet());
  authority.authorize(first);
  assert.deepEqual(authority.revoke({ connectionToken: first.connectionToken }).reclaimedOperationIds, [first.operationId]);
  assert.deepEqual(authority.revoke({ connectionToken: first.connectionToken }).reclaimedOperationIds, [first.operationId]);
  authority.authorize(permit(packet(), { token: "e".repeat(64) }));
  assert.deepEqual(authority.revoke({ connectionToken: first.connectionToken }).reclaimedOperationIds, []);
  assert.equal(authority.status().pendingPermits, 1);
  authority.close();
});
