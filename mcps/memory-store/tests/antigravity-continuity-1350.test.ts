import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { after } from "node:test";
import type { CorpusConversation } from "../src/conversation-corpus-types.js";

const root = await fs.mkdtemp(path.join(os.tmpdir(), "ms-agy-continuity-1350-"));
const gui = path.join(root, "gui");
process.env.MEMORY_STORE_DATA_ROOT = path.join(root, "private");
process.env.MEMORY_STORE_ANTIGRAVITY_ROOT = gui;
process.env.MEMORY_STORE_ANTIGRAVITY_CLI_ROOT = path.join(root, "cli");
delete process.env.MEMORY_STORE_ANTIGRAVITY_PB_ACTIVE_ROOT;
delete process.env.MEMORY_STORE_ANTIGRAVITY_PB_IMPLICIT_ROOT;

const { discoverDirectLocalCandidate, loadAntigravityLocalConversation } = await import("../src/antigravity-local-history.js");
const { AntigravityWindowConflictError, readAntigravityRecent } = await import("../src/antigravity-recent.js");
const { createBinaryHostReader } = await import("../src/conversation-host-binary.js");

after(async () => {
    assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir()));
    assert.match(path.basename(root), /^ms-agy-continuity-1350-/u);
    await fs.rm(root, { recursive: true, force: true });
});

const target = (conversationId: string): CorpusConversation => ({ id: conversationId, source: "antigravity", title: "synthetic", workspace: "" });
const row = (stepIndex: number, stepType: string, content: string, extra?: object) =>
    JSON.stringify({ step_index: stepIndex, type: stepType, content, created_at: "2026-12-29T12:00:00.000Z", status: "DONE", ...extra }) + "\n";
const turn = (stepStart: number, label: string, padding = "") =>
    row(stepStart, "USER_INPUT", `问-${label}${padding}`) + row(stepStart + 1, "PLANNER_RESPONSE", `答-${label}`);

async function writeLogs(conversationId: string, primary: string, mirror?: string) {
    const logDir = path.join(gui, "brain", conversationId, ".system_generated", "logs");
    await fs.mkdir(logDir, { recursive: true });
    const fullPath = path.join(logDir, "transcript_full.jsonl");
    await fs.writeFile(fullPath, primary);
    const compactPath = path.join(logDir, "transcript.jsonl");
    if (mirror !== undefined) await fs.writeFile(compactPath, mirror);
    return { fullPath, compactPath };
}

async function discover(conversationId: string) {
    const found = await discoverDirectLocalCandidate(conversationId, {});
    assert.ok(found);
    return found;
}

function createSyntheticSqlite(dbPath: string, conversationId: string, pairs: Array<[string, string]>) {
    const database = new DatabaseSync(dbPath);
    try {
        database.exec("CREATE TABLE steps(idx INTEGER PRIMARY KEY, step_type INTEGER, step_format INTEGER, step_payload BLOB); CREATE TABLE trajectory_meta(trajectory_id TEXT,cascade_id TEXT)");
        database.prepare("INSERT INTO trajectory_meta VALUES(?,?)").run("source", conversationId);
        const insertStep = database.prepare("INSERT INTO steps VALUES(?,?,0,?)");
        let stepCursor = 0;
        for (const [question, answer] of pairs) {
            for (const [offset, text] of [[0, question], [1, answer]] as const) {
                const bytes = Buffer.from(text);
                const payload = Buffer.concat([Buffer.from([offset ? 0xa2 : 0x9a, 1, bytes.length + 2, 10, bytes.length]), bytes]);
                insertStep.run(stepCursor++, offset ? 1 : 14, payload);
            }
        }
    } finally {
        database.close();
    }
}

test("步号回跳(17920→17912)不跨冲突拼接、排除重叠步号、仅保留可证连续尾段且不泄路径私文", async () => {
    const conversationId = "rollback-safe-tail";
    const secret = "PRIVATE_SECRET_NEVER_LEAK_1350";
    let body = "";
    body += row(17918, "USER_INPUT", `早期-${secret}`);
    body += row(17919, "PLANNER_RESPONSE", "早期答");
    body += row(17920, "USER_INPUT", "回跳前一步");
    for (let step = 17912; step <= 17920; step++) {
        body += row(step, step % 2 === 0 ? "USER_INPUT" : "PLANNER_RESPONSE", `重叠-${step}-${secret}`);
    }
    body += row(17921, "PLANNER_RESPONSE", "残余回复不应成轮");
    body += turn(17922, "安全A");
    body += turn(17924, "安全B");
    await writeLogs(conversationId, body);

    const snapshot = await readAntigravityRecent(await discover(conversationId), target(conversationId), 10);
    assert.equal(snapshot.partial, true);
    assert.equal(snapshot.rangeComplete, false);
    assert.equal(snapshot.sourceComplete, false);
    assert.deepEqual(snapshot.rounds.map(round => round.userMessage), ["问-安全A", "问-安全B"]);
    assert.deepEqual(snapshot.rounds.map(round => round.aiResponses[0]!.response), ["答-安全A", "答-安全B"]);
    assert.equal(snapshot.logWindow?.startStep, 17922);
    assert.equal(snapshot.logWindow?.endStep, 17925);
    assert.equal(snapshot.logWindow?.hasEarlierSteps, false);
    assert.equal(snapshot.logWindow?.earlierAnchor, undefined);
    assert.equal(snapshot.logWindow?.earlierUnavailableReason, "step_conflict");
    assert.equal(snapshot.logWindow?.conflict?.kind, "step-rollback");
    assert.equal(snapshot.logWindow?.conflict?.olderStep, 17920);
    assert.equal(snapshot.logWindow?.conflict?.newerStep, 17912);
    assert.equal(snapshot.logWindow?.conflict?.expectedOlderStep, 17911);
    assert.equal(snapshot.logWindow?.conflict?.contiguousTailStartStep, 17922);
    assert.equal(snapshot.logWindow?.conflict?.contiguousTailEndStep, 17925);
    assert.equal(snapshot.logWindow?.conflict?.contiguousTailRounds, 2);

    const joinedWarnings = (snapshot.warnings || []).join("\n");
    assert.match(joinedWarnings, /17920.*17912/u);
    assert.equal(joinedWarnings.includes(secret), false);
    assert.equal(joinedWarnings.includes(root), false);
    assert.equal(joinedWarnings.includes("transcript_full.jsonl"), false);
});

