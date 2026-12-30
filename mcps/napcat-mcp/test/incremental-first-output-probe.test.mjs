import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { setImmediate as flush } from "node:timers/promises";
import { createIncrementalResponsesTransport } from "../src/incremental-responses-transport.mjs";

async function fixture(context, { first = "accepted", allow = true, grantUpload = 0, pingFailure } = {}) {
  context.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 500000 });
  context.mock.method(performance, "now", () => Date.now());
  const sockets = [], waits = [], errors = [], probes = [], received = [];
  const advance = async ms => { context.mock.timers.tick(ms); await flush(); };
  const transport = createIncrementalResponsesTransport({ createWebSocket() {
    const socket = new EventEmitter();
    sockets.push(socket);
    socket.readyState = 0;
    socket.send = (wire, sent) => { socket.sent = true; sent?.(); };
    socket.ping = (token, callback) => {
      probes.push({ token, socket, time: Date.now() });
      if (pingFailure === "throw") throw new Error("probe unavailable");
      callback?.(pingFailure === "callback" ? new Error("write unavailable") : undefined);
    };
    socket.pause = socket.resume = () => {};
    socket.terminate = () => { socket.readyState = 3; socket.emit("close", 1000); };
    queueMicrotask(() => { socket.readyState = 1; socket.emit("open"); });
    return socket;
  } });
  const operationId = "synthetic";
  const operation = () => transport.getOperation(operationId);
  const url = "ws://unused.invalid/responses";
  const emit = event => sockets.at(-1).emit("message", Buffer.from(JSON.stringify(event)));
  const start = async attempt => {
    const before = sockets.length;
    const controller = new AbortController();
    const request = transport.createRequestClient({ sessionKey: "session", turnId: "turn", operationId, url, headers: {},
      nativeWebSocket: true, atomicUntilVisibleOutput: true, recoverCleanConnection: true, trackOutputAtEgress: true,
      retryWithoutOutput: attempt > 1, allowFirstOutputWait: attempt > 1 && allow,
      onPacketSending: () => grantUpload,
      payload: { type: "response.create", model: "fixture", input: [{ type: "message", role: "user", content: "sample" }] }
    }).request(url, { signal: controller.signal });
    request.on("error", error => errors.push(error.code));
    request.on("firstOutputWait", fields => waits.push(fields));
    request.on("response", response => {
      response.on("error", error => errors.push(error.code));
      response.on("data", bytes => received.push(bytes.toString()));
    });
    request.end("fixture");
    for (let tries = 0; tries < 10 && (sockets.length === before || !sockets.at(-1).sent); tries++) await flush();
    assert.equal(sockets.length, before + 1);
    assert.equal(sockets.at(-1).sent, true);
    return controller;
  };
  const created = id => emit({ type: "response.created", response: { id, status: "in_progress", output: [] } });
  const done = () => emit({ type: "response.completed", response: { id: "resp_2", status: "completed", output: [] } });
  const pingReply = (token = probes.at(-1).token) => sockets.at(-1).emit("pong", token);
  const placeholder = () => emit({ type: "response.output_item.added", item: {
    type: "function_call", name: "fixture", id: "item", call_id: "call", arguments: "", status: "in_progress" }, output_index: 0 });
  context.after(async () => {
    transport.close();
    await flush();
    assert.equal(transport.status().active, 0);
    assert.equal(transport.status().retainedBytes, 0);
    for (const socket of sockets) assert.equal(socket.listenerCount("pong"), 0);
  });
  await start(1);
  if (first !== "unknown") created("resp_1");
  if (first === "tool") placeholder();
  if (first === "progress") emit({ type: "response.reasoning_text.delta", delta: "x" });
  await advance(120000 + grantUpload);
  assert.equal(operation().reasonCode, "WS_TERMINAL_TIMEOUT");
  assert.equal(probes.length, 0);
  const cancel = await start(2);
  return { advance, start, created, done, placeholder, emit, pingReply, cancel, operation, waits, probes, errors, sockets, received };
}

