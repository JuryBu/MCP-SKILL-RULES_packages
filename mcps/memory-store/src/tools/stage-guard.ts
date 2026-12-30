import type { ToolCallback } from "@modelcontextprotocol/sdk/server/mcp.js";
import { stageGuardTool, StageGuardSchema } from "./tool-definitions.js";
import fs from "fs";
import { z } from "zod";
import crypto from "crypto";
import path from "path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { touchActivity } from "../lifecycle.js";
import { findDeclaredGuardPlanFiles, isGuardEvidenceInsufficient, isGuardInfrastructureError, runGuardCheck, validateGuardTargetScope } from "../guard-engine.js";
import {
    readGuardState, writeGuardState, clearGuardState,
    taskBodyForGuardRevision,
    insertLockMark, removeLockMark, addCheckResult,
    getGuardLocks, createGuardId, isCurrentGuard, listGuardStates, normalizeChildScopeId,
    type GuardState,
    type GuardCheckHistoryItem,
    type GuardLockOperationResult,
} from "../guard-store.js";
import { CHAIN_COMPAT_INPUT_VALUES, DATA_CHAIN_INPUT_VALUES, DEFAULT_CHAIN, resolveChainSplit, decideBackground, type Chain, type DataChain } from "../chain.js";
import { loadConversationData, resolveConversationId } from "../conversation-bridge.js";
import { assertConversationConsumerSourceComplete } from "../devin-source-evidence.js";
import { resolveCachedDevinIdentity } from "../devin-identity.js";
import {
    cancelBackgroundTask,
    formatBackgroundTask,
    getBackgroundTask,
    peekGuardCheckTask,
    findActiveBackgroundTaskByPrefix,
    registerBackgroundTaskRecoveryHandler,
    startBackgroundTask,
    stableJsonHash,
    waitForBackgroundTask,
    bindBackgroundTaskDiagnostics,
    appendBackgroundTaskDiagnostic,
} from "../background-tasks.js";
import type { BackgroundTaskContext } from "../background-tasks.js";
import { formatToolError } from "../error-format.js";
import { dataChainInputSchema, modelChainInputSchema } from "./schema-utils.js";
import type { ResumePayloadValue } from "../background-recovery.js";
import { DATA_ROOT, writeJsonAtomic } from "../store.js";
import { resolveGuardEvidenceDeclarations } from "../guard-evidence-declarations.js";
import { previewGuardEvidence } from "../guard-preflight.js";
import { guardIndexLimits } from "../guard-evidence-index.js";
import { readGuardVisualReview } from "../guard-visual-review.js";
import { guardEvidenceReuseMarker, mergeGuardEvidenceReuse } from "../guard-evidence-reuse.js";

/**
 * Stage Guard — 任务完整性自动验证工具
 * 
 * action:
 *   start  — 注册守卫（传入 Plan/Task 文件路径）
 *   check  — 调用 Flash 比对，验证任务是否完成
 *   status — 查看当前 guard 状态
 *   cancel — 取消守卫，移除 🔒 标记
 */


function text(t: string) {
    return { content: [{ type: "text" as const, text: t }] };
}

function responseText(response: ReturnType<typeof text>): string {
    return response.content.map(item => item.text).join("\n");
}

function resolveModelChain(params: z.infer<typeof StageGuardSchema>): Chain {
    return resolveChainSplit({ chain: params.chain, modelChain: params.modelChain }).modelChain;
}

function resolveDataChain(params: z.infer<typeof StageGuardSchema>): DataChain {
    return resolveChainSplit({ chain: params.chain, dataChain: params.dataChain }).dataChain;
}

function normalizeScopeSelectors(scopeSelectors?: string[]): string[] {
    return [...new Set((scopeSelectors || []).map(selector => selector.trim()).filter(Boolean))];
}

function formatGuardIdentity(state: GuardState): string {
    return [
        `guardId=${state.guardId}`,
        `stageId=${state.stageId || "(empty)"}`,
        `childScopeId=${state.childScopeId || "main"}`,
        `startedAt=${state.startedAt}`,
    ].join(", ");
}

function formatAmbiguousGuardCandidates(candidates: GuardState[]): string {
    return candidates.slice(0, 8).map(state => `- ${formatGuardIdentity(state)}`).join("\n");
}

async function resolveActiveGuard(params: z.infer<typeof StageGuardSchema>): Promise<
    | { state: GuardState; conversationId: string; dataChain: DataChain }
    | { error: string }
> {
    let conversationId = params.conversationId?.trim() || "";
    let dataChain = resolveDataChain(params);
    if (params.action === "preflight" && !conversationId) return { error: "预检请填写 conversationId，以便只查本地已注册的守卫。" };
    if (!conversationId) {
        const resolved = await resolveGuardConversationId(params);
        conversationId = resolved.conversationId;
        dataChain = resolved.dataChain;
    } else {
        conversationId = await resolveGuardIdentity(conversationId, dataChain, params.action !== "check");
    }
    if (!conversationId) return { error: "❌ 无法通过当前宿主链路确定要守卫的对话" };

    const candidates = await findEquivalentGuards(conversationId, dataChain, params.stageId, params.childScopeId);
    if (candidates.length === 0) return { error: "❌ 没有活跃的 Stage Guard 匹配当前选择器。请先调用 stage_guard(action=\"start\")" };
    if (candidates.length > 1) {
        return {
            error: [
                "⚠️ 当前对话存在多个匹配的 Stage Guard，拒绝静默选择。",
                formatAmbiguousGuardCandidates(candidates),
                "请补充 stageId 和 childScopeId 后重试。",
            ].join("\n"),
        };
    }

    const candidate = candidates[0];
    const state = params.action === "preflight" ? candidate : readGuardState(candidate.conversationId, candidate.stageId, candidate.childScopeId) || candidate;
    return { state, conversationId: state.conversationId, dataChain };
}

function staleGuardCheckText(): ReturnType<typeof text> {
    return text("⚠️ Stage Guard 检查结果已过期，Guard 已被替换或取消，未写入状态、锁或 PASS receipt。");
}

function basename(file: string): string {
    return file.split(/[\\/]/).pop() || file;
}

function summarizeLockResults(results: Array<{ file: string; result: GuardLockOperationResult }>): string[] {
    return results.map(({ file, result }) => {
        const name = basename(file);
        if (!result.ok) return `🔒 ${name}: 锁操作失败 (${result.error || "unknown"})`;
        const remaining = result.lockCount > 0 ? `，当前文件共有 ${result.lockCount} 个 Guard 锁` : "";
        const legacy = result.legacyLockPresent && !result.legacyLockRemoved ? "，检测到旧锁并已保留" : "";
        return `🔒 ${name}: ${result.inserted ? "已添加本 Guard 锁" : result.removed ? "已移除本 Guard 锁" : "本 Guard 锁无变化"}${remaining}${legacy}`;
    });
}

type GuardConversationLoader = typeof loadConversationData;
let guardConversationLoader: GuardConversationLoader = loadConversationData;
let guardConversationIdResolver: typeof resolveConversationId = resolveConversationId;

type GuardCheckRunner = typeof runGuardCheck;
let guardCheckRunner: GuardCheckRunner = runGuardCheck;

export function __testSetStageGuardConversationLoader(loader?: GuardConversationLoader): void {
    guardConversationLoader = loader || loadConversationData;
}

export function __testSetStageGuardConversationIdResolver(resolver?: typeof resolveConversationId): void {
    guardConversationIdResolver = resolver || resolveConversationId;
}

async function resolveGuardIdentity(conversationId: string, dataChain: DataChain, cachedOnly = false): Promise<string> {
    if (dataChain !== "windsurf" || !conversationId.trim()) return conversationId.trim();
    const cached = resolveCachedDevinIdentity(conversationId.trim());
    if (cachedOnly) return cached;
    return await guardConversationIdResolver(cached, dataChain) || "";
}

