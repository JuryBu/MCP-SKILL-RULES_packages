import { createHash } from "node:crypto";
import { performance } from "node:perf_hooks";
import { antigravityFullBudgetWarning } from "./antigravity-local-history.js";
import { antigravityEventsToRounds, type AntigravityLocalEvent } from "./antigravity-local-projection.js";
import { antigravityConversationFiles, assertAntigravityReadActive, type AntigravityLocalCandidate, type AntigravityLocalOptions } from "./antigravity-local-sources.js";
import { GrowthBeforeCapture, invalidAnchor, RecentLog, unstableLog } from "./antigravity-recent-file.js";
import { clipped, verifyTranscriptEvent } from "./antigravity-transcript-pair.js";
import type { AntigravityEarlierAnchor, AntigravityLogConflict, AntigravityLogWindow, CorpusConversation } from "./conversation-corpus-types.js";
import type { HostCorpusSnapshot } from "./conversation-host-projection.js";

const maxWindowBytes = 24 * 1024 * 1024;
const defaultSourceBytes = 128 * 1024 * 1024;

interface ScanConflict {
    kind: "step-rollback" | "step-gap" | "step-duplicate" | "broken-record";
    olderStep?: number;
    newerStep?: number;
    expectedOlderStep?: number;
}

interface Tail {
    events: AntigravityLocalEvent[];
    offsets: Map<number, number>;
    unfinished: boolean;
    limited: boolean;
    atStart: boolean;
    conflict?: ScanConflict;
    earlierProbe?: "has_earlier" | "at_start" | "missing_prefix" | "window_budget";
}

export interface AntigravityRecentOptions {
    earlierAnchor?: AntigravityEarlierAnchor;
    forceWitness?: boolean;
}

export class AntigravityWindowConflictError extends Error {
    constructor(readonly conflict: AntigravityLogConflict, message: string) {
        super(message);
        this.name = "AntigravityWindowConflictError";
    }
}

function conflictNextStep(fullSourceWithinBudget: boolean, hasFullFallbackSource: boolean): string {
    if (hasFullFallbackSource && fullSourceWithinBudget) {
        return "可尝试读取数据库或 PB 等可完整校验的历史来源，或在原宿主核对后再读。";
    }
    if (!fullSourceWithinBudget) {
        return "当前整组日志已超过 128 MiB 完整读取上限，无法自动改走全量读取；请使用已保存的固定引用或在原宿主查看。";
    }
    return "当前没有其他可合并的完整历史来源；请使用已有固定引用，或在原宿主核对日志后再读。";
}

function describeConflict(conflict: AntigravityLogConflict): string {
    if (conflict.kind === "step-rollback") {
        return "步骤在 " + conflict.olderStep + " 之后回跳到 " + conflict.newerStep + "（期望相邻更早步骤为 " + conflict.expectedOlderStep + "）";
    }
    if (conflict.kind === "step-duplicate") {
        return "步骤 " + conflict.newerStep + " 重复出现（期望相邻更早步骤为 " + conflict.expectedOlderStep + "）";
    }
    if (conflict.kind === "step-gap") {
        return "步骤在 " + conflict.olderStep + " 与 " + conflict.newerStep + " 之间存在缺失（期望相邻更早步骤为 " + conflict.expectedOlderStep + "）";
    }
    if (conflict.kind === "mirror-mismatch") {
        return "主日志与配套压缩日志在同一步骤内容不一致或缺少可核对的重叠锚点";
    }
    return "日志中存在无法解析或缺少有效步号的已封口记录";
}

