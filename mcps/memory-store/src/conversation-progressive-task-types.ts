import { z } from "zod";
import { normalizeResumePayload } from "./background-recovery.js";
import type { ProgressiveSource } from "./conversation-progressive-types.js";
import type { ConversationLinkMode } from "./chain.js";
import type { AntigravityEarlierAnchor, CodexInteractionView, CorpusMessageRole, CorpusSearchExpression } from "./conversation-corpus-types.js";
import type { CodexEarlierAnchor } from "./codex-personal-pages.js";
import type { Depth } from "./trajectory.js";
import type { ConversationSourceCacheKey } from "./conversation-source-cache.js";
import { CORPUS_SOURCES, type CorpusSource } from "./conversation-corpus-sources.js";
import { conversationTool } from "./tools/tool-definitions.js";

export const PROGRESSIVE_MESSAGE_ROLES: readonly CorpusMessageRole[] = ["user", "assistant", "tool", "subagent"];

export function normalizeProgressiveProjection(messageRoles?: readonly string[], depth: string = "normal"): { messageRoles: CorpusMessageRole[]; depth: Depth } {
    if (!["brief", "normal", "full"].includes(depth)) throw new Error("Invalid progressive depth; use brief, normal or full");
    if (messageRoles !== undefined && (!Array.isArray(messageRoles) || !messageRoles.length || messageRoles.some(role => ![...PROGRESSIVE_MESSAGE_ROLES, "model"].includes(role)))) {
        throw new Error("Progressive messageRoles must contain user/assistant/model/tool/subagent; use the legacy full-cache read for system views");
    }
    const selected = messageRoles?.map(role => role === "model" ? "assistant" : role)
        ?? (depth === "full" ? PROGRESSIVE_MESSAGE_ROLES : ["user", "assistant"]);
    return { messageRoles: PROGRESSIVE_MESSAGE_ROLES.filter(role => selected.includes(role)), depth: depth as Depth };
}

export type EarlierPage =
    | { kind: "antigravity-log"; anchor: AntigravityEarlierAnchor }
    | { kind: "antigravity-rounds"; beforeRound: number; revision: string }
    | { kind: "codex-personal"; anchor: CodexEarlierAnchor };

export interface RecentSearch {
    query?: string;
    allTerms?: string[];
    anyTerms?: string[];
    excludeTerms?: string[];
    searchExpression?: CorpusSearchExpression;
    intersectionScope?: "conversation" | "round" | "message";
    searchSort?: "latest_match" | "activity" | "occurrences" | "messages";
    caseSensitive?: boolean;
    maxHits?: number;
}

export interface ProgressiveRequest {
    before?: { taskId: string; revision: string };
    recentSearch?: RecentSearch;
    ownerId: string;
    conversationId: string;
    direction: "latest" | "oldest";
    initialRounds: number;
    interactionView?: CodexInteractionView;
    buildFull: boolean;
    dataChain: CorpusSource;
    link?: ConversationLinkMode;
    messageRoles?: CorpusMessageRole[];
    messageRolesExplicit?: boolean;
    depth?: Depth;
    deadlineMs?: number;
    fullFetchCache?: boolean;
    forceRawCacheRebuild?: boolean;
}

export interface ProgressiveTaskPayload {
    earlierInput?: EarlierPage;
    version: 1;
    taskId: string;
    directory: string;
    request: ProgressiveRequest;
    phase?: "initial" | "full";
    initialDeadlineAt?: number;
}

export interface ProgressiveReadyGeneration {
    directory: string;
    source: ProgressiveSource;
}

export interface ProgressiveReadyState {
    earlierPage?: { revision: string; key: string };
    version: 1;
    phase: string;
    current?: ProgressiveReadyGeneration;
    preferredBlockIds?: string[];
    previous: ProgressiveReadyGeneration[];
    requestedRangeComplete: boolean;
    fullCacheGeneration?: string;
    fullFetchCache?: { cacheKey: ConversationSourceCacheKey; cacheGeneration: string; conversationId: string; sourcePartial: boolean; roundCount: number };
    updatedAt: string;
    warnings: string[];
    historicalWarnings?: string[];
    initialWindow?: { revision: string; kind: string; endRound: number };
}

const searchInput = conversationTool.inputSchema;
const recentSearchSchema = z.object({
    query: searchInput.query,
    allTerms: searchInput.allTerms,
    anyTerms: searchInput.anyTerms,
    excludeTerms: searchInput.excludeTerms,
    searchExpression: searchInput.searchExpression,
    intersectionScope: searchInput.intersectionScope,
    searchSort: searchInput.searchSort,
    caseSensitive: searchInput.caseSensitive,
    maxHits: searchInput.maxHits.unwrap().int().min(1).max(100000).optional(),
}).strict();

