import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createManagedNativeIdentitySupplier } from "../src/managed-native-process-identity.mjs";
import { createNativeProcessConnectionVerifier } from "../src/native-process-connection-identity.mjs";

const birth = "2026-10-25T16:00:00.1234567Z";

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((accept, refuse) => { resolve = accept; reject = refuse; });
  return { promise, resolve, reject };
}

function fixture(readIdentity) {
  const child = { pid: 41001, exitCode: null, signalCode: null, killed: false };
  const state = { appServer: child, pid: 41000, currentExecutable: "C:\\Fake Native\\native.exe", stopRequested: false };
  let calls = 0;
  const supplier = createManagedNativeIdentitySupplier({
    getServiceState: () => state,
    readIdentity: async options => {
      calls += 1;
      return readIdentity ? readIdentity(options, calls) : identity(options);
    },
  });
  return { state, child, supplier, calls: () => calls };
}

function identity(options, overrides = {}) {
  return { pid: options.pid, parentPid: options.parentPid, executablePath: options.executablePath, creationTime: birth, ...overrides };
}

for (const [label, change] of [
  ["child replacement", state => { state.appServer = { ...state.appServer }; }],
  ["PID reuse", state => { state.appServer.pid += 1; }],
  ["path change", state => { state.currentExecutable = "C:\\Other\\native.exe"; }],
  ["stop", state => { state.stopRequested = true; }],
  ["exit", state => { state.appServer.exitCode = 0; }],
]) {
  test(`synchronous send-time validation rejects ${label} without an OS await`, async () => {
    const state = fixture();
    const issued = await state.supplier({});
    assert.equal(typeof state.supplier.isCurrent, "function");
    assert.equal(state.supplier.isCurrent(issued), true);
    change(state.state);
    assert.equal(state.supplier.isCurrent(issued), false);
    assert.equal(state.calls(), 1);
  });
}

test("synchronous send-time validation rejects changed birth and generation", async () => {
  const state = fixture();
  const issued = await state.supplier({});
  assert.equal(typeof state.supplier.isCurrent, "function");
  assert.equal(state.supplier.isCurrent({ ...issued, creationTime: "2026-10-25T16:00:00.1234568Z" }), false);
  assert.equal(state.supplier.isCurrent({ ...issued, generation: "different-generation" }), false);
  assert.equal(state.supplier.isCurrent(null), false);
  assert.equal(state.calls(), 1);
});

test("replacement during OS await rejects with zero issued identities even when the live state object is reused", async () => {
  const waiting = deferred();
  const started = deferred();
  const state = fixture(options => { started.resolve(options); return waiting.promise; });
  let issued = 0;
  const pending = state.supplier({}).then(result => { issued += 1; return result; });
  const pinned = await started.promise;
  state.state.appServer = { ...state.child };
  waiting.resolve(identity(pinned));
  await assert.rejects(pending, { code: "MANAGED_NATIVE_CHANGED" });
  assert.equal(issued, 0);
});

test("same child reuses its successful birth and generation with one OS query", async () => {
  const state = fixture();
  const first = await state.supplier({});
  const second = await state.supplier({});
  assert.equal(state.calls(), 1);
  assert.equal(first.creationTime, birth);
  assert.equal(first.generation, second.generation);
  assert.match(first.generation, /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/u);
  assert.equal(Object.isFrozen(first), true);
  assert.deepEqual(Object.keys(first).sort(), ["creationTime", "executablePath", "generation", "parentPid", "pid"]);
});

test("concurrent calls share one pending initialization", async () => {
  const waiting = deferred();
  const started = deferred();
  const state = fixture(options => { started.resolve(options); return waiting.promise; });
  const pending = Array.from({ length: 32 }, () => state.supplier({}));
  const pinned = await started.promise;
  waiting.resolve(identity(pinned));
  const results = await Promise.all(pending);
  assert.equal(state.calls(), 1);
  assert.equal(new Set(results.map(result => result.generation)).size, 1);
});

test("different ChildProcess object with the same PID always receives a new generation and birth query", async () => {
  const state = fixture((options, calls) => identity(options, { creationTime: calls === 1 ? birth : "2026-10-25T16:00:00.1234568Z" }));
  const first = await state.supplier({});
  state.state.appServer = { ...state.child };
  const second = await state.supplier({});
  assert.equal(state.calls(), 2);
  assert.notEqual(first.generation, second.generation);
  assert.notEqual(first.creationTime, second.creationTime);
});

