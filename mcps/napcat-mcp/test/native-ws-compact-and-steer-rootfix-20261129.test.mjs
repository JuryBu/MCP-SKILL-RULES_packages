import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import test from "node:test";
import { createRequire } from "node:module";
import { createCodexModelStreamProxy } from "../src/codex-model-stream-proxy.mjs";
import { createIncrementalResponsesTransport } from "../src/incremental-responses-transport.mjs";
import { createModelOperationLedger } from "../src/model-operation-ledger.mjs";

const { WebSocket, WebSocketServer } = createRequire(import.meta.url)("ws");
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

async function until(predicate, timeoutMs = 4000, label = "condition") {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) assert.fail(`Timed out waiting for ${label}`);
    await pause(5);
  }
}

const userMsg = text => ({ type: "message", role: "user", content: [{ type: "input_text", text }] });
const sendJson = (socket, value) => socket.send(JSON.stringify(value));
const interruptFailure = (response_id, extra = {}) => ({ type: "response.interrupt.failed", response_id,
  error: { code: "response_already_completed", message: "The owned response already completed" }, ...extra });

async function startWsProxyFixture(context, {
  onUpstreamMessage,
  onHttpRequest,
  durable = true,
  maxBufferedRequestBytes,
  nativeWebSocketEnabled = true,
  managedRecovery = true,
  managedRetryBaseMs = 20,
  maxNetworkRetries,
  nativeWsRetryOptions = { delayMs: 20, slowDelayMs: 5 },
  interruptTimeoutMs = 1500,
  interruptHandoffTimeoutMs = 2500,
  compactionAttemptTimeoutMs,
  transportResponseTimeoutMs = 5000,
  transportPacketLimit,
} = {}) {
  const upstream = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(upstream, "listening");
  const upstreamCalls = [];
  const upstreamInterrupts = [];
  const clients = [];
  const events = [];
  const ledgerSnapshots = [];

  upstream.on("connection", socket => {
    socket.on("message", bytes => {
      const packet = JSON.parse(bytes.toString("utf8"));
      if (packet.type === "response.interrupt") {
        upstreamInterrupts.push({ socket, packet });
        onUpstreamMessage?.({ socket, packet, isInterrupt: true, upstreamCalls, upstreamInterrupts });
        return;
      }
      const callIndex = upstreamCalls.length;
      const entry = { socket, packet, callIndex };
      upstreamCalls.push(entry);
      onUpstreamMessage?.({ socket, packet, isInterrupt: false, callIndex, entry, upstreamCalls, upstreamInterrupts });
    });
  });

  const wsUrl = `ws://127.0.0.1:${upstream.address().port}/v1/responses`;
  const httpServer = onHttpRequest ? http.createServer(onHttpRequest) : null;
  if (httpServer) {
    httpServer.listen(0, "127.0.0.1");
    await once(httpServer, "listening");
  }
  const httpOrigin = `http://127.0.0.1:${(httpServer ?? upstream).address().port}`;
  const transport = createIncrementalResponsesTransport({
    maxMessageBytes: transportPacketLimit,
    responseTimeoutMs: transportResponseTimeoutMs,
    interruptTimeoutMs,
    interruptHandoffTimeoutMs,
    compactionAttemptTimeoutMs,
  });

  const proxy = createCodexModelStreamProxy({
    port: 0,
    upstreamOrigin: httpOrigin,
    internalMemoryStatePath: null,
    maxBufferedRequestBytes,
    incrementalTransport: transport,
    incrementalUpstreamUrl: wsUrl,
    nativeWebSocketEnabled,
    ...(nativeWsRetryOptions ? { nativeWsRetryOptions } : {}),
    managedRecovery,
    managedRetryBaseMs,
    maxNetworkRetries,
    firstProgressTimeoutMs: 5000,
    progressIdleTimeoutMs: 5000,
    onEvent: event => events.push(event),
    onOperationStateChange: durable ? state => ledgerSnapshots.push(structuredClone(state)) : undefined,
  });
  const status = await proxy.start();

  const connectNative = async (metadata) => {
    const socket = new WebSocket(`ws://127.0.0.1:${status.port}/v1/responses`, {
      headers: { "x-codex-turn-metadata": JSON.stringify(metadata) },
    });
    const received = [];
    let closeInfo = null;
    socket.on("message", bytes => received.push(JSON.parse(bytes.toString("utf8"))));
    socket.on("close", (code, reason) => { closeInfo = { code, reason: reason?.toString("utf8") ?? "" }; });
    socket.on("error", () => {});
    clients.push(socket);
    await once(socket, "open");
    return { socket, received, get closeInfo() { return closeInfo; } };
  };

  const postHttp = (bodyObj, metadata, { path = "/backend-api/codex/responses", authorization = "Bearer fixture-token" } = {}) => {
    const raw = JSON.stringify(bodyObj);
    let incomingResponse = null;
    let bodyText = "";
    const req = http.request({
      hostname: "127.0.0.1",
      port: status.port,
      path,
      method: "POST",
      headers: {
        "content-type": "application/json",
        "content-length": Buffer.byteLength(raw),
        authorization,
        "x-codex-turn-metadata": JSON.stringify(metadata),
      },
    });
    const done = new Promise(resolve => {
      req.on("error", error => resolve({ error, bodyText }));
      req.on("response", res => {
        incomingResponse = res;
        res.setEncoding("utf8");
        res.on("data", chunk => { bodyText += chunk; });
        res.on("end", () => resolve({ statusCode: res.statusCode, bodyText }));
        res.on("error", error => resolve({ statusCode: res.statusCode, bodyText, error }));
      });
    });
    req.end(raw);
    return { req, done, get response() { return incomingResponse; }, get bodyText() { return bodyText; } };
  };

  context.after(async () => {
    for (const socket of clients) socket.terminate();
    await proxy.stop();
    if (httpServer) {
      httpServer.closeAllConnections();
      await new Promise(resolve => httpServer.close(resolve));
    }
    for (const socket of upstream.clients) socket.terminate();
    await new Promise(resolve => upstream.close(resolve));
    assert.equal(transport.status().active, 0, "transport active leak");
    assert.equal(transport.status().queued, 0, "transport queued leak");
    assert.equal(transport.status().receiving, 0, "transport receiving leak");
    assert.equal(transport.status().retainedBytes, 0, "transport retainedBytes leak");
    assert.equal(proxy.status().activeRequests, 0, "proxy activeRequests leak");
    assert.equal(proxy.status().requestBuffer.usedBytes, 0, "proxy requestBuffer leak");
  });

  return { proxy, transport, status, upstream, upstreamCalls, upstreamInterrupts, events, ledgerSnapshots, connectNative, postHttp };
}

const steerImage = { type: "input_image", image_url: "data:image/png;base64,AAAA", detail: "high" };
const imageMessage = { type: "message", role: "user", content: [steerImage] };
const sourceImageMessage = { ...imageMessage, content: [
  { ...steerImage, image_url: "data:image/png;base64," + "A".repeat(1100000) },
] };
const annotatedMessage = { type: "message", role: "user", content: [
  { type: "input_text", text: "check this", metadata: { source: "upload" } }, steerImage,
  { type: "input_text", text: "and preserve order" },
] };

for (const scenario of [
  { toolType: "function_call", full: true },
  { toolType: "custom_tool_call" },
  { toolType: "function_call" },
  { toolType: "custom_tool_call", restart: true },
  { toolType: "function_call", complete: true },
  { toolType: "custom_tool_call", complete: true },
  { toolType: "function_call", complete: true, reject: "mismatched result" },
  { toolType: "function_call", complete: true, reject: "result alone" },
  { toolType: "function_call", complete: true, reject: "missing result" },
  { toolType: "function_call", complete: true, reject: "duplicate result" },
  { toolType: "function_call", complete: true, reject: "non-user suffix" },
  { toolType: "function_call", complete: true, reject: "stored successor" },
  { toolType: "function_call", complete: true, reject: "other connection" },
  { toolType: "custom_tool_call", complete: true, steer: [imageMessage], label: "image alone" },
  { toolType: "function_call", complete: true, steer: [annotatedMessage], label: "mixed content" },
  { toolType: "function_call", complete: true, steer: [userMsg("first"), userMsg("second")], label: "queued users" },
  { toolType: "function_call", complete: true, steer: [imageMessage, annotatedMessage], label: "queued images" },
  { toolType: "function_call", complete: true, reject: "empty image" },
  { toolType: "function_call", complete: true, reject: "hidden call" },
  { toolType: "function_call", complete: true, reject: "foreign role in queue" },
  { toolType: "function_call", complete: true, reject: "malformed metadata" },
  { toolType: "function_call", complete: true, reject: "invalid image detail" },
  { toolType: "function_call", complete: true, reject: "unexpected argument" },
  { toolType: "custom_tool_call", refusal: true, steer: [imageMessage], label: "image refusal" },
  { toolType: "function_call", complete: true, accessError: true, steer: [annotatedMessage, imageMessage], label: "mixed access error" },
  { toolType: "custom_tool_call", refusal: true, queued: true, label: "queued after refusal" },
  { toolType: "function_call", complete: true, accessError: true, queued: true, label: "queued after access error" },
  { toolType: "function_call", complete: true, source: true, label: "streamed image after tool" },
  { toolType: "custom_tool_call", complete: true, source: true, label: "streamed queue", steer: [userMsg("first"), sourceImageMessage] },
  { toolType: "function_call", complete: true, source: true, reject: "mismatched result", label: "streamed wrong tool" },
  { toolType: "function_call", complete: true, source: true, reject: "missing result", label: "streamed missing tool" },
  { toolType: "function_call", complete: true, source: true, reject: "stored successor", label: "streamed store" },
  { toolType: "function_call", complete: true, source: true, reject: "foreign role in queue", label: "streamed foreign role" },
  { toolType: "function_call", complete: true, source: true, reject: "other connection", label: "streamed other connection" },
  { toolType: "custom_tool_call", refusal: true, source: true, label: "streamed image after refusal" },
  { toolType: "function_call", complete: true, accessError: true, source: true, label: "streamed image after access error" },
  { toolType: "custom_tool_call", refusal: true },
  { toolType: "function_call", complete: true, accessError: true },
]) {
  const { toolType, complete, full, restart, refusal, accessError, reject, queued, label } = scenario;
  const fault = refusal ? "explicit refusal" : accessError ? "access error" : restart ? 1012 : 1006;
  const expectation = reject ? "blocks " + reject : refusal || accessError ? "keeps one stop" : "continues without replay";
  test(`native steer after ${complete ? "complete" : "partial"} ${toolType} and ${fault} (${full ? "full" : "incremental"}) ${expectation}${label ? " - " + label : ""}`, async context => {
    const metadata = { thread_id: "partial-steer-thread", turn_id: "partial-steer-turn", request_kind: "turn" };
    const responseId = "resp_partial_steer";
    const reasoning = { type: "reasoning", id: "rs_steer", summary: [], encrypted_content: "fixture", status: "completed" };
    const message = { type: "message", id: "msg_steer", role: "assistant", phase: "commentary", status: "completed",
      content: [{ type: "output_text", text: "existing progress" }] };
    const custom = toolType === "custom_tool_call";
    const tool = { type: toolType, id: "call_item", call_id: "call_steer", name: "fixture", status: "completed",
      [custom ? "input" : "arguments"]: "a".repeat(746) };
    const resultItem = { type: toolType + "_output", call_id: tool.call_id, output: "ran once" };
    const initial = userMsg("first message");
    const correction = userMsg("change course now");
    const steer = scenario.steer ?? [scenario.source ? sourceImageMessage : correction];
    const httpCalls = [];
    const sendFailure = socket => sendJson(socket, { type: "error", error: refusal
      ? { type: "invalid_request_error", code: "invalid_request_error", message: "Request blocked." }
      : { type: "service_unavailable_error", message: "Unable to verify model access right now. Please retry." } });
    const state = await startWsProxyFixture(context, {
      maxBufferedRequestBytes: scenario.source ? 65536 : undefined,
      onHttpRequest: scenario.source ? async (request, response) => {
        const chunks = [];
        for await (const chunk of request) chunks.push(chunk);
        httpCalls.push(JSON.parse(Buffer.concat(chunks)));
        const id = "resp_followup";
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.write("data: " + JSON.stringify({ type: "response.created", response: { id, status: "in_progress", output: [] } }) + "\n\n");
        response.end("data: " + JSON.stringify({ type: "response.completed", response: { id, status: "completed", output: [] } }) + "\n\n");
      } : undefined,
      onUpstreamMessage({ socket, isInterrupt, callIndex }) {
        if (isInterrupt && (refusal || accessError)) return sendFailure(socket);
        if (isInterrupt) return restart ? socket.close(1012) : socket.terminate();
        const id = callIndex ? "resp_followup" : responseId;
        sendJson(socket, { type: "response.created", response: { id, status: "in_progress", output: [] } });
        if (callIndex) {
          sendJson(socket, { type: "response.completed", response: { id, status: "completed",
            output: [{ ...message, phase: "final_answer", id: "msg_followup", content: [{ type: "output_text", text: "changed course" }] }] } });
          return;
        }
        sendJson(socket, { type: "response.output_item.added", output_index: 0, item: { ...reasoning, status: "in_progress" } });
        sendJson(socket, { type: "response.output_item.done", output_index: 0, item: reasoning });
        sendJson(socket, { type: "response.output_item.added", output_index: 1, item: { ...message, status: "in_progress", content: [] } });
        sendJson(socket, { type: "response.output_text.delta", output_index: 1, content_index: 0, item_id: message.id, delta: message.content[0].text });
        sendJson(socket, { type: "response.output_item.done", output_index: 1, item: message });
        sendJson(socket, { type: "response.output_item.added", output_index: 2, item: { type: toolType, id: "call_item",
          call_id: "call_steer", name: "fixture", status: "in_progress", [custom ? "input" : "arguments"]: "" } });
        sendJson(socket, { type: custom ? "response.custom_tool_call_input.delta" : "response.function_call_arguments.delta",
          output_index: 2, item_id: "call_item", delta: "a".repeat(746) });
        if (complete) sendJson(socket, { type: "response.output_item.done", output_index: 2, item: tool });
      },
    });
    const client = await state.connectNative(metadata);
    const common = { type: "response.create", model: "fixture-model", store: false,
      client_metadata: { "x-codex-turn-metadata": JSON.stringify(metadata) } };
    sendJson(client.socket, { ...common, input: [initial] });
    await until(() => client.received.some(event => event.item?.id === message.id && event.type === "response.output_item.done"));
    if (complete) await until(() => client.received.some(event => event.item?.id === tool.id && event.type === "response.output_item.done"));
    else await pause(40);
    if (queued) sendFailure(state.upstreamCalls[0].socket);
    else sendJson(client.socket, { type: "response.interrupt", response_id: responseId, mode: "discard_partial_items" });
    const terminal = event => ["response.incomplete", "response.completed", "response.failed", "error"].includes(event.type);
    await until(() => client.received.some(terminal) || client.closeInfo);
    const result = client.received.find(terminal);
    const operationId = state.events.find(event => event.type === "native_ws_interrupt" && event.accepted)?.operationId;
    assert.equal(state.upstreamInterrupts.length, queued ? 0 : 1);
    assert.equal(state.upstreamCalls.length, 1);
    const additions = complete ? [resultItem, ...steer] : steer;
    if (refusal || accessError) {
      assert.equal(result.type, "response.completed");
      sendJson(client.socket, { ...common, previous_response_id: responseId, input: additions });
      await until(() => client.received.filter(terminal).length === 2 || client.closeInfo);
      const notices = client.received.filter(event => event.type === "response.output_item.done" && event.item.id.startsWith("msg_proxy_"));
      assert.equal(notices.length, 1);
      assert.equal(client.received.filter(terminal)[1]?.type, "response.completed");
      assert.deepEqual(client.received.filter(terminal)[1].response.output, []);
      assert.equal(httpCalls.length, 0);
      assert.match(notices[0].item.content[0].text, refusal ? /上游拦截/ : /核验模型访问权限/);
      assert.equal(state.upstreamCalls.length, 1);
      assert.equal(state.proxy.status().operationLedger.protectedOperations, 1);
      return;
    }
    assert.equal(result?.type, "response.incomplete");
    assert.equal(result.response.incomplete_details.reason, "interrupted");
    const expected = complete ? [reasoning, message, tool] : [reasoning, message];
    assert.deepEqual(result.response.output.map(item => item.id), expected.map(item => item.id));
    assert.equal(state.proxy.status().operationLedger.protectedOperations, Number(Boolean(complete)));
    assert.equal(client.received.filter(event => event.type === "response.output_item.done" && event.item?.id === tool.id).length, Number(Boolean(complete)));
    if (!complete) assert.equal(client.received.some(event => event.item?.id === tool.id || event.item_id === tool.id), false);
    assert.equal(state.transport.getOperation(operationId)?.canRetry, false);
    if (complete) {
      const pending = state.ledgerSnapshots.at(-1).entries[0][1];
      assert.equal(pending.requiresReconciliation, true);
      assert.equal(pending.clientContinuation, undefined);
      assert.equal(pending.reconciliationProof.tools.length, 1);
    }
    if (reject) {
      const peer = reject === "other connection" ? await state.connectNative(metadata) : client;
      const packet = { ...common, previous_response_id: responseId, input: additions };
      if (reject === "mismatched result") packet.input[0] = { ...resultItem, call_id: "unrelated" };
      if (reject === "missing result") packet.input.shift();
      if (reject === "duplicate result") packet.input.unshift(resultItem);
      if (reject === "result alone") packet.input.pop();
      if (reject === "non-user suffix") packet.input[1] = { ...correction, role: "developer" };
      if (reject === "empty image") packet.input[1] = { ...correction, content: [{ ...steerImage, image_url: " " }] };
      if (reject === "hidden call") packet.input[1] = { ...correction, content: [steerImage, tool] };
      if (reject === "foreign role in queue") packet.input.splice(1, 0, { ...correction, role: "assistant" });
      if (reject === "malformed metadata") packet.input[1] = { ...correction, content: [{ ...steerImage, metadata: [] }] };
      if (reject === "invalid image detail") packet.input[1] = { ...correction, content: [{ ...steerImage, detail: 10 }] };
      if (reject === "unexpected argument") packet.input[1] = { ...correction, content: [{ ...steerImage, arguments: "{}" }] };
      if (reject === "stored successor") packet.store = true;
      sendJson(peer.socket, packet);
      await until(() => peer.received.filter(terminal).length === (peer === client ? 2 : 1) || peer.closeInfo);
      assert.equal(state.upstreamCalls.length, 1);
      assert.equal(httpCalls.length, 0);
      assert.equal(state.proxy.status().operationLedger.protectedOperations, 1);
      return;
    }
    sendJson(client.socket, full ? { ...common, input: [initial, ...expected, ...additions] }
      : { ...common, previous_response_id: responseId, input: additions });
    await until(() => client.received.filter(terminal).length === 2 || client.closeInfo);
    assert.equal(state.upstreamCalls.length + httpCalls.length, 2);
    const followup = scenario.source ? httpCalls[0] : state.upstreamCalls[1].packet;
    assert.equal(followup.previous_response_id ?? null, null);
    assert.deepEqual(followup.input.slice(-additions.length), additions);
    if (!full) assert.equal(followup.input[1].status, undefined);
    assert.deepEqual(followup.input.map(item => item.id ?? item.type),
      [initial, ...expected, ...additions].map(item => item.id ?? item.type));
    assert.equal(client.received.filter(terminal)[1]?.response.id, "resp_followup");
    assert.equal(JSON.stringify(client.received).includes("msg_proxy_"), false);
    assert.equal(state.proxy.status().operationLedger.protectedOperations, 0);
  });
}