function isPlainRecord(value: unknown): value is Record<string, unknown> {
    if (!value || typeof value !== "object" || Array.isArray(value)) return false;
    const prototype = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
}

function isBoundedSearchExpression(value: unknown, depth = 0, budget = { nodes: 0 }): boolean {
    if (depth > 64 || ++budget.nodes > 1024 || !isPlainRecord(value)) return false;
    const keys = Object.keys(value);
    if (keys.length !== 1) return false;
    const operator = keys[0];
    const operand = value[operator];
    if (operator === "term") return typeof operand === "string" && Boolean(operand.trim());
    if (operator === "not") return isBoundedSearchExpression(operand, depth + 1, budget);
    if ((operator !== "all" && operator !== "any") || !Array.isArray(operand) || !operand.length || operand.length > 100) return false;
    for (const child of operand) if (!isBoundedSearchExpression(child, depth + 1, budget)) return false;
    return true;
}

function isRecentSearch(value: unknown): value is RecentSearch {
    if (!isPlainRecord(value)) return false;
    for (const key of ["allTerms", "anyTerms", "excludeTerms"] as const) {
        const terms = value[key];
        if (Array.isArray(terms) && terms.length > 100) return false;
    }
    if (value.searchExpression !== undefined && !isBoundedSearchExpression(value.searchExpression)) return false;
    const parsed = recentSearchSchema.safeParse(value);
    if (!parsed.success) return false;
    const { query, allTerms, anyTerms, excludeTerms, searchExpression } = parsed.data;
    if (query !== undefined && !query.trim()) return false;
    if (!query && !allTerms?.length && !anyTerms?.length && !searchExpression) return false;
    if ([allTerms, anyTerms, excludeTerms].some(terms => terms?.some(term => !term.trim()))) return false;
    try {
        normalizeResumePayload({ request: { recentSearch: value } });
        return true;
    } catch {
        return false;
    }
}

export function isProgressiveRequest(value: unknown): value is ProgressiveRequest {
    if (!value || typeof value !== "object") return false;
    const request = value as ProgressiveRequest;
    return typeof request.ownerId === "string" && Boolean(request.ownerId.trim()) && request.ownerId.length <= 4096
        && typeof request.conversationId === "string" && Boolean(request.conversationId.trim()) && request.conversationId.length <= 4096
        && CORPUS_SOURCES.includes(request.dataChain)
        && (request.recentSearch === undefined || isRecentSearch(request.recentSearch))
        && (request.before === undefined || Boolean(request.before && /^progressive-[a-f0-9-]{36}$/.test(request.before.taskId)
            && /^[a-f0-9]{64}$/.test(request.before.revision) && request.direction === "latest" && !request.buildFull
            && !request.fullFetchCache && (request.dataChain === "antigravity" || request.dataChain === "codex" && request.interactionView === "personal")))
        && (request.interactionView === undefined || request.interactionView === "all" || request.interactionView === "personal"
            && request.dataChain === "codex" && request.direction === "latest" && !request.fullFetchCache)
        && (request.link === undefined || ["reference", "summary", "expand_children"].includes(request.link))
        && (request.depth === undefined || ["brief", "normal", "full"].includes(request.depth))
        && (request.messageRolesExplicit === undefined || typeof request.messageRolesExplicit === "boolean")
        && (request.fullFetchCache === undefined || typeof request.fullFetchCache === "boolean")
        && (request.forceRawCacheRebuild === undefined || typeof request.forceRawCacheRebuild === "boolean")
        && (request.deadlineMs === undefined || (Number.isSafeInteger(request.deadlineMs) && request.deadlineMs > 0))
        && (request.messageRoles === undefined || (Array.isArray(request.messageRoles)
            && request.messageRoles.length > 0 && request.messageRoles.length <= PROGRESSIVE_MESSAGE_ROLES.length
            && new Set(request.messageRoles).size === request.messageRoles.length
            && request.messageRoles.every(role => PROGRESSIVE_MESSAGE_ROLES.includes(role))))
        && ["latest", "oldest"].includes(request.direction)
        && Number.isSafeInteger(request.initialRounds)
        && request.initialRounds > 0 && request.initialRounds <= 100000
        && typeof request.buildFull === "boolean";
}

export function isProgressiveTaskPayload(value: unknown): value is ProgressiveTaskPayload {
    if (!value || typeof value !== "object") return false;
    const payload = value as ProgressiveTaskPayload;
    return payload.version === 1 && /^progressive-[a-f0-9-]{36}$/.test(payload.taskId)
        && typeof payload.directory === "string" && Boolean(payload.directory)
        && isProgressiveRequest(payload.request)
        && (payload.phase === undefined || ["initial", "full"].includes(payload.phase))
        && (payload.initialDeadlineAt === undefined || (Number.isSafeInteger(payload.initialDeadlineAt) && payload.initialDeadlineAt > 0));
}

