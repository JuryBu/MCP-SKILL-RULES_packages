import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import {
    guardEvidenceReuseMarker,
    mergeGuardEvidenceReuse,
    type GuardEvidenceReuseConfig,
    type GuardEvidenceReuseInput,
    type GuardEvidenceReuseResult,
} from "../src/guard-evidence-reuse.js";

const baseDir = path.resolve("guard-reuse-fixture");
const taskId = `stage-guard-check-${"1".repeat(24)}-${"2".repeat(64)}`;
const otherTaskId = `stage-guard-check-${"1".repeat(24)}-${"3".repeat(64)}`;
const originalRevision = "4".repeat(64);
const guard = {
    active: true,
    guardId: "guard-fixture",
    conversationId: "conversation-fixture",
    stageId: "stage-fixture",
    childScopeId: "scope-fixture",
    scopeSelectors: ["check-one", "check-two"],
    startedAt: "2026-01-01T00:00:00.000Z",
    planFiles: [path.join(baseDir, "plan.md")],
    taskFiles: [path.join(baseDir, "task.md")],
    checkHistory: [],
} satisfies GuardEvidenceReuseInput["guard"];
const originalAssets = [
    { path: "evidence/window.png", label: "窗口现场", role: "screenshot", range: "first80", maxChars: 30000 },
    { path: "reference/setup.txt", role: "reference" },
];
const resultBody = "证据不足。只保存这次原件配置，不使用本轮结果。";

function previousTask(payload: Record<string, unknown> = {}, task: Record<string, unknown> = {}) {
    return {
        id: taskId,
        kind: "stage-guard-check",
        status: "done",
        startedAt: "2026-01-01T00:01:00.000Z",
        finishedAt: "2026-01-01T00:02:00.000Z",
        result: `${resultBody}\n${guardEvidenceReuseMarker(taskId)}`,
        resumePayload: {
            version: 2,
            guardId: guard.guardId,
            guardStartedAt: guard.startedAt,
            conversationId: guard.conversationId,
            stageId: guard.stageId,
            childScopeId: guard.childScopeId,
            scopeSelectors: [...guard.scopeSelectors],
            planFiles: [...guard.planFiles],
            taskFiles: [...guard.taskFiles],
            evidenceRevision: originalRevision,
            executionEvidenceRole: "required",
            evidenceIndexMode: "auto",
            evidence: "commands.log:1-12 原回执",
            evidenceFiles: ["evidence/commands.log"],
            evidenceAssets: originalAssets.map(asset => ({ ...asset })),
            appealNote: "旧申诉不自动带入",
            reportPath: "old-verdict.md",
            ...payload,
        },
        ...task,
    };
}

function merge(updates: GuardEvidenceReuseConfig = {}, overrides: Partial<GuardEvidenceReuseInput> = {}) {
    return mergeGuardEvidenceReuse({ reuseTaskId: taskId, previousTask: previousTask(), guard, updates, baseDir, ...overrides });
}

function requireSuccess(result: GuardEvidenceReuseResult) {
    if (!result.ok) assert.fail(`${result.code}: ${result.message}`);
    return result;
}

function requireRejection(result: GuardEvidenceReuseResult, code: string) {
    if (result.ok) assert.fail(`不应生成续补配置：${code}`);
    assert.equal(result.code, code);
    assert.equal("evidenceFiles" in result, false);
    assert.equal("evidenceAssets" in result, false);
}

test("只加原件、补读图记录和文字，保留其余配置且不回传旧结论", () => {
    const snapshot = previousTask();
    const before = structuredClone(snapshot);
    const result = requireSuccess(merge({
        evidenceFiles: ["evidence/regression.log"],
        evidenceAssets: [{ path: path.join(baseDir, "evidence", "window.png"), visualReview: "evidence/window.review.json" }],
        evidence: "regression.log:21-25 新回执",
    }, { previousTask: snapshot }));

    assert.deepEqual(result.evidenceFiles, ["evidence/commands.log", "evidence/regression.log"]);
    assert.deepEqual(result.evidenceAssets, [
        { ...originalAssets[0], visualReview: "evidence/window.review.json" },
        originalAssets[1],
    ]);
    assert.equal(result.evidence, "commands.log:1-12 原回执\nregression.log:21-25 新回执");
    assert.equal(result.previousEvidenceRevision, originalRevision);
    assert.equal(result.evidenceIndexMode, "auto");
    assert.equal(result.executionEvidenceRole, "required");
    assert.deepEqual(result.changes, [
        { kind: "added", path: "evidence/regression.log" },
        { kind: "replaced", path: "evidence/window.png", range: "first80", fields: ["visualReview"] },
        { kind: "appended_text" },
    ]);
    assert.deepEqual(snapshot, before);
    assert.doesNotMatch(JSON.stringify(result), /旧申诉|old-verdict|不使用本轮结果/u);
    assert.notEqual(result.evidenceAssets?.[1], snapshot.resumePayload.evidenceAssets[1]);
});