test("无安全尾段冲突抛结构化可读错误：含步号与真实下一步、绝不泄路径私文、超限不乱荐全量", async () => {
    const conversationId = "rollback-no-safe-tail";
    const secret = "TOP_SECRET_TEXT_9981";
    const log = turn(0, secret) + row(2, "USER_INPUT", "重复前") + row(3, "PLANNER_RESPONSE", "答")
        + row(2, "USER_INPUT", "完全重叠") + row(3, "PLANNER_RESPONSE", "完全重叠答");
    await writeLogs(conversationId, log);

    await assert.rejects(
        readAntigravityRecent(await discover(conversationId), target(conversationId), 2),
        error => {
            assert.ok(error instanceof AntigravityWindowConflictError);
            assert.equal(error.conflict.kind, "step-rollback");
            assert.equal(error.conflict.olderStep, 3);
            assert.equal(error.conflict.newerStep, 2);
            assert.equal(error.conflict.expectedOlderStep, 1);
            assert.equal(error.conflict.hasFullFallbackSource, false);
            assert.match(error.message, /ANTIGRAVITY_WINDOW_CONFLICT:.*3.*2/u);
            assert.match(error.message, /没有其他可合并的完整历史来源/u);
            assert.equal(error.message.includes(secret), false);
            assert.equal(error.message.includes(root), false);
            return true;
        },
    );

    const reader = createBinaryHostReader("antigravity", {});
    await assert.rejects(
        reader.read(target(conversationId), { lastRounds: 2 }, {}),
        error => error instanceof AntigravityWindowConflictError && error.conflict.kind === "step-rollback",
    );

    const mixedConflictId = "rollback-mixed-with-db";
    await writeLogs(mixedConflictId, log);
    await fs.mkdir(path.join(gui, "conversations"), { recursive: true });
    createSyntheticSqlite(path.join(gui, "conversations", `${mixedConflictId}.db`), mixedConflictId, [["q0", "a0"], ["q1", "a1"]]);
    const fullMixed = await loadAntigravityLocalConversation(mixedConflictId);
    assert.ok(fullMixed);
    assert.equal(fullMixed.sourceComplete, false);
    assert.equal(fullMixed.partial, true);
    assert.ok(fullMixed.sourceDiagnostics.some(diagnostic => diagnostic.code === "ANTIGRAVITY_JSONL_STEP_CONFLICT"));
    await assert.rejects(
        reader.read(target(mixedConflictId), { lastRounds: 2 }, {}),
        error => error instanceof AntigravityWindowConflictError && error.conflict.kind === "step-rollback",
    );

    const overBudgetId = "conflict-over-budget";
    await writeLogs(overBudgetId, turn(0, "pad", "x".repeat(4096)) + row(5, "PLANNER_RESPONSE", "被劈断"));
    await assert.rejects(
        readAntigravityRecent(await discover(overBudgetId), target(overBudgetId), 1, { maxBytes: 2048 }),
        error => {
            assert.ok(error instanceof AntigravityWindowConflictError);
            assert.equal(error.conflict.fullSourceWithinBudget, false);
            assert.match(error.message, /超过 128 MiB 完整读取上限/u);
            return true;
        },
    );
});

