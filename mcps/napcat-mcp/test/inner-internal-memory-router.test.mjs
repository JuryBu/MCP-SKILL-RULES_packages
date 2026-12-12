import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { createInnerInternalMemoryRouter } from "../src/inner-internal-memory-router.mjs";
import { createInternalMemoryRequestAuthority, INTERNAL_MEMORY_CONNECTION_HEADER } from "../src/internal-memory-request-authority.mjs";

const metadataHeader = "x-codex-turn-metadata";
const subagentHeader = "x-openai-subagent";
const fixtureNow = 1800000000000;
const failure = code => Object.assign(new Error(code), { code });
const nextTick = () => new Promise(resolve => setImmediate(resolve));
const metadata = (kind = "extract", turnId = "fixture-turn") => ({
  request_kind: kind === "extract" ? "memory" : kind === "consolidate" ? "turn" : "compaction",
  ...(kind === "extract" ? {} : { thread_id: "fixture-internal-thread" }),
  turn_id: turnId, thread_source: "memory_consolidation", turn_trigger: "memory_consolidation",
});
const packet = (kind = "extract", turnId = "fixture-turn") => ({
  type: "response.create", model: "fixture-model", stream: true,
  input: [{ role: "user", content: "SYNTHETIC_ROUTER_FIXTURE_ONLY" }],
  client_metadata: { thread_id: kind === "extract" ? "fixture-parent-thread" : "fixture-internal-thread",
    ...(kind === "extract" ? {} : { [subagentHeader]: "memory_consolidation" }),
    [metadataHeader]: JSON.stringify(metadata(kind, turnId)) },
});
const nativeIdentity = () => ({ pid: 12345, parentPid: 10000,
  creationTime: "2026-01-01T00:00:00.000Z", executablePath: "C:\\synthetic-fixture\\native.exe", generation: "fixture-generation-1" });
const prewarmPacket = () => ({ type: "response.create", generate: false, input: [], model: "fixture-model",
  client_metadata: { [subagentHeader]: "memory_consolidation", [metadataHeader]: JSON.stringify({
    request_kind: "prewarm", turn_id: "", thread_source: "memory_consolidation" }) } });
const fakeChild = pid => Object.assign(new EventEmitter(), { pid, connected: true, exitCode: null, signalCode: null });
const fakeWorker = (workerId = "fixture-worker-1", pid = 20001) => ({ workerId, child: fakeChild(pid),
  ready: { pid, instanceToken: `${workerId}-instance-1`, status: { port: 41001 } }, recoveryTask: null, recoveryError: null });
const fakeSocket = () => Object.assign(new EventEmitter(), { destroyed: false });
const closeSocket = socket => { socket.destroyed = true; socket.emit("close"); };
const request = (socket = fakeSocket(), overrides = {}) => ({ method: "POST", url: "/v1/responses", headers: {}, socket, aborted: false, ...overrides });

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((resolvePromise, rejectPromise) => { resolve = resolvePromise; reject = rejectPromise; });
  return { promise, resolve, reject };
}

function fixture(context, { linkedAuthority = false } = {}) {
  const state = { native: nativeIdentity(), worker: fakeWorker(), closing: false, hooks: {},
    verifyCalls: [], expectedCalls: [], controls: [], events: [], disposed: 0, clock: fixtureNow };
  if (linkedAuthority) state.authority = createInternalMemoryRequestAuthority({ now: () => state.clock });
  const expectedIdentity = async input => {
    state.expectedCalls.push(input);
    return state.hooks.expected ? state.hooks.expected(input) : { ...state.native };
  };
  expectedIdentity.isCurrent = identity => ["pid", "parentPid", "creationTime", "executablePath", "generation"]
    .every(key => identity[key] === state.native[key]);
  state.router = createInnerInternalMemoryRouter({
    now: () => state.clock,
    verifier: {
      async verify(socket) {
        state.verifyCalls.push(socket);
        return state.hooks.verify ? state.hooks.verify(socket) : { trusted: true, identity: { ...state.native } };
      },
      dispose() { state.disposed += 1; },
    },
    getExpectedIdentity: expectedIdentity,
    getDefaultWorker: () => state.worker,
    isWorkerAlive: worker => Boolean(worker?.ready && worker.child.connected && worker.child.exitCode === null && worker.child.signalCode === null),
    isClosing: () => state.closing,
    async control(worker, method, params) {
      const entry = { worker, child: worker.child, instanceToken: worker.ready?.instanceToken, method, ...params };
      state.controls.push(entry);
      let result = { authorized: true };
      if (state.authority) result = method === "authorizeInternalMemory" ? state.authority.authorize(params.grant)
        : method === "prepareInternalMemoryConnection" ? state.authority.prepareConnection(params.connection) : state.authority.revoke(params);
      return state.hooks.control ? state.hooks.control(entry, result) : result;
    },
    onEvent: event => state.events.push(event),
  });
  state.grants = () => state.controls.filter(entry => entry.method === "authorizeInternalMemory");
  state.revocations = () => state.controls.filter(entry => entry.method === "revokeInternalMemoryConnection");
  state.acquire = (payload = packet(), inputRequest = request()) => state.router.acquire({ payload, request: inputRequest });
  context.after(() => { state.router.dispose(); state.authority?.close(); });
  return state;
}

function pauseNext(state, hook, skip = 0) {
  const entered = deferred();
  const released = deferred();
  let paused = false;
  state.hooks[hook] = async (...args) => {
    const eligible = hook !== "control" || args[0].method === "authorizeInternalMemory";
    if (eligible && !paused && skip-- <= 0) {
      paused = true;
      entered.resolve();
      await released.promise;
    }
    if (hook === "verify") return { trusted: true, identity: { ...state.native } };
    if (hook === "expected") return { ...state.native };
    return args[1];
  };
  return { entered: entered.promise, release: released.resolve };
}

async function assertNoLease(pending, diagnostic) {
  const outcome = await pending.then(value => ({ value }), error => ({ error }));
  diagnostic?.(outcome);
  assert.ok(outcome.error, "a replaced/closed generation must reject instead of returning a routing lease");
  assert.equal(outcome.value, undefined);
  return outcome.error;
}

