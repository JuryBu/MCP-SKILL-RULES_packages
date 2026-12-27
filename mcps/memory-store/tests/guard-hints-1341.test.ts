import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "guard-hints-1341-"));
const originalEnv = { ...process.env };
process.env.MEMORY_STORE_DATA_ROOT = path.join(root, "isolated");
process.env.MEMORY_STORE_AUTO_RECORD = "0";
process.env.MEMORY_STORE_GUARD_EVIDENCE_CLI_MODE = "auto";
process.env.MEMORY_STORE_GUARD_EVIDENCE_TOTAL_CHARS = "80000";

const guard = await import("../src/tools/stage-guard.js");
const engine = await import("../src/guard-engine.js");
const store = await import("../src/guard-store.js");
const { guardEvidenceReuseMarker, mergeGuardEvidenceReuse } = await import("../src/guard-evidence-reuse.js");
const { validateGuardTargetScope } = await import("../src/guard-target-scope.js");
const { startBackgroundTask, waitForBackgroundTask, stableJsonHash } = await import("../src/background-tasks.js");

const client = new Client({ name: "guard-hints-1341-client", version: "1" });
const server = new McpServer({ name: "guard-hints-1341", version: "1" });
const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
guard.registerStageGuard(server);
await server.connect(serverTransport);
await client.connect(clientTransport);