function buildConflictError(conflict: AntigravityLogConflict, suffix?: string): AntigravityWindowConflictError {
    const base = "ANTIGRAVITY_WINDOW_CONFLICT: " + describeConflict(conflict) + "，未跨过冲突拼接。";
    const extra = suffix ? suffix + " " : "";
    const next = conflictNextStep(conflict.fullSourceWithinBudget, conflict.hasFullFallbackSource);
    return new AntigravityWindowConflictError(conflict, base + extra + next);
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

interface ScanOptions {
    throughStep?: number;
    endOffset?: number;
    expectedLastStep?: number;
    allowPartialConflict?: boolean;
    probeEarlierOnFull?: boolean;
}

async function scan(log: RecentLog, candidate: AntigravityLocalCandidate, target: number, limit: number,
    options: AntigravityLocalOptions, scanOptions: ScanOptions = {}): Promise<Tail> {
    const { throughStep, endOffset, expectedLastStep, allowPartialConflict = false, probeEarlierOnFull = false } = scanOptions;
    const events: AntigravityLocalEvent[] = [];
    const offsets = new Map<number, number>();
    const decoder = new TextDecoder("utf-8", { fatal: true });
    const records = options.maxRecords ?? 100_000;
    let unfinished = false;
    let atStart = false;
    let groups = 0;
    let cut = 0;
    let pendingUser = false;
    let enough = false;
    let seenValid = false;
    let parsedCount = 0;
    let probeExpectedStep: number | undefined;
    let probeMinStep: number | undefined;
    let earlierProbe: Tail["earlierProbe"];
    let detectedConflict: ScanConflict | undefined;
    try {
        for await (const item of log.lines(limit, endOffset)) {
            assertAntigravityReadActive(options);
            if (parsedCount >= records) break;
            if (probeExpectedStep !== undefined) {
                let probeRaw: Record<string, unknown>;
                try {
                    const text = decoder.decode(item.bytes).trim();
                    if (!text) {
                        if (item.offset === 0) {
                            earlierProbe = probeMinStep === 0 ? "at_start" : "missing_prefix";
                            break;
                        }
                        continue;
                    }
                    const parsed: unknown = JSON.parse(text);
                    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) break;
                    probeRaw = parsed as Record<string, unknown>;
                } catch {
                    break;
                }
                const probeStep = probeRaw.step_index;
                if (typeof probeStep !== "number" || !Number.isSafeInteger(probeStep) || probeStep < 0 || typeof probeRaw.type !== "string") {
                    break;
                }
                if (probeStep !== probeExpectedStep) break;
                parsedCount++;
                const probeType = probeRaw.type.replace(/^CORTEX_STEP_TYPE_/u, "");
                if (probeType === "USER_INPUT") {
                    earlierProbe = "has_earlier";
                    break;
                }
                probeMinStep = probeStep;
                probeExpectedStep = probeStep - 1;
                if (item.offset === 0) {
                    earlierProbe = probeMinStep === 0 ? "at_start" : "missing_prefix";
                    break;
                }
                if (parsedCount >= records) break;
                continue;
            }
            let raw: Record<string, unknown>;
            try {
                const text = decoder.decode(item.bytes).trim();
                if (!text) {
                    if (item.offset === 0) atStart = true;
                    continue;
                }
                const parsed: unknown = JSON.parse(text);
                if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
                    detectedConflict = { kind: "broken-record", newerStep: events.at(-1)?.stepIndex };
                    break;
                }
                raw = parsed as Record<string, unknown>;
            } catch {
                if (!item.sealed) { unfinished = true; continue; }
                detectedConflict = { kind: "broken-record", newerStep: events.at(-1)?.stepIndex };
                break;
            }
            const stepIndex = raw.step_index;
            if (!item.sealed) log.markValidUnterminatedRecord();
            if (typeof stepIndex !== "number" || !Number.isSafeInteger(stepIndex) || stepIndex < 0 || typeof raw.type !== "string") {
                detectedConflict = { kind: "broken-record", newerStep: events.at(-1)?.stepIndex };
                break;
            }
            if (!seenValid && expectedLastStep !== undefined && stepIndex !== expectedLastStep) {
                const newerStep = expectedLastStep + 1;
                const kind = stepIndex === newerStep ? "step-duplicate" : stepIndex > newerStep ? "step-rollback" : "step-gap";
                detectedConflict = { kind, olderStep: stepIndex, newerStep, expectedOlderStep: expectedLastStep };
                break;
            }
            seenValid = true;
            const previous = events.at(-1);
            if (previous && previous.stepIndex !== stepIndex + 1) {
                const expectedOlderStep = previous.stepIndex - 1;
                const kind = stepIndex === previous.stepIndex ? "step-duplicate"
                    : stepIndex > previous.stepIndex ? "step-rollback" : "step-gap";
                detectedConflict = { kind, olderStep: stepIndex, newerStep: previous.stepIndex, expectedOlderStep };
                break;
            }
            parsedCount++;
            const event: AntigravityLocalEvent = { stepIndex, type: raw.type.replace(/^CORTEX_STEP_TYPE_/u, ""),
                createdAt: typeof raw.created_at === "string" ? raw.created_at : undefined, raw,
                sourcePath: log.file.path, line: 0 };
            raw.memoryStoreHostKind = candidate.root.kind;
            if (throughStep === undefined && pendingUser && activity(event)) {
                groups++;
                pendingUser = false;
                cut = events.length;
                if (groups >= target) {
                    enough = true;
                    if (!probeEarlierOnFull) break;
                    if (event.type === "USER_INPUT") {
                        earlierProbe = "has_earlier";
                        break;
                    }
                    if (item.offset === 0) {
                        earlierProbe = stepIndex === 0 ? "at_start" : "missing_prefix";
                        break;
                    }
                    if (parsedCount >= records) break;
                    probeMinStep = stepIndex;
                    probeExpectedStep = stepIndex - 1;
                    continue;
                }
            }
            if (event.type === "USER_INPUT") pendingUser = true;
            events.push(event);
            offsets.set(stepIndex, item.offset);
            if (item.offset === 0) atStart = true;
            if (throughStep !== undefined && stepIndex <= throughStep) { enough = true; break; }
        }
    } catch (error) {
        assertAntigravityReadActive(options);
        if (probeExpectedStep !== undefined && error instanceof Error && error.message.startsWith("ANTIGRAVITY_JSONL_LINE_BUDGET")) {
            earlierProbe = "window_budget";
        } else {
            throw error;
        }
    }
    if (detectedConflict) {
        if (!allowPartialConflict || detectedConflict.kind === "broken-record" || detectedConflict.olderStep === undefined) {
            return { events: [], offsets: new Map(), unfinished, limited: false, atStart: false, conflict: detectedConflict };
        }
        const floor = detectedConflict.olderStep;
        const overlapAt = events.findIndex(event => event.stepIndex <= floor);
        if (overlapAt >= 0) events.length = overlapAt;
        const ascending = events.reverse();
        const firstUser = ascending.findIndex(event => event.type === "USER_INPUT");
        const kept = firstUser >= 0 ? ascending.slice(firstUser) : [];
        const keptSteps = new Set(kept.map(event => event.stepIndex));
        for (const step of [...offsets.keys()]) {
            if (!keptSteps.has(step)) offsets.delete(step);
        }
        return { events: kept, offsets, unfinished, limited: false, atStart: false, conflict: detectedConflict };
    }
    if (throughStep === undefined && !atStart) {
        events.length = cut;
        const keptSteps = new Set(events.map(event => event.stepIndex));
        for (const step of [...offsets.keys()]) {
            if (!keptSteps.has(step)) offsets.delete(step);
        }
    }
    if (!events.length && !atStart && !enough && !unfinished) throw budgetError(limit, records);
    return { events: events.reverse(), offsets, unfinished, limited: !enough && !atStart, atStart, ...(earlierProbe ? { earlierProbe } : {}) };
}