test("ordinary requests never invoke OS proof, expected identity, worker IPC, or event hooks", async context => {
  const state = fixture(context);
  const ordinary = { model: "fixture-model", input: "ordinary" };
  for (const payload of [ordinary, { ...ordinary, client_metadata: { [metadataHeader]: JSON.stringify({ request_kind: "turn", turn_id: "ordinary-turn" }) } }, null]) {
    assert.equal(await state.acquire(payload), null);
  }
  state.closing = true;
  state.router.dispose();
  assert.equal(await state.acquire(ordinary, request(null, { aborted: true })), null);
  assert.equal(state.verifyCalls.length, 0);
  assert.equal(state.expectedCalls.length, 0);
  assert.deepEqual(state.controls, []);
  assert.deepEqual(state.events, []);
});

test("extract accepts absent internal thread_id only with verified native process proof", async context => {
  const state = fixture(context);
  const payload = packet();
  const lease = await state.acquire(payload);
  const grant = state.grants()[0].grant;
  assert.equal(grant.nativeThreadId, null);
  assert.equal(grant.nativePid, state.native.pid);
  assert.equal(grant.nativeGeneration, state.native.generation);
  assert.equal(grant.kind, "extract");
  assert.equal(grant.expiresAt, fixtureNow + 115000);
  assert.match(grant.payloadSha256, /^[a-f0-9]{64}$/u);
  assert.equal(lease.state.worker, state.worker);
  assert.equal(lease.headers[INTERNAL_MEMORY_CONNECTION_HEADER], grant.connectionToken);
  assert.equal(state.verifyCalls.length, 1);
  assert.equal(state.expectedCalls.length, 3);
});

test("untrusted extract proof cannot mint an IPC grant", async context => {
  const state = fixture(context);
  state.hooks.verify = async () => ({ trusted: false, code: "PEER_PROCESS_MISMATCH" });
  await assert.rejects(state.acquire(), { code: "INTERNAL_MEMORY_PEER_PROCESS_MISMATCH" });
  assert.equal(state.controls.length, 0);
  assert.equal(state.router.status().operations, 0);
});

test("consolidate requires the Core body's x-openai-subagent, not a compatibility header", async context => {
  const state = fixture(context);
  const payload = packet("consolidate");
  delete payload.client_metadata[subagentHeader];
  await assert.rejects(state.acquire(payload, request(undefined, { headers: { [subagentHeader]: "memory_consolidation" } })),
    { code: "INTERNAL_MEMORY_SUBAGENT_REQUIRED" });
  assert.equal(await state.acquire(payload), null);
  assert.equal(state.verifyCalls.length, 0);
  assert.equal(state.controls.length, 0);
  await state.acquire(packet("consolidate"));
  assert.equal(state.grants()[0].grant.kind, "consolidate");
});

test("HTTP header-only registration is a grant; worker rechecks missing, forged, and valid Core bodies", async context => {
  const state = fixture(context, { linkedAuthority: true });
  const headers = { [metadataHeader]: JSON.stringify(metadata("consolidate")), [subagentHeader]: "memory_consolidation" };
  const lease = await state.acquire(null, request(undefined, { headers }));
  const grant = state.grants()[0].grant;
  assert.equal(grant.payloadSha256, null);
  assert.equal(state.authority.status().pendingPermits, 1);
  assert.equal(state.authority.status().sending, 0);
  const claim = payload => state.authority.claim({ connectionToken: lease.headers[INTERNAL_MEMORY_CONNECTION_HEADER],
    socketId: "fixture-worker-socket", requestPath: "/v1/responses", headers: lease.headers, payload });
  assert.throws(() => claim({ model: "fixture-model", input: "ordinary" }), { code: "INTERNAL_MEMORY_BODY_METADATA_REQUIRED" });
  const forged = packet("consolidate");
  delete forged.client_metadata[subagentHeader];
  assert.throws(() => claim(forged), { code: "INTERNAL_MEMORY_SUBAGENT_REQUIRED" });
  assert.equal(state.authority.status().pendingPermits, 1);
  assert.equal(state.authority.status().sending, 0);
  const claimed = claim(packet("consolidate"));
  assert.equal(claimed.kind, "consolidate");
  assert.equal(state.authority.status().pendingPermits, 0);
  assert.equal(state.authority.status().sending, 1);
});

test("HTTP header-only extract is permitted without thread_id and still requires worker body matching", async context => {
  const state = fixture(context, { linkedAuthority: true });
  const lease = await state.acquire(null, request(undefined, { headers: { [metadataHeader]: JSON.stringify(metadata()) } }));
  assert.equal(state.grants()[0].grant.nativeThreadId, null);
  assert.equal(state.authority.status().sending, 0);
  assert.throws(() => state.authority.claim({ connectionToken: lease.headers[INTERNAL_MEMORY_CONNECTION_HEADER],
    socketId: "fixture-worker-socket", requestPath: "/v1/responses", payload: packet("extract", "other-turn"), headers: {} }),
  { code: "INTERNAL_MEMORY_REQUEST_MISMATCH" });
  assert.equal(state.authority.status().pendingPermits, 1);
});

test("invalid paths and header-only non-POST requests fail before OS proof", async context => {
  const state = fixture(context);
  await assert.rejects(state.acquire(packet(), request(undefined, { url: "/unauthorized" })), { code: "INTERNAL_MEMORY_REQUEST_PATH_INVALID" });
  await assert.rejects(state.acquire(null, request(undefined, { method: "GET", headers: { [metadataHeader]: JSON.stringify(metadata()) } })),
    { code: "INTERNAL_MEMORY_REQUEST_PATH_INVALID" });
  assert.equal(state.verifyCalls.length, 0);
  assert.equal(state.controls.length, 0);
});

