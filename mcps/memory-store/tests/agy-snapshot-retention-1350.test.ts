import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import {
    abortAntigravitySnapshotProbes,
    createAntigravitySnapshotDirectory,
    isReusedPid,
    isShortLivedWorkerProcess,
    queryWindowsProcessStartTimesMs,
    resetAntigravitySnapshotProbesForTest,
    resolveWindowsSystemPowerShellPath,
    scheduleAntigravitySnapshotSweep,
    setAntigravitySnapshotProbeForTest,
    sweepAntigravitySnapshotsNow,
} from "../src/antigravity-snapshot-retention.js";
import { withAntigravitySqliteSnapshot } from "../src/antigravity-sqlite-snapshot.js";

const ROOT_NAME = "memory-store-agy-snapshots-v1";
const OWNER_FILE = "owner.json";

async function isolatedTmp(context: TestContext): Promise<string> {
    resetAntigravitySnapshotProbesForTest();
    const base = await fs.realpath(os.tmpdir());
    const fixture = await fs.mkdtemp(path.join(base, "agy-snapshot-1350-"));
    assert.equal(path.dirname(fixture), base);
    context.mock.method(os, "tmpdir", () => fixture);
    context.after(async () => {
        setAntigravitySnapshotProbeForTest(undefined);
        abortAntigravitySnapshotProbes();
        resetAntigravitySnapshotProbesForTest();
        assert.equal(await fs.realpath(fixture), fixture);
        await fs.rm(fixture, { recursive: true, force: true });
    });
    return fixture;
}

function spawnOwnerWorker(tempRoot: string, count: number) {
    const moduleUrl = new URL("../src/antigravity-snapshot-retention.ts", import.meta.url).href;
    const code = `
        import fs from "node:fs/promises";
        import path from "node:path";
        import { createAntigravitySnapshotDirectory } from ${JSON.stringify(moduleUrl)};
        const dirs = [];
        for (let index = 0; index < ${count}; index++) {
            const snapshot = await createAntigravitySnapshotDirectory();
            await fs.writeFile(path.join(snapshot.directory, "conversation.db"), "synthetic-db-bytes");
            dirs.push(snapshot.directory);
        }
        process.stdin.resume();
        process.stdout.write(JSON.stringify({ pid: process.pid, dirs }) + "\\n");
    `;
    const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", code], {
        env: { ...process.env, TMPDIR: tempRoot, TMP: tempRoot, TEMP: tempRoot },
        stdio: ["pipe", "pipe", "inherit"],
        windowsHide: true,
    });
    const exited = once(child, "exit");
    const ready = Promise.race([
        new Promise<{ pid: number; dirs: string[] }>((resolve, reject) => {
            let line = "";
            child.stdout.setEncoding("utf8").on("data", chunk => {
                line += chunk;
                if (!line.includes("\n")) return;
                try { resolve(JSON.parse(line.slice(0, line.indexOf("\n")))); }
                catch (error) { reject(error); }
            });
        }),
        exited.then(() => { throw new Error("worker exited early"); }),
    ]);
    return {
        ready,
        async kill() {
            if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
            return exited;
        },
    };
}

async function patchOwner(directory: string, patch: Record<string, unknown>): Promise<void> {
    const filename = path.join(directory, OWNER_FILE);
    const current = JSON.parse(await fs.readFile(filename, "utf8"));
    await fs.writeFile(filename, JSON.stringify({ ...current, ...patch }));
}

test("创建距今已满 5 分钟且确认原进程已退出的快照自动回收，未满 5 分钟保留；取消中断读写立即清理", { timeout: 15000 }, async context => {
    const fixture = await isolatedTmp(context);
    const killed = spawnOwnerWorker(fixture, 2);
    try {
        const { dirs: [reapable, tooFresh] } = await killed.ready;
        await killed.kill();
        const now = Date.now();
        await patchOwner(reapable!, { createdAtMs: now - 6 * 60 * 1000 });
        await patchOwner(tooFresh!, { createdAtMs: now - 60 * 1000 });

        await sweepAntigravitySnapshotsNow({ now });
        await assert.rejects(fs.access(reapable!), { code: "ENOENT" });
        assert.ok((await fs.lstat(tooFresh!)).isDirectory());
    } finally {
        await killed.kill();
    }

    const sourceDb = path.join(fixture, "cancel-source.db");
    const database = new DatabaseSync(sourceDb);
    try { database.exec("CREATE TABLE steps(idx INTEGER); INSERT INTO steps VALUES (1)"); }
    finally { database.close(); }
    const stat = await fs.stat(sourceDb);
    const controller = new AbortController();
    await assert.rejects(
        withAntigravitySqliteSnapshot(
            { files: [{ path: sourceDb, kind: "db", size: stat.size, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs, ino: stat.ino }] },
            { signal: controller.signal },
            () => {
                controller.abort();
                const abortError = new Error("Antigravity local read cancelled");
                abortError.name = "AbortError";
                throw abortError;
            },
        ),
        { name: "AbortError" },
    );
    const entries = await fs.readdir(path.join(fixture, ROOT_NAME));
    assert.equal(entries.length, 1);
});

