import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { createInnerInternalMemoryRouter } from "../src/inner-internal-memory-router.mjs";
import { createInternalMemoryRequestAuthority } from "../src/internal-memory-request-authority.mjs";
import { attachInnerRunnerHandoffControl, HANDOFF_CHANNEL } from "../src/inner-runner-handoff-control.mjs";

const fixtureNow = 1800000000000;
const secret = "PRIVATE_ROUTER_DIAGNOSTIC_FIXTURE";
const metadata = { request_kind: "memory", turn_id: "fixture-turn", thread_source: "memory_consolidation", turn_trigger: "memory_consolidation" };
const packet = () => ({ input: [{ role: "user", content: secret }], client_metadata: { "x-codex-turn-metadata": JSON.stringify(metadata) } });
const socket = () => Object.assign(new EventEmitter(), { destroyed: false });
const request = nativeSocket => ({ socket: nativeSocket, method: "POST", url: "/v1/responses", headers: {}, aborted: false });

function fixture(context, { workerClock = fixtureNow, rejectLog = false } = {}) {
  const events = [];
  const grants = [];
  const authority = createInternalMemoryRequestAuthority({ now: () => workerClock });
  const worker = { child: { pid: 20001 }, ready: { instanceToken: "fixture-worker-instance", status: { port: 41001 } } };
  const native = { pid: 12345, parentPid: 11111, creationTime: "fixture-created", executablePath: "fixture-native", generation: "fixture-generation" };
  let lastReply;
  let sequence = 0;
  let revocations = 0;
  const ipc = Object.assign(new EventEmitter(), { connected: true,
    send(message, callback) { lastReply = JSON.parse(JSON.stringify(message)); callback?.(); },
    disconnect() { this.connected = false; } });
  const controlConfig = { ownerId: "fixture-owner", capability: "d".repeat(64) };
  const control = attachInnerRunnerHandoffControl({ config: controlConfig, ipc, instanceToken: worker.ready.instanceToken,
    runnerPath: new URL("../src/codex-model-stream-proxy-runner.mjs", import.meta.url),
    proxy: { status: () => ({ running: true }),
      authorizeInternalMemoryRequest(input) { grants.push(input); return authority.authorize(input); },
      revokeInternalMemoryConnection(input) { revocations += 1; return authority.revoke(input); } },
    onEvent: event => events.push(JSON.parse(JSON.stringify(event))), shutdown() {}, isStopping: () => false });
  const expected = async () => ({ ...native });
  expected.isCurrent = () => true;
  const router = createInnerInternalMemoryRouter({ now: () => fixtureNow, getExpectedIdentity: expected,
    verifier: { verify: async () => ({ trusted: true, identity: { ...native } }), dispose() {} },
    getDefaultWorker: () => worker, isWorkerAlive: () => true, isClosing: () => false,
    async control(target, method, params) {
      ipc.emit("message", { channel: HANDOFF_CHANNEL, ownerId: controlConfig.ownerId, capability: controlConfig.capability,
        instanceToken: target.ready.instanceToken, requestId: `coordinator-${++sequence}`, method, ...params });
      if (lastReply.ok !== true) throw Object.assign(new Error(lastReply.error.code), { code: lastReply.error.code });
      return lastReply.result;
    },
    onEvent(event) { events.push(JSON.parse(JSON.stringify(event))); if (rejectLog) throw new Error("fixture-log-unavailable"); } });
  context.after(() => { router.dispose(); control.close(); authority.close(); });
  return { router, events, grants, authority, revocations: () => revocations };
}

test("real control rejection survives code-only parent errors and correlates later quarantined socket refusals", async context => {
  const state = fixture(context, { workerClock: fixtureNow + 115009 });
  const nativeSocket = socket();
  await assert.rejects(state.router.acquire({ payload: packet(), request: request(nativeSocket) }), { code: "INTERNAL_MEMORY_GRANT_INVALID" });
  await assert.rejects(state.router.acquire({ payload: packet(), request: request(nativeSocket) }), { code: "INTERNAL_MEMORY_CONNECTION_CHANGED" });
  const controlEvent = state.events.find(event => event.type === "handoff_control_result" && event.ok === false);
  const rejected = state.events.find(event => event.type === "internal_memory_authorization_rejected");
  const retired = state.events.find(event => event.type === "internal_memory_connection_retired");
  const reused = state.events.find(event => event.type === "internal_memory_connection_rejected");
  assert.equal(controlEvent.diagnostics.failedField, "expiresAt");
  assert.equal(controlEvent.diagnostics.constructedAt, fixtureNow);
  assert.equal(controlEvent.diagnostics.validatedAt, fixtureNow + 115009);
  assert.equal(controlEvent.diagnostics.expiryOverrunMs, 9);
  for (const event of [rejected, retired, reused]) {
    assert.equal(event.diagnostics.socketHash, controlEvent.diagnostics.socketHash);
    assert.equal(event.diagnostics.connectionHash, controlEvent.diagnostics.connectionHash);
    assert.equal(event.diagnostics.workerPid, 20001);
  }
  assert.equal(rejected.diagnostics.operationHash, controlEvent.diagnostics.operationHash);
  assert.equal(retired.quarantined, true);
  assert.equal(state.grants.length, 1);
  assert.equal(state.revocations(), 1);
  assert.equal(state.authority.status().steps, 0);
  const encoded = JSON.stringify(state.events);
  for (const value of [secret, state.grants[0].connectionToken, state.grants[0].operationId, "fixture-generation", metadata.turn_id]) {
    assert.ok(!encoded.includes(value));
  }
});