for (const [label, change, code] of [
  ["child PID", state => { state.appServer.pid += 1; }, "MANAGED_NATIVE_CHANGED"],
  ["parent PID", state => { state.pid += 1; }, "MANAGED_NATIVE_CHANGED"],
  ["path", state => { state.currentExecutable = "C:\\Other\\native.exe"; }, "MANAGED_NATIVE_CHANGED"],
  ["stop", state => { state.stopRequested = true; }, "MANAGED_NATIVE_STOPPING"],
  ["exit", state => { state.appServer.exitCode = 0; }, "MANAGED_NATIVE_NOT_RUNNING"],
  ["signal exit", state => { state.appServer.signalCode = "SIGTERM"; }, "MANAGED_NATIVE_NOT_RUNNING"],
  ["killed", state => { state.appServer.killed = true; }, "MANAGED_NATIVE_NOT_RUNNING"],
]) {
  test(`${label} mutation during await is rejected`, async () => {
    const waiting = deferred();
    const started = deferred();
    const state = fixture(options => { started.resolve(options); return waiting.promise; });
    const pending = state.supplier({});
    const pinned = await started.promise;
    change(state.state);
    waiting.resolve(identity(pinned));
    await assert.rejects(pending, { code });
  });
}

test("same child cached identity rejects later path or PID drift", async () => {
  for (const field of ["currentExecutable", "pid", "childPid"]) {
    const state = fixture();
    await state.supplier({});
    if (field === "currentExecutable") state.state.currentExecutable = "C:\\Other\\native.exe";
    else if (field === "childPid") state.child.pid += 1;
    else state.state.pid += 1;
    await assert.rejects(state.supplier({}), { code: "MANAGED_NATIVE_CHANGED" });
    assert.equal(state.calls(), 1);
  }
});

test("dead or stopped children start no OS query", async () => {
  for (const update of [state => { state.appServer.exitCode = 1; }, state => { state.appServer.signalCode = "SIGTERM"; }, state => { state.appServer.killed = true; }, state => { state.stopRequested = true; }]) {
    const state = fixture();
    update(state.state);
    await assert.rejects(state.supplier({}));
    assert.equal(state.calls(), 0);
  }
});

test("undefined native ChildProcess status fields remain compatible", async () => {
  const state = fixture();
  delete state.child.exitCode;
  delete state.child.signalCode;
  delete state.child.killed;
  assert.equal((await state.supplier({})).pid, state.child.pid);
});

test("query failure is sanitized, leaves no missing birth result and can retry", async () => {
  const state = fixture((options, calls) => {
    if (calls === 1) throw new Error("synthetic-secret-query-error");
    return identity(options);
  });
  await assert.rejects(state.supplier({}), error => error.code === "MANAGED_NATIVE_IDENTITY_QUERY_FAILED" && !error.message.includes("synthetic-secret"));
  assert.equal((await state.supplier({})).creationTime, birth);
  assert.equal(state.calls(), 2);
});

for (const override of [{ creationTime: undefined }, { creationTime: "2026-02-30T16:00:00Z" }, { pid: 41002 }, { parentPid: 41002 }, { executablePath: "C:\\Other\\native.exe" }]) {
  test(`invalid OS identity rejects and allows reinitialization: ${JSON.stringify(override)}`, async () => {
    const state = fixture((options, calls) => identity(options, calls === 1 ? override : {}));
    await assert.rejects(state.supplier({}), { code: "MANAGED_NATIVE_IDENTITY_INVALID" });
    assert.equal((await state.supplier({})).creationTime, birth);
    assert.equal(state.calls(), 2);
  });
}

test("pre-abort starts no OS work", async () => {
  const state = fixture();
  await assert.rejects(state.supplier({ signal: AbortSignal.abort() }), { code: "ABORTED" });
  assert.equal(state.calls(), 0);
});

test("abort during OS await cannot issue or cache late identity and permits retry", async () => {
  const waiting = deferred();
  const started = deferred();
  const state = fixture((options, calls) => {
    if (calls !== 1) return identity(options);
    started.resolve(options);
    return waiting.promise;
  });
  const controller = new AbortController();
  const pending = state.supplier({ signal: controller.signal });
  const pinned = await started.promise;
  controller.abort(new Error("synthetic-secret-abort"));
  await assert.rejects(pending, { code: "ABORTED" });
  assert.equal(pinned.signal.aborted, true);
  waiting.resolve(identity(pinned, { creationTime: "2026-10-25T16:00:00.7654321Z" }));
  const next = await state.supplier({});
  assert.equal(next.creationTime, birth);
  assert.equal(state.calls(), 2);
});