test("earlierAnchor 多页往前翻页：零缺失、零重复、含未闭合历史轮次与双日志配对、零路径零私文、到头停止", async () => {
    const conversationId = "multi-page-paired";
    const body = "\ufeff\n"
        + turn(0, "R0")
        + turn(2, "R1")
        + row(4, "USER_INPUT", "问-被打断R2")
        + row(5, "GENERIC", "中断前工具输出")
        + turn(6, "R3")
        + turn(8, "R4")
        + turn(10, "R5");
    await writeLogs(conversationId, body, body);

    const reader = createBinaryHostReader("antigravity", {});
    const page1 = await readAntigravityRecent(await discover(conversationId), target(conversationId), 2);
    assert.deepEqual(page1.rounds.map(round => round.userMessage), ["问-R4", "问-R5"]);
    assert.equal(page1.logWindow?.startStep, 8);
    assert.equal(page1.logWindow?.endStep, 11);
    assert.equal(page1.logWindow?.paired, true);
    assert.equal(page1.logWindow?.hasEarlierSteps, true);
    assert.ok(page1.logWindow?.earlierAnchor);

    const serializedAnchor = JSON.stringify(page1.logWindow!.earlierAnchor);
    assert.equal(serializedAnchor.includes(root), false);
    assert.equal(serializedAnchor.includes("transcript"), false);
    assert.equal(serializedAnchor.includes("问-R"), false);

    const page2 = await reader.read(target(conversationId), { lastRounds: 2, earlierAnchor: page1.logWindow!.earlierAnchor }, {});
    assert.equal(page2.sourceComplete, false);
    assert.equal(page2.roundNumbering, "relative");
    assert.deepEqual(page2.rounds.map(round => round.userMessage), ["问-被打断R2", "问-R3"]);
    assert.equal(page2.logWindow?.startStep, 4);
    assert.equal(page2.logWindow?.endStep, 7);
    assert.equal(page2.logWindow?.paired, true);
    assert.equal(page2.logWindow?.hasEarlierSteps, true);
    assert.ok(page2.logWindow?.earlierAnchor);
    assert.notEqual(page2.revision, page1.revision);

    const page1Three = await readAntigravityRecent(await discover(conversationId), target(conversationId), 3);
    const page2EndingWithOpen = await reader.read(target(conversationId), { lastRounds: 2, earlierAnchor: page1Three.logWindow!.earlierAnchor }, {});
    assert.deepEqual(page2EndingWithOpen.rounds.map(round => round.userMessage), ["问-R1", "问-被打断R2"]);
    assert.equal(page2EndingWithOpen.logWindow?.endStep, 5);

    const page3 = await reader.read(target(conversationId), { lastRounds: 3, earlierAnchor: page2.logWindow!.earlierAnchor }, {});
    assert.deepEqual(page3.rounds.map(round => round.userMessage), ["问-R0", "问-R1"]);
    assert.equal(page3.logWindow?.startStep, 0);
    assert.equal(page3.logWindow?.endStep, 3);
    assert.equal(page3.logWindow?.hasEarlierSteps, false);
    assert.equal(page3.logWindow?.earlierAnchor, undefined);
    assert.equal(page3.logWindow?.earlierUnavailableReason, "at_start");

    const allUsers = [...page3.rounds, ...page2.rounds, ...page1.rounds].map(round => round.userMessage);
    assert.deepEqual(allUsers, ["问-R0", "问-R1", "问-被打断R2", "问-R3", "问-R4", "问-R5"]);

    for (const [shortId, mirrorPrefix] of [["mirror-zero-offset", ""], ["mirror-leading-bom", "\ufeff\n"]] as const) {
        const primaryBody = turn(0, "S0") + turn(2, "S1") + turn(4, "S2");
        const shortMirror = mirrorPrefix + turn(4, "S2");
        await writeLogs(shortId, primaryBody, shortMirror);
        const firstShort = await readAntigravityRecent(await discover(shortId), target(shortId), 1);
        assert.equal(firstShort.logWindow?.hasEarlierSteps, true);
        if (mirrorPrefix === "") {
            assert.equal(firstShort.logWindow?.earlierAnchor?.mirror?.endOffset, undefined);
        }
        const secondShort = await reader.read(target(shortId), { lastRounds: 1, earlierAnchor: firstShort.logWindow!.earlierAnchor }, {});
        assert.deepEqual(secondShort.rounds.map(round => round.userMessage), ["问-S1"]);
        assert.equal(secondShort.logWindow?.paired, false);
        assert.ok(secondShort.warnings?.some(warning => warning.includes("ANTIGRAVITY_WINDOW_UNPAIRED")));
    }
});

test("earlierAnchor 翻页遇到历史步号冲突：保安全段不跨过，边界即冲突直接拒收", async () => {
    const conversationId = "paged-conflict";
    const body = turn(0, "Old") + turn(4, "Mid1") + turn(6, "Mid2") + turn(8, "Latest");
    await writeLogs(conversationId, body);
    const reader = createBinaryHostReader("antigravity", {});

    const firstPage = await readAntigravityRecent(await discover(conversationId), target(conversationId), 1);
    assert.deepEqual(firstPage.rounds.map(round => round.userMessage), ["问-Latest"]);
    assert.equal(firstPage.logWindow?.hasEarlierSteps, true);

    const secondPage = await reader.read(target(conversationId), { lastRounds: 3, earlierAnchor: firstPage.logWindow!.earlierAnchor }, {});
    assert.deepEqual(secondPage.rounds.map(round => round.userMessage), ["问-Mid1", "问-Mid2"]);
    assert.equal(secondPage.partial, true);
    assert.equal(secondPage.rangeComplete, false);
    assert.equal(secondPage.logWindow?.hasEarlierSteps, false);
    assert.equal(secondPage.logWindow?.earlierAnchor, undefined);
    assert.equal(secondPage.logWindow?.earlierUnavailableReason, "step_conflict");
    assert.equal(secondPage.logWindow?.conflict?.kind, "step-gap");
    assert.equal(secondPage.logWindow?.conflict?.olderStep, 1);
    assert.equal(secondPage.logWindow?.conflict?.newerStep, 4);

    const edgeConversationId = "paged-edge-conflict";
    await writeLogs(edgeConversationId, turn(0, "A") + turn(4, "B") + turn(6, "C"));
    const edgePage1 = await readAntigravityRecent(await discover(edgeConversationId), target(edgeConversationId), 1);
    assert.equal(edgePage1.partial, false);
    assert.equal(edgePage1.logWindow?.conflict, undefined);
    assert.equal(edgePage1.logWindow?.hasEarlierSteps, true);
    const edgePage2 = await reader.read(target(edgeConversationId), { lastRounds: 1, earlierAnchor: edgePage1.logWindow!.earlierAnchor }, {});
    assert.equal(edgePage2.logWindow?.hasEarlierSteps, false);
    assert.equal(edgePage2.logWindow?.earlierUnavailableReason, "step_conflict");
    assert.equal(edgePage2.logWindow?.conflict?.contiguousTailStartStep, 4);
    assert.equal(edgePage2.logWindow?.earlierAnchor, undefined);

    const exactBoundaryId = "paged-exact-boundary-conflict";
    await writeLogs(exactBoundaryId, turn(0, "Head") + turn(6, "Mid") + turn(8, "Tail"));
    const boundaryPage1 = await readAntigravityRecent(await discover(exactBoundaryId), target(exactBoundaryId), 1);
    const boundaryPage2 = await reader.read(target(exactBoundaryId), { lastRounds: 1, earlierAnchor: boundaryPage1.logWindow!.earlierAnchor }, {});
    assert.deepEqual(boundaryPage2.rounds.map(round => round.userMessage), ["问-Mid"]);
    assert.equal(boundaryPage2.logWindow?.hasEarlierSteps, false);
    assert.equal(boundaryPage2.logWindow?.earlierUnavailableReason, "step_conflict");

    const mismatchedBoundaryAnchor = {
        ...boundaryPage1.logWindow!.earlierAnchor!,
        beforeStep: boundaryPage1.logWindow!.earlierAnchor!.beforeStep + 2,
    };
    await assert.rejects(
        reader.read(target(exactBoundaryId), { lastRounds: 1, earlierAnchor: mismatchedBoundaryAnchor }, {}),
        error => error instanceof AntigravityWindowConflictError
            && error.conflict.kind === "step-gap"
            && error.conflict.olderStep === 7
            && error.conflict.newerStep === 10
            && error.conflict.expectedOlderStep === 9,
    );
});