async function findEquivalentGuards(conversationId: string, dataChain: DataChain, stageId?: string, childScopeId?: string): Promise<GuardState[]> {
    const states = dataChain === "windsurf" ? listGuardStates() : listGuardStates(conversationId);
    const candidates: GuardState[] = [];
    for (const state of states) {
        if (stageId !== undefined && state.stageId !== stageId.trim()) continue;
        if (childScopeId !== undefined && state.childScopeId !== normalizeChildScopeId(childScopeId)) continue;
        if (state.conversationId === conversationId) {
            candidates.push(state);
        } else if (dataChain === "windsurf" && state.chain === "windsurf"
            && await resolveGuardIdentity(state.conversationId, dataChain, true) === conversationId) {
            candidates.push(state);
        }
    }
    return candidates;
}

export function __testSetStageGuardCheckRunner(runner?: GuardCheckRunner): void {
    guardCheckRunner = runner || runGuardCheck;
}

async function resolveGuardConversationId(params: z.infer<typeof StageGuardSchema>) {
    const dataChain = resolveDataChain(params);
    const loaded = await guardConversationLoader(dataChain, params.conversationId, {
        link: "summary",
        source: "cache",
        includeRounds: false,
    });
    return {
        conversationId: loaded?.conversationId || await resolveGuardIdentity(params.conversationId || "", dataChain),
        dataChain: loaded?.chainUsed || dataChain,
        roundsLength: loaded?.roundCount ?? loaded?.rounds.length ?? 0,
        cacheAvailable: Boolean(loaded),
    };
}

// ============= Action Handlers =============

function validateTargetFiles(files: string[], requireAbsolute: boolean): string[] {
    const errors: string[] = [];
    for (const file of files) {
        if (!file.trim() || file.includes("\0")) {
            errors.push("目标文件路径为空或含无效字符");
            continue;
        }
        if (requireAbsolute && !path.isAbsolute(file)) {
            errors.push(`目标文件须提供完整绝对路径: ${file}`);
            continue;
        }
        try {
            if (!fs.statSync(file).isFile()) {
                errors.push(`目标路径须为普通文件: ${file}`);
                continue;
            }
            fs.accessSync(file, fs.constants.R_OK);
        } catch (error) {
            errors.push(`目标文件不存在或不可读: ${file} (${error instanceof Error ? error.message : String(error)})`);
        }
    }
    return errors;
}

function comparableTargetFiles(files: string[]): string[] {
    return [...new Set(files.map(file => {
        const absolute = path.resolve(file.trim());
        return process.platform === "win32" ? absolute.toLowerCase() : absolute;
    }))].sort();
}

function targetBindingErrors(params: z.infer<typeof StageGuardSchema>, state: GuardState): string[] {
    const errors: string[] = [];
    for (const [name, requested, registered] of [
        ["taskFiles", params.taskFiles, state.taskFiles],
        ["planFiles", params.planFiles, state.planFiles],
    ] as const) {
        if (requested !== undefined && JSON.stringify(comparableTargetFiles(requested)) !== JSON.stringify(comparableTargetFiles(registered))) {
            errors.push(`${name} 与原Guard绑定不一致，仍保留原目标: ${registered.join("；") || "(无)"}`);
        }
    }
    if (params.scopeSelectors !== undefined
        && JSON.stringify(normalizeScopeSelectors(params.scopeSelectors).sort()) !== JSON.stringify(normalizeScopeSelectors(state.scopeSelectors).sort())) {
        errors.push(`scopeSelectors 与原Guard绑定不一致: ${state.scopeSelectors.join("；") || "(无)"}`);
    }
    return errors;
}

function targetBindingLines(state: Pick<GuardState, "taskFiles" | "planFiles" | "stageId">): string[] {
    return [
        `📋 审查阶段: ${state.stageId || "单文件完整任务"}`,
        `📄 任务完整路径: ${state.taskFiles.join("；")}`,
        state.planFiles.length ? `📄 计划完整路径: ${state.planFiles.join("；")}` : "",
    ].filter(Boolean);
}

async function handleStart(params: z.infer<typeof StageGuardSchema>) {
    const taskFiles = params.taskFiles?.map(file => file.trim());
    if (!taskFiles || taskFiles.length === 0) {
        return text("❌ start 操作需要 taskFiles 参数（至少 1 个 Task.md 路径）");
    }

    const planFiles = (params.planFiles || []).map(file => file.trim());
    const stageId = params.stageId?.trim() || "";
    const scopeSelectors = normalizeScopeSelectors(params.scopeSelectors);
    const targetErrors = validateTargetFiles([...taskFiles, ...planFiles], true);
    if (planFiles.length > 0 && !stageId) targetErrors.push("有Plan/Task的工程须明确stageId，指向本次要审的具体阶段");
    if (targetErrors.length === 0) {
        const requestedPlans = comparableTargetFiles(planFiles);
        for (const declaredPlan of findDeclaredGuardPlanFiles(taskFiles)) {
            if (!requestedPlans.includes(comparableTargetFiles([declaredPlan])[0])) {
                targetErrors.push(`Task明确声明了目标计划，请在planFiles中显式绑定: ${declaredPlan}`);
            }
        }
    }
    if (targetErrors.length === 0) targetErrors.push(...validateGuardTargetScope(taskFiles, planFiles, stageId, scopeSelectors));
    if (targetErrors.length) return text(`❌ 审查目标需要补齐，尚未注册或替换Guard:\n${targetErrors.map(error => `  - ${error}`).join("\n")}`);

    const hasExplicitStartBoundary = Boolean(params.conversationId?.trim() && Number.isFinite(params.startRound) && (params.startRound || 0) > 0);
    const resolved = hasExplicitStartBoundary
        ? { conversationId: await resolveGuardIdentity(params.conversationId!, resolveDataChain(params)), dataChain: resolveDataChain(params), roundsLength: 0, cacheAvailable: false }
        : await resolveGuardConversationId(params);
    if (!resolved.conversationId) {
        return text(`❌ 无法通过当前宿主链路确定要守卫的对话`);
    }
    if (!hasExplicitStartBoundary && params.startRound === undefined && !resolved.cacheAvailable) {
        return text("❌ Stage Guard start 不读取对话正文；当前没有可用 fetch 缓存元数据，请先 fetch 或显式传 startRound。");
    }
    const conversationId = resolved.conversationId;
    if (params.childScopeId !== undefined && scopeSelectors.length === 0) {
        return text("❌ childScopeId 必须同时提供至少一个非空 scopeSelectors，job_id 本身不能定义审核范围。");
    }
    const childScopeId = normalizeChildScopeId(params.childScopeId);

    const equivalents = await findEquivalentGuards(conversationId, resolved.dataChain, stageId, childScopeId);
    if (equivalents.length > 1) {
        return text(`❌ 同一对话别名对应多个活跃 Guard，拒绝覆盖，请先按原始身份处理冲突。\n${formatAmbiguousGuardCandidates(equivalents)}`);
    }
    const existing = equivalents[0];
    if (existing) {
        if (!params.force) {
            return text([
                "⚠️ 同一 GuardKey 已有活跃 Guard，未覆盖现有状态。",
                `📌 ${formatGuardIdentity(existing)}`,
                "如确认要替换，请显式传 force=true。",
            ].join("\n"));
        }
        const oldLockResults = existing.taskFiles.map(file => ({ file, result: removeLockMark(file, existing) }));
        if (oldLockResults.some(item => !item.result.ok)) {
            return text([
                "❌ force 覆盖前未能完整移除旧 Guard 锁，已保留旧状态以便恢复。",
                ...summarizeLockResults(oldLockResults),
            ].join("\n"));
        }
        if (!clearGuardState(existing)) {
            return text("❌ force 覆盖前未能清理旧 Guard 状态，已停止替换以保护现有 Guard。");
        }
    }

    // 自动获取当前轮次作为 startRound 默认值
    // 一轮 = 用户消息 + 模型所有内容，start 所在的这一轮也包含在内
    let startRound = params.startRound || 0;
    if (!startRound) startRound = Math.max(resolved.roundsLength, 1);
    if (!startRound) startRound = 1;

    // 创建 guard 状态
    const state: GuardState = {
        active: true,
        guardId: createGuardId(),
        conversationId,
        chain: resolved.dataChain,
        modelChain: resolveModelChain(params),
        stageId,
        childScopeId,
        scopeSelectors,
        taskFiles: taskFiles.map(file => path.resolve(file)),
        planFiles: planFiles.map(file => path.resolve(file)),
        startRound,
        startedAt: new Date().toISOString(),
        checkHistory: [],
    };
    writeGuardState(state);

    // 在所有 taskFile 头部插入当前 Guard 的独立 🔒 锁块。
    const lockResults = taskFiles.map(file => ({ file, result: insertLockMark(file, state) }));

    const lines: string[] = [
        `🛡 Stage Guard 已激活`,
        `🆔 Guard: ${state.guardId}`,
        state.stageId ? `📋 Stage: ${state.stageId}` : "",
        `🧩 子范围: ${state.childScopeId}`,
        state.scopeSelectors.length > 0 ? `🎯 审核选择器: ${state.scopeSelectors.join("；")}` : "",
        ...targetBindingLines(state),
        ...summarizeLockResults(lockResults),
        `🔗 对话链路: ${resolved.dataChain}`,
        `🧠 模型链路: ${state.modelChain || DEFAULT_CHAIN}`,
        state.startRound ? `⏱ 起始轮次: ${state.startRound}` : "",
        ``,
        `⚠️ 完成任务后请调用 stage_guard(action="check") 进行验证`,
    ].filter(Boolean);

    return text(lines.join("\n"));
}