test("结构化补交可替原文件条目加信息，仍是必读全件", () => {
    const result = requireSuccess(merge({
        evidenceAssets: [{ path: "./evidence/commands.log", role: "required", label: "命令原件" }],
    }));
    assert.equal(result.evidenceFiles, undefined);
    assert.deepEqual(result.evidenceAssets, [{ path: "evidence/commands.log", label: "命令原件" }, ...originalAssets]);
    assert.deepEqual(result.changes, [
        { kind: "replaced", path: "evidence/commands.log", range: undefined, fields: ["label"] },
    ]);
});

test("同名异目录只新增；同路径的重复补交不产生变化", () => {
    const original = requireSuccess(merge({
        evidenceFiles: [path.join(baseDir, "evidence", "commands.log")],
        evidenceAssets: [{ path: "./evidence/window.png", range: "first80", maxChars: 30000 }],
        evidence: " commands.log:1-12 原回执 ",
    }));
    assert.deepEqual(original.changes, []);
    assert.deepEqual(original.evidenceAssets, originalAssets);
    const extra = requireSuccess(merge({
        evidenceAssets: [{ path: "extra/window.png", visualReview: "extra/review.json" }],
    }));
    assert.deepEqual(extra.evidenceAssets, [...originalAssets, { path: "extra/window.png", visualReview: "extra/review.json" }]);
    assert.deepEqual(extra.changes, [{ kind: "added", path: "extra/window.png" }]);
});

test("已有多处阅览范围时只更新指定那一处，不误动同文件另一处", () => {
    const scopedAssets = [
        originalAssets[0],
        { ...originalAssets[0], range: "last20" },
    ];
    const snapshot = previousTask({ evidenceAssets: scopedAssets });
    requireRejection(merge({ evidenceAssets: [{ path: "evidence/window.png", maxChars: 34000 }] }, { previousTask: snapshot }), "EVIDENCE_CONFLICT");
    const result = requireSuccess(merge({
        evidenceAssets: [{ path: "evidence/window.png", range: "last20", maxChars: 34000 }],
    }, { previousTask: snapshot }));
    assert.deepEqual(result.evidenceAssets, [scopedAssets[0], { ...scopedAssets[1], maxChars: 34000 }]);
});

test("现有范围、角色、类型、名称和明示额度不能被冲突补交静默替换", () => {
    for (const patch of [
        { role: "reference" }, { role: "required" }, { range: "first20" }, { range: "" },
        { type: "manifest" }, { label: "另一件材料" }, { maxChars: 100 },
    ]) {
        requireRejection(merge({ evidenceAssets: [{ path: "evidence/window.png", ...patch }] }), "EVIDENCE_CONFLICT");
    }
    requireRejection(merge({ evidenceFiles: ["reference/setup.txt"] }), "EVIDENCE_CONFLICT");
    requireRejection(merge({ evidenceAssets: [
        { path: "evidence/window.png", visualReview: "first-review.json" },
        { path: "evidence/window.png", visualReview: "second-review.json" },
    ] }), "EVIDENCE_CONFLICT");
    if (process.platform === "win32") {
        requireRejection(merge({ evidenceAssets: [{ path: "EVIDENCE/WINDOW.PNG", maxChars: 100 }] }), "EVIDENCE_CONFLICT");
    }
    requireRejection(merge({ executionEvidenceRole: "reference" }), "EVIDENCE_CONFLICT");
    requireRejection(merge({ evidenceIndexMode: "off" }), "EVIDENCE_CONFLICT");
    const oldReference = requireSuccess(merge(undefined, { previousTask: previousTask({ executionEvidenceRole: "reference" }) }));
    assert.equal(oldReference.executionEvidenceRole, "reference");
});

