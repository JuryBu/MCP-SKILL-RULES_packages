import assert from "node:assert/strict";
import { once } from "node:events";
import http from "node:http";
import { createRequire } from "node:module";
import { setTimeout as pause } from "node:timers/promises";
import test from "node:test";
import { createCodexModelStreamProxy } from "../src/codex-model-stream-proxy.mjs";
import { createIncrementalResponsesTransport } from "../src/incremental-responses-transport.mjs";

const { WebSocket, WebSocketServer } = createRequire(import.meta.url)("ws");
const message = text => ({ type: "message", role: "user", content: [{ type: "input_text", text }] });
const longInput = Array.from({ length: 4 }, (_, index) => message(`history-${index}:${"x".repeat(2176)}`));
const frame = event => `data: ${JSON.stringify(event)}\n\n`;
const send = (socket, event) => socket.send(JSON.stringify(event));
const metadata = (threadId, turnId) => ({ thread_id: threadId, turn_id: turnId, request_kind: "turn" });
const headersFor = (threadId, turnId) => ({ "x-codex-turn-metadata": JSON.stringify(metadata(threadId, turnId)) });
const payloadFor = input => ({ model: "fixture-model", store: false, input });

function assistantItem(id, text) {
  return { id, type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text }] };
}

function frames(id, output) {
  return [
    { type: "response.created", sequence_number: 0, response: { id, status: "in_progress", output: [] } },
    { type: "response.completed", sequence_number: 1, response: { id, status: "completed", output } },
  ];
}

async function until(predicate, label, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    assert.ok(Date.now() < deadline, label);
    await pause(5);
  }
}