test("Windows 同 PID 复用精准识别回收，真活进程/旧版无启动时间/时钟边界/探针失败全部宁留不删", { timeout: 15000 }, async context => {
    const fixture = await isolatedTmp(context);
    const liveWorker = spawnOwnerWorker(fixture, 3);
    const longLiveWorker = spawnOwnerWorker(fixture, 1);
    try {
        const { pid, dirs: [reused, liveMutatedCreated, legacyNoStartTime] } = await liveWorker.ready;
        const { pid: longPid, dirs: [longRunningLive] } = await longLiveWorker.ready;
        const now = Date.now();
        const tenHoursAgo = now - 10 * 60 * 60 * 1000;

        await patchOwner(reused!, { createdAtMs: tenHoursAgo, processStartedAtMs: tenHoursAgo - 5000 });
        await patchOwner(liveMutatedCreated!, { createdAtMs: tenHoursAgo, processStartedAtMs: now - 2 * 60 * 1000 });
        const legacyFile = path.join(legacyNoStartTime!, OWNER_FILE);
        const legacyObj = JSON.parse(await fs.readFile(legacyFile, "utf8"));
        delete legacyObj.processStartedAtMs;
        legacyObj.createdAtMs = tenHoursAgo;
        await fs.writeFile(legacyFile, JSON.stringify(legacyObj));
        await patchOwner(longRunningLive!, { createdAtMs: now - 6 * 60 * 1000, processStartedAtMs: tenHoursAgo });

        assert.equal(isReusedPid({ format: ROOT_NAME, snapshot: "snap", directory: "dir", host: "host", pid, createdAtMs: tenHoursAgo, processStartedAtMs: tenHoursAgo }, now - 2 * 60 * 1000), true);
        assert.equal(isReusedPid({ format: ROOT_NAME, snapshot: "snap", directory: "dir", host: "host", pid, createdAtMs: tenHoursAgo, processStartedAtMs: now - 2 * 60 * 1000 }, now - 2 * 60 * 1000), false);
        assert.equal(isReusedPid({ format: ROOT_NAME, snapshot: "snap", directory: "dir", host: "host", pid: longPid, createdAtMs: now - 6 * 60 * 1000, processStartedAtMs: tenHoursAgo }, tenHoursAgo), false);
        assert.equal(isReusedPid({ format: ROOT_NAME, snapshot: "snap", directory: "dir", host: "host", pid, createdAtMs: tenHoursAgo }, now), false);
        assert.equal(isReusedPid({ format: ROOT_NAME, snapshot: "snap", directory: "dir", host: "host", pid, createdAtMs: tenHoursAgo, processStartedAtMs: tenHoursAgo }, null), false);

        await sweepAntigravitySnapshotsNow({
            now,
            probe: async pids => new Map(pids.map(targetPid => [targetPid, targetPid === pid ? now - 2 * 60 * 1000 : targetPid === longPid ? tenHoursAgo : null])),
        });
        await assert.rejects(fs.access(reused!), { code: "ENOENT" });
        for (const kept of [liveMutatedCreated!, legacyNoStartTime!, longRunningLive!]) {
            assert.ok((await fs.lstat(kept)).isDirectory());
        }

        const failClosedWorker = spawnOwnerWorker(fixture, 1);
        try {
            const { dirs: [guarded] } = await failClosedWorker.ready;
            await patchOwner(guarded!, { createdAtMs: tenHoursAgo, processStartedAtMs: tenHoursAgo });
            await sweepAntigravitySnapshotsNow({
                now,
                probe: async () => { throw new Error("probe unavailable"); },
            });
            assert.ok((await fs.lstat(guarded!)).isDirectory());
        } finally {
            await failClosedWorker.kill();
        }
    } finally {
        await Promise.all([liveWorker.kill(), longLiveWorker.kill()]);
    }
});

