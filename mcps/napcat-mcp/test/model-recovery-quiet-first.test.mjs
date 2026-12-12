import assert from "node:assert/strict";
import test from "node:test";
import { createRecoveryNotificationRouter, signRecoveryEnvelope } from "../src/model-recovery-notifications.mjs";

function fixture(context, fakeTime = true) {
  if (fakeTime) context.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 500_000 });
  const identity = { ownerId: "owner", nativeSourceId: "native", producerId: "worker", producerPid: 123,
    connectionGeneration: "generation", sourceHashes: { core: "core", runner: "runner", helper: "helper", control: "control" } };
  const client = { metadataUpstreamGeneration: identity.connectionGeneration, closed: false };
  const envelopes = new Map();
  const messages = [];
  const router = createRecoveryNotificationRouter({ ...identity,
    bindingFor: (threadId, turnId, requestId) => ({ ...identity, current: envelopes.get(requestId) }),
    sendNotification(target, message) {
      if (target !== client) assert.equal(target.threadId, message.params.threadId);
      messages.push(message.params);
      return true;
    } });
  const start = (threadId = "thread", turnId = "turn", target = client) => {
    router.expectTurn(target, threadId);
    router.observeNative(target, { method: "turn/started", params: { threadId, turn: { id: turnId } } }, identity.connectionGeneration);
  };
  start();
  const push = (fields = {}) => {
    const requestId = fields.requestId ?? "request";
    const sequence = (envelopes.get(requestId)?.recovery.sequence ?? 0) + 1;
    const current = signRecoveryEnvelope(identity, { type: "model_recovery_state", threadId: "thread", turnId: "turn",
      requestId, operationId: requestId, requestKind: "turn", transport: "ws", reason: "WS_CONNECTION_ERROR",
      acceptance: "rejected", phase: "waiting", category: "temporary", sequence, retryNumber: 1,
      retryAction: "reconnect", recoveryCycleId: "first", willRetry: true, canContinueHttp: false, attemptStarted: false,
      startedAt: 500_000, zeroDeliveryNetworkRetry: true, ...fields }, "ab".repeat(32));
    envelopes.set(requestId, current);
    return router.accept(current);
  };
  return { router, client, envelopes, messages, push, start, tick: ms => context.mock.timers.tick(ms) };
}

test("short automatic WS recovery keeps live state and finishes without a transient error card", context => {
  const state = fixture(context);
  assert.deepEqual(state.push({ retryAfterMs: 5000 }), { accepted: true, notified: false });
  assert.equal(state.router.status()[0].progressState, "backoff");
  state.tick(5000);
  assert.equal(state.push({ phase: "retrying" }).notified, false);
  state.tick(2000);
  state.push({ phase: "resumed", willRetry: false });
  state.push({ phase: "completed", willRetry: false });
  state.tick(30000);
  assert.equal(state.messages.length, 0);
  assert.equal(state.router.status()[0].phase, "completed");
});

test("a slow first reconnect becomes visible once, measured from waiting, without an obsolete countdown", context => {
  const state = fixture(context);
  state.push({ retryAfterMs: 5000 });
  state.tick(5000);
  state.push({ phase: "retrying" });
  state.tick(4999);
  assert.equal(state.messages.length, 0);
  state.tick(1);
  assert.equal(state.messages.length, 1);
  assert.match(state.messages[0].error.message, /WebSocket.*可取消/u);
  assert.doesNotMatch(state.messages[0].error.message, /秒后/u);
  const detail = JSON.parse(state.messages[0].error.additionalDetails).modelRecovery;
  assert.equal(detail.phase, "retrying");
  assert.equal(detail.sequence, 2);
  state.push({ phase: "retrying" });
  state.tick(20000);
  assert.equal(state.messages.length, 1);
});

test("a new retry is immediate and supersedes a delayed first cycle", context => {
  const state = fixture(context);
  state.push({ retryAfterMs: 5000 });
  state.tick(3000);
  const second = { retryNumber: 2, recoveryCycleId: "second", startedAt: Date.now() };
  assert.equal(state.push({ ...second, retryAfterMs: 10000 }).notified, true);
  assert.equal(state.push({ ...second, phase: "retrying" }).notified, false);
  state.tick(20000);
  assert.equal(state.messages.length, 1);
  assert.match(state.messages[0].error.message, /10 秒后.*第2次/u);
});

