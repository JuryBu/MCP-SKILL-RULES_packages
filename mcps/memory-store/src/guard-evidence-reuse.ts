import path from "node:path";

export interface GuardEvidenceReuseAsset {
    path: string;
    label?: string;
    type?: string;
    role?: string;
    range?: string;
    maxChars?: number;
    visualReview?: string;
}

export interface GuardEvidenceReuseConfig {
    evidence?: string;
    evidenceFiles?: string[];
    evidenceAssets?: GuardEvidenceReuseAsset[];
    evidenceIndexMode?: "auto" | "reuse" | "rebuild" | "off";
    executionEvidenceRole?: "required" | "reference";
}

interface GuardEvidenceReuseGuard {
    active: boolean;
    guardId: string;
    conversationId: string;
    stageId: string;
    startedAt: string;
    childScopeId: string;
    scopeSelectors: readonly string[];
    planFiles: readonly string[];
    taskFiles: readonly string[];
    checkHistory: readonly { result: "pass" | "fail"; taskId?: string }[];
}

export interface GuardEvidenceReuseInput {
    reuseTaskId: string;
    defaultMaxChars?: number;
    previousTask: unknown;
    guard: GuardEvidenceReuseGuard;
    updates?: GuardEvidenceReuseConfig;
    baseDir?: string;
    hasPassReceipt?: boolean;
}

export type GuardEvidenceReuseChange =
    | { kind: "added"; path: string }
    | { kind: "replaced"; path: string; range?: string; fields: ("label" | "maxChars" | "visualReview")[] }
    | { kind: "appended_text" };

type ReuseRejectionCode = "INVALID_TASK_ID" | "UNKNOWN_TASK" | "WRONG_TASK" | "TASK_IN_PROGRESS"
    | "TASK_NOT_REUSABLE" | "GUARD_MISMATCH" | "INVALID_EVIDENCE" | "EVIDENCE_CONFLICT";

type ReuseRejection = { ok: false; code: ReuseRejectionCode; message: string };

export type GuardEvidenceReuseResult = ReuseRejection | (GuardEvidenceReuseConfig & {
    ok: true;
    executionEvidenceRole: "required" | "reference";
    previousEvidenceRevision: string;
    changes: GuardEvidenceReuseChange[];
});

const TASK_ID = /^stage-guard-check-[0-9a-f]{24}-[0-9a-f]{64}$/u;
const REVISION = /^[0-9a-f]{64}$/u;
const ASSET_TEXT_FIELDS = ["label", "type", "role", "range", "visualReview"] as const;
const ASSET_FIELDS = new Set<string>(["path", "maxChars", ...ASSET_TEXT_FIELDS]);
const INDEX_MODES = new Set(["auto", "reuse", "rebuild", "off"]);

export function guardEvidenceReuseMarker(taskId: string): string {
    return `💡 保持原角色与索引模式、只补交新增或变更的材料，带上 reuseTaskId="${taskId}"。`;
}

function legacyGuardEvidenceReuseMarker(taskId: string): string {
    return `💡 只补交新增或变更的材料，带上 reuseTaskId="${taskId}"。`;
}