test("主进程启动异步限频入口：根缺失不建目录、TEST 停用不扫、并发合并可真实触发复用回收", { timeout: 15000 }, async context => {
    const fixture = await isolatedTmp(context);
    const snapshotRoot = path.join(fixture, ROOT_NAME);

    await scheduleAntigravitySnapshotSweep();
    await assert.rejects(fs.access(snapshotRoot), { code: "ENOENT" });

    const liveWorker = spawnOwnerWorker(fixture, 1);
    try {
        const { pid, dirs: [reused] } = await liveWorker.ready;
        const now = Date.now();
        const tenHoursAgo = now - 10 * 60 * 60 * 1000;
        await patchOwner(reused!, { createdAtMs: tenHoursAgo, processStartedAtMs: tenHoursAgo - 5000 });

        await scheduleAntigravitySnapshotSweep({ ...process.env, MEMORY_STORE_TEST_DISABLE_SNAPSHOT_SWEEP: "1" });
        assert.ok((await fs.lstat(reused!)).isDirectory());

        let probeInvocations = 0;
        setAntigravitySnapshotProbeForTest(async pids => {
            probeInvocations++;
            return new Map(pids.map(targetPid => [targetPid, targetPid === pid ? now - 2 * 60 * 1000 : null]));
        });
        await Promise.all([scheduleAntigravitySnapshotSweep(), scheduleAntigravitySnapshotSweep()]);
        assert.equal(probeInvocations, 1);
        await assert.rejects(fs.access(reused!), { code: "ENOENT" });
    } finally {
        await liveWorker.kill();
    }
});

test("不确定、损坏、全零、非我方主机、链接、空 PATH、无可靠系统路径与短命 worker 反例全部安全守护", { timeout: 15000 }, async context => {
    const fixture = await isolatedTmp(context);
    const worker = spawnOwnerWorker(fixture, 6);
    try {
        const { dirs: [allZero, badJson, otherHost, noMarker, foreignFile, selfDir] } = await worker.ready;
        await worker.kill();
        const oldTimestamp = Date.now() - 2 * 60 * 60 * 1000;

        await fs.writeFile(path.join(allZero!, OWNER_FILE), Buffer.alloc(64, 0));
        await fs.writeFile(path.join(badJson!, OWNER_FILE), "{\"format\":");
        await patchOwner(otherHost!, { createdAtMs: oldTimestamp, host: `${os.hostname()}-other` });
        await fs.unlink(path.join(noMarker!, OWNER_FILE));
        await patchOwner(foreignFile!, { createdAtMs: oldTimestamp });
        await fs.writeFile(path.join(foreignFile!, "user-note.txt"), "keep");
        await patchOwner(selfDir!, { createdAtMs: oldTimestamp, pid: process.pid });

        const unrelated = path.join(fixture, ROOT_NAME, "not-a-snapshot-dir");
        await fs.mkdir(unrelated, { recursive: true });
        await fs.writeFile(path.join(unrelated, "keep.txt"), "keep");

        await sweepAntigravitySnapshotsNow({ now: Date.now() });
        for (const kept of [allZero!, badJson!, otherHost!, noMarker!, foreignFile!, selfDir!, unrelated]) {
            assert.ok((await fs.lstat(kept)).isDirectory(), kept);
        }
    } finally {
        await worker.kill();
    }

    assert.equal(isShortLivedWorkerProcess(["node", "worker.js", "--memory-store-isolated-source-job"], false), true);
    assert.equal(isShortLivedWorkerProcess(["node", "worker.js", "--memory-store-isolated-source"], false), true);
    assert.equal(isShortLivedWorkerProcess(["node", "worker.js"], true), true);
    assert.equal(isShortLivedWorkerProcess(["node", "index.js"], false), false);

    if (process.platform === "win32") {
        const emptyPathEnv = { ...process.env, PATH: "", Path: "" };
        const resolvedPs = await resolveWindowsSystemPowerShellPath(emptyPathEnv);
        assert.ok(resolvedPs && path.win32.isAbsolute(resolvedPs));
        assert.match(resolvedPs!, /\\System32\\WindowsPowerShell\\v1\.0\\powershell\.exe$/iu);
        const startTimeMap = await queryWindowsProcessStartTimesMs([process.pid, 0x7ffffffd], emptyPathEnv);
        const selfStart = startTimeMap.get(process.pid);
        assert.equal(typeof selfStart, "number");
        assert.ok(selfStart! > 0 && Math.abs(selfStart! - (Date.now() - process.uptime() * 1000)) < 60_000);
        assert.equal(startTimeMap.get(0x7ffffffd), -1);

        const brokenEnv = { ...process.env, SystemRoot: path.join(fixture, "missing-win"), SYSTEMROOT: "", windir: "", WINDIR: "" };
        assert.equal(await resolveWindowsSystemPowerShellPath(brokenEnv), undefined);
        assert.equal(await resolveWindowsSystemPowerShellPath({ SystemRoot: "\\Windows" }), undefined);
        assert.equal(await resolveWindowsSystemPowerShellPath({ SystemRoot: "\\\\127.0.0.1\\C$\\Windows" }), undefined);
        const brokenMap = await queryWindowsProcessStartTimesMs([process.pid], brokenEnv);
        assert.equal(brokenMap.size, 0);

        const globalAbort = (globalThis as Record<symbol, (() => void) | undefined>)[
            Symbol.for("memory-store.abort-antigravity-snapshot-probes")
        ];
        assert.equal(typeof globalAbort, "function");
        globalAbort!();
        assert.equal((await queryWindowsProcessStartTimesMs([process.pid], emptyPathEnv)).size, 0);
        resetAntigravitySnapshotProbesForTest();

        const failClosedLive = spawnOwnerWorker(fixture, 1);
        try {
            const { dirs: [retainedOnBadSysRoot] } = await failClosedLive.ready;
            const tenHoursAgo = Date.now() - 10 * 60 * 60 * 1000;
            await patchOwner(retainedOnBadSysRoot!, { createdAtMs: tenHoursAgo, processStartedAtMs: tenHoursAgo });
            await sweepAntigravitySnapshotsNow({
                now: Date.now(),
                probe: pids => queryWindowsProcessStartTimesMs(pids, brokenEnv),
            });
            assert.ok((await fs.lstat(retainedOnBadSysRoot!)).isDirectory());

            let probeCalls = 0;
            await sweepAntigravitySnapshotsNow({
                now: Date.now(),
                allowExternalProbe: false,
                probe: async () => { probeCalls++; return new Map(); },
            });
            assert.equal(probeCalls, 0);
            assert.ok((await fs.lstat(retainedOnBadSysRoot!)).isDirectory());
        } finally {
            await failClosedLive.kill();
        }
    }

    const created = await Promise.all(Array.from({ length: 6 }, () => createAntigravitySnapshotDirectory()));
    const sharedSweep = created[0]!.sweepCompleted;
    for (const item of created) assert.equal(item.sweepCompleted, sharedSweep);
    await sharedSweep;
    await Promise.all(created.map(item => item.cleanup()));
});

