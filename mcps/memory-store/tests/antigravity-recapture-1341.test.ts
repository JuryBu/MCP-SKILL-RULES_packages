import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import type { CorpusConversation } from "../src/conversation-corpus-types.js";

const root = await fs.mkdtemp(path.join(os.tmpdir(), "ms-agy-recapture-1341-"));
const gui = path.join(root, "gui");
process.env.MEMORY_STORE_DATA_ROOT = path.join(root, "private");
process.env.MEMORY_STORE_ANTIGRAVITY_ROOT = gui;
process.env.MEMORY_STORE_ANTIGRAVITY_CLI_ROOT = path.join(root, "cli");
delete process.env.MEMORY_STORE_ANTIGRAVITY_PB_ACTIVE_ROOT;
delete process.env.MEMORY_STORE_ANTIGRAVITY_PB_IMPLICIT_ROOT;

const { discoverDirectLocalCandidate, loadAntigravityLocalConversation } = await import("../src/antigravity-local-history.js");
const { readAntigravityRecent } = await import("../src/antigravity-recent.js");
const { RecentLog } = await import("../src/antigravity-recent-file.js");
const { createBinaryHostReader } = await import("../src/conversation-host-binary.js");

after(async () => {
    assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir()));
    assert.match(path.basename(root), /^ms-agy-recapture-1341-/u);
    await fs.rm(root, { recursive: true, force: true });
});

const target = (id: string): CorpusConversation => ({ id, source: "antigravity", title: "synthetic", workspace: "" });
const row = (step_index: number, type: string, content: string, extra?: object) =>
    JSON.stringify({ step_index, type, content, created_at: "2026-12-27T00:00:00.000Z", status: "DONE", ...extra }) + "\n";
const turn = (index: number, pad = "") => row(index * 2, "USER_INPUT", `问${index}${pad}`)
    + row(index * 2 + 1, "PLANNER_RESPONSE", `答${index}`);

async function setupLogs(id: string, fullContent: string, compactContent = fullContent) {
    const logDir = path.join(gui, "brain", id, ".system_generated", "logs");
    const convDir = path.join(gui, "conversations");
    await fs.mkdir(logDir, { recursive: true });
    await fs.mkdir(convDir, { recursive: true });
    const full = path.join(logDir, "transcript_full.jsonl");
    const compact = path.join(logDir, "transcript.jsonl");
    await fs.writeFile(full, fullContent);
    await fs.writeFile(compact, compactContent);
    return { full, compact, convDir };
}

async function discover(id: string) {
    const candidate = await discoverDirectLocalCandidate(id, {});
    assert.ok(candidate);
    return candidate;
}

test("JSONL 触发 GrowthBeforeCapture 重取时允许伴随 DB/WAL 或 PB 变化，跳合并并显式标 LOG_ONLY/partial", async context => {
    for (const scenario of ["wal-grows", "wal-appears", "wal-checkpoints-to-zero", "db-updates", "pb-updates"] as const) {
        const id = `companion-${scenario}`;
        const { full, compact, convDir } = await setupLogs(id, turn(0) + turn(1));
        const db = path.join(convDir, `${id}.db`);
        const wal = `${db}-wal`;
        const pb = path.join(convDir, `${id}.pb`);
        if (scenario === "pb-updates") {
            await fs.writeFile(pb, "pb-v1");
        } else {
            await fs.writeFile(db, "sqlite-v1");
            if (scenario === "wal-grows" || scenario === "wal-checkpoints-to-zero") {
                await fs.writeFile(wal, "wal-frame-1");
            }
        }

        const origin = await discover(id);
        let mergedCalls = 0;
        let injected = false;
        const origWitness = RecentLog.prototype.witness;
        const mock = context.mock.method(RecentLog.prototype, "witness", async function (this: InstanceType<typeof RecentLog>, required: boolean) {
            if (!injected && this.file.path === compact) {
                injected = true;
                await fs.appendFile(full, turn(2));
                await fs.appendFile(compact, turn(2));
                if (scenario === "wal-grows") await fs.appendFile(wal, "wal-frame-2");
                else if (scenario === "wal-appears") await fs.writeFile(wal, "wal-frame-new");
                else if (scenario === "wal-checkpoints-to-zero") await fs.truncate(wal, 0);
                else if (scenario === "db-updates") await fs.appendFile(db, "-updated");
                else if (scenario === "pb-updates") await fs.appendFile(pb, "-updated");
            }
            return origWitness.call(this, required);
        });
        try {
            const snapshot = await readAntigravityRecent(origin, target(id), 2, {}, async () => {
                mergedCalls++;
                throw new Error("readMerged must be skipped when companion non-JSONL changed during recapture");
            });
            assert.equal(mergedCalls, 0, scenario);
            assert.equal(snapshot.timings?.recaptures, 1, scenario);
            assert.equal(snapshot.sourceComplete, false, scenario);
            assert.equal(snapshot.rangeComplete, false, scenario);
            assert.equal(snapshot.partial, true, scenario);
            assert.deepEqual(snapshot.rounds.map(r => r.userMessage), ["问1", "问2"], scenario);
            assert.ok(snapshot.warnings?.some(w => w.includes("ANTIGRAVITY_WINDOW_RECAPTURED")), scenario);
            assert.ok(snapshot.warnings?.some(w => w.includes("ANTIGRAVITY_WINDOW_LOG_ONLY")), scenario);
            const expectedKind = scenario === "pb-updates" ? "pb" : "db";
            assert.ok(snapshot.logWindow?.unmergedSources?.includes(expectedKind), `${scenario}: ${JSON.stringify(snapshot.logWindow)}`);
        } finally {
            mock.mock.restore();
        }
    }
});