test("only the confirmed second attempt can get one bounded extension; control pings cannot refresh it", async context => {
  const state = await fixture(context);
  const origin = Date.now();
  state.created("resp_2");
  await state.advance(115999);
  assert.equal(state.probes.length, 0);
  await state.advance(1);
  assert.equal(state.probes.length, 1);
  state.pingReply(Buffer.from("different"));
  state.pingReply();
  assert.equal(state.sockets.at(-1).listenerCount("pong"), 0);
  await state.advance(4000);
  assert.deepEqual(state.waits, [{ generation: 2, attempt: 2, originalDeadlineAt: origin + 120000, extensionMs: 60000,
    extendedDeadlineAt: origin + 180000 }]);
  state.emit({ type: "ping" });
  await state.advance(59999);
  assert.notEqual(state.operation().state, "failed");
  await state.advance(1);
  assert.equal(state.operation().timeoutTiming.timeoutMs, 180000);
  assert.equal(state.operation().timeoutTiming.lastProgressAt, null);
  await state.start(3);
  state.created("resp_3");
  await state.advance(120000);
  assert.equal(state.operation().timeoutTiming.timeoutMs, 120000);
  assert.equal(state.probes.length, 1);
});

for (const first of ["unknown", "progress", "tool", "not-enabled"]) {
  test("no probe after prior " + first, async context => {
    const state = await fixture(context, { first, allow: first !== "not-enabled" });
    state.created("resp_2");
    await state.advance(120000);
    assert.equal(state.operation().reasonCode, "WS_TERMINAL_TIMEOUT");
    assert.equal(state.probes.length, 0);
    assert.equal(state.waits.length, 0);
  });
}

for (const reason of ["no-created", "started-tool", "wrong-pong", "callback", "throw"]) {
  test("no extra time for " + reason, async context => {
    const state = await fixture(context, { pingFailure: reason });
    if (reason !== "no-created") state.created("resp_2");
    await state.advance(116000);
    if (reason === "started-tool") state.placeholder();
    if (state.probes.length) state.pingReply(reason === "wrong-pong" ? Buffer.from("upload") : undefined);
    await state.advance(4000);
    assert.equal(state.operation().timeoutTiming.timeoutMs, 120000);
    assert.equal(state.waits.length, 0);
  });
}

for (const frame of [
  { type: "response.in_progress", response: { id: "resp_2", status: "in_progress",
    output: [{ type: "function_call", id: "pending", arguments: "", status: "in_progress" }] } },
  { type: "response.queued", response: { id: "resp_2", output: [{ type: "custom_tool_call", input: "" }] } },
  { type: "response.in_progress", item: { type: "function_call", arguments: "" } },
  { type: "response.in_progress", response: { id: "resp_2", error: { code: "pending" } } },
]) {
  test("not an empty control frame: " + JSON.stringify(frame), async context => {
    const state = await fixture(context);
    state.created("resp_2");
    await state.advance(116000);
    state.pingReply();
    state.emit(frame);
    await state.advance(4000);
    assert.equal(state.waits.length, 0);
    assert.equal(state.operation().timeoutTiming.timeoutMs, 120000);
  });
}

test("a late delta cannot refresh the extended deadline ahead of a delayed timer callback", async context => {
  const state = await fixture(context);
  state.created("resp_2");
  await state.advance(116000);
  state.pingReply();
  await state.advance(4000);
  context.mock.timers.setTime(Date.now() + 60001);
  state.emit({ type: "response.output_text.delta", delta: "too late" });
  await state.advance(0);
  assert.equal(state.operation().reasonCode, "WS_TERMINAL_TIMEOUT");
  assert.equal(state.operation().timeoutTiming.timeoutMs, 180000);
  assert.equal(state.operation().timeoutTiming.lastProgressAt, null);
});

test("a deadline race retains remote execution evidence and prevents replay", async context => {
  const state = await fixture(context);
  state.created("resp_2");
  await state.advance(116000);
  state.pingReply();
  await state.advance(4000);
  context.mock.timers.setTime(Date.now() + 60001);
  state.emit({ type: "response.output_item.added", item: { type: "mcp_call", id: "remote", status: "in_progress" } });
  await state.advance(0);
  assert.equal(state.operation().canRetry, false);
  assert.equal(state.operation().requiresReconciliation, true);
});

for (const outcome of ["complete", "quota", "remote"]) {
  test("an overdue heartbeat cannot hide a coalesced " + outcome + " frame", async context => {
    const state = await fixture(context);
    state.created("resp_2");
    await state.advance(116000);
    state.pingReply();
    await state.advance(4000);
    context.mock.timers.setTime(Date.now() + 60001);
    state.emit({ type: "response.in_progress", response: { id: "resp_2", status: "in_progress", output: [] } });
    if (outcome === "complete") state.done();
    if (outcome === "quota") state.emit({ type: "error", status: 429, error: { code: "usage_limit_reached" } });
    if (outcome === "remote") state.emit({ type: "response.output_item.added",
      item: { type: "mcp_call", id: "remote", status: "in_progress" } });
    await state.advance(0);
    assert.equal(state.waits.length, 1);
    if (outcome === "complete") return assert.equal(state.operation().state, "completed");
    assert.equal(state.operation().canRetry, false);
    if (outcome === "quota") assert.equal(state.operation().reasonCode, "WS_UPSTREAM_ERROR");
    if (outcome === "remote") assert.equal(state.operation().requiresReconciliation, true);
  });
}