function isBackgroundTaskAborted(taskContext?: Pick<BackgroundTaskContext, "isCancelled" | "isSettled">): boolean {
    return Boolean(taskContext?.isCancelled() || taskContext?.isSettled());
}

function formatAbortedGuardCheckText(taskContext?: Pick<BackgroundTaskContext, "isCancelled" | "isSettled">): ReturnType<typeof text> {
    if (taskContext?.isCancelled()) {
        return text("🛑 Stage Guard 后台检查已取消，未写入 Guard 报告或状态");
    }
    return text("🛑 Stage Guard 后台检查已结束，已跳过 Guard 报告和状态写回");
}

interface StageGuardCheckResumePayloadV1 {
    version: 1;
    conversationId: string;
    stageId: string;
    guardStartedAt: string;
    chain: z.infer<typeof StageGuardSchema>["chain"];
    dataChain?: z.infer<typeof StageGuardSchema>["dataChain"];
    modelChain?: z.infer<typeof StageGuardSchema>["modelChain"];
    appealNote?: string;
    evidence?: string;
    evidenceFiles?: string[];
    evidenceAssets?: z.infer<typeof StageGuardSchema>["evidenceAssets"];
    visualReview?: string;
    evidenceIndexMode?: z.infer<typeof StageGuardSchema>["evidenceIndexMode"];
    executionEvidenceRole?: z.infer<typeof StageGuardSchema>["executionEvidenceRole"];
    evidenceRevision?: string;
}

interface StageGuardCheckResumePayloadV2 extends Omit<StageGuardCheckResumePayloadV1, "version"> {
    version: 2;
    guardId: string;
    taskFiles?: string[];
    planFiles?: string[];
    childScopeId: string;
    scopeSelectors: string[];
}

type StageGuardCheckResumePayload = StageGuardCheckResumePayloadV1 | StageGuardCheckResumePayloadV2;

interface StageGuardPassReceiptV1 {
    version: 1;
    taskId: string;
    conversationId: string;
    stageId: string;
    guardStartedAt: string;
    checkedAt: string;
    taskFiles: string[];
    summary: string;
    selfReferenceResolved: boolean;
    reportPath?: string;
    evidenceIndexManifestPath?: string;
}

interface StageGuardPassReceiptV2 extends Omit<StageGuardPassReceiptV1, "version"> {
    version: 2;
    guardId: string;
    childScopeId: string;
    scopeSelectors: string[];
}

type StageGuardPassReceipt = StageGuardPassReceiptV1 | StageGuardPassReceiptV2;

function guardPassReceiptPath(taskId: string): string {
    return path.join(DATA_ROOT, "tasks", `${taskId}.guard-pass`);
}

function writeGuardPassReceipt(receipt: StageGuardPassReceipt): void {
    writeJsonAtomic(guardPassReceiptPath(receipt.taskId), receipt);
}

function readGuardPassReceipt(taskId: string): StageGuardPassReceipt | null {
    try {
        const parsed = JSON.parse(fs.readFileSync(guardPassReceiptPath(taskId), "utf8")) as StageGuardPassReceipt;
        if (
            (parsed.version !== 1 && parsed.version !== 2)
            || parsed.taskId !== taskId
            || typeof parsed.conversationId !== "string"
            || typeof parsed.stageId !== "string"
            || typeof parsed.guardStartedAt !== "string"
            || !Array.isArray(parsed.taskFiles)
            || typeof parsed.summary !== "string"
        ) {
            return null;
        }
        if (parsed.version === 2 && (
            typeof (parsed as StageGuardPassReceiptV2).guardId !== "string"
            || typeof (parsed as StageGuardPassReceiptV2).childScopeId !== "string"
            || !Array.isArray((parsed as StageGuardPassReceiptV2).scopeSelectors)
        )) return null;
        return parsed;
    } catch {
        return null;
    }
}

function finalizeGuardPassReceipt(receipt: StageGuardPassReceipt, recovered: boolean): string {
    const childScopeId = receipt.version === 2 ? receipt.childScopeId : "main";
    const currentState = readGuardState(receipt.conversationId, receipt.stageId, childScopeId);
    const receiptMatchesCurrent = Boolean(currentState
        && currentState.startedAt === receipt.guardStartedAt
        && currentState.stageId === receipt.stageId
        && currentState.childScopeId === normalizeChildScopeId(childScopeId)
        && (receipt.version === 1 || currentState.guardId === receipt.guardId));
    if (currentState && !receiptMatchesCurrent) {
        throw new Error("Guard PASS receipt 已过期，拒绝清理较新的 Guard 状态");
    }
    const receiptState: GuardState = currentState || {
        active: false,
        guardId: receipt.version === 2 ? receipt.guardId : `receipt:${receipt.conversationId}:${receipt.guardStartedAt}`,
        conversationId: receipt.conversationId,
        stageId: receipt.stageId,
        childScopeId: normalizeChildScopeId(childScopeId),
        scopeSelectors: receipt.version === 2 ? [...receipt.scopeSelectors] : [],
        taskFiles: [...receipt.taskFiles],
        planFiles: [],
        startRound: 0,
        startedAt: receipt.guardStartedAt,
        checkHistory: [],
    };
    const lockResults = receipt.taskFiles.map(file => ({
        file,
        result: removeLockMark(file, receiptState),
    }));
    if (lockResults.some(item => !item.result.ok)) {
        throw new Error("Guard PASS receipt 未能完整移除本 Guard 锁，已保留 Guard 状态便于恢复");
    }
    const remainingLocks = lockResults.reduce((sum, item) => sum + Math.max(0, item.result.lockCount), 0);
    if (currentState && !clearGuardState(currentState)) {
        throw new Error("Guard PASS receipt 未能清理本 Guard 状态，已停止收口");
    }
    return [
        "🛡 Stage Guard 检查: ✅ 通过",
        `📊 ${receipt.summary}`,
        receipt.selfReferenceResolved
            ? "⚠️ 已自动识别 Guard 自指收口项：实质证据已充分，缺口仅是 Guard 通过后才能写入的后置记录"
            : "",
        recovered ? "♻️ 已从持久化 PASS receipt 完成幂等收口，未重复调用审核模型" : "",
        `🔓 本 Guard 锁已移除${remainingLocks > 0 ? `，相关文件仍有 ${remainingLocks} 个其它 Guard 锁` : ""}`,
        ...summarizeLockResults(lockResults),
        receipt.reportPath ? `📄 详细报告: ${receipt.reportPath}` : "",
        receipt.evidenceIndexManifestPath ? `🧾 外部证据索引: ${receipt.evidenceIndexManifestPath}` : "",
    ].filter(Boolean).join("\n");
}

