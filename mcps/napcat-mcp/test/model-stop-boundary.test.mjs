import assert from "node:assert/strict";
import { once } from "node:events";
import { readdirSync, readFileSync } from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import test from "node:test";
import { createCodexModelStreamProxy } from "../src/codex-model-stream-proxy.mjs";
import { createIncrementalResponsesTransport } from "../src/incremental-responses-transport.mjs";
import { createModelOperationLedger } from "../src/model-operation-ledger.mjs";
import { attachNativeResponsesRelay } from "../src/native-responses-ws-bridge.mjs";
import { createCompactionResultCheck, evaluateStopOrReconciliationBoundary as boundary, modelResponseEffect,
  modelEventCommitsClientOutput, modelLocalAttemptStop, requestMayRunExternalEffects } from "../src/model-stop-boundary.mjs";

const { WebSocket, WebSocketServer } = createRequire(import.meta.url)("ws");
const request = { type: "response.create", model: "fixture", input: [{ type: "message", role: "user",
  content: [{ type: "input_text", text: "boundary test" }] }], tools: [{ type: "web_search" }] };
const created = id => ({ type: "response.created", response: { id, status: "in_progress", output: [] } });
const completed = (id, output = []) => ({ type: "response.completed", response: { id, status: "completed", output } });
const textDelta = (id, delta) => ({ type: "response.output_text.delta", response_id: id, item_id: "assistant",
  output_index: 0, content_index: 0, delta });
const future = (id, extra = {}) => ({ type: "response.future.scheduler_snapshot", response_id: id,
  metadata: { source: "fixture" }, ...extra });

test("protection distinguishes committed work, possible configured writes, and a clean connection fault", () => {
  const clean = { retryable: true, discardConnection: true, acceptance: "accepted", transmission: "response_received" };
  assert.deepEqual(boundary(clean), { action: "retry_clean_connection", requiresReconciliation: false,
    canRetry: true, terminalPresentation: "idle" });
  for (const fact of ["visibleOutput", "executableToolDelivered", "hostedExecution", "existingProtection", "possibleExternalEffects"]) {
    assert.equal(boundary({ ...clean, [fact]: true }).requiresReconciliation, true, fact);
  }
  for (const fact of ["cancelled", "permanent", "retryExhausted"]) {
    const decision = boundary({ ...clean, [fact]: true });
    assert.equal(decision.canRetry, false, fact);
    assert.equal(decision.requiresReconciliation, false, fact);
  }
  assert.equal(boundary({ ...clean, possibleExternalEffects: true, acceptance: "not_sent" }).canRetry, true);
  assert.equal(boundary({ ...clean, cancelled: true, requiresRealCompaction: true }).terminalPresentation, "non_success");
  assert.equal(boundary({ ...clean, completed: true, hostedExecution: true }).action, "complete");
  assert.equal(boundary({ ...clean, completed: true, existingProtection: true }).requiresReconciliation, false);
  assert.equal(requestMayRunExternalEffects(request), false);
  assert.equal(requestMayRunExternalEffects({ ...request, tools: [{ type: "web_search_preview" },
    { type: "future_provider_tool" }, { type: "mcp", require_approval: "always" }] }), false);
  assert.equal(requestMayRunExternalEffects({ ...request, store: true }), true);
  assert.equal(requestMayRunExternalEffects({ ...request, background: true }), true);
  assert.equal(requestMayRunExternalEffects({ ...request, tools: [{ type: "mcp", require_approval: "never" }] }), true);
  assert.equal(modelResponseEffect({ type: "response.web_search_call.searching" }).hostedExecution, false);
  assert.equal(modelResponseEffect({ type: "response.mcp_call.in_progress" }).hostedExecution, true);
  assert.equal(modelResponseEffect({ type: "response.mcp_call_arguments.done", arguments: "{}" }).hostedExecution, false);
  assert.equal(modelResponseEffect({ type: "response.tool_search_call.in_progress" }).hostedExecution, false);
  assert.equal(modelResponseEffect(future("current"), { establishedResponseId: "current" }).opaqueControl, true);
  assert.equal(modelResponseEffect(future("early-unknown-id", { error: null, item: null })).opaqueControl, true);
  assert.equal(modelResponseEffect(future("wrong"), { establishedResponseId: "current" }).invalidFrame, true);
  assert.equal(modelResponseEffect(future("current", { item: { type: "mcp_call" } }),
    { establishedResponseId: "current" }).hostedExecution, true);
  assert.equal(modelLocalAttemptStop("ADAPTIVE_UPSTREAM_IDLE_TIMEOUT"), "reconnect");
  assert.equal(modelLocalAttemptStop("SSE_INVALID_RESPONSE_EVENT"), "reconnect");
  assert.equal(modelLocalAttemptStop("ADAPTIVE_WAIT_LIMIT"), "finish");
  assert.equal(modelLocalAttemptStop("ABORT_ERR"), null);
});

