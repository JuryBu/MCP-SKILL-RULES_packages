import { createHash } from "node:crypto";
import { performance } from "node:perf_hooks";
import { antigravityFullBudgetWarning } from "./antigravity-local-history.js";
import { antigravityEventsToRounds, type AntigravityLocalEvent } from "./antigravity-local-projection.js";
import { antigravityConversationFiles, assertAntigravityReadActive, type AntigravityLocalCandidate, type AntigravityLocalOptions } from "./antigravity-local-sources.js";
import { GrowthBeforeCapture, RecentLog, unstableLog } from "./antigravity-recent-file.js";
import { clipped, transcriptConflict as conflict, verifyTranscriptEvent } from "./antigravity-transcript-pair.js";
import type { CorpusConversation } from "./conversation-corpus-types.js";
import type { HostCorpusSnapshot } from "./conversation-host-projection.js";

const maxWindowBytes = 24 * 1024 * 1024;
const defaultSourceBytes = 128 * 1024 * 1024;

interface Tail {
    events: AntigravityLocalEvent[];
    unfinished: boolean;
    limited: boolean;
    atStart: boolean;
}

class NonSequentialLog extends Error {
    constructor() {
        super("ANTIGRAVITY_WINDOW_CONFLICT: 近期日志有重复或缺失的步骤，不能按连续窗口拼接。请使用可完整校验的历史来源。");
    }
}

function activity(event: AntigravityLocalEvent): boolean {
    const subagent = event.raw.subagent as Record<string, unknown> | undefined;
    return ["PLANNER_RESPONSE", "MODEL_RESPONSE", "GENERIC"].includes(event.type)
        || Boolean(subagent?.conversation_id || subagent?.thread_id || subagent?.id);
}

function finalReply(event: AntigravityLocalEvent | undefined): boolean {
    if (!event || !["PLANNER_RESPONSE", "MODEL_RESPONSE"].includes(event.type)) return false;
    const { status, content, tool_calls: calls } = event.raw;
    return (status === undefined || status === "DONE" || status === "CORTEX_STEP_STATUS_DONE")
        && typeof content === "string" && Boolean(content.trim()) && (calls === undefined || Array.isArray(calls) && !calls.length);
}

function budgetError(limit: number, records: number): Error {
    return new Error("ANTIGRAVITY_WINDOW_BUDGET: 所选尾段在 " + limit + " 字节或 " + records
        + " 条记录内找不到一轮完整边界。缩小轮数也不能拆开单轮，请用已有固定引用或在原宿主查看。");
}

async function scan(log: RecentLog, candidate: AntigravityLocalCandidate, target: number, limit: number,
    options: AntigravityLocalOptions, throughStep?: number): Promise<Tail> {
    const events: AntigravityLocalEvent[] = [];
    const decoder = new TextDecoder("utf-8", { fatal: true });
    const records = options.maxRecords ?? 100_000;
    let unfinished = false;
    let atStart = false;
    let groups = 0;
    let cut = 0;
    let pendingUser = false;
    let enough = false;
    for await (const item of log.lines(limit)) {
        assertAntigravityReadActive(options);
        if (events.length >= records) break;
        let raw: Record<string, unknown>;
        try {
            const text = decoder.decode(item.bytes).trim();
            if (!text) {
                if (item.offset === 0) atStart = true;
                continue;
            }
            const parsed: unknown = JSON.parse(text);
            if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw conflict();
            raw = parsed as Record<string, unknown>;
        } catch {
            if (!item.sealed) { unfinished = true; continue; }
            throw conflict();
        }
        const stepIndex = raw.step_index;
        if (!item.sealed) log.markValidUnterminatedRecord();
        if (typeof stepIndex !== "number" || !Number.isSafeInteger(stepIndex) || stepIndex < 0 || typeof raw.type !== "string") throw conflict();
        const previous = events.at(-1);
        if (previous && previous.stepIndex !== stepIndex + 1) throw new NonSequentialLog();
        const event: AntigravityLocalEvent = { stepIndex, type: raw.type.replace(/^CORTEX_STEP_TYPE_/u, ""),
            createdAt: typeof raw.created_at === "string" ? raw.created_at : undefined, raw,
            sourcePath: log.file.path, line: 0 };
        raw.memoryStoreHostKind = candidate.root.kind;
        if (throughStep === undefined && pendingUser && activity(event)) {
            groups++;
            pendingUser = false;
            cut = events.length;
            if (groups >= target) { enough = true; break; }
        }
        if (event.type === "USER_INPUT") pendingUser = true;
        events.push(event);
        if (item.offset === 0) atStart = true;
        if (throughStep !== undefined && stepIndex <= throughStep) { enough = true; break; }
    }
    if (throughStep === undefined && !atStart) events.length = cut;
    if (!events.length && !atStart && !enough && !unfinished) throw budgetError(limit, records);
    return { events: events.reverse(), unfinished, limited: !enough && !atStart, atStart };
}