for (const variant of ["same", "changed arguments", "new call", "new turn"]) {
  test(`native tool id across completed responses: ${variant}`, async context => {
    const metadata = { thread_id: "repeat-thread", turn_id: "first-turn", request_kind: "turn" };
    const common = { type: "response.create", model: "fixture", stream: true, store: false,
      client_metadata: { "x-codex-turn-metadata": JSON.stringify(metadata) } };
    const items = [0, 1].map(index => ({ type: "function_call", name: "fixture", id: "function-" + index,
      call_id: variant === "new call" && index ? "new-id" : "same-id",
      arguments: variant === "changed arguments" && index ? '{"value":1}' : "{}", status: "completed" }));
    const state = await startWsProxyFixture(context, {
      onUpstreamMessage({ socket, callIndex }) {
        const item = items[callIndex];
        if (!item) return socket.terminate();
        const id = "response-" + callIndex;
        sendJson(socket, { type: "response.created", response: { id, status: "in_progress", output: [] } });
        sendJson(socket, { type: "response.output_item.done", response_id: id, output_index: 0, item });
        sendJson(socket, { type: "response.completed", response: { id, status: "completed", output: [item] } });
      },
    });
    const client = await state.connectNative(metadata);
    const terminal = event => event.type === "response.completed" || event.type === "response.failed" || event.type === "error";
    sendJson(client.socket, { ...common, input: [userMsg("begin")] });
    await until(() => client.received.some(terminal));
    if (variant === "new turn") common.client_metadata["x-codex-turn-metadata"] = JSON.stringify({ ...metadata, turn_id: "second-turn" });
    sendJson(client.socket, { ...common, previous_response_id: "response-0",
      input: [{ type: "function_call_output", call_id: "same-id", output: "one execution" }] });
    await until(() => client.closeInfo || client.received.filter(terminal).length === 2);
    const calls = client.received.filter(event => event.type === "response.output_item.done" && event.item.call_id);
    const repeated = !variant.startsWith("new");
    assert.deepEqual(calls.map(event => event.item), repeated ? items.slice(0, 1) : items);
    assert.equal(client.received.some(event => event.response?.output?.some(item => item.id === "function-1")), !repeated);
    if (repeated) {
      const notices = client.received.filter(event => event.type === "response.output_item.done" && event.item.id.startsWith("msg_proxy_"));
      assert.equal(notices.length, 1);
      assert.match(notices[0].item.content[0].text, /相同编号的工具调用/);
    }
    assert.equal(state.upstreamCalls.length, 2);
  });
}

for (const variant of ["reset", "eof", "two tools", "after text", "refusal", "access check", "partial arguments",
  "dynamic known", "dynamic unknown", "dynamic unsupported", "dynamic changed", "dynamic new turn",
  "dynamic streamed", "dynamic streamed unsupported", "dynamic duplicate",
  "trailing bytes", "bad id", "wrong arguments", "undeclared", "external effects", "owner interrupt", "undurable"]) {
  test(`native HTTP buffered handoff: ${variant}`, async context => {
    const metadata = { thread_id: "held-thread", turn_id: "held-turn", request_kind: "turn" };
    const common = { type: "response.create", store: variant === "external effects", model: "fixture", stream: true,
      tools: [{ type: "function", name: "fixture" }, { type: "custom", name: "fixtureCustom" }],
      client_metadata: { "x-codex-turn-metadata": JSON.stringify(metadata) } };
    const initial = userMsg("a".repeat(24000));
    const dynamic = variant.startsWith("dynamic");
    const prior = { type: "function_call", id: "fc_prior", call_id: "call_prior", name: "fixture",
      status: "completed", arguments: "{}" };
    const priorResult = { type: "function_call_output", call_id: prior.call_id, output:
      (variant.endsWith("unsupported") ? "unsupported call: fixture" : "ok") + " ".repeat(variant.includes("streamed") ? 1100000 : 24000) };
    const embedded = { type: "additional_tools", role: "developer",
      tools: [{ type: "namespace", name: "functions", tools: [{ type: "custom", name: "exec" }] }] };
    const intro = [embedded, userMsg("start")];
    if (dynamic) delete common.tools;
    const tools = [{ type: "function_call", id: "fc_one", call_id: "call_one", name: variant === "undeclared" ? "unknown" : "fixture",
      arguments: "{}", status: "completed" }];
    if (variant === "two tools") tools.push({ type: "custom_tool_call", id: "ct_two", call_id: "call_two", name: "fixtureCustom",
      input: "local", status: "completed" });
    const text = { type: "message", id: "msg_before", role: "assistant", status: "completed", phase: "commentary",
      content: [{ type: "output_text", text: "before tool" }] };
    const history = variant === "after text" ? [text] : [];
    const calls = [];
    const state = await startWsProxyFixture(context, {
      durable: variant !== "undurable",
      maxBufferedRequestBytes: variant.includes("streamed") ? 65536 : undefined,
      transportPacketLimit: 16384,
      onUpstreamMessage({ socket, callIndex }) {
        if (!dynamic || callIndex) return;
        const id = "resp_prior";
        sendJson(socket, { type: "response.created", response: { id, status: "in_progress", output: [] } });
        sendJson(socket, { type: "response.output_item.done", response_id: id, output_index: 0, item: prior });
        sendJson(socket, { type: "response.completed", response: { id, status: "completed", output: [prior] } });
      },
      async onHttpRequest(request, response) {
        const chunks = [];
        for await (const chunk of request) chunks.push(chunk);
        calls.push(JSON.parse(Buffer.concat(chunks)));
        const id = "resp_held_" + calls.length;
        const send = event => response.write("data: " + JSON.stringify({ ...event, response_id: id }) + "\n\n");
        response.writeHead(200, { "content-type": "text/event-stream" });
        send({ type: "response.created", response: { id, status: "in_progress", output: [] } });
        if (calls.length > 1) {
          send({ type: "response.completed", response: { id, status: "completed", output: [] } });
          response.end();
          return;
        }
        if (history.length) send({ type: "response.output_item.done", output_index: 0, item: text });
        for (const [offset, tool] of tools.entries()) {
          const output_index = offset + history.length;
          const custom = tool.type === "custom_tool_call";
          send({ type: "response.output_item.added", output_index,
            item: { ...tool, status: "in_progress", [custom ? "input" : "arguments"]: "" } });
          send({ type: custom ? "response.custom_tool_call_input.delta" : "response.function_call_arguments.delta",
            item_id: tool.id, output_index, delta: custom ? tool.input : variant === "wrong arguments" ? "[]" : "{" });
          if (variant !== "partial arguments") send({ type: "response.output_item.done", output_index,
            item: variant === "bad id" ? { ...tool, call_id: "wrong" } : tool });
        }
        if (variant === "owner interrupt") return;
        if (variant === "refusal" || variant === "access check") {
          send({ type: "error", error: variant === "refusal"
            ? { type: "invalid_request_error", code: "invalid_request_error", message: "Request blocked." }
            : { type: "service_unavailable_error", message: "Unable to verify model access right now. Please retry." } });
          response.end();
          return;
        }
        if (variant === "trailing bytes") response.write("data: {");
        if (variant === "eof") response.end();
        else setTimeout(() => response.destroy(), 30);
      },
    });
    const client = await state.connectNative(metadata);
    const terminal = event => ["response.completed", "response.incomplete", "response.failed", "error"].includes(event.type);
    const hasPrior = dynamic && variant !== "dynamic unknown";
    if (hasPrior) {
      sendJson(client.socket, { ...common, input: intro });
      await until(() => client.received.some(terminal));
      assert.equal(client.received.filter(event => event.type === "response.output_item.done" && event.item.id === prior.id).length, 1);
      client.received.length = 0;
      if (variant === "dynamic changed") tools[0].name = "different";
      if (variant === "dynamic duplicate") tools[0].call_id = prior.call_id;
      if (variant === "dynamic new turn") common.client_metadata["x-codex-turn-metadata"] = JSON.stringify({ ...metadata, turn_id: "new-turn" });
      sendJson(client.socket, { ...common, previous_response_id: "resp_prior", input: [priorResult] });
    } else sendJson(client.socket, { ...common, input: dynamic ? [embedded, initial] : [initial] });
    if (variant === "owner interrupt") {
      await until(() => client.received.some(event => event.type === "response.function_call_arguments.delta"));
      sendJson(client.socket, { type: "response.interrupt", response_id: "resp_held_1", mode: "discard_partial_items" });
    }
    await until(() => client.closeInfo || client.received.some(terminal));
    const delivered = client.received.filter(event => event.type === "response.output_item.done" && event.item.call_id);
    const notices = client.received.filter(event => event.type === "response.output_item.done" && event.item.id.startsWith("msg_proxy_"));
    assert.equal(calls.length, 1);
    assert.equal(state.upstreamCalls.length, Number(hasPrior));
    if (!["reset", "eof", "two tools", "after text", "dynamic known", "dynamic streamed"].includes(variant)) {
      assert.equal(delivered.length, 0);
      assert.equal(client.received.some(event => event.response?.output?.some(item => item.call_id)), false);
      assert.equal(state.events.some(event => event.type === "native_ws_tool_handoff"), false);
      if (variant === "owner interrupt") assert.equal(client.received.find(terminal)?.type, "response.incomplete");
      if (variant === "dynamic duplicate") assert.match(notices[0].item.content[0].text, /相同编号的工具调用/);
      if (["dynamic unknown", "dynamic changed", "dynamic new turn", "dynamic unsupported", "dynamic streamed unsupported", "undeclared"].includes(variant)) {
        assert.equal(notices.length, 1);
        const message = notices[0].item.content[0].text;
        assert.match(message, /暂存的工具调用未交付/);
        assert.doesNotMatch(message, /请继续|已执行|调用已发出/);
      }
      if (variant === "refusal" || variant === "access check") {
        assert.equal(notices.length, 1);
        const body = notices[0].item.content[0].text;
        assert.match(body, variant === "refusal" ? /上游拦截/ : /核验模型访问权限/);
        assert.doesNotMatch(body, /请继续|调用已发出|Request blocked|Please retry/);
      }
      return;
    }
    assert.deepEqual(delivered.map(event => event.item), tools);
    assert.deepEqual(client.received.find(terminal)?.response?.output, [...history, ...tools]);
    assert.equal(notices.length, 0);
    assert.equal(state.ledgerSnapshots.at(-1).entries[0][1].clientContinuation.toolCount, tools.length);
    await until(() => client.closeInfo);
    assert.equal(client.closeInfo.code, 1000);
    const results = tools.map(tool => ({ type: tool.type + "_output", call_id: tool.call_id, output: "once" }));
    const peer = await state.connectNative(metadata);
    const prefix = hasPrior ? [...intro, prior, priorResult] : [initial];
    const continuation = { ...common, input: [...prefix, ...history, ...tools, ...results] };
    sendJson(peer.socket, continuation);
    await until(() => peer.received.some(terminal));
    assert.equal(peer.received.find(terminal).response.id, "resp_held_2");
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[1].input, continuation.input);
    sendJson(peer.socket, continuation);
    await until(() => peer.closeInfo || peer.received.filter(terminal).length === 2);
    assert.equal(calls.length, 2);
  });
}