test("earlierAnchor 严格 fail-closed：改写增大、只改镜像、截断、替换、同长改写、跨对话、取消与超时均拒收且不回退全量", async () => {
    const reader = createBinaryHostReader("antigravity", {});
    const baseBody = turn(0, "P0", "a".repeat(2048)) + turn(2, "P1") + turn(4, "P2") + turn(6, "P3");

    const crossId = "anchor-cross-a";
    const otherId = "anchor-cross-b";
    await writeLogs(crossId, baseBody, baseBody);
    await writeLogs(otherId, baseBody, baseBody);
    const crossPage1 = await readAntigravityRecent(await discover(crossId), target(crossId), 1);
    await assert.rejects(
        reader.read(target(otherId), { lastRounds: 1, earlierAnchor: crossPage1.logWindow!.earlierAnchor }, {}),
        /ANTIGRAVITY_ANCHOR_INVALID/u,
    );

    const rewriteGrowId = "anchor-rewrite-grow";
    const rewriteFiles = await writeLogs(rewriteGrowId, baseBody, baseBody);
    const rewritePage1 = await readAntigravityRecent(await discover(rewriteGrowId), target(rewriteGrowId), 1);
    assert.ok(rewritePage1.logWindow?.earlierAnchor?.primary.prefixSha256);
    await fs.writeFile(rewriteFiles.fullPath, baseBody.replace("问-P0", "篡-P0") + turn(8, "P4"));
    await assert.rejects(
        reader.read(target(rewriteGrowId), { lastRounds: 1, earlierAnchor: rewritePage1.logWindow!.earlierAnchor }, {}),
        /ANTIGRAVITY_ANCHOR_INVALID/u,
    );

    for (const mode of ["mirror-rewrite-grow", "mirror-truncate", "mirror-same-len", "mirror-deleted"] as const) {
        const mirrorId = `anchor-${mode}`;
        const files = await writeLogs(mirrorId, baseBody, baseBody);
        const mirrorPage1 = await readAntigravityRecent(await discover(mirrorId), target(mirrorId), 1);
        if (mode === "mirror-rewrite-grow") {
            await fs.writeFile(files.compactPath, baseBody.replace("问-P0", "坏-P0") + turn(8, "P4"));
        } else if (mode === "mirror-truncate") {
            await fs.truncate(files.compactPath, 32);
        } else if (mode === "mirror-same-len") {
            const future = new Date(Date.now() + 5000);
            await fs.writeFile(files.compactPath, baseBody.replace("问-P1", "坏-P1"));
            await fs.utimes(files.compactPath, future, future);
        } else {
            await fs.unlink(files.compactPath);
        }
        await assert.rejects(
            reader.read(target(mirrorId), { lastRounds: 1, earlierAnchor: mirrorPage1.logWindow!.earlierAnchor }, {}),
            /ANTIGRAVITY_ANCHOR_INVALID/u,
            mode,
        );
    }

    const coldBigId = "anchor-cold-big";
    const bigPad = "m".repeat(5 * 1024 * 1024);
    const bigBody = turn(0, "Big0", bigPad) + turn(2, "Big1") + turn(4, "Big2");
    const bigFiles = await writeLogs(coldBigId, bigBody);
    const oldTime = new Date(Date.now() - 10 * 60 * 1000);
    await fs.utimes(bigFiles.fullPath, oldTime, oldTime);
    const bigPage1 = await readAntigravityRecent(await discover(coldBigId), target(coldBigId), 1);
    assert.equal(bigPage1.logWindow?.earlierAnchor?.primary.prefixSha256, undefined);
    const bigPage2 = await reader.read(target(coldBigId), { lastRounds: 1, earlierAnchor: bigPage1.logWindow!.earlierAnchor }, {});
    assert.deepEqual(bigPage2.rounds.map(round => round.userMessage), ["问-Big1"]);
    await fs.appendFile(bigFiles.fullPath, turn(6, "Big3"));
    await assert.rejects(
        reader.read(target(coldBigId), { lastRounds: 1, earlierAnchor: bigPage1.logWindow!.earlierAnchor }, {}),
        /ANTIGRAVITY_ANCHOR_INVALID/u,
    );

    const noFallbackId = "anchor-no-db-fallback";
    const noFallbackFiles = await writeLogs(noFallbackId, baseBody);
    const noFallbackPage1 = await readAntigravityRecent(await discover(noFallbackId), target(noFallbackId), 1);
    await fs.mkdir(path.join(gui, "conversations"), { recursive: true });
    createSyntheticSqlite(path.join(gui, "conversations", `${noFallbackId}.db`), noFallbackId, [["q0", "a0"], ["q1", "a1"]]);
    await fs.unlink(noFallbackFiles.fullPath);
    await assert.rejects(
        reader.read(target(noFallbackId), { lastRounds: 1, earlierAnchor: noFallbackPage1.logWindow!.earlierAnchor }, {}),
        /ANTIGRAVITY_ANCHOR_INVALID/u,
    );

    const midRewriteId = "anchor-mid-same-len-same-stamp";
    const midBody = turn(0, "M0", "x".repeat(80 * 1024))
        + turn(2, "MID_MARKER_ORIG", "y".repeat(80 * 1024))
        + turn(4, "M2", "z".repeat(80 * 1024))
        + turn(6, "M3");
    const midFiles = await writeLogs(midRewriteId, midBody);
    const midPage1 = await readAntigravityRecent(await discover(midRewriteId), target(midRewriteId), 1);
    assert.ok(midPage1.logWindow?.earlierAnchor?.primary.prefixSha256);
    const midStatBefore = await fs.stat(midFiles.fullPath);
    const midTampered = midBody.replace("MID_MARKER_ORIG", "MID_MARKER_EDIT");
    assert.equal(Buffer.byteLength(midTampered), Buffer.byteLength(midBody));
    await fs.writeFile(midFiles.fullPath, midTampered);
    await fs.utimes(midFiles.fullPath, midStatBefore.atime, midStatBefore.mtime);
    await assert.rejects(
        reader.read(target(midRewriteId), { lastRounds: 1, earlierAnchor: midPage1.logWindow!.earlierAnchor }, {}),
        /ANTIGRAVITY_ANCHOR_INVALID/u,
    );

    let cancelCheckCount = 0;
    await assert.rejects(
        reader.read(target(crossId), { lastRounds: 1, earlierAnchor: crossPage1.logWindow!.earlierAnchor }, {
            isCancelled: () => ++cancelCheckCount >= 4,
        }),
        { name: "AbortError" },
    );

    await assert.rejects(
        reader.read(target(crossId), { lastRounds: 1, earlierAnchor: crossPage1.logWindow!.earlierAnchor }, { isCancelled: () => true }),
        { name: "AbortError" },
    );
    await assert.rejects(
        reader.read(target(crossId), { lastRounds: 1, earlierAnchor: crossPage1.logWindow!.earlierAnchor }, { deadlineAt: Date.now() - 1 }),
        /ANTIGRAVITY_LOCAL_DEADLINE/u,
    );
});