function verifyMirror(primary: Tail, mirror: Tail): boolean {
    const first = primary.events[0]?.stepIndex;
    if (first === undefined || !mirror.events.length) throw conflict();
    let anchor = false;
    let overlap = false;
    for (const other of mirror.events) {
        const event = primary.events[other.stepIndex - first];
        if (!event) continue;
        verifyTranscriptEvent(event, other);
        overlap = true;
        if (event.type === "USER_INPUT" && !clipped(other, "content") && !clipped(event, "content")) anchor = true;
    }
    if (!overlap) throw conflict();
    return anchor && !mirror.unfinished && !mirror.limited && mirror.events[0]!.stepIndex <= first
        && mirror.events.at(-1)!.stepIndex === primary.events.at(-1)!.stepIndex;
}

export async function readAntigravityRecent(candidate: AntigravityLocalCandidate, conversation: CorpusConversation, lastRounds: number,
    options: AntigravityLocalOptions = {}, readMerged?: () => Promise<HostCorpusSnapshot>): Promise<HostCorpusSnapshot> {
    const started = performance.now();
    const logs: RecentLog[] = [];
    const priorWitnesses: RecentLog[] = [];
    let files = candidate.files.filter(file => file.kind === "jsonl");
    if (!files.length || files.length > 2 || candidate.id !== (conversation.canonicalId || conversation.id)) throw unstableLog();
    const seenNonJsonlKinds = new Set(candidate.files.filter(file => file.kind !== "jsonl").map(file => file.kind));
    let nonJsonlChanged = false;
    if (!Number.isSafeInteger(lastRounds) || lastRounds < 1) throw new Error("lastRounds must be a positive integer");
    const maximum = options.maxBytes ?? defaultSourceBytes;
    const window = Math.floor(Math.min(maxWindowBytes, maximum) / files.length);
    if (!Number.isSafeInteger(window) || window < 1) throw budgetError(window, options.maxRecords ?? 100_000);
    try {
        let recaptures = 0;
        for (;;) {
            try {
                for (const file of files) logs.push(await RecentLog.open(file, options));
                for (const log of logs) await log.witness(Boolean(readMerged));
                break;
            } catch (error) {
                if (!(error instanceof GrowthBeforeCapture) || recaptures >= 2) throw error;
                const superseded = logs.splice(0);
                priorWitnesses.push(...superseded.filter(log => log.witnessed));
                await Promise.all(superseded.filter(log => !log.witnessed).map(log => log.close()));
                assertAntigravityReadActive(options);
                const next = await antigravityConversationFiles(candidate.root, candidate.nativeId, options);
                const nextJsonl = next.filter(file => file.kind === "jsonl");
                if (nextJsonl.length !== files.length || nextJsonl.some((file, index) => {
                    const before = files[index]!;
                    if (file.path !== before.path || !file.ino || file.ino !== before.ino) return true;
                    if (file.size > before.size) return false;
                    return file.size !== before.size || file.mtimeMs !== before.mtimeMs || file.ctimeMs !== before.ctimeMs;
                })) throw unstableLog();
                if (!nextJsonl.some((file, index) => file.size > files[index]!.size)) throw unstableLog();
                const previousNonJsonl = candidate.files.filter(file => file.kind !== "jsonl");
                const nextNonJsonl = next.filter(file => file.kind !== "jsonl");
                for (const file of nextNonJsonl) seenNonJsonlKinds.add(file.kind);
                if (nextNonJsonl.length !== previousNonJsonl.length || nextNonJsonl.some((file, index) => {
                    const before = previousNonJsonl[index]!;
                    return file.path !== before.path || file.kind !== before.kind || !file.ino || file.ino !== before.ino
                        || file.size !== before.size || file.mtimeMs !== before.mtimeMs || file.ctimeMs !== before.ctimeMs;
                })) {
                    nonJsonlChanged = true;
                }
                candidate = { ...candidate, files: next, bytes: next.reduce((total, file) => total + file.size, 0) };
                files = nextJsonl;
                recaptures++;
            }
        }
        for (const previous of priorWitnesses) await previous.verify();
        const revalidated = logs.some(log => log.revalidated);
        const capturedAt = new Date().toISOString();
        const hasOtherSources = seenNonJsonlKinds.size > 0 || candidate.files.some(file => file.kind !== "jsonl");
        let merged: HostCorpusSnapshot | undefined;
        let encodingError: Error | undefined;
        if (readMerged && !nonJsonlChanged && (!recaptures || hasOtherSources) && !antigravityFullBudgetWarning(candidate, maximum)) {
            try { merged = await readMerged(); }
            catch (error) {
                assertAntigravityReadActive(options);
                if (error instanceof Error && "code" in error && error.code === "ERR_ENCODING_INVALID_ENCODED_DATA") encodingError = error;
                else if (!(error instanceof Error) || !/^Antigravity (?:local source set changed|JSONL grew) during projection$/u.test(error.message)) throw error;
            }
            if (hasOtherSources && merged) {
                for (const log of logs) await log.verify();
                return merged;
            }
        }
        let primary: Tail;
        try { primary = await scan(logs[0]!, candidate, lastRounds + 1, window, options); }
        catch (error) {
            if (error instanceof NonSequentialLog && merged?.sourceComplete && !merged.partial) return merged;
            throw error;
        }
        const events = primary.events;
        if (encodingError && !primary.unfinished) throw encodingError;
        if (!events.length || !events.some(event => event.type === "USER_INPUT")) {
            throw new Error("ANTIGRAVITY_WINDOW_PENDING: 日志尾段没有可固定的完整用户轮次。请等本轮写完再读。");
        }
        let paired = true;
        if (logs[1]) paired = verifyMirror(primary, await scan(logs[1], candidate, lastRounds, window, options, events[0]!.stepIndex));
        const current = await antigravityConversationFiles(candidate.root, candidate.nativeId, options);
        if (JSON.stringify(current.filter(file => file.kind === "jsonl").map(file => file.path)) !== JSON.stringify(files.map(file => file.path))) throw unstableLog();
        let grew = false;
        for (const log of logs) grew = await log.verify() || grew;
        assertAntigravityReadActive(options);
        const warnings: string[] = [];
        const unmergedSources = [...new Set([
            ...seenNonJsonlKinds,
            ...candidate.files.map(file => file.kind),
            ...current.map(file => file.kind),
        ].filter(kind => kind !== "jsonl"))];
        const mixed = unmergedSources.length > 0 || nonJsonlChanged;
        let last = events.length - 1;
        while (last >= 0 && ["SYSTEM_MESSAGE", "CHECKPOINT"].includes(events[last]!.type) && !activity(events[last]!)) last--;
        const closed = finalReply(events[last]);
        const incomplete = primary.unfinished || !closed;
        if (merged && !recaptures && !grew && !incomplete && paired) return merged;
        const rounds = antigravityEventsToRounds(events, "original");
        if (!closed) rounds.pop();
        const selected = rounds.filter(round => round.userMessages?.length).slice(-lastRounds);
        if (!selected.length) throw new Error("ANTIGRAVITY_WINDOW_PENDING: 最后一轮还未结束，当前窗口没有更早的完整轮次；请等本轮结束后再读。");
        const startStep = selected[0]!.startStep;
        const endStep = selected.at(-1)!.endStep;
        const truncated = events.some(event => event.stepIndex >= startStep && event.stepIndex <= endStep
            && Array.isArray(event.raw.truncated_fields) && event.raw.truncated_fields.length);
        if (recaptures) warnings.push("ANTIGRAVITY_WINDOW_RECAPTURED: 定位时日志有增长，已放弃初次定位，从新时点重新固定范围。");
        if (revalidated) warnings.push("ANTIGRAVITY_WINDOW_REVALIDATED: 首次核对时日志仍在增长，只返回重新逐字节核对过的范围。更早时点的内容与后续新增记录均未确认。");
        else if (grew) warnings.push("ANTIGRAVITY_WINDOW_APPENDED: 读取期间日志仍在追加。原有前缀校验一致，未混入后续内容。");
        if (incomplete) warnings.push("ANTIGRAVITY_WINDOW_PENDING: 尾部有未结束的轮次或尚未写完的记录，已跳过。");
        if (mixed) warnings.push("ANTIGRAVITY_WINDOW_LOG_ONLY: 只读日志，未合并数据库或 PB 独有步骤，无法确认跨来源的最新轮次。");
        if (!paired) warnings.push("ANTIGRAVITY_WINDOW_UNPAIRED: 两份日志进度不同或缺少可逐字核对的用户输入，仅使用完整日志，未拼接。");
        if (truncated) warnings.push("ANTIGRAVITY_TRUNCATED_FIELDS: 来源日志本身有缩略字段，未恢复省略内容。");
        if (primary.limited && selected.length < lastRounds) warnings.push("ANTIGRAVITY_WINDOW_BUDGET: 单日志解析上限 " + window + " 字节，已取得 " + selected.length + " 轮；可按已就绪范围读取。");
        const missingStart = selected.length < lastRounds && (!primary.atStart || events[0]!.stepIndex !== 0);
        if (missingStart && !primary.limited) warnings.push("ANTIGRAVITY_WINDOW_PREFIX: 日志缺少更早步骤，未覆盖所需的全部轮次。");
        const fullWarning = antigravityFullBudgetWarning(candidate, maximum, true);
        if (fullWarning) warnings.push(fullWarning);
        const partial = revalidated || mixed || !paired || incomplete || truncated || missingStart;
        const revision = createHash("sha256").update(JSON.stringify(["antigravity-tail/v1", candidate.id,
            logs.map(log => log.key), events[0]!.stepIndex, events.at(-1)!.stepIndex, selected.length, partial])).digest("hex");
        const bytes = logs.reduce((sum, log) => sum + log.bytesRead, 0);
        const logBytes = files.reduce((sum, file) => sum + file.size, 0);
        warnings.unshift("ANTIGRAVITY_WINDOW: " + new Date(capturedAt).toLocaleString("zh-CN", { hour12: false })
            + "（本机时间）固定日志 " + selected.length + " 轮，原步骤 " + startStep + "–" + endStep + "。");
        return {
            logWindow: { capturedAt, startStep, endStep, rounds: selected.length, tailBytes: bytes, logBytes, appended: grew,
                openTailExcluded: incomplete, paired: logs.length === 2 && paired, unmergedSources },
            conversation: { ...conversation, canonicalId: candidate.id, sourceKind: "antigravity-" + candidate.root.kind + "-jsonl", rolloutPath: files[0]!.path },
            revision, rounds: selected.map((round, index) => ({ ...round, roundIndex: index + 1, legacyRoundIndices: [index + 1] })),
            roundNumbering: "relative", sourceComplete: false, rangeComplete: !partial, partial, warnings,
            sourceBytes: bytes, timings: { totalMs: performance.now() - started, tailBytes: bytes, logCount: logs.length,
                appended: Number(grew), recaptures, sourceSetBytes: candidate.bytes },
        };
    } finally {
        await Promise.all([...logs, ...priorWitnesses].map(log => log.close()));
    }
}