function buildStageGuardCheckResumePayload(
    params: z.infer<typeof StageGuardSchema>,
    state: GuardState,
    evidenceRevision?: string,
): StageGuardCheckResumePayload {
    return {
        version: 2,
        conversationId: state.conversationId,
        stageId: state.stageId || "",
        guardStartedAt: state.startedAt,
        guardId: state.guardId,
        taskFiles: [...state.taskFiles],
        planFiles: [...state.planFiles],
        childScopeId: state.childScopeId,
        scopeSelectors: [...state.scopeSelectors],
        chain: params.chain,
        dataChain: params.dataChain,
        modelChain: params.modelChain,
        appealNote: params.appealNote,
        evidence: params.evidence,
        evidenceFiles: params.evidenceFiles ? [...params.evidenceFiles] : undefined,
        evidenceAssets: params.evidenceAssets ? params.evidenceAssets.map(asset => ({ ...asset })) : undefined,
        visualReview: params.visualReview,
        evidenceIndexMode: params.evidenceIndexMode,
        executionEvidenceRole: params.executionEvidenceRole || "required",
        evidenceRevision,
    };
}

function normalizeOptionalText(value?: string): string | undefined {
    const normalized = value?.trim();
    return normalized || undefined;
}

function normalizeStringList(values?: string[]): string[] | undefined {
    const normalized = [...new Set((values || []).map(value => value.trim()).filter(Boolean))].sort();
    return normalized.length > 0 ? normalized : undefined;
}

function normalizeEvidenceFiles(files?: string[]): string[] | undefined {
    const normalized = [...new Set((files || [])
        .map(file => normalizeOptionalText(file))
        .filter((file): file is string => Boolean(file))
        .map(file => path.resolve(file)))].sort();
    return normalized.length > 0 ? normalized : undefined;
}

function normalizeEvidenceAssets(
    assets?: z.infer<typeof StageGuardSchema>["evidenceAssets"],
): Array<Record<string, unknown>> | undefined {
    const byHash = new Map<string, Record<string, unknown>>();
    for (const asset of assets || []) {
        const normalized = {
            path: path.resolve(asset.path.trim()),
            ...(asset.visualReview ? { visualReview: path.resolve(asset.visualReview) } : {}),
            label: normalizeOptionalText(asset.label),
            type: normalizeOptionalText(asset.type),
            role: normalizeOptionalText(asset.role),
            range: normalizeOptionalText(asset.range),
            maxChars: asset.maxChars,
        };
        const hash = stableJsonHash(normalized);
        if (!byHash.has(hash)) byHash.set(hash, normalized);
    }
    return byHash.size > 0
        ? [...byHash.entries()].sort(([left], [right]) => left.localeCompare(right)).map(([, asset]) => asset)
        : undefined;
}

function makeStageGuardCheckTaskId(
    params: z.infer<typeof StageGuardSchema>,
    state: GuardState,
    evidenceRevision?: string,
): string {
    const effectiveModelChain = params.modelChain
        ? resolveModelChain(params)
        : (state.modelChain || resolveModelChain(params));
    const normalizedInput = {
        version: 2,
        guardId: state.guardId,
        conversationId: state.conversationId,
        stageId: state.stageId,
        childScopeId: state.childScopeId,
        scopeSelectors: normalizeStringList(state.scopeSelectors),
        dataChain: resolveDataChain(params),
        modelChain: effectiveModelChain,
        appealNote: normalizeOptionalText(params.appealNote),
        evidence: normalizeOptionalText(params.evidence),
        evidenceFiles: normalizeEvidenceFiles(params.evidenceFiles),
        evidenceAssets: normalizeEvidenceAssets(params.evidenceAssets),
        ...(params.visualReview ? { visualReview: path.resolve(params.visualReview) } : {}),
        evidenceIndexMode: params.evidenceIndexMode || "auto",
        executionEvidenceRole: params.executionEvidenceRole || "required",
        evidenceRevision: evidenceRevision || stableJsonHash(guardEvidenceRevision(params, state)),
    };
    const guardKey = stableJsonHash({ guardId: state.guardId }).slice(0, 24);
    return `stage-guard-check-${guardKey}-${stableJsonHash(normalizedInput)}`;
}

export function guardEvidenceRevision(params: z.infer<typeof StageGuardSchema>, state: GuardState): unknown {
    const declared = resolveGuardEvidenceDeclarations({ taskFiles: state.taskFiles, stageId: state.stageId, childScopeId: state.childScopeId, visualReview: params.visualReview, assets: [
        ...(params.evidenceFiles || []).map(filePath => ({ path: filePath })), ...(params.evidenceAssets || []),
    ] });
    const paths = [...new Set([...state.taskFiles, ...state.planFiles, ...declared.assets.filter(asset => !asset.visualReview).map(asset => asset.path)])].sort();
    const reviews = declared.assets.flatMap<Record<string, unknown>>(asset => {
        if (!asset.visualReview) return [];
        const pair = { image: asset.path, report: asset.visualReview };
        try {
            const { sourceSha256, reviewSha256 } = readGuardVisualReview(asset.path, asset.visualReview);
            return [{ ...pair, sourceSha256, reviewSha256 }];
        } catch (error) {
            const statFingerprint = (target: string) => {
                try {
                    const st = fs.lstatSync(target);
                    return { size: st.size, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, ino: st.ino };
                } catch (statErr) {
                    return { error: (statErr as NodeJS.ErrnoException).code || "unreadable" };
                }
            };
            return [{ ...pair, sourceSha256: null, reviewSha256: null, imageStat: statFingerprint(asset.path), reportStat: statFingerprint(asset.visualReview), error: String(error) }];
        }
    });
    return { declarations: declared.declarations, gaps: declared.gaps, ...(reviews.length ? { reviews } : {}), files: paths.map(filePath => {
        try {
            const linkStat = fs.lstatSync(filePath);
            const isSymbolicLink = linkStat.isSymbolicLink();
            const stat = isSymbolicLink ? fs.statSync(filePath) : linkStat;
            let sha256: string | undefined;
            if (stat.isFile() && stat.size <= 2 * 1024 * 1024) {
                const descriptor = fs.openSync(filePath, "r");
                try {
                    const buffer = Buffer.alloc(stat.size + 1);
                    const count = fs.readSync(descriptor, buffer, 0, buffer.length, 0);
                    if (count !== stat.size) throw new Error("input_revision_changed: file size changed while hashing");
                    if (state.taskFiles.includes(filePath)) {
                        const body = taskBodyForGuardRevision(buffer.subarray(0, count).toString("utf8"), filePath, state.guardId);
                        return { path: filePath, sha256: crypto.createHash("sha256").update(body).digest("hex") };
                    }
                    sha256 = crypto.createHash("sha256").update(buffer.subarray(0, count)).digest("hex");
                } finally { fs.closeSync(descriptor); }
            }
            return { path: filePath, isSymbolicLink, size: stat.size, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs, ino: stat.ino, sha256 };
        } catch (error) { return { path: filePath, error: (error as NodeJS.ErrnoException).code || "unreadable" }; }
    }) };
}

function isStageGuardCheckResumePayload(value: unknown): value is StageGuardCheckResumePayload {
    if (!value || typeof value !== "object") return false;
    const payload = value as Partial<StageGuardCheckResumePayload>;
    const isBasePayload = (payload.version === 1 || payload.version === 2)
        && typeof payload.conversationId === "string"
        && typeof payload.stageId === "string"
        && typeof payload.guardStartedAt === "string";
    if (!isBasePayload || (payload.executionEvidenceRole !== undefined && payload.executionEvidenceRole !== "required" && payload.executionEvidenceRole !== "reference")) return false;
    return payload.version !== 2 || (
        typeof payload.guardId === "string"
        && typeof payload.childScopeId === "string"
        && Array.isArray(payload.scopeSelectors)
    );
}

function buildStageGuardCheckParamsFromPayload(payload: StageGuardCheckResumePayload): z.infer<typeof StageGuardSchema> {
    return {
        action: "check",
        conversationId: payload.conversationId,
        stageId: payload.stageId,
        childScopeId: payload.version === 2 ? payload.childScopeId : "main",
        scopeSelectors: payload.version === 2 ? [...payload.scopeSelectors] : undefined,
        chain: payload.chain || DEFAULT_CHAIN,
        dataChain: payload.dataChain,
        modelChain: payload.modelChain,
        appealNote: payload.appealNote,
        evidence: payload.evidence,
        evidenceFiles: payload.evidenceFiles ? [...payload.evidenceFiles] : undefined,
        evidenceAssets: payload.evidenceAssets ? payload.evidenceAssets.map(asset => ({ ...asset })) : undefined,
        visualReview: payload.visualReview,
        evidenceIndexMode: payload.evidenceIndexMode,
        executionEvidenceRole: payload.executionEvidenceRole || "required",
        background: false,
    };
}