test("genuine compaction requires encrypted output, matching identities, and a real successful terminal", () => {
  const compaction = { type: "compaction", id: "compacted", encrypted_content: "encrypted-result" };
  const fixtures = [
    { frames: [created("current"), completed("current", [compaction])], success: true },
    { frames: [created("current"), completed("current")], success: false },
    { frames: [created("current"), completed("current", [{ ...compaction, encrypted_content: "  " }])], success: false },
    { frames: [created("current"), completed("wrong", [compaction])], success: false },
    { frames: [created("current"), { ...completed("current", [compaction]), error: { code: "failed" } }], success: false },
    { frames: [created("current"), completed("current", [compaction, compaction])], success: false },
  ];
  for (const { frames, success } of fixtures) {
    const check = createCompactionResultCheck();
    for (const event of frames) check.observe(event);
    assert.equal(check.completed(frames.at(-1)), success);
  }
});

test("source cannot set a literal reconciliation flag outside the single decision module", () => {
  const root = new URL("../src/", import.meta.url);
  const directProtection = /(?:\b(?:requiresReconciliation|recoveryReconciliationRequired)\b["']?|\[\s*["'](?:requiresReconciliation|recoveryReconciliationRequired)["']\s*\])\s*(?::|=(?!=)|\|\|=|&&=|\?\?=)\s*\(?\s*true\b/u;
  for (const sample of ["record.requiresReconciliation = true", "record['requiresReconciliation'] ||= true",
    "{'recoveryReconciliationRequired': true}", 'outcome["recoveryReconciliationRequired"] ??= (true)']) {
    assert.match(sample, directProtection);
  }
  for (const filename of readdirSync(root).filter(name => name.endsWith(".mjs") && name !== "model-stop-boundary.mjs")) {
    assert.doesNotMatch(readFileSync(new URL(filename, root), "utf8"), directProtection, filename);
  }
});