function verifyMirror(primary: Tail, mirror: Tail, makeConflict: () => AntigravityWindowConflictError): boolean {
    const first = primary.events[0]?.stepIndex;
    if (first === undefined || mirror.conflict || !mirror.events.length) throw makeConflict();
    let anchor = false;
    let overlap = false;
    for (const other of mirror.events) {
        const event = primary.events[other.stepIndex - first];
        if (!event) continue;
        try {
            verifyTranscriptEvent(event, other);
        } catch {
            throw makeConflict();
        }
        overlap = true;
        if (event.type === "USER_INPUT" && !clipped(other, "content") && !clipped(event, "content")) anchor = true;
    }
    if (!overlap) throw makeConflict();
    return anchor && !mirror.unfinished && !mirror.limited && mirror.events[0]!.stepIndex <= first
        && mirror.events.at(-1)!.stepIndex === primary.events.at(-1)!.stepIndex;
}

function validateEarlierAnchorShape(anchor: AntigravityEarlierAnchor, conversationId: string, logCount: number): void {
    if (!anchor || typeof anchor !== "object" || anchor.version !== 1) throw invalidAnchor("翻页锚点版本不受支持");
    if (anchor.conversationId !== conversationId) throw invalidAnchor("翻页锚点不属于当前对话");
    if (!Number.isSafeInteger(anchor.beforeStep) || anchor.beforeStep < 1) throw invalidAnchor("已到起点，没有更早步骤");
    if (!Number.isSafeInteger(anchor.endOffset) || anchor.endOffset < 1) throw invalidAnchor("翻页锚点偏移无效");
    if (anchor.logCount !== logCount) throw invalidAnchor("日志来源数量已变化");
    if (anchor.primary?.boundaryEnd !== anchor.endOffset) throw invalidAnchor("主日志翻页锚点偏移不一致");
    if (logCount === 2 && !anchor.mirror) throw invalidAnchor("缺少配套日志校验锚点");
    if (logCount === 1 && anchor.mirror) throw invalidAnchor("日志来源数量已减少");
    if (anchor.mirror?.endOffset !== undefined && anchor.mirror.boundaryEnd !== anchor.mirror.endOffset) {
        throw invalidAnchor("配套日志翻页锚点偏移不一致");
    }
}