test("same socket and worker retain one token with strictly increasing frame sequences", async context => {
  const state = fixture(context);
  const inputRequest = request();
  const payload = packet();
  inputRequest.headers = { "X-Codex-Internal-Memory-Connection": "forged-token", "x-fixture": "retained" };
  const leases = [];
  for (let frame = 0; frame < 3; frame += 1) leases.push(await state.acquire(payload, inputRequest));
  const grants = state.grants().map(entry => entry.grant);
  assert.deepEqual(grants.map(grant => grant.sequence), [1, 2, 3]);
  assert.equal(new Set(grants.map(grant => grant.connectionToken)).size, 1);
  assert.equal(new Set(grants.map(grant => grant.operationId)).size, 1);
  assert.equal(state.router.status().connections, 1);
  assert.equal(inputRequest.socket.listenerCount("close"), 1);
  assert.equal(leases[0].headers["X-Codex-Internal-Memory-Connection"], undefined);
  assert.equal(leases[0].headers["x-fixture"], "retained");
  assert.equal(inputRequest.headers["X-Codex-Internal-Memory-Connection"], "forged-token");
});

test("per-worker bindings on one socket use different tokens and independent sequences", async context => {
  const state = fixture(context);
  const inputRequest = request();
  const firstWorker = state.worker;
  await state.acquire(packet("extract", "first-turn"), inputRequest);
  state.worker = fakeWorker("fixture-worker-2", 20002);
  await state.acquire(packet("extract", "second-turn"), inputRequest);
  await state.acquire(packet("extract", "first-turn"), inputRequest);
  const grants = state.grants();
  assert.deepEqual(grants.map(entry => entry.grant.sequence), [1, 1, 2]);
  assert.notEqual(grants[0].grant.connectionToken, grants[1].grant.connectionToken);
  assert.equal(grants[0].grant.connectionToken, grants[2].grant.connectionToken);
  assert.equal(grants[2].worker, firstWorker);
  assert.equal(state.router.status().connections, 2);
});

test("an existing operation never silently migrates to a replacement default worker", async context => {
  const state = fixture(context);
  const inputRequest = request();
  await state.acquire(packet(), inputRequest);
  const firstWorker = state.worker;
  state.worker = fakeWorker("fixture-worker-2", 20002);
  firstWorker.child.connected = false;
  await assert.rejects(state.acquire(packet(), inputRequest), { code: "COORDINATOR_WORKER_UNAVAILABLE" });
  assert.equal(state.grants().length, 1);
  assert.equal(state.router.status().operations, 1);
});

test("same-socket frames serialize IPC authorization rather than overlapping sequence minting", async context => {
  const state = fixture(context);
  const inputRequest = request();
  const gate = pauseNext(state, "control");
  const first = state.acquire(packet(), inputRequest);
  await gate.entered;
  const second = state.acquire(packet(), inputRequest);
  await nextTick();
  assert.equal(state.grants().length, 1);
  gate.release();
  await Promise.all([first, second]);
  assert.deepEqual(state.grants().map(entry => entry.grant.sequence), [1, 2]);
});

for (const property of ["pid", "parentPid", "creationTime", "executablePath", "generation"]) {
  test(`native identity mismatch (${property}) rejects before authorizing`, async context => {
    const state = fixture(context);
    const original = { ...state.native };
    state.hooks.verify = async () => ({ trusted: true, identity: original });
    state.native[property] = typeof state.native[property] === "number" ? state.native[property] + 1 : `${state.native[property]}-changed`;
    await assert.rejects(state.acquire(), { code: "INTERNAL_MEMORY_IDENTITY_CHANGED" });
    assert.equal(state.grants().length, 0);
  });
}

test("a new Native generation cannot reuse a previous socket binding", async context => {
  const state = fixture(context);
  const inputRequest = request();
  await state.acquire(packet(), inputRequest);
  state.native.generation = "fixture-generation-2";
  await assert.rejects(state.acquire(packet(), inputRequest), { code: "INTERNAL_MEMORY_CONNECTION_CHANGED" });
  assert.equal(state.grants().length, 1);
});

for (const stage of ["verify", "expected-before-operation", "expected-before-grant", "control", "expected-after-ack"]) {
  test(`worker child replacement during ${stage} returns no lease and no new mint beyond revocation`, async context => {
    const state = fixture(context);
    const inputRequest = request();
    await state.acquire(packet(), inputRequest);
    const previousChild = state.worker.child;
    const grantCount = state.grants().length;
    const expectedOffsets = { "expected-before-operation": 0, "expected-before-grant": 1, "expected-after-ack": 2 };
    const gate = pauseNext(state, stage in expectedOffsets ? "expected" : stage, expectedOffsets[stage] ?? 0);
    const pending = state.acquire(packet(), inputRequest);
    await gate.entered;
    state.worker.child = fakeChild(previousChild.pid + 1);
    state.worker.ready = { ...state.worker.ready, pid: state.worker.child.pid, instanceToken: "fixture-worker-replaced-instance", status: { port: 41002 } };
    gate.release();
    await assertNoLease(pending, outcome => context.diagnostic(JSON.stringify({ stage, leaseReturned: Boolean(outcome.value),
      previousPid: previousChild.pid, currentPid: state.worker.child.pid,
      authorizationPids: state.grants().map(entry => entry.child.pid),
      authorizationSequences: state.grants().map(entry => entry.grant.sequence),
      reusedToken: state.grants().length > 1 && state.grants()[0].grant.connectionToken === state.grants()[1].grant.connectionToken,
      revocationsBeforeCleanup: state.revocations().length })));
    const newCalls = state.controls.filter(entry => entry.child !== previousChild);
    assert.ok(newCalls.every(entry => entry.method === "revokeInternalMemoryConnection"), "replacement child must receive at most revocation");
    assert.ok(state.grants().length <= grantCount + (stage === "control" || stage === "expected-after-ack" ? 1 : 0));
    assert.ok(state.revocations().length <= 1);
  });
}

test("a changed worker instance token between frames rejects instead of reusing its connection token", async context => {
  const state = fixture(context);
  const inputRequest = request();
  await state.acquire(packet(), inputRequest);
  state.worker.ready.instanceToken = "fixture-worker-new-instance";
  await assertNoLease(state.acquire(packet(), inputRequest), outcome => context.diagnostic(JSON.stringify({
    leaseReturned: Boolean(outcome.value), grantCount: state.grants().length,
    instanceTokens: state.grants().map(entry => entry.instanceToken), revocationsBeforeCleanup: state.revocations().length })));
  assert.equal(state.grants().length, 1);
});