async function fixture(context, { onWs, onHttp, managedRecovery = true, upgrade = true, proxyOptions = {} } = {}) {
  const calls = [];
  const httpCalls = [];
  const ledger = [];
  const diagnostics = [];
  const upstream = http.createServer((incoming, outgoing) => {
    let raw = "";
    incoming.setEncoding("utf8");
    incoming.on("data", chunk => { raw += chunk; });
    incoming.on("end", () => {
      const call = { outgoing, input: JSON.parse(raw), headers: incoming.headers, index: httpCalls.length };
      httpCalls.push(call);
      if (onHttp) onHttp(call);
      else outgoing.writeHead(500).end();
    });
  });
  const ws = new WebSocketServer({ server: upstream });
  ws.on("connection", socket => socket.on("message", raw => {
    const call = { socket, input: JSON.parse(raw.toString()), index: calls.length, send: event => socket.send(JSON.stringify(event)) };
    calls.push(call);
    onWs?.(call);
  }));
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  const target = `127.0.0.1:${upstream.address().port}`;
  const proxy = createCodexModelStreamProxy({ port: 0, upstreamOrigin: `http://${target}`,
    internalMemoryStatePath: null, nativeWebSocketEnabled: upgrade, managedRecovery, managedRetryBaseMs: 12,
    nativeWsRetryOptions: { delayMs: 12, slowDelayMs: 12 }, firstProgressTimeoutMs: 5000, progressIdleTimeoutMs: 5000,
    ...(upgrade ? { incrementalUpstreamUrl: `ws://${target}/v1/responses`,
      incrementalTransport: createIncrementalResponsesTransport({ responseTimeoutMs: 5000 }) } : {}),
    onOperationStateChange: snapshot => ledger.push(snapshot), onEvent: event => diagnostics.push(event), ...proxyOptions });
  const { port } = await proxy.start();
  const metadata = { thread_id: "boundary-thread", turn_id: "boundary-turn", request_kind: "turn" };
  const clients = [];
  context.after(async () => {
    for (const socket of clients) socket.terminate();
    await proxy.stop();
    for (const socket of ws.clients) socket.terminate();
    await new Promise(resolve => ws.close(resolve));
    const closed = once(upstream, "close");
    upstream.close();
    upstream.closeAllConnections();
    await closed;
  });
  return { calls, httpCalls, ledger, proxy, diagnostics, async native(input = request) {
    const client = new WebSocket(`ws://127.0.0.1:${port}/v1/responses`,
      { headers: { "x-codex-turn-metadata": JSON.stringify(metadata) } });
    clients.push(client);
    const events = [];
    const done = new Promise(resolve => {
      client.on("message", raw => {
        const event = JSON.parse(raw.toString());
        events.push(event);
        if (["response.completed", "response.failed", "error"].includes(event.type)) resolve(events);
      });
      client.on("close", () => resolve(events));
      client.on("error", () => resolve(events));
    });
    await once(client, "open");
    client.send(JSON.stringify(input));
    return done;
  }, async sse(input = request, { path = "/v1/responses", kind = "turn" } = {}) {
    const { type: _type, ...payload } = input;
    const response = await fetch(`http://127.0.0.1:${port}${path}`, { method: "POST", signal: AbortSignal.timeout(8000),
      headers: { "content-type": "application/json", accept: "text/event-stream",
        "x-codex-turn-metadata": JSON.stringify({ ...metadata, request_kind: kind }) },
      body: JSON.stringify({ ...payload, stream: true }) });
    return { status: response.status, wire: await response.text() };
  } };
}

function publishReply(send, id) {
  send(created(id));
  send(future(id));
  send({ type: "response.output_item.added", response_id: id, output_index: 0,
    item: { type: "message", id: "assistant", role: "assistant", content: [] } });
  send(textDelta(id, "fresh result"));
  const item = { type: "message", id: "assistant", role: "assistant", content: [{ type: "output_text", text: "fresh result" }] };
  send({ type: "response.output_item.done", response_id: id, output_index: 0, item });
  send(completed(id, [item]));
}

for (const ingress of ["native", "sse"]) {
  test(`${ingress} discards a clean identity conflict and returns a single result after reconnect`,
    { timeout: 11000 }, async context => {
    const state = await fixture(context, { onWs({ send, index }) {
      if (!index) {
        send(future("untrusted-before-created", { error: null, item: null }));
        send(created("rejected-id"));
        send(future("foreign-id"));
      } else publishReply(send, "fresh-id");
    } });
    const result = await state[ingress]();
    const wire = result.wire ?? JSON.stringify(result);
    assert.equal(state.calls.length, 2);
    assert.notEqual(state.calls[0].socket, state.calls[1].socket);
    assert.match(wire, /fresh result/u);
    assert.match(wire, /response\.completed/u);
    assert.doesNotMatch(wire, /foreign-id|untrusted-before-created|future\.scheduler_snapshot|proxy_operation_recovery_protected/u);
    if (ingress === "native") assert.equal(result.find(event => event.type === "response.completed")?.response?.id, "rejected-id");
    else assert.doesNotMatch(wire, /rejected-id/u);
    assert.equal(state.proxy.status().operationLedger.protectedOperations, 0);
  });
}