export async function readAntigravityRecent(candidate: AntigravityLocalCandidate, conversation: CorpusConversation, lastRounds: number,
    options: AntigravityLocalOptions = {}, readMerged?: () => Promise<HostCorpusSnapshot>,
    recentOptions: AntigravityRecentOptions = {}): Promise<HostCorpusSnapshot> {
    const started = performance.now();
    const earlierAnchor = recentOptions.earlierAnchor;
    const forceWitness = Boolean(recentOptions.forceWitness);
    const logs: RecentLog[] = [];
    const priorWitnesses: RecentLog[] = [];
    let files = candidate.files.filter(file => file.kind === "jsonl");
    if (!files.length || files.length > 2 || candidate.id !== (conversation.canonicalId || conversation.id)) {
        throw earlierAnchor ? invalidAnchor("当前对话缺少可核实的日志文件") : unstableLog();
    }
    if (earlierAnchor) validateEarlierAnchorShape(earlierAnchor, candidate.id, files.length);
    const seenNonJsonlKinds = new Set(candidate.files.filter(file => file.kind !== "jsonl").map(file => file.kind));
    let nonJsonlChanged = false;
    if (!Number.isSafeInteger(lastRounds) || lastRounds < 1) throw new Error("lastRounds must be a positive integer");
    const maximum = options.maxBytes ?? defaultSourceBytes;
    const window = Math.floor(Math.min(maxWindowBytes, maximum) / files.length);
    if (!Number.isSafeInteger(window) || window < 1) throw budgetError(window, options.maxRecords ?? 100_000);
    const fullBudgetWarn = () => antigravityFullBudgetWarning(candidate, maximum);
    const makeConflictRecord = (base: Omit<AntigravityLogConflict, "fullSourceWithinBudget" | "hasFullFallbackSource" | "unrecoveredEarlier">,
        unrecoveredEarlier = true): AntigravityLogConflict => ({
        ...base,
        fullSourceWithinBudget: !fullBudgetWarn(),
        hasFullFallbackSource: seenNonJsonlKinds.size > 0 || candidate.files.some(file => file.kind !== "jsonl"),
        unrecoveredEarlier,
    });
    try {
        let recaptures = 0;
        for (;;) {
            try {
                for (const file of files) logs.push(await RecentLog.open(file, options));
                for (const log of logs) await log.witness(Boolean(readMerged && !earlierAnchor) || forceWitness);
                break;
            } catch (error) {
                assertAntigravityReadActive(options);
                if (error instanceof Error && (error.name === "AbortError" || error.message.startsWith("ANTIGRAVITY_LOCAL_DEADLINE"))) {
                    throw error;
                }
                if (!(error instanceof GrowthBeforeCapture) || recaptures >= 2) {
                    if (earlierAnchor) {
                        const errorCode = (error as NodeJS.ErrnoException | undefined)?.code;
                        const isAnchorDrift = error instanceof GrowthBeforeCapture
                            || errorCode === "ENOENT"
                            || (error instanceof Error && error.message.startsWith("ANTIGRAVITY_WINDOW_CHANGED:"));
                        if (isAnchorDrift) throw invalidAnchor("翻页定位时日志持续变化，无法核实历史位置");
                    }
                    throw error;
                }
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
                })) throw earlierAnchor ? invalidAnchor("翻页期间日志文件发生替换或截断") : unstableLog();
                if (!nextJsonl.some((file, index) => file.size > files[index]!.size)) {
                    throw earlierAnchor ? invalidAnchor("翻页期间日志变动无法证实为纯追加") : unstableLog();
                }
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
        for (const previous of priorWitnesses) {
            try { await previous.verify(); }
            catch (error) {
                assertAntigravityReadActive(options);
                if (earlierAnchor && error instanceof Error && error.message.startsWith("ANTIGRAVITY_WINDOW_CHANGED:")) {
                    throw invalidAnchor("翻页读取期间原日志发生变化，无法核实历史位置");
                }
                throw error;
            }
        }
        let grewSinceAnchor = false;
        if (earlierAnchor) {
            grewSinceAnchor = await logs[0]!.verifyAnchorProof(candidate.id, "primary", earlierAnchor.primary);
            if (logs[1] && earlierAnchor.mirror) {
                grewSinceAnchor = await logs[1]!.verifyAnchorProof(candidate.id, "mirror", earlierAnchor.mirror) || grewSinceAnchor;
            }
        }
        const revalidated = logs.some(log => log.revalidated);
        const capturedAt = new Date().toISOString();
        const hasOtherSources = seenNonJsonlKinds.size > 0 || candidate.files.some(file => file.kind !== "jsonl");
        let merged: HostCorpusSnapshot | undefined;
        let encodingError: Error | undefined;
        if (!earlierAnchor && readMerged && !nonJsonlChanged && (!recaptures || hasOtherSources) && !fullBudgetWarn()) {
            try { merged = await readMerged(); }
            catch (error) {
                assertAntigravityReadActive(options);
                if (error instanceof Error && "code" in error && error.code === "ERR_ENCODING_INVALID_ENCODED_DATA") encodingError = error;
                else if (!(error instanceof Error) || !/^Antigravity (?:local source set changed|JSONL grew) during projection$/u.test(error.message)) throw error;
            }
            if (hasOtherSources && merged && merged.sourceComplete && !merged.partial) {
                for (const log of logs) await log.verify();
                return merged;
            }
        }
        const primary = await scan(
            logs[0]!,
            candidate,
            earlierAnchor ? lastRounds : lastRounds + 1,
            window,
            options,
            {
                endOffset: earlierAnchor?.endOffset,
                expectedLastStep: earlierAnchor ? earlierAnchor.beforeStep - 1 : undefined,
                allowPartialConflict: true,
                probeEarlierOnFull: Boolean(earlierAnchor),
            },
        );
        if (primary.conflict && !primary.events.length) {
            throw buildConflictError(makeConflictRecord(primary.conflict));
        }
        const events = primary.events;
        if (encodingError && !primary.unfinished) throw encodingError;
        if (!events.length || !events.some(event => event.type === "USER_INPUT")) {
            if (primary.conflict) throw buildConflictError(makeConflictRecord(primary.conflict));
            if (earlierAnchor) {
                if (primary.atStart) {
                    throw new Error("ANTIGRAVITY_WINDOW_BUDGET: 翻页锚点之前仅剩非用户记录，已到日志起点，没有更早的用户轮次。");
                }
                throw invalidAnchor("翻页锚点之前没有可读取的完整用户轮次");
            }
            throw new Error("ANTIGRAVITY_WINDOW_PENDING: 日志尾段没有可固定的完整用户轮次。请等本轮写完再读。");
        }
        let paired = true;
        let mirrorTail: Tail | undefined;
        if (logs[1]) {
            if (earlierAnchor && (earlierAnchor.mirror?.endOffset === undefined || earlierAnchor.mirror.endOffset <= 0)) {
                paired = false;
            } else {
                mirrorTail = await scan(
                    logs[1],
                    candidate,
                    lastRounds,
                    window,
                    options,
                    {
                        throughStep: events[0]!.stepIndex,
                        endOffset: earlierAnchor?.mirror?.endOffset,
                        allowPartialConflict: false,
                    },
                );
                if (earlierAnchor && !mirrorTail.conflict && mirrorTail.atStart && !mirrorTail.events.length) {
                    paired = false;
                } else {
                    paired = verifyMirror(primary, mirrorTail, () => buildConflictError(makeConflictRecord({ kind: "mirror-mismatch" })));
                }
            }
        }
        const current = await antigravityConversationFiles(candidate.root, candidate.nativeId, options);
        if (JSON.stringify(current.filter(file => file.kind === "jsonl").map(file => file.path)) !== JSON.stringify(files.map(file => file.path))) {
            throw earlierAnchor ? invalidAnchor("翻页读取期间日志来源集合已变化") : unstableLog();
        }
        let grew = false;
        for (const log of logs) {
            try { grew = await log.verify() || grew; }
            catch (error) {
                assertAntigravityReadActive(options);
                if (earlierAnchor && error instanceof Error && error.message.startsWith("ANTIGRAVITY_WINDOW_CHANGED:")) {
                    throw invalidAnchor("翻页读取期间原日志发生变化，无法核实历史位置");
                }
                throw error;
            }
        }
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
        const closed = earlierAnchor ? true : finalReply(events[last]);
        const incomplete = earlierAnchor ? false : (primary.unfinished || !closed);
        if (!earlierAnchor && merged && !recaptures && !grew && !incomplete && paired && !primary.conflict
            && !merged.warnings?.some(warning => warning.startsWith("ANTIGRAVITY_JSONL_STEP_CONFLICT:"))) return merged;
        const rounds = antigravityEventsToRounds(events, "original");
        if (!closed) rounds.pop();
        const validRounds = rounds.filter(round => round.userMessages?.length);
        const selected = validRounds.slice(-lastRounds);
        if (!selected.length) {
            if (primary.conflict) {
                throw buildConflictError(makeConflictRecord(primary.conflict), "末尾未结束轮次之外没有可证的完整轮次。");
            }
            if (earlierAnchor) throw invalidAnchor("翻页锚点之前没有可读取的完整用户轮次");
            throw new Error("ANTIGRAVITY_WINDOW_PENDING: 最后一轮还未结束，当前窗口没有更早的完整轮次；请等本轮结束后再读。");
        }
        const startStep = selected[0]!.startStep;
        const endStep = selected.at(-1)!.endStep;
        const stoppedAtConflict = Boolean(primary.conflict && validRounds[0]!.startStep === startStep);
        const conflictDetail = stoppedAtConflict && primary.conflict
            ? makeConflictRecord({
                ...primary.conflict,
                contiguousTailStartStep: startStep,
                contiguousTailEndStep: endStep,
                contiguousTailRounds: selected.length,
            })
            : undefined;
        const truncated = events.some(event => event.stepIndex >= startStep && event.stepIndex <= endStep
            && Array.isArray(event.raw.truncated_fields) && event.raw.truncated_fields.length);
        if (recaptures) warnings.push("ANTIGRAVITY_WINDOW_RECAPTURED: 定位时日志有增长，已放弃初次定位，从新时点重新固定范围。");
        if (revalidated) warnings.push("ANTIGRAVITY_WINDOW_REVALIDATED: 首次核对时日志仍在增长，只返回重新逐字节核对过的范围。更早时点的内容与后续新增记录均未确认。");
        else if (grew || grewSinceAnchor) warnings.push("ANTIGRAVITY_WINDOW_APPENDED: 读取期间日志仍在追加。原有前缀校验一致，未混入后续内容。");
        if (conflictDetail) {
            warnings.push("ANTIGRAVITY_WINDOW_CONFLICT_TRUNCATED: " + describeConflict(conflictDetail)
                + "，已停止向前拼接，仅保留可证连续尾段原步骤 " + startStep + "–" + endStep + "（" + selected.length + " 轮）。"
                + conflictNextStep(conflictDetail.fullSourceWithinBudget, conflictDetail.hasFullFallbackSource));
        }
        if (incomplete) warnings.push("ANTIGRAVITY_WINDOW_PENDING: 尾部有未结束的轮次或尚未写完的记录，已跳过。");
        if (mixed) warnings.push("ANTIGRAVITY_WINDOW_LOG_ONLY: 只读日志，未合并数据库或 PB 独有步骤，无法确认跨来源的最新轮次。");
        if (!paired) warnings.push("ANTIGRAVITY_WINDOW_UNPAIRED: 两份日志进度不同或缺少可逐字核对的用户输入，仅使用完整日志，未拼接。");
        if (truncated) warnings.push("ANTIGRAVITY_TRUNCATED_FIELDS: 来源日志本身有缩略字段，未恢复省略内容。");
        if (primary.limited && selected.length < lastRounds) warnings.push("ANTIGRAVITY_WINDOW_BUDGET: 单日志解析上限 " + window + " 字节，已取得 " + selected.length + " 轮；可按已就绪范围读取。");
        const probeHead = validRounds[0]!.startStep === startStep ? primary.earlierProbe : undefined;
        const missingStart = selected.length < lastRounds && !conflictDetail && probeHead !== "at_start" && (!primary.atStart || events[0]!.stepIndex !== 0);
        if (missingStart && !primary.limited) warnings.push("ANTIGRAVITY_WINDOW_PREFIX: 日志缺少更早步骤，未覆盖所需的全部轮次。");
        const fullWarning = antigravityFullBudgetWarning(candidate, maximum, true);
        if (fullWarning) warnings.push(fullWarning);

        const startOffset = primary.offsets.get(startStep);
        const reachedFileHead = Boolean(primary.atStart && validRounds[0]!.startStep === startStep);
        let nextAnchor: AntigravityEarlierAnchor | undefined;
        let earlierUnavailableReason: AntigravityLogWindow["earlierUnavailableReason"];
        if (stoppedAtConflict) {
            earlierUnavailableReason = "step_conflict";
        } else if (startStep === 0 || (reachedFileHead && events[0]!.stepIndex === 0) || probeHead === "at_start") {
            earlierUnavailableReason = "at_start";
        } else if (reachedFileHead || probeHead === "missing_prefix") {
            earlierUnavailableReason = "missing_prefix";
        } else if (probeHead === "window_budget") {
            earlierUnavailableReason = "window_budget";
        } else if (startOffset !== undefined && startOffset > 0) {
            const primaryProof = await logs[0]!.buildAnchorProof(candidate.id, "primary", startOffset);
            if (primaryProof) {
                if (logs[1]) {
                    const mirrorOffset = mirrorTail?.offsets.get(startStep);
                    const mirrorProof = await logs[1]!.buildAnchorProof(candidate.id, "mirror", mirrorOffset ?? logs[1]!.file.size);
                    if (mirrorProof) {
                        nextAnchor = {
                            version: 1,
                            conversationId: candidate.id,
                            beforeStep: startStep,
                            endOffset: startOffset,
                            logCount: 2,
                            primary: primaryProof,
                            mirror: { ...mirrorProof, ...(mirrorOffset !== undefined && mirrorOffset > 0 ? { endOffset: mirrorOffset } : {}) },
                        };
                    }
                } else {
                    nextAnchor = {
                        version: 1,
                        conversationId: candidate.id,
                        beforeStep: startStep,
                        endOffset: startOffset,
                        logCount: 1,
                        primary: primaryProof,
                    };
                }
            }
            if (!nextAnchor) earlierUnavailableReason = "window_budget";
        } else {
            earlierUnavailableReason = "at_start";
        }

        const partial = revalidated || mixed || !paired || incomplete || truncated || missingStart || Boolean(conflictDetail);
        const revision = createHash("sha256").update(JSON.stringify(["antigravity-tail/v1", candidate.id,
            logs.map(log => log.key), startStep, endStep, selected.length, partial, Boolean(earlierAnchor)])).digest("hex");
        const bytes = logs.reduce((sum, log) => sum + log.bytesRead, 0);
        const logBytes = files.reduce((sum, file) => sum + file.size, 0);
        warnings.unshift("ANTIGRAVITY_WINDOW: " + new Date(capturedAt).toLocaleString("zh-CN", { hour12: false })
            + "（本机时间）" + (earlierAnchor ? "沿历史锚点往前固定日志 " : "固定日志 ")
            + selected.length + " 轮，原步骤 " + startStep + "–" + endStep
            + (earlierAnchor ? "（位于原步骤 " + earlierAnchor.beforeStep + " 之前）。" : "。"));
        const logWindow: AntigravityLogWindow = {
            capturedAt,
            startStep,
            endStep,
            rounds: selected.length,
            tailBytes: bytes,
            logBytes,
            appended: grew || grewSinceAnchor,
            openTailExcluded: incomplete,
            paired: logs.length === 2 && paired,
            unmergedSources,
            hasEarlierSteps: Boolean(nextAnchor),
            ...(nextAnchor ? { earlierAnchor: nextAnchor } : {}),
            ...(earlierUnavailableReason ? { earlierUnavailableReason } : {}),
            ...(conflictDetail ? { conflict: conflictDetail } : {}),
        };
        return {
            logWindow,
            conversation: { ...conversation, canonicalId: candidate.id, sourceKind: "antigravity-" + candidate.root.kind + "-jsonl", rolloutPath: files[0]!.path },
            revision, rounds: selected.map((round, index) => ({ ...round, roundIndex: index + 1, legacyRoundIndices: [index + 1] })),
            roundNumbering: "relative", sourceComplete: false, rangeComplete: !partial, partial, warnings,
            sourceBytes: bytes, timings: { totalMs: performance.now() - started, tailBytes: bytes, logCount: logs.length,
                appended: Number(grew || grewSinceAnchor), recaptures, sourceSetBytes: candidate.bytes },
        };
    } finally {
        await Promise.all([...logs, ...priorWitnesses].map(log => log.close()));
    }
}