for (const variant of ["completed text", "open text", "buffered tool", "partial tool", "large image after buffered tool", "large original with buffered tool"]) {
  test(`native HTTP steer preserves completed history: ${variant}`, async context => {
    const metadata = { thread_id: "http-steer", turn_id: "http-steer-turn", request_kind: "turn" };
    const common = { type: "response.create", model: "fixture-model", store: false, stream: true,
      client_metadata: { "x-codex-turn-metadata": JSON.stringify(metadata) } };
    const buffered = variant.includes("buffered tool");
    const source = variant.startsWith("large");
    const first = userMsg("x".repeat(variant.startsWith("large original") ? 1100000 : 26000));
    const steer = variant.startsWith("large image") ? sourceImageMessage : annotatedMessage;
    const reasoning = { type: "reasoning", id: "rs_http", status: "completed", summary: [], encrypted_content: "opaque" };
    const message = { type: "message", id: "msg_http", role: "assistant", status: "completed", phase: "commentary",
      content: [{ type: "output_text", text: "known text" }] };
    const tool = { type: "function_call", id: "http_item", call_id: "http_tool", name: "fixture", arguments: "{}", status: "completed" };
    const input = [steer];
    const calls = [];
    const state = await startWsProxyFixture(context, {
      transportPacketLimit: 16384,
      maxBufferedRequestBytes: source ? 65536 : undefined,
      async onHttpRequest(request, response) {
        const chunks = [];
        for await (const chunk of request) chunks.push(chunk);
        calls.push(JSON.parse(Buffer.concat(chunks)));
        const id = "resp_http_" + calls.length;
        const send = event => response.write("data: " + JSON.stringify({ ...event, response_id: id }) + "\n\n");
        response.writeHead(200, { "content-type": "text/event-stream" });
        send({ type: "response.created", response: { id, status: "in_progress", output: [] } });
        if (calls.length > 1) {
          send({ type: "response.completed", response: { id, status: "completed", output: [] } });
          response.end();
          return;
        }
        send({ type: "response.output_item.added", output_index: 0, item: { ...reasoning, status: "in_progress" } });
        send({ type: "response.output_item.done", output_index: 0, item: reasoning });
        send({ type: "response.output_item.added", output_index: 1, item: { ...message, status: "in_progress", content: [] } });
        send({ type: "response.output_text.delta", output_index: 1, content_index: 0, item_id: message.id, delta: message.content[0].text });
        if (variant === "open text") return;
        send({ type: "response.output_item.done", output_index: 1, item: message });
        if (variant === "completed text") return;
        send({ type: "response.output_item.added", output_index: 2, item: { ...tool, status: "in_progress", arguments: "" } });
        send({ type: "response.function_call_arguments.delta", output_index: 2, item_id: tool.id, delta: "{" });
        if (buffered) send({ type: "response.output_item.done", output_index: 2, item: tool });
      },
    });
    const client = await state.connectNative(metadata);
    const terminal = event => ["response.completed", "response.incomplete", "response.failed", "error"].includes(event.type);
    sendJson(client.socket, { ...common, input: [first] });
    await until(() => client.closeInfo || client.received.some(event => terminal(event) || (variant.includes("tool")
      ? event.type === "response.function_call_arguments.delta" : variant === "open text"
        ? event.type === "response.output_text.delta" : event.type === "response.output_item.done" && event.item.id === message.id)), 6000, "first HTTP output");
    assert.equal(calls.length, 1);
    const id = client.received.find(event => event.type === "response.created")?.response.id;
    assert.ok(id);
    sendJson(client.socket, { type: "response.interrupt", response_id: id, mode: "discard_partial_items" });
    await until(() => client.closeInfo || client.received.some(terminal));
    const interrupted = client.received.find(terminal);
    assert.equal(interrupted?.type, "response.incomplete");
    sendJson(client.socket, { ...common, previous_response_id: id, input });
    await until(() => client.closeInfo || client.received.filter(terminal).length > 1, 6000, "HTTP follow-up");
    assert.deepEqual({ calls: calls.length, history: interrupted.response.output.map(item => item.id),
      toolDeliveries: client.received.filter(event => event.type === "response.output_item.done" && event.item.id === tool.id).length,
      end: client.received.filter(terminal).at(-1)?.response?.id },
    { calls: 2, history: [reasoning.id, message.id],
      toolDeliveries: 0, end: "resp_http_2" }, JSON.stringify(state.events.filter(event => event.type.includes("native_"))
      .map(event => [event.type, event.code, event.reason, event.failureReasonCode, event.outcome])));
    const history = calls[1].input;
    assert.equal(history[1].id, reasoning.id);
    assert.equal(history[1].encrypted_content, reasoning.encrypted_content);
    assert.equal(history[1].status, undefined);
    assert.equal(history[2].content[0].text, "known text");
    assert.equal(history.filter(item => item.type === tool.type).length, 0);
    assert.deepEqual(history.slice(-input.length), input);
    assert.equal(state.upstreamCalls.length, 0);
    assert.equal(state.proxy.status().operationLedger.protectedOperations, 0);
  });
}

test("Case 1a (managedRecovery=true): native WS compaction close 1012 after output_item.added(compaction) silently reconnects on same peer without locking ledger", async context => {
  const metadata = { thread_id: "compact-1012-managed-thread", turn_id: "compact-1012-turn", request_kind: "compaction" };
  const payload = {
    type: "response.create",
    generate: true,
    model: "fixture-model",
    input: [userMsg("long history item 1"), userMsg("long history item 2")],
    client_metadata: { "x-codex-turn-metadata": JSON.stringify(metadata) },
  };
  const state = await startWsProxyFixture(context, {
    managedRecovery: true,
    managedRetryBaseMs: 20,
    nativeWsRetryOptions: null, // production defaults (30s fast cooldown) must NOT stall managed compaction reconnect!
    onUpstreamMessage({ socket, callIndex, isInterrupt }) {
      if (isInterrupt) return;
      const responseId = `resp_compact_${callIndex + 1}`;
      sendJson(socket, { type: "response.created", response: { id: responseId, status: "in_progress", output: [] } });
      if (callIndex === 0) {
        sendJson(socket, {
          type: "response.output_item.added",
          output_index: 0,
          item: { type: "compaction", id: "cmp_partial_1", status: "in_progress" },
        });
        setTimeout(() => socket.close(1012, "service restart"), 15);
        return;
      }
      const compactItem = { type: "compaction", id: "cmp_final_2", encrypted_content: "opaque_encrypted_summary_v2" };
      sendJson(socket, { type: "response.output_item.added", output_index: 0, item: { type: "compaction", id: "cmp_final_2" } });
      sendJson(socket, { type: "response.output_item.done", output_index: 0, item: compactItem });
      sendJson(socket, {
        type: "response.completed",
        response: { id: responseId, status: "completed", output: [compactItem] },
      });
    },
  });

  const t0 = Date.now();
  const client = await state.connectNative(metadata);
  sendJson(client.socket, payload);
  await until(() => client.received.some(e => e.type === "response.completed"), 4000, "managed compaction silent reconnect");
  const elapsedMs = Date.now() - t0;

  assert.ok(elapsedMs < 3000, `managed compaction reconnect should be fast, got ${elapsedMs}ms`);
  assert.equal(state.upstreamCalls.length, 2);
  assert.equal(client.received.filter(e => e.type === "response.output_item.added").length, 1);
  assert.equal(client.received.some(e => e.item?.id?.startsWith("msg_proxy_")), false);
  const completedFrame = client.received.find(e => e.type === "response.completed");
  assert.equal(completedFrame?.response?.output?.[0]?.encrypted_content, "opaque_encrypted_summary_v2");
  assert.equal(state.proxy.status().operationLedger.protectedOperations, 0);
});

test("Case 1b (managedRecovery=false, production retryGate defaults): native WS compaction close 1012 releases ledger and immediate client retry bypasses 30s stall", async context => {
  const metadata = { thread_id: "compact-1012-passthrough-thread", turn_id: "compact-1012-turn", request_kind: "compaction" };
  const payload = {
    type: "response.create",
    generate: true,
    model: "fixture-model",
    input: [userMsg("long history")],
    client_metadata: { "x-codex-turn-metadata": JSON.stringify(metadata) },
  };
  const state = await startWsProxyFixture(context, {
    managedRecovery: false,
    nativeWsRetryOptions: null, // production defaults (30s fast cooldown)
    onUpstreamMessage({ socket, callIndex, isInterrupt }) {
      if (isInterrupt) return;
      const responseId = `resp_compact_pt_${callIndex + 1}`;
      sendJson(socket, { type: "response.created", response: { id: responseId, status: "in_progress", output: [] } });
      if (callIndex === 0) {
        sendJson(socket, {
          type: "response.output_item.added",
          output_index: 0,
          item: { type: "compaction", id: "cmp_partial_pt", status: "in_progress" },
        });
        setTimeout(() => socket.close(1012, "service restart"), 15);
        return;
      }
      const compactItem = { type: "compaction", id: "cmp_pt_2", encrypted_content: "opaque_pt_ok" };
      sendJson(socket, { type: "response.output_item.added", output_index: 0, item: { type: "compaction", id: "cmp_pt_2" } });
      sendJson(socket, { type: "response.output_item.done", output_index: 0, item: compactItem });
      sendJson(socket, { type: "response.completed", response: { id: responseId, status: "completed", output: [compactItem] } });
    },
  });

  const first = await state.connectNative(metadata);
  sendJson(first.socket, payload);
  await until(() => first.received.some(e => e.type === "error") && state.proxy.status().activeRequests === 0, 4000, "passthrough compaction error");
  assert.equal(first.received.some(e => e.type === "response.output_item.added"), false);
  assert.equal(state.proxy.status().operationLedger.protectedOperations, 0);

  const t0 = Date.now();
  const retry = await state.connectNative(metadata);
  sendJson(retry.socket, payload);
  await until(() => retry.received.some(e => e.type === "response.completed"), 4000, "passthrough retry completed");
  assert.ok(Date.now() - t0 < 2000, "1012 compaction retry must not stall 30s in retryGate");
  assert.equal(retry.received.find(e => e.type === "response.completed")?.response?.output?.[0]?.encrypted_content, "opaque_pt_ok");
});

test("Case 2: native WS compaction terminated (1006) after output_item.done or failed with internal_error/flex_unavailable recovers cleanly without locking ledger", async context => {
  for (const mode of ["close_1006", "internal_error", "flex_unavailable"]) {
    const metadata = { thread_id: `compact-${mode}-thread`, turn_id: "turn-1", request_kind: "compaction" };
    const payload = {
      type: "response.create",
      generate: true,
      model: "fixture-model",
      input: [userMsg("history")],
      client_metadata: { "x-codex-turn-metadata": JSON.stringify(metadata) },
    };
    const state = await startWsProxyFixture(context, {
      managedRecovery: true,
      managedRetryBaseMs: 20,
      onUpstreamMessage({ socket, callIndex, isInterrupt }) {
        if (isInterrupt) return;
        const responseId = `resp_compact_${mode}_${callIndex + 1}`;
        const compactItem = { type: "compaction_summary", id: `cmp_${callIndex + 1}`, encrypted_content: `enc_${callIndex + 1}` };
        sendJson(socket, { type: "response.created", response: { id: responseId, status: "in_progress", output: [] } });
        sendJson(socket, { type: "response.in_progress", response: { id: responseId, status: "in_progress", output: [compactItem] } });
        sendJson(socket, { type: "response.output_item.added", output_index: 0, item: { type: "compaction_summary", id: compactItem.id } });
        sendJson(socket, { type: "response.output_item.done", output_index: 0, item: compactItem });
        if (callIndex === 0) {
          if (mode === "close_1006") {
            setTimeout(() => socket.terminate(), 10);
          } else {
            sendJson(socket, {
              type: "response.failed",
              response: { id: responseId, status: "failed", output: [], error: { code: mode, message: `Transient ${mode}` } },
            });
          }
          return;
        }
        sendJson(socket, { type: "response.completed", response: { id: responseId, status: "completed", output: [compactItem] } });
      },
    });

    const client = await state.connectNative(metadata);
    sendJson(client.socket, payload);
    await until(() => client.received.some(e => e.type === "response.completed"), 4000, `${mode} compaction recovered`);
    assert.equal(state.upstreamCalls.length, 2, `${mode} should recover on 2nd attempt`);
    assert.equal(client.received.find(e => e.type === "response.completed")?.response?.output?.[0]?.encrypted_content, "enc_2");
    assert.equal(state.proxy.status().operationLedger.protectedOperations, 0);
  }
});

