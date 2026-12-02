import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setImmediate as delayImmediate } from "node:timers/promises";
import { after, test } from "node:test";
import { z } from "zod";
import { createProviderControlReadinessBarrier, prepareProviderControlForStartup, providerControlReadinessBarrier } from "../src/provider-startup-barrier.js";
import { assertRecordMutationStartupRecoverySafe, createRecordMutationReadinessBarrier, recordMutationReadinessBarrier } from "../src/record-startup-barrier.js";
import { registerLazyTool } from "../src/tools/lazy-register.js";
import {
    getBackgroundTaskRecoveryHandler,
    listBackgroundTaskRecoveryHandlers,
    loadBackgroundTaskRecoveryHandler,
} from "../src/background-recovery.js";
import { registerStartupTaskRecoveryHandlers } from "../src/startup-task-recovery.js";

const base = path.resolve(os.tmpdir());
const root = await fs.mkdtemp(path.join(base, "startup-nonblocking-1290-"));
process.env.MEMORY_STORE_DATA_ROOT = root;
after(async () => {
    assert.equal(path.dirname(path.resolve(root)), base);
    assert.ok(path.basename(root).startsWith("startup-nonblocking-1290-"));
    await fs.rm(root, { recursive: true, force: true });
});

test("provider startup closes the dispatch gate before asynchronous initialization", async () => {
    const { ProviderTransportAdapter } = await import("../src/provider-transport-adapter.js");
    const adapter = new ProviderTransportAdapter({ mode: "enforced", dataRoot: root, ownerId: "startup-1290-test" });
    let allowStartup!: () => void;
    const gate = new Promise<void>(resolve => { allowStartup = resolve; });
    const startup = providerControlReadinessBarrier.start(async () => {
        await gate;
        assert.equal(await prepareProviderControlForStartup(root), true);
    });
    let executions = 0;
    try {
        const pending = adapter.execute("grok", { attemptId: "startup-fixture" }, async () => {
            executions++;
            return "in-memory result";
        }, () => "success");
        await delayImmediate();
        assert.equal(executions, 0);
        allowStartup();
        await startup;
        assert.equal(await pending, "in-memory result");
        assert.equal(executions, 1);
    } finally {
        allowStartup();
        await adapter.close();
    }
    const broken = await fs.mkdtemp(path.join(root, "broken-provider-"));
    assert.equal(await prepareProviderControlForStartup(broken), true);
    await fs.writeFile(path.join(broken, "record-provider-control.json"), "{invalid");
    const failed = createProviderControlReadinessBarrier();
    await assert.rejects(failed.start(async () => { await prepareProviderControlForStartup(broken); }), { code: "ADMISSION_REPAIR_REQUIRED" });
    await assert.rejects(failed.wait(), { code: "ADMISSION_REPAIR_REQUIRED" });
});

test("a canonical Record scheduler cancellation cannot bypass startup", async () => {
    const { handleBackgroundTaskCancel } = await import("../src/tools/background-task.js");
    let rejectStartup!: (error: Error) => void;
    const fence = recordMutationReadinessBarrier.start(() => new Promise<void>((_resolve, reject) => { rejectStartup = reject; }));
    const startupFailure = assert.rejects(fence, /fixture startup not ready/u);
    const stopped = assert.rejects(handleBackgroundTaskCancel("record-scheduler-startup-fixture"), /fixture startup not ready/u);
    await delayImmediate();
    rejectStartup(new Error("fixture startup not ready"));
    await Promise.all([startupFailure, stopped]);
});

test("eight simultaneous first uses share one tool handler load", async () => {
    type Invoke = (args: { value: number }) => Promise<{ content: Array<{ type: "text"; text: string }> }>;
    let invoke!: Invoke;
    let release!: () => void;
    const loading = new Promise<void>(resolve => { release = resolve; });
    let loads = 0;
    registerLazyTool({
        tool(_name: string, _description: string, _schema: unknown, handler: Invoke) { invoke = handler; },
    } as never, { name: "probe", description: "in-memory concurrency probe", inputSchema: { value: z.number() } }, async () => {
        loads++;
        await loading;
        return ({ value }) => ({ content: [{ type: "text", text: String(value) }] });
    });
    const outstanding = Array.from({ length: 8 }, (_, value) => invoke({ value }));
    assert.equal(loads, 1);
    release();
    assert.deepEqual((await Promise.all(outstanding)).map(result => result.content[0].text), ["0", "1", "2", "3", "4", "5", "6", "7"]);
});