function resumePayloadMatchesState(state: GuardState, payload: StageGuardCheckResumePayload): boolean {
    return state.stageId === payload.stageId
        && state.startedAt === payload.guardStartedAt
        && state.childScopeId === normalizeChildScopeId(payload.version === 2 ? payload.childScopeId : "main")
        && (payload.version === 1 || state.guardId === payload.guardId);
}

function receiptMatchesPayload(receipt: StageGuardPassReceipt, payload: StageGuardCheckResumePayload): boolean {
    if (receipt.conversationId !== payload.conversationId
        || receipt.stageId !== payload.stageId
        || receipt.guardStartedAt !== payload.guardStartedAt) return false;
    if (receipt.version === 1 || payload.version === 1) return true;
    return receipt.guardId === payload.guardId && receipt.childScopeId === payload.childScopeId;
}

function findCommittedCheckFromSameRun(
    taskId: string,
    taskStartedAt: string,
    state: GuardState,
): GuardCheckHistoryItem | null {
    const exact = [...state.checkHistory].reverse().find(item => item.taskId === taskId);
    if (exact) return exact;
    const startedAtMs = Date.parse(taskStartedAt);
    if (!Number.isFinite(startedAtMs)) return null;
    const legacyCandidates = state.checkHistory.filter(item => (
        !item.taskId
        && Number.isFinite(Date.parse(item.checkedAt))
        && Date.parse(item.checkedAt) >= startedAtMs
    ));
    if (legacyCandidates.length > 1) {
        throw new Error("Guard 恢复发现多条缺少 taskId 的历史结果，无法安全判定同一次检查");
    }
    return legacyCandidates[0] || null;
}

function formatRecoveredCommittedGuardCheck(
    state: GuardState,
    history: GuardCheckHistoryItem,
): string {
    if (history.result === "pass") {
        throw new Error("Guard 历史已记录 PASS，但 Guard 状态仍存在；恢复时无法安全对账");
    }
    const maxChecks = 3;
    const lines = [
        `🛡 Stage Guard 检查: ❌ 未通过（第 ${history.checkNumber} 次）`,
        ``,
        `📊 ${history.summary}`,
    ];
    if (history.missingItems.length > 0) {
        lines.push(``, `遗漏 ${history.missingItems.length} 项:`);
        history.missingItems.forEach((item, index) => {
            lines.push(`${index + 1}. ${item}`);
        });
    }
    lines.push(
        ``,
        `♻️ 检测到同一次 Guard 检查结果已写入历史，本次恢复未重复调用模型，也未重复追加检查记录。`,
    );
    if (history.checkNumber >= maxChecks) {
        lines.push(
            ``,
            `⛔ 已连续 ${maxChecks} 次未通过，请上报用户裁定。`,
            `用户可查看现有报告或补齐证据后再决定下一步。`,
        );
    } else {
        lines.push(
            ``,
            `⚠️ 请补充遗漏项后再次调用 stage_guard(action="check")`,
            `（如认为 Flash 误判，可传入 appealNote 说明理由）`,
        );
    }
    return lines.join("\n");
}

registerBackgroundTaskRecoveryHandler("stage-guard-check", async (task) => {
    if (!isStageGuardCheckResumePayload(task.resumePayload)) {
        throw new Error("stage-guard-check 缺少可恢复的 conversationId/stageId/guardStartedAt payload");
    }
    const payload = task.resumePayload;
    return {
        mode: "resume",
        run: async (taskContext) => {
            const passReceipt = readGuardPassReceipt(task.id);
            if (passReceipt) {
                if (!receiptMatchesPayload(passReceipt, payload)) {
                    throw new Error("Guard PASS receipt 与恢复 payload 不匹配");
                }
                return finalizeGuardPassReceipt(passReceipt, true);
            }
            const state = readGuardState(
                payload.conversationId,
                payload.stageId,
                payload.version === 2 ? payload.childScopeId : "main",
            );
            if (!state) {
                throw new Error("Guard 状态缺失，无法安全恢复；请人工确认后重新执行 stage_guard(check)");
            }
            if (!resumePayloadMatchesState(state, payload)) {
                throw new Error("Guard 状态与恢复 payload 不匹配，无法安全恢复本次检查");
            }
            const committed = findCommittedCheckFromSameRun(task.id, task.startedAt, state);
            if (committed) {
                return formatRecoveredCommittedGuardCheck(state, committed);
            }
            const response = await handleCheck(
                buildStageGuardCheckParamsFromPayload(payload),
                true,
                taskContext,
                state,
            );
            return responseText(response);
        },
    };
});