test("native compaction progress permits the same peer to reconnect past sixteen disconnects", { timeout: 20000 }, async context => {
  const metadata = { thread_id: "compact-native-progress", turn_id: "turn-1", request_kind: "compaction" };
  const state = await startWsProxyFixture(context, {
    managedRetryBaseMs: 10,
    onUpstreamMessage({ socket, callIndex, isInterrupt }) {
      if (isInterrupt) return;
      const responseId = `resp_compact_progress_${callIndex}`;
      const item = { type: "compaction_summary", id: `cmp_progress_${callIndex}`, encrypted_content: "opaque-final" };
      const progressItemId = `cmp_control_${callIndex}`;
      sendJson(socket, { type: "response.created", sequence_number: 0, response: { id: responseId, status: "in_progress", output: [] } });
      sendJson(socket, { type: "response.in_progress", sequence_number: 1, response: { id: responseId, status: "in_progress", output: [] } });
      sendJson(socket, { type: "response.compaction.compacting", sequence_number: 2, output_index: 0, item_id: progressItemId,
        stream_id: "fixture-stream", event_id: `fixture-event-${callIndex}`, obfuscation: "noise", agent: { agent_name: "compactor" },
        ...(callIndex % 2 ? { response_id: responseId } : {}) });
      sendJson(socket, { type: "response.compaction.compacting", sequence_number: 3, output_index: 0, item_id: progressItemId });
      if (callIndex < 17) {
        setTimeout(() => socket.terminate(), 8);
        return;
      }
      sendJson(socket, { type: "response.output_item.added", sequence_number: 4, output_index: 0, item: { type: item.type, id: item.id } });
      sendJson(socket, { type: "response.output_item.done", sequence_number: 5, output_index: 0, item });
      sendJson(socket, { type: "response.completed", sequence_number: 6, response: { id: responseId, status: "completed", output: [item] } });
    },
  });
  const client = await state.connectNative(metadata);
  sendJson(client.socket, { type: "response.create", generate: true, model: "fixture-model", store: false,
    input: [userMsg("history")], client_metadata: { "x-codex-turn-metadata": JSON.stringify(metadata) } });
  await until(() => client.received.some(event => ["error", "response.failed", "response.completed"].includes(event.type)),
    16000, "compaction after continuing reconnect");
  assert.equal(client.received.at(-1).type, "response.completed");
  assert.equal(client.received.at(-1).response.output[0].encrypted_content, "opaque-final");
  assert.equal(client.received.filter(event => event.type === "response.created").length, 1);
  assert.equal(client.received.filter(event => event.type === "response.in_progress").length, 1);
  assert.equal(client.received.filter(event => event.type === "response.compaction.compacting").length, 1);
  assert.deepEqual(client.received.map(event => event.sequence_number), [0, 1, 2, 3, 4, 5]);
  assert.notEqual(client.received.find(event => event.type === "response.compaction.compacting").item_id,
    client.received.at(-1).response.output[0].id);
  assert.equal(state.upstreamCalls.length, 18);
  assert.equal(state.proxy.status().operationLedger.protectedOperations, 0);
});

for (const protection of ["embedded_item", "embedded_output", "unknown_field", "nested_agent_payload", "mistyped_stream_id", "store_requested"]) {
  test(`malformed compaction progress is discarded without hiding committed work: ${protection}`, async context => {
    const metadata = { thread_id: `compact-native-progress-${protection}`, turn_id: "turn-1", request_kind: "compaction" };
    const state = await startWsProxyFixture(context, {
      onUpstreamMessage({ socket, isInterrupt, callIndex }) {
        if (isInterrupt) return;
        const responseId = `resp_progress_${protection}_${callIndex}`;
        sendJson(socket, { type: "response.created", response: { id: responseId, status: "in_progress", output: [] } });
        if (callIndex > 0) {
          sendJson(socket, { type: "response.completed", response: { id: responseId, status: "completed",
            output: [{ type: "compaction", id: "good-summary", encrypted_content: "actual-encrypted-fixture" }] } });
          return;
        }
        const event = { type: "response.compaction.compacting", sequence_number: 1, output_index: 0, item_id: "cmp-fixture" };
        if (protection === "embedded_item") event.item = { id: "tool-fixture", type: "mcp_call", status: "in_progress" };
        if (protection === "embedded_output") event.response = { id: responseId, output: [{ type: "message", content: "not progress" }] };
        if (protection === "unknown_field") event.delta = "not progress";
        if (protection === "nested_agent_payload") event.agent = { agent_name: "fixture", input: "not progress" };
        if (protection === "mistyped_stream_id") event.stream_id = ["fixture"];
        sendJson(socket, event);
        setTimeout(() => socket.terminate(), 8);
      },
    });
    const client = await state.connectNative(metadata);
    sendJson(client.socket, { type: "response.create", generate: true, model: "fixture-model", store: protection === "store_requested",
      input: [userMsg("history")], client_metadata: { "x-codex-turn-metadata": JSON.stringify(metadata) } });
    await until(() => client.received.some(event => ["response.completed", "response.failed", "error"].includes(event.type))
      && state.proxy.status().activeRequests === 0);
    const blocked = protection === "embedded_item" || protection === "store_requested";
    assert.equal(state.upstreamCalls.length, blocked ? 1 : 2);
    assert.equal(state.proxy.status().operationLedger.protectedOperations, Number(blocked));
    assert.equal(client.received.find(event => event.type === "response.completed")?.response.output[0]?.encrypted_content,
      blocked ? undefined : "actual-encrypted-fixture");
    assert.doesNotMatch(JSON.stringify(client.received), /not progress/u);
  });
}

test("an explicit proxy network retry limit applies to compaction", async context => {
  assert.throws(() => createCodexModelStreamProxy({ maxNetworkRetries: 0 }), /maxNetworkRetries/u);
  const metadata = { thread_id: "compact-retry-limit", turn_id: "turn-1", request_kind: "compaction" };
  const state = await startWsProxyFixture(context, {
    maxNetworkRetries: 2,
    managedRetryBaseMs: 10,
    onUpstreamMessage({ socket, callIndex, isInterrupt }) {
      if (isInterrupt) return;
      sendJson(socket, { type: "response.created", response: { id: `resp_limit_${callIndex}`, status: "in_progress", output: [] } });
      sendJson(socket, { type: "response.compaction.compacting", sequence_number: 1, output_index: 0, item_id: "cmp-limit" });
      setTimeout(() => socket.terminate(), 8);
    },
  });
  const client = await state.connectNative(metadata);
  sendJson(client.socket, { type: "response.create", model: "fixture-model", store: false,
    input: [userMsg("history")], client_metadata: { "x-codex-turn-metadata": JSON.stringify(metadata) } });
  await until(() => state.upstreamCalls.length >= 3 && state.proxy.status().activeRequests === 0, 3000, "explicit retry budget exhausted");
  assert.equal(state.upstreamCalls.length, 3);
  assert.equal(client.received.some(event => event.type === "response.completed"), false);
});

test("cancelling a compaction during reconnect prevents another request", async context => {
  const metadata = { thread_id: "compact-progress-cancel", turn_id: "turn-1", request_kind: "compaction" };
  const state = await startWsProxyFixture(context, {
    managedRetryBaseMs: 160,
    onUpstreamMessage({ socket, isInterrupt }) {
      if (isInterrupt) return;
      sendJson(socket, { type: "response.created", response: { id: "resp_cancel_progress", status: "in_progress", output: [] } });
      sendJson(socket, { type: "response.compaction.compacting", sequence_number: 1, output_index: 0, item_id: "cmp_cancel" });
      setTimeout(() => socket.terminate(), 8);
    },
  });
  const client = await state.connectNative(metadata);
  sendJson(client.socket, { type: "response.create", generate: true, model: "fixture-model", store: false,
    input: [userMsg("history")], client_metadata: { "x-codex-turn-metadata": JSON.stringify(metadata) } });
  await until(() => state.events.some(event => event.type === "model_recovery_state"
    && event.phase === "waiting" && event.retryAction === "reconnect"));
  state.proxy.cancelNativeTurn({ threadId: metadata.thread_id, turnId: metadata.turn_id });
  await until(() => state.proxy.status().activeRequests === 0);
  await pause(210);
  assert.equal(state.upstreamCalls.length, 1);
  assert.equal(state.proxy.status().operationLedger.protectedOperations, 0);
});

test("compaction progress does not restart a compaction whose hard deadline expired", async context => {
  const metadata = { thread_id: "compact-progress-hard-deadline", turn_id: "turn-1", request_kind: "compaction" };
  const state = await startWsProxyFixture(context, {
    compactionAttemptTimeoutMs: 150,
    onUpstreamMessage({ socket, isInterrupt }) {
      if (isInterrupt) return;
      sendJson(socket, { type: "response.created", response: { id: "resp_progress_deadline", status: "in_progress", output: [] } });
      let sequenceNumber = 1;
      const timer = setInterval(() => sendJson(socket, { type: "response.compaction.compacting", sequence_number: sequenceNumber++,
        output_index: 0, item_id: "cmp_deadline" }), 18);
      socket.once("close", () => clearInterval(timer));
    },
  });
  const client = await state.connectNative(metadata);
  sendJson(client.socket, { type: "response.create", generate: true, model: "fixture-model", store: false,
    input: [userMsg("history")], client_metadata: { "x-codex-turn-metadata": JSON.stringify(metadata) } });
  await until(() => client.received.some(event => event.type === "error") && state.proxy.status().activeRequests === 0);
  await pause(60);
  assert.equal(state.upstreamCalls.length, 1);
  assert.equal(client.received.some(event => event.type === "response.completed"), false);
  assert.ok(state.events.some(event => event.type === "native_ws_failure_diagnostic"
    && event.rawCode === "WS_TERMINAL_TIMEOUT" && event.retryableWithoutDelivery === false));
});

async function assertHttpWsCancellationCanSteer(context, automaticCompaction, { lateControl, liveFailure } = {}) {
  const completionOvertakesInterrupt = Boolean(lateControl);
  const metadata = { thread_id: "steer-http-ws-thread", turn_id: "steer-http-ws-turn", request_kind: "turn" };
  const state = await startWsProxyFixture(context, {
    onUpstreamMessage({ socket, packet, callIndex, isInterrupt }) {
      if (isInterrupt) {
        if (liveFailure) return;
        setTimeout(() => {
          sendJson(socket, {
            type: completionOvertakesInterrupt ? "response.completed" : "response.incomplete",
            response: completionOvertakesInterrupt ? { id: packet.response_id, status: "completed", output: [] }
              : { id: packet.response_id, status: "incomplete", incomplete_details: { reason: "interrupted" }, output: [] },
          });
        }, 60);
        return;
      }
      const responseId = `resp_steer_${callIndex + 1}`;
      if (callIndex === 1 && completionOvertakesInterrupt) {
        sendJson(socket, { ...interruptFailure("resp_steer_1"), ...lateControl });
      }
      sendJson(socket, { type: "response.created", response: { id: responseId, status: "in_progress", output: [] } });
      sendJson(socket, { type: "response.in_progress", response: { id: responseId, status: "in_progress", output: [] } });
      sendJson(socket, { type: "codex.rate_limits", rate_limits: { primary: 50 } });
      if (callIndex === 0) {
        if (automaticCompaction) sendJson(socket, { type: "response.compaction.compacting",
          sequence_number: 2, output_index: 0, item_id: "auto_compaction_before_cancel" });
        return;
      }
      sendJson(socket, { type: "response.output_item.added", output_index: 0, item: { type: "message", id: "msg_ok", role: "assistant", status: "in_progress", content: [] } });
      sendJson(socket, { type: "response.output_text.delta", item_id: "msg_ok", output_index: 0, content_index: 0, delta: "steer accepted cleanly" });
      sendJson(socket, {
        type: "response.output_item.done",
        output_index: 0,
        item: { type: "message", id: "msg_ok", role: "assistant", status: "completed", content: [{ type: "output_text", text: "steer accepted cleanly" }] },
      });
      sendJson(socket, {
        type: "response.completed",
        response: { id: responseId, status: "completed", output: [{ type: "message", id: "msg_ok", role: "assistant", status: "completed", content: [{ type: "output_text", text: "steer accepted cleanly" }] }] },
      });
    },
  });

  const first = state.postHttp({ model: "fixture-model", stream: true, input: [userMsg("initial prompt")] }, metadata);
  await until(() => state.upstreamCalls.length === 1 && first.response
    && (!automaticCompaction || state.events.some(event => event.type === "compaction_control_passthrough")),
  4000, "first response is open before it delivers output");

  first.req.destroy();
  await first.done;
  await until(() => state.events.some(e => e.type === "turn_attempt_finished" && e.kind === "cancelled"), 4000, "first request cancelled");
  assert.equal(state.proxy.status().operationLedger.protectedOperations, 0);

  const second = state.postHttp({
    model: "fixture-model",
    stream: true,
    input: [userMsg("initial prompt"), userMsg("steered follow-up message")],
  }, metadata);
  if (liveFailure) {
    await until(() => state.upstreamInterrupts.length === 1 && state.transport.status().queued === 1, 1000, "steer is queued while the old response drains");
    const { socket, packet } = state.upstreamInterrupts[0];
    sendJson(socket, interruptFailure(packet.response_id, { status: "in_progress", error: null, reason: null }));
    if (liveFailure === "disconnect") {
      socket.close(1012, "owned failure before terminal");
    } else sendJson(socket, { type: "response.completed", response: { id: packet.response_id, status: "completed", output: [] } });
  }
  const secondResult = await second.done;
  assert.equal(secondResult.statusCode, 200);
  assert.match(secondResult.bodyText, /steer accepted cleanly/);
  assert.match(secondResult.bodyText, /response\.completed/);
  assert.doesNotMatch(secondResult.bodyText, /msg_proxy_|proxy_operation_recovery_protected|上游结果尚未核实|先前请求的恢复记录已保留/);
  assert.equal(state.upstreamCalls.length, 2);
  assert.equal(state.upstreamInterrupts.length, 1);
  if (liveFailure === "disconnect") assert.notEqual(state.upstreamCalls[1].socket, state.upstreamCalls[0].socket);
  else if (completionOvertakesInterrupt || liveFailure) {
    assert.equal(state.upstreamCalls[1].socket, state.upstreamCalls[0].socket);
    assert.equal(state.upstreamCalls[1].packet.previous_response_id, "resp_steer_1");
    assert.doesNotMatch(secondResult.bodyText, /response\.(?:interrupt\.(?:failed|accepted)|output_item\.interrupted)/);
  }
  assert.equal(state.proxy.status().operationLedger.protectedOperations, 0);
}