for (const stage of ["control", "expected-after-ack"]) {
  test(`worker death during ${stage} cannot return a lease`, async context => {
    const state = fixture(context);
    const gate = pauseNext(state, stage === "control" ? "control" : "expected", stage === "control" ? 0 : 2);
    const pending = state.acquire();
    await gate.entered;
    state.worker.child.connected = false;
    state.worker.child.exitCode = 1;
    gate.release();
    await assertNoLease(pending, outcome => context.diagnostic(JSON.stringify({ stage, leaseReturned: Boolean(outcome.value),
      connected: state.worker.child.connected, exitCode: state.worker.child.exitCode,
      grantCount: state.grants().length, revocationsBeforeCleanup: state.revocations().length })));
    assert.ok(state.revocations().length <= 1);
  });
}

test("Native generation changes while IPC ACK is pending revoke once and return no lease", async context => {
  const state = fixture(context);
  const gate = pauseNext(state, "control");
  const pending = state.acquire();
  await gate.entered;
  state.native.generation = "fixture-generation-2";
  gate.release();
  await assertNoLease(pending);
  assert.equal(state.grants().length, 1);
  assert.equal(state.revocations().length, 1);
  assert.equal(state.router.status().connections, 0);
});

for (const stage of ["verify", "expected-before-grant", "control"]) {
  test(`socket close during ${stage} revokes at most once and never returns a lease`, async context => {
    const state = fixture(context);
    const inputRequest = request();
    const gate = pauseNext(state, stage === "expected-before-grant" ? "expected" : stage, stage === "expected-before-grant" ? 1 : 0);
    const pending = state.acquire(packet(), inputRequest);
    await gate.entered;
    closeSocket(inputRequest.socket);
    gate.release();
    await assertNoLease(pending);
    assert.equal(state.grants().length, stage === "control" ? 1 : 0);
    assert.equal(state.revocations().length, stage === "verify" ? 0 : 1);
    assert.equal(state.router.status().connections, 0);
    state.router.dispose();
    assert.equal(state.revocations().length, stage === "verify" ? 0 : 1);
  });
}

test("socket close cancels queued frames without duplicate authorization or revocation", async context => {
  const state = fixture(context);
  const inputRequest = request();
  const gate = pauseNext(state, "control");
  const first = state.acquire(packet(), inputRequest);
  await gate.entered;
  const second = state.acquire(packet(), inputRequest);
  await nextTick();
  closeSocket(inputRequest.socket);
  gate.release();
  await Promise.all([assertNoLease(first), assertNoLease(second)]);
  assert.equal(state.grants().length, 1);
  assert.equal(state.revocations().length, 1);
});

test("unknown IPC ACK failure quarantines the socket without repeated minting", async context => {
  const state = fixture(context);
  const inputRequest = request();
  state.hooks.control = async entry => {
    if (entry.method === "authorizeInternalMemory") throw failure("FIXTURE_IPC_ACK_UNKNOWN");
    return { revoked: true };
  };
  await assert.rejects(state.acquire(packet(), inputRequest), { code: "FIXTURE_IPC_ACK_UNKNOWN" });
  await assert.rejects(state.acquire(packet(), inputRequest), { code: "INTERNAL_MEMORY_CONNECTION_CHANGED" });
  closeSocket(inputRequest.socket);
  state.router.dispose();
  assert.equal(state.grants().length, 1);
  assert.equal(state.revocations().length, 1);
  assert.deepEqual(state.router.status(), { operations: 1, connections: 0 });
});

test("dispose while authorization is pending revokes once and preserves no lease", async context => {
  const state = fixture(context);
  const gate = pauseNext(state, "control");
  const pending = state.acquire();
  await gate.entered;
  state.router.dispose();
  state.router.dispose();
  gate.release();
  await assertNoLease(pending);
  assert.equal(state.grants().length, 1);
  assert.equal(state.revocations().length, 1);
  assert.equal(state.disposed, 1);
});

for (const basePath of ["/v1/responses", "/backend-api/codex/responses"]) {
  for (const compactPath of [basePath, `${basePath}/compact`]) {
    test(`compaction at ${compactPath} requires a matching existing consolidation`, async context => {
      const state = fixture(context);
      const inputRequest = request(undefined, { url: compactPath });
      await assert.rejects(state.acquire(packet("compaction"), inputRequest), { code: "INTERNAL_MEMORY_OPERATION_NOT_AUTHORIZED" });
      assert.equal(state.grants().length, 0);
      assert.equal(state.router.status().operations, 0);
      await state.acquire(packet("consolidate"), request(inputRequest.socket, { url: basePath }));
      await state.acquire(packet("compaction"), inputRequest);
      assert.deepEqual(state.grants().map(entry => entry.grant.kind), ["consolidate", "compaction"]);
      assert.equal(state.grants()[0].grant.operationId, state.grants()[1].grant.operationId);
      assert.deepEqual(state.grants().map(entry => entry.grant.sequence), [1, 2]);
      await assert.rejects(state.acquire(packet("compaction", "different-turn"), inputRequest),
        { code: "INTERNAL_MEMORY_OPERATION_NOT_AUTHORIZED" });
    });
  }
}

test("an extract with the same turn cannot authorize compaction", async context => {
  const state = fixture(context);
  const inputRequest = request();
  await state.acquire(packet(), inputRequest);
  await assert.rejects(state.acquire(packet("compaction"), inputRequest), { code: "INTERNAL_MEMORY_OPERATION_NOT_AUTHORIZED" });
  assert.equal(state.grants().length, 1);
});

test("recovery and invalid worker ports reject internal requests without blocking ordinary traffic", async context => {
  const state = fixture(context);
  for (const unavailable of [() => { state.worker.recoveryTask = Promise.resolve(); },
    () => { state.worker.recoveryTask = null; state.worker.recoveryError = failure("FIXTURE_RECOVERY_FAILED"); },
    () => { state.worker.recoveryError = null; state.worker.ready.status.port = 0; },
    () => { state.worker.ready.status.port = 65536; }]) {
    unavailable();
    await assert.rejects(state.acquire(), { code: "COORDINATOR_WORKER_UNAVAILABLE" });
    const before = state.verifyCalls.length;
    assert.equal(await state.acquire({ input: "ordinary" }), null);
    assert.equal(state.verifyCalls.length, before);
  }
  assert.equal(state.controls.length, 0);
});

