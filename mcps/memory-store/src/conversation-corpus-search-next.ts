import type { CorpusTaskCoverage } from "./conversation-corpus-task-store.js";
import type { CorpusSearchRequest } from "./conversation-corpus-types.js";

export interface CorpusSearchContinuationState {
    ownerId: string;
    taskId: string;
    status: string;
    revision: number;
    nextAfterRevision?: number;
    continuationCursor?: string;
    nextCursor?: string;
    cursor?: string;
    hasMore?: boolean;
    changes?: { throughRevision: number; hasMore: boolean };
    error?: string;
    coverage?: Pick<CorpusTaskCoverage, "candidateConversations" | "errors"> & Partial<CorpusTaskCoverage>;
    warnings?: string[];
    request: Omit<CorpusSearchRequest, "dataChains" | "conversationIds"> & {
        dataChains: readonly string[];
        conversationIds?: readonly string[];
    };
}

export interface CorpusSearchNextCall {
    action: "search_all_status" | "search_all_resume";
    conversationId: string;
    taskId: string;
    dataChain?: string;
    dataChains?: string[];
    conversationIds?: string[];
    afterRevision?: number;
    waitSeconds?: number;
    continuationCursor?: string;
}

type RecentSearchNextCall = Pick<CorpusSearchRequest, "query" | "allTerms" | "anyTerms" | "excludeTerms"
    | "intersectionScope" | "maxHits" | "messageRoles" | "caseSensitive"> & {
    action: "read_fast";
    dataChain: "antigravity" | "codex";
    conversationId: string;
    conversationIds: [string];
    lastRounds: 12;
    prepareCache: false;
    searchExpression?: CorpusSearchRequest["expression"];
    searchSort?: CorpusSearchRequest["sort"];
};

interface SearchContinuation {
    next?: CorpusSearchNextCall | RecentSearchNextCall;
    afterWrite?: CorpusSearchNextCall;
    nextKind: "wait" | "page" | "resume" | "recent" | "error" | "complete" | "unknown";
    warnings?: string[];
}

function antigravityBudgetContinuation(state: CorpusSearchContinuationState): SearchContinuation | undefined {
    const { request, coverage } = state;
    const target = request.conversationIds?.[0];
    if (request.dataChains.length !== 1 || request.dataChains[0] !== "antigravity"
        || request.conversationIds?.length !== 1 || !target?.trim() || coverage?.candidateConversations !== 1) return undefined;
    const budgetError = coverage.errors.find(error => error.source === "antigravity" && error.conversationId === target
        && error.message.startsWith("ANTIGRAVITY_LOCAL_BYTE_BUDGET:"));
    if (!budgetError) return undefined;
    const incomplete = "整组搜索超过读取上限，当前命中数（包括 0）不代表全对话结果。";
    if (!budgetError.message.includes("read_fast(dataChain=antigravity,")) {
        return { nextKind: "error", warnings: [incomplete + "未确认有可局部读取的 JSONL 日志，不能从近期范围继续搜索。"] };
    }
    return {
        nextKind: "recent",
        warnings: [incomplete + "可先准备最近 12 轮，再按原条件在已就绪范围内搜索并向前续查。"],
        next: recentCall(state, "antigravity", target),
    };
}

function recentCall(state: CorpusSearchContinuationState, dataChain: RecentSearchNextCall["dataChain"], target: string): RecentSearchNextCall {
    const { request } = state;
    return {
        action: "read_fast", dataChain, conversationId: state.ownerId, conversationIds: [target],
        lastRounds: 12, prepareCache: false,
        ...(request.query !== undefined ? { query: request.query } : {}),
        ...(request.allTerms !== undefined ? { allTerms: request.allTerms } : {}),
        ...(request.anyTerms !== undefined ? { anyTerms: request.anyTerms } : {}),
        ...(request.excludeTerms !== undefined ? { excludeTerms: request.excludeTerms } : {}),
        ...(request.expression !== undefined ? { searchExpression: request.expression } : {}),
        ...(request.intersectionScope !== undefined ? { intersectionScope: request.intersectionScope } : {}),
        ...(dataChain === "antigravity" && request.maxHits !== undefined ? { maxHits: request.maxHits } : {}),
        ...(request.messageRoles !== undefined ? { messageRoles: request.messageRoles } : {}),
        ...(request.caseSensitive !== undefined ? { caseSensitive: request.caseSensitive } : {}),
        ...(request.sort !== undefined ? { searchSort: request.sort } : {}),
    };
}