test("Case 3: HTTP + real transport cancels an open response before any output and preserves steer",
  context => assertHttpWsCancellationCanSteer(context, false));

test("HTTP-to-WebSocket can cancel an ordinary turn after automatic compaction progress without locking its ledger",
  context => assertHttpWsCancellationCanSteer(context, true));

test("late interrupt failure after HTTP cancellation drain does not stop its successor", { timeout: 10000 },
  context => assertHttpWsCancellationCanSteer(context, false, { lateControl: {} }));

test("late interrupt acceptance after HTTP cancellation drain does not stop its successor", { timeout: 10000 },
  context => assertHttpWsCancellationCanSteer(context, false, { lateControl: { type: "response.interrupt.accepted", error: null } }));

test("bound live interrupt failure waits for the real completion before releasing the HTTP steer", { timeout: 10000 },
  context => assertHttpWsCancellationCanSteer(context, false, { liveFailure: "complete" }));

test("bound live interrupt failure then disconnect moves the queued HTTP steer to a new session", { timeout: 10000 },
  context => assertHttpWsCancellationCanSteer(context, false, { liveFailure: "disconnect" }));

for (const scenario of [
  { name: "uses the genuine response completion", interruptSent: true, completion: true },
  { name: "does not repost an explicitly interrupted empty response after a disconnect", interruptSent: true },
  { name: "does not lock the ledger on a clean client close with no work", interruptSent: true, clientClose: true },
  { name: "protects stored work even on a clean client close", interruptSent: true, clientClose: true, store: true },
  { name: "protects hosted tool work even on a clean client close", interruptSent: true, clientClose: true, hostedTool: true },
  { name: "does not leave a lock if the client closes while an unbound control is rejected", interruptSent: false, clientClose: true },
  { name: "rejects an unbound control and continues on a fresh connection", interruptSent: false },
]) {
  test(`native live interrupt failure ${scenario.name}`, async context => {
    const metadata = { thread_id: "native-live-feedback", turn_id: "native-live-feedback-turn", request_kind: "turn" };
    const responseId = "owned-live-interrupt-response";
    const state = await startWsProxyFixture(context, {
      onUpstreamMessage({ socket, isInterrupt, callIndex }) {
        if (isInterrupt) sendJson(socket, interruptFailure(responseId, { status: "in_progress", error: null }));
        else {
          const id = callIndex ? "fresh-live-response" : responseId;
          sendJson(socket, { type: "response.created", response: { id, status: "in_progress", output: [] } });
          if (callIndex) sendJson(socket, { type: "response.completed", response: { id, status: "completed",
            output: [{ type: "message", id: "fresh-live-message", role: "assistant",
              content: [{ type: "output_text", text: "real reply after discarding the control" }] }] } });
        }
      },
    });
    const client = await state.connectNative(metadata);
    sendJson(client.socket, { type: "response.create", model: "fixture-model", store: scenario.store === true,
      input: [userMsg("active owned turn")], client_metadata: { "x-codex-turn-metadata": JSON.stringify(metadata) } });
    await until(() => client.received.some(event => event.type === "response.created"));
    const socket = state.upstreamCalls[0].socket;
    if (!scenario.interruptSent) {
      sendJson(socket, interruptFailure(responseId, { status: "in_progress", error: null }));
      if (scenario.clientClose) {
        client.socket.close(1000, "fixture user cancelled");
        await until(() => client.closeInfo?.code === 1000 && state.proxy.status().activeRequests === 0);
        assert.equal(state.upstreamCalls.length, 1);
      } else {
        await until(() => client.received.some(event => event.type === "response.completed"));
        assert.match(JSON.stringify(client.received), /real reply after discarding the control/u);
        assert.equal(state.upstreamCalls.length, 2);
        assert.notEqual(state.upstreamCalls[0].socket, state.upstreamCalls[1].socket);
      }
      assert.equal(client.received.some(event => event.type === "response.interrupt.failed"), false);
      assert.equal(state.proxy.status().operationLedger.protectedOperations, 0);
      return;
    }
    sendJson(client.socket, { type: "response.interrupt", response_id: responseId, mode: "discard_partial_items" });
    await until(() => client.received.some(event => event.type === "response.interrupt.failed"), 4000, "live control reaches the client");
    assert.equal(client.received.some(event => event.type === "response.completed"), false);
    assert.equal(state.upstreamInterrupts.length, Number(scenario.interruptSent));
    if (scenario.completion) {
      const operationId = state.events.find(event => event.type === "native_ws_interrupt" && event.accepted)?.operationId;
      assert.ok(operationId);
      assert.equal(state.transport.getOperation(operationId)?.recoveryReconciliationRequired, false);
      sendJson(socket, { type: "response.completed", response: { id: responseId, status: "completed",
        output: [{ type: "message", id: "owned-real-message", role: "assistant", status: "completed",
          content: [{ type: "output_text", text: "owned response completed normally" }] }] } });
      await until(() => client.received.some(event => event.type === "response.completed"), 4000, "actual upstream completion");
      assert.equal(client.received.find(event => event.type === "response.completed").response.output[0].content[0].text,
        "owned response completed normally");
      assert.equal(state.transport.getOperation(operationId)?.state, "completed");
      assert.equal(state.proxy.status().operationLedger.protectedOperations, 0);
      assert.equal(state.upstreamCalls.length, 1);
      return;
    }
    if (scenario.clientClose) {
      if (scenario.hostedTool) {
        sendJson(socket, { type: "response.output_item.added", response_id: responseId, output_index: 0,
          item: { type: "mcp_call", id: "owned-hosted-tool", status: "in_progress" } });
        await until(() => client.received.some(event => event.item?.id === "owned-hosted-tool"), 4000, "hosted tool is observed");
      }
      client.socket.close(1000, "owned client closed normally");
      await until(() => client.closeInfo?.code === 1000 && state.proxy.status().activeRequests === 0, 4000, "client close and release");
      assert.equal(state.proxy.status().operationLedger.protectedOperations, Number(scenario.store || scenario.hostedTool || !scenario.interruptSent));
      if (scenario.interruptSent) {
        const operationId = state.events.find(event => event.type === "native_ws_interrupt" && event.accepted)?.operationId;
        const original = state.transport.getOperation(operationId);
        assert.equal(original?.state, "cancelled");
        assert.equal(original.canRetry, false, "the original upstream operation cannot be replayed");
        assert.equal(original.requiresReconciliation, Boolean(scenario.store || scenario.hostedTool));
      }
      assert.equal(state.upstreamCalls.length, 1);
      return;
    }
    socket.terminate();
    await until(() => state.events.some(event => event.type === "native_ws_failure_diagnostic"));
    const failure = state.events.find(event => event.type === "native_ws_failure_diagnostic");
    assert.equal(failure.progressObserved, false);
    assert.equal(state.transport.getOperation(failure.operationId)?.recoveryReconciliationRequired, false);
    assert.equal(state.transport.getOperation(failure.operationId)?.closeCode, 1006);
    await until(() => state.proxy.status().activeRequests === 0);
    assert.equal(state.upstreamCalls.length, 1);
    assert.equal(state.proxy.status().operationLedger.protectedOperations, 0);
  });
}

test("ordinary native WebSocket automatic compaction waits for a differently identified assistant item", async context => {
  const metadata = { thread_id: "ordinary-auto-compact-ws", turn_id: "turn-1", request_kind: "turn" };
  const text = "first actual output after automatic compaction";
  let finishTimer;
  context.after(() => clearTimeout(finishTimer));
  const state = await startWsProxyFixture(context, {
    transportResponseTimeoutMs: 220, compactionAttemptTimeoutMs: 1400,
    onUpstreamMessage({ socket, isInterrupt }) {
      if (isInterrupt) return;
      const response = { id: "auto-compact-response", status: "in_progress", output: [] };
      sendJson(socket, { type: "response.created", sequence_number: 0, response });
      sendJson(socket, { type: "response.compaction.compacting", sequence_number: 1, output_index: 0, item_id: "automatic-progress-placeholder" });
      finishTimer = setTimeout(() => {
        if (socket.readyState !== WebSocket.OPEN) return;
        const item = { type: "message", id: "ordinary-final-item", role: "assistant", status: "completed",
          content: [{ type: "output_text", text }] };
        sendJson(socket, { type: "response.output_item.added", sequence_number: 2, output_index: 0,
          item: { ...item, status: "in_progress", content: [] } });
        sendJson(socket, { type: "response.output_item.done", sequence_number: 3, output_index: 0, item });
        sendJson(socket, { type: "response.completed", sequence_number: 4, response: { ...response, status: "completed", output: [item] } });
      }, 430);
    },
  });
  const client = await state.connectNative(metadata);
  sendJson(client.socket, { type: "response.create", model: "fixture-model", store: false,
    input: [userMsg("history")], client_metadata: { "x-codex-turn-metadata": JSON.stringify(metadata) } });
  await until(() => client.received.some(event => ["response.completed", "response.failed", "error"].includes(event.type)));
  const terminal = client.received.at(-1);
  assert.equal(terminal.type, "response.completed");
  assert.equal(terminal.response.output[0]?.content[0]?.text, text);
  assert.equal(state.upstreamCalls.length, 1);
  assert.equal(state.proxy.status().operationLedger.protectedOperations, 0);
});

test("Case 3b: concurrent steer claim preemption on real incrementalTransport succeeds without ledger lock", async context => {
  const metadata = { thread_id: "steer-preempt-thread", turn_id: "steer-preempt-turn", request_kind: "turn" };
  const state = await startWsProxyFixture(context, {
    onUpstreamMessage({ socket, packet, callIndex, isInterrupt }) {
      if (isInterrupt) {
        sendJson(socket, {
          type: "response.incomplete",
          response: { id: packet.response_id, status: "incomplete", incomplete_details: { reason: "interrupted" }, output: [] },
        });
        return;
      }
      const responseId = `resp_preempt_${callIndex + 1}`;
      sendJson(socket, { type: "response.created", response: { id: responseId, status: "in_progress", output: [] } });
      if (callIndex === 0) {
        sendJson(socket, { type: "response.output_text.delta", item_id: "msg_partial", output_index: 0, content_index: 0, delta: "partial text before steer" });
        return;
      }
      sendJson(socket, {
        type: "response.completed",
        response: { id: responseId, status: "completed", output: [{ type: "message", id: "msg_preempt_ok", role: "assistant", status: "completed", content: [{ type: "output_text", text: "preempt successor ok" }] }] },
      });
    },
  });

  const first = state.postHttp({ model: "fixture-model", stream: true, input: [userMsg("base")] }, metadata);
  await until(() => state.upstreamCalls.length === 1 && first.bodyText.includes("partial text before steer"), 4000, "first partial text");

  const successor = state.postHttp({ model: "fixture-model", stream: true, input: [userMsg("base"), userMsg("new steer")] }, metadata);
  const successorResult = await successor.done;
  await first.done;

  assert.equal(successorResult.statusCode, 200);
  assert.match(successorResult.bodyText, /preempt successor ok/);
  assert.doesNotMatch(successorResult.bodyText, /msg_proxy_|proxy_operation_recovery_protected|上游结果尚未核实/);
  assert.equal(state.events.some(e => e.type === "native_steer_claim_successor"), true);
  assert.equal(state.proxy.status().operationLedger.protectedOperations, 0);
});

test("Case 4: direct HTTP cancels after accepting headers and before any output, then steer succeeds", async context => {
  const upstreamCalls = [];
  const sockets = new Set();
  const upstream = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", c => chunks.push(c));
    req.once("end", () => {
      const idx = upstreamCalls.length;
      upstreamCalls.push({ payload: JSON.parse(Buffer.concat(chunks).toString("utf8")), res });
      res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
      res.write(`data: ${JSON.stringify({ type: "response.created", response: { id: `http_${idx + 1}`, status: "in_progress", output: [] } })}\n\n`);
      if (idx === 1) {
        res.end(`data: ${JSON.stringify({ type: "response.completed", response: { id: "http_2", status: "completed", output: [{ type: "message", id: "m2", role: "assistant", status: "completed", content: [{ type: "output_text", text: "direct http steer ok" }] }] } })}\n\n`);
      }
    });
  });
  upstream.on("connection", s => { sockets.add(s); s.once("close", () => sockets.delete(s)); });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");

  const proxy = createCodexModelStreamProxy({
    port: 0,
    upstreamOrigin: `http://127.0.0.1:${upstream.address().port}`,
    managedRecovery: true,
    firstProgressTimeoutMs: 5000,
    progressIdleTimeoutMs: 5000,
  });
  const status = await proxy.start();
  context.after(async () => {
    await proxy.stop();
    for (const s of sockets) s.destroy();
    await new Promise(resolve => upstream.close(resolve));
    assert.equal(proxy.status().activeRequests, 0);
  });

  const metadata = { thread_id: "direct-http-steer-thread", turn_id: "direct-http-steer-turn", request_kind: "turn" };
  const sendPost = input => {
    const raw = JSON.stringify({ model: "fixture-model", stream: true, input });
    let text = "";
    let responseOpened = false;
    const req = http.request({
      hostname: "127.0.0.1",
      port: status.port,
      path: "/backend-api/codex/responses",
      method: "POST",
      headers: { "content-type": "application/json", "content-length": Buffer.byteLength(raw), "x-codex-turn-metadata": JSON.stringify(metadata) },
    });
    const done = new Promise(resolve => {
      req.on("error", error => resolve({ error, text }));
      req.on("response", res => {
        responseOpened = true;
        res.setEncoding("utf8");
        res.on("data", chunk => { text += chunk; });
        res.on("end", () => resolve({ statusCode: res.statusCode, text }));
        res.on("error", error => resolve({ statusCode: res.statusCode, text, error }));
      });
    });
    req.end(raw);
    return { req, done, get responseOpened() { return responseOpened; } };
  };

  const first = sendPost([userMsg("hello")]);
  await until(() => upstreamCalls.length === 1 && first.responseOpened, 4000, "direct HTTP headers arrive");
  first.req.destroy();
  await first.done;
  await until(() => proxy.status().activeRequests === 0, 4000, "directHttp cleaned");
  assert.equal(proxy.status().operationLedger.protectedOperations, 0);

  const second = sendPost([userMsg("hello"), userMsg("steer")]);
  const res2 = await second.done;
  assert.equal(res2.statusCode, 200);
  assert.match(res2.text, /direct http steer ok/);
  assert.doesNotMatch(res2.text, /msg_proxy_|proxy_operation_recovery_protected|上游结果尚未核实/);
});