async function fixture(context, { failAt = 3, fault = entry => entry.socket.close(1000), withProxy = true, onPing, transportOptions } = {}) {
  const packets = [];
  const httpRequests = [];
  const httpHeaders = [];
  const rejectedHttpHeaders = [];
  const recovery = [];
  const peerClients = [];
  let proxy;
  let transport;
  const server = http.createServer(async (request, response) => {
    try {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const beta = request.headers["openai-beta"];
      if (request.headers["content-type"] !== "application/json" || request.headers.accept !== "text/event-stream"
        || beta !== undefined && (!beta.trim() || /(?:^|,)\s*responses_websockets(?:\s*=|,|$)/iu.test(beta))) {
        rejectedHttpHeaders.push(request.headers);
        response.writeHead(415, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: { code: "fixture_invalid_http_headers" } }));
        return;
      }
      httpHeaders.push(request.headers);
      httpRequests.push(JSON.parse(Buffer.concat(chunks)));
      const id = `http_result_${httpRequests.length}`;
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end(frames(id, [assistantItem(id, "only the HTTP generation")]).map(frame).join(""));
    } catch {
      response.destroy();
    }
  });
  const websocket = new WebSocketServer({ server, autoPong: !onPing });
  websocket.on("connection", socket => {
    socket.on("error", () => {});
    if (onPing) socket.on("ping", data => onPing(socket, data));
    socket.on("message", raw => {
      const packet = JSON.parse(raw);
      const entry = { packet, socket, index: packets.length + 1 };
      packets.push(entry);
      if (entry.index === failAt || Array.isArray(failAt) && failAt.includes(entry.index)) {
        fault(entry);
        return;
      }
      const id = `ws_result_${entry.index}`;
      const output = packet.generate === false ? [] : [assistantItem(id, "real WebSocket generation")];
      for (const event of frames(id, output)) send(socket, event);
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = `http://127.0.0.1:${server.address().port}`;
  const upstreamUrl = `ws://127.0.0.1:${server.address().port}/v1/responses`;
  context.after(async () => {
    for (const client of peerClients) client.terminate();
    if (proxy) await proxy.stop();
    transport?.close();
    for (const socket of websocket.clients) socket.terminate();
    await new Promise(resolve => websocket.close(resolve));
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  transport = createIncrementalResponsesTransport({ maxMessageBytes: 4096, maxSessionBytes: 2 * 1024 * 1024,
    responseTimeoutMs: 1600, prewarmTimeoutMs: 250, interruptiblePrewarmBytes: 4096, ...transportOptions });
  const result = { packets, httpRequests, httpHeaders, rejectedHttpHeaders, recovery, transport, upstreamUrl };
  if (!withProxy) return result;
  proxy = createCodexModelStreamProxy({ port: 0, upstreamOrigin: origin, incrementalUpstreamUrl: upstreamUrl,
    incrementalTransport: transport, nativeWebSocketEnabled: true, managedRecovery: true,
    maxBufferedRequestBytes: 256 * 1024, managedRetryBaseMs: 10, websocketNow: () => 100,
    onRecoveryState: event => recovery.push(event) });
  const status = await proxy.start();
  result.proxy = proxy;
  result.turn = async (route, threadId, turnId, input, extra = {}) => {
    const metaHeaders = headersFor(threadId, turnId);
    if (route === "http") {
      const response = await fetch(`http://127.0.0.1:${status.port}/v1/responses`, {
        method: "POST", headers: { ...metaHeaders, accept: "text/event-stream", "content-type": "application/json" },
        body: JSON.stringify({ ...payloadFor(input), ...extra, stream: true }), signal: AbortSignal.timeout(4000),
      });
      return (await response.text()).split(/\r?\n/u).filter(line => line.startsWith("data: {")).map(line => JSON.parse(line.slice(6)));
    }
    const client = new WebSocket(`ws://127.0.0.1:${status.port}/v1/responses`, { headers: metaHeaders });
    peerClients.push(client);
    const received = [];
    client.on("message", raw => received.push(JSON.parse(raw)));
    client.on("error", () => {});
    await once(client, "open");
    send(client, { ...payloadFor(input), ...extra, type: "response.create",
      client_metadata: { "x-codex-turn-metadata": JSON.stringify(metadata(threadId, turnId)) } });
    await until(() => received.some(event => ["response.completed", "response.failed", "error"].includes(event.type))
      || client.readyState === WebSocket.CLOSED, "native request did not finish");
    return received;
  };
  return result;
}

for (const [firstRoute, closeCode] of ["http", "native"].flatMap(route => [1000, 1009].map(code => [route, code]))) {
  test(`${firstRoute} falls back after internal packet 3 (close ${closeCode}), shares the full-prefix memory, then restores WS after compaction`,
    { timeout: 12000 }, async context => {
      const state = await fixture(context, { fault({ socket }) {
        if (closeCode === 1000) send(socket, frames("accepted-internal-warmup", [])[0]);
        socket.close(closeCode);
      } });
      const threadId = `prewarm-capacity-${firstRoute}-${closeCode}`;
      const reasoning = { effort: "low" };
      const response = await state.turn(firstRoute, threadId, "first", longInput,
        { reasoning, tool_choice: "auto", ...firstRoute === "http" ? { stream_options: { include_obfuscation: false } } : {} });
      assert.equal(response.filter(event => event.type === "response.completed").length, 1);
      assert.match(response.at(-1)?.response?.output[0]?.content[0]?.text ?? "", /only the HTTP generation/u);
      assert.equal(state.packets.length, 3);
      assert.ok(state.packets.every(entry => entry.packet.generate === false));
      assert.deepEqual(state.httpRequests[0]?.input, longInput);
      assert.equal(state.httpRequests.length, 1);
      assert.equal(state.httpHeaders[0]["openai-beta"], undefined);
      assert.equal(state.httpRequests[0]?.previous_response_id, undefined);
      assert.equal(state.proxy.status().operationLedger.protectedOperations, 0);
      const secondRoute = firstRoute === "http" ? "native" : "http";
      const extended = [...longInput, message("next turn, same prefix")];
      const second = await state.turn(secondRoute, threadId, "second", extended,
        { tool_choice: "auto", reasoning, store: undefined });
      assert.equal(second.at(-1)?.response?.output[0]?.content[0]?.text, "only the HTTP generation");
      assert.equal(state.packets.length, 3);
      assert.deepEqual(state.httpRequests[1]?.input, extended);
      const compacted = [{ type: "compaction", id: "compacted-fixture", encrypted_content: "owned-opaque" }, message("shorter follow-up")];
      const afterCompaction = await state.turn(firstRoute, threadId, "after-compaction", compacted,
        { reasoning, tool_choice: "auto" });
      assert.equal(afterCompaction.at(-1)?.response?.output[0]?.content[0]?.text, "real WebSocket generation");
      assert.equal(state.httpRequests.length, 2);
      assert.equal(state.packets.length, 4);
      assert.notEqual(state.packets.at(-1).packet.generate, false);
      assert.equal(state.rejectedHttpHeaders.length, 0);
    });
}

test("an unmatched previous response ID is not a full history for native HTTP fallback", async context => {
  const state = await fixture(context);
  const result = await state.turn("native", "unknown-anchor", "first", longInput,
    { previous_response_id: "never-seen-on-this-connection" });
  assert.equal(state.httpRequests.length, 0);
  assert.equal(state.packets.length, 0);
  assert.equal(result.some(event => event.type === "response.completed"), false);
});

for (const mode of ["1006", "timeout"]) {
  for (const previousId of [undefined, "resp_original_anchor"]) {
    test(`two first-packet ${mode} failures switch HTTP-to-WS back to the original POST (${previousId ? "with" : "without"} prior ID)`, async context => {
      const state = await fixture(context, { failAt: [1, 2], fault({ socket }) {
        if (mode === "1006") socket.terminate();
      } });
      const result = await state.turn("http", `retry-bound-${mode}-${previousId}`, "first", longInput, { previous_response_id: previousId });
      assert.equal(state.packets.length, 2);
      assert.ok(state.packets.every(entry => entry.packet.generate === false));
      assert.equal(state.httpRequests.length, 1);
      assert.deepEqual(state.httpRequests[0].input, longInput);
      assert.equal(state.httpRequests[0].previous_response_id, previousId);
      assert.equal(result.at(-1)?.response?.output[0]?.content[0]?.text, "only the HTTP generation");
      assert.equal(state.proxy.status().operationLedger.protectedOperations, 0);
    });
  }
}

test("one transient first-packet failure can retry WebSocket without switching to HTTP", async context => {
  const state = await fixture(context, { failAt: 1, fault: entry => entry.socket.terminate() });
  const result = await state.turn("http", "first-packet-then-recovered", "first", longInput);
  assert.equal(state.packets.length, 5);
  assert.equal(result.at(-1)?.response?.output[0]?.content[0]?.text, "real WebSocket generation");
  assert.equal(state.httpRequests.length, 0);
});

test("capacity fallback cannot overwrite the existing ordinary WebSocket cooldown", async context => {
  const state = await fixture(context, { failAt: [1, 2, 5], fault({ socket, index }) {
    if (index === 5) socket.close(1000);
    else socket.terminate();
  } });
  const threadId = "independent-cooldowns";
  await state.turn("http", threadId, "ordinary-cooldown", longInput);
  assert.equal(state.packets.length, 2);
  assert.equal(state.httpRequests.length, 1);
  await state.turn("native", threadId, "capacity-cooldown", longInput);
  assert.equal(state.packets.length, 5);
  assert.equal(state.httpRequests.length, 2);
  await state.turn("http", threadId, "after-prefix-shrink", [message("short")]);
  assert.equal(state.packets.length, 5);
  assert.equal(state.httpRequests.length, 3);
});

test("a compaction trigger does not consume ordinary remembered capacity for the same prefix", async context => {
  const state = await fixture(context);
  const threadId = "explicit-compaction-control";
  await state.turn("http", threadId, "first", longInput);
  assert.equal(state.httpRequests.length, 1);
  const trigger = { type: "compaction_trigger" };
  await state.turn("http", threadId, "compaction", [...longInput, trigger]);
  assert.equal(state.httpRequests.length, 1);
  assert.deepEqual(state.packets.at(-1).packet.input.at(-1), trigger);
  await state.turn("http", threadId, "still-long", [...longInput, message("same full prefix")]);
  assert.equal(state.httpRequests.length, 2);
});

test("HTTP does not replay an already-sent generation packet after an upstream capacity close", async context => {
  const state = await fixture(context, { failAt: 4, fault: entry => entry.socket.close(1009) });
  await state.turn("http", "generation-sent", "first", longInput);
  assert.equal(state.packets.length, 4);
  assert.notEqual(state.packets[3].packet.generate, false);
  assert.equal(state.httpRequests.length, 0);
  assert.equal(state.proxy.status().operationLedger.protectedOperations, 1);
});

for (const label of ["after-generation", "protocol-1002", "policy-1008", "store", "cancel", "explicit-prewarm", "auth", "quota", "safety",
  "compaction-request", "compaction-top-level", "compaction-input"]) {
  test(`internal prewarm eligibility is not granted for ${label}`, { timeout: 6000 }, async context => {
    const explicitPrewarm = label === "explicit-prewarm";
    const cancelled = label === "cancel";
    const failAt = explicitPrewarm ? 1 : label === "after-generation" ? 4 : 3;
    const state = await fixture(context, { withProxy: false, failAt,
      fault({ socket }) {
        if (cancelled) return;
        if (["auth", "quota", "safety"].includes(label)) {
          const rejection = { auth: [401, "invalid_api_key"], quota: [429, "insufficient_quota"],
            safety: [403, "content_policy_violation"] }[label];
          send(socket, { type: "error", status: rejection[0], error: { code: rejection[1], message: "owned fixture" } });
          return;
        }
        socket.close(label === "protocol-1002" ? 1002 : label === "policy-1008" ? 1008 : 1000);
      } });
    const operationId = `prewarm-negative-${label}`;
    const controller = new AbortController();
    const input = explicitPrewarm ? [message("client warmup")] : label === "compaction-input"
      ? [...longInput, { type: "compaction_trigger" }] : longInput;
    const request = state.transport.createRequestClient({ operationId, sessionKey: operationId, turnId: "original",
      nativeWebSocket: explicitPrewarm, atomicUntilVisibleOutput: explicitPrewarm,
      headers: headersFor(operationId, "original"), url: state.upstreamUrl,
      compactionRequest: label === "compaction-request",
      payload: { ...payloadFor(input), store: label === "store",
        ...(label === "compaction-top-level" ? { compaction_trigger: { type: "manual" } } : {}),
        ...(explicitPrewarm ? { type: "response.create", generate: false } : {}) } }).request(state.upstreamUrl, { signal: controller.signal });
    request.on("error", () => {});
    request.on("response", stream => stream.resume());
    request.end();
    await until(() => state.packets.length === failAt, "third internal or first generation packet was not reached");
    if (cancelled) controller.abort();
    await until(() => ["failed", "cancelled"].includes(state.transport.getOperation(operationId)?.state), "transport operation did not settle");
    const disposition = state.transport.getOperation(operationId);
    assert.equal(disposition.prewarmOnlyDisconnected, false);
    assert.equal(disposition.prewarmHttpFallback, false);
    if (label === "after-generation") {
      assert.notEqual(state.packets.at(-1).packet.generate, false);
      assert.equal(disposition.requiresReconciliation, true);
    }
    if (cancelled) assert.equal(disposition.state, "cancelled");
    assert.equal(state.httpRequests.length, 0);
  });
}

for (const { failAt, expectedFallback } of [{ failAt: 1, expectedFallback: false }, { failAt: 3, expectedFallback: true }]) {
  test(`a physical prewarm timeout at packet ${failAt} requires no reconciliation and HTTP eligibility is ${expectedFallback}`, async context => {
    const state = await fixture(context, { withProxy: false, failAt, fault() {} });
    const operationId = `prewarm-timeout-${failAt}`;
    const request = state.transport.createRequestClient({ operationId, sessionKey: operationId, turnId: "first",
      headers: headersFor(operationId, "first"), payload: payloadFor(longInput), url: state.upstreamUrl }).request(state.upstreamUrl);
    request.on("error", () => {});
    request.on("response", stream => stream.resume());
    request.end();
    await until(() => state.transport.getOperation(operationId)?.state === "failed", "prewarm timeout did not settle");
    const disposition = state.transport.getOperation(operationId);
    assert.equal(disposition.reasonCode, "WS_PREWARM_TIMEOUT");
    assert.equal(disposition.prewarmOnlyDisconnected, true);
    assert.equal(disposition.retryableWithoutOutput, true);
    assert.equal(disposition.requiresReconciliation, false);
    assert.equal(disposition.canRetry, true);
    assert.equal(disposition.prewarmHttpFallback, expectedFallback);
    assert.equal(disposition.httpFallbackEligible, expectedFallback);
    assert.equal(request.canRetryWithoutOutput, true);
  });
}

test("upload acknowledgement timeout on a fragmented internal prewarm is safe before generation", async context => {
  let pings = 0;
  const state = await fixture(context, { withProxy: false, failAt: 0, onPing() { pings += 1; },
    transportOptions: { maxMessageBytes: 384 * 1024, interruptiblePrewarmBytes: 384 * 1024,
      maxSessionBytes: 8 * 1024 * 1024, uploadAcknowledgementTimeoutMs: 60, prewarmTimeoutMs: 1200 } });
  const input = [220, 220, 300, 220].map((size, index) => message(`large history ${index}:${"x".repeat(size * 1024)}`));
  const operationId = "prewarm-fragment-acknowledgement";
  const request = state.transport.createRequestClient({ operationId, sessionKey: operationId, turnId: "first",
    headers: headersFor(operationId, "first"), payload: payloadFor(input), url: state.upstreamUrl }).request(state.upstreamUrl);
  request.on("error", () => {});
  request.on("response", stream => stream.resume());
  request.end();
  await until(() => state.transport.getOperation(operationId)?.state === "failed", "fragment acknowledgement timeout did not settle");
  const operation = state.transport.getOperation(operationId);
  assert.ok(pings > 0, `no upload checkpoint before ${operation.reasonCode}, ${state.packets.length} packets received`);
  assert.equal(state.packets.length, 2);
  assert.ok(state.packets.every(entry => entry.packet.generate === false));
  assert.equal(operation.wsErrorCode, "WS_PONG_TIMEOUT");
  assert.equal(operation.prewarmOnlyDisconnected, true);
  assert.equal(operation.prewarmHttpFallback, true);
  assert.equal(operation.requiresReconciliation, false);
});