test("跨两次重取伴随来源先出现后消失并回到原值时，变化标记累积不清零且保留种类并集与 LOG_ONLY", async context => {
    const id = "two-recapture-roundtrip";
    const { full, compact, convDir } = await setupLogs(id, turn(0) + turn(1));
    const pb = path.join(convDir, `${id}.pb`);
    const origin = await discover(id);
    assert.equal(origin.files.some(file => file.kind !== "jsonl"), false);

    let step = 0;
    let mergedCalls = 0;
    const origWitness = RecentLog.prototype.witness;
    const mock = context.mock.method(RecentLog.prototype, "witness", async function (this: InstanceType<typeof RecentLog>, required: boolean) {
        if (this.file.path === compact && step < 2) {
            step++;
            if (step === 1) {
                await fs.appendFile(full, turn(2));
                await fs.appendFile(compact, turn(2));
                await fs.writeFile(pb, "transient-pb-snapshot");
            } else {
                await fs.appendFile(full, turn(3));
                await fs.appendFile(compact, turn(3));
                await fs.rm(pb, { force: true });
            }
        }
        return origWitness.call(this, required);
    });
    try {
        const snapshot = await readAntigravityRecent(origin, target(id), 2, {}, async () => {
            mergedCalls++;
            throw new Error("readMerged must remain skipped even if companion reverted");
        });
        assert.equal(step, 2);
        assert.equal(mergedCalls, 0);
        assert.equal(snapshot.timings?.recaptures, 2);
        assert.equal(snapshot.sourceComplete, false);
        assert.equal(snapshot.rangeComplete, false);
        assert.equal(snapshot.partial, true);
        assert.deepEqual(snapshot.rounds.map(r => r.userMessage), ["问2", "问3"]);
        assert.ok(snapshot.warnings?.some(w => w.includes("ANTIGRAVITY_WINDOW_RECAPTURED")));
        assert.ok(snapshot.warnings?.some(w => w.includes("ANTIGRAVITY_WINDOW_LOG_ONLY")));
        assert.deepEqual(snapshot.logWindow?.unmergedSources, ["pb"]);
    } finally {
        mock.mock.restore();
    }
});

test("伴随 WAL 变化时绝不放宽日志同长改写、截断、换件、旧见证复核或镜像冲突保护", async context => {
    for (const mode of ["same-len-rewrite", "truncate", "replace-ino", "prior-witness-rewrite", "mirror-conflict"] as const) {
        const id = `guard-${mode}`;
        const initial = turn(0) + turn(1);
        const { full, compact, convDir } = await setupLogs(id, initial, initial);
        const db = path.join(convDir, `${id}.db`);
        const wal = `${db}-wal`;
        await fs.writeFile(db, "sqlite-v1");
        await fs.writeFile(wal, "wal-v1");

        const origin = await discover(id);
        let injected = false;
        const origWitness = RecentLog.prototype.witness;
        const mock = context.mock.method(RecentLog.prototype, "witness", async function (this: InstanceType<typeof RecentLog>, required: boolean) {
            if (!injected && this.file.path === compact) {
                injected = true;
                await fs.appendFile(wal, "wal-v2");
                if (mode === "same-len-rewrite") {
                    const mtime = new Date(Date.now() + 2000);
                    await fs.writeFile(full, initial.replace("问0", "改0"));
                    await fs.utimes(full, mtime, mtime);
                    await fs.appendFile(compact, turn(2));
                } else if (mode === "truncate") {
                    await fs.truncate(full, 16);
                    await fs.appendFile(compact, turn(2));
                } else if (mode === "replace-ino") {
                    await fs.rename(full, `${full}.old`);
                    await fs.writeFile(full, initial + turn(2));
                    await fs.appendFile(compact, turn(2));
                } else if (mode === "prior-witness-rewrite") {
                    await fs.writeFile(full, initial.replace("问0", "偷0") + turn(2));
                    await fs.writeFile(compact, initial.replace("问0", "偷0") + turn(2));
                } else if (mode === "mirror-conflict") {
                    await fs.appendFile(full, turn(2));
                    await fs.appendFile(compact, turn(2).replace("答2", "错2"));
                }
            }
            return origWitness.call(this, required);
        });
        try {
            const expectedPattern = mode === "mirror-conflict" ? /ANTIGRAVITY_WINDOW_CONFLICT/u : /ANTIGRAVITY_WINDOW_CHANGED/u;
            await assert.rejects(readAntigravityRecent(origin, target(id), 2), expectedPattern, mode);
            assert.equal(injected, true, mode);
        } finally {
            mock.mock.restore();
        }
    }
});