test("拒绝跨对话、换代、换阶段、换子范围或换同名 Plan/Task", () => {
    for (const payload of [
        { version: 1 }, { conversationId: "another-conversation" }, { guardId: "another-generation" },
        { guardStartedAt: "2026-01-01T00:00:01.000Z" }, { stageId: "another-stage" }, { childScopeId: "another-scope" },
        { scopeSelectors: ["check-one"] }, { scopeSelectors: ["other-check", "check-two"] },
        { planFiles: [path.join(baseDir, "other", "plan.md")] }, { taskFiles: [path.join(baseDir, "other", "task.md")] },
        { planFiles: undefined }, { taskFiles: undefined },
    ]) {
        requireRejection(merge(undefined, { previousTask: previousTask(payload) }), "GUARD_MISMATCH");
    }
    requireRejection(merge(undefined, { guard: { ...guard, active: false } }), "GUARD_MISMATCH");
    assert.equal(requireSuccess(merge(undefined, {
        guard: { ...guard, scopeSelectors: ["check-two", "check-one"] },
    })).previousEvidenceRevision, originalRevision);
});

test("拒绝未知、非 Guard、在途、失败、取消和无明确 finish 的任务", () => {
    requireRejection(merge(undefined, { reuseTaskId: "../not-a-task" }), "INVALID_TASK_ID");
    requireRejection(merge(undefined, { previousTask: null }), "UNKNOWN_TASK");
    requireRejection(merge(undefined, { previousTask: previousTask({}, { id: otherTaskId }) }), "WRONG_TASK");
    requireRejection(merge(undefined, { previousTask: previousTask({}, { kind: "other-job" }) }), "WRONG_TASK");
    for (const status of ["running", "suspended"]) {
        requireRejection(merge(undefined, { previousTask: previousTask({}, { status }) }), "TASK_IN_PROGRESS");
    }
    for (const task of [
        { status: "error" }, { status: "cancelled" }, { status: "unknown" }, { finishedAt: undefined },
        { finishedAt: "2026-01-01T00:00:30.000Z" }, { timedOut: true }, { error: "runner failed" },
    ]) {
        requireRejection(merge(undefined, { previousTask: previousTask({}, task) }), "TASK_NOT_REUSABLE");
    }
});

test("只接受本任务专用的末行标记，已有判定或 PASS receipt 也不能复用", () => {
    const marker = guardEvidenceReuseMarker(taskId);
    assert.match(marker, /只补交新增或变更的材料/u);
    assert.equal(marker.split(taskId).length - 1, 1);
    assert.ok(marker.includes(`reuseTaskId="${taskId}"`));
    for (const result of [
        "EVIDENCE_INSUFFICIENT",
        "REQUIRED_EVIDENCE_INCOMPLETE",
        "安全停止，等待核对",
        guardEvidenceReuseMarker(taskId),
        `${resultBody}\n${guardEvidenceReuseMarker(otherTaskId)}`,
        `${resultBody}\n${guardEvidenceReuseMarker(taskId)}\n后续还有内容`,
        `${resultBody}\n内嵌：${guardEvidenceReuseMarker(taskId)}`,
    ]) {
        requireRejection(merge(undefined, { previousTask: previousTask({}, { result }) }), "TASK_NOT_REUSABLE");
    }
    for (const result of ["pass", "fail"] as const) {
        requireRejection(merge(undefined, { guard: { ...guard, checkHistory: [{ result, taskId }] } }), "TASK_NOT_REUSABLE");
    }
    requireRejection(merge(undefined, { hasPassReceipt: true }), "TASK_NOT_REUSABLE");
});

test("缺或坏的原件指纹、配置与读图路径不能被当成空配置", () => {
    for (const payload of [
        { evidenceRevision: undefined }, { evidenceRevision: `${originalRevision}\n` },
        { evidenceFiles: [null] }, { evidenceAssets: [{ path: "original.png", visualReview: "" }] },
        { evidenceAssets: [{ path: "original.png", unrecognizedCoverageSetting: true }] },
        { executionEvidenceRole: "ignore" }, { evidenceIndexMode: "unknown" },
    ]) {
        requireRejection(merge(undefined, { previousTask: previousTask(payload) }), "INVALID_EVIDENCE");
    }
    requireRejection(merge({ evidenceAssets: [{ path: "new.png", visualReview: "invalid\0path" }] }), "INVALID_EVIDENCE");
});