test("managed native does not resend after a hosted write begins without visible text", { timeout: 11000 }, async context => {
  const state = await fixture(context, { onWs({ send, socket }) {
    send(created("protected"));
    send({ type: "response.mcp_call.in_progress", response_id: "protected", item_id: "external-operation" });
    setTimeout(() => socket.terminate(), 20);
  } });
  const events = await state.native();
  assert.equal(state.calls.length, 1);
  assert.ok(events.some(event => event.type === "response.completed" || event.type === "error"));
  assert.equal(state.proxy.status().operationLedger.protectedOperations, 1);
});

for (const ingress of ["native", "sse"]) {
  test(`${ingress} treats a declared live web search and search-only progress as replayable`,
    { timeout: 11000 }, async context => {
    const state = await fixture(context, { onWs({ send, socket, index }) {
      if (index) return publishReply(send, "after-search");
      send(created("search-attempt"));
      send({ type: "response.output_item.added", response_id: "search-attempt", output_index: 0,
        item: { type: "web_search_call", id: "abandoned-search", status: "in_progress" } });
      send({ type: "response.web_search_call.searching", response_id: "search-attempt", item_id: "abandoned-search" });
      setTimeout(() => socket.terminate(), 14);
    } });
    const result = await state[ingress]();
    assert.equal(state.calls.length, 2);
    assert.notEqual(state.calls[0].socket, state.calls[1].socket);
    assert.match(result.wire ?? JSON.stringify(result), /fresh result/u);
    assert.doesNotMatch(result.wire ?? JSON.stringify(result), /abandoned-search|仍待核实|仍待核对/u);
    assert.equal(state.proxy.status().operationLedger.protectedOperations, 0);
  });
}

test("two distinct invalid empty native connections safely fall back to HTTP", { timeout: 11000 }, async context => {
  const state = await fixture(context, { onWs({ send, socket, index }) {
    send(created(`dirty-${index}`));
    if (!index) socket.send("not-json");
    else send({ type: "response.content_part.added", response_id: "dirty-1", output_index: 65536,
      part: { type: "output_text", text: "unpublishable" } });
  }, onHttp({ outgoing, headers }) {
    assert.equal(headers["content-type"], "application/json");
    assert.equal(headers.accept, "text/event-stream");
    assert.notEqual(headers["openai-beta"], "");
    outgoing.writeHead(200, { "content-type": "text/event-stream" });
    publishReply(event => outgoing.write(`data: ${JSON.stringify(event)}\n\n`), "direct-good");
    outgoing.end();
  } });
  const events = await state.native();
  assert.equal(state.calls.length, 2);
  assert.notEqual(state.calls[0].socket, state.calls[1].socket);
  assert.equal(state.httpCalls.length, 1);
  assert.match(JSON.stringify(events), /fresh result/u);
  assert.doesNotMatch(JSON.stringify(events), /unpublishable|not-json|仍待核实/u);
  assert.equal(state.proxy.status().operationLedger.protectedOperations, 0);
});

test("native does not resend an executable tool delivered before the connection fault", { timeout: 11000 }, async context => {
  const state = await fixture(context, { onWs({ send, socket }) {
    send(created("tool-response"));
    const item = { type: "function_call", id: "external-tool", call_id: "original-call", name: "fixture", arguments: "{}", status: "completed" };
    send({ type: "response.output_item.done", response_id: "tool-response", output_index: 0, item });
    setTimeout(() => socket.terminate(), 20);
  } });
  const events = await state.native();
  assert.equal(state.calls.length, 1);
  assert.equal(events.filter(event => event.type === "response.output_item.done" && event.item?.call_id === "original-call").length, 1);
  assert.equal(state.proxy.status().operationLedger.protectedOperations, 1);
});