for (const kind of ["message", "custom_tool_call", "function_call"]) {
  for (const split of [false, true]) {
    test("preserve the complete " + kind + " at expiry, placeholder before deadline: " + split, async context => {
      const state = await fixture(context);
      state.created("resp_2");
      await state.advance(116000);
      state.pingReply();
      await state.advance(4000);
      await state.advance(59999);
      const text = kind === "message" ? "完整的一段文字" : kind === "custom_tool_call" ? "probe()" : '{"fixture":true}';
      const field = kind === "message" ? "text" : kind === "custom_tool_call" ? "input" : "arguments";
      const channel = kind === "message" ? "output_text" : kind + "_" + field;
      const base = { type: kind, id: "item" };
      const initial = kind === "message" ? { content: [] } : { name: "probe", call_id: "call", [field]: "" };
      const end = kind === "message" ? { content: [{ type: "output_text", text }] } : { ...initial, [field]: text };
      const item = { ...base, ...end, status: "completed" };
      const added = { type: "response.output_item.added", item: { ...base, ...initial, status: "in_progress" }, output_index: 0 };
      const delta = { type: "response." + channel + ".delta", output_index: 0, item_id: "item", delta: text };
      const done = { type: "response." + channel + ".done", output_index: 0, item_id: "item", [field]: text };
      const finished = { type: "response.output_item.done", item, output_index: 0 };
      const terminal = { type: "response.completed", response: { id: "resp_2", status: "completed", output: [item] } };
      if (split) state.emit(added);
      context.mock.timers.setTime(Date.now() + 2);
      if (!split) state.emit(added);
      for (const frame of [delta, done, finished, terminal]) state.emit(frame);
      await state.advance(0);
      const events = state.received.join("").split("\n").filter(line => line.startsWith("data: "))
        .map(line => JSON.parse(line.slice(6))).filter(frame => frame.type !== "response.created");
      assert.deepEqual(events, [added, delta, done, finished, terminal]);
      assert.equal(state.operation().state, "completed");
      assert.equal(state.waits.length, 1);
    });
  }
}

test("a real delta near the new deadline restores the normal idle timer", async context => {
  const state = await fixture(context, { grantUpload: 2500 });
  state.created("resp_2");
  await state.advance(118500);
  state.pingReply();
  await state.advance(4000);
  assert.equal(state.waits.length, 1);
  await state.advance(59999);
  state.emit({ type: "response.output_text.delta", delta: "received" });
  await state.advance(119999);
  assert.notEqual(state.operation().state, "failed");
  await state.advance(1);
  assert.equal(state.operation().timeoutTiming.timeoutMs, 120000);
  assert.equal(state.operation().timeoutTiming.armedBy, "progress");
  assert.equal(state.probes.length, 1);
});

for (const action of ["complete", "progress", "cancel", "close", "granted-cancel", "granted-close"]) {
  test("cleanup when leaving an active probe: " + action, async context => {
    const state = await fixture(context);
    state.created("resp_2");
    await state.advance(116000);
    const socket = state.sockets.at(-1);
    assert.equal(socket.listenerCount("pong"), 1);
    if (action.startsWith("granted")) {
      state.pingReply();
      await state.advance(4000);
      assert.equal(state.waits.length, 1);
    }
    if (action === "complete") state.done();
    if (action === "progress") state.emit({ type: "response.reasoning_text.delta", delta: "new" });
    if (action.endsWith("cancel")) state.cancel.abort();
    if (action.endsWith("close")) {
      socket.readyState = 3;
      socket.emit("close", 1006);
    }
    await flush();
    assert.equal(socket.listenerCount("pong"), 0);
    state.pingReply();
    await state.advance(65000);
    assert.equal(state.waits.length, action.startsWith("granted") ? 1 : 0);
    if (action.endsWith("cancel")) assert.equal(state.operation().reasonCode, "ABORT_ERR");
    if (action.endsWith("close")) assert.equal(state.operation().reasonCode, "WS_CONNECTION_CLOSED");
    if (action === "complete") assert.equal(state.operation().state, "completed");
    if (action === "progress") assert.notEqual(state.operation().state, "failed");
  });
}