test("a failed lazy handler can load on the next use", async () => {
    type Invoke = () => Promise<{ content: Array<{ type: "text"; text: string }> }>;
    let invoke!: Invoke;
    let attempts = 0;
    registerLazyTool({
        tool(_name: string, _description: string, _schema: unknown, handler: Invoke) { invoke = handler; },
    } as never, { name: "fixture", description: "local fixture", inputSchema: {} }, async () => {
        if (++attempts === 1) throw new Error("fixture loader failed");
        return () => ({ content: [{ type: "text", text: "loaded" }] });
    });
    await assert.rejects(invoke(), /fixture loader failed/u);
    assert.equal((await invoke()).content[0].text, "loaded");
    assert.equal(attempts, 2);
});

test("all production recovery kinds are resolvable before any tool call", async () => {
    registerStartupTaskRecoveryHandlers();
    const kinds = [
        "conversation-batch-export", "conversation-deep-locate", "conversation-fetch", "conversation-progressive",
        "golden-extract", "record-batch-update", "record-update", "stage-guard-check",
    ];
    assert.deepEqual(listBackgroundTaskRecoveryHandlers(), kinds);
    for (const kind of kinds) assert.equal(getBackgroundTaskRecoveryHandler(kind), undefined);
    for (const kind of kinds) assert.equal(typeof await loadBackgroundTaskRecoveryHandler(kind), "function");
});

test("persisted running and suspended tasks attach on startup without a tool call", async () => {
    const tasks = await import("../src/background-tasks.js");
    const { registerLazyBackgroundTaskRecoveryHandler, registerBackgroundTaskRecoveryHandler } = await import("../src/background-recovery.js");
    const kind = "startup-recovery-fixture";
    const runningId = "startup-recovery-running";
    const suspendedId = "startup-recovery-suspended";
    const startedAt = new Date(Date.now() - 10_000).toISOString();
    const resumePayload = { version: 1 };
    const fixture = { kind, startedAt, updatedAt: startedAt, ownerPid: 2_147_483_647, resumeVersion: 1,
        resumePayload, resumeHash: tasks.stableJsonHash(resumePayload) };
    const executed: string[] = [];
    let loads = 0;
    registerLazyBackgroundTaskRecoveryHandler(kind, async () => {
        loads++;
        registerBackgroundTaskRecoveryHandler(kind, async task => ({
            mode: "resume",
            run: async () => { executed.push(task.id); return "fixture finished"; },
        }));
    });
    tasks.__testWritePersistedTask({ ...fixture, id: runningId, status: "running" });
    tasks.__testWritePersistedTask({ ...fixture, id: suspendedId, status: "suspended", wakeAt: new Date(Date.now() + 60_000).toISOString(),
        waitingReason: "fixture suspension", suspensionRevision: 1, suspensionLedgerRevision: 0 });
    const readiness = createRecordMutationReadinessBarrier();
    try {
        const startup = readiness.start(async () => {
            const recovery = await tasks.runBackgroundTaskStartupRecovery();
            assert.equal(recovery.generic.resumed, 1);
            assertRecordMutationStartupRecoverySafe(recovery);
        });
        assert.equal(readiness.snapshot().state, "recovering");
        await startup;
        assert.equal(readiness.snapshot().state, "ready");
        assert.equal((await tasks.waitForBackgroundTask(runningId, 2))?.result, "fixture finished");
        assert.equal(tasks.getBackgroundTask(suspendedId)?.status, "suspended");
        assert.equal(tasks.getBackgroundTask(suspendedId)?.ownerPid, process.pid);
        assert.deepEqual(executed, [runningId]);
        assert.equal(loads, 1);
    } finally {
        tasks.__testResetBackgroundTasksForTest();
    }
});