async function handleCheck(
    params: z.infer<typeof StageGuardSchema>,
    backgroundModel = false,
    taskContext?: Pick<BackgroundTaskContext, "taskId" | "isCancelled" | "isSettled" | "updateProgress">,
    expectedGuard?: GuardState,
): Promise<ReturnType<typeof text>> {
    if (params.taskId && (params.action === "preflight" || params.reuseTaskId)) {
        return text("taskId 只用来查询原任务。要补材料或预检，请只用 reuseTaskId，不要同时传 taskId。");
    }
    if (params.taskId) {
        const task = await waitForBackgroundTask(params.taskId, params.waitSeconds || 0);
        return text(formatBackgroundTask(task));
    }

    const decision = decideBackground(params.background, resolveModelChain(params), "never");

    const resolvedGuard = await resolveActiveGuard(params);
    if ("error" in resolvedGuard) return text(resolvedGuard.error);
    const { state, conversationId: convId } = resolvedGuard;
    if (expectedGuard && state.guardId !== expectedGuard.guardId) return staleGuardCheckText();
    const bindingErrors = targetBindingErrors(params, state);
    if (bindingErrors.length) return text(`❌ 检查目标与原注册冲突，原Guard未变:\n${bindingErrors.map(error => `  - ${error}`).join("\n")}`);
    const targetErrors = validateTargetFiles([...state.taskFiles, ...state.planFiles], false);
    if (targetErrors.length === 0) targetErrors.push(...validateGuardTargetScope(state.taskFiles, state.planFiles, state.stageId, state.scopeSelectors));
    if (targetErrors.length && params.action !== "preflight") return text(`🛡 审查目标不可用，尚未调用模型，原Guard保持:\n${targetErrors.map(error => `  - ${error}`).join("\n")}`);
    if (isBackgroundTaskAborted(taskContext)) {
        return formatAbortedGuardCheckText(taskContext);
    }
    let reuseNotice = "";
    if (params.reuseTaskId && !taskContext) {
        const previous = peekGuardCheckTask(params.reuseTaskId);
        const merged = mergeGuardEvidenceReuse({
            guard: state, reuseTaskId: params.reuseTaskId, previousTask: previous, updates: params,
            defaultMaxChars: guardIndexLimits().file,
            hasPassReceipt: Boolean(previous && fs.existsSync(guardPassReceiptPath(previous.id))),
        });
        if (!merged.ok) return text(`未沿用上次材料：${merged.message}（${merged.code}）未发起新审核。`);
        if (!isStageGuardCheckResumePayload(previous?.resumePayload)) return text("原检查没有完整的材料清单，请用普通 check。");
        const base = buildStageGuardCheckParamsFromPayload(previous.resumePayload);
        const sourceChanged = stableJsonHash(guardEvidenceRevision(base, state)) !== merged.previousEvidenceRevision;
        params = {
            ...params, reuseTaskId: undefined,
            evidenceFiles: merged.evidenceFiles, evidenceAssets: merged.evidenceAssets, evidence: merged.evidence,
            evidenceIndexMode: merged.evidenceIndexMode, executionEvidenceRole: merged.executionEvidenceRole,
            visualReview: params.visualReview || base.visualReview,
            modelChain: params.modelChain || base.modelChain,
        };
        const changedCount = merged.changes.length + Number(params.visualReview !== base.visualReview);
        reuseNotice = `沿用上次材料清单，补交 ${changedCount} 项。${sourceChanged
            ? "原文件已有变化，以本次重新读取的内容为准，不沿用旧结论。" : "仍按原必读范围核实。"}`;
    }
    const checkEvidence = resolveGuardEvidenceDeclarations({ taskFiles: state.taskFiles, stageId: state.stageId, childScopeId: state.childScopeId, visualReview: params.visualReview, assets: [
        ...(params.evidenceFiles || []).map(filePath => ({ path: filePath })), ...(params.evidenceAssets || []),
    ] });
    if (params.action === "preflight" || checkEvidence.gaps.length) {
        return text([reuseNotice, await previewGuardEvidence(state, {
            assets: checkEvidence.assets, gaps: [...targetErrors, ...checkEvidence.gaps.map(gap => "原件声明不完整：" + gap)],
            model: params.modelChain ? resolveModelChain(params) : state.modelChain || resolveModelChain(params),
            evidence: params.evidence, appealNote: params.appealNote, evidenceIndexMode: params.evidenceIndexMode,
            executionEvidenceRole: params.executionEvidenceRole,
        })].filter(Boolean).join("\n"));
    }
    const activeCheck = findActiveBackgroundTaskByPrefix(`stage-guard-check-${stableJsonHash({ guardId: state.guardId }).slice(0, 24)}-`);
    if (activeCheck && activeCheck.id !== taskContext?.taskId) {
        const owner = activeCheck.resumePayload as Partial<StageGuardCheckResumePayloadV2> | undefined;
        if (activeCheck.kind !== "stage-guard-check" || owner?.guardId !== state.guardId || owner.conversationId !== state.conversationId || owner.stageId !== state.stageId || owner.childScopeId !== state.childScopeId || owner.guardStartedAt !== state.startedAt) return text(`🛡 在途检查身份冲突，未发起新模型：${activeCheck.id}`);
        return text(["🛡 本Guard已有检查进行中，继续使用原任务，未重复调用模型。", `🆔 taskId: ${activeCheck.id}`, ...targetBindingLines(state), "材料变更保留在文件中，先查询原检查终态，再核对是否需要新检查。"].join("\n"));
    }
    const referenceWithRequired = params.executionEvidenceRole === "reference" && checkEvidence.assets.some(asset => !["reference", "context", "optional"].includes((asset.role || "").trim().toLowerCase()));

    const evidenceRevision = stableJsonHash(guardEvidenceRevision(params, state));
    if (!taskContext) {
        const resumePayload = buildStageGuardCheckResumePayload(params, state, evidenceRevision);
        const taskId = makeStageGuardCheckTaskId(params, state, evidenceRevision);
        const existingTask = getBackgroundTask(taskId);
        if (existingTask && existingTask.kind !== "stage-guard-check") {
            return text(`❌ Stage Guard 后台任务 taskId 冲突，已有任务类型为 ${existingTask.kind}`);
        }
        const task = existingTask || startBackgroundTask("stage-guard-check", async (backgroundTaskContext) => {
            const result = await handleCheck(
                {
                    ...params,
                    background: false,
                    taskId: undefined,
                    waitSeconds: undefined,
                    conversationId: state.conversationId,
                    stageId: state.stageId,
                    childScopeId: state.childScopeId,
                    scopeSelectors: [...state.scopeSelectors],
                },
                backgroundModel || decision.useBackground,
                backgroundTaskContext,
                state,
            );
            return responseText(result);
        }, {
            taskId,
            resumePayload: resumePayload as unknown as ResumePayloadValue,
        });
        if (!decision.useBackground) {
            const settled = await waitForBackgroundTask(task.id, 45);
            if (settled?.status === "done") return text([reuseNotice, existingTask ? "输入未变，显示同一任务结果，未重复送审。" : "", settled.result || "🛡 检查已结束，请用原taskId读取完整结果"].filter(Boolean).join("\n"));
            return text([reuseNotice, "🛡 本次检查已保存为同一持久任务，尚未返回通过结论。", `🆔 taskId: ${task.id}`, formatBackgroundTask(settled || task), "继续查询原taskId，不重新创建检查。"].filter(Boolean).join("\n"));
        }
        return text([
            "🚀 Stage Guard 检查已转入后台任务",
            reuseNotice,
            existingTask ? "♻️ 已复用相同 Guard 与规范化输入的已有后台任务" : "",
            decision.auto ? "（未显式指定 background，已自动转后台；如需同步请传 background=false）" : "",
            `🆔 taskId: ${task.id}`,
            ...targetBindingLines(state),
            `🧠 modelChain: ${resolveModelChain(params)}`,
            "💡 后续调用 stage_guard(action=\"check\", taskId=\"...\") 查询结果",
        ].filter(Boolean).join("\n"));
    }

    if (state.chain === "windsurf" && !referenceWithRequired) {
        const source = await guardConversationLoader("windsurf", convId, { link: "summary", includeRounds: false });
        try { assertConversationConsumerSourceComplete(source); }
        catch { return text("🛡 Stage Guard 检查未完成：WSF 原文证据不可用、过期或不完整，未调用模型，也未写入检查结果或 PASS receipt。"); }
    }

    // 调用 Flash 比对引擎
    const effectiveState = { ...state, modelChain: params.modelChain ? resolveModelChain(params) : (state.modelChain || resolveModelChain(params)) };
    const originalPayload = getBackgroundTask(taskContext.taskId)?.resumePayload as StageGuardCheckResumePayload | undefined;
    const expectedEvidenceRevision = originalPayload?.evidenceRevision || evidenceRevision;
    const evidenceAssets = [
        ...(params.evidenceFiles || []).map(filePath => ({ path: filePath })),
        ...(params.evidenceAssets || []),
    ];
    if (taskContext?.taskId && !bindBackgroundTaskDiagnostics(taskContext.taskId, {
        guardId: state.guardId, conversationId: state.conversationId, stageId: state.stageId, childScopeId: state.childScopeId,
    })) {
        return text("🛡 后台Guard诊断关联未建立，本次未调用模型；请保留原task并核对诊断存储。");
    }
    const diagnosticCalls = new Set<string>();
    let diagnosticLinked = true;
    const retainDiagnostic: NonNullable<Parameters<GuardCheckRunner>[3]>["onCodexDiagnostics"] = diagnostic => {
        if (!taskContext?.taskId || diagnosticCalls.has(diagnostic.callId)) return;
        diagnosticCalls.add(diagnostic.callId);
        if (!appendBackgroundTaskDiagnostic(taskContext.taskId, state.guardId, diagnostic)) diagnosticLinked = false;
    };
    const result = await guardCheckRunner(effectiveState, params.appealNote, params.evidence, {
        background: backgroundModel,
        backgroundTaskId: taskContext?.taskId,
        onCodexDiagnostics: retainDiagnostic,
        evidenceAssets,
        visualReview: params.visualReview,
        evidenceIndexMode: params.evidenceIndexMode,
        executionEvidenceRole: params.executionEvidenceRole || "required",
        hasInputRevisionChanged: () => stableJsonHash(guardEvidenceRevision(params, state)) !== expectedEvidenceRevision,
        isCancelled: taskContext?.isCancelled,
        isSettled: taskContext?.isSettled,
        onProgress: stage => taskContext?.updateProgress({ stage: `guard:${stage}`, detail: `Stage Guard ${stage}` }),
    });
    if (result.codexDiagnostics) retainDiagnostic?.(result.codexDiagnostics);
    const diagnosticNotice = [
        ...targetBindingLines(state),
        result.codexDiagnostics
            ? `🧾 CLI诊断: ${result.codexDiagnostics.manifestPath || result.codexDiagnostics.callId}；事件覆盖=${result.codexDiagnostics.eventCoverage}；观察到的拒绝=${result.codexDiagnostics.rejectedCommandCount}${diagnosticLinked ? "" : "；原task诊断关联保存失败，请保留本路径"}`
            : "",
    ].filter(Boolean).join("\n");
    if (result.cancelled || isBackgroundTaskAborted(taskContext)) {
        return text([responseText(formatAbortedGuardCheckText(taskContext)), diagnosticNotice].filter(Boolean).join("\n"));
    }
    if (!isCurrentGuard(state)) return text([responseText(staleGuardCheckText()), diagnosticNotice].filter(Boolean).join("\n"));

    if (result.passed && stableJsonHash(guardEvidenceRevision(params, state)) !== expectedEvidenceRevision) {
        return text("🛡 送审时文件发生变化，这份结论不能用于新版本。尚未解锁，未计失败；请核清变化后再检查。");
    }
    if (isGuardInfrastructureError(result)) {
        const checkCount = state.checkHistory.length;
        return text([
            `🛡 Stage Guard 检查: ⚠️ 未完成（模型链路失败，未计入未通过次数）`,
            ``,
            `📊 ${result.summary}`,
            result.reportPath ? `📄 详细报告: ${result.reportPath}` : "",
            diagnosticNotice,
            ``,
            `🔍 当前已记录的审查未通过次数仍为 ${checkCount} 次。`,
            `💡 先核对原任务、诊断与在途副作用，明确可重试后再发起新检查；涉及安全拒绝的原动作继续停止。`,
        ].filter(Boolean).join("\n"));
    }

    if (isGuardEvidenceInsufficient(result)) {
        const checkCount = state.checkHistory.length;
        const canReuse = !result.safetyStopped && !result.cancelled && !result.infrastructureError && !result.codexDiagnostics?.rejectedCommandCount;
        const hasExecutionRecordGap = Boolean(
            result.coverage?.executionEvidence?.coverageGaps?.some(gap => gap.startsWith("executionRecord:"))
            || result.coverage?.requiredGaps?.some(gap => gap.startsWith("executionRecord:")),
        ) && params.executionEvidenceRole !== "reference";
        const externalCoverage = result.coverage?.externalEvidence;
        const hasExternalAttachmentGap = externalCoverage
            ? (externalCoverage.partialAssets > 0
                || externalCoverage.unreadAssets > 0
                || externalCoverage.truncated
                || externalCoverage.coverageGaps.length > 0)
            : Boolean(result.attachmentAdvice && !result.attachmentAdvice.includes("0 份只读到部分，0 份未读"));
        const hasAttachmentReuseBoundary = Boolean(result.attachmentAdvice)
            && canReuse
            && (hasExternalAttachmentGap
                || Boolean(result.coverage?.requiredGaps?.some(gap => gap.startsWith("evidenceIndexText:"))));
        return text([
            `🛡 Stage Guard 检查: ⚠️ 未完成（证据不足或截断风险，未计入未通过次数）`,
            ``,
            `📊 ${result.summary}`,
            ...result.missingItems.map((item, index) => `${index + 1}. ${item}`),
            result.attachmentAdvice,
            hasAttachmentReuseBoundary
                ? "🔁 附件补交复用边界：仅新增文件、补充空白名称、调大单项额度或补 visualReview，可保持原设置并沿末行 reuseTaskId 增量补交；若要修改已提交原件的 type、role、range、已有名称或调小额度，请不要传 reuseTaskId，直接发起普通 check（不用重新 start）并一次列齐全部原件及新增项。"
                : "",
            hasExecutionRecordGap
                ? [
                    "🔀 执行记录补审二选一（两种方式互斥，不要混用）：",
                    "  A) 执行聊天仅作参考：不要传 reuseTaskId，直接发起普通 check（不用重新 start），传 executionEvidenceRole=\"reference\" 并一次列出覆盖必检项的全部原始回执（原件+新增，role=\"required\"）。",
                    canReuse
                        ? "  B) 必须核对执行聊天：先补齐执行记录原文，保持原 executionEvidenceRole=\"required\" 与原 evidenceIndexMode 不变，再按末行 reuseTaskId 仅补交新增或变更的材料。"
                        : "  B) 必须核对执行聊天：先补齐执行记录原文后重新发起 check（不用重新 start）。",
                ].join("\n")
                : "",
            result.evidenceInsufficientReason ? `📌 类型: ${result.evidenceInsufficientReason}` : "",
            result.reportPath ? `📄 详细报告: ${result.reportPath}` : "",
            result.evidenceIndexManifestPath ? `🧾 外部证据索引: ${result.evidenceIndexManifestPath}` : "",
            diagnosticNotice,
            ``,
            `🔍 当前已记录的审查未通过次数仍为 ${checkCount} 次。`,
            result.safetyStopped
                ? `💡 原补读或被拒动作继续停止，保留本次诊断并核对拒绝依据与有效安全边界。`
                : "可先用 preflight 看缺件和容量，补齐后直接 check，不用重新 start。",
            canReuse ? guardEvidenceReuseMarker(taskContext.taskId) : "",
        ].filter(Boolean).join("\n"));
    }

    let passReceipt: StageGuardPassReceipt | null = null;
    if (result.passed && taskContext?.taskId) {
        passReceipt = {
            version: 2,
            taskId: taskContext.taskId,
            conversationId: convId,
            stageId: state.stageId,
            guardStartedAt: state.startedAt,
            guardId: state.guardId,
            childScopeId: state.childScopeId,
            scopeSelectors: [...state.scopeSelectors],
            checkedAt: new Date().toISOString(),
            taskFiles: [...state.taskFiles],
            summary: result.summary,
            selfReferenceResolved: result.selfReferenceResolved === true,
            reportPath: result.reportPath,
            evidenceIndexManifestPath: result.evidenceIndexManifestPath,
        };
        writeGuardPassReceipt(passReceipt);
    }

    // 记录检查历史
    const recordedState = addCheckResult(
        state,
        result.passed ? "pass" : "fail",
        result.summary,
        result.missingItems,
        taskContext?.taskId,
    );
    if (!recordedState || !isCurrentGuard(state)) return staleGuardCheckText();

    if (result.passed) {
        if (passReceipt) {
            return text([finalizeGuardPassReceipt(passReceipt, false), diagnosticNotice].filter(Boolean).join("\n"));
        }

        const lockResults = state.taskFiles.map(file => ({ file, result: removeLockMark(file, state) }));
        if (lockResults.some(item => !item.result.ok)) {
            return text(["❌ Guard 已记录 PASS，但本 Guard 锁未能完整移除，已保留状态便于恢复。", ...summarizeLockResults(lockResults)].join("\n"));
        }
        const remainingLocks = lockResults.reduce((sum, item) => sum + Math.max(0, item.result.lockCount), 0);
        if (!clearGuardState(state)) return staleGuardCheckText();
        return text([
            "🛡 Stage Guard 检查: ✅ 通过",
            `📊 ${result.summary}`,
            result.selfReferenceResolved
                ? "⚠️ 已自动识别 Guard 自指收口项：实质证据已充分，缺口仅是 Guard 通过后才能写入的后置记录"
                : "",
            `🔓 本 Guard 锁已移除${remainingLocks > 0 ? `，相关文件仍有 ${remainingLocks} 个其它 Guard 锁` : ""}`,
            diagnosticNotice,
            ...summarizeLockResults(lockResults),
            result.reportPath ? `📄 详细报告: ${result.reportPath}` : "",
            result.evidenceIndexManifestPath ? `🧾 外部证据索引: ${result.evidenceIndexManifestPath}` : "",
        ].filter(Boolean).join("\n"));
    }

    // ❌ 未通过
    const updatedState = readGuardState(state.conversationId, state.stageId, state.childScopeId);
    const checkCount = updatedState?.checkHistory.length || 1;
    const maxChecks = 3;

    const lines = [
        `🛡 Stage Guard 检查: ❌ 未通过（第 ${checkCount} 次）`,
        ``,
        `📊 ${result.summary}`,
    ];

    if (result.missingItems.length > 0) {
        lines.push(``, `遗漏 ${result.missingItems.length} 项:`);
        result.missingItems.forEach((item, i) => {
            lines.push(`${i + 1}. ${item}`);
        });
    }

    if (result.reportPath) {
        lines.push(``, `📄 详细报告: ${result.reportPath}`);
    }
    if (result.evidenceIndexManifestPath) {
        lines.push(`🧾 外部证据索引: ${result.evidenceIndexManifestPath}`);
    }
    if (result.attachmentAdvice) lines.push(result.attachmentAdvice);
    if (diagnosticNotice) lines.push(diagnosticNotice);

    if (checkCount >= maxChecks) {
        lines.push(
            ``,
            `⛔ 已连续 ${maxChecks} 次未通过，请上报用户裁定。`,
            `用户可查看报告后决定是否 cancel 或继续补做。`
        );
    } else {
        lines.push(
            ``,
            `⚠️ 请补充遗漏项后再次调用 stage_guard(action="check")`,
            `（如认为 Flash 误判，可传入 appealNote 说明理由）`
        );
    }

    return text(lines.join("\n"));
}