test("禁用开关统一拦截启动与建库扫描，保留旧死项且正常清理本次目录，开启后按保护规则回收", { timeout: 15000 }, async context => {
    const fixture = await isolatedTmp(context);
    const deadWorker = spawnOwnerWorker(fixture, 1);
    const prevDisable = process.env.MEMORY_STORE_DISABLE_SNAPSHOT_SWEEP;
    const prevTestDisable = process.env.MEMORY_STORE_TEST_DISABLE_SNAPSHOT_SWEEP;
    try {
        const { dirs: [deadStale] } = await deadWorker.ready;
        await deadWorker.kill();
        await patchOwner(deadStale!, { createdAtMs: Date.now() - 10 * 60 * 1000 });

        process.env.MEMORY_STORE_DISABLE_SNAPSHOT_SWEEP = "1";
        delete process.env.MEMORY_STORE_TEST_DISABLE_SNAPSHOT_SWEEP;
        const createdWhileDisabled = await createAntigravitySnapshotDirectory();
        await createdWhileDisabled.sweepCompleted;
        assert.ok((await fs.lstat(deadStale!)).isDirectory());
        assert.ok((await fs.lstat(createdWhileDisabled.directory)).isDirectory());
        await createdWhileDisabled.cleanup();
        await assert.rejects(fs.access(createdWhileDisabled.directory), { code: "ENOENT" });
        assert.ok((await fs.lstat(deadStale!)).isDirectory());

        delete process.env.MEMORY_STORE_DISABLE_SNAPSHOT_SWEEP;
        process.env.MEMORY_STORE_TEST_DISABLE_SNAPSHOT_SWEEP = "1";
        const createdWhileTestDisabled = await createAntigravitySnapshotDirectory();
        await createdWhileTestDisabled.sweepCompleted;
        assert.ok((await fs.lstat(deadStale!)).isDirectory());
        await createdWhileTestDisabled.cleanup();
        await assert.rejects(fs.access(createdWhileTestDisabled.directory), { code: "ENOENT" });
        assert.ok((await fs.lstat(deadStale!)).isDirectory());

        delete process.env.MEMORY_STORE_TEST_DISABLE_SNAPSHOT_SWEEP;
        const createdWhileEnabled = await createAntigravitySnapshotDirectory();
        await createdWhileEnabled.sweepCompleted;
        await assert.rejects(fs.access(deadStale!), { code: "ENOENT" });
        await createdWhileEnabled.cleanup();
        await assert.rejects(fs.access(createdWhileEnabled.directory), { code: "ENOENT" });
    } finally {
        await deadWorker.kill();
        if (prevDisable === undefined) delete process.env.MEMORY_STORE_DISABLE_SNAPSHOT_SWEEP;
        else process.env.MEMORY_STORE_DISABLE_SNAPSHOT_SWEEP = prevDisable;
        if (prevTestDisable === undefined) delete process.env.MEMORY_STORE_TEST_DISABLE_SNAPSHOT_SWEEP;
        else process.env.MEMORY_STORE_TEST_DISABLE_SNAPSHOT_SWEEP = prevTestDisable;
    }
});