test("a first wait still pending at ten seconds never claims that a retry started", context => {
  const state = fixture(context);
  state.push({ retryAfterMs: 5000 });
  state.tick(10000);
  assert.equal(state.messages.length, 1);
  assert.match(state.messages[0].error.message, /正在等待.*WebSocket/u);
  assert.doesNotMatch(state.messages[0].error.message, /秒后|正在进行/u);
  state.push({ phase: "retrying" });
  assert.equal(state.messages.length, 1);
});

test("a first wait delivered after its deadline does not restart the countdown", context => {
  const state = fixture(context);
  state.tick(11000);
  assert.equal(state.push({ retryAfterMs: 5000 }).notified, true);
  assert.match(state.messages[0].error.message, /正在等待.*可取消/u);
  assert.doesNotMatch(state.messages[0].error.message, /秒后/u);
  state.push({ phase: "retrying" });
  state.tick(15000);
  assert.equal(state.messages.length, 1);
});

for (const change of ["stopped", "failed", "completed", "resumed", "native", "turn", "closed", "generation", "binding"]) {
  test(`delayed recovery does not outlive ${change}`, context => {
    const state = fixture(context);
    state.push();
    if (change === "closed") state.router.closeClient(state.client);
    else if (change === "generation") state.client.metadataUpstreamGeneration = "new";
    else if (change === "binding") state.envelopes.delete("request");
    else if (change === "turn") state.start("thread", "other-turn");
    else if (change === "native") state.router.observeNative(state.client, { method: "turn/completed",
      params: { threadId: "thread", turn: { id: "turn" } } }, "generation");
    else state.push({ phase: change, willRetry: false });
    state.tick(20000);
    assert.equal(state.messages.length, 0);
  });
}

test("third distinct reconnect in a short window is visible, not three delayed copies", context => {
  const state = fixture(context);
  for (const requestId of ["one", "two", "three"]) {
    state.start(requestId);
    state.push({ requestId, threadId: requestId, startedAt: Date.now() });
    state.push({ requestId, threadId: requestId, phase: "resumed", willRetry: false });
    state.tick(1000);
  }
  assert.deepEqual(state.messages.map(message => message.threadId), ["three"]);
  state.tick(20000);
  assert.equal(state.push({ requestId: "four", startedAt: Date.now() }).notified, false);
  state.router.closeClient(state.client);
});

test("cluster of concurrent clients flushes live notices only to their own turns", context => {
  const state = fixture(context);
  for (const requestId of ["one", "two", "three"]) {
    state.start(requestId, "turn", { ...state.client, threadId: requestId });
    state.push({ requestId, threadId: requestId, startedAt: Date.now() });
    state.tick(4);
  }
  assert.deepEqual(state.messages.map(message => message.threadId), ["one", "two", "three"]);
  state.tick(15000);
  assert.equal(state.messages.length, 3);
});

test("no grace without explicit delivery evidence or for capacity, refusal, late, manual and other paths", context => {
  context.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 500_000 });
  const cases = [{ zeroDeliveryNetworkRetry: undefined }, { zeroDeliveryNetworkRetry: false }, { retryNumber: 2 },
    { reason: "WS_TERMINAL_TIMEOUT" }, { reason: "WS_CONNECT_TIMEOUT" }, { requestKind: "compaction" },
    { retryAfterMs: 15000 }, { category: "authentication" }, { httpStatusCode: 429 }, { httpStatusCode: 503 },
    { failureDiagnostics: { securitySignal: true } }, { failureDiagnostics: { progressObserved: true } },
    { waitContext: "native_request_admission" }, { transport: "http", retryAction: "retry" }, { startedAt: 400000 }];
  for (const fields of cases) {
    const state = fixture(context, false);
    assert.equal(state.push(fields).notified, true, JSON.stringify(fields));
    state.router.closeClient(state.client);
  }
});