test("256 operation cap retains existing entries while ordinary and existing operations remain usable", async context => {
  const state = fixture(context);
  const inputRequest = request();
  for (let operation = 0; operation < 256; operation += 1) await state.acquire(packet("extract", `fixture-turn-${operation}`), inputRequest);
  assert.deepEqual(state.router.status(), { operations: 256, connections: 1 });
  await assert.rejects(state.acquire(packet("extract", "fixture-turn-over-limit"), inputRequest), { code: "INTERNAL_MEMORY_OPERATION_LIMIT" });
  assert.equal(state.grants().length, 256);
  await state.acquire(packet("extract", "fixture-turn-0"), inputRequest);
  assert.equal(state.grants().at(-1).grant.sequence, 257);
  const before = state.verifyCalls.length;
  assert.equal(await state.acquire({ input: "ordinary" }), null);
  assert.equal(state.verifyCalls.length, before);
  closeSocket(inputRequest.socket);
  assert.deepEqual(state.router.status(), { operations: 256, connections: 0 });
  assert.equal(state.revocations().length, 1);
  state.router.dispose();
  assert.equal(await state.acquire({ input: "ordinary" }), null);
});

test("UNKNOWN worker execution remains retained and blocks retry instead of being cleaned up or reminted", async context => {
  const state = fixture(context, { linkedAuthority: true });
  const inputRequest = request();
  const payload = packet();
  const lease = await state.acquire(payload, inputRequest);
  const claim = state.authority.claim({ connectionToken: lease.headers[INTERNAL_MEMORY_CONNECTION_HEADER],
    socketId: "fixture-worker-socket", requestPath: "/v1/responses", payload, headers: lease.headers });
  const settled = state.authority.settle(claim, { kind: "failed", requestStarted: true, progressObserved: true });
  assert.equal(settled.state, "UNKNOWN");
  closeSocket(inputRequest.socket);
  state.clock += 600000;
  await assert.rejects(state.acquire(payload), { code: "INTERNAL_MEMORY_OPERATION_UNRESOLVED" });
  assert.equal(state.authority.status().operations, 1);
  assert.equal(state.authority.status().unknown, 1);
  assert.equal(state.authority.status().steps, 1);
  assert.equal(state.router.status().operations, 1);
  const before = state.verifyCalls.length;
  assert.equal(await state.acquire({ input: "ordinary" }), null);
  assert.equal(state.verifyCalls.length, before);
});

test("a live lease validate callback is read-only and keeps one pending worker grant", async context => {
  const state = fixture(context, { linkedAuthority: true });
  const lease = await state.acquire();
  const expectedCalls = state.expectedCalls.length;
  assert.equal(typeof lease.validate, "function");
  assert.doesNotThrow(() => lease.validate());
  assert.doesNotThrow(() => lease.validate());
  assert.equal(state.expectedCalls.length, expectedCalls);
  assert.equal(state.grants().length, 1);
  assert.equal(state.revocations().length, 0);
  assert.equal(state.authority.status().pendingPermits, 1);
  assert.equal(state.authority.status().sending, 0);
});

for (const changedField of ["instanceToken", "port"]) {
  test(`late lease validation failure (${changedField}) revokes the candidate worker grant exactly once`, async context => {
    const state = fixture(context, { linkedAuthority: true });
    const lease = await state.acquire();
    if (changedField === "port") state.worker.ready.status.port += 1;
    else state.worker.ready.instanceToken = "fixture-instance-changed-before-forward";
    assert.throws(() => lease.validate(), { code: "COORDINATOR_WORKER_UNAVAILABLE" });
    assert.throws(() => lease.validate(), { code: "COORDINATOR_WORKER_UNAVAILABLE" });
    context.diagnostic(JSON.stringify({ changedField, pendingPermitsBeforeCleanup: state.authority.status().pendingPermits,
      sendingBeforeCleanup: state.authority.status().sending, revocationsBeforeCleanup: state.revocations().length,
      routerConnectionsBeforeCleanup: state.router.status().connections }));
    assert.equal(state.authority.status().pendingPermits, 0, "invalidated lease must retire its already-authorized candidate grant");
    assert.equal(state.revocations().length, 1);
    assert.equal(state.router.status().connections, 0);
    assert.equal(state.grants().length, 1);
  });
}

test("late coordinator closing validation revokes a candidate grant without waiting for socket close", async context => {
  const state = fixture(context, { linkedAuthority: true });
  const lease = await state.acquire();
  state.closing = true;
  assert.throws(() => lease.validate(), { code: "COORDINATOR_CLOSING" });
  context.diagnostic(JSON.stringify({ pendingPermitsBeforeCleanup: state.authority.status().pendingPermits,
    revocationsBeforeCleanup: state.revocations().length, socketDestroyed: false }));
  assert.equal(state.authority.status().pendingPermits, 0, "closing validation must retire the candidate grant before forwarding is abandoned");
  assert.equal(state.revocations().length, 1);
  assert.equal(state.grants().length, 1);
});

test("unknown ACK after worker registration revokes the real in-memory authority permit", async context => {
  const state = fixture(context, { linkedAuthority: true });
  const inputRequest = request();
  state.hooks.control = async entry => {
    if (entry.method === "authorizeInternalMemory") throw failure("FIXTURE_IPC_ACK_UNKNOWN");
    return { revoked: true };
  };
  await assert.rejects(state.acquire(packet(), inputRequest), { code: "FIXTURE_IPC_ACK_UNKNOWN" });
  await assert.rejects(state.acquire(packet(), inputRequest), { code: "INTERNAL_MEMORY_CONNECTION_CHANGED" });
  assert.equal(state.authority.status().pendingPermits, 0);
  assert.equal(state.authority.status().sending, 0);
  assert.equal(state.authority.status().operations, 0);
  assert.equal(state.grants().length, 1);
  assert.equal(state.revocations().length, 1);
});