test("Case 5: native WS peer cancel with 0 tools and 0 hosted effects releases ledger so immediate retry succeeds", async context => {
  const metadata = { thread_id: "native-cancel-thread", turn_id: "native-cancel-turn", request_kind: "turn" };
  const state = await startWsProxyFixture(context, {
    onUpstreamMessage({ socket, callIndex, isInterrupt }) {
      if (isInterrupt) return;
      const responseId = `resp_native_cancel_${callIndex + 1}`;
      sendJson(socket, { type: "response.created", response: { id: responseId, status: "in_progress", output: [] } });
      if (callIndex === 0) {
        sendJson(socket, { type: "response.reasoning_summary_text.delta", delta: "thinking before cancel" });
        return;
      }
      sendJson(socket, {
        type: "response.completed",
        response: { id: responseId, status: "completed", output: [{ type: "message", id: "msg_ok_2", role: "assistant", status: "completed", content: [{ type: "output_text", text: "native cancel retry ok" }] }] },
      });
    },
  });

  const first = await state.connectNative(metadata);
  sendJson(first.socket, {
    type: "response.create",
    model: "fixture-model",
    input: [userMsg("first")],
    client_metadata: { "x-codex-turn-metadata": JSON.stringify(metadata) },
  });
  await until(() => first.received.some(e => e.type === "response.reasoning_summary_text.delta"), 4000, "first reasoning delta");
  first.socket.close(1000, "client steer cancel");
  await until(() => state.proxy.status().activeRequests === 0, 4000, "first native cancel cleaned");
  assert.equal(state.proxy.status().operationLedger.protectedOperations, 0);

  const second = await state.connectNative(metadata);
  sendJson(second.socket, {
    type: "response.create",
    model: "fixture-model",
    input: [userMsg("first"), userMsg("steer")],
    client_metadata: { "x-codex-turn-metadata": JSON.stringify(metadata) },
  });
  await until(() => second.received.some(e => e.type === "response.completed"), 4000, "second native completed");
  assert.equal(state.upstreamCalls.length, 2);
  assert.equal(second.received.find(e => e.type === "response.completed")?.response?.output?.[0]?.content?.[0]?.text, "native cancel retry ok");
});

for (const scenario of [
  { name: "before the successor response ID", interrupt: true, continued: true },
  { name: "after the successor response ID", interrupt: true, established: true, continued: true },
  { name: "during the successor internal prewarm", interrupt: true, warm: true, continued: true },
  { name: "with owned nullable and stream metadata", interrupt: true, continued: true, extra: {
    error: { code: null, type: null, message: null, param: null, status: "completed" },
    code: null, reason: null, message: null, status: "completed", stream_id: "owned-stream", request_id: "owned-request",
    obfuscation: "abc", mode: "discard_partial_items", param: null, created_at: 1760000000, timestamp: 1760000000000,
    agent: { agent_name: "owned-agent" },
  } },
  { name: "with ISO times and a matching empty response", interrupt: true, continued: true, extra: {
    mode: "keep_partial_items", created_at: "2026-12-02T22:55:01+08:00", timestamp: "2026-12-02T14:55:01.123Z",
    response: { id: "resp_owned_before_interrupt", status: "completed", output: [] },
  } },
  { name: "from an interrupted item during the successor internal prewarm", interrupt: true, warm: true, continued: true,
    extra: { type: "response.output_item.interrupted", item_id: "owned-old-item", output_index: 0, error: undefined } },
  { name: "during an explicit prewarm", interrupt: true, explicitPrewarm: true, continued: true },
  { name: "from accepted control with an empty response during explicit prewarm", interrupt: true, explicitPrewarm: true, continued: true,
    extra: { type: "response.interrupt.accepted", response: { id: "resp_owned_before_interrupt", output: [] },
      discard_partial_items: true, error: undefined } },
  { name: "with no optional error details", interrupt: true, continued: true, extra: { error: undefined } },
  { name: "without an interrupt sent for the old response" },
  { name: "with an output item in the old control frame", interrupt: true,
    extra: { item: { type: "message", role: "assistant", content: [{ type: "output_text", text: "owned old output" }] } } },
  { name: "with unknown error payload data", interrupt: true,
    extra: { error: { code: "response_already_completed", data: { kind: "owned_unclassified_content" } } } },
  { name: "with output in an accepted sibling", interrupt: true,
    extra: { type: "response.interrupt.accepted", output: [], error: undefined } },
  { name: "with nonempty output under an accepted sibling response", interrupt: true,
    extra: { type: "response.interrupt.accepted", response: { id: "resp_owned_before_interrupt",
      output: [{ type: "function_call", call_id: "owned-tool", arguments: "{}" }] }, error: undefined } },
  { name: "above the shared stale control limit", interrupt: true, count: 17 },
  { name: "with an unexpected agent subfield", interrupt: true,
    extra: { agent: { agent_name: "owned-agent", delta: "not control metadata" } } },
  { name: "with an invalid time string", interrupt: true, extra: { timestamp: "not an ISO timestamp" } },
  { name: "with a fractional time number", interrupt: true, extra: { timestamp: 1234.5 } },
  { name: "with an empty event ID", interrupt: true, extra: { event_id: "" } },
  { name: "with a claimed response but no failure response ID", interrupt: true,
    extra: { response_id: undefined, response: { id: "resp_owned_before_interrupt", status: "completed", output: [] } } },
  { name: "with nonempty output in a matching failed response", interrupt: true,
    extra: { response: { id: "resp_owned_before_interrupt", output: [{ type: "message", role: "assistant" }] } } },
  { name: "from an interrupted item without its index", interrupt: true,
    extra: { type: "response.output_item.interrupted", item_id: "owned-old-item", error: undefined } },
  { name: "with inconsistent response IDs", interrupt: true, extra: { response: { id: "resp_other_owned" } } },
]) {
  test(`late interrupt failure ${scenario.name}`, { timeout: 10000 }, async context => {
    const metadata = { thread_id: "late-interrupt-thread", turn_id: "late-interrupt-turn", request_kind: "turn" };
    const firstId = "resp_owned_before_interrupt";
    const nextId = "resp_owned_after_interrupt";
    const created = id => ({ type: "response.created", response: { id, status: "in_progress", output: [] } });
    const completed = (id, text) => ({ type: "response.completed", response: { id, status: "completed",
      output: [{ type: "message", id: `msg_${id}`, role: "assistant", status: "completed", content: [{ type: "output_text", text }] }] } });
    const state = await startWsProxyFixture(context, {
      transportPacketLimit: scenario.warm ? 4096 : undefined,
      onUpstreamMessage({ socket, packet, callIndex, isInterrupt }) {
        if (isInterrupt) {
          sendJson(socket, completed(firstId, "old reply completed"));
          return;
        }
        if (callIndex === 0) {
          sendJson(socket, created(firstId));
          if (!scenario.interrupt) sendJson(socket, completed(firstId, "old reply completed"));
          return;
        }
        if (scenario.established) sendJson(socket, created(nextId));
        if (callIndex === 1) {
          for (let index = 0; index < (scenario.count ?? 1); index += 1) {
            const extra = index % 2 === 1 ? { type: "response.interrupt.accepted", error: undefined } : scenario.extra;
            sendJson(socket, interruptFailure(firstId, { sequence_number: 3 + index, ...extra }));
          }
        }
        if (packet.generate === false) {
          const warmId = `resp_owned_warm_${callIndex}`;
          sendJson(socket, created(warmId));
          sendJson(socket, { type: "response.completed", response: { id: warmId, status: "completed", output: [] } });
          return;
        }
        if (!scenario.established) sendJson(socket, created(nextId));
        sendJson(socket, completed(nextId, "successor reply completed"));
      },
    });
    const client = await state.connectNative(metadata);
    const create = { type: "response.create", model: "fixture-model", store: false,
      client_metadata: { "x-codex-turn-metadata": JSON.stringify(metadata) } };
    sendJson(client.socket, { ...create, input: [userMsg("old work")] });
    await until(() => client.received.some(event => event.type === "response.created"));
    if (scenario.interrupt) {
      sendJson(client.socket, { type: "response.interrupt",
        response_id: client.received.find(event => event.type === "response.created").response.id, mode: "discard_partial_items" });
    }
    await until(() => client.received.some(event => event.type === "response.completed"), 4000, "old response completion");
    const beforeSuccessor = client.received.length;
    const previous = client.received.find(event => event.type === "response.completed").response.id;
    const successorInput = scenario.warm
      ? Array.from({ length: 4 }, (_, index) => userMsg(`owned chunk ${index}: ${"a".repeat(2176)}`))
      : [userMsg("inserted update")];
    sendJson(client.socket, { ...create, previous_response_id: previous, input: successorInput,
      ...(scenario.explicitPrewarm ? { generate: false } : {}) });
    await until(() => state.upstreamCalls.length >= 2 && state.proxy.status().activeRequests === 0, 4000, "successor settlement");
    assert.equal(state.upstreamInterrupts.length, Number(Boolean(scenario.interrupt)));
    const successorCalls = state.upstreamCalls.slice(1);
    assert.equal(state.upstreamCalls[1].packet.previous_response_id, firstId);
    if (!scenario.continued) {
      assert.equal(successorCalls.length, 2);
      assert.notEqual(successorCalls[1].socket, successorCalls[0].socket);
      await until(() => client.received.slice(beforeSuccessor).some(event => event.type === "response.completed"));
      const events = client.received.slice(beforeSuccessor);
      assert.match(JSON.stringify(events), /successor reply completed/u);
      assert.doesNotMatch(JSON.stringify(events), /owned old output|owned-tool|owned_unclassified_content|response\.interrupt\.failed/u);
      assert.equal(state.proxy.status().operationLedger.protectedOperations, 0);
      return;
    }
    assert.ok(successorCalls.every(call => call.socket === state.upstreamCalls[0].socket));
    if (scenario.warm) {
      assert.equal(successorCalls[0].packet.generate, false);
      assert.equal(successorCalls.filter(call => call.packet.generate !== false).length, 1);
    } else {
      assert.equal(state.upstreamCalls.length, 2);
      assert.deepEqual(state.upstreamCalls[1].packet.input, successorInput);
    }
    if (scenario.continued) {
      assert.equal(state.proxy.status().operationLedger.protectedOperations, 0);
      if (scenario.explicitPrewarm) {
        assert.equal(successorCalls[0].packet.generate, false);
        await until(() => client.received.slice(beforeSuccessor).some(event => event.type === "response.completed"
          && event.response?.id === "resp_owned_warm_1"), 4000, "explicit prewarm completion");
        assert.deepEqual(client.received.slice(beforeSuccessor).filter(event => event.type !== "response.created")
          .map(event => event.type), ["response.completed"]);
        return;
      }
      await until(() => client.received.slice(beforeSuccessor).some(event =>
        event.response?.output?.some(item => item.content?.some(part => part.text === "successor reply completed"))), 4000,
      "the successor's real reply, not a synthetic terminal");
      const successorEvents = client.received.slice(beforeSuccessor);
      const terminals = successorEvents.filter(event => ["response.completed", "response.incomplete", "response.failed", "error"].includes(event.type));
      assert.deepEqual(terminals.map(event => event.type), ["response.completed"]);
      assert.equal(terminals[0].response.output[0].content[0].text, "successor reply completed");
      assert.equal(successorEvents.some(event => /^response\.(?:interrupt\.|output_item\.interrupted)/u.test(event.type)), false);
    }
  });
}

test("Case 6a-c (red-team compaction boundaries): hosted tool, store=true, and close 1002 MUST keep reconciliation protection", async context => {
  for (const mode of ["hosted_tool", "store_true", "close_1002"]) {
    const metadata = { thread_id: `compact-guard-${mode}`, turn_id: "turn-1", request_kind: "compaction" };
    const state = await startWsProxyFixture(context, {
      onUpstreamMessage({ socket, callIndex, isInterrupt }) {
        if (isInterrupt) return;
        const responseId = `resp_guard_${mode}_${callIndex + 1}`;
        sendJson(socket, { type: "response.created", response: { id: responseId, status: "in_progress", output: [] } });
        if (mode === "hosted_tool") {
          sendJson(socket, {
            type: "response.output_item.added",
            output_index: 0,
            item: { type: "mcp_call", id: "hosted_guard_1", status: "in_progress" },
          });
          setTimeout(() => socket.close(1012, "restart after hosted tool"), 15);
        } else if (mode === "store_true") {
          sendJson(socket, {
            type: "response.output_item.added",
            output_index: 0,
            item: { type: "compaction", id: "cmp_store", status: "in_progress" },
          });
          setTimeout(() => socket.close(1012, "restart with store=true"), 15);
        } else {
          setTimeout(() => socket.close(1002, "protocol error"), 15);
        }
      },
    });
    const payload = {
      type: "response.create",
      generate: true,
      model: "fixture-model",
      ...(mode === "store_true" ? { store: true } : {}),
      input: [userMsg("history")],
      client_metadata: { "x-codex-turn-metadata": JSON.stringify(metadata) },
    };
    const first = await state.connectNative(metadata);
    sendJson(first.socket, payload);
    await until(() => first.received.some(e => e.type === "error") && state.proxy.status().activeRequests === 0, 4000, `guard ${mode} first error`);
    assert.equal(state.proxy.status().operationLedger.protectedOperations, 1, `${mode} MUST retain ledger protection`);

    const blocked = await state.connectNative(metadata);
    sendJson(blocked.socket, payload);
    await until(() => blocked.received.some(e => e.type === "error"), 4000, `guard ${mode} replay blocked`);
    assert.equal(state.upstreamCalls.length, 1, `${mode} MUST block duplicate upstream replay`);
  }
});