function reject(code: ReuseRejectionCode, message: string): ReuseRejection {
    return { ok: false, code, message };
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isNonemptyString(value: unknown): value is string {
    return typeof value === "string" && value.trim().length > 0 && !value.includes("\0");
}

function isEvidencePath(value: unknown): value is string {
    return isNonemptyString(value) && value === value.trim() && !/[\r\n]/u.test(value);
}

function isRevision(value: unknown): value is string {
    return typeof value === "string" && value.length === 64 && REVISION.test(value);
}

function isAsset(value: unknown): value is GuardEvidenceReuseAsset {
    return isRecord(value) && isEvidencePath(value.path)
        && Object.keys(value).every(field => ASSET_FIELDS.has(field))
        && ASSET_TEXT_FIELDS.every(field => value[field] === undefined || typeof value[field] === "string")
        && (value.visualReview === undefined || isEvidencePath(value.visualReview))
        && (value.maxChars === undefined || (typeof value.maxChars === "number" && Number.isSafeInteger(value.maxChars) && value.maxChars > 0));
}

function isEvidenceConfig(value: unknown): value is GuardEvidenceReuseConfig {
    return isRecord(value)
        && (value.evidenceFiles === undefined || (Array.isArray(value.evidenceFiles) && value.evidenceFiles.every(isEvidencePath)))
        && (value.evidenceAssets === undefined || (Array.isArray(value.evidenceAssets) && value.evidenceAssets.every(isAsset)))
        && (value.evidence === undefined || typeof value.evidence === "string")
        && (value.evidenceIndexMode === undefined || (typeof value.evidenceIndexMode === "string" && INDEX_MODES.has(value.evidenceIndexMode)))
        && (value.executionEvidenceRole === undefined || value.executionEvidenceRole === "required" || value.executionEvidenceRole === "reference");
}

function sameBindingList(stored: unknown, current: readonly string[]): boolean {
    if (!Array.isArray(stored) || !stored.every(isNonemptyString) || !Array.isArray(current)
        || !current.every(isNonemptyString) || stored.length !== current.length) return false;
    const sorted = [...current].sort();
    return [...stored].sort().every((value, index) => value === sorted[index]);
}

function matchesGuard(payload: Record<string, unknown>, guard: GuardEvidenceReuseGuard): boolean {
    return guard.active === true
        && isNonemptyString(guard.guardId) && payload.guardId === guard.guardId
        && isNonemptyString(guard.conversationId) && payload.conversationId === guard.conversationId
        && typeof guard.stageId === "string" && payload.stageId === guard.stageId
        && isNonemptyString(guard.startedAt) && payload.guardStartedAt === guard.startedAt
        && isNonemptyString(guard.childScopeId) && payload.childScopeId === guard.childScopeId
        && Array.isArray(guard.taskFiles) && guard.taskFiles.length > 0
        && sameBindingList(payload.scopeSelectors, guard.scopeSelectors)
        && sameBindingList(payload.taskFiles, guard.taskFiles)
        && sameBindingList(payload.planFiles, guard.planFiles);
}

function hasResultMarker(result: unknown, taskId: string): boolean {
    if (typeof result !== "string") return false;
    const body = result.replace(/(?:\r?\n)+$/u, "");
    const lastLineBreak = body.lastIndexOf("\n");
    if (lastLineBreak <= 0) return false;
    const lastLine = body.slice(lastLineBreak + 1);
    return lastLine === guardEvidenceReuseMarker(taskId) || lastLine === legacyGuardEvidenceReuseMarker(taskId);
}

function timeOf(value: unknown): number {
    return typeof value === "string" ? Date.parse(value) : NaN;
}

interface Material {
    source: "file" | "asset";
    asset: GuardEvidenceReuseAsset;
}

function roleOf(value?: string): string {
    return value?.trim().toLowerCase() || "required";
}

function rangeOf(asset: GuardEvidenceReuseAsset): string {
    return asset.range?.trim() || "";
}

function evidencePathKey(filePath: string, baseDir: string): string {
    const resolved = path.resolve(baseDir, filePath);
    return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function applyAssetChanges(
    original: GuardEvidenceReuseAsset,
    patch: GuardEvidenceReuseAsset,
): { asset: GuardEvidenceReuseAsset; fields: Extract<GuardEvidenceReuseChange, { kind: "replaced" }>["fields"] } | ReuseRejection {
    const conflict = (field: string) => reject("EVIDENCE_CONFLICT",
        `「${original.path}」的原${field}与补交不一致。省略该字段可保留原要求并沿用 reuseTaskId；确需修改原件的${field}时，请不要传 reuseTaskId，直接发起普通 check（不用重新 start）并一次列齐全部原件及新增项。`);
    if (patch.range !== undefined && rangeOf(patch) !== rangeOf(original)) return conflict("核验范围");
    if (patch.role !== undefined && roleOf(patch.role) !== roleOf(original.role)) return conflict("证据角色");
    if (patch.type !== undefined && patch.type.trim() !== (original.type?.trim() || "")) return conflict("证据类型");
    if (patch.label !== undefined && original.label?.trim() && patch.label.trim() !== original.label.trim()) return conflict("材料名称");
    if (patch.maxChars !== undefined && original.maxChars !== undefined && patch.maxChars < original.maxChars) return conflict("单项额度");

    const asset = { ...original };
    const fields: Extract<GuardEvidenceReuseChange, { kind: "replaced" }>["fields"] = [];
    if (patch.label?.trim() && !original.label?.trim()) {
        asset.label = patch.label;
        fields.push("label");
    }
    if (patch.maxChars !== undefined && patch.maxChars !== original.maxChars) {
        asset.maxChars = patch.maxChars;
        fields.push("maxChars");
    }
    if (patch.visualReview !== undefined && patch.visualReview !== original.visualReview) {
        asset.visualReview = patch.visualReview;
        fields.push("visualReview");
    }
    return { asset, fields };
}

function appendEvidence(original: string | undefined, addition: string | undefined): string | undefined {
    const text = addition?.trim();
    if (!text || `\n${original?.trim() || ""}\n`.includes(`\n${text}\n`)) return original;
    return original?.trim() ? `${original}\n${text}` : text;
}

export function mergeGuardEvidenceReuse(input: GuardEvidenceReuseInput): GuardEvidenceReuseResult {
    const { reuseTaskId, previousTask, guard, updates = {}, baseDir = process.cwd() } = input;
    if (typeof reuseTaskId !== "string" || !TASK_ID.test(reuseTaskId) || /\s/u.test(reuseTaskId)) {
        return reject("INVALID_TASK_ID", "请使用上一轮 Guard 给出的完整 taskId。");
    }
    if (previousTask == null) return reject("UNKNOWN_TASK", "未找到可补交的原 Guard 检查。");
    if (!isRecord(previousTask) || previousTask.id !== reuseTaskId || previousTask.kind !== "stage-guard-check") {
        return reject("WRONG_TASK", "这个 taskId 不对应所请求的 Guard 检查。");
    }
    const payload = previousTask.resumePayload;
    if (!isRecord(payload) || payload.version !== 2 || !matchesGuard(payload, guard)) {
        return reject("GUARD_MISMATCH", "原检查与当前活跃 Guard 的对话、批次、阶段、子范围或 Plan/Task 不一致，不能带入原件。");
    }
    if (previousTask.status === "running" || previousTask.status === "suspended") {
        return reject("TASK_IN_PROGRESS", "原检查还没结束，请先用原 taskId 查询，暂不补开检查。");
    }
    const startedAt = timeOf(previousTask.startedAt);
    const finishedAt = timeOf(previousTask.finishedAt);
    if (previousTask.status !== "done" || !(finishedAt >= startedAt && startedAt >= timeOf(guard.startedAt))
        || previousTask.timedOut || previousTask.error || input.hasPassReceipt || !Array.isArray(guard.checkHistory)
        || guard.checkHistory.some(check => check.result === "pass" || check.taskId === reuseTaskId)
        || !hasResultMarker(previousTask.result, reuseTaskId)) {
        return reject("TASK_NOT_REUSABLE", "原检查没有明确结束为可补交的证据不足，不能沿用它。");
    }
    const previousEvidenceRevision = payload.evidenceRevision;
    if (!isRevision(previousEvidenceRevision) || !isEvidenceConfig(payload) || !isEvidenceConfig(updates)) {
        return reject("INVALID_EVIDENCE", "原件配置或补交字段无法核对，未带入任何材料。");
    }

    const original: GuardEvidenceReuseConfig = payload;
    const executionEvidenceRole = original.executionEvidenceRole || "required";
    const originalIndexMode = original.evidenceIndexMode || "auto";
    const roleChanged = updates.executionEvidenceRole !== undefined && updates.executionEvidenceRole !== executionEvidenceRole;
    const indexModeChanged = updates.evidenceIndexMode !== undefined && updates.evidenceIndexMode !== originalIndexMode;
    if (roleChanged || indexModeChanged) {
        const changed = [
            roleChanged ? `executionEvidenceRole（原=${executionEvidenceRole}，本次=${updates.executionEvidenceRole}）` : "",
            indexModeChanged ? `evidenceIndexMode（原=${originalIndexMode}，本次=${updates.evidenceIndexMode}）` : "",
        ].filter(Boolean).join("、");
        const switchHint = roleChanged && updates.executionEvidenceRole === "reference"
            ? "若要把执行聊天改为参考，请不要传 reuseTaskId，直接发起普通 check（不用重新 start），传 executionEvidenceRole=\"reference\" 并一次列出覆盖必检项的全部原始回执（原件+新增，role=\"required\"）；"
            : "若确需变更上述设置，请不要传 reuseTaskId，直接发起普通 check（不用重新 start）并一次列出全部材料；";
        return reject("EVIDENCE_CONFLICT",
            `reuseTaskId 只能沿用原检查的设置，不能同时修改 ${changed}。${switchHint}若仍沿用原设置只补交材料，请省略冲突参数或保持原值后重试 reuseTaskId。`);
    }

    const materials: Material[] = [
        ...(original.evidenceFiles || []).map(filePath => ({ source: "file" as const, asset: { path: filePath } })),
        ...(original.evidenceAssets || []).map(asset => ({ source: "asset" as const, asset: { ...asset } })),
    ];
    const changes: GuardEvidenceReuseChange[] = [];
    for (const filePath of updates.evidenceFiles || []) {
        const key = evidencePathKey(filePath, baseDir);
        const matches = materials.filter(item => evidencePathKey(item.asset.path, baseDir) === key);
        if (matches.some(item => !rangeOf(item.asset) && roleOf(item.asset.role) === "required" && item.asset.type?.trim().toLowerCase() !== "manifest")) continue;
        if (matches.length) return reject("EVIDENCE_CONFLICT", `「${filePath}」已按不同范围、角色或清单类型提交，沿用 reuseTaskId 时请用 evidenceAssets 保留原范围与原角色；若确需修改角色、范围或类型，请不要传 reuseTaskId，直接发起普通 check（不用重新 start）并一次列齐全部原件及新增项。`);
        materials.push({ source: "file", asset: { path: filePath } });
        changes.push({ kind: "added", path: filePath });
    }
    const patched = new Set<Material>();
    for (const patch of updates.evidenceAssets || []) {
        const key = evidencePathKey(patch.path, baseDir);
        const matches = materials.filter(item => evidencePathKey(item.asset.path, baseDir) === key);
        const candidates = patch.range === undefined ? matches : matches.filter(item => rangeOf(item.asset) === rangeOf(patch));
        const target = candidates.length === 1 ? candidates[0] : matches.length === 1 && candidates.length === 0 ? matches[0] : undefined;
        if (matches.length && !target) {
            return reject("EVIDENCE_CONFLICT", `「${patch.path}」不能唯一匹配原件范围，沿用 reuseTaskId 时请用原路径和原范围指定一项；若确需修改原件的核验范围，请不要传 reuseTaskId，直接发起普通 check（不用重新 start）并一次列齐全部原件及新增项。`);
        }
        if (!target) {
            const added: Material = { source: "asset", asset: { ...patch } };
            materials.push(added);
            changes.push({ kind: "added", path: patch.path });
            patched.add(added);
            continue;
        }
        const requested = target.asset.maxChars === undefined && patch.maxChars !== undefined
            && input.defaultMaxChars !== undefined && patch.maxChars <= input.defaultMaxChars
            ? { ...patch, maxChars: undefined } : patch;
        const replacement = applyAssetChanges(target.asset, requested);
        if ("ok" in replacement) return replacement;
        if (!replacement.fields.length) continue;
        if (patched.has(target)) {
            return reject("EVIDENCE_CONFLICT", `「${patch.path}」在同一请求中有多份不同补交，请合成一项。`);
        }
        target.source = "asset";
        target.asset = replacement.asset;
        patched.add(target);
        changes.push({ kind: "replaced", path: target.asset.path, range: target.asset.range, fields: replacement.fields });
    }
    const evidence = appendEvidence(original.evidence, updates.evidence);
    if (evidence !== original.evidence) changes.push({ kind: "appended_text" });
    const evidenceFiles = materials.filter(item => item.source === "file").map(item => item.asset.path);
    const evidenceAssets = materials.filter(item => item.source === "asset").map(item => item.asset);
    return {
        ok: true,
        evidence,
        evidenceFiles: evidenceFiles.length ? evidenceFiles : undefined,
        evidenceAssets: evidenceAssets.length ? evidenceAssets : undefined,
        evidenceIndexMode: original.evidenceIndexMode,
        executionEvidenceRole,
        previousEvidenceRevision,
        changes,
    };
}