const reasoningDelta = responseId => ({ type: "response.reasoning_text.delta", response_id: responseId,
  item_id: "private-reasoning", output_index: 0, delta: "preliminary reasoning" });

for (const kind of ["FIRST_PROGRESS_TIMEOUT", "PROGRESS_IDLE_TIMEOUT", "ADAPTIVE_WAIT_LIMIT"]) {
  test(`HTTP-to-WS preserves ${kind} without inventing a user cancellation or a protected operation`,
    { timeout: 11000 }, async context => {
    const bounded = kind === "ADAPTIVE_WAIT_LIMIT";
    const state = await fixture(context, { proxyOptions: { firstProgressTimeoutMs: bounded ? 1500 : 180,
      firstLastProgressTimeoutMs: bounded ? 1500 : 180, progressIdleTimeoutMs: 180,
      reasoningProgressIdleTimeoutMs: 180, adaptiveWaitLimitMs: bounded ? 180 : 1700 }, onWs({ send, index }) {
      if (index) return publishReply(send, "after-timeout");
      send(created("before-timeout"));
      if (kind === "PROGRESS_IDLE_TIMEOUT") send(reasoningDelta("before-timeout"));
    } });
    const result = await state.sse();
    assert.equal(state.calls.length, bounded ? 1 : 2);
    if (!bounded) {
      assert.notEqual(state.calls[0].socket, state.calls[1].socket);
      assert.match(result.wire, /fresh result/u);
    }
    assert.doesNotMatch(result.wire, /before-timeout|preliminary reasoning|仍待核实|仍待核对/u);
    assert.ok(state.diagnostics.some(event => event.reason === kind));
    assert.equal(state.proxy.status().operationLedger.protectedOperations, 0);
  });
}

test("HTTP-to-WS retries an identified empty terminal after private reasoning", { timeout: 11000 }, async context => {
  const state = await fixture(context, { onWs({ send, index }) {
    if (index) return publishReply(send, "after-failed-terminal");
    send(created("before-failed-terminal"));
    send(reasoningDelta("before-failed-terminal"));
    send({ type: "response.failed", response: { id: "before-failed-terminal", status: "failed", output: [],
      error: { type: "server_error", code: "server_error", message: "fixture transient error" } } });
  } });
  const { wire } = await state.sse();
  assert.equal(state.calls.length, 2);
  assert.equal((wire.match(/"type":"response\.created"/gu) ?? []).length, 1);
  assert.match(wire, /fresh result/u);
  assert.doesNotMatch(wire, /before-failed-terminal|preliminary reasoning|仍待核实|仍待核对/u);
  assert.equal(state.proxy.status().operationLedger.protectedOperations, 0);
});

for (const ingress of ["native", "sse"]) {
  test(`${ingress} does not replay an unfamiliar output item that was forwarded`, { timeout: 11000 }, async context => {
    const item = { type: "container_call", id: "future-output", status: "completed" };
    const event = { type: "response.output_item.done", response_id: "future-response", output_index: 0, item };
    assert.equal(modelResponseEffect(event).hostedExecution, true);
    assert.equal(modelEventCommitsClientOutput(event), true);
    const state = await fixture(context, { onWs({ send, socket }) {
      send(created("future-response"));
      send(event);
      setTimeout(() => socket.terminate(), 20);
    } });
    const result = await state[ingress]();
    assert.equal(state.calls.length, 1);
    assert.match(result.wire ?? JSON.stringify(result), /future-output/u);
    assert.equal(state.proxy.status().operationLedger.protectedOperations, 1);
  });
}

