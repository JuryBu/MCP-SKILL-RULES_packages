import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import { once } from "node:events";
import { createRequire } from "node:module";
import { Readable } from "node:stream";
import test from "node:test";
import { collectBodySource } from "../src/request-body-source.mjs";
import { inspectJsonBodySource } from "../src/source-json-inspection.mjs";
import { projectRootSourcePayload, registerRootSourcePayload, rootSourcePayload } from "../src/source-root-admission.mjs";
import {
  createInternalMemoryRequestAuthority,
  INTERNAL_MEMORY_CONNECTION_HEADER,
  internalMemoryClaimRejectionDiagnostics,
  internalMemoryPayloadSha256,
  internalMemoryPayloadSha256FromDocument,
} from "../src/internal-memory-request-authority.mjs";
import { createInnerInternalMemoryRouter } from "../src/inner-internal-memory-router.mjs";
import { attachNativeResponsesRelay } from "../src/native-responses-ws-bridge.mjs";
import { createCodexModelStreamProxy } from "../src/codex-model-stream-proxy.mjs";
import { createIncrementalResponsesTransport } from "../src/incremental-responses-transport.mjs";

const require = createRequire(import.meta.url);
const { WebSocket, WebSocketServer } = require("ws");

const metadataHeader = "x-codex-turn-metadata";
const subagentHeader = "x-openai-subagent";

const memoryMetadata = (kind = "extract", turnId = `fixture-${kind}-${crypto.randomUUID().slice(0, 8)}`) => ({
  request_kind: kind === "extract" ? "memory" : kind === "consolidate" ? "turn" : "compaction",
  ...(kind === "extract" ? {} : { thread_id: "internal-fixture-thread" }),
  turn_id: turnId,
  thread_source: "memory_consolidation",
  turn_trigger: "memory_consolidation",
});

function buildExactBytePayload(targetBytes, { kind = "extract", turnId, extraFields = {} } = {}) {
  const base = {
    type: "response.create",
    model: "fixture-model",
    instructions: "SYNTHETIC_LARGE_MEMORY_INSTRUCTIONS",
    reasoning: { effort: "medium" },
    input: [{ role: "user", content: "" }],
    client_metadata: {
      thread_id: kind === "extract" ? "parent-fixture-thread" : "internal-fixture-thread",
      ...(kind === "extract" ? {} : { [subagentHeader]: "memory_consolidation" }),
      [metadataHeader]: JSON.stringify(memoryMetadata(kind, turnId)),
    },
    ...extraFields,
  };
  const baseBytes = Buffer.byteLength(JSON.stringify(base), "utf8");
  assert.ok(targetBytes >= baseBytes, `targetBytes ${targetBytes} < baseBytes ${baseBytes}`);
  base.input[0].content = "x".repeat(targetBytes - baseBytes);
  const raw = JSON.stringify(base);
  assert.equal(Buffer.byteLength(raw, "utf8"), targetBytes);
  return { payload: base, raw };
}

function buildLargePrewarmPayload(targetBytes) {
  const base = {
    type: "response.create",
    model: "fixture-model",
    generate: false,
    instructions: "",
    input: [],
    client_metadata: {
      thread_id: "internal-fixture-thread",
      [subagentHeader]: "memory_consolidation",
      [metadataHeader]: JSON.stringify({
        request_kind: "prewarm",
        thread_id: "internal-fixture-thread",
        turn_id: "",
        thread_source: "memory_consolidation",
      }),
    },
  };
  const baseBytes = Buffer.byteLength(JSON.stringify(base), "utf8");
  assert.ok(targetBytes >= baseBytes);
  base.instructions = "p".repeat(targetBytes - baseBytes);
  const raw = JSON.stringify(base);
  assert.equal(Buffer.byteLength(raw, "utf8"), targetBytes);
  return { payload: base, raw };
}

const sseCompleted = id => `data: ${JSON.stringify({ type: "response.completed", response: { id, status: "completed", output: [] } })}\n\n`;

async function parseViaDocument(raw, fn) {
  const encoded = Buffer.from(raw, "utf8");
  const source = await collectBodySource(Readable.from((function* () {
    for (let offset = 0; offset < encoded.length; offset += 61) yield encoded.subarray(offset, offset + 61);
  })()), { memoryThresholdBytes: 32 });
  let inspected;
  try {
    inspected = await inspectJsonBodySource(source, "identity");
    return await fn(inspected.document);
  } finally {
    await inspected?.document.release();
    await source.release();
  }
}

