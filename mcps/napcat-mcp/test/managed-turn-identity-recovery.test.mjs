import test from "node:test";
import assert from "node:assert/strict";
import { createManagedNativeIdentitySupplier } from "../src/managed-native-process-identity.mjs";
import { createRootAdmissionState } from "../src/root-admission-state.mjs";

const fault = code => Object.assign(new Error("private inspection details"), { code });
const result = ({ pid, parentPid, executablePath }) => ({ pid, parentPid, executablePath, creationTime: "2026-01-01T01:10:40Z" });
const queryFailed = { code: "MANAGED_NATIVE_IDENTITY_QUERY_FAILED" };

function fixture(read, { supplied = true, origin = "turn_start_rpc", custom } = {}) {
  const service = { pid: 41001, currentExecutable: "C:/fixture/mock.exe", appServer: { pid: 41002, exitCode: null } };
  let reads = 0;
  const supplier = createManagedNativeIdentitySupplier({
    getServiceState: () => service,
    readIdentity: options => read(options, ++reads)
  });
  const thread = { threadId: "fixture", turnId: "first", phase: "active", start: { connectionGeneration: "fixture" } };
  const admissions = createRootAdmissionState({
    getThread: id => id === thread.threadId ? thread : null,
    getNativeIdentity: supplier, isNativeIdentityCurrent: supplier.isCurrent, isClosing: () => false
  });
  const start = () => admissions.observeStart(thread, thread.start, origin, custom ?? (supplied ? supplier({}) : undefined));
  const job = (transport, isClosed) => admissions.begin({ thread_id: thread.threadId, turn_id: thread.turnId },
    { transport, isClosed, requestPath: "/v1/responses" });
  start();
  return { service, thread, supplier, admissions, job, reads: () => reads };
}

for (const supplied of [false, true]) {
  for (const code of ["INSPECTION_TIMEOUT", "INSPECTION_FAILED"]) {
    test(`same-turn ${code} rechecks one original child across pending HTTP and WS, supplied=${supplied}`, async () => {
      const value = fixture((options, calls) => {
        if (calls === 1) throw fault(code);
        return result(options);
      }, { supplied });
      const { admissions } = value;
      const jobs = Array.from({ length: 46 }, (_, index) => value.job(index < 6 ? "ws" : "http"));
      await Promise.all(jobs.map(job => admissions.ready(job)));
      assert.equal(value.reads(), 2);
      assert.equal(new Set(jobs.map(job => admissions.binding(job).nativeIdentity.generation)).size, 1);
      assert.equal(await admissions.canComplete(jobs[0]), false);
      admissions.beforeWorkerWrite(jobs[0]);
      value.service.appServer = { ...value.service.appServer };
      assert.throws(() => admissions.beforeWorkerWrite(jobs[1]), { code: "ROOT_NATIVE_IDENTITY_UNVERIFIED" });
      for (const job of jobs) admissions.end(job);
      assert.equal(admissions.status().jobs, 0);
    });
  }
}

test("the last incoming request can use the remaining recheck without waiting for a new client retry", async () => {
  const value = fixture((options, reads) => {
    if (reads <= 2) throw fault("INSPECTION_TIMEOUT");
    return result(options);
  });
  const job = value.job("http");
  await value.admissions.ready(job);
  assert.equal(value.reads(), 3);
  assert.equal(value.admissions.binding(job).nativeIdentity.pid, value.service.appServer.pid);
  value.admissions.beforeWorkerWrite(job);
  assert.equal(value.admissions.status().jobs, 0);
});

test("persistent outage has bounded probes and accepts a later positive result only for the same child", async () => {
  let available = false;
  const value = fixture(options => {
    if (!available) throw fault("INSPECTION_TIMEOUT");
    return result(options);
  });
  for (let attempt = 0; attempt < 46; attempt++) {
    const job = value.job("http");
    await assert.rejects(value.admissions.ready(job), queryFailed);
    assert.equal(value.admissions.binding(job), null);
    assert.equal(await value.admissions.canComplete(job), false);
    value.admissions.end(job);
  }
  assert.equal(value.reads(), 3);
  available = true;
  const issued = await value.supplier({});
  const next = value.job("ws");
  await value.admissions.ready(next);
  assert.deepEqual(value.admissions.binding(next).nativeIdentity, issued);
  assert.equal(value.reads(), 4);
});

for (const code of ["PROCESS_IDENTITY_MISMATCH", "INVALID_INSPECTION", "AMBIGUOUS_PROCESS", "PROCESS_NOT_FOUND", "ABORTED", "UNKNOWN"]) {
  test(`do not rebind an original ${code} even after another successful query`, async () => {
    const value = fixture((options, calls) => {
      if (calls === 1) throw fault(code);
      return result(options);
    });
    await assert.rejects(value.admissions.ready(value.job("http")), error =>
      error.code === queryFailed.code && !error.message.includes("private"));
    assert.equal(value.reads(), 1);
    await value.supplier({});
    await assert.rejects(value.admissions.ready(value.job("ws")), queryFailed);
    assert.equal(value.reads(), 2);
  });
}

test("a fabricated failure and an untrusted start cannot ask for another identity", async () => {
  const fake = fixture(result, { custom: Promise.reject(fault(queryFailed.code)) });
  await assert.rejects(fake.admissions.ready(fake.job("ws")), queryFailed);
  assert.equal(fake.reads(), 0);
  const legacy = fixture(() => { throw fault("INSPECTION_FAILED"); }, { origin: "legacy_unknown" });
  await assert.rejects(legacy.admissions.ready(legacy.job("http")), queryFailed);
  assert.equal(legacy.reads(), 1);
});

for (const [label, replace] of [
  ["child object with same pid", service => { service.appServer = { ...service.appServer }; }],
  ["executable", service => { service.currentExecutable = "C:/fixture/other.exe"; }],
  ["parent pid", service => { service.pid++; }],
  ["child exit", service => { service.appServer.exitCode = 0; }],
  ["shutdown", service => { service.stopRequested = true; }]
]) {
  test(`temporary failure cannot rebind after ${label}`, async () => {
    const value = fixture((options, calls) => {
      if (calls === 1) throw fault("INSPECTION_TIMEOUT");
      return result(options);
    });
    await new Promise(resolve => setImmediate(resolve));
    replace(value.service);
    const job = value.job("http");
    await assert.rejects(value.admissions.ready(job));
    assert.equal(value.admissions.binding(job), null);
    assert.equal(value.reads(), 1);
  });
}

test("cancellation during refresh does not authorize a write or replay the request", async () => {
  const again = Promise.withResolvers();
  const issued = Promise.withResolvers();
  const value = fixture((options, calls) => {
    if (calls === 1) throw fault("INSPECTION_TIMEOUT");
    again.resolve(options);
    return issued.promise;
  });
  let closed = false;
  const job = value.job("ws", () => closed);
  const pending = value.admissions.ready(job);
  const options = await again.promise;
  closed = true;
  issued.resolve(result(options));
  await assert.rejects(pending, { code: "ROOT_ADMISSION_CANCELLED" });
  assert.throws(() => value.admissions.beforeWorkerWrite(job), { code: "ROOT_ADMISSION_STALE" });
  assert.equal(value.admissions.binding(job), null);
  assert.equal(value.reads(), 2);
});