async function handleStatus(params: z.infer<typeof StageGuardSchema>) {
    if (params.listAll) {
        const states = listGuardStates();
        if (states.length === 0) return text("🛡 Stage Guard: 未激活\n没有正在监控的 Stage。");
        return text([
            `🛡 Stage Guard: ✅ 共 ${states.length} 个活跃 Guard（未读取对话）`,
            ...states.map(state => [
                `🆔 ${state.guardId}`,
                `📋 ${state.stageId || "未指定 Stage"}`,
                `🧩 ${state.childScopeId || "main"}`,
                `🔗 ${state.conversationId}`,
                state.scopeSelectors.length > 0 ? `🎯 ${state.scopeSelectors.join("；")}` : "",
            ].filter(Boolean).join(" | ")),
        ].join("\n"));
    }
    const resolvedGuard = await resolveActiveGuard(params);
    if ("error" in resolvedGuard) return text(resolvedGuard.error);
    const { state } = resolvedGuard;

    const checks = state.checkHistory;
    const lastCheck = checks.length > 0 ? checks[checks.length - 1] : null;

    const lines: string[] = [
        `🛡 Stage Guard: ✅ 活跃`,
        `🆔 Guard: ${state.guardId}`,
        state.stageId ? `📋 Stage: ${state.stageId}` : "",
        `🧩 子范围: ${state.childScopeId || "main"}`,
        state.scopeSelectors.length > 0 ? `🎯 审核选择器: ${state.scopeSelectors.join("；")}` : "",
        ...targetBindingLines(state),
        `🔒 文件锁: ${state.taskFiles.map(f => `${basename(f)}=${getGuardLocks(f).length}`).join(", ")}`,
        `⏱ 激活时间: ${state.startedAt}`,
        `🔗 对话链路: ${state.chain || DEFAULT_CHAIN}`,
        `🧠 模型链路: ${state.modelChain || state.chain || DEFAULT_CHAIN}`,
        state.startRound ? `📍 起始轮次: ${state.startRound}` : "",
        `🔍 检查次数: ${checks.length}`,
        lastCheck
            ? `📝 最近结果: ${lastCheck.result === "pass" ? "✅ 通过" : "❌ 未通过"} — ${lastCheck.summary}`
            : "",
    ].filter(Boolean);

    return text(lines.join("\n"));
}