test("重取伴随变化分支仍严格遵守取消信号，且稳定 DB 独有最新完整轮次不被破坏", async context => {
    // 1. Abort during recapture
    const abortId = "recapture-abort";
    const { full, compact, convDir } = await setupLogs(abortId, turn(0) + turn(1));
    await fs.writeFile(path.join(convDir, `${abortId}.db`), "sqlite-v1");
    const abortOrigin = await discover(abortId);
    const controller = new AbortController();
    const origWitness = RecentLog.prototype.witness;
    const mock = context.mock.method(RecentLog.prototype, "witness", async function (this: InstanceType<typeof RecentLog>, required: boolean) {
        if (this.file.path === compact) {
            await fs.appendFile(full, turn(2));
            await fs.appendFile(compact, turn(2));
            await fs.writeFile(path.join(convDir, `${abortId}.db-wal`), "wal-new");
            controller.abort();
        }
        return origWitness.call(this, required);
    });
    try {
        await assert.rejects(readAntigravityRecent(abortOrigin, target(abortId), 2, { signal: controller.signal }), { name: "AbortError" });
    } finally {
        mock.mock.restore();
    }

    // 2. Stable DB with exclusive latest complete round still merges cleanly (sourceComplete=true)
    const stableId = "stable-db-preserved";
    await setupLogs(stableId, turn(0) + turn(1));
    const { DatabaseSync } = await import("node:sqlite");
    const database = new DatabaseSync(path.join(gui, "conversations", `${stableId}.db`));
    try {
        database.exec("CREATE TABLE steps(idx INTEGER PRIMARY KEY, step_type INTEGER, step_format INTEGER, step_payload BLOB); CREATE TABLE trajectory_meta(trajectory_id TEXT,cascade_id TEXT)");
        database.prepare("INSERT INTO trajectory_meta VALUES(?,?)").run("source", stableId);
        const put = database.prepare("INSERT INTO steps VALUES(?,?,0,?)");
        for (const [index, content] of ["q0", "a0", "q1", "a1", "db-only-q", "db-only-a"].entries()) {
            const bytes = Buffer.from(content);
            const body = Buffer.concat([Buffer.from([index % 2 ? 0xa2 : 0x9a, 1, bytes.length + 2, 10, bytes.length]), bytes]);
            put.run(index, index % 2 ? 1 : 14, body);
        }
    } finally {
        database.close();
    }
    const stableSnapshot = await createBinaryHostReader("antigravity", {}).read(target(stableId), { lastRounds: 1 }, {});
    assert.equal(stableSnapshot.sourceComplete, true);
    assert.equal(stableSnapshot.partial, false);
    assert.equal(stableSnapshot.rounds.at(-1)!.userMessage, "db-only-q");
    assert.equal(stableSnapshot.rounds.at(-1)!.aiResponses[0]!.response, "db-only-a");

    // 3. Strict full projection (loadAntigravityLocalConversation) is NEVER relaxed on live JSONL growth or companion DB/WAL change
    const strictId = "strict-full-unrelaxed";
    const { full: strictFull, convDir: strictConvDir } = await setupLogs(strictId, turn(0, "p".repeat(128 * 1024)) + turn(1));
    await fs.writeFile(path.join(strictConvDir, `${strictId}.db`), "sqlite-v1");
    const streams = await import("node:fs");
    const origReadStream = streams.default.createReadStream;
    let strictMutated = false;
    const streamMock = context.mock.method(streams.default, "createReadStream", (...args: Parameters<typeof origReadStream>) => {
        if (!strictMutated && String(args[0]) === strictFull) {
            strictMutated = true;
            streams.default.appendFileSync(strictFull, turn(2));
            streams.default.writeFileSync(path.join(strictConvDir, `${strictId}.db-wal`), "wal-during-full");
        }
        return origReadStream(...args);
    });
    try {
        await assert.rejects(
            loadAntigravityLocalConversation(strictId),
            /Antigravity (?:JSONL grew|local source set changed) during projection/u,
        );
        assert.equal(strictMutated, true);
    } finally {
        streamMock.mock.restore();
    }
});
