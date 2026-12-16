import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createCodexModelStreamProxy } from "../src/codex-model-stream-proxy.mjs";
import { createInnerNativeTurnSource } from "../src/inner-native-turn-source.mjs";
import { createInnerProxyCoordinator } from "../src/inner-proxy-coordinator.mjs";

const priorToolResult = { type: "function_call_output", call_id: "prior-call", output: "keep this prior result" };
const sse = event => `data: ${JSON.stringify(event)}\n\n`;
const responseStart = id => ({ type: "response.created", response: { id, status: "in_progress", output: [] } });
const responseDone = (id, output) => ({ type: "response.completed", response: { id, status: "completed", output } });
const localTool = (type, id) => ({ type, id, name: "fixture_tool", call_id: `call_${id}`, status: "in_progress",
  ...(type === "function_call" ? { arguments: "" } : type === "custom_tool_call" ? { input: "" } : {}) });
const toolAdded = (item, outputIndex = 0) => ({ type: "response.output_item.added", item, output_index: outputIndex });
const toolDone = (item, outputIndex = 0) => ({ type: "response.output_item.done",
  item: { ...item, status: "completed" }, output_index: outputIndex });
const toolDelta = (family, item, outputIndex, delta) => ({ type: `response.${family}.delta`, item_id: item.id,
  output_index: outputIndex, delta });
const proposedTool = localTool("custom_tool_call", "discardable-tool");
const startedTool = toolAdded(proposedTool);
const proposedDelta = toolDelta("custom_tool_call_input", proposedTool, 0, "staged fragment");
const assistantText = { type: "response.output_text.delta", delta: "already shown", item_id: "assistant-text",
  output_index: 1, content_index: 0 };

function responseEvents(wire) {
  return wire.split(/\r?\n\r?\n/u).flatMap(frame =>
    frame.split(/\r?\n/u).filter(line => line.startsWith("data: {")).map(line => JSON.parse(line.slice(6))));
}

async function fixture(context, { first, success = [responseStart("healthy-response"), responseDone("healthy-response", [])],
  end = "reset", keepFailing = false, payload = {}, maxConsecutiveAttempts = 6, cancelAt = null } = {}) {
  const requests = [];
  const events = [];
  const sockets = new Set();
  const clientAbort = new AbortController();
  const firstChunk = [responseStart("discardable-response"), ...first].map(event =>
    typeof event === "string" ? event : sse(event)).join("");
  let cancelObserved = false;
  const upstream = http.createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    requests.push(Buffer.concat(chunks));
    response.writeHead(200, { "content-type": "text/event-stream" });
    if (requests.length >= 9 || requests.length > 1 && !keepFailing) {
      response.end(success.map(sse).join(""));
      return;
    }
    await new Promise(resolve => response.write(firstChunk, resolve));
    if (end === "eof") response.end();
    else {
      await delay(35);
      if (!response.destroyed) response.socket.resetAndDestroy();
    }
  });
  upstream.on("connection", socket => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  upstream.listen(0, "127.0.0.1");
  context.after(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise(resolve => upstream.close(resolve));
  });
  await once(upstream, "listening");
  const proxy = createCodexModelStreamProxy({ host: "127.0.0.1", port: 0,
    upstreamOrigin: `http://127.0.0.1:${upstream.address().port}`,
    managedRecovery: true, coordinatedCapacityRetry: true, maxConsecutiveAttempts,
    managedRetryBaseMs: cancelAt === "retry" ? 200 : 15, firstProgressTimeoutMs: 2000, firstLastProgressTimeoutMs: 2000,
    fastRetryDelayMs: 0, rapidRetryMinimumMs: 10,
    onEvent(event) {
      events.push(event);
      if (cancelAt === "tool" ? event.type === "tool_call_observed"
        : cancelAt === "retry" && event.type === "model_recovery_state" && event.phase === "waiting") {
        cancelObserved = true;
        clientAbort.abort();
      }
    } });
  context.after(async () => {
    clientAbort.abort();
    await proxy.stop();
    assert.equal(proxy.status().activeRequests, 0);
    assert.equal(proxy.status().requestBuffer.usedBytes, 0);
  });
  await proxy.start();
  const body = JSON.stringify({ model: "local-fixture", stream: true, store: false,
    input: [{ role: "user", content: "test request" },
      { type: "function_call", name: "prior", arguments: "{}", call_id: priorToolResult.call_id }, priorToolResult],
    ...payload });
  const request = async () => {
    try {
      const response = await fetch(`http://127.0.0.1:${proxy.status().port}/backend-api/codex/responses`, {
        method: "POST", headers: { "content-type": "application/json", accept: "text/event-stream",
          "x-codex-turn-metadata": JSON.stringify({ request_kind: "turn", thread_id: "local-thread", turn_id: "local-turn" }) },
        body, signal: AbortSignal.any([clientAbort.signal, AbortSignal.timeout(5500)]) });
      assert.equal(response.status, 200);
      return await response.text();
    } catch (error) {
      if (!clientAbort.signal.aborted) throw error;
      return "";
    }
  };
  return { request, requests, events, body, cancelled: () => cancelObserved };
}