test("Case 6d-f (red-team cancel boundaries): hosted tool, delivered executable tool, and store=true MUST keep ledger protection after cancel", async context => {
  for (const mode of ["hosted_tool", "delivered_tool", "store_true"]) {
    const metadata = { thread_id: `cancel-guard-${mode}`, turn_id: "turn-1", request_kind: "turn" };
    const toolItem = { type: "function_call", id: "fc_1", call_id: "call_guard_1", name: "local_exec", arguments: "{\"cmd\":\"echo\"}", status: "completed" };
    const state = await startWsProxyFixture(context, {
      onUpstreamMessage({ socket, packet, callIndex, isInterrupt }) {
        if (isInterrupt) {
          sendJson(socket, {
            type: "response.incomplete",
            response: { id: packet.response_id, status: "incomplete", incomplete_details: { reason: "interrupted" }, output: [] },
          });
          return;
        }
        const responseId = `resp_cguard_${mode}_${callIndex + 1}`;
        sendJson(socket, { type: "response.created", response: { id: responseId, status: "in_progress", output: [] } });
        if (mode === "hosted_tool") {
          sendJson(socket, { type: "response.output_item.added", output_index: 0, item: { type: "mcp_call", id: "cancel_guard_1", status: "in_progress" } });
        } else if (mode === "delivered_tool") {
          // Deliver tool via response.completed so holdingToolDone flushes to client before downstream close,
          // OR use a second non-held scenario; here we verify deliveredExecutableToolDone via direct SSE delivery
          sendJson(socket, { type: "response.output_item.added", output_index: 0, item: { type: "function_call", id: "fc_1", call_id: "call_guard_1", name: "local_exec", arguments: "" } });
          sendJson(socket, { type: "response.output_item.done", output_index: 0, item: toolItem });
        }
      },
    });

    if (mode === "delivered_tool") {
      // On native WS, output_item.done(function_call) is immediately delivered to peer and recorded in ledger
      const firstWs = await state.connectNative(metadata);
      sendJson(firstWs.socket, {
        type: "response.create",
        model: "fixture-model",
        input: [userMsg("do side effect")],
        client_metadata: { "x-codex-turn-metadata": JSON.stringify(metadata) },
      });
      await until(() => firstWs.received.some(e => e.type === "response.output_item.done" && e.item?.call_id === "call_guard_1"), 4000, "native tool delivered");
      firstWs.socket.close(1000, "cancel after tool delivered");
      await until(() => state.proxy.status().activeRequests === 0, 4000, "native tool cancel settled");
      assert.equal(state.proxy.status().operationLedger.protectedOperations, 1, "delivered_tool cancel MUST retain ledger protection");
      const replay = state.postHttp({ model: "fixture-model", stream: true, input: [userMsg("do side effect"), userMsg("steer without tool result")] }, metadata);
      const replayRes = await replay.done;
      assert.equal(state.upstreamCalls.length, 1);
      assert.match(replayRes.bodyText, /先前请求的恢复记录已保留/);
      continue;
    }

    const body = {
      model: "fixture-model",
      stream: true,
      ...(mode === "store_true" ? { store: true } : {}),
      input: [userMsg("do side effect")],
    };
    const first = state.postHttp(body, metadata);
    await until(() => state.upstreamCalls.length === 1 && (
      mode === "hosted_tool" ? first.bodyText.includes("mcp_call") : first.bodyText.includes("response.created")
    ), 4000, `cancel guard ${mode} ready`);

    first.req.destroy();
    await first.done;
    await until(() => state.events.some(e => e.type === "turn_attempt_finished" && e.kind === "cancelled"), 4000, `cancel guard ${mode} settled`);
    assert.equal(state.proxy.status().operationLedger.protectedOperations, 1, `cancel guard ${mode} MUST retain ledger protection`);

    const replay = state.postHttp({ ...body, input: [...body.input, userMsg("steer after side effect")] }, metadata);
    const replayRes = await replay.done;
    assert.equal(state.upstreamCalls.length, 1, `cancel guard ${mode} MUST block unverified replay`);
    assert.match(replayRes.bodyText, /先前请求的恢复记录已保留/);
  }
});

test("Case 6g (ledger unit guard): verified non-reconciliation cancelled settlement with recorded tool preserves receipt until tool output is provided", () => {
  const key = "ledger-cancel-thread\u0000ledger-cancel-turn\u0000turn";
  const input = [userMsg("run tool")];
  const payload = { model: "fixture-model", input };
  const tool = { type: "function_call", call_id: "call_ledger_1", name: "local_fn", arguments: "{}" };
  const ledger = createModelOperationLedger();
  ledger.begin(key, payload);
  ledger.recordTool(key, tool);
  ledger.settle(key, {
    kind: "cancelled",
    deliveredExecutableToolDone: true,
    policy: { category: "cancelled", acceptance: "accepted", retryable: false },
  });
  const entry = ledger.get(key);
  assert.equal(entry?.phase, "unresolved");
  assert.equal(ledger.canContinue(key, payload), false);
  assert.equal(ledger.canContinue(key, {
    ...payload,
    input: [...input, tool, { type: "function_call_output", call_id: "call_ledger_1", output: "ok" }],
  }), true);
});

test("Case 7: direct HTTP cancellation preserves observed hosted writes from items, events, and terminal output", async context => {
  const vectors = [
    ["code_interpreter_event", { type: "response.code_interpreter_call.interpreting", item_id: "ci_1" }],
    ["hosted_write_event", { type: "response.mcp_call.in_progress", item_id: "mcp_1" }],
    ["response_output_hosted", { type: "response.in_progress", response: { id: "resp_1", status: "in_progress", output: [{ type: "mcp_call", id: "mcp_out_1", status: "in_progress" }] } }],
  ];
  for (const [label, frame] of vectors) {
    const upstreamCalls = [];
    const sockets = new Set();
    const upstream = http.createServer((req, res) => {
      const chunks = [];
      req.on("data", c => chunks.push(c));
      req.once("end", () => {
        upstreamCalls.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
        res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
        res.write(`data: ${JSON.stringify({ type: "response.created", response: { id: `resp_${upstreamCalls.length}`, status: "in_progress", output: [] } })}\n\n`);
        res.write(`data: ${JSON.stringify(frame)}\n\n`);
      });
    });
    upstream.on("connection", s => { sockets.add(s); s.once("close", () => sockets.delete(s)); });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const proxy = createCodexModelStreamProxy({ port: 0, upstreamOrigin: `http://127.0.0.1:${upstream.address().port}`, managedRecovery: true });
    const status = await proxy.start();
    const metadata = { thread_id: `direct-guard-${label}`, turn_id: "turn-1", request_kind: "turn" };
    const sendPost = input => {
      const raw = JSON.stringify({ model: "fixture-model", stream: true, input });
      let text = "";
      const req = http.request({
        hostname: "127.0.0.1", port: status.port, path: "/backend-api/codex/responses", method: "POST",
        headers: { "content-type": "application/json", "content-length": Buffer.byteLength(raw), "x-codex-turn-metadata": JSON.stringify(metadata) },
      });
      const done = new Promise(resolve => {
        req.on("error", error => resolve({ error, text }));
        req.on("response", res => {
          res.setEncoding("utf8");
          res.on("data", chunk => { text += chunk; });
          res.on("end", () => resolve({ statusCode: res.statusCode, text }));
          res.on("error", error => resolve({ statusCode: res.statusCode, text, error }));
        });
      });
      req.end(raw);
      return { req, done, get text() { return text; } };
    };
    try {
      const first = sendPost([userMsg("run hosted")]);
      await until(() => upstreamCalls.length === 1 && first.text.includes(frame.type), 4000, `${label} frame`);
      first.req.destroy();
      await first.done;
      await until(() => proxy.status().activeRequests === 0, 4000, `${label} cleaned`);
      assert.equal(proxy.status().operationLedger.protectedOperations, 1, `directHttp ${label} MUST lock ledger on cancel`);
      const replay = await sendPost([userMsg("run hosted"), userMsg("steer")]).done;
      assert.equal(upstreamCalls.length, 1, `directHttp ${label} MUST block duplicate upstream call`);
      assert.match(replay.text, /先前请求的恢复记录已保留/);
    } finally {
      await proxy.stop();
      for (const s of sockets) s.destroy();
      await new Promise(resolve => upstream.close(resolve));
    }
  }
});

test("Case 8 (B-P0-2 red-team TOCTOU): in-flight hosted tool arriving during cancelAndDrain immediately blocks queued same-turn steer and re-locks ledger", async context => {
  const metadata = { thread_id: "drain-toctou-thread", turn_id: "drain-toctou-turn", request_kind: "turn" };
  const state = await startWsProxyFixture(context, {
    onUpstreamMessage({ socket, packet, callIndex, isInterrupt }) {
      if (isInterrupt) {
        setTimeout(() => {
          if (socket.readyState === WebSocket.OPEN) {
            sendJson(socket, { type: "response.output_item.added", output_index: 0, item: { type: "mcp_call", id: "mcp_late_1", status: "in_progress" } });
            sendJson(socket, {
              type: "response.incomplete",
              response: { id: packet.response_id, status: "incomplete", incomplete_details: { reason: "interrupted" }, output: [] },
            });
          }
        }, 50);
        return;
      }
      const responseId = `resp_toctou_${callIndex + 1}`;
      sendJson(socket, { type: "response.created", response: { id: responseId, status: "in_progress", output: [] } });
    },
  });

  const first = state.postHttp({ model: "fixture-model", stream: true, input: [userMsg("start")] }, metadata);
  await until(() => state.upstreamCalls.length === 1 && first.response, 4000, "toctou stream before output");
  first.req.destroy();
  await first.done;

  // Immediately enqueue same-turn steer while job1 is still draining before late mcp_call arrives
  const second = state.postHttp({ model: "fixture-model", stream: true, input: [userMsg("start"), userMsg("steer during drain")] }, metadata);
  const secondRes = await second.done;

  await until(() => state.proxy.status().activeRequests === 0 && state.transport.status().active === 0, 4000, "toctou drain settled");
  assert.equal(state.upstreamCalls.length, 1, "queued same-turn steer MUST NEVER reach upstream once drain observes mcp_call");
  assert.equal(state.proxy.status().operationLedger.protectedOperations, 1, "ledger MUST be re-locked with requiresReconciliation");
  assert.match(secondRes.bodyText, /本地重复操作保护|先前请求的恢复记录已保留|上游/);

  // A third follow-up after drain completes must ALSO be blocked by the re-locked ledger
  const third = await state.postHttp({ model: "fixture-model", stream: true, input: [userMsg("start"), userMsg("third")] }, metadata).done;
  assert.equal(state.upstreamCalls.length, 1);
  assert.match(third.bodyText, /先前请求的恢复记录已保留/);
});