test("native local-shell delivery is protected rather than offered as text continuation", { timeout: 11000 }, async context => {
  const item = { type: "local_shell_call", id: "shell-fixture", call_id: "shell-call", status: "completed",
    action: { type: "exec", command: ["fixture-not-executed"] } };
  const state = await fixture(context, { onWs({ send, socket }) {
    send(created("shell-response"));
    send({ type: "response.output_item.added", response_id: "shell-response", output_index: 0,
      item: { ...item, status: "in_progress" } });
    send({ type: "response.output_item.done", response_id: "shell-response", output_index: 0, item });
    setTimeout(() => socket.terminate(), 20);
  } });
  const events = await state.native();
  assert.equal(state.calls.length, 1);
  assert.equal(events.filter(event => event.type === "response.output_item.done" && event.item?.id === item.id).length, 1);
  assert.equal(state.diagnostics.some(event => event.type === "native_ws_client_continuation"), false);
  assert.equal(state.proxy.status().operationLedger.protectedOperations, 1);
  const ledger = createModelOperationLedger();
  ledger.begin("shell-operation", request);
  assert.equal(ledger.recordTool("shell-operation", item), false);
  assert.equal(ledger.get("shell-operation")?.requiresReconciliation, true);
  ledger.settle("shell-operation", { kind: "completed" });
  assert.equal(ledger.get("shell-operation"), null);
});

test("native background generation cannot continue as an ordinary text-only fault", { timeout: 11000 }, async context => {
  const state = await fixture(context, { onWs({ send, socket }) {
    send(created("background-response"));
    send(textDelta("background-response", "published background text"));
    setTimeout(() => socket.terminate(), 20);
  } });
  const events = await state.native({ ...request, background: true });
  assert.equal(state.calls.length, 1);
  assert.match(JSON.stringify(events), /published background text/u);
  assert.equal(state.diagnostics.some(event => event.type === "native_ws_client_continuation"), false);
  assert.equal(state.proxy.status().operationLedger.protectedOperations, 1);
});

test("a large read-only tool listing advances the idle timer without committing a tool", { timeout: 11000 }, async context => {
  const state = await fixture(context, { proxyOptions: { firstProgressTimeoutMs: 190,
    firstLastProgressTimeoutMs: 190, progressIdleTimeoutMs: 500, adaptiveWaitLimitMs: 3000 }, onWs({ send }) {
    const id = "read-only-search";
    send(created(id));
    send({ type: "response.mcp_list_tools.in_progress", response_id: id, item_id: "listing" });
    setTimeout(() => send({ type: "response.output_item.done", response_id: id, output_index: 0,
      item: { type: "mcp_list_tools", id: "listing", tools: [{ description: "f".repeat(70 * 1024) }] } }), 300);
    setTimeout(() => {
      send({ ...textDelta(id, "answer after large listing"), output_index: 1 });
      send(completed(id));
    }, 610);
  } });
  const { wire } = await state.sse();
  assert.equal(state.calls.length, 1);
  assert.ok(wire.includes("f".repeat(70 * 1024)));
  assert.match(wire, /answer after large listing/u);
  assert.equal(state.proxy.status().operationLedger.protectedOperations, 0);
});

