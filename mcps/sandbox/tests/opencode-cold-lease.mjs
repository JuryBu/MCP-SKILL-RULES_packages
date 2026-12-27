import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as tick } from "node:timers/promises";

process.env.SANDBOX_COLD_WORKER_MODE = "1";
process.argv[2] = "--sandbox-cold-worker";
const { registerColdWorkerControl } = await import("../src/cold-worker-control.ts");
const { acquireResourceLease, serializeResourceAdmissionError } = await import("../src/resource-admission-runtime.ts");
const { OpenCodePool } = await import("../src/opencode/pool.ts");

const next = [];
const sent = [];
const received = [];
const failures = new Set();
let status;
let intercept;
registerColdWorkerControl({ server: {
    setRequestHandler(schema, handler) { status = handler; },
    async request(message, schema, options) {
        received.push([message.method, options?.timeout, message.params]);
        const reply = next.shift();
        if (reply instanceof Error) throw reply;
        assert.ok(reply, "unexpected RPC");
        return schema.parse(reply);
    },
    async notification({ params: { leaseId, action } }) {
        sent.push([leaseId, action]);
        if (failures.has(leaseId + ":" + action)) throw new Error("lost update");
        if (intercept) await intercept(leaseId, action);
    },
} });

const permit = (leaseId, pressureProbe = true) => ({
    ok: true, leaseId, reservedMB: 1050, queueWaitMs: 1, control: false, acquiredAt: Date.now(),
    ...(pressureProbe ? { pressureProbe } : {}),
});
const acquire = (signal = new AbortController().signal) => acquireResourceLease({ ownerId: "tester", reservationMB: 1050, signal });

const decision = {
    admissionMode: "watermark", startupReservedMB: 832, reservedMB: 832, protectedReservationMB: 256,
    physicalReservationWeight: 1, projectedPhysicalAvailableMB: 893, projectedCommitAvailableMB: null,
    pressureSampleAgeMs: 21, blockedBy: ["physical_memory_yellow"],
};
const refusal = {
    ok: false, code: "admission_timeout", message: "等待资源超时", queueWaitMs: 1750, retryAfterMs: 1400,
    admissionDecision: decision,
    memoryPressure: {
        activeReservedMB: 256, admissionLimitMB: 1536, observedMemoryMB: 97, hardLimitMB: 2304,
        systemAvailableMemoryMB: 1725, systemHeadroomMB: 1536, commitAvailableMemoryMB: null,
        commitHeadroomMB: 4096, commitCriticalFloorMB: 1280, pressureLevel: "yellow", queued: 2,
    },
};

test("both generations of Rust decisions preserve the refusal, exact budget and parent pressure", async () => {
    const older = Object.fromEntries(Object.entries(decision).map(([field, value]) => [field.replace(/MB$/u, "Mb"), value]));
    for (const admissionDecision of [decision, older]) {
        next.push({ ...refusal, admissionDecision });
        const result = serializeResourceAdmissionError(await acquire().catch(error => error));
        assert.equal(result.type, "admission_timeout");
        assert.equal(result.commandStarted, false);
        assert.equal(result.mayHaveStarted, false);
        assert.equal(result.retryAfterMs, 1400);
        assert.equal(result.queueWaitMs, 1750);
        assert.deepEqual(result.admissionDecision, decision);
        assert.deepEqual(result.memoryPressure, refusal.memoryPressure);
        assert.equal(status().heldLeases, 0);
    }
});

test("an invalid lease receipt is distinct from transport failure and a conflicting alias cannot override the budget", async () => {
    for (const candidate of [
        { ...refusal, admissionDecision: { ...decision, reservedMB: "private-example" } },
        { ...refusal, admissionDecision: { ...decision, reservedMb: 1 } },
        { ...permit("10"), reservedMB: null },
    ]) {
        next.push(candidate);
        const result = await acquire().catch(error => error);
        assert.equal(result.code, "admission_invalid_reply");
        assert.doesNotMatch(result.message, /private-example/u);
        assert.equal(status().heldLeases, 0);
    }
    next.push(new Error("pipe closed"));
    await assert.rejects(acquire(), { code: "admission_transport_failed" });
});

test("the worker rounds fractional memory up before sending an integer request", async () => {
    next.push(refusal);
    await assert.rejects(acquireResourceLease({ ownerId: "tester", reservationMB: 831.01 }), { code: "admission_timeout" });
    assert.equal(received.at(-1)[2].reservationMB, 832);
});

test("the worker does not publish a usable lease before accepted is written; a cancelled grant is released", async () => {
    const controller = new AbortController();
    const started = Promise.withResolvers();
    const delivered = Promise.withResolvers();
    try {
        next.push(permit("101"));
        intercept = async (leaseId, action) => {
            if (leaseId === "101" && action === "accepted") {
                started.resolve();
                await delivered.promise;
            }
        };
        let called = false;
        const waiting = acquire(controller.signal).then(lease => { called = true; return lease; });
        await started.promise;
        await tick();
        assert.equal(status().canRetire, false);
        controller.abort();
        delivered.resolve();
        const outcome = await waiting.catch(error => error);
        if (called) outcome.release();
        assert.equal(called, false);
        assert.equal(outcome.code, "admission_aborted");
        assert.deepEqual(sent.filter(([key]) => key === "101"), [["101", "accepted"], ["101", "release"]]);
        assert.equal(status().heldLeases, 0);
    } finally {
        delivered.resolve();
        intercept = null;
    }
});