test("socket close while worker registration ACK is pending revokes its authority permit", async context => {
  const state = fixture(context, { linkedAuthority: true });
  const inputRequest = request();
  const gate = pauseNext(state, "control");
  const pending = state.acquire(packet(), inputRequest);
  await gate.entered;
  assert.equal(state.authority.status().pendingPermits, 1);
  closeSocket(inputRequest.socket);
  assert.equal(state.authority.status().pendingPermits, 0);
  gate.release();
  await assertNoLease(pending);
  assert.equal(state.grants().length, 1);
  assert.equal(state.revocations().length, 1);
  assert.equal(state.router.status().connections, 0);
});

test("event sink failure after worker authorization retires the unreturned candidate grant", async context => {
  const state = fixture(context, { linkedAuthority: true });
  state.events.push = () => { throw failure("FIXTURE_EVENT_SINK_FAILED"); };
  await assert.rejects(state.acquire(), { code: "FIXTURE_EVENT_SINK_FAILED" });
  context.diagnostic(JSON.stringify({ pendingPermitsBeforeCleanup: state.authority.status().pendingPermits,
    sendingBeforeCleanup: state.authority.status().sending, revocationsBeforeCleanup: state.revocations().length }));
  assert.equal(state.authority.status().pendingPermits, 0, "an error after IPC authorization must retire the grant even when no lease was returned");
  assert.equal(state.revocations().length, 1);
  assert.equal(state.router.status().connections, 0);
});

test("request abort during late synchronous validation revokes exactly once", async context => {
  const state = fixture(context, { linkedAuthority: true });
  const inputRequest = request();
  const lease = await state.acquire(packet(), inputRequest);
  assert.equal(lease.validate(), undefined);
  inputRequest.aborted = true;
  assert.throws(() => lease.validate(), { code: "INTERNAL_MEMORY_CONNECTION_CLOSED" });
  closeSocket(inputRequest.socket);
  state.router.dispose();
  assert.equal(state.authority.status().pendingPermits, 0);
  assert.equal(state.revocations().length, 1);
  assert.equal(state.grants().length, 1);
  assert.equal(state.router.status().connections, 0);
});

for (const action of ["socket-close", "dispose"]) {
  test(`late validation after ${action} preserves idempotent grant retirement`, async context => {
    const state = fixture(context, { linkedAuthority: true });
    const inputRequest = request();
    const lease = await state.acquire(packet(), inputRequest);
    if (action === "socket-close") closeSocket(inputRequest.socket);
    else state.router.dispose();
    const code = action === "socket-close" ? "INTERNAL_MEMORY_CONNECTION_CLOSED" : "COORDINATOR_CLOSING";
    assert.throws(() => lease.validate(), { code });
    assert.throws(() => lease.validate(), { code });
    closeSocket(inputRequest.socket);
    state.router.dispose();
    assert.equal(state.authority.status().pendingPermits, 0);
    assert.equal(state.revocations().length, 1);
    assert.equal(state.grants().length, 1);
  });
}

test("event sink failure quarantines the old socket and safely retries the same operation on a new socket", async context => {
  const state = fixture(context, { linkedAuthority: true });
  const inputRequest = request();
  state.events.push = () => { throw failure("FIXTURE_EVENT_SINK_FAILED"); };
  await assert.rejects(state.acquire(packet(), inputRequest), { code: "FIXTURE_EVENT_SINK_FAILED" });
  await assert.rejects(state.acquire(packet(), inputRequest), { code: "INTERNAL_MEMORY_CONNECTION_CHANGED" });
  assert.equal(state.authority.status().pendingPermits, 0);
  assert.equal(state.grants().length, 1);
  state.events.push = Array.prototype.push;
  const lease = await state.acquire(packet(), request());
  assert.equal(lease.validate(), undefined);
  assert.equal(state.authority.status().operations, 1);
  assert.equal(state.authority.status().steps, 1);
  assert.equal(state.authority.status().pendingPermits, 1);
  assert.equal(state.grants().length, 2);
  assert.equal(state.grants()[0].grant.operationId, state.grants()[1].grant.operationId);
  assert.notEqual(state.grants()[0].grant.connectionToken, state.grants()[1].grant.connectionToken);
  assert.deepEqual(state.grants().map(entry => entry.grant.sequence), [1, 1]);
});

test("an event callback closing the connection cannot return a stale lease", async context => {
  const state = fixture(context, { linkedAuthority: true });
  const inputRequest = request();
  state.events.push = () => closeSocket(inputRequest.socket);
  await assert.rejects(state.acquire(packet(), inputRequest), { code: "INTERNAL_MEMORY_CONNECTION_CLOSED" });
  assert.equal(state.authority.status().pendingPermits, 0);
  assert.equal(state.revocations().length, 1);
  assert.equal(state.grants().length, 1);
  assert.equal(state.router.status().connections, 0);
});

test("unknown revocation ACK preserves the original observer error and never repeats minting", async context => {
  const state = fixture(context, { linkedAuthority: true });
  const inputRequest = request();
  state.hooks.control = async entry => {
    if (entry.method === "revokeInternalMemoryConnection") throw failure("FIXTURE_REVOKE_ACK_UNKNOWN");
    return { authorized: true };
  };
  state.events.push = () => { throw failure("FIXTURE_EVENT_SINK_FAILED"); };
  await assert.rejects(state.acquire(packet(), inputRequest), { code: "FIXTURE_EVENT_SINK_FAILED" });
  await nextTick();
  await assert.rejects(state.acquire(packet(), inputRequest), { code: "INTERNAL_MEMORY_CONNECTION_CHANGED" });
  closeSocket(inputRequest.socket);
  state.router.dispose();
  assert.equal(state.authority.status().pendingPermits, 0);
  assert.equal(state.grants().length, 1);
  assert.equal(state.revocations().length, 1);
});