async function handleCancel(params: z.infer<typeof StageGuardSchema>) {
    let taskPayload: StageGuardCheckResumePayload | undefined;
    if (params.taskId) {
        const task = getBackgroundTask(params.taskId);
        if (!task) return text(`❌ 未找到后台 Guard 检查任务 taskId=${params.taskId}`);
        if (task.kind !== "stage-guard-check") return text(`❌ taskId=${params.taskId} 不是 Stage Guard 检查任务`);
        if (!isStageGuardCheckResumePayload(task.resumePayload)) return text(`❌ taskId=${params.taskId} 缺少可校验的 Stage Guard 恢复身份，拒绝取消`);
        taskPayload = task.resumePayload;
    }
    const guardParams = taskPayload
        ? {
            ...params,
            conversationId: taskPayload.conversationId,
            dataChain: taskPayload.dataChain,
            stageId: taskPayload.stageId,
            childScopeId: taskPayload.version === 2 ? taskPayload.childScopeId : "main",
            scopeSelectors: taskPayload.version === 2 ? [...taskPayload.scopeSelectors] : undefined,
        }
        : params;
    const savedState = taskPayload
        ? readGuardState(taskPayload.conversationId, taskPayload.stageId, taskPayload.version === 2 ? taskPayload.childScopeId : "main")
        : null;
    const resolvedGuard = taskPayload
        ? savedState ? { state: savedState } : { error: "❌ 没有活跃的 Stage Guard 匹配当前选择器" }
        : await resolveActiveGuard(guardParams);
    if ("error" in resolvedGuard) {
        return text(resolvedGuard.error.includes("没有活跃的 Stage Guard 匹配当前选择器")
            ? "🛡 Stage Guard 未激活，无需取消。"
            : resolvedGuard.error);
    }
    const { state } = resolvedGuard;
    if (taskPayload && !resumePayloadMatchesState(state, taskPayload)) {
        return text("❌ taskId 的 Guard 身份与当前活跃 Guard 不匹配，拒绝取消以保护其它范围。");
    }
    let backgroundTaskMessage = "";
    if (params.taskId) {
        const task = getBackgroundTask(params.taskId);
        if (!task) return text(`❌ 未找到后台 Guard 检查任务 taskId=${params.taskId}`);
        const wasLive = task.status === "running" || task.status === "suspended";
        const cancelled = cancelBackgroundTask(params.taskId, `Stage Guard ${state.guardId} 已取消`);
        backgroundTaskMessage = wasLive
            ? `🛑 同一后台检查任务已取消: ${cancelled?.id}`
            : `ℹ️ 同一后台检查任务已是 ${cancelled?.status}，未重复结算: ${cancelled?.id}`;
    }

    const lockResults = state.taskFiles.map(file => ({ file, result: removeLockMark(file, state) }));
    if (lockResults.some(item => !item.result.ok)) {
        return text(["❌ 未能完整移除本 Guard 锁，已保留 Guard 状态便于恢复。", ...summarizeLockResults(lockResults)].join("\n"));
    }
    const remainingLocks = lockResults.reduce((sum, item) => sum + Math.max(0, item.result.lockCount), 0);

    if (!clearGuardState(state)) return staleGuardCheckText();

    return text(
        `🛡 Stage Guard 已取消\n` +
        `🔓 本 Guard 锁已移除${remainingLocks > 0 ? `，相关文件仍有 ${remainingLocks} 个其它 Guard 锁` : ""}\n` +
        summarizeLockResults(lockResults).join("\n") +
        (backgroundTaskMessage ? `\n${backgroundTaskMessage}` : "")
    );
}

// ============= 工具注册 =============

/**
 * stage_guard 工具主入口（从注册回调抽出，便于单测直接调用）。
 * ⚠️ C3 块A：注册回调原本没有顶层 try/catch——任一 handler 抛异常会冒泡到 MCP
 * 协议层导致服务崩溃。这里补一层兜底，把异常转成结构化错误文本返回，绝不让它冒泡。
 */
export async function runStageGuard(input: Omit<z.infer<typeof StageGuardSchema>, "evidence"> & { evidence?: z.input<typeof StageGuardSchema>["evidence"] }): Promise<ReturnType<typeof text>> {

    try {
        touchActivity({ skipRecordAutoCheck: input.action === "preflight" });
        const params = { ...input, evidence: StageGuardSchema.shape.evidence.parse(input.evidence),
            executionEvidenceRole: StageGuardSchema.shape.executionEvidenceRole.parse(input.executionEvidenceRole)
                || (input.reuseTaskId ? undefined : "required" as const) };
        switch (params.action) {
            case "start":
                return await handleStart(params);
            case "preflight":
            case "check":
                return await handleCheck(params);
            case "status":
                return await handleStatus(params);
            case "cancel":
                return await handleCancel(params);
            default:
                return text(`❌ 未知 action: ${params.action}`);
        }
    } catch (err) {
        return text(formatToolError(`stage_guard(${input.action})`, err, {
            action: input.action,
            conversationId: input.conversationId,
            stageId: input.stageId,
            chain: input.chain,
            dataChain: input.dataChain,
            modelChain: input.modelChain,
            background: input.background,
        }));
    }
}

export function registerStageGuard(server: McpServer): void {
    server.tool(stageGuardTool.name, stageGuardTool.description, stageGuardTool.inputSchema, createStageGuardToolHandler());
}

export function createStageGuardToolHandler(): ToolCallback<typeof stageGuardTool.inputSchema> {
    return (
        async (params) => runStageGuard(params)
    );
}