test("broken acknowledgement prevents process startup and releases only the matching grant", async () => {
    next.push(permit("102"));
    failures.add("102:accepted");
    const result = await acquire().catch(error => error);
    if (result.release) result.release();
    assert.equal(result.code, "admission_transport_failed");
    assert.deepEqual(sent.filter(([key]) => key === "102"), [["102", "accepted"], ["102", "release"]]);
    await tick();
    assert.equal(status().canRetire, true);
});

test("cancelling a blocked confirmation releases the lease before a late acknowledgement", async () => {
    const controller = new AbortController();
    const started = Promise.withResolvers();
    const write = Promise.withResolvers();
    let timer;
    next.push(permit("107"));
    intercept = (leaseId, action) => {
        if (leaseId === "107" && action === "accepted") {
            started.resolve();
            return write.promise;
        }
    };
    try {
        const waiting = acquire(controller.signal).catch(error => error);
        await started.promise;
        controller.abort();
        const maximum = new Promise(resolve => { timer = setTimeout(() => resolve({ code: "stalled" }), 500); });
        assert.equal((await Promise.race([waiting, maximum])).code, "admission_aborted");
        assert.equal(status().heldLeases, 0);
        assert.equal(sent.filter(([key, action]) => key === "107" && action === "release").length, 1);
    } finally {
        clearTimeout(timer);
        write.resolve();
        intercept = null;
        await tick();
    }
    assert.equal(status().canRetire, true);
});

test("unconfirmed release IDs are explicit; lost observations cannot block retirement forever", async () => {
    next.push(permit("103"), permit("104"));
    const first = await acquire();
    const second = await acquire();
    failures.add("103:observe");
    failures.add("104:release");
    first.markStarted();
    first.updateObservedMemoryMB(128);
    assert.equal(second.release(), true);
    assert.equal(second.release(), false);
    await tick();
    assert.equal(status().heldLeases, 1);
    assert.equal(status().canRetire, false);
    assert.deepEqual(status().releasedLeaseIds, ["104"]);
    assert.equal(first.release(), true);
    await tick();
    assert.equal(status().heldLeases, 0);
    assert.equal(status().canRetire, true);
    assert.deepEqual(status().releasedLeaseIds, ["104"]);
});

test("only a capable parent is asked whether an idle service should stay warm", async () => {
    const length = received.length;
    next.push(permit("105", false), permit("106"), { keepIdle: false }, { keepIdle: true });
    const old = await acquire();
    const active = await acquire();
    try {
        assert.equal(old.probeIdle, undefined);
        assert.equal(await active.probeIdle(), false);
        assert.equal(await active.probeIdle(), true);
        assert.deepEqual(received.slice(length).map(row => row[0]), [
            "sandbox/cold/acquire", "sandbox/cold/acquire", "sandbox/cold/pressure", "sandbox/cold/pressure",
        ]);
        assert.ok(received.at(-1)[1] > 0 && received.at(-1)[1] <= 2000);
    } finally {
        old.release();
        active.release();
    }
});

test("a parent refusal or a lost pressure probe drops idle service without blocking the result", async () => {
    for (const fail of [false, true]) {
        let stops = 0;
        const pool = new OpenCodePool(async () => ({
            alive: true,
            async probeIdle() { if (fail) throw new Error("no reply"); return false; },
            async stop() { stops++; },
        }), 60000, () => true);
        const options = { ownerId: "alice", cwd: process.cwd(), signal: new AbortController().signal };
        try {
            assert.equal(await pool.use("idle", false, options, async () => "done"), "done");
            await tick();
            assert.equal(pool.size, 0);
            assert.equal(stops, 1);
        } finally { await pool.close(); }
    }
});

test("a delayed parent response cannot retire an active client or its newer idle generation", async () => {
    const old = Promise.withResolvers();
    let probes = 0;
    let stops = 0;
    const pool = new OpenCodePool(async () => ({
        alive: true,
        probeIdle() { return ++probes === 1 ? old.promise : Promise.resolve(true); },
        async stop() { stops++; },
    }), 60000, () => true);
    const options = { ownerId: "alice", cwd: process.cwd(), signal: new AbortController().signal };
    try {
        await pool.use("active", false, options, async () => {});
        assert.equal(probes, 1);
        await pool.use("active", false, options, async (server, reused) => {
            assert.equal(reused, true);
            assert.equal(server.alive, true);
            assert.equal(stops, 0);
        });
        old.resolve(false);
        await tick();
        assert.equal(probes, 2);
        assert.equal(stops, 0);
        assert.equal(pool.size, 1);
    } finally {
        old.resolve(false);
        await pool.close();
    }
    assert.equal(stops, 1);
});