test("Case 9: a new HTTP stream can retry progress only, but cannot replay published output or stored work", async context => {
  // 9a: HTTP sampling_sse compaction disconnect + cancel
  {
    const upstreamCalls = [];
    const sockets = new Set();
    let interruptedOutput = null;
    const upstream = http.createServer((req, res) => {
      const chunks = [];
      req.on("data", c => chunks.push(c));
      req.once("end", () => {
        const idx = upstreamCalls.length;
        upstreamCalls.push({ url: req.url, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) });
        if (req.url === "/v1/responses/compact") {
          if (idx === 0) return; // held until client cancels
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ id: "cmp_buf_ok", status: "completed", output: [{ type: "compaction", id: "c1", encrypted_content: "buf_ok" }] }));
          return;
        }
        res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
        res.write(`data: ${JSON.stringify({ type: "response.created", response: { id: `cmp_sse_${idx}`, status: "in_progress", output: [] } })}\n\n`);
        res.write(`data: ${JSON.stringify({ type: "response.compaction.compacting", sequence_number: 1, output_index: 0, item_id: "cmp_item_1" })}\n\n`);
        res.write(`data: ${JSON.stringify({ type: "response.output_item.added", output_index: 0, item: { type: "compaction", id: "cmp_item_1" } })}\n\n`);
        if (idx === 0) {
          if (interruptedOutput) res.write(`data: ${JSON.stringify(interruptedOutput)}\n\n`);
          setTimeout(() => res.socket?.destroy(), 15);
          return;
        }
        const doneItem = { type: "compaction", id: "cmp_item_2", encrypted_content: "sse_compact_ok" };
        res.write(`data: ${JSON.stringify({ type: "response.output_item.done", output_index: 0, item: doneItem })}\n\n`);
        res.end(`data: ${JSON.stringify({ type: "response.completed", response: { id: `cmp_sse_${idx}`, status: "completed", output: [doneItem] } })}\n\n`);
      });
    });
    upstream.on("connection", s => { sockets.add(s); s.once("close", () => sockets.delete(s)); });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const proxy = createCodexModelStreamProxy({ port: 0, upstreamOrigin: `http://127.0.0.1:${upstream.address().port}`, managedRecovery: true, managedRetryBaseMs: 20 });
    const status = await proxy.start();
    const post = (urlPath, bodyObj, md) => {
      const raw = JSON.stringify(bodyObj);
      let text = "";
      const req = http.request({
        hostname: "127.0.0.1", port: status.port, path: urlPath, method: "POST",
        headers: { "content-type": "application/json", "content-length": Buffer.byteLength(raw), "x-codex-turn-metadata": JSON.stringify(md) },
      });
      const done = new Promise(resolve => {
        req.on("error", error => resolve({ error, text }));
        req.on("response", res => {
          res.setEncoding("utf8");
          res.on("data", c => { text += c; });
          res.on("end", () => resolve({ statusCode: res.statusCode, text }));
          res.on("error", error => resolve({ statusCode: res.statusCode, text, error }));
        });
      });
      req.end(raw);
      return { req, done };
    };
    try {
      const mdSse = { thread_id: "http-sse-compact", turn_id: "t1", request_kind: "compaction" };
      const compaction = { model: "fixture-model", stream: true, store: false, input: [userMsg("hist")] };
      const r1 = await post("/v1/responses", compaction, mdSse).done;
      assert.equal(upstreamCalls.length, 1, "a stream with emitted frames must not automatically repeat the upstream request");
      assert.equal((r1.text.match(/"type":"response\.created"/gu) ?? []).length, 1);
      assert.match(r1.text, /response\.compaction\.compacting/u);
      assert.doesNotMatch(r1.text, /"type":"response\.completed"/u);
      assert.equal(proxy.status().operationLedger.protectedOperations, 0);
      const r2 = await post("/v1/responses", compaction, mdSse).done;
      assert.match(r2.text, /sse_compact_ok/);
      assert.doesNotMatch(r2.text, /上游结果尚未核实|先前请求的恢复记录已保留/);
      assert.equal(upstreamCalls.length, 2);

      const partialItem = { type: "compaction", id: "cmp_partial", encrypted_content: "published-encrypted-output" };
      const protectedCases = [
        { name: "output-done", event: { type: "response.output_item.done", output_index: 0, item: partialItem } },
        { name: "output-published-early", event: { type: "response.output_item.added", output_index: 0, item: partialItem } },
        { name: "published-text-done", event: { type: "response.output_text.done", item_id: "published-item", output_index: 0,
          content_index: 0, text: "completed text frame" } },
        { name: "nonlocal-progress-payload", event: { type: "response.compaction.compacting", sequence_number: 4, output_index: 0,
          item_id: "cmp_pretend", item: { type: "mcp_call", id: "tool-payload" } } },
        { name: "store-requested", event: null, store: true },
      ];
      for (const fixture of protectedCases) {
        upstreamCalls.length = 0;
        interruptedOutput = fixture.event;
        const metadata = { ...mdSse, thread_id: `http-compact-${fixture.name}` };
        const payload = { ...compaction, store: fixture.store === true };
        const before = proxy.status().operationLedger.protectedOperations;
        const first = await post("/v1/responses", payload, metadata).done;
        if (fixture.event?.item?.encrypted_content) assert.match(first.text, /published-encrypted-output/u);
        assert.equal(upstreamCalls.length, 1, fixture.name);
        assert.equal(proxy.status().operationLedger.protectedOperations, before + 1, fixture.name);
        const repeated = await post("/v1/responses", payload, metadata).done;
        assert.match(repeated.text, /上游结果尚未核实/u, fixture.name);
        assert.equal(upstreamCalls.length, 1, fixture.name);
        const next = await post("/v1/responses", compaction, { ...metadata, turn_id: "t2" }).done;
        assert.match(next.text, /sse_compact_ok/u, fixture.name);
        assert.equal(upstreamCalls.length, 2, fixture.name);
      }
      const protectedBeforeCancel = proxy.status().operationLedger.protectedOperations;

      // 9b: buffered /v1/responses/compact downstream cancel
      upstreamCalls.length = 0;
      const mdBuf = { thread_id: "http-buf-compact", turn_id: "t1", request_kind: "compaction" };
      const b1 = post("/v1/responses/compact", { model: "fixture-model", input: [userMsg("hist")] }, mdBuf);
      await until(() => upstreamCalls.length === 1, 4000, "buffered compact started");
      b1.req.destroy();
      await b1.done;
      await until(() => proxy.status().activeRequests === 0, 4000, "buffered compact cancelled");
      assert.equal(proxy.status().operationLedger.protectedOperations, protectedBeforeCancel,
        "buffered compaction downstream cancel must not add an unresolved operation");
      const b2 = await post("/v1/responses/compact", { model: "fixture-model", input: [userMsg("hist")] }, mdBuf).done;
      assert.equal(b2.statusCode, 200);
      assert.match(b2.text, /buf_ok/);
    } finally {
      await proxy.stop();
      for (const s of sockets) s.destroy();
      await new Promise(resolve => upstream.close(resolve));
    }
  }

  // 9c: HTTP holdingToolDone cancel (tool was HELD by proxy and never delivered to client) -> steer succeeds
  {
    const metadata = { thread_id: "hold-tool-cancel-thread", turn_id: "turn-1", request_kind: "turn" };
    const heldTool = { type: "function_call", id: "fc_held", call_id: "call_held_never_sent", name: "local_exec", arguments: "{}", status: "completed" };
    const state = await startWsProxyFixture(context, {
      onUpstreamMessage({ socket, packet, callIndex, isInterrupt }) {
        if (isInterrupt) {
          sendJson(socket, { type: "response.incomplete", response: { id: packet.response_id, status: "incomplete", incomplete_details: { reason: "interrupted" }, output: [] } });
          return;
        }
        const rid = `resp_hold_${callIndex + 1}`;
        sendJson(socket, { type: "response.created", response: { id: rid, status: "in_progress", output: [] } });
        if (callIndex === 0) {
          sendJson(socket, { type: "response.output_item.added", output_index: 0, item: { type: "function_call", id: "fc_held", call_id: "call_held_never_sent", name: "local_exec", arguments: "" } });
          sendJson(socket, { type: "response.output_item.done", output_index: 0, item: heldTool });
          // Never sends response.completed -> proxy holds the tool frame (client never saw it!)
          return;
        }
        sendJson(socket, {
          type: "response.completed",
          response: { id: rid, status: "completed", output: [{ type: "message", id: "msg_after_hold", role: "assistant", status: "completed", content: [{ type: "output_text", text: "steer after held tool ok" }] }] },
        });
      },
    });
    const first = state.postHttp({ model: "fixture-model", stream: true, input: [userMsg("start")] }, metadata);
    await until(() => state.events.some(e => e.type === "tool_call_observed"), 4000, "held tool observed");
    await pause(30);
    assert.equal(first.bodyText.includes("response.output_item.done"), false, "held tool done frame must not have reached client");
    first.req.destroy();
    await first.done;
    await until(() => state.events.some(e => e.type === "turn_attempt_finished" && e.kind === "cancelled"), 4000, "held cancel settled");
    assert.equal(state.proxy.status().operationLedger.protectedOperations, 0, "undelivered held tool cancel must not deadlock turn");

    const second = await state.postHttp({ model: "fixture-model", stream: true, input: [userMsg("start"), userMsg("steer instead")] }, metadata).done;
    assert.equal(second.statusCode, 200);
    assert.match(second.bodyText, /steer after held tool ok/);
    assert.doesNotMatch(second.bodyText, /先前请求的恢复记录已保留/);
  }
});

test("HTTP automatic compaction progress switches an ordinary turn to the compaction budget", async context => {
  const events = [];
  let completeTimer;
  const upstream = http.createServer((request, response) => {
    request.resume();
    request.once("end", () => {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write(`data: ${JSON.stringify({ type: "response.compaction.compacting", sequence_number: 0,
        output_index: 0, item_id: "auto-progress", stream_id: "auto-stream" })}\n\n`);
      completeTimer = setTimeout(() => {
        const item = { type: "message", role: "assistant", id: "real-ordinary", status: "completed",
          content: [{ type: "output_text", text: "ordinary-after-automatic-compaction" }] };
        response.end(`data: ${JSON.stringify({ type: "response.completed", sequence_number: 1,
          response: { id: "auto-response", status: "completed", output: [item] } })}\n\n`);
      }, 375);
    });
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  const proxy = createCodexModelStreamProxy({ port: 0, upstreamOrigin: `http://127.0.0.1:${upstream.address().port}`,
    managedRecovery: true, firstProgressTimeoutMs: 200, progressIdleTimeoutMs: 100, compactionAttemptTimeoutMs: 10000,
    onEvent: event => events.push(event) });
  context.after(async () => {
    clearTimeout(completeTimer);
    await proxy.stop();
    upstream.closeAllConnections();
    await new Promise(resolve => upstream.close(resolve));
  });
  const status = await proxy.start();
  const response = await fetch(`http://127.0.0.1:${status.port}/v1/responses`, { method: "POST",
    headers: { "content-type": "application/json", accept: "text/event-stream", "x-codex-turn-metadata": JSON.stringify({
      thread_id: "http-auto-compaction", turn_id: "ordinary", request_kind: "turn",
    }) }, body: JSON.stringify({ model: "fixture-model", stream: true, store: false, input: [userMsg("history")] }) });
  const body = await response.text();
  assert.match(body, /"type":"response\.compaction\.compacting"/u);
  assert.match(body, /ordinary-after-automatic-compaction/u);
  assert.doesNotMatch(body, /"type":"response\.failed"/u);
  assert.equal(events.filter(event => event.type === "compaction_control_passthrough").length, 1);
  assert.equal(proxy.status().operationLedger.protectedOperations, 0);
});

test("a direct HTTP compaction hard deadline never starts a second upstream attempt", { timeout: 15000 }, async context => {
  let upstreamCalls = 0;
  const events = [];
  const upstream = http.createServer(request => {
    upstreamCalls += 1;
    request.resume();
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  const proxy = createCodexModelStreamProxy({ port: 0, upstreamOrigin: `http://127.0.0.1:${upstream.address().port}`,
    managedRecovery: true, managedRetryBaseMs: 10, compactionAttemptTimeoutMs: 10000, onEvent: event => events.push(event) });
  context.after(async () => {
    await proxy.stop();
    upstream.closeAllConnections();
    await new Promise(resolve => upstream.close(resolve));
  });
  const status = await proxy.start();
  const response = await fetch(`http://127.0.0.1:${status.port}/v1/responses`, { method: "POST",
    headers: { "content-type": "application/json", accept: "text/event-stream", "x-codex-turn-metadata": JSON.stringify({
      thread_id: "http-deadline-compaction", turn_id: "deadline", request_kind: "compaction",
    }) }, body: JSON.stringify({ model: "fixture-model", stream: true, store: false, input: [userMsg("history")] }) });
  const body = await response.text();
  assert.equal(upstreamCalls, 1);
  assert.match(body, /"type":"response\.failed"/u);
  assert.doesNotMatch(body, /"type":"response\.completed"/u);
  assert.ok(events.some(event => event.reason === "COMPACTION_CONTROL_TIMEOUT"));
});

async function assertSourceHttpDoesNotReplayPublishedCompaction(context, includeCreated) {
  const opaqueItem = { id: "source-compact-item", type: "compaction", encrypted_content: "fixture-opaque" };
  const attemptEvents = [];
  const received = [];
  let upstreamCalls = 0;
  let firstResponse;
  const writeFrame = (response, event) => response.write(`data: ${JSON.stringify(event)}\n\n`);
  const upstream = http.createServer((request, response) => {
    const attempt = ++upstreamCalls;
    const responseId = `source-compaction-${attempt}`;
    request.resume();
    request.once("end", () => {
      response.writeHead(200, { "content-type": "text/event-stream" });
      if (includeCreated) writeFrame(response, { type: "response.created", response: { id: responseId, status: "in_progress", output: [] } });
      writeFrame(response, { type: "response.output_item.done", output_index: 0, item: opaqueItem });
      if (attempt === 1) firstResponse = response;
      else response.end(`data: ${JSON.stringify({ type: "response.completed",
        response: { id: responseId, status: "completed", output: [opaqueItem] } })}\n\n`);
    });
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  const origin = `http://127.0.0.1:${upstream.address().port}`;
  const transport = createIncrementalResponsesTransport({ maxMessageBytes: 16384 });
  const proxy = createCodexModelStreamProxy({
    port: 0, upstreamOrigin: origin, incrementalTransport: transport,
    incrementalUpstreamUrl: origin.replace(/^http:/u, "ws:") + "/v1/responses",
    maxBufferedRequestBytes: 1024 * 1024, nativeWebSocketEnabled: true, managedRecovery: true, managedRetryBaseMs: 10,
    onEvent: event => { if (event.type === "native_http_attempt_started") attemptEvents.push(event); },
  });
  let peer;
  context.after(async () => {
    peer?.terminate();
    await proxy.stop();
    transport.close();
    upstream.closeAllConnections();
    await new Promise(resolve => upstream.close(resolve));
  });
  const status = await proxy.start();
  const metadata = { thread_id: "source-http-compaction", turn_id: "already-delivered", request_kind: "compaction" };
  peer = new WebSocket(`ws://127.0.0.1:${status.port}/v1/responses`, {
    headers: { "x-codex-turn-metadata": JSON.stringify(metadata) },
  });
  peer.on("message", bytes => received.push(JSON.parse(bytes.toString())));
  peer.on("error", () => {});
  await once(peer, "open");
  sendJson(peer, { type: "response.create", model: "fixture-model", stream: true, store: false,
    client_metadata: { thread_id: metadata.thread_id, "x-codex-turn-metadata": JSON.stringify(metadata) },
    input: [userMsg("x".repeat(2 * 1024 * 1024))] });
  await until(() => received.some(event => event.type === "response.output_item.done" && event.item?.id === opaqueItem.id),
    4000, "partial HTTP compaction is on the client wire");
  firstResponse.destroy();
  await until(() => peer.readyState === WebSocket.CLOSED || received.some(event => ["error", "response.failed", "response.completed"].includes(event.type)),
    4000, "HTTP attempt settles");
  assert.equal(upstreamCalls, 1);
  assert.equal(attemptEvents.length, 1);
  assert.equal(received.filter(event => event.type === "response.created").length, includeCreated ? 1 : 0);
  assert.deepEqual(received.filter(event => event.type === "response.output_item.done").map(event => event.item), [opaqueItem]);
  assert.equal(received.some(event => event.type === "response.completed"), false);
  assert.equal(proxy.status().operationLedger.protectedOperations, 1);
}

test("native source HTTP does not replay a compaction item already delivered over the client WebSocket", { timeout: 10000 },
  context => assertSourceHttpDoesNotReplayPublishedCompaction(context, true));

test("native source HTTP does not replay a published compaction item without a created frame or response ID", { timeout: 10000 },
  context => assertSourceHttpDoesNotReplayPublishedCompaction(context, false));

test("Case 10 (B-P1-1): silent upstream ignoring response.interrupt on 0-output cancelled request expires at interruptTimeoutMs instead of stalling 30s handoff budget", async context => {
  const metadata = { thread_id: "silent-drain-thread", turn_id: "silent-drain-turn", request_kind: "turn" };
  const state = await startWsProxyFixture(context, {
    interruptTimeoutMs: 120,
    interruptHandoffTimeoutMs: 3000,
    onUpstreamMessage({ socket, callIndex, isInterrupt }) {
      if (isInterrupt) return; // Upstream completely ignores response.interrupt!
      const rid = `resp_silent_${callIndex + 1}`;
      sendJson(socket, { type: "response.created", response: { id: rid, status: "in_progress", output: [] } });
      if (callIndex === 0) return;
      sendJson(socket, {
        type: "response.completed",
        response: { id: rid, status: "completed", output: [{ type: "message", id: "msg_fast", role: "assistant", status: "completed", content: [{ type: "output_text", text: "fast steer rebuild ok" }] }] },
      });
    },
  });

  const first = state.postHttp({ model: "fixture-model", stream: true, input: [userMsg("hello")] }, metadata);
  await until(() => state.upstreamCalls.length === 1 && first.response, 4000, "silent stream before output");
  const t0 = Date.now();
  first.req.destroy();
  await first.done;
  const second = await state.postHttp({ model: "fixture-model", stream: true, input: [userMsg("hello"), userMsg("urgent steer")] }, metadata).done;
  const elapsedMs = Date.now() - t0;
  assert.equal(second.statusCode, 200);
  assert.match(second.bodyText, /fast steer rebuild ok/);
  assert.ok(elapsedMs < 1500, `0-output silent interrupt should expire at ~120ms, not handoff 3000ms (got ${elapsedMs}ms)`);
});