const positiveTools = [
  ["function_call", "function_call_arguments", 1],
  ["custom_tool_call", "custom_tool_call_input", 1069],
  ["local_shell_call", "local_shell_call", 1],
];
for (const [type, family, fragments] of positiveTools) {
  test(`staged reset continues same operation: ${type}`, { timeout: 8000 }, async context => {
    const discarded = localTool(type, "discardable-tool");
    const delivered = { ...localTool(type, "healthy-tool"), status: "completed" };
    const setup = await fixture(context, {
      first: [toolAdded(discarded), ...Array.from({ length: fragments }, () =>
        toolDelta(family, discarded, 0, "fragment-".repeat(16))), { type: "ping", response_id: "discardable-response" }],
      success: [responseStart("healthy-response"), toolAdded(delivered), toolDone(delivered),
        responseDone("healthy-response", [delivered])],
    });
    const wire = await setup.request();
    assert.equal(setup.requests.length, 2, "an incomplete local tool was not recovered in the original request");
    assert.ok(setup.requests.every(bytes => bytes.toString() === setup.body));
    assert.deepEqual(JSON.parse(setup.requests[1]).input.at(-1), priorToolResult);
    assert.doesNotMatch(wire, /discardable-response|discardable-tool|msg_proxy_/u);
    const deliveredEvents = responseEvents(wire);
    assert.equal(deliveredEvents.filter(event => event.type === "response.created").length, 1);
    assert.deepEqual(deliveredEvents.filter(event => event.type === "response.output_item.done").map(event => event.item), [delivered]);
    assert.equal(deliveredEvents.at(-1).response.id, "healthy-response");
    const attempts = setup.events.filter(event => event.type === "upstream_attempt_finished");
    assert.deepEqual(attempts.map(attempt => [attempt.kind, attempt.reason]), [
      ["retryable_failure", "ECONNRESET"], ["completed", null],
    ]);
    assert.equal(new Set(attempts.map(attempt => attempt.requestId)).size, 1);
    assert.ok(attempts[0].requestId);
    assert.ok(setup.events.some(event => event.type === "tool_call_observed"));
    assert.ok(!setup.events.some(event => event.type === "native_retry_signal"));
  });
}

for (const [name, settings] of [
  ["already-delivered text", { first: [startedTool, assistantText, proposedDelta] }],
  ["completed tool awaiting its response barrier", { first: [startedTool, proposedDelta, toolDone(proposedTool)] }],
  ["hosted execution", { first: [startedTool, proposedDelta,
    toolAdded({ type: "mcp_call", id: "remote-tool", status: "in_progress" }, 1)] }],
  ["hosted read", { first: [startedTool, proposedDelta,
    toolAdded({ type: "web_search_call", id: "search", status: "in_progress" }, 1)] }],
  ["unknown response event", { first: [startedTool, proposedDelta, { type: "response.fixture_unrecognized" }] }],
  ["conflicting local binding", { first: [startedTool, { ...proposedDelta, item_id: "unbound-tool" }] }],
  ["duplicate output slot", { first: [startedTool, proposedDelta, toolAdded(localTool("function_call", "other-tool"))] }],
  ["partial unknown wire frame", { first: [startedTool, proposedDelta, 'data: {"type":"response.mcp_call.in_'] }],
  ["bare EOF", { first: [startedTool, proposedDelta], end: "eof" }],
  ["bare EOF with held completion", { first: [startedTool, proposedDelta, toolDone(proposedTool)], end: "eof" }],
  ["stored request", { first: [startedTool, proposedDelta], payload: { store: true } }],
  ["background request", { first: [startedTool, proposedDelta], payload: { background: true } }],
  ["hosted tool is declared", { first: [startedTool, proposedDelta], payload: { tools: [{ type: "web_search" }] } }],
  ["staging bytes exceeded", { first: [startedTool, { ...proposedDelta, delta: "分".repeat(180000) }] }],
  ["staging frame count exceeded", { first: [startedTool, ...Array.from({ length: 2050 }, () => proposedDelta)] }],
  ["capacity failure after local parameters", { first: [startedTool, proposedDelta, { type: "response.failed",
    response: { id: "discardable-response", status: "failed", output: [], error: { code: "server_is_overloaded" } } }], end: "eof" }],
]) {
  test(`no second upstream send: ${name}`, { timeout: 8000 }, async context => {
    const setup = await fixture(context, settings);
    const wire = await setup.request();
    assert.equal(setup.requests.length, 1);
    assert.doesNotMatch(wire, /healthy-response/u);
    if (name === "already-delivered text") assert.match(wire, /already shown/u);
    if (name.startsWith("staging ")) assert.match(wire, /discardable-response/u);
    if (settings.first.some(event => event.type === "response.output_item.done")) {
      assert.ok(!responseEvents(wire).some(event => event.type === "response.output_item.done"
        && event.item?.id === proposedTool.id));
    }
  });
}

