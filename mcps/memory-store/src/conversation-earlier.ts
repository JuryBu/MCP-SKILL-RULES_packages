import type { CorpusMessageRole, CorpusProjection } from "./conversation-corpus-types.js";
import { availableProgressiveRoles } from "./conversation-progressive-projection.js";
import type { EarlierPage, ProgressiveRequest, RecentSearch } from "./conversation-progressive-task-types.js";
import type { ProgressiveSource } from "./conversation-progressive-types.js";
import { ToolBusinessError } from "./tool-business-error.js";

export function recentSearch(params: RecentSearch): RecentSearch | undefined {
    const { query, allTerms, anyTerms, excludeTerms, searchExpression, intersectionScope, searchSort, caseSensitive, maxHits } = params;
    if (!query?.trim() && !allTerms?.length && !anyTerms?.length && !searchExpression) return;
    return { query, allTerms, anyTerms, excludeTerms, searchExpression, intersectionScope, searchSort, caseSensitive, maxHits };
}

export function earlierCall(request: ProgressiveRequest, taskId: string, source: ProgressiveSource) {
    return {
        action: "read_fast" as const, beforeTaskId: taskId, sourceRevision: source.revision, conversationId: request.ownerId,
        conversationIds: [request.conversationId], dataChain: request.dataChain, lastRounds: request.initialRounds, prepareCache: false,
        messageRoles: [...availableProgressiveRoles(source)], depth: request.depth, link: request.link,
        ...(request.interactionView === "personal" ? { interactionView: "personal" as const } : {}),
        ...recentSearch(request.recentSearch ?? {}),
    };
}

export function searchPageCall(request: ProgressiveRequest, taskId: string, roles?: readonly CorpusMessageRole[]) {
    if (!request.recentSearch || !roles || request.interactionView === "personal" || !["antigravity", "codex"].includes(request.dataChain)) return;
    return { action: "search_ready", conversationId: request.ownerId, dataChain: request.dataChain, taskId,
        messageRoles: [...roles], depth: request.depth, ...recentSearch(request.recentSearch) };
}

export function assertEarlierOptions(params: {
    beforeTaskId?: string; sourceRevision?: string; action: string; taskId?: string; progressiveTaskId?: string;
    rangeRef?: string; blockId?: string; startRound?: number; endRound?: number; interactionView?: string;
    prepareCache?: boolean; fullFetchCache?: boolean; buildOrder?: string; source?: string;
    forceRefresh?: boolean; progressive?: boolean; cacheGeneration?: string; continuationCursor?: string;
    forceRawCacheRebuild?: boolean;
}, dataChain: string) {
    if (params.beforeTaskId === undefined) return;
    if (!/^progressive-[0-9a-f-]{36}$/.test(params.beforeTaskId) || !/^[0-9a-f]{64}$/.test(params.sourceRevision ?? "")
        || !(dataChain === "antigravity" || dataChain === "codex" && params.interactionView === "personal")
        || params.taskId || params.progressiveTaskId || params.rangeRef || params.blockId || params.cacheGeneration || params.continuationCursor
        || params.prepareCache || params.fullFetchCache || params.buildOrder === "oldest" || params.source === "cache"
        || params.source === "ls" || params.forceRefresh || params.forceRawCacheRebuild || params.progressive === false
        || params.startRound !== undefined || params.endRound !== undefined) {
        throw new ToolBusinessError("EARLIER_PAGE_OPTIONS", "往前翻页需要上一页的任务和版本，不能同时指定其它范围。",
            "请照用上一页的 earlier 参数。需要其它范围时，另开 read_fast。");
    }
}

export function pageRecovery(request: ProgressiveRequest, taskId: string, error?: string) {
    if (!error || request.direction !== "latest") return {};
    const conversationId = request.ownerId;
    const dataChain = request.dataChain;
    if (request.before && /(?:ANTIGRAVITY_ANCHOR_INVALID|ANTIGRAVITY_WINDOW_CHANGED|CODEX_PAGE_CHANGED|EARLIER_PAGE_UNAVAILABLE|Codex window source changed)/u.test(error)) {
        return {
            recoveryNote: "上一页仍可按原任务和固定引用读取。若要查现在的内容，可重新从最新一页开始，不能把它当成原页的延续。",
            newestPage: { action: "read_fast", conversationId, dataChain, conversationIds: [request.conversationId],
                lastRounds: request.initialRounds, prepareCache: false, messageRoles: request.messageRoles, depth: request.depth,
                link: request.link, interactionView: request.interactionView, ...recentSearch(request.recentSearch ?? {}) },
        };
    }
    if (request.before || request.fullFetchCache || request.forceRawCacheRebuild) return {};
    const changed = dataChain === "codex" ? /Codex history changed while reading its session header|Codex window source changed/u
        : dataChain === "antigravity" ? /ANTIGRAVITY_WINDOW_CHANGED|Antigravity (?:JSONL grew|local source set changed) during projection/u : undefined;
    if (changed?.test(error)) return {
        recoveryNote: "读取时记录发生了变化，没能确认同一版本。等本轮写完后可用原任务再读；不需要重新填写目标和范围。",
        afterWrite: { action: "prepare_resume", conversationId, dataChain, taskId },
    };
    return {};
}

export function hostEarlierPage(input: CorpusProjection, first: number | undefined): EarlierPage | undefined {
    if (input.conversation.source !== "antigravity") return;
    const log = input.logWindow;
    if (log) return log.hasEarlierSteps && log.earlierAnchor && log.earlierUnavailableReason !== "step_conflict"
        ? { kind: "antigravity-log", anchor: log.earlierAnchor } : undefined;
    if (input.roundNumbering === "absolute" && input.totalRounds !== undefined && first !== undefined && first > 1
        && !input.partial && input.requestedRangeComplete === true) {
        return { kind: "antigravity-rounds", beforeRound: first, revision: input.revision };
    }
}

export function assertHostEarlierPage(page: EarlierPage, input: CorpusProjection, amount: number) {
    const invalid = () => new Error("ANTIGRAVITY_ANCHOR_INVALID: 当前来源无法接上之前的范围，旧页仍可读。请从最新一页重新读取。");
    if (page.kind === "antigravity-log") {
        if (!input.logWindow || input.logWindow.endStep !== page.anchor.beforeStep - 1) throw invalid();
        return;
    }
    if (page.kind !== "antigravity-rounds" || input.revision !== page.revision || input.roundNumbering !== "absolute"
        || input.requestedRangeComplete !== true || input.partial || !input.rounds) throw invalid();
    const start = Math.max(1, page.beforeRound - amount);
    if (input.rounds.length !== page.beforeRound - start || !input.rounds.every((round, index) => round.roundIndex === start + index)) throw invalid();
}