after(async () => {
    await client.close();
    await server.close();
    guard.__testSetStageGuardCheckRunner();
    guard.__testSetStageGuardConversationLoader();
    process.env = originalEnv;
    if (path.dirname(root) === os.tmpdir() && path.basename(root).startsWith("guard-hints-1341-") && !fs.lstatSync(root).isSymbolicLink()) {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

const writeDoc = (name: string, content: string) => {
    const file = path.join(root, name);
    fs.writeFileSync(file, content, "utf8");
    return file;
};

const callGuard = async (args: Record<string, unknown>) => {
    const result = await client.callTool({ name: "stage_guard", arguments: { dataChain: "codex", modelChain: "codex", ...args } });
    assert.notEqual(result.isError, true, JSON.stringify(result.content));
    return (result.content as Array<{ text: string }>).map(item => item.text).join("\n");
};

const executionGapResult = () => ({
    passed: false,
    summary: "必需的执行聊天记录未覆盖完整，未调用审核模型。",
    missingItems: ["executionRecord:incomplete"],
    rawResponse: "",
    evidenceInsufficient: true,
    evidenceInsufficientReason: "REQUIRED_EVIDENCE_INCOMPLETE" as const,
    infrastructureError: false,
    coverage: {
        confidence: "low" as const,
        requiredGaps: ["executionRecord:incomplete"],
        executionEvidence: {
            role: "required" as const,
            coverageGaps: ["executionRecord:incomplete"],
        },
    },
});

test("REQUIRED_EVIDENCE_INCOMPLETE 拆分两路互斥建议，A 路改 reference 不传 reuseTaskId 与 B 路保留角色复用均可实际走通", async () => {
    const taskA = writeDoc("Task-Stage79-A.md", "# Task\n\n## Stage 79\n- [ ] 核对全部必检回执。\n");
    const taskB = writeDoc("Task-Stage79-B.md", "# Task\n\n## Stage 79\n- [ ] 核对全部必检回执。\n");
    const receipt1 = writeDoc("receipt-1.txt", "原始回执 1\n");
    const receipt2 = writeDoc("receipt-2.txt", "新增必检回执 2\n");
    const idA = { conversationId: "guard-hint-path-a", stageId: "Stage 79" };
    const idB = { conversationId: "guard-hint-path-b", stageId: "Stage 79" };

    const seen: Array<{ stage: string; role?: string; paths: string[] }> = [];
    guard.__testSetStageGuardCheckRunner(async (state, _appeal, _evidence, options) => {
        const paths = (options?.evidenceAssets || []).map(item => path.resolve(item.path));
        seen.push({ stage: state.conversationId, role: options?.executionEvidenceRole, paths });
        if (options?.executionEvidenceRole === "reference") {
            assert.ok(paths.includes(path.resolve(receipt1)), "A 路应包含原回执");
            assert.ok(paths.includes(path.resolve(receipt2)), "A 路应包含新增回执");
            return engine.parseGuardResult("PASS\n执行聊天作参考，原件与新增必检回执齐备");
        }
        if (paths.includes(path.resolve(receipt2))) {
            assert.ok(paths.includes(path.resolve(receipt1)), "B 路增量复用必须保留原回执不丢");
            assert.equal(options?.executionEvidenceRole, "required");
            return engine.parseGuardResult("PASS\n保留原角色增量补交后原文齐备");
        }
        return executionGapResult() as Awaited<ReturnType<typeof engine.runGuardCheck>>;
    });

    // Path A: switch executionEvidenceRole to reference WITHOUT reuseTaskId
    assert.match(await callGuard({ ...idA, action: "start", taskFiles: [taskA], startRound: 1 }), /已激活/u);
    const firstA = await callGuard({ ...idA, action: "check", evidenceFiles: [receipt1], background: false });
    assert.match(firstA, /REQUIRED_EVIDENCE_INCOMPLETE/u);
    assert.match(firstA, /二选一/u);
    assert.match(firstA, /不要传 reuseTaskId/u);
    assert.match(firstA, /executionEvidenceRole="reference"/u);
    assert.match(firstA, /role="required"/u);
    assert.match(firstA, /保持原 executionEvidenceRole="required" 与原 evidenceIndexMode 不变/u);
    assert.equal(firstA.split("reuseTaskId=").length, 2, `reuseTaskId= 应仅在末行出现一次:\n${firstA}`);
    const reuseIdA = firstA.match(/reuseTaskId="([^"]+)"/u)?.[1];
    assert.ok(reuseIdA, firstA);
    assert.equal(store.readGuardState(idA.conversationId, idA.stageId)?.checkHistory.length, 0);

    // If caller mistakenly mixes reuseTaskId + executionEvidenceRole="reference", EVIDENCE_CONFLICT guides both ways cleanly
    const conflictA = await callGuard({
        ...idA,
        action: "check",
        reuseTaskId: reuseIdA,
        executionEvidenceRole: "reference",
        evidenceAssets: [{ path: receipt2, role: "required" }],
        background: false,
    });
    assert.match(conflictA, /EVIDENCE_CONFLICT/u);
    assert.match(conflictA, /executionEvidenceRole（原=required，本次=reference）/u);
    assert.match(conflictA, /不要传 reuseTaskId/u);
    assert.match(conflictA, /省略冲突参数或保持原值/u);
    assert.equal(store.readGuardState(idA.conversationId, idA.stageId)?.checkHistory.length, 0);

    // Follow Path A verbatim: omit reuseTaskId, list full receipts with role="required" + executionEvidenceRole="reference"
    const passA = await callGuard({
        ...idA,
        action: "check",
        executionEvidenceRole: "reference",
        evidenceAssets: [
            { path: receipt1, role: "required" },
            { path: receipt2, role: "required" },
        ],
        background: false,
    });
    assert.match(passA, /✅ 通过/u);
    assert.equal(store.readGuardState(idA.conversationId, idA.stageId), null);
    assert.equal(store.getGuardLocks(taskA).length, 0);

    // Path B: keep original executionEvidenceRole & evidenceIndexMode and incrementally supplement via reuseTaskId
    assert.match(await callGuard({ ...idB, action: "start", taskFiles: [taskB], startRound: 1 }), /已激活/u);
    const firstB = await callGuard({ ...idB, action: "check", evidenceFiles: [receipt1], background: false });
    const reuseIdB = firstB.match(/reuseTaskId="([^"]+)"/u)?.[1];
    assert.ok(reuseIdB, firstB);
    const passB = await callGuard({
        ...idB,
        action: "check",
        reuseTaskId: reuseIdB,
        evidenceFiles: [receipt2],
        background: false,
    });
    assert.match(passB, /✅ 通过/u);
    assert.equal(store.readGuardState(idB.conversationId, idB.stageId), null);
    assert.equal(store.getGuardLocks(taskB).length, 0);
    assert.equal(seen.length, 4);
});

test("兼容 1.34.0 旧可复用末行标记，且旧任务触发角色或索引模式冲突时提示可走通", async () => {
    const taskFile = writeDoc("Task-LegacyReuse.md", "# Task\n\n## Stage 79\n- [ ] 验证旧任务复用兼容。\n");
    const receipt1 = writeDoc("legacy-1.txt", "旧任务原回执\n");
    const receipt2 = writeDoc("legacy-2.txt", "旧任务补交回执\n");
    const id = { conversationId: "guard-legacy-reuse", stageId: "Stage 79" };

    guard.__testSetStageGuardCheckRunner(async (_state, _appeal, _evidence, options) => {
        const paths = (options?.evidenceAssets || []).map(item => path.resolve(item.path));
        if (paths.includes(path.resolve(receipt1)) && paths.includes(path.resolve(receipt2))) {
            return engine.parseGuardResult("PASS\n旧任务原件与补交回执均已核实");
        }
        return executionGapResult() as Awaited<ReturnType<typeof engine.runGuardCheck>>;
    });

    assert.match(await callGuard({ ...id, action: "start", taskFiles: [taskFile], startRound: 1 }), /已激活/u);
    const activeState = store.readGuardState(id.conversationId, id.stageId)!;
    assert.ok(activeState);

    // Synthesize a legacy 1.34.0 persisted task whose last line uses the pre-1.34.1 marker wording
    const guardKey = stableJsonHash({ guardId: activeState.guardId }).slice(0, 24);
    const legacyTaskId = `stage-guard-check-${guardKey}-${"a".repeat(64)}`;
    const legacyMarker = `💡 只补交新增或变更的材料，带上 reuseTaskId="${legacyTaskId}"。`;
    assert.notEqual(legacyMarker, guardEvidenceReuseMarker(legacyTaskId));
    const revision = "b".repeat(64);
    const bgTask = startBackgroundTask("stage-guard-check", async () => `证据不足。\n${legacyMarker}`, {
        taskId: legacyTaskId,
        resumePayload: {
            version: 2,
            guardId: activeState.guardId,
            guardStartedAt: activeState.startedAt,
            conversationId: activeState.conversationId,
            stageId: activeState.stageId,
            childScopeId: activeState.childScopeId,
            scopeSelectors: [...activeState.scopeSelectors],
            planFiles: [...activeState.planFiles],
            taskFiles: [...activeState.taskFiles],
            evidenceRevision: revision,
            executionEvidenceRole: "required",
            evidenceIndexMode: "auto",
            evidenceFiles: [receipt1],
        },
    });
    await waitForBackgroundTask(bgTask.id, 5);

    // 1. Unit check: legacy marker is recognized for both valid reuse and conflict guidance
    const unitConflict = mergeGuardEvidenceReuse({
        reuseTaskId: legacyTaskId,
        previousTask: {
            id: legacyTaskId,
            kind: "stage-guard-check",
            status: "done",
            startedAt: activeState.startedAt,
            finishedAt: new Date(Date.parse(activeState.startedAt) + 1000).toISOString(),
            result: `证据不足。\n${legacyMarker}`,
            resumePayload: bgTask.resumePayload,
        },
        guard: activeState,
        updates: { executionEvidenceRole: "reference", evidenceIndexMode: "off" },
    });
    assert.equal(unitConflict.ok, false);
    if (!unitConflict.ok) {
        assert.equal(unitConflict.code, "EVIDENCE_CONFLICT");
        assert.match(unitConflict.message, /executionEvidenceRole（原=required，本次=reference）/u);
        assert.match(unitConflict.message, /evidenceIndexMode（原=auto，本次=off）/u);
        assert.match(unitConflict.message, /不要传 reuseTaskId/u);
        assert.match(unitConflict.message, /省略冲突参数或保持原值/u);
    }

    // Legacy 1.34.0 marker negative checks: bare, wrong taskId, trailing text, prefixed text MUST remain rejected
    for (const badResult of [
        legacyMarker,
        `证据不足。\n💡 只补交新增或变更的材料，带上 reuseTaskId="stage-guard-check-${guardKey}-${"f".repeat(64)}"。`,
        `证据不足。\n${legacyMarker}\n额外尾行`,
        `证据不足。\n前缀：${legacyMarker}`,
    ]) {
        const bad = mergeGuardEvidenceReuse({
            reuseTaskId: legacyTaskId,
            previousTask: {
                id: legacyTaskId,
                kind: "stage-guard-check",
                status: "done",
                startedAt: activeState.startedAt,
                finishedAt: new Date(Date.parse(activeState.startedAt) + 1000).toISOString(),
                result: badResult,
                resumePayload: bgTask.resumePayload,
            },
            guard: activeState,
            updates: {},
        });
        assert.equal(bad.ok, false);
        if (!bad.ok) assert.equal(bad.code, "TASK_NOT_REUSABLE");
    }

    // 2. Real MCP tool check on legacy task: conflicting mode rejected cleanly without running model
    const modeConflict = await callGuard({
        ...id,
        action: "check",
        reuseTaskId: legacyTaskId,
        evidenceIndexMode: "off",
        evidenceFiles: [receipt2],
        background: false,
    });
    assert.match(modeConflict, /EVIDENCE_CONFLICT/u);
    assert.match(modeConflict, /evidenceIndexMode（原=auto，本次=off）/u);
    assert.equal(store.readGuardState(id.conversationId, id.stageId)?.checkHistory.length, 0);

    // 3. Follow recovery advice (omit conflicting evidenceIndexMode) -> legacy task reuses cleanly and unlocks!
    let legacyObservedPaths: string[] = [];
    let legacyObservedRole: string | undefined;
    guard.__testSetStageGuardCheckRunner(async (_state, _appeal, _evidence, options) => {
        legacyObservedPaths = (options?.evidenceAssets || []).map(item => path.resolve(item.path));
        legacyObservedRole = options?.executionEvidenceRole;
        assert.ok(legacyObservedPaths.includes(path.resolve(receipt1)), "旧任务复用恢复后原回执不得丢失");
        assert.ok(legacyObservedPaths.includes(path.resolve(receipt2)), "旧任务复用恢复后新增回执必须送达");
        assert.equal(legacyObservedRole, "required");
        return engine.parseGuardResult("PASS\n旧任务原件与补交回执均已核实");
    });
    const recovered = await callGuard({
        ...id,
        action: "check",
        reuseTaskId: legacyTaskId,
        evidenceFiles: [receipt2],
        background: false,
    });
    assert.match(recovered, /✅ 通过/u);
    assert.equal(store.readGuardState(id.conversationId, id.stageId), null);
    assert.equal(legacyObservedPaths.length, 2);
});

test("stageId 未解析但唯一匹配阶段标题或表格时给出可直接复制的 stageId，重名与不存在阶段绝不自动代选", async () => {
    const multiStageTask = writeDoc("Task-Stage80.md", [
        "# Task",
        "",
        "## Stage 79",
        "- [x] 旧阶段",
        "",
        "",
        "## Stage 80",
        "- [ ] 本阶段验收项",
    ].join("\n"));
    const tablePlan = writeDoc("Plan-Stage80.md", [
        "# Plan",
        "## 目标与约束",
        "全局约束",
        "## 执行阶段",
        "| 阶段 | 验收 |",
        "| --- | --- |",
        "| Stage 79 | 旧计划 |",
        "| Stage 80 | 本阶段计划 |",
    ].join("\n"));

    // Real MCP start with bare "80" rejects and gives directly copyable stageId="Stage 80"
    const startReject = await callGuard({
        action: "start",
        conversationId: "guard-stage80-hint",
        stageId: "80",
        taskFiles: [multiStageTask],
        planFiles: [tablePlan],
        startRound: 1,
    });
    assert.match(startReject, /stage scope unresolved: 80/u);
    assert.match(startReject, /L7 Stage 80/u);
    assert.match(startReject, /stageId="Stage 80"/u);
    assert.equal(store.readGuardState("guard-stage80-hint", "80"), null);
    assert.equal(store.getGuardLocks(multiStageTask).length, 0);

    // Copy suggested stageId="Stage 80" verbatim -> activates cleanly
    const suggested = startReject.match(/stageId="([^"]+)"/u)?.[1];
    assert.equal(suggested, "Stage 80");
    const startOk = await callGuard({
        action: "start",
        conversationId: "guard-stage80-hint",
        stageId: suggested,
        taskFiles: [multiStageTask],
        planFiles: [tablePlan],
        startRound: 1,
    });
    assert.match(startOk, /已激活/u);
    assert.ok(store.readGuardState("guard-stage80-hint", "Stage 80"));
    assert.match(await callGuard({ action: "cancel", conversationId: "guard-stage80-hint", stageId: "Stage 80" }), /已取消/u);

    // Duplicate stage headings: NEVER suggest a copyable stageId, preserve line ranges and refuse auto-pick
    const dupTask = writeDoc("Task-Dup80.md", [
        "# Task",
        "## Stage 79",
        "- [x] 旧阶段",
        "## Stage 80",
        "- [ ] 第一处",
        "## Stage 80",
        "- [ ] 第二处",
    ].join("\n"));
    const dupBareGaps = validateGuardTargetScope([dupTask], [], "80", []);
    assert.equal(dupBareGaps.length, 1);
    assert.match(dupBareGaps[0]!, /L4-5/u);
    assert.match(dupBareGaps[0]!, /L6-7/u);
    assert.match(dupBareGaps[0]!, /拒绝自动代选/u);
    assert.doesNotMatch(dupBareGaps[0]!, /可直接改传 stageId=/u);

    // Small single-stage doc with duplicate headings also refuses auto-pick on bare "80"
    const dupSmall = writeDoc("Task-Dup80-Small.md", "# Task\n## Stage 80\nA\n## Stage 80\nB\n");
    const dupSmallGaps = validateGuardTargetScope([dupSmall], [], "80", []);
    assert.equal(dupSmallGaps.length, 1);
    assert.match(dupSmallGaps[0]!, /L2-3/u);
    assert.match(dupSmallGaps[0]!, /L4-6/u);
    assert.doesNotMatch(dupSmallGaps[0]!, /可直接改传 stageId=/u);

    // Explicit Stage 80 on duplicate headings preserves existing ambiguous rejection with line ranges
    const dupExplicitGaps = validateGuardTargetScope([dupTask], [], "Stage 80", []);
    assert.ok(dupExplicitGaps.some(gap => gap.includes("ambiguous stage Stage 80") && gap.includes("L4-5") && gap.includes("L6-7")));

    // Non-existent stage never invents a stageId suggestion
    const missingGaps = validateGuardTargetScope([multiStageTask], [tablePlan], "999", []);
    assert.ok(missingGaps.length >= 1);
    assert.ok(missingGaps.every(gap => gap.includes("stage scope unresolved: 999") && !gap.includes("可直接改传 stageId=")));

    // Small single-task doc without Stage headings (including multiple plain subheadings) keeps legacy label compatibility
    const singleTask = writeDoc("Task-Single.md", "# Single task\n- [x] Verify output\n");
    assert.deepEqual(validateGuardTargetScope([singleTask], [], "legacy-label", []), []);
    const multiSubheadingSingleTask = writeDoc("Task-MultiSub.md", [
        "# Task",
        "## 回归验证（环境 A）",
        "- [x] 通过",
        "## 回归验证（环境 B）",
        "- [x] 通过",
    ].join("\n"));
    assert.deepEqual(validateGuardTargetScope([multiSubheadingSingleTask], [], "回归验证", []), []);

    // Small doc with duplicate Stage 80 also blocks unrelated legacy-label instead of falling back to full-map
    const dupUnrelatedGaps = validateGuardTargetScope([dupSmall], [], "legacy-label", []);
    assert.equal(dupUnrelatedGaps.length, 1);
    assert.match(dupUnrelatedGaps[0]!, /L2-3/u);
    assert.match(dupUnrelatedGaps[0]!, /L4-6/u);
    assert.match(dupUnrelatedGaps[0]!, /拒绝自动代选/u);

    // Container H1 wrapping multiple stages must NEVER be suggested as unique stageId
    const containerMulti = writeDoc("Task-ContainerH1.md", [
        "# 支付系统任务",
        "## Stage 79 支付接入",
        "- [x] 旧阶段",
        "## Stage 80 支付对账",
        "- [ ] 新阶段",
    ].join("\n"));
    const payAmbiguous = validateGuardTargetScope([containerMulti], [], "支付", []);
    assert.equal(payAmbiguous.length, 1);
    assert.match(payAmbiguous[0]!, /L2-3/u);
    assert.match(payAmbiguous[0]!, /L4-5/u);
    assert.match(payAmbiguous[0]!, /拒绝自动代选/u);
    assert.doesNotMatch(payAmbiguous[0]!, /支付系统任务/u);
    assert.doesNotMatch(payAmbiguous[0]!, /可直接改传 stageId=/u);
    const h1OnlyMiss = validateGuardTargetScope([containerMulti], [], "系统任务", []);
    assert.equal(h1OnlyMiss.length, 1);
    assert.doesNotMatch(h1OnlyMiss[0]!, /可直接改传 stageId=/u);

    // Provider prompt budget truncation of executionRecord (reported only in coverage.requiredGaps) also emits A/B guidance
    const taskBudget = writeDoc("Task-ProviderBudget.md", "# Task\n\n## Stage 79\n- [ ] 核对预算截断提示。\n");
    const budgetReceipt = writeDoc("budget-r1.txt", "预算回执\n");
    guard.__testSetStageGuardCheckRunner(async () => ({
        passed: false,
        summary: "目标模型预算不足，执行记录未能完整纳入。",
        missingItems: [],
        rawResponse: "",
        evidenceInsufficient: true,
        evidenceInsufficientReason: "REQUIRED_EVIDENCE_INCOMPLETE" as const,
        infrastructureError: false,
        coverage: {
            confidence: "low" as const,
            requiredGaps: ["executionRecord: required=50000, included=10000, shortfall=40000, provider=agy"],
            executionEvidence: { role: "required" as const, coverageGaps: [] },
        },
    }) as Awaited<ReturnType<typeof engine.runGuardCheck>>);
    assert.match(await callGuard({ action: "start", conversationId: "guard-budget-ab", stageId: "Stage 79", taskFiles: [taskBudget], startRound: 1 }), /已激活/u);
    const budgetOut = await callGuard({ action: "check", conversationId: "guard-budget-ab", stageId: "Stage 79", evidenceFiles: [budgetReceipt], background: false });
    assert.match(budgetOut, /二选一/u);
    assert.match(budgetOut, /不要传 reuseTaskId/u);
    assert.equal(budgetOut.split("reuseTaskId=").length, 2);
    await callGuard({ action: "cancel", conversationId: "guard-budget-ab", stageId: "Stage 79" });
});
