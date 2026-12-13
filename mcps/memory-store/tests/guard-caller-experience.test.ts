import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "guard-experience-"));
const originalEnvironment = { ...process.env };
process.env.MEMORY_STORE_DATA_ROOT = path.join(root, "isolated");
process.env.MEMORY_STORE_AUTO_RECORD = "0";
process.env.MEMORY_STORE_GUARD_EVIDENCE_CLI_MODE = "auto";
process.env.MEMORY_STORE_GUARD_EVIDENCE_TOTAL_CHARS = "80000";
process.env.MEMORY_STORE_GUARD_AGY_PROMPT_BUDGET = "24000";
const guard = await import("../src/tools/stage-guard.js");
const engine = await import("../src/guard-engine.js");
const { buildGuardEvidenceIndexes } = await import("../src/guard-evidence-index.js");
const store = await import("../src/guard-store.js");
const client = new Client({ name: "guard-test-client", version: "1" });
const server = new McpServer({ name: "guard-test", version: "1" });
const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
const task = path.join(root, "Task.md");
const image = path.join(root, "原图.png");
const review = path.join(root, "独立复核.json");
const log = path.join(root, "原始回执.txt");
const patch = path.join(root, "补交回执.txt");
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
const identity = { conversationId: "guard-test-caller", stageId: "Stage 1", dataChain: "codex", modelChain: "codex" };
const call = async (args: Record<string, unknown>) => {
    const result = await client.callTool({ name: "stage_guard", arguments: { ...identity, ...args } });
    assert.notEqual(result.isError, true, JSON.stringify(result.content));
    return (result.content as Array<{ text: string }>).map(item => item.text).join("\n");
};
const hash = (file: string) => crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
function snapshot() {
    return fs.readdirSync(root, { recursive: true, encoding: "utf8" }).sort().map(name => {
        const file = path.join(root, name);
        const stat = fs.statSync(file);
        return [name, stat.mtimeMs, stat.isFile() ? hash(file) : ""];
    });
}
let runs = 0;
let loads = 0;
let mockResponses = 0;
const success = () => engine.parseGuardResult("PASS\n已核对本次补件");
try {
    fs.writeFileSync(task, "# Task\n\n## Stage 1\n- [ ] 核对回执和图片。\n");
    fs.writeFileSync(image, png);
    fs.writeFileSync(log, "这是本次原始回执\n");
    fs.writeFileSync(patch, "这是第二份独立回执\n");
    fs.writeFileSync(review, JSON.stringify({ version: 1, reviewer: "独立审阅者", images: [
        { path: path.basename(image), sizeBytes: png.length, sha256: hash(image), scope: "整幅画面与左上角",
            observations: "画面为单色暗块，没有文字或工具栏。", limitations: "不能判断动态行为。" },
    ] }));
    guard.__testSetStageGuardConversationLoader(async () => { loads++; throw new Error("unexpected history read"); });
    guard.__testSetStageGuardCheckRunner(async (state, appeal, evidence, options) => {
        runs++;
        if (runs === 1) {
            assert.equal(options?.visualReview, undefined);
            return engine.runGuardCheck({ ...state, conversationId: "" }, appeal, evidence, options);
        }
        mockResponses++;
        assert.ok(options?.evidenceAssets?.some(item => item.path === log));
        assert.ok(options?.evidenceAssets?.some(item => item.path === image));
        assert.equal(options?.visualReview, review);
        if (mockResponses === 1) {
            return engine.parseGuardResult("EVIDENCE_INSUFFICIENT\n缺少两项\n- MISSING: 并发要看同一轮输出\n- MISSING: 翻阅要看原始前后对照");
        }
        assert.ok(options?.evidenceAssets?.some(item => item.path === patch));
        if (mockResponses === 2) {
            const replacement = Buffer.from(png);
            replacement[replacement.length - 16] ^= 1;
            fs.writeFileSync(image, replacement);
        }
        if (mockResponses === 3) {
            const sibling = { ...state, guardId: crypto.randomUUID(), childScopeId: "neighbor" };
            store.insertLockMark(task, sibling);
        }
        return success();
    });
    guard.registerStageGuard(server);
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    assert.match(await call({ action: "start", taskFiles: [task], startRound: 1 }), /已激活/u);
    const before = snapshot();
    const missing = path.join(root, "缺少.txt");
    const preview = await call({ action: "preflight", modelChain: "agy", evidenceAssets: [
        { path: image }, { path: missing }, { path: log, maxChars: 15 }, { path: log, maxChars: 15 },
    ] });
    for (const part of ["未调用模型", "缺少.txt", "单件超额", "visualReview", hash(image), "80000", "24000"]) assert.ok(preview.includes(part), preview);
    assert.match(preview, /全部 3 份/u);
    assert.deepEqual(snapshot(), before);
    assert.equal(runs + loads, 0);
    const initial = await call({ action: "check", evidenceFiles: [image, log], background: false });
    assert.match(initial, /visualReview/u);
    const first = initial.match(/reuseTaskId="([^"]+)"/u)?.[1];
    assert.ok(first, initial);
    assert.equal(initial.split("reuseTaskId=").length, 2);
    assert.equal(mockResponses, 0);
    const repeatBefore = snapshot();
    const supplement = { reuseTaskId: first, visualReview: review };
    const secondPreview = await call({ action: "preflight", ...supplement });
    assert.match(secondPreview, /必需 2\/2/u);
    assert.deepEqual(snapshot(), repeatBefore);
    const response = await call({ action: "check", ...supplement, background: false });
    assert.ok(response.includes("并发要看同一轮输出") && response.includes("翻阅要看原始前后对照"), response);
    const second = response.match(/reuseTaskId="([^"]+)"/u)?.[1];
    assert.ok(second && second !== first, response);
    assert.match(await call({ action: "check", ...supplement, background: false }), /未重复送审/u);
    assert.equal(mockResponses, 1);
    assert.equal(store.readGuardState(identity.conversationId, identity.stageId)?.checkHistory.length, 0);
    const updated = { action: "check", reuseTaskId: second, evidenceFiles: [patch], background: false };
    assert.match(await call(updated), /文件发生变化/u);
    assert.equal(store.getGuardLocks(task).length, 1);
    assert.equal(store.readGuardState(identity.conversationId, identity.stageId)?.checkHistory.length, 0);
    fs.writeFileSync(image, png);
    fs.appendFileSync(log, "后续新增的真实输出\n");
    const accepted = await call(updated);
    assert.match(accepted, /原文件已有变化/u);
    assert.equal(store.readGuardState(identity.conversationId, identity.stageId), null, accepted);
    assert.equal(store.getGuardLocks(task).length, 1);
    assert.equal(store.getGuardLocks(task)[0].childScopeId, "neighbor");
    assert.equal(loads, 0);
    assert.equal(mockResponses, 3);
    const video = path.join(root, "video.mp4");
    fs.writeFileSync(video, "fixture only");
    const originalSpawn = childProcess.spawn;
    let attempts = 0;
    try {
        childProcess.spawn = (() => {
            attempts++;
            throw new Error("fixture: no subprocess permitted");
        }) as typeof childProcess.spawn;
        syncBuiltinESMExports();
        const local = await buildGuardEvidenceIndexes([{ path: video }, { path: log }], { preview: true });
        assert.ok(local.items[0].coverageGaps.some(gap => gap.startsWith("preview_only:")));
        assert.equal(attempts, 0);
        const blocked = await buildGuardEvidenceIndexes([{ path: video }, { path: log, maxChars: 8 }]);
        assert.ok(blocked.items[0].coverageGaps.some(gap => gap.startsWith("deferred_extraction:")));
        assert.equal(attempts, 0);
        const notBlocked = await buildGuardEvidenceIndexes([{ path: video }, { path: log }]);
        assert.ok(notBlocked.items[0].coverageGaps.every(gap => !gap.startsWith("deferred_extraction:")));
        assert.ok(attempts > 0);
    } finally {
        childProcess.spawn = originalSpawn;
        syncBuiltinESMExports();
    }
    console.log("Guard media: preflight zero subprocess, separate missing material defers extraction, eligible video reaches extractor");
    const { resolveGuardEvidenceDeclarations } = await import("../src/guard-evidence-declarations.js");
    const declaredFile = path.join(root, "原件清单.json");
    const scopedTask = path.join(root, "分项核验.md");
    const scoped = { conversationId: "declaration-test", stageId: "Stage 2" };
    fs.writeFileSync(log, "实际原件\n".repeat(190));
    fs.writeFileSync(declaredFile, JSON.stringify({ version: 1, assets: [
        { path: path.basename(log), label: "声明的输出", role: "report", maxChars: 850 },
    ] }));
    fs.writeFileSync(scopedTask, ["# 检查", "## Stage 2", "- [ ] 检查原件", "```guard-evidence",
        JSON.stringify({ version: 1, stageId: scoped.stageId, manifest: path.basename(declaredFile) }), "```", ""].join("\n"));
    const checkedCosts: number[] = [];
    guard.__testSetStageGuardCheckRunner(async (state, _appeal, _evidence, options) => {
        const resolved = resolveGuardEvidenceDeclarations({ taskFiles: state.taskFiles, stageId: state.stageId,
            childScopeId: state.childScopeId, assets: options?.evidenceAssets });
        assert.deepEqual(resolved.gaps, []);
        assert.equal(resolved.assets.length, 1);
        assert.equal(resolved.assets[0].role, "report");
        checkedCosts.push(resolved.assets[0].maxChars!);
        const indexed = await buildGuardEvidenceIndexes(resolved.assets);
        return indexed.coverage.completeAssets === 1 ? success() : engine.parseGuardResult("EVIDENCE_INSUFFICIENT\n额度不足");
    });
    assert.match(await call({ ...scoped, action: "start", taskFiles: [scopedTask], startRound: 1 }), /已激活/u);
    const insufficient = await call({ ...scoped, action: "check", background: false });
    const originalId = insufficient.match(/reuseTaskId="([^"]+)"/u)?.[1];
    assert.ok(originalId, insufficient);
    const increase = { ...scoped, reuseTaskId: originalId, evidenceAssets: [{ path: log, maxChars: 4096 }] };
    assert.match(await call({ ...increase, action: "preflight" }), /必需 1\/1/u);
    await call({ ...increase, action: "check", background: false });
    assert.deepEqual(checkedCosts, [850, 4096]);
    assert.equal(store.readGuardState(scoped.conversationId, scoped.stageId), null);
    fs.writeFileSync(declaredFile, JSON.stringify({ version: 1, assets: [
        { path: path.basename(log), label: "此前按默认额度处理", role: "report" },
    ] }));
    const retained = resolveGuardEvidenceDeclarations({
        taskFiles: [scopedTask], stageId: scoped.stageId, childScopeId: "main", assets: [{ path: log, maxChars: 4096 }],
    });
    assert.deepEqual(retained.gaps, []);
    assert.equal(retained.assets.length, 1);
    assert.equal(retained.assets[0].maxChars, undefined);
    assert.equal(retained.assets[0].role, "report");
    console.log("Guard declared file: 850 -> 4096 in one supplement; one required copy; lock released");
    console.log("Guard MCP: preview no writes; image supplement; two gaps in one response; duplicate no rerun; stale PASS blocked; neighbor lock preserved");
} finally {
    await client.close();
    await server.close();
    guard.__testSetStageGuardCheckRunner();
    guard.__testSetStageGuardConversationLoader();
    process.env = originalEnvironment;
    if (path.dirname(root) === os.tmpdir() && path.basename(root).startsWith("guard-experience-") && !fs.lstatSync(root).isSymbolicLink()) {
        fs.rmSync(root, { recursive: true });
    }
}