for (const cancelAt of ["tool", "retry"]) {
  test(`client cancellation prevents replay at ${cancelAt}`, { timeout: 8000 }, async context => {
    const setup = await fixture(context, { first: [startedTool, proposedDelta], cancelAt });
    assert.equal(await setup.request(), "");
    await delay(cancelAt === "retry" ? 260 : 120);
    assert.equal(setup.cancelled(), true);
    assert.equal(setup.requests.length, 1);
    assert.ok(!setup.events.some(event => event.type === "upstream_attempt_started" && event.serverAttempt > 1));
  });
}

test("repeated staged resets stop at the original attempt limit", { timeout: 8000 }, async context => {
  const setup = await fixture(context, { first: [startedTool, proposedDelta], keepFailing: true, maxConsecutiveAttempts: 3 });
  const wire = await setup.request();
  assert.equal(setup.requests.length, 3);
  assert.doesNotMatch(wire, /discardable-response|discardable-tool|healthy-response/u);
  assert.ok(setup.events.some(event => event.type === "model_recovery_state" && event.phase === "failed" && !event.willRetry));
  assert.ok(!setup.events.some(event => event.type === "native_retry_signal"));
});

test("successful interleaved tools flush in wire order, only with a real terminal response", { timeout: 8000 }, async context => {
  const otherTool = localTool("function_call", "function-second");
  const firstDone = toolDone(proposedTool);
  const secondDone = toolDone(otherTool, 1);
  const first = [startedTool, toolAdded(otherTool, 1), proposedDelta, toolDelta("function_call_arguments", otherTool, 1, "{}"),
    firstDone, secondDone, responseDone("discardable-response", [firstDone.item, secondDone.item])];
  const setup = await fixture(context, { first, end: "eof" });
  const wire = await setup.request();
  assert.equal(setup.requests.length, 1);
  assert.deepEqual(responseEvents(wire).filter(event => !["ping", "proxy.keepalive"].includes(event.type)),
    [responseStart("discardable-response"), ...first]);
});