test("one canceled waiter leaves shared initialization available to other callers", async () => {
  const waiting = deferred();
  const started = deferred();
  const state = fixture(options => { started.resolve(options); return waiting.promise; });
  const controller = new AbortController();
  const first = state.supplier({ signal: controller.signal });
  const second = state.supplier({});
  const pinned = await started.promise;
  controller.abort();
  await assert.rejects(first, { code: "ABORTED" });
  assert.equal(pinned.signal.aborted, false);
  waiting.resolve(identity(pinned));
  assert.equal((await second).creationTime, birth);
  assert.equal(state.calls(), 1);
});

test("abort from inside OS callback issues nothing and leaves the same child retryable", async () => {
  const controller = new AbortController();
  const state = fixture((options, calls) => {
    if (calls === 1) controller.abort();
    return identity(options);
  });
  await assert.rejects(state.supplier({ signal: controller.signal }), { code: "ABORTED" });
  assert.equal((await state.supplier({})).creationTime, birth);
  assert.equal(state.calls(), 2);
});

test("verifier consumes the async supplier with fake OS snapshots and rejects a later child replacement", async () => {
  const state = fixture();
  const connection = Object.assign(new EventEmitter(), { localAddress: "127.0.0.1", localPort: 49100,
    remoteAddress: "127.0.0.1", remotePort: 49101, destroyed: false, readyState: "open" });
  let inspections = 0;
  const verifier = createNativeProcessConnectionVerifier({ getExpectedIdentity: state.supplier, inspectConnection(tuple, { expectedIdentity, serverPid }) {
    inspections += 1;
    const serverRow = { ...tuple, owningProcess: serverPid, state: "Established", creationTime: "2026-10-25T16:01:00.0000000Z" };
    const peerRow = { ...serverRow, localAddress: tuple.remoteAddress, localPort: tuple.remotePort,
      remoteAddress: tuple.localAddress, remotePort: tuple.localPort, owningProcess: expectedIdentity.pid };
    const sample = { serverConnections: [serverRow], peerConnections: [peerRow], processes: [expectedIdentity] };
    return { samples: [sample, sample] };
  } });
  try {
    assert.equal((await verifier.verify(connection)).trusted, true);
    assert.equal((await verifier.verify(connection)).cached, true);
    assert.equal(state.calls(), 1);
    assert.equal(inspections, 1);
    state.state.appServer = { ...state.child };
    const denied = await verifier.verify(connection);
    assert.deepEqual(denied, { trusted: false, code: "IDENTITY_CHANGED" });
    assert.equal(state.calls(), 2);
  } finally { verifier.dispose(); }
});

test("cached result is checked after await against a fresh service state snapshot", async () => {
  const state = fixture();
  await state.supplier({});
  const pending = state.supplier({});
  state.state.appServer = { ...state.child };
  await assert.rejects(pending, { code: "MANAGED_NATIVE_CHANGED" });
});

test("canonical OS executable path can match the unchanged original launch spelling", async () => {
  const state = fixture(options => identity(options, { executablePath: "c:/fake native/NATIVE.exe", extra: "synthetic-secret" }));
  const result = await state.supplier({});
  assert.equal(result.executablePath, "c:\\fake native\\native.exe");
  assert.equal("extra" in result, false);
});

test("bad configuration, state and signals fail without exposing raw errors", async () => {
  assert.throws(() => createManagedNativeIdentitySupplier({}), TypeError);
  assert.throws(() => createManagedNativeIdentitySupplier({ getServiceState: () => ({}), readIdentity: null }), TypeError);
  const broken = createManagedNativeIdentitySupplier({ getServiceState() { throw new Error("synthetic-secret-state"); }, readIdentity: () => assert.fail("no OS") });
  await assert.rejects(broken({}), { code: "MANAGED_NATIVE_STATE_UNAVAILABLE" });
  const state = fixture();
  await assert.rejects(state.supplier({ signal: {} }), { code: "INVALID_SIGNAL" });
  state.state.currentExecutable = "native.exe";
  await assert.rejects(state.supplier({}), { code: "MANAGED_NATIVE_STATE_INVALID" });
  assert.equal(state.calls(), 0);
});