test("300 definitely-unconsumed revoked candidates release operation and token capacity", async context => {
  const state = fixture(context, { linkedAuthority: true });
  state.events.push = () => { throw failure("FIXTURE_EVENT_SINK_FAILED"); };
  for (let operation = 0; operation < 300; operation += 1) {
    await assert.rejects(state.acquire(packet("extract", `fixture-revoked-${operation}`)), { code: "FIXTURE_EVENT_SINK_FAILED" });
  }
  assert.deepEqual(state.router.status(), { operations: 0, connections: 0 });
  assert.equal(state.authority.status().operations, 0);
  assert.equal(state.authority.status().steps, 0);
  assert.equal(state.authority.status().pendingPermits, 0);
  assert.equal(state.authority.status().sending, 0);
  assert.equal(state.authority.status().unknown, 0);
  assert.equal(state.authority.status().connections, 0);
  assert.equal(state.grants().length, 300);
  assert.equal(state.revocations().length, 300);
  for (const entry of state.grants()) assert.throws(() => state.authority.claim({ connectionToken: entry.grant.connectionToken,
    socketId: "fixture-late-old-token", requestPath: "/v1/responses", payload: packet(), headers: {} }),
  { code: "INTERNAL_MEMORY_AUTHORIZATION_REQUIRED" });
  state.events.push = Array.prototype.push;
  await state.acquire(packet("extract", "fixture-revoked-0"));
  await state.acquire(packet("extract", "fixture-revoked-over-limit"));
  assert.equal(state.authority.status().steps, 2);
  assert.equal(state.authority.status().pendingPermits, 2);
  const before = state.verifyCalls.length;
  assert.equal(await state.acquire({ input: "ordinary" }), null);
  assert.equal(state.verifyCalls.length, before);
  context.diagnostic(JSON.stringify({ operations: state.router.status().operations,
    pendingPermits: state.authority.status().pendingPermits, activeConnections: state.authority.status().connections,
    retainedSteps: state.authority.status().steps, unknown: state.authority.status().unknown,
    revokedCandidates: 300, lateOldTokensRejected: 300 }));
});

for (const delayedAck of [false, true]) {
  test(`candidate reclaim proof cannot remove a concurrent replacement grant (delayed ACK ${delayedAck})`, async context => {
    const state = fixture(context, { linkedAuthority: true });
    const firstRequest = request();
    await state.acquire(packet(), firstRequest);
    const secondRequest = request();
    let second;
    if (delayedAck) {
      const gate = deferred();
      let paused = false;
      state.hooks.control = async (entry, result) => {
        if (entry.method === "revokeInternalMemoryConnection" && !paused) { paused = true; await gate.promise; }
        return result;
      };
      closeSocket(firstRequest.socket);
      second = await state.acquire(packet(), secondRequest);
      gate.resolve();
    } else {
      const gate = pauseNext(state, "expected", 1);
      const pending = state.acquire(packet(), secondRequest);
      await gate.entered;
      closeSocket(firstRequest.socket);
      await nextTick();
      assert.equal(state.router.status().operations, 1);
      gate.release();
      second = await pending;
    }
    await nextTick();
    assert.equal(second.validate(), undefined);
    assert.equal(state.router.status().operations, 1);
    assert.equal(state.authority.status().operations, 1);
    assert.equal(state.authority.status().pendingPermits, 1);
    closeSocket(secondRequest.socket);
    await nextTick();
    assert.deepEqual(state.router.status(), { operations: 0, connections: 0 });
  });
}

for (const requestPath of ["/v1/responses", "/backend-api/codex/responses"]) {
  for (const kind of ["prewarm"]) {
    test(`prepareConnection binds ${kind} at ${requestPath} without granting and formal frames reuse its token`, async context => {
      const state = fixture(context, { linkedAuthority: true });
      const inputRequest = request(undefined, { url: requestPath, headers: { [metadataHeader]: JSON.stringify({ request_kind: "prewarm" }) } });
      const warm = prewarmPacket();
      const prepared = await state.router.prepareConnection({ payload: warm, request: inputRequest });
      assert.equal(prepared.state.worker, state.worker);
      assert.equal(prepared.validate(), undefined);
      assert.equal(prepared.headers[metadataHeader], undefined);
      assert.equal(state.grants().length, 0);
      assert.equal(state.controls[0].method, "prepareInternalMemoryConnection");
      assert.equal(state.authority.status().operations, 0);
      assert.equal(state.authority.status().pendingPermits, 0);
      state.authority.claimPrewarm({ connectionToken: prepared.headers[INTERNAL_MEMORY_CONNECTION_HEADER],
        socketId: "fixture-warm-worker-socket", requestPath, payload: warm });
      assert.equal(state.router.status().operations, 0);
      assert.equal(state.router.operationSnapshot().operations.length, 0);
      inputRequest.headers = prepared.headers;
      const lease = await state.acquire(packet("consolidate"), inputRequest);
      assert.equal(lease.headers[INTERNAL_MEMORY_CONNECTION_HEADER], prepared.headers[INTERNAL_MEMORY_CONNECTION_HEADER]);
      assert.equal(state.grants()[0].grant.sequence, 1);
      assert.equal(state.router.status().connections, 1);
    });
  }
}

test("prepareConnection requires an empty Core Internal body and never trusts compatibility markers", async context => {
  const state = fixture(context);
  const formal = packet("consolidate");
  const forged = { generate: false, input: [], client_metadata: {} };
  for (const payload of [null, formal, forged, { ...formal, input: [], client_metadata: { [subagentHeader]: "other" } }]) {
    assert.equal(await state.router.prepareConnection({ payload, request: request(undefined, { headers: { [subagentHeader]: "memory_consolidation" } }) }), null);
  }
  assert.equal(state.verifyCalls.length, 0);
  assert.equal(state.controls.length, 0);
});

test("prepareConnection rejects a worker replacement during OS identity await without creating operation or grant", async context => {
  const state = fixture(context);
  const warm = prewarmPacket();
  const gate = pauseNext(state, "expected");
  const pending = state.router.prepareConnection({ payload: warm, request: request() });
  await gate.entered;
  state.worker.child = fakeChild(20002);
  gate.release();
  await assert.rejects(pending, { code: "COORDINATOR_WORKER_UNAVAILABLE" });
  assert.equal(state.controls.length, 0);
  assert.deepEqual(state.router.status(), { operations: 0, connections: 0 });
});