test("首读遇写入：稳定源优先合并；纯DB源同期限单次安全重取；严格全量/同前缀改写增大/仅镜像变动/取消绝不降格", async context => {
    const reader = createBinaryHostReader("antigravity", {});
    await fs.mkdir(path.join(gui, "conversations"), { recursive: true });

    const stableId = "stable-merged-first";
    await writeLogs(stableId, turn(0, "L0") + turn(2, "L1"));
    createSyntheticSqlite(path.join(gui, "conversations", `${stableId}.db`), stableId, [["L0", "A0"], ["L1", "A1"], ["DB最新问", "DB最新答"]]);
    const stable = await reader.read(target(stableId), { lastRounds: 1, retryAntigravityWal: true }, {});
    assert.equal(stable.sourceComplete, true);
    assert.equal(stable.roundNumbering, "absolute");
    assert.equal(stable.logWindow, undefined);
    assert.equal(stable.rounds.at(-1)!.userMessage, "DB最新问");

    const dbOnlyId = "db-only-live-refresh";
    const dbFile = path.join(gui, "conversations", `${dbOnlyId}.db`);
    createSyntheticSqlite(dbFile, dbOnlyId, [["首问", "首答"], ["次问", "次答"]]);
    const walFile = `${dbFile}-wal`;
    const streams = await import("node:fs");
    let injected = 0;
    const origReadStream = streams.default.createReadStream;
    const streamMock = context.mock.method(streams.default, "createReadStream", (...args: Parameters<typeof origReadStream>) => {
        if (String(args[0]) === dbFile && injected === 0) {
            injected++;
            streams.default.writeFileSync(walFile, "transient-wal");
        }
        return origReadStream(...args);
    });
    try {
        await assert.rejects(reader.read(target(dbOnlyId), undefined, {}), /changed/u);
        assert.equal(injected, 1);
        await fs.rm(walFile, { force: true });

        injected = 0;
        await assert.rejects(reader.read(target(dbOnlyId), { lastRounds: 1 }, {}), /changed/u);
        assert.equal(injected, 1);
        await fs.rm(walFile, { force: true });

        injected = 0;
        await assert.rejects(reader.read(target(dbOnlyId), { lastRounds: 1, retryAntigravityWal: true }, { isCancelled: () => injected > 0 }), { name: "AbortError" });
        assert.equal(injected, 1);
        await fs.rm(walFile, { force: true });

        injected = 0;
        const refreshed = await reader.read(target(dbOnlyId), { lastRounds: 1, retryAntigravityWal: true }, {});
        assert.equal(injected, 1);
        assert.equal(refreshed.timings?.sourceRefreshes, 1);
        assert.equal(refreshed.rounds.at(-1)!.userMessage, "次问");
        assert.ok(refreshed.warnings?.some(warning => warning.includes("ANTIGRAVITY_WINDOW_REFRESHED")));
    } finally {
        streamMock.mock.restore();
        await fs.rm(walFile, { force: true });
    }

    const coldRewriteId = "cold-big-rewrite-grow";
    const coldBig = turn(0, "Cold0", "k".repeat(5 * 1024 * 1024)) + turn(2, "Cold1");
    const coldFiles = await writeLogs(coldRewriteId, coldBig);
    const tenMinAgo = new Date(Date.now() - 10 * 60 * 1000);
    await fs.utimes(coldFiles.fullPath, tenMinAgo, tenMinAgo);
    let mutated = false;
    const origLstat = fs.lstat;
    const lstatMock = context.mock.method(fs, "lstat", async (...args: Parameters<typeof origLstat>) => {
        if (!mutated && String(args[0]) === coldFiles.fullPath) {
            mutated = true;
            await fs.writeFile(coldFiles.fullPath, coldBig.replace("问-Cold0", "篡-Cold0") + turn(4, "Cold2"));
        }
        return origLstat(...args);
    });
    try {
        await assert.rejects(
            reader.read(target(coldRewriteId), { lastRounds: 1, retryAntigravityWal: true }, {}),
            /ANTIGRAVITY_WINDOW_CHANGED/u,
        );
        assert.equal(mutated, true);
    } finally {
        lstatMock.mock.restore();
    }

    const mirrorOnlyChangeId = "first-read-mirror-only-change";
    const mirrorOnlyBody = turn(0, "MO0", "m".repeat(5 * 1024 * 1024)) + turn(2, "MO1");
    const mirrorOnlyFiles = await writeLogs(mirrorOnlyChangeId, mirrorOnlyBody, mirrorOnlyBody);
    await fs.utimes(mirrorOnlyFiles.fullPath, tenMinAgo, tenMinAgo);
    await fs.utimes(mirrorOnlyFiles.compactPath, tenMinAgo, tenMinAgo);
    let mirrorMutated = false;
    const mirrorMock = context.mock.method(fs, "lstat", async (...args: Parameters<typeof origLstat>) => {
        if (!mirrorMutated && String(args[0]) === mirrorOnlyFiles.compactPath) {
            mirrorMutated = true;
            await fs.writeFile(mirrorOnlyFiles.compactPath, mirrorOnlyBody.replace("问-MO0", "篡-MO0") + turn(4, "MO2"));
        }
        return origLstat(...args);
    });
    try {
        await assert.rejects(
            reader.read(target(mirrorOnlyChangeId), { lastRounds: 1, retryAntigravityWal: true }, {}),
            /ANTIGRAVITY_WINDOW_CHANGED/u,
        );
        assert.equal(mirrorMutated, true);
    } finally {
        mirrorMock.mock.restore();
    }

    const fullCheckId = "full-on-refactor-check";
    const boundaryMarker = "🚀跨块中文Boundary";
    const prefixPadLen = 256 * 1024 - 60;
    const fullBody = turn(0, "F0", "z".repeat(prefixPadLen) + boundaryMarker + "z".repeat(44 * 1024)) + turn(2, "F1") + turn(4, "F2");
    await writeLogs(fullCheckId, fullBody);
    const loaded = await loadAntigravityLocalConversation(fullCheckId);
    assert.ok(loaded);
    assert.equal(loaded.sourceComplete, true);
    assert.equal(loaded.rounds.length, 3);
    assert.equal(loaded.rounds[0]!.userMessage.includes(boundaryMarker), true);
    assert.equal(loaded.rounds[2]!.aiResponses[0]!.response, "答-F2");
});