test("coordinator and working-tree runner preserve staged reset recovery and do not recover bare EOF", { timeout: 55000 },
  async context => {
    const sourceRoot = fileURLToPath(new URL("../src/", import.meta.url));
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "http-local-staging-"));
    const identity = Object.freeze({ generation: "local-fixture" });
    const requests = new Map();
    const events = [];
    const hash = bytes => createHash("sha256").update(bytes).digest("hex");
    const upstream = http.createServer(async (request, response) => {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const body = Buffer.concat(chunks);
      const { model } = JSON.parse(body);
      const seen = requests.get(model) ?? [];
      seen.push(hash(body));
      requests.set(model, seen);
      response.writeHead(200, { "content-type": "text/event-stream" });
      if ((model === "staged-reset" || model === "staged-eof") && seen.length === 1) {
        const incomingId = `first-${model}`;
        const frames = [responseStart(incomingId), { ...startedTool, response_id: incomingId },
          { ...proposedDelta, response_id: incomingId }];
        await new Promise(resolve => response.write(frames.map(sse).join(""), resolve));
        if (model === "staged-eof") response.end();
        else {
          await delay(50);
          if (!response.destroyed) response.socket.resetAndDestroy();
        }
        return;
      }
      const delivered = localTool("custom_tool_call", "delivered-tool");
      const done = toolDone(delivered);
      const responseId = `completed-${model}`;
      const output = model === "staged-reset" ? [toolAdded(delivered), done] : [{ ...assistantText, delta: "follow-up succeeded" }];
      response.end([responseStart(responseId), ...output, responseDone(responseId, model === "staged-reset" ? [done.item] : [])]
        .map(sse).join(""));
    });
    let coordinator;
    context.after(async () => {
      try {
        await coordinator?.close();
        if (coordinator) assert.equal(coordinator.liveCodeParticipant().snapshot().state.rootBodyBudget.status().usedBytes, 0);
      } finally {
        upstream.closeAllConnections();
        if (upstream.listening) await new Promise(resolve => upstream.close(resolve));
        assert.equal(path.dirname(fs.realpathSync(root)), fs.realpathSync(os.tmpdir()));
        assert.ok(path.basename(root).startsWith("http-local-staging-"));
        fs.rmSync(root, { recursive: true, maxRetries: 3, retryDelay: 100 });
        assert.equal(fs.existsSync(root), false);
      }
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    coordinator = createInnerProxyCoordinator({
      mode: "isolated", ownerId: "http-local-staging-test", nativeSourceId: "http-local-staging-client",
      checkpointRoot: root, upstreamOrigin: `http://127.0.0.1:${upstream.address().port}`,
      environment: { MODEL_OBSERVER_ENABLED: "false", CODEX_MODEL_STREAM_PROXY_MANAGED_RECOVERY: "1",
        CODEX_MODEL_STREAM_PROXY_MANAGED_RETRY_BASE_MS: "20", CODEX_MODEL_STREAM_PROXY_INCREMENTAL_WS: "0",
        CODEX_MODEL_STREAM_PROXY_INCREMENTAL_IMAGES: "0", CODEX_MODEL_STREAM_PROXY_NATIVE_WS_ENABLED: "1",
        CODEX_MODEL_STREAM_PROXY_HEARTBEAT_INTERVAL_MS: "100" },
      getExpectedNativeIdentity: Object.assign(async () => identity, { isCurrent: current => current === identity }),
      onEvent: event => events.push(event),
    });
    const files = { runner: "codex-model-stream-proxy-runner.mjs", core: "codex-model-stream-proxy.mjs",
      helper: "thread-recovery-handoff.mjs", control: "inner-runner-handoff-control.mjs" };
    const expectedHashes = Object.fromEntries(Object.entries(files).map(([name, file]) =>
      [name, hash(fs.readFileSync(path.join(sourceRoot, file)))]));
    const endpoint = await coordinator.start({ runnerPath: path.join(sourceRoot, files.runner), expectedHashes });
    const native = createInnerNativeTurnSource({ sourceId: "http-local-staging-client", coordinator });
    const beginTurn = async suffix => {
      const threadId = `http-local-${suffix}`;
      const turnId = `turn-${suffix}`;
      await native.observe({ method: "turn/started", recoveryConnectionGeneration: identity.generation,
        params: { threadId, turn: { id: turnId } } });
      return { threadId, turnId };
    };
    const submit = async ({ threadId, turnId }, model, input) => {
      const response = await fetch(`http://127.0.0.1:${endpoint.port}/backend-api/codex/responses`, {
        method: "POST", headers: { "content-type": "application/json", accept: "text/event-stream",
          "x-codex-turn-metadata": JSON.stringify({ request_kind: "turn", thread_id: threadId, turn_id: turnId }) },
        body: JSON.stringify({ model, stream: true, store: false, input }), signal: AbortSignal.timeout(42000) });
      assert.equal(response.status, 200);
      return response.text();
    };
    const resetTurn = await beginTurn("reset");
    const eofTurn = await beginTurn("eof");
    const input = [{ role: "user", content: "local fixture" }, priorToolResult];
    const [eofWire, recoveredWire] = await Promise.all([
      submit(eofTurn, "staged-eof", input), submit(resetTurn, "staged-reset", input),
    ]);
    assert.doesNotMatch(recoveredWire, /first-staged-reset|discardable-tool|msg_proxy_/u);
    const toolEvents = responseEvents(recoveredWire).filter(event => event.type === "response.output_item.done");
    assert.equal(toolEvents.length, 1);
    const tool = toolEvents[0].item;
    assert.equal(tool.id, "delivered-tool");
    assert.match(await submit(resetTurn, "after-tool", [...input, tool,
      { type: "custom_tool_call_output", call_id: tool.call_id, output: "fixture follow-up" }]), /follow-up succeeded/u);
    assert.doesNotMatch(eofWire, /completed-staged-eof/u);
    assert.deepEqual([...requests].map(([model, seen]) => [model, seen.length]).sort(),
      [["after-tool", 1], ["staged-eof", 1], ["staged-reset", 2]]);
    assert.equal(new Set(requests.get("staged-reset")).size, 1);
    assert.ok(!events.some(event => event.type === "root_http_client_recovery"));
    const worker = coordinator.status().workers.find(item => item.alive);
    const diagnostics = fs.readFileSync(path.join(root, worker.workerId, "codex-model-stream-proxy.jsonl"), "utf8")
      .trim().split(/\r?\n/u).map(line => JSON.parse(line));
    const finishes = diagnostics.filter(event => event.type === "upstream_attempt_finished");
    const disconnect = finishes.find(event => event.reason === "ECONNRESET");
    assert.deepEqual(finishes.filter(event => event.requestId === disconnect.requestId).map(event => event.kind),
      ["retryable_failure", "completed"]);
    assert.ok(finishes.some(event => event.reason === "STREAM_ENDED_WITHOUT_COMPLETION"));
    context.diagnostic(`runner=${expectedHashes.runner} upstream: reset=2 same operation, tool follow-up=1, bare EOF=1`);
  });