test("Native synchronous supplier invalidation inside onEvent rejects the final lease and revokes", async context => {
  const state = fixture(context, { linkedAuthority: true });
  state.events.push = () => { state.native.generation = "fixture-native-replaced-after-await"; };
  await assert.rejects(state.acquire(), { code: "INTERNAL_MEMORY_IDENTITY_CHANGED" });
  assert.equal(state.grants().length, 1);
  assert.equal(state.revocations().length, 1);
  assert.equal(state.authority.status().pendingPermits, 0);
});

test("operationSnapshot is synchronous, token-free, complete and revisioned through candidate and HTTP changes", async context => {
  const state = fixture(context, { linkedAuthority: true });
  const empty = state.router.operationSnapshot();
  assert.deepEqual(empty, { revision: 0, operations: [] });
  const inputRequest = request();
  const lease = await state.acquire(packet(), inputRequest);
  const first = state.router.operationSnapshot();
  assert.ok(Number.isSafeInteger(first.revision) && first.revision > empty.revision);
  assert.deepEqual(first.operations, [{ operationId: state.grants()[0].grant.operationId, workerId: state.worker.workerId, activeHttp: 0 }]);
  assert.ok(!JSON.stringify(first).includes(lease.headers[INTERNAL_MEMORY_CONNECTION_HEADER]));
  lease.state.activeHttp += 1;
  const active = state.router.operationSnapshot();
  assert.ok(active.revision > first.revision);
  assert.equal(active.operations[0].activeHttp, 1);
  lease.state.activeHttp -= 1;
  state.authority.claim({ connectionToken: lease.headers[INTERNAL_MEMORY_CONNECTION_HEADER], socketId: "snapshot-protected", requestPath: "/v1/responses", payload: packet(), headers: lease.headers });
  closeSocket(inputRequest.socket);
  await nextTick();
  const retained = state.router.operationSnapshot();
  assert.equal(retained.operations.length, 1);
  assert.ok(retained.revision > active.revision);
  assert.equal(state.authority.status().sending, 1);
});

test("prewarm registration ACK uncertainty retires the registered token without a generation grant", async context => {
  const state = fixture(context, { linkedAuthority: true });
  const inputRequest = request();
  state.hooks.control = async (entry, result) => {
    if (entry.method === "prepareInternalMemoryConnection") throw failure("FIXTURE_PREPARE_ACK_UNKNOWN");
    return result;
  };
  await assert.rejects(state.router.prepareConnection({ payload: prewarmPacket(), request: inputRequest }), { code: "FIXTURE_PREPARE_ACK_UNKNOWN" });
  await assert.rejects(state.router.prepareConnection({ payload: prewarmPacket(), request: inputRequest }), { code: "INTERNAL_MEMORY_CONNECTION_CHANGED" });
  assert.equal(state.authority.status().connections, 0);
  assert.equal(state.authority.status().operations, 0);
  assert.equal(state.grants().length, 0);
  assert.equal(state.controls.filter(entry => entry.method === "prepareInternalMemoryConnection").length, 1);
  assert.equal(state.revocations().length, 1);
});

test("socket close during protected prewarm IPC ACK revokes once and returns no prepared lease", async context => {
  const state = fixture(context, { linkedAuthority: true });
  const inputRequest = request();
  const entered = deferred();
  const release = deferred();
  state.hooks.control = async (entry, result) => {
    if (entry.method === "prepareInternalMemoryConnection") { entered.resolve(); await release.promise; }
    return result;
  };
  const pending = state.router.prepareConnection({ payload: prewarmPacket(), request: inputRequest });
  await entered.promise;
  assert.equal(state.authority.status().connections, 1);
  closeSocket(inputRequest.socket);
  release.resolve();
  await assertNoLease(pending);
  assert.equal(state.authority.status().connections, 0);
  assert.equal(state.grants().length, 0);
  assert.equal(state.revocations().length, 1);
});

test("300 router prewarm preparations and claims retire without consuming operation or connection capacity", async context => {
  const state = fixture(context, { linkedAuthority: true });
  const payload = prewarmPacket();
  for (let index = 0; index < 300; index += 1) {
    const inputRequest = request();
    const lease = await state.router.prepareConnection({ payload, request: inputRequest });
    state.authority.claimPrewarm({ connectionToken: lease.headers[INTERNAL_MEMORY_CONNECTION_HEADER],
      socketId: `fixture-prewarm-${index}`, requestPath: "/v1/responses", payload });
    closeSocket(inputRequest.socket);
    await nextTick();
  }
  assert.deepEqual(state.router.status(), { operations: 0, connections: 0 });
  assert.equal(state.authority.status().connections, 0);
  assert.equal(state.authority.status().operations, 0);
  assert.equal(state.authority.status().pendingPermits, 0);
  assert.equal(state.grants().length, 0);
  assert.equal(state.revocations().length, 300);
  await state.router.prepareConnection({ payload, request: request() });
  assert.equal(state.authority.status().connections, 1);
});

test("worker socket-close cleanup before router IPC still returns candidate reclamation proof", async context => {
  const state = fixture(context, { linkedAuthority: true });
  const inputRequest = request();
  const lease = await state.acquire(packet(), inputRequest);
  state.authority.revoke({ connectionToken: lease.headers[INTERNAL_MEMORY_CONNECTION_HEADER] });
  closeSocket(inputRequest.socket);
  await nextTick();
  assert.deepEqual(state.router.status(), { operations: 0, connections: 0 });
});

test("prepareConnection refuses an untrusted native process before binding or authorization", async context => {
  const state = fixture(context);
  state.hooks.verify = async () => ({ trusted: false, code: "PEER_PROCESS_MISMATCH" });
  const warm = prewarmPacket();
  await assert.rejects(state.router.prepareConnection({ payload: warm, request: request() }), { code: "INTERNAL_MEMORY_PEER_PROCESS_MISMATCH" });
  assert.equal(state.controls.length, 0);
  assert.deepEqual(state.router.status(), { operations: 0, connections: 0 });
});