test("前置非用户步骤翻页停点：24轮无更早用户轮收起at_start、25轮继续翻出第1轮、非0前缀标missing_prefix、跨64KiB块与余量未证绝不掐页", async () => {
    const reader = createBinaryHostReader("antigravity", {});
    const pad = "g".repeat(50 * 1024);
    const buildLeadingFixture = (startNonUserStep: number, userRounds: number, prefixPad = pad) => {
        let content = row(startNonUserStep, "SYSTEM_MESSAGE", "init-system")
            + row(startNonUserStep + 1, "GENERIC", "init-tool-" + prefixPad);
        let cursor = startNonUserStep + 2;
        for (let roundIdx = 0; roundIdx < userRounds; roundIdx++) {
            content += row(cursor++, "USER_INPUT", `问-L${roundIdx}`);
            content += row(cursor++, "GENERIC", pad);
            content += row(cursor++, "PLANNER_RESPONSE", `答-L${roundIdx}`);
        }
        return content;
    };

    const exact24Id = "leading-nonuser-24-at-start";
    const exact24Body = buildLeadingFixture(0, 24);
    await writeLogs(exact24Id, exact24Body);
    const page1Exact24 = await reader.read(target(exact24Id), { lastRounds: 12 }, {});
    assert.equal(page1Exact24.rounds.length, 12);
    assert.equal(page1Exact24.logWindow?.startStep, 38);
    assert.equal(page1Exact24.logWindow?.hasEarlierSteps, true);
    assert.ok(page1Exact24.logWindow?.earlierAnchor);
    const page2Exact24 = await reader.read(target(exact24Id), { lastRounds: 12, earlierAnchor: page1Exact24.logWindow!.earlierAnchor }, {});
    assert.equal(page2Exact24.rounds.length, 12);
    assert.equal(page2Exact24.logWindow?.startStep, 2);
    assert.equal(page2Exact24.logWindow?.endStep, 37);
    assert.equal(page2Exact24.logWindow?.hasEarlierSteps, false);
    assert.equal(page2Exact24.logWindow?.earlierAnchor, undefined);
    assert.equal(page2Exact24.logWindow?.earlierUnavailableReason, "at_start");
    assert.equal(page2Exact24.rounds[0]!.userMessage, "问-L0");

    const exact25Id = "leading-nonuser-25-has-more";
    await writeLogs(exact25Id, buildLeadingFixture(0, 25));
    const page1Exact25 = await reader.read(target(exact25Id), { lastRounds: 12 }, {});
    const page2Exact25 = await reader.read(target(exact25Id), { lastRounds: 12, earlierAnchor: page1Exact25.logWindow!.earlierAnchor }, {});
    assert.equal(page2Exact25.rounds.length, 12);
    assert.equal(page2Exact25.rounds[0]!.userMessage, "问-L1");
    assert.equal(page2Exact25.logWindow?.hasEarlierSteps, true);
    assert.ok(page2Exact25.logWindow?.earlierAnchor);
    const page3Exact25 = await reader.read(target(exact25Id), { lastRounds: 12, earlierAnchor: page2Exact25.logWindow!.earlierAnchor }, {});
    assert.deepEqual(page3Exact25.rounds.map(round => round.userMessage), ["问-L0"]);
    assert.equal(page3Exact25.logWindow?.hasEarlierSteps, false);
    assert.equal(page3Exact25.logWindow?.earlierAnchor, undefined);
    assert.equal(page3Exact25.logWindow?.earlierUnavailableReason, "at_start");

    const missingPrefixId = "leading-nonuser-nonzero-missing-prefix";
    await writeLogs(missingPrefixId, buildLeadingFixture(5, 24));
    const page1Missing = await reader.read(target(missingPrefixId), { lastRounds: 12 }, {});
    const page2Missing = await reader.read(target(missingPrefixId), { lastRounds: 12, earlierAnchor: page1Missing.logWindow!.earlierAnchor }, {});
    assert.equal(page2Missing.rounds.length, 12);
    assert.equal(page2Missing.logWindow?.startStep, 7);
    assert.equal(page2Missing.logWindow?.hasEarlierSteps, false);
    assert.equal(page2Missing.logWindow?.earlierAnchor, undefined);
    assert.equal(page2Missing.logWindow?.earlierUnavailableReason, "missing_prefix");

    const crossBlockId = "leading-nonuser-cross-64k-block";
    const blockSpanPad = "b".repeat(66 * 1024);
    await writeLogs(crossBlockId, buildLeadingFixture(0, 24, blockSpanPad));
    const page1Cross = await reader.read(target(crossBlockId), { lastRounds: 12 }, {});
    const page2Cross = await reader.read(target(crossBlockId), { lastRounds: 12, earlierAnchor: page1Cross.logWindow!.earlierAnchor }, {});
    assert.equal(page2Cross.rounds.length, 12);
    assert.equal(page2Cross.logWindow?.hasEarlierSteps, false);
    assert.equal(page2Cross.logWindow?.earlierUnavailableReason, "at_start");

    const paired24Id = "leading-nonuser-24-paired-at-start";
    await writeLogs(paired24Id, exact24Body, exact24Body);
    const page1Paired = await reader.read(target(paired24Id), { lastRounds: 12 }, {});
    const page2Paired = await reader.read(target(paired24Id), { lastRounds: 12, earlierAnchor: page1Paired.logWindow!.earlierAnchor }, {});
    assert.equal(page2Paired.rounds.length, 12);
    assert.equal(page2Paired.logWindow?.paired, true);
    assert.equal(page2Paired.logWindow?.hasEarlierSteps, false);
    assert.equal(page2Paired.logWindow?.earlierUnavailableReason, "at_start");

    const hugeStep0Id = "leading-nonuser-24-huge-step0-budget";
    const hugeStep0Body = row(0, "SYSTEM_MESSAGE", "s".repeat(70 * 1024))
        + row(1, "GENERIC", "init-tool-" + pad)
        + exact24Body.slice(exact24Body.indexOf("\n", exact24Body.indexOf("\n") + 1) + 1);
    await writeLogs(hugeStep0Id, hugeStep0Body);
    const hugePage1 = await readAntigravityRecent(await discover(hugeStep0Id), target(hugeStep0Id), 12);
    assert.equal(hugePage1.logWindow?.hasEarlierSteps, true);
    const tight24Page2 = await readAntigravityRecent(
        await discover(hugeStep0Id),
        target(hugeStep0Id),
        12,
        { maxRecords: 37, maxLineBytes: 60 * 1024 },
        undefined,
        { earlierAnchor: hugePage1.logWindow!.earlierAnchor },
    );
    assert.equal(tight24Page2.rounds.length, 12);
    assert.equal(tight24Page2.logWindow?.hasEarlierSteps, true);
    assert.equal(tight24Page2.logWindow?.earlierUnavailableReason, undefined);
    assert.ok(tight24Page2.logWindow?.earlierAnchor);
    await assert.rejects(
        readAntigravityRecent(
            await discover(hugeStep0Id),
            target(hugeStep0Id),
            12,
            {},
            undefined,
            { earlierAnchor: tight24Page2.logWindow!.earlierAnchor },
        ),
        /ANTIGRAVITY_WINDOW_BUDGET/u,
    );
    const lineBudgetPage2 = await readAntigravityRecent(
        await discover(hugeStep0Id),
        target(hugeStep0Id),
        12,
        { maxLineBytes: 60 * 1024 },
        undefined,
        { earlierAnchor: hugePage1.logWindow!.earlierAnchor },
    );
    assert.equal(lineBudgetPage2.rounds.length, 12);
    assert.equal(lineBudgetPage2.logWindow?.hasEarlierSteps, false);
    assert.equal(lineBudgetPage2.logWindow?.earlierUnavailableReason, "window_budget");

    const tight25Page2 = await readAntigravityRecent(
        await discover(exact25Id),
        target(exact25Id),
        12,
        { maxRecords: 37 },
        undefined,
        { earlierAnchor: page1Exact25.logWindow!.earlierAnchor },
    );
    assert.equal(tight25Page2.rounds.length, 12);
    assert.equal(tight25Page2.logWindow?.hasEarlierSteps, true);
    assert.ok(tight25Page2.logWindow?.earlierAnchor);
    const tight25Page3 = await reader.read(target(exact25Id), { lastRounds: 12, earlierAnchor: tight25Page2.logWindow!.earlierAnchor }, {});
    assert.deepEqual(tight25Page3.rounds.map(round => round.userMessage), ["问-L0"]);

    let baselineChecks = 0;
    const probeCountSnap = await readAntigravityRecent(
        await discover(crossBlockId),
        target(crossBlockId),
        12,
        { isCancelled: () => { baselineChecks++; return false; } },
        undefined,
        { earlierAnchor: page1Cross.logWindow!.earlierAnchor },
    );
    assert.equal(probeCountSnap.logWindow?.earlierUnavailableReason, "at_start");
    let cancelCheckCount = 0;
    await assert.rejects(
        readAntigravityRecent(
            await discover(crossBlockId),
            target(crossBlockId),
            12,
            { isCancelled: () => ++cancelCheckCount >= baselineChecks - 1 },
            undefined,
            { earlierAnchor: page1Cross.logWindow!.earlierAnchor },
        ),
        { name: "AbortError" },
    );

    const fewerValidId = "leading-nonuser-at-start-fewer-valid";
    let fewerBody = row(0, "SYSTEM_MESSAGE", "init-system")
        + row(1, "GENERIC", "init-tool-" + pad);
    let fewerStep = 2;
    for (let roundIdx = 0; roundIdx < 24; roundIdx++) {
        const userText = roundIdx === 5 ? "" : `问-F${roundIdx}`;
        fewerBody += row(fewerStep++, "USER_INPUT", userText);
        fewerBody += row(fewerStep++, "GENERIC", pad);
        fewerBody += row(fewerStep++, "PLANNER_RESPONSE", `答-F${roundIdx}`);
    }
    await writeLogs(fewerValidId, fewerBody);
    const fewerPage1 = await reader.read(target(fewerValidId), { lastRounds: 12 }, {});
    const fewerPage2 = await reader.read(target(fewerValidId), { lastRounds: 12, earlierAnchor: fewerPage1.logWindow!.earlierAnchor }, {});
    assert.equal(fewerPage2.rounds.length, 11);
    assert.equal(fewerPage2.logWindow?.earlierUnavailableReason, "at_start");
    assert.equal(fewerPage2.partial, false);
    assert.equal(fewerPage2.rangeComplete, true);
    assert.equal(fewerPage2.warnings?.some(warning => warning.includes("ANTIGRAVITY_WINDOW_PREFIX")), false);

    const leadingGapId = "leading-nonuser-gap-not-at-start";
    let gapBody = row(0, "SYSTEM_MESSAGE", "init-system") + row(2, "GENERIC", "gap-before-users-" + pad);
    let gapStep = 3;
    for (let roundIdx = 0; roundIdx < 24; roundIdx++) {
        gapBody += row(gapStep++, "USER_INPUT", `问-G${roundIdx}`);
        gapBody += row(gapStep++, "GENERIC", pad);
        gapBody += row(gapStep++, "PLANNER_RESPONSE", `答-G${roundIdx}`);
    }
    await writeLogs(leadingGapId, gapBody);
    const gapPage1 = await reader.read(target(leadingGapId), { lastRounds: 12 }, {});
    const gapPage2 = await reader.read(target(leadingGapId), { lastRounds: 12, earlierAnchor: gapPage1.logWindow!.earlierAnchor }, {});
    assert.notEqual(gapPage2.logWindow?.earlierUnavailableReason, "at_start");
    assert.equal(gapPage2.logWindow?.hasEarlierSteps, true);
    await assert.rejects(
        reader.read(target(leadingGapId), { lastRounds: 12, earlierAnchor: gapPage2.logWindow!.earlierAnchor }, {}),
        error => error instanceof AntigravityWindowConflictError && error.conflict.kind === "step-gap",
    );
});
