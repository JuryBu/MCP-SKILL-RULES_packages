import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { setImmediate as yieldIO } from "node:timers/promises";
import test from "node:test";
import { createIncrementalResponsesTransport } from "../src/incremental-responses-transport.mjs";

async function fixture(context, { warm = false, compact = false, ...options } = {}) {
  context.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 500_000 });
  const socket = new EventEmitter();
  socket.readyState = 0;
  socket.send = (wire, callback) => {
    socket.packet = JSON.parse(wire);
    callback?.();
  };
  socket.terminate = () => {
    socket.readyState = 3;
    socket.emit("close", 1000);
  };
  socket.pause = socket.resume = () => {};
  const transport = createIncrementalResponsesTransport({ ...options, createWebSocket() {
    queueMicrotask(() => {
      socket.readyState = 1;
      socket.emit("open");
    });
    return socket;
  } });
  context.after(() => {
    transport.close();
    assert.equal(transport.status().active, 0);
    assert.equal(transport.status().retainedBytes, 0);
  });
  const url = "ws://unused.invalid/responses";
  const client = transport.createRequestClient({ sessionKey: "session", operationId: "operation", url, headers: {},
    nativeWebSocket: true, compactionRequest: compact,
    payload: { type: "response.create", model: "fixture", ...(warm ? { generate: false } : {}),
      input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "fixture-secret" }] }] } });
  const request = client.request(url);
  const state = { request, operation: () => transport.getOperation("operation"),
    emit: event => socket.emit("message", Buffer.from(JSON.stringify(event))),
    advance: async ms => { context.mock.timers.tick(ms); await yieldIO(); } };
  const failed = error => { state.error = error; };
  request.on("error", failed);
  request.on("response", response => {
    response.on("error", failed);
    response.resume();
  });
  request.end("fixture");
  for (let attempts = 0; attempts < 8 && !socket.packet; attempts += 1) await yieldIO();
  assert.ok(socket.packet, state.error?.code ?? JSON.stringify(state.operation()));
  assert.equal(socket.packet.generate === false, warm);
  return state;
}

test("default 120s timer records a frame without mistaking it for progress", async context => {
  const state = await fixture(context);
  await state.advance(119_999);
  state.emit({ type: "response.created", response: { id: "resp_private", status: "in_progress", output: [] } });
  assert.equal(state.operation().timeoutTiming, undefined);
  await state.advance(1);
  assert.equal(state.error.code, "WS_TERMINAL_TIMEOUT");
  const timing = state.operation().timeoutTiming;
  assert.deepEqual(timing, { kind: "generation", armedBy: "send", timerArmedAt: 500_000,
    timeoutMs: 120_000, deadlineAt: 620_000, firedAt: 620_000, timerLagMs: 0,
    lastProgressAt: null, lastFrameAt: 619_999 });
  assert.deepEqual(state.error.nativeTransportAttempt.timeoutTiming, timing);
  timing.timerArmedAt = -1;
  assert.equal(state.operation().timeoutTiming.timerArmedAt, 500_000);
});

test("duplicate reasoning does not move the last progress deadline or leak content", async context => {
  const state = await fixture(context, { responseTimeoutMs: 100 });
  const reasoning = { type: "response.output_item.done", item: { type: "reasoning", id: "private-id", encrypted_content: "private-content" } };
  await state.advance(80);
  state.emit(reasoning);
  await state.advance(80);
  state.emit(reasoning);
  await state.advance(19);
  assert.equal(state.error, undefined);
  await state.advance(1);
  assert.equal(state.error.code, "WS_TERMINAL_TIMEOUT");
  const timing = state.operation().timeoutTiming;
  assert.equal(timing.lastProgressAt, 500_080);
  assert.equal(timing.lastFrameAt, 500_160);
  assert.equal(timing.armedBy, "progress");
  assert.equal(timing.timerArmedAt, 500_080);
  assert.equal(timing.deadlineAt, 500_180);
  assert.doesNotMatch(JSON.stringify(timing), /private|secret/u);
});

for (const kind of ["prewarm", "compaction"]) {
  test(`${kind} deadline is distinguishable from a generation idle timeout`, async context => {
    const warm = kind === "prewarm";
    const state = await fixture(context, { warm, compact: !warm, prewarmTimeoutMs: 200, compactionAttemptTimeoutMs: 200 });
    await state.advance(201);
    assert.equal(state.error.code, warm ? "WS_PREWARM_TIMEOUT" : "WS_TERMINAL_TIMEOUT");
    const timing = state.operation().timeoutTiming;
    assert.equal(timing.kind, kind);
    assert.ok(timing.timeoutMs > 0 && timing.timeoutMs <= 200);
    assert.equal(timing.lastProgressAt, null);
    assert.equal(timing.lastFrameAt, null);
  });
}

for (const outcome of ["cancel", "complete"]) {
  test(`${outcome} does not create stale timeout metadata`, async context => {
    const state = await fixture(context, { responseTimeoutMs: 100 });
    if (outcome === "cancel") state.request.destroy();
    else state.emit({ type: "response.completed", response: { id: "resp_fixture", status: "completed", output: [] } });
    await state.advance(500);
    assert.notEqual(state.error?.code, "WS_TERMINAL_TIMEOUT");
    assert.equal(state.operation().timeoutTiming, undefined);
  });
}