const roleSourceDrift = /^Codex role-proof (?:source chain changed while proving roles|source changed (?:after discovery|while reading metadata|before completion)|replica changed (?:while reading metadata|before completion)|source disappeared|replica inventory changed before body scan)$/u;

function codexRoleContinuation(state: CorpusSearchContinuationState, afterWrite: CorpusSearchNextCall): SearchContinuation | undefined {
    const { coverage, request } = state;
    if (!coverage || state.error || coverage.sourceStatuses?.some(item =>
        item.source === "codex" ? item.status === "error" : item.status !== "ok") || request.purpose === "prepare" || coverage.discoveryComplete === false
        || !coverage.errors.length || coverage.pendingConversations || coverage.partialConversations
        || coverage.candidateConversations !== (coverage.committedConversations ?? 0) + coverage.errors.length
        || !coverage.errors.every(error => error.source === "codex" && roleSourceDrift.test(error.message))) return;
    const target = request.conversationIds?.[0];
    const single = coverage.candidateConversations === 1 && request.dataChains.length === 1 && request.dataChains[0] === "codex"
        && request.conversationIds?.length === 1 && target && coverage.errors[0]!.conversationId.toLowerCase() === target.toLowerCase();
    const summary = single ? "核对消息角色时来源发生变化，本次尚未扫描正文（0 条）。这不代表没有命中。"
        : `已完成 ${coverage.committedConversations ?? 0} 个对话；另有 ${coverage.errors.length} 个 Codex 对话在核对消息角色时来源发生变化，本次未扫描这些对话的正文。`;
    const warnings = [summary + "请等写入稳定后再用 afterWrite 续查原任务。"];
    if (!single || !coverage.errors[0]?.codexMainHeaderVerified || request.parentConversationId || request.workspaces?.length || request.threadMode === "children"
        || (!request.query?.trim() && !request.expression && !request.allTerms?.length && !request.anyTerms?.length)) {
        return { nextKind: "error", afterWrite, warnings };
    }
    warnings.push("只需近期内容时，可先用 next 准备最近 12 轮，再用 searchNext 按原条件搜索已就绪范围。局部结果不代表整段对话。");
    return { nextKind: "recent", next: recentCall(state, "codex", target), afterWrite, warnings };
}

export function corpusSearchContinuation(state: CorpusSearchContinuationState): SearchContinuation {
    const identity = { conversationId: state.ownerId, taskId: state.taskId,
        ...(state.request.dataChains.length === 1 ? { dataChain: state.request.dataChains[0] } : { dataChains: [...state.request.dataChains] }),
        ...(state.request.conversationIds ? { conversationIds: [...state.request.conversationIds] } : {}) };
    const afterRevision = state.nextAfterRevision ?? state.changes?.throughRevision ?? state.revision;
    const statusNext: CorpusSearchNextCall = { action: "search_all_status", ...identity, afterRevision, waitSeconds: 30 };
    const budget = state.status === "partial" ? antigravityBudgetContinuation(state) : undefined;
    const warnings = budget?.warnings;
    const snapshotCursor = state.nextCursor ?? state.continuationCursor ?? (state.hasMore ? state.cursor : undefined);
    if (snapshotCursor) return { next: { action: "search_all_status", ...identity, continuationCursor: snapshotCursor, waitSeconds: 0 },
        nextKind: "page", ...(warnings ? { warnings } : {}) };
    if (state.changes?.hasMore) return { next: { ...statusNext, waitSeconds: 0 }, nextKind: "page", ...(warnings ? { warnings } : {}) };
    if (budget) return budget;
    if (state.status === "partial") {
        const blocked = codexRoleContinuation(state, { action: "search_all_resume", ...identity });
        if (blocked) return blocked;
    }
    if (state.status === "running" || state.status === "queued") return { next: statusNext, nextKind: "wait" as const };
    if (state.status === "partial" || state.status === "cancelled") {
        return { next: { action: "search_all_resume", ...identity }, nextKind: "resume" as const };
    }
    if (state.status === "error") return { nextKind: "error" as const };
    if (state.status === "completed") return { nextKind: "complete" as const };
    return { nextKind: "unknown" as const };
}