test("direct SSE malformed bytes do not expose an abandoned response or replay protected results",
  { timeout: 11000 }, async context => {
  const state = await fixture(context, { upgrade: false, onHttp({ outgoing, index }) {
    outgoing.writeHead(200, { "content-type": "text/event-stream" });
    const send = event => outgoing.write(`data: ${JSON.stringify(event)}\n\n`);
    if (!index) {
      send(created("invalid-sse"));
      outgoing.end("data: {broken\n\n");
      return;
    }
    publishReply(send, "new-sse");
    outgoing.end();
  } });
  const response = await state.sse();
  assert.equal(state.httpCalls.length, 2);
  assert.match(response.wire, /fresh result/u);
  assert.doesNotMatch(response.wire, /invalid-sse|\{broken|future\.scheduler_snapshot/u);
  assert.equal(state.proxy.status().operationLedger.protectedOperations, 0);
});

test("buffered compaction does not forward a fake completed item", { timeout: 10000 }, async context => {
  const state = await fixture(context, { upgrade: false, managedRecovery: false, onHttp({ outgoing }) {
    outgoing.writeHead(200, { "content-type": "text/event-stream" });
    outgoing.end(`data: ${JSON.stringify(completed("invalid-compact", [{ type: "compaction", id: "fake" }]))}\n\n`);
  } });
  const result = await state.sse(request, { path: "/v1/responses/compact", kind: "compaction" });
  assert.ok(result.status >= 400);
  assert.doesNotMatch(result.wire, /response\.completed|invalid-compact/u);
});

test("buffered compaction reconnects after HTTP 502 without forwarding its failed body", { timeout: 10000 }, async context => {
  const state = await fixture(context, { upgrade: false, onHttp({ outgoing, index }) {
    if (!index) {
      outgoing.writeHead(502, { "content-type": "application/json" });
      outgoing.end(JSON.stringify({ error: { code: "bad_gateway", message: "not-for-downstream" } }));
      return;
    }
    const item = { type: "compaction", id: "genuine-item", encrypted_content: "encrypted-compacted-context" };
    outgoing.writeHead(200, { "content-type": "text/event-stream" });
    outgoing.end(`data: ${JSON.stringify(completed("genuine-compact", [item]))}\n\n`);
  } });
  const result = await state.sse(request, { path: "/v1/responses/compact", kind: "compaction" });
  assert.equal(state.httpCalls.length, 2);
  assert.equal(result.status, 200);
  assert.match(result.wire, /encrypted-compacted-context/u);
  assert.doesNotMatch(result.wire, /not-for-downstream|response\.failed/u);
  assert.equal(state.proxy.status().operationLedger.protectedOperations, 0);
});

test("the outer relay cannot finish a live response using a terminal for another ID", { timeout: 10000 }, async context => {
  const worker = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(worker, "listening");
  const server = http.createServer();
  let leaseCalls = 0;
  let failureCalls = 0;
  let requestCalls = 0;
  const relay = attachNativeResponsesRelay({ server, acquire: async () => {
    leaseCalls += 1;
    return { url: `ws://127.0.0.1:${worker.address().port}/v1/responses`,
      finishOrdinaryFailure() { failureCalls += 1; return null; } };
  } });
  worker.on("connection", socket => socket.on("message", () => {
    requestCalls += 1;
    socket.send(JSON.stringify(created("worker-current")));
    socket.send(JSON.stringify({ type: "response.failed",
      response: { id: "wrong-worker-id", status: "failed", output: [], error: { code: "safety_error" } } }));
    socket.send(JSON.stringify(completed("worker-current", [{ type: "message", id: "actual-reply", role: "assistant",
      content: [{ type: "output_text", text: "actual current result" }] }])));
  }));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const client = new WebSocket(`ws://127.0.0.1:${server.address().port}/v1/responses`);
  context.after(async () => {
    client.terminate();
    await relay.close();
    for (const socket of worker.clients) socket.terminate();
    await new Promise(resolve => worker.close(resolve));
    await new Promise(resolve => server.close(resolve));
  });
  const events = [];
  const result = new Promise(resolve => {
    client.on("message", raw => {
      const event = JSON.parse(raw.toString());
      events.push(event);
      if (["response.completed", "response.failed", "error"].includes(event.type)) resolve(event);
    });
    client.on("close", () => resolve(null));
  });
  await once(client, "open");
  client.send(JSON.stringify({ ...request, client_metadata: { "x-codex-turn-metadata":
    JSON.stringify({ thread_id: "relay-thread", turn_id: "relay-turn", request_kind: "turn" }) } }));
  assert.equal((await result)?.response?.id, "worker-current");
  assert.match(JSON.stringify(events), /actual current result/u);
  assert.doesNotMatch(JSON.stringify(events), /wrong-worker-id|safety_error/u);
  assert.equal(requestCalls, 1);
  assert.equal(leaseCalls, 1);
  assert.equal(failureCalls, 0);
});