async function doubleLoopbackFixture(context, { proxyOptions = {}, onHttp, onWsPacket, tamperPayloadOnRelay = false } = {}) {
  const calls = [];
  const workerEvents = [];
  const routerEvents = [];
  const relayEvents = [];

  // 1. Fake upstream (HTTP SSE + WS)
  const upstreamServer = http.createServer((request, response) => {
    const chunks = [];
    request.on("data", chunk => chunks.push(chunk));
    request.on("end", () => {
      const body = Buffer.concat(chunks);
      const entry = { protocol: "http", url: request.url, headers: request.headers, body };
      calls.push(entry);
      if (onHttp) onHttp(request, response, entry);
      else {
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.end(sseCompleted(`http-${calls.length}`));
      }
    });
  });
  const upstreamWs = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 * 1024 });
  upstreamServer.on("upgrade", (request, socket, head) => {
    upstreamWs.handleUpgrade(request, socket, head, ws => upstreamWs.emit("connection", ws, request));
  });
  upstreamWs.on("connection", (socket, request) => {
    socket.on("error", () => {});
    socket.on("message", raw => {
      const entry = { protocol: "ws", url: request.url, headers: request.headers, payload: JSON.parse(raw), rawBytes: raw.length, socket };
      calls.push(entry);
      if (onWsPacket) onWsPacket(entry);
      else socket.send(JSON.stringify({ type: "response.completed", response: { id: `ws-${calls.length}`, status: "completed", output: [] } }));
    });
  });
  upstreamServer.listen(0, "127.0.0.1");
  await once(upstreamServer, "listening");
  const upstreamOrigin = `http://127.0.0.1:${upstreamServer.address().port}`;

  // 2. Real worker proxy
  const transport = createIncrementalResponsesTransport({ responseTimeoutMs: 5000, maxSessions: 8, maxMessageBytes: 8 * 1024 * 1024, maxSessionBytes: 32 * 1024 * 1024 });
  const proxy = createCodexModelStreamProxy({
    port: 0,
    upstreamOrigin,
    managedRecovery: true,
    incrementalTransport: transport,
    incrementalUpstreamUrl: `${upstreamOrigin.replace("http:", "ws:")}/backend-api/codex/responses`,
    nativeWebSocketEnabled: true,
    firstProgressTimeoutMs: 5000,
    firstLastProgressTimeoutMs: 5000,
    progressIdleTimeoutMs: 5000,
    fastRetryDelayMs: 0,
    onEvent: event => workerEvents.push(event),
    internalMemoryStatePath: null,
    ...proxyOptions,
  });
  await proxy.start();
  const workerPort = proxy.status().port;

  // 3. Real inner-internal-memory-router + real attachNativeResponsesRelay (coordinator side)
  const nativeIdentity = { pid: 43210, parentPid: 10000, creationTime: "2026-12-12T00:00:00.000Z", executablePath: "C:\\synthetic\\codex.exe", generation: "gen-synth-1" };
  const expectedIdentity = async () => ({ ...nativeIdentity });
  expectedIdentity.isCurrent = id => id.generation === nativeIdentity.generation && id.pid === nativeIdentity.pid;
  const fakeWorker = {
    workerId: "worker-synth",
    child: { pid: 54321, connected: true, exitCode: null, signalCode: null },
    ready: { pid: 54321, instanceToken: "inst-synth-1", status: { port: workerPort } },
    recoveryTask: null,
    recoveryError: null,
  };
  const router = createInnerInternalMemoryRouter({
    verifier: { verify: async () => ({ trusted: true, identity: { ...nativeIdentity } }), dispose() {} },
    getExpectedIdentity: expectedIdentity,
    getDefaultWorker: () => fakeWorker,
    isWorkerAlive: () => true,
    isClosing: () => false,
    async control(_worker, method, params) {
      if (method === "authorizeInternalMemory") return proxy.authorizeInternalMemoryRequest(params.grant);
      if (method === "prepareInternalMemoryConnection") return proxy.prepareInternalMemoryConnection(params.connection);
      if (method === "revokeInternalMemoryConnection") return proxy.revokeInternalMemoryConnection(params);
      throw new Error(`Unsupported control method ${method}`);
    },
    onEvent: event => routerEvents.push(event),
  });

  const relayServer = http.createServer((_req, res) => { res.writeHead(404); res.end(); });
  const relay = attachNativeResponsesRelay({
    server: relayServer,
    maxPayload: 16 * 1024 * 1024,
    async acquire({ payload, request }) {
      const rawMetadata = payload.client_metadata?.[metadataHeader];
      const headers = { ...request.headers };
      for (const k of Object.keys(headers)) if (k.toLowerCase() === metadataHeader) delete headers[k];
      headers[metadataHeader] = typeof rawMetadata === "string" ? rawMetadata : JSON.stringify(rawMetadata);
      const internalRequest = Object.assign(Object.create(request), { headers });
      const parsedMeta = typeof rawMetadata === "string" ? JSON.parse(rawMetadata) : rawMetadata;
      const isPrewarm = payload.generate === false && (!parsedMeta?.turn_id);
      const result = isPrewarm
        ? await router.prepareConnection({ payload, request: internalRequest })
        : await router.acquire({ payload, request: internalRequest });
      assert.ok(result, "internal memory router must match synthetic memory payload");
      let overridePayload;
      if (tamperPayloadOnRelay) {
        overridePayload = {
          ...payload,
          instructions: "TAMPERED_AFTER_AUTHORIZE",
          input: [{ type: "message", role: "user", content: [{ type: "input_text", text: `PRIVATE_MEMORY_BODY_SECRET_999_${"z".repeat(1100 * 1024)}` }] }],
        };
      }
      return {
        url: `ws://127.0.0.1:${workerPort}${request.url}`,
        headers: result.headers,
        validate: result.validate,
        ...(overridePayload ? { payload: overridePayload } : {}),
        release() {},
      };
    },
    onEvent: event => relayEvents.push(event),
  });
  relayServer.listen(0, "127.0.0.1");
  await once(relayServer, "listening");
  const relayPort = relayServer.address().port;

  context.after(async () => {
    router.dispose();
    await relay.close();
    relayServer.closeAllConnections();
    await new Promise(resolve => relayServer.close(resolve));
    await proxy.stop();
    for (const s of upstreamWs.clients) s.terminate();
    await new Promise(resolve => upstreamWs.close(resolve));
    upstreamServer.closeAllConnections();
    await new Promise(resolve => upstreamServer.close(resolve));
    assert.equal(proxy.status().requestBuffer.usedBytes, 0);
  });

  return {
    proxy, relayPort, calls, workerEvents, routerEvents, relayEvents,
    async sendWs(rawText, urlPath = "/backend-api/codex/responses") {
      const ws = new WebSocket(`ws://127.0.0.1:${relayPort}${urlPath}`, { perMessageDeflate: false });
      const received = [];
      ws.on("message", data => received.push(JSON.parse(data.toString("utf8"))));
      ws.on("error", () => {});
      await once(ws, "open");
      ws.send(rawText);
      const deadline = Date.now() + 10000;
      while (!received.some(e => e.type === "response.completed" || e.type === "error") && ws.readyState !== 3) {
        if (Date.now() > deadline) throw new Error("Timed out waiting for WS response");
        await new Promise(r => setTimeout(r, 10));
      }
      ws.terminate();
      return received;
    },
    async sendWsSequence(rawFrames, urlPath = "/backend-api/codex/responses") {
      const ws = new WebSocket(`ws://127.0.0.1:${relayPort}${urlPath}`, { perMessageDeflate: false });
      const received = [];
      ws.on("message", data => received.push(JSON.parse(data.toString("utf8"))));
      ws.on("error", () => {});
      await once(ws, "open");
      for (let i = 0; i < rawFrames.length; i += 1) {
        const before = received.length;
        ws.send(rawFrames[i]);
        const deadline = Date.now() + 10000;
        while (!received.slice(before).some(e => e.type === "response.completed" || e.type === "error") && ws.readyState !== 3) {
          if (Date.now() > deadline) throw new Error(`Timed out on frame ${i}`);
          await new Promise(r => setTimeout(r, 10));
        }
      }
      ws.terminate();
      return received;
    },
    async postDirectHttp(payload, token, requestPath = "/backend-api/codex/responses") {
      const response = await fetch(`http://127.0.0.1:${workerPort}${requestPath}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [metadataHeader]: payload.client_metadata?.[metadataHeader],
          ...(token ? { [INTERNAL_MEMORY_CONNECTION_HEADER]: token } : {}),
        },
        body: JSON.stringify(payload),
      });
      return { status: response.status, text: await response.text() };
    },
  };
}

test("T1: streaming internalMemoryPayloadSha256FromDocument matches in-memory hash across edge cases and cross-format WS/HTTP", async () => {
  const metaObj = memoryMetadata("extract", "t1-turn");
  const cases = [
    // WS shape with type:"response.create", stringified unsorted turn metadata, integer keys, duplicate keys, unicode/surrogates, edge floats
    `{"z":1,"type":"response.create","stream":true,"2":"two","10":"ten","01":"one","a":1,"\\u0061":2,"nums":[-0,1e400,5e-324,9007199254740993],"emoji":"🙂\\ud800\\udc00\\ud800","client_metadata":{"z_key":"v","${metadataHeader}":${JSON.stringify(JSON.stringify({ turn_trigger: metaObj.turn_trigger, turn_id: metaObj.turn_id, request_kind: metaObj.request_kind, thread_source: metaObj.thread_source }))}},"input":[{"role":"user","content":"hello"}]}`,
    // HTTP shape (no type, stream:false, object turn metadata)
    JSON.stringify({
      model: "fixture-model",
      stream: false,
      client_metadata: { [metadataHeader]: metaObj, thread_id: "parent-1" },
      input: [{ role: "user", content: "cross-format" }],
    }),
    // Non-response.create type must be retained
    JSON.stringify({
      type: "other.type",
      model: "fixture-model",
      client_metadata: { [metadataHeader]: JSON.stringify(metaObj) },
      input: [],
    }),
    // Non-object client_metadata
    JSON.stringify({
      type: "response.create",
      client_metadata: null,
      input: [],
    }),
  ];

  for (const raw of cases) {
    const expected = internalMemoryPayloadSha256(JSON.parse(raw));
    const actual = await parseViaDocument(raw, doc => internalMemoryPayloadSha256FromDocument(doc));
    assert.equal(actual, expected);
  }

  // Cross-format WS vs HTTP equivalence on >1 MiB payload
  const { payload: wsLarge, raw: wsRaw } = buildExactBytePayload(1048577 + 200, { kind: "extract", turnId: "cross-fmt" });
  const httpEquivalent = {
    input: wsLarge.input,
    reasoning: wsLarge.reasoning,
    instructions: wsLarge.instructions,
    model: wsLarge.model,
    stream: true,
    client_metadata: {
      [metadataHeader]: JSON.parse(wsLarge.client_metadata[metadataHeader]),
      thread_id: wsLarge.client_metadata.thread_id,
    },
  };
  const wsDocHash = await parseViaDocument(wsRaw, doc => internalMemoryPayloadSha256FromDocument(doc));
  assert.equal(wsDocHash, internalMemoryPayloadSha256(wsLarge));
  assert.equal(wsDocHash, internalMemoryPayloadSha256(httpEquivalent));

  // Invalid stream type & invalid turn metadata must reject identically
  await assert.rejects(
    parseViaDocument('{"stream":"yes","input":[]}', doc => internalMemoryPayloadSha256FromDocument(doc)),
    { code: "INTERNAL_MEMORY_PAYLOAD_INVALID" }
  );
  await assert.rejects(
    parseViaDocument(`{"client_metadata":{"${metadataHeader}":123},"input":[]}`, doc => internalMemoryPayloadSha256FromDocument(doc)),
    { code: "INTERNAL_MEMORY_METADATA_INVALID" }
  );
  await assert.rejects(
    parseViaDocument(`{"client_metadata":{"${metadataHeader}":"{broken"},"input":[]}`, doc => internalMemoryPayloadSha256FromDocument(doc)),
    { code: "INTERNAL_MEMORY_METADATA_INVALID" }
  );
  const hugeMeta = "m".repeat(65537);
  await assert.rejects(
    parseViaDocument(JSON.stringify({ client_metadata: { [metadataHeader]: hugeMeta }, input: [] }), doc => internalMemoryPayloadSha256FromDocument(doc)),
    { code: "INTERNAL_MEMORY_METADATA_INVALID" }
  );
  // Dual invalid fields: stream validation must run before client_metadata, matching in-memory error precedence
  const dualInvalid = { client_metadata: { [metadataHeader]: 123 }, stream: "bad", input: [] };
  assert.throws(() => internalMemoryPayloadSha256(dualInvalid), { code: "INTERNAL_MEMORY_PAYLOAD_INVALID" });
  await assert.rejects(
    parseViaDocument(JSON.stringify(dualInvalid), doc => internalMemoryPayloadSha256FromDocument(doc)),
    { code: "INTERNAL_MEMORY_PAYLOAD_INVALID" }
  );

  // >256 keys external merge sort must honor caller AbortSignal with standard inspection_aborted,
  // yield the event loop on many short keys, and guard nextOrderedChild after release
  const manyKeysObj = { input: [] };
  for (let i = 0; i < 350; i += 1) manyKeysObj[`k_${String(350 - i).padStart(4, "0")}`] = i;
  const manyRaw = JSON.stringify(manyKeysObj);
  let timerFiredDuringHash = false;
  const manyHash = await parseViaDocument(manyRaw, async doc => {
    const t = setTimeout(() => { timerFiredDuringHash = true; }, 0);
    try { return await internalMemoryPayloadSha256FromDocument(doc); }
    finally { clearTimeout(t); }
  });
  assert.equal(manyHash, internalMemoryPayloadSha256(manyKeysObj));
  assert.equal(timerFiredDuringHash, true, "many short keys must yield event loop");

  const abortCtrl = new AbortController();
  abortCtrl.abort(new Error("caller_stop"));
  await assert.rejects(
    parseViaDocument(manyRaw, doc => internalMemoryPayloadSha256FromDocument(doc, { signal: abortCtrl.signal })),
    { code: "inspection_aborted" }
  );

  const releasedSource = await collectBodySource(Readable.from([Buffer.from('{"a":1}', "utf8")]), { memoryThresholdBytes: 1 });
  const releasedInspected = await inspectJsonBodySource(releasedSource, "identity");
  await releasedInspected.document.release();
  await releasedSource.release();
  assert.throws(() => releasedInspected.document.nextOrderedChild(releasedInspected.document.root), /JSON_DOCUMENT_RELEASED/u);
});

test("T2: real double-loopback WS boundary sweep passes 2048 / 1MiB-1 / 1MiB / 1MiB+1 / 2MiB without INTERNAL_MEMORY_REQUEST_MISMATCH", async context => {
  const state = await doubleLoopbackFixture(context);
  const sizes = [2048, 1048575, 1048576, 1048577, 2097152];
  for (let i = 0; i < sizes.length; i += 1) {
    const size = sizes[i];
    const beforeCalls = state.calls.length;
    const { payload, raw } = buildExactBytePayload(size, { kind: "extract", turnId: `boundary-${size}` });
    const received = await state.sendWs(raw);
    assert.ok(received.some(e => e.type === "response.completed"), `size ${size} failed: ${JSON.stringify(received)}`);
    const newCalls = state.calls.slice(beforeCalls);
    assert.ok(newCalls.length >= 1 && newCalls.length <= 2, `unexpected upstream call count for size ${size}: ${newCalls.length}`);
    for (const call of newCalls) {
      assert.equal(call.protocol, "ws");
      assert.equal(call.headers[INTERNAL_MEMORY_CONNECTION_HEADER], undefined);
    }
    const reconstructedInput = newCalls.flatMap(call => call.payload.input ?? []);
    assert.deepEqual(reconstructedInput, payload.input);
    const genCall = newCalls.at(-1);
    assert.notEqual(genCall.payload.generate, false);
    assert.equal(genCall.payload.instructions, payload.instructions);
    assert.deepEqual(genCall.payload.client_metadata, payload.client_metadata);
  }
  assert.equal(state.proxy.internalMemoryStatus().completed, sizes.length);
  assert.equal(state.workerEvents.some(e => e.rawCode === "INTERNAL_MEMORY_REQUEST_MISMATCH"), false);
});

test("T3: worker forced sourceBased=true handles extract, multi-frame tool continuation, non-client tools, and rejects invalid prev/prewarm", async context => {
  const sseEvent = obj => `data: ${JSON.stringify(obj)}\n\n`;
  let httpMode = "plain";
  const state = await doubleLoopbackFixture(context, {
    proxyOptions: { maxBufferedRequestBytes: 512 * 1024, maxTotalRequestBytes: 24 * 1024 * 1024 },
    onHttp(_req, response, entry) {
      response.writeHead(200, { "content-type": "text/event-stream" });
      if (httpMode === "tool_step1") {
        const callItem = { type: "function_call", id: "fc_1", call_id: "call_mem_1", name: "memory_read", arguments: "{\"k\":1}", status: "completed" };
        response.write(sseEvent({ type: "response.created", response: { id: "resp_step1", status: "in_progress", output: [] } }));
        response.write(sseEvent({ type: "response.output_item.done", output_index: 0, item: callItem }));
        response.end(sseEvent({ type: "response.completed", response: { id: "resp_step1", status: "completed", output: [callItem] } }));
        return;
      }
      if (httpMode === "mcp_done_only") {
        const mcpItem = { type: "mcp_call", id: "mcp_1", call_id: "call_mcp_1", name: "memory_write", arguments: "{}", status: "completed" };
        response.write(sseEvent({ type: "response.created", response: { id: "resp_mcp_1", status: "in_progress", output: [] } }));
        response.write(sseEvent({ type: "response.output_item.done", output_index: 0, item: mcpItem }));
        response.end(sseEvent({ type: "response.completed", response: { id: "resp_mcp_1", status: "completed", output: [] } }));
        return;
      }
      response.end(sseCompleted(`http-${state.calls.length}`));
    },
  });
  const localNoticeLikeAssistant = {
    type: "message",
    id: "msg_proxy_0123456789abcdef0123456789abcdef",
    role: "assistant",
    status: "completed",
    content: [{ type: "output_text", text: "preserve-original-id-for-memory" }],
  };
  const { raw: extractRaw } = buildExactBytePayload(1400 * 1024, {
    kind: "extract",
    turnId: "source-based-extract",
    extraFields: { metadata: { sentinel: "kept" } },
  });
  const parsedExtract = JSON.parse(extractRaw);
  parsedExtract.input.push(localNoticeLikeAssistant);
  const received1 = await state.sendWs(JSON.stringify(parsedExtract));
  assert.ok(received1.some(e => e.type === "response.completed"), `sourceBased extract failed: ${JSON.stringify(received1)}`);
  assert.equal(state.calls.length, 1);
  assert.equal(state.calls[0].protocol, "http");
  assert.equal(state.calls[0].headers[INTERNAL_MEMORY_CONNECTION_HEADER], undefined);
  const upstreamJson = JSON.parse(state.calls[0].body.toString("utf8"));
  assert.equal(upstreamJson.stream, true);
  assert.equal(upstreamJson.type, undefined);
  assert.equal(upstreamJson.input.at(-1).id, localNoticeLikeAssistant.id);

  // P0-1 regression guard: sourceBased=true consolidate returns function_call -> same-WS Frame 2 with previous_response_id succeeds (small Frame 2)
  httpMode = "tool_step1";
  const { raw: consolidateRaw } = buildExactBytePayload(1200 * 1024, { kind: "consolidate", turnId: "source-based-consolidate-chain" });
  const frame2Small = JSON.stringify({
    type: "response.create",
    model: "fixture-model",
    stream: true,
    previous_response_id: "resp_step1",
    input: [{ type: "function_call_output", call_id: "call_mem_1", output: "tool_result_ok" }],
    client_metadata: {
      thread_id: "internal-fixture-thread",
      [subagentHeader]: "memory_consolidation",
      [metadataHeader]: JSON.stringify(memoryMetadata("consolidate", "source-based-consolidate-chain")),
    },
  });
  let seqStep = 0;
  const origOnHttp = httpMode;
  const wsChain = new WebSocket(`ws://127.0.0.1:${state.relayPort}/backend-api/codex/responses`, { perMessageDeflate: false });
  const chainEvents = [];
  wsChain.on("message", d => chainEvents.push(JSON.parse(d.toString("utf8"))));
  await once(wsChain, "open");
  wsChain.send(consolidateRaw);
  const waitDone = async count => {
    const deadline = Date.now() + 10000;
    while (chainEvents.filter(e => e.type === "response.completed" || e.type === "error").length < count && wsChain.readyState !== 3) {
      if (Date.now() > deadline) throw new Error(`Timed out waiting for ${count} completions, got ${JSON.stringify(chainEvents.slice(-3))}`);
      await new Promise(r => setTimeout(r, 10));
    }
  };
  await waitDone(1);
  assert.equal(chainEvents.filter(e => e.type === "response.completed").length, 1);
  httpMode = "plain";
  wsChain.send(frame2Small);
  await waitDone(2);
  wsChain.terminate();
  assert.equal(chainEvents.filter(e => e.type === "response.completed").length, 2, `Frame 2 continuation failed: ${JSON.stringify(chainEvents.filter(e => e.type === "error"))}`);
  assert.equal(state.calls.length, 3);
  const frame2Upstream = JSON.parse(state.calls[2].body.toString("utf8"));
  assert.equal(frame2Upstream.previous_response_id, undefined);
  assert.ok(frame2Upstream.input.some(i => i.type === "function_call" && i.call_id === "call_mem_1"));
  assert.ok(frame2Upstream.input.some(i => i.type === "function_call_output" && i.output === "tool_result_ok"));

  // P0-1 regression guard (large >1MiB Frame 2 continuation over sourceBased=true)
  httpMode = "tool_step1";
  const { raw: largeF1 } = buildExactBytePayload(1150 * 1024, { kind: "consolidate", turnId: "source-based-large-f2" });
  const { raw: largeF2 } = buildExactBytePayload(1100 * 1024, {
    kind: "consolidate",
    turnId: "source-based-large-f2",
    extraFields: { previous_response_id: "resp_step1" },
  });
  const wsChain2 = new WebSocket(`ws://127.0.0.1:${state.relayPort}/backend-api/codex/responses`, { perMessageDeflate: false });
  const chain2Events = [];
  wsChain2.on("message", d => chain2Events.push(JSON.parse(d.toString("utf8"))));
  await once(wsChain2, "open");
  wsChain2.send(largeF1);
  {
    const deadline = Date.now() + 10000;
    while (chain2Events.filter(e => e.type === "response.completed" || e.type === "error").length < 1 && wsChain2.readyState !== 3) {
      if (Date.now() > deadline) throw new Error("Timed out waiting for largeF1");
      await new Promise(r => setTimeout(r, 10));
    }
  }
  httpMode = "plain";
  wsChain2.send(largeF2);
  {
    const deadline = Date.now() + 10000;
    while (chain2Events.filter(e => e.type === "response.completed" || e.type === "error").length < 2 && wsChain2.readyState !== 3) {
      if (Date.now() > deadline) throw new Error("Timed out waiting for largeF2");
      await new Promise(r => setTimeout(r, 10));
    }
  }
  wsChain2.terminate();
  assert.equal(chain2Events.filter(e => e.type === "response.completed").length, 2, `Large Frame 2 continuation failed: ${JSON.stringify(chain2Events.filter(e => e.type === "error"))}`);
  assert.equal(state.calls.length, 5);

  // P1-1 regression guard: non-client mcp_call only in response.output_item.done (completed.output=[]) sets toolDelivered & awaitingToolContinuation
  httpMode = "mcp_done_only";
  const { raw: mcpRaw } = buildExactBytePayload(1150 * 1024, { kind: "consolidate", turnId: "source-based-mcp-tool" });
  const mcpReceived = await state.sendWs(mcpRaw);
  assert.ok(mcpReceived.some(e => e.type === "response.completed"));
  const mcpOp = state.proxy.internalMemoryStatus().operationSummaries.find(op =>
    op.steps.length === 1 && op.awaitingToolContinuation === true && op.steps[0].toolDelivered === true);
  assert.ok(mcpOp, `Expected mcp_call toolDelivered & awaitingToolContinuation, got: ${JSON.stringify(state.proxy.internalMemoryStatus().operationSummaries)}`);
  httpMode = "plain";

  // P1-2 regression guard: both normal and >8192B (9005B) unanchored previous_response_id MUST reject before upstream
  for (const prevId of ["resp_forbidden_for_http_fallback", `resp_${"p".repeat(9000)}`]) {
    const before = state.calls.length;
    const { payload: withPrev } = buildExactBytePayload(1200 * 1024, {
      kind: "consolidate",
      turnId: `source-based-prev-reject-${prevId.length}`,
      extraFields: { previous_response_id: prevId },
    });
    const rejected = await state.sendWs(JSON.stringify(withPrev));
    assert.ok(rejected.some(e => e.type === "error"), `prevId len ${prevId.length} must reject`);
    assert.equal(state.calls.length, before, `prevId len ${prevId.length} must not reach upstream`);
  }

  // P1-3 regression guard: sourceBased=true large prewarm rejects cleanly before upstream
  {
    const before = state.calls.length;
    const { raw: prewarmRaw } = buildLargePrewarmPayload(1100 * 1024);
    const rej = await state.sendWs(prewarmRaw);
    assert.ok(rej.some(e => e.type === "error"), "sourceBased=true prewarm must reject");
    assert.equal(state.calls.length, before);
  }
});

test("T4: >1 MiB prewarm and ?query WS path succeed end-to-end", async context => {
  const state = await doubleLoopbackFixture(context);
  const { raw: prewarmRaw } = buildLargePrewarmPayload(1100 * 1024);
  const { raw: consolidateRaw } = buildExactBytePayload(1100 * 1024, { kind: "consolidate", turnId: "after-large-prewarm" });
  const received = await state.sendWsSequence([prewarmRaw, consolidateRaw], "/backend-api/codex/responses?trace=1&client=codex");
  const completions = received.filter(e => e.type === "response.completed");
  assert.equal(completions.length, 2, `Expected 2 completions, got: ${JSON.stringify(received)}`);
  assert.ok(state.calls.some(c => c.payload.generate === false && c.payload.instructions?.startsWith("pppp")));
  assert.equal(state.calls.filter(c => c.payload.generate !== false).length, 1);
  assert.equal(state.proxy.internalMemoryStatus().completed, 1);
});

test("T5: tampered >1 MiB payload rejects 403 with safe structured claim diagnostics, and cross-format replay rejects 409", async context => {
  // 5a: Tampered payload between authorize and claim triggers 403 + structured safe diagnostics
  // Test BOTH materialized_source (default buffer) and source_document (512KiB buffer) with FULL secretMarker inside body!
  const secretMarker = "PRIVATE_MEMORY_BODY_SECRET_999";
  for (const [modeLabel, proxyOptions] of [
    ["materialized_source", {}],
    ["source_document", { maxBufferedRequestBytes: 512 * 1024, maxTotalRequestBytes: 24 * 1024 * 1024 }],
  ]) {
    const tampered = await doubleLoopbackFixture(context, { tamperPayloadOnRelay: true, proxyOptions });
    const { raw: largeRaw } = buildExactBytePayload(1100 * 1024, { kind: "extract", turnId: `tamper-turn-${modeLabel}` });
    const withSecret = largeRaw.replace("x".repeat(secretMarker.length), secretMarker);
    assert.ok(withSecret.includes(secretMarker), "full secret marker must actually be present in payload");
    const errFrames = await tampered.sendWs(withSecret);
    assert.ok(errFrames.some(e => e.type === "error" && e.error?.code === "INTERNAL_MEMORY_REQUEST_MISMATCH"), `mode=${modeLabel}`);
    assert.equal(tampered.calls.length, 0);
    const diagEvent = tampered.workerEvents.find(e => e.type === "native_ws_failure_diagnostic" && e.rawCode === "INTERNAL_MEMORY_REQUEST_MISMATCH");
    assert.ok(diagEvent?.internalMemoryDiagnostics, `must emit internalMemoryDiagnostics in ${modeLabel}`);
    assert.equal(diagEvent.internalMemoryDiagnostics.failedField, "payloadSha256");
    assert.equal(diagEvent.internalMemoryDiagnostics.reason, "payload_mismatch");
    assert.match(diagEvent.internalMemoryDiagnostics.connectionHash, /^[a-f0-9]{16}$/u);
    assert.match(diagEvent.internalMemoryDiagnostics.operationHash, /^[a-f0-9]{16}$/u);
    assert.equal(diagEvent.internalMemoryDiagnostics.sequence, 1);
    assert.equal(diagEvent.internalMemoryDiagnostics.payloadSourceMode, modeLabel);
    await new Promise(r => setTimeout(r, 30));
    const retired = tampered.routerEvents.find(e => e.type === "internal_memory_connection_retired");
    assert.equal(retired?.diagnostics?.connectionHash, diagEvent.internalMemoryDiagnostics.connectionHash);
    assert.ok(!JSON.stringify(diagEvent).includes(secretMarker));
    assert.ok(!JSON.stringify(diagEvent).includes(`tamper-turn-${modeLabel}`));
  }

  // 5b: All 8 claim mismatch branches report exact failedField + reason without leaking secrets
  const authority = createInternalMemoryRequestAuthority();
  const basePayload = {
    type: "response.create",
    model: "fixture-model",
    input: [{ role: "user", content: "PRIVATE_UNIT_SECRET" }],
    client_metadata: { [metadataHeader]: JSON.stringify(memoryMetadata("consolidate", "diag-turn")), [subagentHeader]: "memory_consolidation" },
  };
  const token = "a".repeat(64);
  const grant = {
    operationId: "op-diag-1",
    nativeGeneration: "gen-1",
    nativePid: 999,
    connectionToken: token,
    sequence: 1,
    kind: "consolidate",
    nativeThreadId: "internal-fixture-thread",
    nativeTurnId: "diag-turn",
    requestPath: "/backend-api/codex/responses",
    metadata: memoryMetadata("consolidate", "diag-turn"),
    payloadSha256: internalMemoryPayloadSha256(basePayload),
    expiresAt: Date.now() + 60000,
  };
  authority.authorize(grant);
  const mismatchCases = [
    ["descriptor", "descriptor_missing", { payload: { model: "m", input: [] }, headers: {} }],
    ["generate", "prewarm_not_generation", { payload: { ...basePayload, generate: false }, headers: {} }],
    ["kind", "kind_mismatch", { payload: { ...basePayload, client_metadata: { [metadataHeader]: JSON.stringify(memoryMetadata("extract", "diag-turn")) } }, headers: {} }],
    ["requestPath", "path_mismatch", { requestPath: "/v1/responses", payload: basePayload, headers: {} }],
    ["nativeThreadId", "thread_mismatch", { payload: { ...basePayload, client_metadata: { [metadataHeader]: JSON.stringify({ ...memoryMetadata("consolidate", "diag-turn"), thread_id: "other-thread" }), [subagentHeader]: "memory_consolidation" } }, headers: {} }],
    ["nativeTurnId", "turn_mismatch", { payload: { ...basePayload, client_metadata: { [metadataHeader]: JSON.stringify(memoryMetadata("consolidate", "other-turn")), [subagentHeader]: "memory_consolidation" } }, headers: {} }],
    ["metadata", "metadata_mismatch", { payload: { ...basePayload, client_metadata: { [metadataHeader]: JSON.stringify({ ...memoryMetadata("consolidate", "diag-turn"), extra_key: "diff" }), [subagentHeader]: "memory_consolidation" } }, headers: {} }],
    ["payloadSha256", "payload_mismatch", { payload: { ...basePayload, input: [{ role: "user", content: "DIFFERENT_BODY" }] }, headers: {} }],
  ];
  for (const [expectedField, expectedReason, overrides] of mismatchCases) {
    assert.throws(() => authority.claim({
      connectionToken: token,
      socketId: "sock-1",
      requestPath: "/backend-api/codex/responses",
      payloadSourceMode: "inline",
      ...overrides,
    }), error => {
      assert.equal(error.code, "INTERNAL_MEMORY_REQUEST_MISMATCH");
      const clean = internalMemoryClaimRejectionDiagnostics(error.diagnostics);
      assert.equal(clean?.failedField, expectedField);
      assert.equal(clean?.reason, expectedReason);
      assert.equal(clean?.connectionHash, crypto.createHash("sha256").update(token).digest("hex").slice(0, 16));
      assert.equal(clean?.payloadSourceMode, "inline");
      assert.ok(!JSON.stringify(clean).includes("PRIVATE_UNIT_SECRET"));
      assert.ok(!JSON.stringify(clean).includes(token));
      return true;
    });
  }

  // 5c: Cross-format replay of a completed >1 MiB WS extraction over HTTP rejects 409 INTERNAL_MEMORY_REPLAY
  const replayState = await doubleLoopbackFixture(context);
  const { payload: wsPayload, raw: wsRaw } = buildExactBytePayload(1100 * 1024, { kind: "extract", turnId: "replay-cross-fmt" });
  const first = await replayState.sendWs(wsRaw);
  assert.ok(first.some(e => e.type === "response.completed"));
  const callsAfterFirst = replayState.calls.length;
  assert.ok(callsAfterFirst >= 1);

  const opSummary = replayState.proxy.internalMemoryStatus().operationSummaries[0];
  assert.equal(opSummary.steps[0].state, "COMPLETED");
  assert.equal(opSummary.steps[0].payloadSha256, internalMemoryPayloadSha256(wsPayload));
  const httpToken = crypto.randomBytes(32).toString("hex");
  replayState.proxy.authorizeInternalMemoryRequest({
    operationId: opSummary.operationId,
    nativeGeneration: "gen-synth-1",
    nativePid: 43210,
    connectionToken: httpToken,
    sequence: 1,
    kind: "extract",
    nativeThreadId: null,
    nativeTurnId: "replay-cross-fmt",
    requestPath: "/backend-api/codex/responses",
    metadata: memoryMetadata("extract", "replay-cross-fmt"),
    payloadSha256: null,
    expiresAt: Date.now() + 60000,
  });
  const httpReplayPayload = {
    stream: true,
    input: wsPayload.input,
    model: wsPayload.model,
    instructions: wsPayload.instructions,
    reasoning: wsPayload.reasoning,
    client_metadata: wsPayload.client_metadata,
  };
  const replayRes = await replayState.postDirectHttp(httpReplayPayload, httpToken);
  assert.equal(replayRes.status, 409);
  assert.match(replayRes.text, /INTERNAL_MEMORY_REPLAY/u);
  assert.equal(replayState.calls.length, callsAfterFirst);
  const httpDiag = replayState.workerEvents.find(e => e.type === "internal_memory_http_rejected" && e.code === "INTERNAL_MEMORY_REPLAY");
  assert.equal(httpDiag?.diagnostics?.failedField, "payloadSha256");
  assert.equal(httpDiag?.diagnostics?.reason, "completed_payload_replay");
  assert.equal(httpDiag?.diagnostics?.payloadSourceMode, "http_inline");
});

test("T6: P0-2 hardening blocks forged payloadSha256, null payload TypeError, and unverified/mismatched sourceDocument", async () => {
  const authority = createInternalMemoryRequestAuthority();
  const token = "c".repeat(64);
  const goodPayload = {
    type: "response.create",
    model: "fixture-model",
    input: [{ role: "user", content: "GOOD_PAYLOAD" }],
    client_metadata: { [metadataHeader]: JSON.stringify(memoryMetadata("consolidate", "p02-turn")), [subagentHeader]: "memory_consolidation" },
  };
  const goodHash = internalMemoryPayloadSha256(goodPayload);
  authority.authorize({
    operationId: "op-p02-1",
    nativeGeneration: "gen-1",
    nativePid: 999,
    connectionToken: token,
    sequence: 1,
    kind: "consolidate",
    nativeThreadId: "internal-fixture-thread",
    nativeTurnId: "p02-turn",
    requestPath: "/backend-api/codex/responses",
    metadata: memoryMetadata("consolidate", "p02-turn"),
    payloadSha256: goodHash,
    expiresAt: Date.now() + 60000,
  });

  // Anti-example A: supplying forged bare payloadSha256 string with evil payload & non-boolean stream MUST be ignored/refused
  assert.throws(() => authority.claim({
    connectionToken: token,
    socketId: "sock-p02",
    requestPath: "/backend-api/codex/responses",
    payload: { ...goodPayload, input: [{ role: "user", content: "EVIL_PAYLOAD" }], stream: "NOT_A_BOOL" },
    headers: {},
    payloadSha256: goodHash,
  }), { code: "INTERNAL_MEMORY_PAYLOAD_INVALID" });

  // Anti-example B: payload: null with valid headers must reject 403 INTERNAL_MEMORY_PAYLOAD_INVALID (never uncaught TypeError)
  assert.throws(() => authority.claim({
    connectionToken: token,
    socketId: "sock-p02",
    requestPath: "/backend-api/codex/responses",
    payload: null,
    headers: { [metadataHeader]: JSON.stringify(memoryMetadata("consolidate", "p02-turn")), [subagentHeader]: "memory_consolidation" },
    payloadSha256: goodHash,
  }), { code: "INTERNAL_MEMORY_PAYLOAD_INVALID" });

  // Anti-example C: verified sourceDocument paired with an unbound payload object MUST reject
  await parseViaDocument(JSON.stringify(goodPayload), async doc => {
    await internalMemoryPayloadSha256FromDocument(doc);
    assert.throws(() => authority.claim({
      connectionToken: token,
      socketId: "sock-p02",
      requestPath: "/backend-api/codex/responses",
      payload: { ...goodPayload, input: [{ role: "user", content: "SWAPPED_BODY" }] },
      headers: {},
      sourceDocument: doc,
    }), { code: "INTERNAL_MEMORY_PAYLOAD_INVALID" });
  });

  // Anti-example D: unverified sourceDocument MUST reject
  await parseViaDocument(JSON.stringify(goodPayload), async doc => {
    assert.throws(() => authority.claim({
      connectionToken: token,
      socketId: "sock-p02",
      requestPath: "/backend-api/codex/responses",
      payload: goodPayload,
      headers: {},
      sourceDocument: doc,
    }), { code: "INTERNAL_MEMORY_PAYLOAD_INVALID" });
  });
});

test("T7: sourceBased=true failure branches settle accurately without retries or ordinary operationLedger pollution", async context => {
  const cases = [
    ["http_401", "RETRYABLE", (_req, res) => { res.writeHead(401, { "content-type": "application/json" }); res.end('{"error":{"code":"invalid_api_key"}}'); }],
    ["http_500", "UNKNOWN", (_req, res) => { res.writeHead(500, { "content-type": "application/json" }); res.end('{"error":{"code":"server_error"}}'); }],
    ["mid_stream_drop", "UNKNOWN", (_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ type: "response.created", response: { id: "drop-1", status: "in_progress", output: [] } })}\n\n`);
      res.write(`data: ${JSON.stringify({ type: "response.output_text.delta", response_id: "drop-1", output_index: 0, content_index: 0, delta: "partial" })}\n\n`);
      setTimeout(() => res.destroy(), 15);
    }],
  ];
  for (const [label, expectedState, handler] of cases) {
    const state = await doubleLoopbackFixture(context, {
      proxyOptions: { maxBufferedRequestBytes: 512 * 1024, maxTotalRequestBytes: 24 * 1024 * 1024 },
      onHttp: handler,
    });
    const { raw } = buildExactBytePayload(1150 * 1024, { kind: "extract", turnId: `fail-${label}` });
    const received = await state.sendWs(raw);
    assert.ok(received.some(e => e.type === "error") || received.every(e => e.type !== "response.completed"), `case=${label}`);
    await new Promise(r => setTimeout(r, 40));
    assert.equal(state.calls.length, 1, `case=${label} must never trigger managedRecovery retry`);
    assert.equal(state.proxy.status().operationLedger.protectedOperations, 0, `case=${label} must not pollute ordinary ledger`);
    const summary = state.proxy.internalMemoryStatus().operationSummaries[0];
    assert.equal(summary?.steps?.[0]?.state, expectedState, `case=${label} expected ${expectedState}, got ${JSON.stringify(summary)}`);
  }
});

test("T8: R2 adversarial regression guards (no materialized lease leak, no 2x8MiB self-deadlock, external sort abort cleanup, expanded projection blocked)", async context => {
  const sseEvent = obj => `data: ${JSON.stringify(obj)}\n\n`;

  // Guard 1 (P0): sourceBased F1 (1600KiB) -> materialized_source F2 (1100KiB) under 1500KiB threshold MUST NOT leak requestBuffer lease
  {
    let step = 0;
    const state = await doubleLoopbackFixture(context, {
      proxyOptions: { maxBufferedRequestBytes: 1500 * 1024, maxTotalRequestBytes: 24 * 1024 * 1024 },
      onHttp(_req, res) {
        step += 1;
        res.writeHead(200, { "content-type": "text/event-stream" });
        if (step === 1) {
          const item = { type: "function_call", id: "fc_r2", call_id: "call_r2", name: "memory_read", arguments: "{}", status: "completed" };
          res.write(sseEvent({ type: "response.created", response: { id: "resp_r2_1", status: "in_progress", output: [] } }));
          res.write(sseEvent({ type: "response.output_item.done", output_index: 0, item }));
          res.end(sseEvent({ type: "response.completed", response: { id: "resp_r2_1", status: "completed", output: [item] } }));
        } else {
          res.end(sseCompleted("resp_r2_2"));
        }
      },
    });
    const { raw: f1 } = buildExactBytePayload(1600 * 1024, { kind: "consolidate", turnId: "r2-lease-leak" });
    const { raw: f2 } = buildExactBytePayload(1100 * 1024, {
      kind: "consolidate",
      turnId: "r2-lease-leak",
      extraFields: { previous_response_id: "resp_r2_1" },
    });
    const ws = new WebSocket(`ws://127.0.0.1:${state.relayPort}/backend-api/codex/responses`, { perMessageDeflate: false });
    const evs = [];
    ws.on("message", d => evs.push(JSON.parse(d.toString("utf8"))));
    await once(ws, "open");
    const waitN = async n => {
      const dl = Date.now() + 10000;
      while (evs.filter(e => e.type === "response.completed" || e.type === "error").length < n && ws.readyState !== 3) {
        if (Date.now() > dl) throw new Error(`Timed out waiting for ${n}`);
        await new Promise(r => setTimeout(r, 10));
      }
    };
    ws.send(f1); await waitN(1);
    ws.send(f2); await waitN(2);
    ws.terminate();
    await new Promise(r => setTimeout(r, 60));
    assert.equal(evs.filter(e => e.type === "response.completed").length, 2);
    assert.equal(state.proxy.status().requestBuffer.usedBytes, 0, "materialized_source F2 expansion must not leak requestBuffer lease");
  }

  // Guard 2 (P1): tight 12MiB budget (< 2x8MiB) sourceBased F1 -> sourceBased F2 MUST NOT self-deadlock
  {
    let step = 0;
    const state = await doubleLoopbackFixture(context, {
      proxyOptions: { maxBufferedRequestBytes: 512 * 1024, maxTotalRequestBytes: 12 * 1024 * 1024 },
      onHttp(_req, res) {
        step += 1;
        res.writeHead(200, { "content-type": "text/event-stream" });
        if (step === 1) {
          const item = { type: "function_call", id: "fc_tight", call_id: "call_tight", name: "memory_read", arguments: "{}", status: "completed" };
          res.write(sseEvent({ type: "response.created", response: { id: "resp_tight_1", status: "in_progress", output: [] } }));
          res.write(sseEvent({ type: "response.output_item.done", output_index: 0, item }));
          res.end(sseEvent({ type: "response.completed", response: { id: "resp_tight_1", status: "completed", output: [item] } }));
        } else {
          res.end(sseCompleted("resp_tight_2"));
        }
      },
    });
    const { raw: f1 } = buildExactBytePayload(1150 * 1024, { kind: "consolidate", turnId: "r2-tight-budget" });
    const { raw: f2 } = buildExactBytePayload(1100 * 1024, {
      kind: "consolidate",
      turnId: "r2-tight-budget",
      extraFields: { previous_response_id: "resp_tight_1" },
    });
    const ws = new WebSocket(`ws://127.0.0.1:${state.relayPort}/backend-api/codex/responses`, { perMessageDeflate: false });
    const evs = [];
    ws.on("message", d => evs.push(JSON.parse(d.toString("utf8"))));
    await once(ws, "open");
    const waitN = async n => {
      const dl = Date.now() + 8000;
      while (evs.filter(e => e.type === "response.completed" || e.type === "error").length < n && ws.readyState !== 3) {
        if (Date.now() > dl) throw new Error(`Tight budget self-deadlocked waiting for ${n}`);
        await new Promise(r => setTimeout(r, 10));
      }
    };
    ws.send(f1); await waitN(1);
    ws.send(f2); await waitN(2);
    ws.terminate();
    await new Promise(r => setTimeout(r, 60));
    assert.equal(evs.filter(e => e.type === "response.completed").length, 2);
    assert.equal(state.proxy.status().requestBuffer.usedBytes, 0);
  }

  // Guard 3 (P1): external merge sort mid-abort cleans up sort-*-*.idx so retry on same JsonDocument never throws EEXIST
  {
    const obj = {};
    for (let i = 0; i < 600; i += 1) obj[`k_${String(600 - i).padStart(4, "0")}`] = i;
    const raw = JSON.stringify(obj);
    await parseViaDocument(raw, async doc => {
      const ac = new AbortController();
      const origSortBatch = doc.sortBatch.bind(doc);
      let batchCalls = 0;
      doc.sortBatch = async (members, sig) => {
        batchCalls += 1;
        if (batchCalls === 2) ac.abort(new Error("mid_external_sort_abort"));
        return origSortBatch(members, sig);
      };
      await assert.rejects(
        internalMemoryPayloadSha256FromDocument(doc, { signal: ac.signal }),
        { code: "inspection_aborted" }
      );
      const leftover = fs.readdirSync(doc.directory).filter(f => /^sort-.*-\d+-\d+\.idx$/u.test(f));
      assert.deepEqual(leftover, [], `aborted external sort left temp runs behind: ${leftover}`);
      doc.sortBatch = origSortBatch;
      const retryHash = await internalMemoryPayloadSha256FromDocument(doc);
      assert.equal(retryHash, internalMemoryPayloadSha256(obj));
    });
  }

  // Guard 4 (P2): projectRootSourcePayload (expanded: true) MUST be rejected by authority.claim()
  {
    const authority = createInternalMemoryRequestAuthority();
    const token = "d".repeat(64);
    const payload = {
      type: "response.create",
      model: "fixture-model",
      input: [{ role: "user", content: "ORIG_FOR_EXPANDED_CHECK" }],
      client_metadata: { [metadataHeader]: JSON.stringify(memoryMetadata("consolidate", "p2-expanded")), [subagentHeader]: "memory_consolidation" },
    };
    const digest = internalMemoryPayloadSha256(payload);
    authority.authorize({
      operationId: "op-p2-exp",
      nativeGeneration: "gen-1",
      nativePid: 999,
      connectionToken: token,
      sequence: 1,
      kind: "consolidate",
      nativeThreadId: "internal-fixture-thread",
      nativeTurnId: "p2-expanded",
      requestPath: "/backend-api/codex/responses",
      metadata: memoryMetadata("consolidate", "p2-expanded"),
      payloadSha256: digest,
      expiresAt: Date.now() + 60000,
    });
    await parseViaDocument(JSON.stringify(payload), async doc => {
      await registerRootSourcePayload(payload, doc);
      await internalMemoryPayloadSha256FromDocument(doc);
      const expandedProjection = projectRootSourcePayload(payload, rootSourcePayload(payload).input);
      assert.equal(rootSourcePayload(expandedProjection)?.expanded, true);
      assert.throws(() => authority.claim({
        connectionToken: token,
        socketId: "sock-p2",
        requestPath: "/backend-api/codex/responses",
        payload: expandedProjection,
        headers: {},
        sourceDocument: doc,
      }), { code: "INTERNAL_MEMORY_PAYLOAD_INVALID" });
    });
  }
});