test("new socket receives a different diagnostic identity without reusing a retired connection", async context => {
  const state = fixture(context, { workerClock: fixtureNow + 120009 });
  for (let index = 0; index < 2; index += 1) {
    await assert.rejects(state.router.acquire({ payload: packet(), request: request(socket()) }), { code: "INTERNAL_MEMORY_GRANT_INVALID" });
  }
  const errors = state.events.filter(event => event.type === "handoff_control_result" && event.ok === false);
  assert.equal(errors.length, 2);
  assert.notEqual(errors[0].diagnostics.socketHash, errors[1].diagnostics.socketHash);
  assert.notEqual(errors[0].diagnostics.connectionHash, errors[1].diagnostics.connectionHash);
  assert.equal(errors[0].diagnostics.operationHash, errors[1].diagnostics.operationHash);
});

test("diagnostic event sink failure preserves original refusal, quarantine, and exactly-once revocation", async context => {
  const state = fixture(context, { workerClock: fixtureNow + 120009, rejectLog: true });
  const nativeSocket = socket();
  await assert.rejects(state.router.acquire({ payload: packet(), request: request(nativeSocket) }), { code: "INTERNAL_MEMORY_GRANT_INVALID" });
  await assert.rejects(state.router.acquire({ payload: packet(), request: request(nativeSocket) }), { code: "INTERNAL_MEMORY_CONNECTION_CHANGED" });
  assert.equal(state.grants.length, 1);
  assert.equal(state.revocations(), 1);
});

test("successful grants leave cross-process clock headroom under 120000ms and diagnostic context is absent from authority status", async context => {
  const state = fixture(context);
  const lease = await state.router.acquire({ payload: packet(), request: request(socket()) });
  lease.validate();
  assert.equal(state.grants[0].expiresAt - state.grants[0].diagnostics.constructedAt, 115000);
  const status = JSON.stringify(state.authority.status());
  assert.ok(!status.includes("socketHash"));
  assert.ok(!status.includes("constructedAt"));
  assert.ok(!status.includes(state.grants[0].connectionToken));
});

test("cross-process clock skew absorbs 1ms..5000ms skew while still rejecting >120000ms ttl_exceeded and real expiry", async context => {
  for (const skewMs of [1, 4, 5, 5000]) {
    const state = fixture(context, { workerClock: fixtureNow - skewMs });
    const lease = await state.router.acquire({ payload: packet(), request: request(socket()) });
    lease.validate();
    assert.equal(state.authority.status().pendingPermits, 1);
  }
  const overSkew = fixture(context, { workerClock: fixtureNow - 5001 });
  await assert.rejects(overSkew.router.acquire({ payload: packet(), request: request(socket()) }), { code: "INTERNAL_MEMORY_GRANT_INVALID" });
  const overSkewEvent = overSkew.events.find(event => event.type === "handoff_control_result" && event.ok === false);
  assert.equal(overSkewEvent?.diagnostics?.failedField, "expiresAt");
  assert.equal(overSkewEvent?.diagnostics?.reason, "ttl_exceeded");

  const expired = fixture(context, { workerClock: fixtureNow + 115000 });
  await assert.rejects(expired.router.acquire({ payload: packet(), request: request(socket()) }), { code: "INTERNAL_MEMORY_GRANT_INVALID" });
  const expiredEvent = expired.events.find(event => event.type === "handoff_control_result" && event.ok === false);
  assert.equal(expiredEvent?.diagnostics?.failedField, "expiresAt");
  assert.equal(expiredEvent?.diagnostics?.reason, "expired");
});
