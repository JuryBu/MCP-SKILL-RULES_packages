import { normalizeDataChain, type DataChain, type ConversationLinkMode, type ConversationLogicalChainMode } from "./chain.js";
import {
    getCodexThreadAsync,
    assertCodexSourceVersion,
    captureCodexSourceVersionAsync,
    createCodexSourceRevisionAccumulator,
    codexSourceRevisionFromRounds,
    loadCodexConversationAsync,
    loadCodexConversationToRoundSinkAsync,
    readCodexRoundTail,
    resolveCurrentCodexThreadIdAsync,
    resolveCodexThreadIdAsync,
    isCodexSessionStoreAvailable,
    type CodexConversationData,
    type CodexSourceVersionExpectation,
    type CodexSourceByteCheckpoint,
    type CodexRoundTailCheckpoint,
} from "./codex-client.js";
import { assertCodexHistorySourceAsync, CodexHistorySourceMismatchError, type CodexHistorySource } from "./codex-history-source.js";
import {
    CLAUDE_CODE_NORMALIZATION_VERSION,
    getClaudeCodeThread,
    loadClaudeCodeConversationAsync,
    readClaudeCodeRoundTail,
    resolveClaudeCodeThreadId,
    isClaudeCodeStoreAvailable,
    type ClaudeCodeConversationData,
} from "./claude-code-client.js";
import {
    listRecentWindsurfThreads,
    loadWindsurfConversation,
    resolveWindsurfThreadId,
    isWindsurfStoreAvailable,
    withLegacyWindsurfFallback,
    type WindsurfConversationReadResult,
} from "./windsurf-client.js";
import {
    readDshSessionFingerprint,
    readDshSession,
    resolveDshSessionsRoot,
    type DshSessionHeader,
    type DshSessionProvenance,
} from "./dsh-session-reader.js";
import {
    normalizeDshSessionReadResult,
    type DshConversionDiagnostic,
} from "./dsh-client.js";
import type { ConcurrencyGateRequestClass } from "./concurrency-gate.js";
import { withConversationSourcePressure } from "./conversation-source-pressure.js";
import { isAntigravityLS } from "./lifecycle.js";
import { fetchTrajectory, getCurrentCascadeId, isLsAvailable, listLiveAntigravityConversationIds } from "./ls-client.js";
import { setCurrentContext } from "./conversation-router.js";
import { antigravityDataRoots, fingerprintAntigravityLocalConversation, loadAntigravityLocalConversation, ANTIGRAVITY_LOCAL_NORMALIZATION_VERSION } from "./antigravity-local-history.js";
import { createConsecutiveHumanRoundMerger, mergeConsecutiveHumanRounds, normalizeConversationAutomationRound, parseRounds, type ConversationRound } from "./trajectory.js";
import {
    buildConversationCompactionMetadata,
    projectConversationRoundForRecallMetadata,
    type ConversationCompactionMetadata,
} from "./conversation-recall.js";
import { projectConversationRoundForRecord } from "./conversation-record-projection.js";
import {
    readCachedConversationSourceCacheRounds,
    iterateCachedConversationSourceCacheRounds,
    readCachedConversationSourceCache,
    readConversationSourceCacheOnly,
    readOrBuildConversationSourceCache,
    createConversationSourceCacheRoundSpool,
    getConversationSourceCacheGenerationKind,
    getConversationSourceCacheReadStatus,
    getConversationSourceCacheRoundBounds,
    type ConversationSourceCacheKey,
    type ConversationSourceCacheGenerationRef,
    type ConversationSourceFingerprint,
    type ConversationSourceCacheBuildResult,
    type ConversationSourceCacheBuildFailure,
    type ConversationSourceCacheRoundBounds,
    type ConversationSourceCachePreparedRounds,
} from "./conversation-source-cache.js";
import {
    compareConversationRoundCompleteness,
    ANTIGRAVITY_PB_NORMALIZATION_VERSION,
    discoverLocalPbCandidates,
    fingerprintLocalPbCandidates,
    loadLocalPbConversation,
    type ConversationRawSource,
    type LocalPbActivityData,
} from "./conversation-source-adapters.js";
import fs from "node:fs";
import {
    resolveConversationIdAcrossSources,
    type IdResolutionMode,
    type SourceFailureMode,
} from "./conversation-filter.js";
import type { SourceRevision } from "./source-evidence-contracts.js";
import { fingerprintDevinConversation } from "./devin-sqlite.js";
import { devinSourceValidationFingerprint, isDevinSourceValidationFingerprint } from "./devin-source-validation.js";
import { resolveDevinIdentityOnce, schedulePublishedDevinIdentityVerification, type DevinPublishedIdentityVerification } from "./devin-identity-cache-flight.js";
import { readDevinConversation, splitDevinSubagentId, devinSubagentId, DEVIN_NORMALIZATION_VERSION } from "./devin-conversation.js";
import { getDevinIdentityReadTargets, rememberDevinIdentity, resolveCachedDevinIdentity } from "./devin-identity.js";
import { windsurfSummaryFromDevin } from "./windsurf-client.js";
import type { DevinReadOptions } from "./devin-types.js";
import { LocalPbReaderError, type LocalPbStepRangeRequest } from "./local-pb-reader.js";

export type ResolvedConversationChain = Exclude<DataChain, "auto">;

export interface ConversationLoadResult {
    chainUsed: ResolvedConversationChain;
    conversationId: string;
    rounds: ConversationRound[];
    roundCount?: number;
    roundIndexBounds?: ConversationSourceCacheRoundBounds;
    roundStart?: number;
    aiResponseCount?: number;
    toolCallCount?: number;
    totalSteps: number;
    fromCache?: boolean;
    codexData?: CodexConversationData;
    claudeCodeData?: ClaudeCodeConversationData;
    windsurfData?: WindsurfConversationReadResult;
    dshData?: {
        header: DshSessionHeader;
        provenance: DshSessionProvenance;
        diagnostics: DshConversionDiagnostic[];
        rounds: ConversationRound[];
    };
    trajectory?: any;
    cacheKey?: ConversationSourceCacheKey;
    cacheGeneration?: string;
    cacheState?: "hit" | "built" | "stale";
    cacheCreatedAt?: string;
    cacheReadPolicy?: "published" | "verified";
    identityVerification?: DevinPublishedIdentityVerification;
    cacheBuildFailure?: ConversationSourceCacheBuildFailure;
    cacheFingerprint?: ConversationSourceFingerprint | null;
    sourceMode?: ConversationRawSource;
    sourceDiagnostics?: string[];
    sourcePartial?: boolean;
    antigravityNormalizationVersion?: number;
    antigravityLocalNormalizationVersion?: number;
    antigravitySourceSelectionVersion?: number;
    sourceCoverage?: {
        unit: "step";
        startStep: number;
        endStepExclusive: number;
        totalSteps: number;
        complete: boolean;
        encryptedEnvelopeVerified?: true;
        source: "local" | "ls";
        roundNumbering: "absolute" | "relative";
        comparison: "deferred" | "not_requested" | "complete";
    };
    localPbActivities?: LocalPbActivityData;
    sourceRevision?: SourceRevision;
    compactionMetadata?: ConversationCompactionMetadata;
}

type ConversationCacheAuthority = Extract<ConversationRawSource, "local" | "ls">;

export function conversationSourceIsPartial(loaded: Pick<ConversationLoadResult, "sourcePartial" | "sourceDiagnostics" | "windsurfData">): boolean {
    return Boolean(loaded.sourcePartial || loaded.windsurfData?.partial || loaded.sourceDiagnostics?.some(diagnostic =>
        /部分候选解码失败|本地 PB (?:active|implicit): failed\//u.test(diagnostic)
    ));
}

function conversationCacheNormalizationNeedsRefresh(snapshot: ConversationLoadResult): boolean {
    return Boolean(
        (snapshot.chainUsed === "antigravity" && snapshot.antigravitySourceSelectionVersion !== 1)
        ||
        (snapshot.antigravityLocalNormalizationVersion !== undefined
            && snapshot.antigravityLocalNormalizationVersion !== ANTIGRAVITY_LOCAL_NORMALIZATION_VERSION)
        ||
        (snapshot.chainUsed === "antigravity" && snapshot.localPbActivities?.sourceFlavor === "antigravity"
            && snapshot.antigravityNormalizationVersion !== ANTIGRAVITY_PB_NORMALIZATION_VERSION)
        || (snapshot.chainUsed === "claude-code" && snapshot.claudeCodeData?.normalizationVersion !== CLAUDE_CODE_NORMALIZATION_VERSION)
        || (snapshot.windsurfData?.thread.sourceKind && snapshot.windsurfData.normalizationVersion !== DEVIN_NORMALIZATION_VERSION)
    );
}

export function getConversationRoundIndexBounds(loaded: Pick<ConversationLoadResult, "rounds" | "roundCount" | "roundIndexBounds">): ConversationSourceCacheRoundBounds {
    if (loaded.roundIndexBounds) return loaded.roundIndexBounds;
    let first = Number.POSITIVE_INFINITY;
    let last = 0;
    for (const round of loaded.rounds) {
        first = Math.min(first, round.roundIndex);
        last = Math.max(last, round.roundIndex);
    }
    return last > 0 ? { first, last } : { first: loaded.roundCount ? 1 : 0, last: loaded.roundCount || 0 };
}

interface CachedConversationLoadResult extends ConversationLoadResult {
    cacheAuthority?: ConversationCacheAuthority;
    antigravityFullLocalTranscript?: boolean;
}

function countConversationOverview(rounds: ConversationRound[]): { aiResponseCount: number; toolCallCount: number } {
    let aiResponseCount = 0;
    let toolCallCount = 0;
    for (const round of rounds) {
        aiResponseCount += round.aiResponses.length > 0
            ? round.aiResponses.length
            : (round.semanticEvents || []).filter(event => event.semanticRole === "model" || event.semanticRole === "assistant").length;
        toolCallCount += round.toolCalls.length > 0
            ? round.toolCalls.length
            : (round.semanticEvents || []).filter(event => event.semanticRole === "tool").length;
    }
    return { aiResponseCount, toolCallCount };
}

function hasConversationVisibleBody(rounds: ConversationRound[]): boolean {
    return rounds.some(round =>
        (round.userMessages || []).some(message => message.text.trim().length > 0)
        || round.aiResponses.some(response => response.response.trim().length > 0)
        || round.toolCalls.length > 0
    );
}

function assertDshReadableBody(rounds: ConversationRound[], conversationId: string, sourcePath?: string): void {
    if (hasConversationVisibleBody(rounds)) return;
    throw new Error([
        `DSH session ${conversationId} 没有可读对话正文：源文件只包含 session seed/config/preset 等元数据，未发现 user/message 或 assistant/message 正文。`,
        "Memory Store 拒绝发布空壳 fetch 缓存，避免把稀疏系统事件冒充为成功对话。",
        "若 DSH UI 将该 ID 展示为可读对话，说明正文可能位于关联 session/分支；当前 Memory Store 尚未获得可验证关联契约。",
        sourcePath ? `source=${sourcePath}` : "",
    ].filter(Boolean).join(" "));
}

function compactConversationCacheSnapshot(loaded: CachedConversationLoadResult): CachedConversationLoadResult {
    const compactionMetadata = loaded.compactionMetadata
        || buildConversationCompactionMetadata(loaded.chainUsed, loaded.rounds);
    const overview = countConversationOverview(loaded.rounds);
    return {
        ...loaded,
        roundCount: loaded.roundCount ?? loaded.rounds.length,
        aiResponseCount: loaded.aiResponseCount ?? overview.aiResponseCount,
        toolCallCount: loaded.toolCallCount ?? overview.toolCallCount,
        compactionMetadata,
        rounds: [],
        ...(loaded.codexData ? { codexData: { ...loaded.codexData, rounds: [] } } : {}),
        ...(loaded.claudeCodeData ? { claudeCodeData: { ...loaded.claudeCodeData, rounds: [] } } : {}),
        ...(loaded.windsurfData ? { windsurfData: { ...loaded.windsurfData, rounds: [], steps: [] } } : {}),
        ...(loaded.dshData ? { dshData: { ...loaded.dshData, rounds: [] } } : {}),
        ...(loaded.trajectory ? { trajectory: { ...loaded.trajectory, steps: [] } } : {}),
    };
}

interface ConversationCacheFreshness {
    fingerprint: ConversationSourceFingerprint | null;
    buildSource: ConversationRawSource;
}

let unversionedLsFingerprintSequence = 0;

export interface ConversationLoadOptions {
    refresh?: boolean;
    link?: ConversationLinkMode;
    cwd?: string;
    dataChains?: DataChain[];
    idResolutionMode?: IdResolutionMode;
    sourceFailureMode?: SourceFailureMode;
    logicalChain?: ConversationLogicalChainMode;
    requestClass?: ConcurrencyGateRequestClass;
    source?: ConversationRawSource;
    includeRounds?: boolean;
    publishedCacheOnly?: boolean;
    cacheGeneration?: string;
    roundRange?: {
        startRound?: number;
        endRound?: number;
    };
    forceRawCacheRebuild?: boolean;
    isCancelled?: () => boolean;
    expectedCodexSource?: CodexSourceVersionExpectation;
    codexExpansionBudgetBytes?: number;
    requireCompactionMetadata?: boolean;
    sourceReadBudget?: DevinReadOptions;
    locateWindow?: LocalPbStepRangeRequest;
}

function throwIfConversationLoadCancelled(options: Pick<ConversationLoadOptions, "isCancelled" | "sourceReadBudget">): void {
    if (options.sourceReadBudget?.deadlineMs !== undefined && Date.now() >= options.sourceReadBudget.deadlineMs) {
        throw new LocalPbReaderError("DEADLINE_EXCEEDED", "Conversation source read deadline exceeded");
    }
    if (!options.isCancelled?.() && !options.sourceReadBudget?.isCancelled?.() && !options.sourceReadBudget?.signal?.aborted) return;
    const error = new Error("conversation load cancelled");
    error.name = "AbortError";
    throw error;
}

export async function resolveConversationChain(chain: DataChain = "auto"): Promise<ResolvedConversationChain | null> {
    chain = normalizeDataChain(chain);
    if (chain === "antigravity") {
        return antigravityDataRoots().some(root => ["brain", "conversations"].some(directory => fs.existsSync(`${root.root}/${directory}`)))
            || await isLsAvailable() ? "antigravity" : null;
    }
    if (chain === "codex") {
        return isCodexSessionStoreAvailable() ? "codex" : null;
    }
    if (chain === "claude-code") {
        return isClaudeCodeStoreAvailable() ? "claude-code" : null;
    }
    if (chain === "windsurf") {
        return (await isWindsurfStoreAvailable()) ? "windsurf" : null;
    }
    if (chain === "dsh") {
        return fs.existsSync(resolveDshSessionsRoot()) ? "dsh" : null;
    }

    const preferLs = await isAntigravityLS();
    if (preferLs) {
        if (await isLsAvailable()) return "antigravity";
        if (isCodexSessionStoreAvailable()) return "codex";
        if (isClaudeCodeStoreAvailable()) return "claude-code";
        return null;
    }

    if (isCodexSessionStoreAvailable()) return "codex";
    if (await isLsAvailable()) return "antigravity";
    if (isClaudeCodeStoreAvailable()) return "claude-code";
    return null;
}

export async function resolveConversationId(
    requestedId: string | undefined,
    chain: ResolvedConversationChain,
    cwd: string = process.cwd(),
    requestClass?: ConcurrencyGateRequestClass,
    sourceReadBudget?: DevinReadOptions,
): Promise<string | null> {
    if (chain === "antigravity") {
        if (requestedId) return requestedId;
        return await getCurrentCascadeId();
    }
    if (chain === "claude-code") {
        if (requestedId) return resolveClaudeCodeThreadId(requestedId) || requestedId;
        return null;
    }
    if (chain === "windsurf") {
        if (requestedId) return await resolveWindsurfThreadId(requestedId, { requestClass, ...sourceReadBudget }) || requestedId;
        return null;
    }
    if (chain === "dsh") return requestedId || null;
    if (requestedId) return await resolveCodexThreadIdAsync(requestedId) || requestedId;
    return resolveCurrentCodexThreadIdAsync(cwd);
}

export async function loadConversationData(
    chain: DataChain = "auto",
    conversationId?: string,
    options: ConversationLoadOptions = {},
): Promise<ConversationLoadResult | null> {
    throwIfConversationLoadCancelled(options);
    chain = normalizeDataChain(chain);
    const source = options.source || "auto";
    if (chain === "auto") {
        if (conversationId && (source === "cache" || options.publishedCacheOnly)) {
            const cached = (await Promise.all(
                (["codex", "antigravity", "claude-code", "windsurf", "dsh"] as ResolvedConversationChain[])
                    .map(candidate => loadFromResolvedChain(candidate, conversationId, options).catch(() => null)),
            )).filter((item): item is ConversationLoadResult => Boolean(item));
            if (cached.length > 1) {
                throw new Error(`conversationId 在多个 fetch 缓存中命中：${cached.map(item => item.chainUsed).join("、")}。请显式传 dataChain。`);
            }
            return cached[0] || null;
        }
        if (conversationId && (options.idResolutionMode || "unique") === "unique") {
            const resolvedAcrossSources = await resolveConversationIdAcrossSources(conversationId, {
                dataChains: options.dataChains,
                sourceFailureMode: options.sourceFailureMode || "warn",
            });
            if (resolvedAcrossSources.hits.length === 1) {
                const hit = resolvedAcrossSources.hits[0];
                return loadFromResolvedChain(hit.dataChain, hit.conversationId, options);
            }
            if (resolvedAcrossSources.hits.length > 1) {
                const candidates = resolvedAcrossSources.hits
                    .map(hit => `${hit.dataChain}:${hit.conversationId}${hit.title ? ` (${hit.title})` : ""}`)
                    .join("；");
                throw new Error(`conversationId 在多个数据源中命中，无法自动选择：${candidates}。请显式传 dataChain。`);
            }
            if (source === "auto" || source === "local") {
                const localFallbacks = (await Promise.all(
                    (["antigravity", "windsurf", "dsh"] as ResolvedConversationChain[])
                        .map(candidate => loadFromResolvedChain(candidate, conversationId, { ...options, source: "local" }).catch(() => null)),
                )).filter((item): item is ConversationLoadResult => Boolean(item));
                if (localFallbacks.length > 1) {
                    throw new Error("conversationId 在 Windsurf 与 Antigravity 本地 PB 中同时命中，请显式传 dataChain。");
                }
                if (localFallbacks.length === 1) return localFallbacks[0];
            }
            return null;
        }

        const preferLs = await isAntigravityLS();
        const candidates: ResolvedConversationChain[] = preferLs
            ? ["antigravity", "codex", "claude-code"]
            : ["codex", "antigravity", "claude-code"];
        if (conversationId) {
            candidates.push("windsurf");
            candidates.push("dsh");
        }

        for (const candidate of candidates) {
            const isAvailable = candidate === "antigravity"
                ? await isLsAvailable()
                : candidate === "codex"
                    ? isCodexSessionStoreAvailable()
                    : candidate === "claude-code"
                        ? isClaudeCodeStoreAvailable()
                        : candidate === "windsurf"
                            ? await isWindsurfStoreAvailable()
                            : fs.existsSync(resolveDshSessionsRoot());
            if (!isAvailable) continue;

            let loaded: ConversationLoadResult | null = null;
            try {
                loaded = await loadFromResolvedChain(candidate, conversationId, options);
            } catch {
                loaded = null;
            }
            if (loaded) return loaded;
        }

        return null;
    }

    const resolved = source === "cache" || source === "local" || options.publishedCacheOnly
        || (chain === "antigravity" && conversationId && (source === "auto" || options.locateWindow || options.sourceReadBudget))
        ? chain as ResolvedConversationChain
        : await resolveConversationChain(chain);
    if (!resolved) return null;
    return loadFromResolvedChain(resolved, conversationId, options);
}

async function loadFromResolvedChain(
    resolved: ResolvedConversationChain,
    conversationId: string | undefined,
    options: ConversationLoadOptions,
): Promise<ConversationLoadResult | null> {
    throwIfConversationLoadCancelled(options);
    // 方案 D 注入点（见蓝图步骤 7）：把已知 conversationId / workspace 指纹喂给路由大脑，
    // 让 getCurrentCascadeId（无 id 旁路）能精确绑定当前窗口，而非「连第一个 LS 猜全局最新」。
    // 仅 antigravity/windsurf 受益；codex/claude-code 分支不消费 ctx，零影响。
    if (resolved === "antigravity" || resolved === "windsurf") {
        setCurrentContext({
            conversationId: conversationId || undefined,
            workspaceRoot: options.cwd || undefined,
        });
    }

    const source = options.source || "auto";
    if (options.locateWindow && (resolved !== "antigravity" || source === "cache" || options.publishedCacheOnly || options.cacheGeneration)) {
        throw new Error("locateWindow requires an Antigravity auto/local/ls source read without a cache generation");
    }
    if (source === "ls" && (resolved === "codex" || resolved === "claude-code" || resolved === "dsh")) {
        throw new Error(`source=ls 不支持 ${resolved}；该宿主的权威原始源是本地 JSONL`);
    }
    let effectiveId = (source === "cache" || source === "local" || options.publishedCacheOnly || resolved === "windsurf") && conversationId
        ? conversationId
        : await resolveConversationId(conversationId, resolved, options.cwd, options.requestClass, options.sourceReadBudget);
    if (!effectiveId) return null;
    let windsurfFingerprint: ConversationSourceFingerprint | undefined;
    if (resolved === "windsurf") {
        if ((source === "cache" || options.publishedCacheOnly) && options.cacheGeneration) {
            const readTargets = [...new Set([effectiveId, ...getDevinIdentityReadTargets(effectiveId)])];
            for (const readId of readTargets) {
                const cached = loadConversationCacheOnly(conversationSourceCacheKey(resolved, readId, options), "cache", options);
                if (cached) return cached;
            }
            return null;
        }
        if (source === "cache" || options.publishedCacheOnly) effectiveId = resolveCachedDevinIdentity(effectiveId);
        else {
            if (source !== "ls" && !options.refresh && !options.forceRawCacheRebuild && !options.cacheGeneration) {
                const cachedId = resolveCachedDevinIdentity(effectiveId);
                const cachedKey = conversationSourceCacheKey(resolved, cachedId, options);
                const cached = readCachedConversationSourceCache<CachedConversationLoadResult>({ key: cachedKey });
                if (cached && cached.cacheState !== "stale" && cached.snapshot.windsurfData?.thread.sourceKind
                    && cached.snapshot.windsurfData.thread.aliases?.some(alias => alias.toLowerCase() === effectiveId!.toLowerCase())
                    && !conversationCacheNormalizationNeedsRefresh(cached.snapshot) && cached.fingerprint?.path && isDevinSourceValidationFingerprint(cached.fingerprint)) {
                    const current = devinSourceValidationFingerprint(cached.fingerprint!.path, options.sourceReadBudget?.maxDesktopFiles, () => throwIfConversationLoadCancelled(options));
                    if (fingerprintRevision(current) === fingerprintRevision(cached.fingerprint)) {
                        return hydrateConversationCache(cached.snapshot, cached.generation, "hit", current, cachedKey, source, options, cached.roundCount, undefined, cached.createdAt);
                    }
                }
            }
            const child = splitDevinSubagentId(effectiveId);
            const requestedDevinId = child?.parentId || effectiveId;
            const devin = await withLegacyWindsurfFallback(effectiveId, () => resolveDevinIdentityOnce(requestedDevinId, options.sourceReadBudget), { source, requestClass: options.requestClass });
            if (devin) {
                if (source === "ls") throw new Error("Devin Local 没有 Cascade LS/PB 来源；请使用 source=auto 或 local 只读 SQLite，或 cache 读取已提交缓存");
                rememberDevinIdentity(devin);
                effectiveId = child ? devinSubagentId(devin.canonicalId, child.agentId) : devin.canonicalId;
                windsurfFingerprint = devinSourceValidationFingerprint(devin.sourcePath, options.sourceReadBudget?.maxDesktopFiles, () => throwIfConversationLoadCancelled(options));
            } else if (source !== "local") {
                effectiveId = await resolveWindsurfThreadId(effectiveId, { ...options.sourceReadBudget, requestClass: options.requestClass, skipDevin: true }) || effectiveId;
            }
        }
    }
    const key = conversationSourceCacheKey(resolved, effectiveId, options);
    if (source === "cache" || options.publishedCacheOnly) return loadConversationCacheOnly(key, "cache", options);
    if (options.cacheGeneration) throw new Error("cacheGeneration 只能与 source=cache 或固定缓存读取一起使用");
    if (resolved === "antigravity" && (options.locateWindow || options.sourceReadBudget)) {
        const loaded = await withConversationSourcePressure(options.requestClass || "foreground", () => {
            throwIfConversationLoadCancelled(options);
            return loadRawConversationData(resolved, effectiveId, options);
        });
        throwIfConversationLoadCancelled(options);
        return loaded;
    }
    if (resolved === "codex" && !options.expectedCodexSource) {
        const currentThread = await getCodexThreadAsync(effectiveId);
        if (currentThread?.rolloutPath) {
            options = { ...options, expectedCodexSource: await captureCodexSourceVersionAsync(currentThread.rolloutPath, options.isCancelled) };
        }
    }
    if (resolved === "codex" && options.expectedCodexSource) {
        const expectedThread = await getCodexThreadAsync(effectiveId);
        if (!expectedThread?.rolloutPath) throw new Error("Codex source changed before cache lookup; start a fresh fetch");
        await assertCodexSourceVersion(expectedThread.rolloutPath, options.expectedCodexSource, "before cache lookup", options.isCancelled);
    }

    const previous = readCachedConversationSourceCache<CachedConversationLoadResult>({ key });
    const buildPrevious = options.forceRawCacheRebuild ? undefined : previous;
    const requiresMetadataRefresh = Boolean(
        previous
        && (
            (options.requireCompactionMetadata && previous.snapshot.compactionMetadata?.version !== 1)
            || previous.snapshot.aiResponseCount === undefined
            || previous.snapshot.toolCallCount === undefined
            || (resolved === "codex" && (!previous.snapshot.codexData?.historySource?.segments.length || previous.snapshot.codexData.historySource.segments.some(segment => !segment.prefixSha256 || !segment.ordinalMode)))
            || conversationCacheNormalizationNeedsRefresh(previous.snapshot)
        ),
    );
    const freshness = windsurfFingerprint
        ? { fingerprint: windsurfFingerprint, buildSource: "local" as const }
        : resolved === "codex" && options.expectedCodexSource
        ? { fingerprint: null, buildSource: source }
        : await prepareConversationCacheFreshness(resolved, effectiveId, source, previous, options.requestClass, options.sourceReadBudget);
    let antigravityLocalBuildFingerprint: ConversationSourceFingerprint | null = null;
    const cached = await readOrBuildConversationSourceCache<CachedConversationLoadResult, ConversationRound>({
        key,
        fingerprint: options.expectedCodexSource
            ? {
                path: options.expectedCodexSource.sourcePath,
                size: options.expectedCodexSource.sourceSize,
                mtime: options.expectedCodexSource.sourceMtimeMs,
                revision: options.expectedCodexSource.historySource?.revision,
            }
            : freshness.fingerprint,
        refresh: options.forceRawCacheRebuild === true
            || requiresMetadataRefresh
            || (options.refresh === true && (resolved === "antigravity" || resolved === "windsurf")),
        assertPublishable: resolved === "codex" && options.expectedCodexSource
            ? () => assertCodexSourceVersion(options.expectedCodexSource!.sourcePath, options.expectedCodexSource, "before cache publication", options.isCancelled)
            : resolved === "antigravity" && source !== "ls" ? async () => {
                if (!antigravityLocalBuildFingerprint) return;
                throwIfConversationLoadCancelled(options);
                const current = await localConversationSourceFingerprint(resolved, effectiveId, "local");
                if (fingerprintRevision(current) !== fingerprintRevision(antigravityLocalBuildFingerprint)) {
                    throw new Error("Antigravity source changed before cache publication; retry fetch with a fresh snapshot");
                }
            } : undefined,
        validateBuild: resolved === "codex" ? assertCodexNormalizedCacheBuild : undefined,
        build: async () => withConversationSourcePressure(options.requestClass || "foreground", async () => {
            throwIfConversationLoadCancelled(options);
            const incremental = buildPrevious
                ? await tryBuildIncrementalConversation(resolved, effectiveId, options, buildPrevious)
                : null;
            if (incremental) return incremental;
            if (resolved === "codex" && (options.link || "summary") !== "expand_children") {
                const spool = createConversationSourceCacheRoundSpool<ConversationRound>({
                    key,
                    getRoundNumber: (round, index) => round.roundIndex || index + 1,
                    projectRecordRound: projectConversationRoundForRecord,
                });
                let aiResponseCount = 0;
                let toolCallCount = 0;
                const recallMetadataRounds: ConversationRound[] = [];
                const revisionAccumulator = createCodexSourceRevisionAccumulator();
                const roundMappings: CodexCacheRoundMapping[] = [];
                const merger = createConsecutiveHumanRoundMerger(round => {
                    spool.append(round);
                    roundMappings.push(codexCacheRoundMapping(round));
                    recallMetadataRounds.push(projectConversationRoundForRecallMetadata(round));
                    revisionAccumulator.addRound(round);
                    aiResponseCount += round.aiResponses.length;
                    toolCallCount += round.toolCalls.length;
                });
                try {
                    const streamedLink = options.link === "reference" ? "reference" : "summary";
                    const codexData = await loadCodexConversationToRoundSinkAsync(
                        effectiveId,
                        (round) => {
                            throwIfConversationLoadCancelled(options);
                            merger.append(round);
                        },
                        streamedLink,
                        {
                            isCancelled: options.isCancelled,
                            expectedSource: options.expectedCodexSource,
                        },
                    );
                    if (!codexData) throw new Error("Codex JSONL 对话不存在或无法读取");
                    merger.finish();
                    const normalizedCheckpoints = normalizeCodexCacheCheckpoints(codexData, roundMappings);
                    const preparedRounds = spool.finish();
                    const snapshot: CachedConversationLoadResult = {
                        chainUsed: "codex",
                        conversationId: effectiveId,
                        rounds: [],
                        roundCount: preparedRounds.roundCount,
                        aiResponseCount,
                        toolCallCount,
                        totalSteps: codexData.totalSteps,
                        sourceRevision: revisionAccumulator.finish(
                            Number.isFinite(codexData.sourceCheckpoint?.sourceMtimeMs)
                                ? Math.floor(codexData.sourceCheckpoint!.sourceMtimeMs)
                                : null,
                        ),
                        codexData: { ...codexData, ...normalizedCheckpoints, rounds: [] },
                        compactionMetadata: buildConversationCompactionMetadata("codex", recallMetadataRounds),
                        sourceDiagnostics: [
                            `Codex JSONL 已流式规范化为 fetch 缓存，共 ${preparedRounds.roundCount} 轮/${codexData.totalSteps} 步`,
                            ...(normalizedCheckpoints.sourceCheckpointUnavailableReason
                                ? ["Codex 最后合并轮从历史base开始，leaf没有完整重放起点；已发布完整结果，下次来源变化时全量解析，直到尾轮完整位于leaf"]
                                : []),
                        ],
                    };
                    return { snapshot, preparedRounds };
                } catch (error) {
                    spool.abort();
                    throw error;
                }
            }
            const loaded = await loadRawConversationData(
                resolved,
                effectiveId,
                freshness.buildSource === source ? options : { ...options, source: freshness.buildSource },
            );
            throwIfConversationLoadCancelled(options);
            if (!loaded) throw new Error(`无法从 ${resolved} 的 ${source} 原始源构建 fetch 缓存`);
            if (windsurfFingerprint && loaded.windsurfData?.sourceFingerprint) {
                const current = devinSourceValidationFingerprint(windsurfFingerprint.path!, options.sourceReadBudget?.maxDesktopFiles, () => throwIfConversationLoadCancelled(options));
                if (fingerprintRevision(current) !== fingerprintRevision(windsurfFingerprint)) {
                    throw new Error("Devin source changed during readonly source preparation; retry fetch with a fresh snapshot");
                }
                loaded.windsurfData = { ...loaded.windsurfData, sourceFingerprint: current };
            }
            if (loaded.windsurfData?.sourceFingerprint && fingerprintRevision(loaded.windsurfData.sourceFingerprint) !== fingerprintRevision(freshness.fingerprint)) {
                throw new Error("Devin source changed between discovery and readonly snapshot; retry fetch to publish one consistent revision");
            }
            if (resolved === "antigravity" && loaded.cacheAuthority === "local") {
                const matches = source === "auto"
                    ? localFingerprintMatchesAutoLsCache(freshness.fingerprint, loaded.cacheFingerprint || null)
                    : fingerprintRevision(loaded.cacheFingerprint || null) === fingerprintRevision(freshness.fingerprint);
                if (!matches) throw new Error("Antigravity source changed between discovery and readonly snapshot; retry fetch to publish one consistent revision");
                antigravityLocalBuildFingerprint = loaded.cacheFingerprint || null;
            }
            if (resolved === "codex" && !loaded.sourceRevision) {
                loaded.sourceRevision = codexSourceRevisionFromRounds(
                    loaded.rounds,
                    Number.isFinite(loaded.codexData?.sourceCheckpoint?.sourceMtimeMs)
                        ? Math.floor(loaded.codexData!.sourceCheckpoint!.sourceMtimeMs)
                        : null,
                );
            }
            return { snapshot: compactConversationCacheSnapshot(loaded), rounds: loaded.rounds };
        }),
        getRoundNumber: (round, index) => round.roundIndex || index + 1,
        projectRecordRound: projectConversationRoundForRecord,
    });
    return hydrateConversationCache(cached.snapshot, cached.generation, cached.cacheState, cached.fingerprint, key, source, options, cached.roundCount, cached.buildFailure, cached.createdAt);
}

export async function rebuildConversationCacheForRecord(
    resolved: ResolvedConversationChain,
    conversationId: string,
    previousGeneration: ConversationSourceCacheGenerationRef,
): Promise<ConversationLoadResult> {
    const cached = readCachedConversationSourceCache<CachedConversationLoadResult>({
        key: previousGeneration.key,
        expectedFingerprint: previousGeneration.fingerprint,
    });
    if (cached && getConversationSourceCacheGenerationKind({
        key: cached.key,
        generation: cached.generation,
        fingerprint: cached.fingerprint,
    }) === "projection") {
        const reused = hydrateConversationCache(
            cached.snapshot,
            cached.generation,
            cached.cacheState,
            cached.fingerprint,
            cached.key,
            "cache",
            { includeRounds: false },
            cached.roundCount,
            undefined,
            cached.createdAt,
        );
        if (reused) return reused;
    }

    const sourceName = previousGeneration.key.source;
    const link: ConversationLinkMode = sourceName.includes(":link=reference") ? "reference" : "summary";
    const logicalName = sourceName.match(/:logical=([^:]+)/u)?.[1];
    const logicalChain: ConversationLogicalChainMode = logicalName === "explain"
        || logicalName === "auto"
        || logicalName === "strict"
        ? logicalName
        : "off";
    const originName = sourceName.match(/:origin=(local|ls)/u)?.[1];
    const source: ConversationRawSource = originName === "local" || originName === "ls" ? originName : "auto";
    const rebuilt = await loadFromResolvedChain(resolved, conversationId, {
        source,
        link,
        logicalChain,
        includeRounds: false,
        requestClass: "background",
        forceRawCacheRebuild: true,
    });
    if (!rebuilt?.cacheKey || !rebuilt.cacheGeneration || rebuilt.cacheState !== "built") {
        throw new Error(`legacy fetch 缓存无法重建 Record 投影: ${resolved}/${conversationId}`);
    }
    return rebuilt;
}

function codexHistoryCanAppend(previous: CodexHistorySource | undefined, current: CodexHistorySource | undefined): boolean {
    if (!previous || !current || previous.segments.length !== current.segments.length) return false;
    if ([...previous.segments, ...current.segments].some(segment => !segment.prefixSha256 || !segment.ordinalMode)) return false;
    const stableSegment = (source: CodexHistorySource, index: number): string => {
        const segment = source.segments[index];
        const leaf = index === source.segments.length - 1;
        return JSON.stringify({
            path: segment.path,
            rolloutId: segment.rolloutId,
            startOrdinal: segment.startOrdinal,
            endOrdinalExclusive: segment.endOrdinalExclusive,
            headerSha256: segment.headerSha256,
            ordinalMode: segment.ordinalMode,
            ...(leaf ? {} : { endByte: segment.endByte, anchorSha256: segment.anchorSha256, prefixSha256: segment.prefixSha256 }),
        });
    };
    return previous.segments.every((segment, index) => stableSegment(previous, index) === stableSegment(current, index));
}

interface CodexCacheRoundMapping {
    roundIndex: number;
    sourceRoundIndices: number[];
    startStep: number;
}

function codexCacheRoundMapping(round: ConversationRound): CodexCacheRoundMapping {
    return { roundIndex: round.roundIndex, sourceRoundIndices: round.legacyRoundIndices || [round.roundIndex], startStep: round.startStep };
}

export function normalizeCodexCacheCheckpoints(
    data: Pick<CodexConversationData, "sourceCheckpoints" | "sourceCheckpoint" | "historySource">,
    mappings: readonly CodexCacheRoundMapping[],
): Pick<CodexConversationData, "sourceCheckpoints" | "sourceCheckpoint" | "sourceCheckpointUnavailableReason"> {
    const sourceToCache = new Map<number, CodexCacheRoundMapping>();
    for (const mapping of mappings) {
        for (const sourceRoundIndex of mapping.sourceRoundIndices) {
            if (sourceToCache.has(sourceRoundIndex)) throw new Error(`Codex source round ${sourceRoundIndex} has multiple cache mappings`);
            sourceToCache.set(sourceRoundIndex, mapping);
        }
    }
    const starts = new Map<number, CodexSourceByteCheckpoint>();
    const sourceCheckpoints: CodexSourceByteCheckpoint[] = [];
    for (const point of data.sourceCheckpoints || []) {
        const mapping = sourceToCache.get(point.roundIndex);
        if (!mapping) continue;
        if (point.kind === "round_start") {
            const previous = starts.get(mapping.roundIndex);
            if (!previous || point.sourceByte < previous.sourceByte) starts.set(mapping.roundIndex, point);
        } else sourceCheckpoints.push({ ...point, sourceRoundIndex: point.sourceRoundIndex ?? point.roundIndex, roundIndex: mapping.roundIndex });
    }
    for (const [roundIndex, point] of starts) sourceCheckpoints.push({ ...point, sourceRoundIndex: point.sourceRoundIndex ?? point.roundIndex, roundIndex });
    sourceCheckpoints.sort((left, right) => left.sourceByte - right.sourceByte || Number(right.kind === "round_start") - Number(left.kind === "round_start"));
    const last = mappings.at(-1);
    if (!last) return { sourceCheckpoints, sourceCheckpoint: undefined, sourceCheckpointUnavailableReason: undefined };
    const start = starts.get(last.roundIndex);
    const earliestSourceRound = last.sourceRoundIndices.reduce((minimum, sourceRoundIndex) => Math.min(minimum, sourceRoundIndex), Number.POSITIVE_INFINITY);
    if ((data.historySource?.segments.length ?? 0) > 1
        && (!start || (start.sourceRoundIndex ?? start.roundIndex) > earliestSourceRound)) {
        return { sourceCheckpoints, sourceCheckpoint: undefined, sourceCheckpointUnavailableReason: "last_merged_round_starts_before_leaf" };
    }
    if (!data.sourceCheckpoint) return { sourceCheckpoints, sourceCheckpoint: undefined, sourceCheckpointUnavailableReason: undefined };
    if (!start) throw new Error(`Codex cache round ${last.roundIndex} is missing its complete replay boundary`);
    return {
        sourceCheckpoints,
        sourceCheckpointUnavailableReason: undefined,
        sourceCheckpoint: {
            ...data.sourceCheckpoint,
            replaceFromRound: last.roundIndex,
            sourceRoundIndex: start.sourceRoundIndex ?? start.roundIndex,
            replayStartByte: start.sourceByte,
            replayStartOrdinal: start.sourceOrdinal,
            replayStartStep: last.startStep,
            roundIndexSpace: "normalized-cache-v1",
        },
    };
}

export class CodexCacheCheckpointRebuildRequiredError extends Error {
    constructor() {
        super("Codex cache checkpoint 与已发布轮次映射失配，旧 generation 保留只读；请显式调用 conversation_read_original(action=\"fetch\", conversationId=\"目标ID\", dataChain=\"codex\", forceRefresh=true) 全量重建一次，再恢复增量读取（内部选项forceRawCacheRebuild=true）");
        this.name = "CodexCacheCheckpointRebuildRequiredError";
    }
}

export function assertCodexCacheCheckpointCompatible(
    checkpoint: CodexRoundTailCheckpoint,
    bounds: ConversationSourceCacheRoundBounds | undefined,
    roundCount: number,
    points: readonly CodexSourceByteCheckpoint[],
    mapping?: CodexCacheRoundMapping,
): void {
    const start = points.find(point => point.kind === "round_start" && point.roundIndex === checkpoint.replaceFromRound && point.sourceByte === checkpoint.replayStartByte);
    const normalized = checkpoint.roundIndexSpace === "normalized-cache-v1";
    if (!bounds || bounds.first !== 1 || bounds.last !== roundCount || checkpoint.replaceFromRound !== bounds.last
        || !start || (checkpoint.replayStartOrdinal !== undefined && start.sourceOrdinal !== checkpoint.replayStartOrdinal)
        || (normalized && (!Number.isSafeInteger(checkpoint.sourceRoundIndex) || checkpoint.sourceRoundIndex! < 1 || start?.sourceRoundIndex !== checkpoint.sourceRoundIndex))
        || (mapping && (mapping.roundIndex !== checkpoint.replaceFromRound || mapping.startStep !== checkpoint.replayStartStep
            || !mapping.sourceRoundIndices.length
            || mapping.sourceRoundIndices.some(index => !Number.isSafeInteger(index) || index < 1)
            || mapping.sourceRoundIndices.reduce((minimum, sourceRoundIndex) => Math.min(minimum, sourceRoundIndex), Number.POSITIVE_INFINITY) !== (checkpoint.sourceRoundIndex ?? checkpoint.replaceFromRound)))) {
        throw new CodexCacheCheckpointRebuildRequiredError();
    }
}

async function assertCodexNormalizedCacheBuild(snapshot: CachedConversationLoadResult, prepared: ConversationSourceCachePreparedRounds): Promise<void> {
    const points = snapshot.codexData?.sourceCheckpoints || [];
    const checkpoint = snapshot.codexData?.sourceCheckpoint;
    const unavailableReason = snapshot.codexData?.sourceCheckpointUnavailableReason;
    const entries = prepared.index.entries;
    if (entries.some((entry, index) => entry.round !== index + 1)) throw new Error("New Codex cache must publish contiguous normalized round numbers");
    if (points.some(point => point.roundIndex < 1 || point.roundIndex > entries.length)) throw new Error("Codex source checkpoint refers to a missing normalized round");
    if (!checkpoint && !unavailableReason) {
        if (entries.length > 0 && points.some(point => point.kind === "round_start")) throw new Error("New Codex cache is missing its replay checkpoint");
        return;
    }
    if (checkpoint && checkpoint.roundIndexSpace !== "normalized-cache-v1") throw new Error("New Codex cache checkpoint must identify the normalized round space");
    const entry = entries.at(-1);
    if (!entry) throw new Error("Codex cache checkpoint refers to an empty generation");
    const handle = await fs.promises.open(prepared.temporaryPath, "r");
    let round: ConversationRound;
    try {
        const bytes = Buffer.alloc(entry.endByte - entry.startByte);
        let offset = 0;
        while (offset < bytes.length) {
            const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, entry.startByte + offset);
            if (!bytesRead) throw new Error("Short Codex final-round validation read");
            offset += bytesRead;
        }
        round = JSON.parse(bytes.toString("utf8"));
    } finally {
        await handle.close();
    }
    if (unavailableReason) {
        const mapping = codexCacheRoundMapping(round);
        const earliest = mapping.sourceRoundIndices.reduce((minimum, sourceRoundIndex) => Math.min(minimum, sourceRoundIndex), Number.POSITIVE_INFINITY);
        const leafStart = points.find(point => point.kind === "round_start" && point.roundIndex === mapping.roundIndex);
        if (checkpoint || unavailableReason !== "last_merged_round_starts_before_leaf"
            || (snapshot.codexData?.historySource?.segments.length ?? 0) <= 1
            || mapping.roundIndex !== entries.length || !Number.isSafeInteger(earliest) || earliest < 1
            || mapping.sourceRoundIndices.some(sourceRoundIndex => !Number.isSafeInteger(sourceRoundIndex) || sourceRoundIndex < 1)
            || (leafStart && (leafStart.sourceRoundIndex ?? leafStart.roundIndex) <= earliest)) {
            throw new Error("Invalid Codex full-history replay boundary");
        }
        return;
    }
    assertCodexCacheCheckpointCompatible(checkpoint!, { first: 1, last: entries.length }, entries.length, points, codexCacheRoundMapping(round));
}

async function tryBuildIncrementalConversation(
    resolved: ResolvedConversationChain,
    conversationId: string,
    options: ConversationLoadOptions,
    previous: ReturnType<typeof readCachedConversationSourceCache<ConversationLoadResult>>,
): Promise<ConversationSourceCacheBuildResult<CachedConversationLoadResult, ConversationRound> | null> {
    if (!previous || (resolved !== "codex" && resolved !== "claude-code")) return null;
    const prefixRounds = (replaceFromRound: number): ConversationRound[] | null => {
        if (replaceFromRound <= 1) return [];
        return readCachedConversationSourceCacheRounds<ConversationRound>({
            key: previous.key,
            generation: previous.generation,
            startRound: 1,
            endRound: replaceFromRound - 1,
        })?.rounds || null;
    };

    if (resolved === "codex") {
        const oldData = previous.snapshot.codexData;
        const checkpoint = oldData?.sourceCheckpoint;
        const rolloutPath = oldData?.thread.rolloutPath;
        if (!checkpoint || !rolloutPath) return null;
        assertCodexCacheCheckpointCompatible(checkpoint, previous.roundIndexBounds, previous.roundCount, oldData.sourceCheckpoints || []);
        const lastRound = readCachedConversationSourceCacheRounds<ConversationRound>({
            key: previous.key, generation: previous.generation,
            startRound: checkpoint.replaceFromRound, endRound: checkpoint.replaceFromRound,
        })?.rounds[0];
        if (!lastRound) throw new CodexCacheCheckpointRebuildRequiredError();
        assertCodexCacheCheckpointCompatible(checkpoint, previous.roundIndexBounds, previous.roundCount, oldData.sourceCheckpoints || [], codexCacheRoundMapping(lastRound));
        const historySource = options.expectedCodexSource?.historySource;
        if (!codexHistoryCanAppend(oldData.historySource, historySource)) return null;
        try {
            await assertCodexHistorySourceAsync(oldData.historySource?.segments.at(-1)?.archive ? historySource! : oldData.historySource!, options.isCancelled);
        } catch (error) {
            if (error instanceof CodexHistorySourceMismatchError) return null;
            throw error;
        }
        const tail = await readCodexRoundTail(rolloutPath, options.link || "summary", {
            checkpoint,
            cwd: oldData.thread.cwd,
            endByte: options.expectedCodexSource?.sourceSize,
            sourceMtimeMs: options.expectedCodexSource?.sourceMtimeMs,
            historySegment: historySource?.segments.at(-1),
            isCancelled: options.isCancelled,
        });
        if (tail.status === "unchanged") {
            const spool = createConversationSourceCacheRoundSpool<ConversationRound>({
                key: previous.key,
                getRoundNumber: (round, index) => round.roundIndex || index + 1,
                projectRecordRound: projectConversationRoundForRecord,
            });
            let aiResponseCount = 0;
            let toolCallCount = 0;
            const recallMetadataRounds: ConversationRound[] = [];
            const revisionAccumulator = createCodexSourceRevisionAccumulator();
            try {
                const cachedRounds = iterateCachedConversationSourceCacheRounds<ConversationRound>({
                    key: previous.key,
                    generation: previous.generation,
                });
                if (!cachedRounds) throw new Error("Codex 增量更新无法读取上一代 fetch 缓存");
                for (const cachedRound of cachedRounds.rounds) {
                    const round = normalizeConversationAutomationRound(cachedRound);
                    spool.append(round);
                    recallMetadataRounds.push(projectConversationRoundForRecallMetadata(round));
                    revisionAccumulator.addRound(round);
                    aiResponseCount += round.aiResponses.length;
                    toolCallCount += round.toolCalls.length;
                }
            } catch (error) {
                spool.abort();
                throw error;
            }
            const preparedRounds = spool.finish();
            const snapshot: CachedConversationLoadResult = {
                ...previous.snapshot,
                rounds: [],
                roundCount: preparedRounds.roundCount,
                aiResponseCount,
                toolCallCount,
                sourceRevision: revisionAccumulator.finish(Math.floor(tail.checkpoint?.sourceMtimeMs ?? checkpoint.sourceMtimeMs)),
                codexData: { ...oldData, rounds: [], historySource,
                    sourceCheckpoints: oldData.sourceCheckpoints?.map(point => ({ ...point, sourceRoundIndex: point.sourceRoundIndex ?? point.roundIndex })),
                    sourceCheckpoint: { ...tail.checkpoint!, sourceRoundIndex: checkpoint.sourceRoundIndex ?? checkpoint.replaceFromRound, roundIndexSpace: "normalized-cache-v1" } },
                compactionMetadata: buildConversationCompactionMetadata("codex", recallMetadataRounds),
            };
            return { snapshot, preparedRounds };
        }
        if (tail.status !== "ok" || !tail.checkpoint) return null;
        const spool = createConversationSourceCacheRoundSpool<ConversationRound>({
            key: previous.key,
            getRoundNumber: (round, index) => round.roundIndex || index + 1,
            projectRecordRound: projectConversationRoundForRecord,
        });
        let aiResponseCount = 0;
        let toolCallCount = 0;
        const recallMetadataRounds: ConversationRound[] = [];
        const revisionAccumulator = createCodexSourceRevisionAccumulator();
        const appendRound = (sourceRound: ConversationRound): void => {
            const round = normalizeConversationAutomationRound(sourceRound);
            spool.append(round);
            recallMetadataRounds.push(projectConversationRoundForRecallMetadata(round));
            revisionAccumulator.addRound(round);
            aiResponseCount += round.aiResponses.length;
            toolCallCount += round.toolCalls.length;
        };
        try {
            if (tail.replaceFromRound > 1) {
                const prefix = iterateCachedConversationSourceCacheRounds<ConversationRound>({
                    key: previous.key,
                    generation: previous.generation,
                    startRound: 1,
                    endRound: tail.replaceFromRound - 1,
                });
                if (!prefix) throw new Error("Codex 增量更新无法读取上一代 fetch 缓存前缀");
                for (const round of prefix.rounds) appendRound(round);
            }
            const normalizedTail = mergeConsecutiveHumanRounds(tail.rounds, tail.replaceFromRound);
            const mapped = normalizeCodexCacheCheckpoints({ sourceCheckpoints: tail.sourceCheckpoints, sourceCheckpoint: tail.checkpoint }, normalizedTail.map(codexCacheRoundMapping));
            if (!mapped.sourceCheckpoint) throw new CodexCacheCheckpointRebuildRequiredError();
            for (const round of normalizedTail) appendRound(round);
            tail.checkpoint = mapped.sourceCheckpoint;
            tail.sourceCheckpoints = [...(oldData.sourceCheckpoints || []).filter(point => point.roundIndex < tail.replaceFromRound), ...(mapped.sourceCheckpoints || [])];
        } catch (error) {
            spool.abort();
            throw error;
        }
        const preparedRounds = spool.finish();
        const childThreads = [...oldData.childThreads];
        for (const child of tail.childThreads) {
            const existing = childThreads.findIndex(item => item.threadId === child.threadId);
            if (existing >= 0) childThreads[existing] = child;
            else childThreads.push(child);
        }
        const totalSteps = tail.rounds.at(-1)?.endStep || previous.snapshot.totalSteps;
        const snapshot: CachedConversationLoadResult = {
            ...previous.snapshot,
            conversationId,
            rounds: [],
            roundCount: preparedRounds.roundCount,
            aiResponseCount,
            toolCallCount,
            totalSteps,
            sourceRevision: revisionAccumulator.finish(Math.floor(tail.checkpoint.sourceMtimeMs)),
            codexData: {
                ...oldData,
                rounds: [],
                totalSteps,
                childThreads,
                sourceCheckpoints: tail.sourceCheckpoints,
                sourceCheckpoint: tail.checkpoint,
                historySource,
            },
            compactionMetadata: buildConversationCompactionMetadata("codex", recallMetadataRounds),
            sourceDiagnostics: [...(previous.snapshot.sourceDiagnostics || []), `Codex JSONL 仅重放第 ${tail.replaceFromRound} 轮起的追加尾部`],
        };
        return { snapshot, preparedRounds };
    }

    const oldData = previous.snapshot.claudeCodeData;
    if (oldData?.normalizationVersion !== CLAUDE_CODE_NORMALIZATION_VERSION) return null;
    const checkpoint = oldData?.sourceCheckpoint;
    const jsonlPath = oldData?.thread.jsonlPath;
    if (!checkpoint || !jsonlPath || oldData.logicalChain?.merged) return null;
    const tail = await readClaudeCodeRoundTail(jsonlPath, { checkpoint, cwd: oldData.thread.cwd });
    const buildClaudePrepared = (
        sources: Iterable<ConversationRound>[],
        totalSteps: number,
        nextCheckpoint: NonNullable<typeof tail.checkpoint>,
        diagnostic: string,
    ): ConversationSourceCacheBuildResult<CachedConversationLoadResult, ConversationRound> => {
        const spool = createConversationSourceCacheRoundSpool<ConversationRound>({
            key: previous.key,
            getRoundNumber: (round, index) => round.roundIndex || index + 1,
            projectRecordRound: projectConversationRoundForRecord,
        });
        let aiResponseCount = 0;
        let toolCallCount = 0;
        const recallMetadataRounds: ConversationRound[] = [];
        try {
            for (const source of sources) {
                for (const sourceRound of source) {
                    const round = normalizeConversationAutomationRound(sourceRound);
                    spool.append(round);
                    recallMetadataRounds.push(projectConversationRoundForRecallMetadata(round));
                    aiResponseCount += round.aiResponses.length;
                    toolCallCount += round.toolCalls.length;
                }
            }
        } catch (error) {
            spool.abort();
            throw error;
        }
        const preparedRounds = spool.finish();
        return {
            snapshot: compactConversationCacheSnapshot({
                ...previous.snapshot,
                conversationId,
                roundCount: preparedRounds.roundCount,
                aiResponseCount,
                toolCallCount,
                totalSteps,
                claudeCodeData: {
                    ...oldData,
                    rounds: [],
                    totalSteps,
                    sourceCheckpoints: tail.sourceCheckpoints,
                    sourceCheckpoint: nextCheckpoint,
                },
                sourceDiagnostics: [...(previous.snapshot.sourceDiagnostics || []), diagnostic],
                compactionMetadata: buildConversationCompactionMetadata("claude-code", recallMetadataRounds),
            }),
            preparedRounds,
        };
    };
    if (tail.status === "unchanged" && tail.checkpoint) {
        const cachedRounds = iterateCachedConversationSourceCacheRounds<ConversationRound>({
            key: previous.key,
            generation: previous.generation,
        });
        if (!cachedRounds) return null;
        return buildClaudePrepared([cachedRounds.rounds], previous.snapshot.totalSteps, tail.checkpoint, "Claude Code JSONL 内容未变化，复用上一代 fetch 缓存轮次");
    }
    if (tail.status !== "ok" || !tail.checkpoint) return null;
    const prefix = tail.replaceFromRound > 1
        ? iterateCachedConversationSourceCacheRounds<ConversationRound>({
            key: previous.key,
            generation: previous.generation,
            startRound: 1,
            endRound: tail.replaceFromRound - 1,
        })
        : null;
    if (tail.replaceFromRound > 1 && !prefix) return null;
    const normalizedTail = mergeConsecutiveHumanRounds(tail.rounds, tail.replaceFromRound);
    const totalSteps = normalizedTail.at(-1)?.endStep || previous.snapshot.totalSteps;
    return buildClaudePrepared(
        [...(prefix ? [prefix.rounds] : []), normalizedTail],
        totalSteps,
        tail.checkpoint,
        `Claude Code JSONL 仅重放第 ${tail.replaceFromRound} 轮起的追加尾部`,
    );
}

function conversationSourceCacheKey(
    resolved: ResolvedConversationChain,
    conversationId: string,
    options: Pick<ConversationLoadOptions, "link" | "logicalChain" | "source">,
): ConversationSourceCacheKey {
    const variant = resolved === "codex" || (resolved === "windsurf" && options.link && options.link !== "summary")
        ? `:link=${options.link || "summary"}`
        : resolved === "claude-code"
            ? `:logical=${options.logicalChain || "off"}`
            : "";
    return { source: `${resolved}${variant}`, conversationId };
}

function fileFingerprint(filePath: string | undefined): ConversationSourceFingerprint | null {
    if (!filePath || !fs.existsSync(filePath)) return null;
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return null;
    return { path: filePath, size: stat.size, mtime: stat.mtimeMs };
}

async function localConversationSourceFingerprint(
    resolved: ResolvedConversationChain,
    conversationId: string,
    source: ConversationRawSource,
): Promise<ConversationSourceFingerprint | null> {
    if (resolved === "codex") {
        const rolloutPath = (await getCodexThreadAsync(conversationId))?.rolloutPath;
        if (!rolloutPath) return null;
        const version = await captureCodexSourceVersionAsync(rolloutPath);
        return { path: version.sourcePath, size: version.sourceSize, mtime: version.sourceMtimeMs, revision: version.historySource?.revision };
    }
    if (resolved === "claude-code") return fileFingerprint(getClaudeCodeThread(conversationId)?.jsonlPath);
    if (resolved === "antigravity") {
        return source === "ls" ? null : fingerprintAntigravityLocalConversation(conversationId);
    }
    if (resolved === "windsurf") {
        if (source === "ls") return null;
        const candidates = discoverLocalPbCandidates(resolved, conversationId);
        return candidates.length ? fingerprintLocalPbCandidates(candidates, resolved) : null;
    }
    return null;
}

function nextUnversionedLsFingerprint(resolved: "antigravity" | "windsurf", conversationId: string): ConversationSourceFingerprint {
    unversionedLsFingerprintSequence += 1;
    return { revision: `${resolved}:ls-unversioned:${conversationId}:${unversionedLsFingerprintSequence}` };
}

async function lsConversationSourceFingerprint(
    resolved: "antigravity" | "windsurf",
    conversationId: string,
    requestClass?: ConcurrencyGateRequestClass,
    allowUnversioned = true,
): Promise<ConversationSourceFingerprint | null> {
    if (resolved === "antigravity") {
        const listing = await listLiveAntigravityConversationIds();
        const watermark = listing.eventWatermarks[conversationId];
        return typeof watermark === "string" && watermark
            ? { revision: `antigravity:ls:${watermark}` }
            : listing.ids.includes(conversationId) && allowUnversioned
                ? nextUnversionedLsFingerprint(resolved, conversationId)
                : null;
    }

    const thread = (await listRecentWindsurfThreads(500, { requestClass }))
        .find(item => item.id === conversationId || item.cascadeId === conversationId);
    if (thread?.lastModifiedTime) {
        return { revision: `windsurf:ls:${thread.lastModifiedTime}:${thread.stepCount}` };
    }
    return thread && allowUnversioned ? nextUnversionedLsFingerprint(resolved, conversationId) : null;
}

function fingerprintRevision(fingerprint: ConversationSourceFingerprint | null): string | null {
    if (!fingerprint) return null;
    return JSON.stringify({
        path: fingerprint.path,
        size: fingerprint.size,
        mtime: fingerprint.mtime,
        revision: fingerprint.revision,
    });
}

function autoLsFingerprint(
    live: ConversationSourceFingerprint | null,
    local: ConversationSourceFingerprint | null,
): ConversationSourceFingerprint {
    return {
        revision: JSON.stringify({
            version: 1,
            live: fingerprintRevision(live),
            local: fingerprintRevision(local),
        }),
    };
}

function localFingerprintMatchesAutoLsCache(
    previous: ConversationSourceFingerprint | null | undefined,
    local: ConversationSourceFingerprint | null,
): boolean {
    if (!previous?.revision) return false;
    try {
        const revision = JSON.parse(previous.revision) as { version?: unknown; local?: unknown };
        return revision.version === 1 && revision.local === fingerprintRevision(local);
    } catch {
        return false;
    }
}

function cachedConversationAuthority(
    previous: ReturnType<typeof readCachedConversationSourceCache<CachedConversationLoadResult>>,
): ConversationCacheAuthority | null {
    const authority = previous?.snapshot.cacheAuthority;
    if (authority === "local" || authority === "ls") return authority;
    const diagnostics = previous?.snapshot.sourceDiagnostics || [];
    if (diagnostics.some(item => /来源比较: .*采用 LS$/u.test(item) || /^(Antigravity|Windsurf) LS:/u.test(item))) return "ls";
    if (diagnostics.some(item => /来源比较: .*采用 本地 PB$/u.test(item) || /^本地 PB:/u.test(item))) return "local";
    return null;
}

async function prepareConversationCacheFreshness(
    resolved: ResolvedConversationChain,
    conversationId: string,
    source: ConversationRawSource,
    previous: ReturnType<typeof readCachedConversationSourceCache<CachedConversationLoadResult>>,
    requestClass?: ConcurrencyGateRequestClass,
    sourceReadBudget?: DevinReadOptions,
): Promise<ConversationCacheFreshness> {
    if (resolved === "windsurf") {
        const child = splitDevinSubagentId(conversationId);
        const fingerprint = await withLegacyWindsurfFallback(conversationId, () => fingerprintDevinConversation(child?.parentId || conversationId, sourceReadBudget), { source, requestClass });
        if (fingerprint) {
            if (source === "ls") throw new Error("Devin Local 不支持 source=ls；请使用 auto/local/cache");
            return { fingerprint, buildSource: "local" };
        }
    }
    if (resolved !== "antigravity" && resolved !== "windsurf") {
        if (resolved === "dsh") {
            return {
                fingerprint: await readDshSessionFingerprint(conversationId, {}, previous?.fingerprint?.path),
                buildSource: "local",
            };
        }
        return { fingerprint: await localConversationSourceFingerprint(resolved, conversationId, source), buildSource: source };
    }
    if (source === "ls") {
        const fingerprint = await lsConversationSourceFingerprint(resolved, conversationId, requestClass);
        return {
            fingerprint: fingerprint || nextUnversionedLsFingerprint(resolved, conversationId),
            buildSource: "ls",
        };
    }
    if (source === "auto") {
        const local = await localConversationSourceFingerprint(resolved, conversationId, "local");
        let live: ConversationSourceFingerprint | null = null;
        try {
            live = await lsConversationSourceFingerprint(resolved, conversationId, requestClass, false);
        } catch {
            live = null;
        }
        const fingerprint = autoLsFingerprint(live, local);
        return {
            fingerprint,
            buildSource: "auto",
        };
    }
    return { fingerprint: await localConversationSourceFingerprint(resolved, conversationId, source), buildSource: source };
}

function hydrateConversationCache(
    snapshot: CachedConversationLoadResult,
    generation: string,
    cacheState: "hit" | "built" | "stale",
    fingerprint: ConversationSourceFingerprint | null,
    key: ConversationSourceCacheKey,
    sourceMode: ConversationRawSource,
    options: Pick<ConversationLoadOptions, "includeRounds" | "roundRange" | "publishedCacheOnly"> = {},
    cachedRoundCount?: number,
    cacheBuildFailure?: ConversationSourceCacheBuildFailure,
    cacheCreatedAt?: string,
): ConversationLoadResult | null {
    const roundResult = options.includeRounds === false
        ? null
        : readCachedConversationSourceCacheRounds<ConversationRound>({
            key,
            generation,
            startRound: options.roundRange?.startRound,
            endRound: options.roundRange?.endRound,
        });
    if (options.includeRounds !== false && !roundResult) return null;
    const rounds = roundResult ? roundResult.rounds : [];
    if (snapshot.chainUsed === "dsh" && options.includeRounds !== false) {
        assertDshReadableBody(rounds, snapshot.conversationId, snapshot.dshData?.provenance.sourcePath);
    }
    const roundCount = roundResult?.roundCount || cachedRoundCount || snapshot.roundCount || snapshot.rounds.length;
    const roundIndexBounds = roundResult?.roundIndexBounds || getConversationSourceCacheRoundBounds({ key, generation }) || undefined;
    const { cacheAuthority: _cacheAuthority, ...snapshotData } = snapshot;
    const loaded: ConversationLoadResult = {
        ...snapshotData,
        sourcePartial: conversationSourceIsPartial(snapshotData),
        rounds,
        roundCount,
        roundStart: options.roundRange?.startRound || 1,
        roundIndexBounds,
        cacheKey: { ...key },
        cacheGeneration: generation,
        cacheCreatedAt,
        cacheReadPolicy: sourceMode === "cache" ? "published" : "verified",
        cacheState,
        cacheBuildFailure,
        cacheFingerprint: fingerprint,
        sourceMode,
    };
    if (options.publishedCacheOnly && loaded.chainUsed === "windsurf" && loaded.windsurfData?.thread.sourceKind) {
        loaded.identityVerification = schedulePublishedDevinIdentityVerification(loaded.conversationId, generation, fingerprint, loaded.windsurfData.thread.aliases || [loaded.conversationId]);
    }
    if (loaded.codexData) loaded.codexData = { ...loaded.codexData, rounds };
    if (loaded.claudeCodeData) loaded.claudeCodeData = { ...loaded.claudeCodeData, rounds };
    if (loaded.windsurfData) loaded.windsurfData = { ...loaded.windsurfData, rounds };
    if (loaded.dshData) loaded.dshData = { ...loaded.dshData, rounds };
    return loaded;
}

function loadConversationCacheOnly(
    key: ConversationSourceCacheKey,
    sourceMode: ConversationRawSource,
    options: Pick<ConversationLoadOptions, "includeRounds" | "roundRange" | "cacheGeneration" | "publishedCacheOnly"> = {},
): ConversationLoadResult | null {
    const cached = readConversationSourceCacheOnly<ConversationLoadResult>({ key, generation: options.cacheGeneration });
    if (!cached) return null;
    if (conversationCacheNormalizationNeedsRefresh(cached.snapshot)) {
        if (!options.cacheGeneration) {
            throw Object.assign(new Error("已发布缓存使用旧的正文/角色分类。请先用fetch、相同dataChain与目标conversationIds、source=local建立新版缓存；原generation仍可显式读取。"), { code: "CONVERSATION_CACHE_NORMALIZATION_STALE" });
        }
        cached.snapshot = { ...cached.snapshot, sourceDiagnostics: [...(cached.snapshot.sourceDiagnostics || []), "本次显式读取固定旧generation，保留该generation生成时的正文/角色分类"] };
    }
    return hydrateConversationCache(cached.snapshot, cached.generation, cached.cacheState, cached.fingerprint, key, sourceMode, options, cached.roundCount, cached.buildFailure, cached.createdAt);
}

export function describeConversationCacheReadFailure(
    chain: DataChain,
    conversationId: string,
    options: Pick<ConversationLoadOptions, "link" | "logicalChain" | "cacheGeneration"> = {},
): string {
    return inspectConversationCacheReadFailure(chain, conversationId, options).lines.join("\n");
}

export function inspectConversationCacheReadFailure(
    chain: DataChain,
    conversationId: string,
    options: Pick<ConversationLoadOptions, "link" | "logicalChain" | "cacheGeneration"> & { callerConversationId?: string } = {},
) {
    const normalized = normalizeDataChain(chain);
    const requestedLink = options.link || "summary";
    const sources: ResolvedConversationChain[] = normalized === "auto"
        ? ["codex", "antigravity", "claude-code", "windsurf", "dsh"]
        : [normalized];
    const available: string[] = [];
    let corrupted = false;
    let incompatible = false;
    let ready = false;
    for (const source of sources) {
        const requestedKey = conversationSourceCacheKey(source, conversationId, options);
        const cacheStatus = getConversationSourceCacheReadStatus({ key: requestedKey, generation: options.cacheGeneration });
        corrupted ||= cacheStatus === "corrupt";
        incompatible ||= cacheStatus === "incompatible";
        ready ||= cacheStatus === "ready";
        const links: ConversationLinkMode[] = source === "codex" || source === "claude-code"
            ? ["summary", "reference", "expand_children"]
            : [requestedLink];
        for (const link of links) {
            const key = conversationSourceCacheKey(source, conversationId, { ...options, link });
            const cached = readConversationSourceCacheOnly<ConversationLoadResult>({ key });
            if (cached) available.push(`${source}/link=${link}, generation=${cached.generation}, createdAt=${cached.createdAt}`);
        }
    }
    const summary = corrupted ? "请求的已发布缓存损坏，无法读取"
        : ready ? "请求的已发布缓存存在，但本次未能读取"
        : incompatible ? "请求的已发布缓存使用已退役格式，需要重新fetch建立当前格式缓存，原缓存已保留"
        : "请求的已发布缓存不存在或该 generation 已清理";
    const caller = options.callerConversationId ?? conversationId;
    const targets = caller !== conversationId ? `, conversationIds=${JSON.stringify([conversationId])}` : "";
    const lines = [
        `❌ ${summary}`,
        `conversationId=${conversationId} | dataChain=${normalized} | link=${requestedLink}${options.logicalChain ? ` | logicalChain=${options.logicalChain}` : ""}${options.cacheGeneration ? ` | generation=${options.cacheGeneration}` : ""}`,
        available.length ? `可用缓存视图：\n${available.join("\n")}` : "当前没有可用的已发布缓存视图",
        `恢复调用：conversation_read_original(action="fetch", conversationId=${JSON.stringify(caller)}${targets}, dataChain=${JSON.stringify(normalized)}, link=${JSON.stringify(requestedLink)}${options.logicalChain ? `, logicalChain=${JSON.stringify(options.logicalChain)}` : ""}, source="auto", background=true)`,
        "fetch 完成后使用返回的实际 link 和 generation 进行 search/read；缓存读取不会自动切换到其他视图。",
    ];
    return { summary, lines, integrityFailure: corrupted || ready };
}

function localPbToConversationResult(
    resolved: "antigravity" | "windsurf",
    conversationId: string,
    options: ConversationLoadOptions = {},
    onBytesReserved?: (bytes: number) => void,
): CachedConversationLoadResult | null {
    const local = loadLocalPbConversation(resolved, conversationId, {
        ...options.sourceReadBudget,
        stepRange: options.locateWindow,
        isCancelled: () => Boolean(options.isCancelled?.() || options.sourceReadBudget?.isCancelled?.()),
        onBytesReserved,
    });
    if (!local) return null;
    const diagnostics = [
        `本地 PB: ${local.candidateKinds.join("+")}，${local.rounds.length} 个主人轮次/${local.totalSteps} 步，${local.localPbActivities.activityCount}项活动${local.partial ? "（部分候选解码失败或源内容不完整）" : ""}`,
        ...local.diagnostics.map(diagnostic => (
            `本地 PB ${diagnostic.kind}: ${diagnostic.status}${diagnostic.errorCode ? `/${diagnostic.errorCode}` : ""}，${diagnostic.message}`
        )),
        ...local.localPbActivities.diagnostics.map(diagnostic => `本地 PB ${resolved} step=${diagnostic.stepIndex} field=${diagnostic.fieldNumber ?? "unknown"} ${diagnostic.kind}: ${diagnostic.message}`),
        ...(local.selected.trajectory.id && local.selected.trajectory.id !== conversationId
            ? [`本地 PB 文件ID=${conversationId}; payload trajectoryId=${local.selected.trajectory.id}; 保留独立原始标识`] : []),
    ];
    if (resolved === "antigravity") {
        return {
            chainUsed: resolved,
            conversationId,
            rounds: local.rounds,
            totalSteps: local.totalSteps,
            cacheAuthority: "local",
            sourcePartial: local.partial,
            antigravityNormalizationVersion: ANTIGRAVITY_PB_NORMALIZATION_VERSION,
            cacheFingerprint: local.fingerprint,
            sourceRevision: { revision: local.fingerprint.revision || "", contentCursor: String(local.coverage?.endStepExclusive ?? local.totalSteps), eventWatermark: null },
            ...(local.coverage ? { sourceCoverage: { ...local.coverage, source: "local" as const,
                roundNumbering: local.coverage.startStep > 0 ? "relative" as const : "absolute" as const,
                comparison: options.source === "local" ? "not_requested" as const : "deferred" as const } } : {}),
            ...{ localPbActivities: local.localPbActivities },
            trajectory: {
                id: local.selected.trajectory.id || conversationId,
                steps: local.selected.trajectory.steps,
                numTotalSteps: local.totalSteps,
            },
            sourceDiagnostics: diagnostics,
        };
    }
    const steps = local.selected.trajectory.steps;
    const windsurfData: WindsurfConversationReadResult = {
        cascadeId: conversationId,
        thread: {
            id: conversationId,
            cascadeId: conversationId,
            trajectoryId: local.selected.trajectory.id,
            title: conversationId,
            summary: "",
            stepCount: local.totalSteps,
        },
        steps,
        rounds: local.rounds,
        pagesRead: 0,
        totalSteps: local.totalSteps,
        partial: local.partial,
        warnings: diagnostics,
    };
    return { chainUsed: resolved, conversationId, rounds: local.rounds, totalSteps: local.totalSteps, cacheAuthority: "local", windsurfData, sourceDiagnostics: diagnostics, sourcePartial: local.partial,
        ...{ localPbActivities: local.localPbActivities } };
}

async function lsConversationResult(
    resolved: "antigravity" | "windsurf",
    conversationId: string,
    options: ConversationLoadOptions,
): Promise<CachedConversationLoadResult | null> {
    if (resolved === "antigravity") {
        const result = await fetchTrajectory(conversationId, options.refresh, {
            ...options.sourceReadBudget,
            stepRange: options.locateWindow,
            isCancelled: options.isCancelled || options.sourceReadBudget?.isCancelled
                ? () => Boolean(options.isCancelled?.() || options.sourceReadBudget?.isCancelled?.()) : undefined,
        });
        if (!result) return null;
        const trajectory = result.trajectory || {};
        const steps = trajectory.steps || [];
        return {
            chainUsed: resolved,
            conversationId,
            antigravitySourceSelectionVersion: 1,
            rounds: mergeConsecutiveHumanRounds(parseRounds(steps)),
            totalSteps: trajectory.numTotalSteps || steps.length,
            cacheAuthority: "ls",
            fromCache: result.fromCache,
            trajectory,
            ...(result.coverage ? { sourceCoverage: { ...result.coverage, source: "ls" as const,
                roundNumbering: result.coverage.startStep > 0 ? "relative" as const : "absolute" as const,
                comparison: options.source === "ls" ? "not_requested" as const : "deferred" as const }, sourcePartial: !result.coverage.complete } : {}),
            ...(result.sourceRevision ? { sourceRevision: { revision: result.sourceRevision, contentCursor: String(result.coverage?.endStepExclusive ?? steps.length), eventWatermark: null } } : {}),
            sourceDiagnostics: [`Antigravity LS: ${trajectory.numTotalSteps || steps.length} 步`],
        };
    }
    const windsurfData = await loadWindsurfConversation(conversationId, options.refresh, { requestClass: options.requestClass });
    if (!windsurfData) return null;
    const rounds = mergeConsecutiveHumanRounds(windsurfData.rounds);
    return {
        chainUsed: resolved,
        conversationId,
        rounds,
        totalSteps: windsurfData.totalSteps,
        cacheAuthority: "ls",
        windsurfData: { ...windsurfData, rounds },
        sourcePartial: windsurfData.partial,
        sourceDiagnostics: [`Windsurf LS: ${windsurfData.totalSteps} 步${windsurfData.partial ? "（不完整）" : ""}`],
    };
}

async function localAntigravityConversationResult(
    conversationId: string,
    options: ConversationLoadOptions,
    onBytesReserved?: (bytes: number) => void,
): Promise<CachedConversationLoadResult | null> {
    const local = await loadAntigravityLocalConversation(conversationId, {
        ...options.sourceReadBudget,
        isCancelled: () => Boolean(options.isCancelled?.() || options.sourceReadBudget?.isCancelled?.()),
    });
    if (!local) return null;
    onBytesReserved?.(local.timings.sourceBytes || 0);
    if (!hasConversationVisibleBody(local.rounds)) throw new Error(`Antigravity ${conversationId} has metadata but no readable local conversation body`);
    return {
        chainUsed: "antigravity", conversationId: local.metadata.id,
        antigravitySourceSelectionVersion: 1,
        rounds: local.rounds, totalSteps: local.totalSteps,
        cacheAuthority: "local", sourcePartial: local.partial,
        antigravityFullLocalTranscript: local.metadata.id === conversationId && local.sourceComplete
            && local.coverage.complete && local.coverage.startStep === 0
            && local.coverage.endStepExclusive === local.coverage.totalSteps
            && local.sourceFiles.some(file => file.kind === "jsonl" && /[\\/]transcript_full\.jsonl$/u.test(file.path)),
        antigravityLocalNormalizationVersion: ANTIGRAVITY_LOCAL_NORMALIZATION_VERSION,
        cacheFingerprint: local.fingerprint,
        sourceRevision: { revision: local.fingerprint.revision || "", contentCursor: String(local.coverage.endStepExclusive), eventWatermark: null },
        sourceCoverage: { ...local.coverage, complete: local.sourceComplete, source: "local",
            roundNumbering: local.coverage.startStep > 0 ? "relative" : "absolute",
            comparison: options.source === "local" ? "not_requested" : "deferred" },
        sourceDiagnostics: [
            `Antigravity local ${local.sourceKind}: ${local.rounds.length} rounds/${local.totalSteps} steps; complete=${local.sourceComplete}`,
            ...local.sourceDiagnostics.map(diagnostic => `${diagnostic.code}: ${diagnostic.message}`),
            ...local.internalTrajectoryIds.filter(id => id !== conversationId).map(id => `Antigravity fileId=${conversationId}; payload trajectoryId=${id}; original identity retained`),
        ],
    };
}

async function loadRawConversationData(
    resolved: ResolvedConversationChain,
    effectiveId: string,
    options: ConversationLoadOptions,
): Promise<CachedConversationLoadResult | null> {
    const source = options.source || "auto";

    if (resolved === "windsurf") {
        const devin = await withLegacyWindsurfFallback(effectiveId, () => readDevinConversation(effectiveId, { ...options.sourceReadBudget, link: options.link, isCancelled: options.isCancelled }), { source, requestClass: options.requestClass });
        throwIfConversationLoadCancelled(options);
        if (devin) {
            if (source === "ls") throw new Error("Devin Local 不支持 source=ls；请使用 auto/local/cache");
            if (!hasConversationVisibleBody(devin.rounds)) throw new Error("Devin source contains no readable conversation body; empty fetch cache was not published");
            rememberDevinIdentity(devin.raw.summary);
            const totalSteps = devin.raw.nodes.length || devin.raw.desktopMessages.length;
            return {
                chainUsed: "windsurf", conversationId: devin.raw.summary.canonicalId,
                rounds: devin.rounds, totalSteps, cacheAuthority: "local", sourcePartial: devin.raw.partial,
                windsurfData: {
                    normalizationVersion: DEVIN_NORMALIZATION_VERSION,
                    cascadeId: devin.raw.summary.canonicalId, thread: windsurfSummaryFromDevin(devin.raw.summary),
                    steps: [], rounds: devin.rounds, pagesRead: 1, totalSteps,
                    partial: devin.raw.partial, warnings: devin.raw.warnings, sourceFingerprint: devin.raw.fingerprint,
                },
                sourceRevision: { revision: devin.raw.fingerprint.revision || "", contentCursor: String(devin.raw.summary.mainChainId ?? ""), eventWatermark: devin.raw.summary.updatedAt || null, sequence: devin.raw.summary.mainChainId ?? null },
                sourceDiagnostics: [
                    `Devin Local readonly SQLite: ${devin.raw.summary.sourceKind}, ${devin.rounds.length} rounds/${totalSteps} nodes`,
                    `identity=${devin.raw.summary.canonicalId}; aliases=${devin.raw.summary.aliases.join(",")}; partial=${devin.raw.partial}`,
                    ...devin.raw.warnings,
                ],
            };
        }
    }

    if (resolved === "antigravity" || resolved === "windsurf") {
        if (source === "local") return resolved === "antigravity"
            ? localAntigravityConversationResult(effectiveId, options)
            : localPbToConversationResult(resolved, effectiveId, options);
        if (source === "ls") return lsConversationResult(resolved, effectiveId, options);
        let local: CachedConversationLoadResult | null = null;
        let localError: unknown;
        let localReservedBytes = 0;
        try {
            local = resolved === "antigravity"
                ? await localAntigravityConversationResult(effectiveId, options, bytes => { localReservedBytes = bytes; })
                : localPbToConversationResult(resolved, effectiveId, options, bytes => { localReservedBytes = bytes; });
        } catch (error) {
            throwIfConversationLoadCancelled(options);
            if (error instanceof LocalPbReaderError && (error.code === "CANCELLED" || error.code === "DEADLINE_EXCEEDED")) throw error;
            if (resolved === "antigravity" && !(error instanceof LocalPbReaderError)
                && !/^(?:ANTIGRAVITY_BODY_UNAVAILABLE:|Antigravity .+ has metadata but no readable local conversation body$)/u.test(error instanceof Error ? error.message : String(error))) throw error;
            localError = error;
        }
        if (local?.antigravityFullLocalTranscript) {
            if (local.sourceCoverage) local.sourceCoverage = { ...local.sourceCoverage, comparison: "not_requested" };
            local.sourceDiagnostics = [...(local.sourceDiagnostics || []), "auto: 完整本地 JSONL 已按文件身份、连续覆盖与来源修订认证，直接采用本地正文，未调用旧 LS 解析"];
            return local;
        }
        if (resolved === "antigravity" && effectiveId.startsWith("antigravity-cli:")) {
            if (localError) throw localError;
            return local;
        }
        if (local && options.locateWindow) {
            local.sourcePartial = true;
            local.sourceDiagnostics = [...(local.sourceDiagnostics || []), "定位窗口已通过本地 PB 认证；完整 PB/LS 来源比较另行执行完整 fetch，本次未启动 LS 比较"];
            return local;
        }
        let live: ConversationLoadResult | null = null;
        let liveError: unknown;
        try {
            const liveOptions = options.sourceReadBudget?.maxBytes === undefined ? options : {
                ...options, sourceReadBudget: { ...options.sourceReadBudget, maxBytes: Math.max(0, options.sourceReadBudget.maxBytes - localReservedBytes) },
            };
            live = await lsConversationResult(resolved, effectiveId, liveOptions);
        } catch (error) {
            throwIfConversationLoadCancelled(options);
            if (["LS_SOURCE_CHANGED", "LS_INCOMPLETE", "LS_MALFORMED_RESPONSE", "PAYLOAD_TOO_LARGE", "CANCELLED", "DEADLINE_EXCEEDED"].includes((error as { code?: string })?.code || "")) {
                if (localError && error instanceof Error && !error.cause) error.cause = localError;
                throw error;
            }
            liveError = error;
        }
        if (local && live) {
            const relation = compareConversationRoundCompleteness(local.rounds, live.rounds);
            if (relation === "conflict") {
                throw new Error(`${resolved} 本地 PB 与 LS 内容冲突，拒绝盲目拼接`);
            }
            const selected = relation === "local_contains_live"
                || (resolved === "antigravity" && relation === "equal" && !local.sourcePartial) ? local : live;
            if (selected.sourceCoverage) selected.sourceCoverage = { ...selected.sourceCoverage, comparison: "complete" };
            selected.sourceDiagnostics = [
                ...(local.sourceDiagnostics || []),
                ...(live.sourceDiagnostics || []),
                `来源比较: ${relation}，采用 ${selected === local ? "本地 PB" : "LS"}`,
            ];
            return selected;
        }
        if (local) {
            if (liveError) local.sourceDiagnostics = [...(local.sourceDiagnostics || []), `LS 不可用: ${liveError instanceof Error ? liveError.message : String(liveError)}`];
            return local;
        }
        if (live) {
            if (localError) live.sourceDiagnostics = [...(live.sourceDiagnostics || []), `本地 PB 不可用: ${localError instanceof Error ? localError.message : String(localError)}`];
            return live;
        }
        if (localError) throw localError;
        if (liveError) throw liveError;
        return null;
    }

    if (resolved === "claude-code") {
        const claudeCodeData = await loadClaudeCodeConversationAsync(effectiveId, { logicalChain: options.logicalChain });
        if (!claudeCodeData) return null;
        return {
            chainUsed: "claude-code",
            conversationId: effectiveId,
            rounds: mergeConsecutiveHumanRounds(claudeCodeData.rounds),
            totalSteps: claudeCodeData.totalSteps,
            claudeCodeData: { ...claudeCodeData, rounds: mergeConsecutiveHumanRounds(claudeCodeData.rounds) },
        };
    }

    if (resolved === "dsh") {
        if (source === "ls") throw new Error("source=ls 不支持 dsh；DSH 的权威原始源是本地 session-persistence-jsonl");
        const read = await readDshSession(effectiveId);
        const converted = normalizeDshSessionReadResult(read);
        const rounds = converted.rounds;
        assertDshReadableBody(rounds, effectiveId, read.provenance.sourcePath);
        const lastEvent = read.events.at(-1);
        const lastSequence = typeof lastEvent?.seq === "number" ? lastEvent.seq : null;
        return {
            chainUsed: "dsh",
            conversationId: effectiveId,
            rounds,
            totalSteps: rounds.at(-1)?.endStep || read.events.length,
            cacheAuthority: "local",
            dshData: {
                header: read.header,
                provenance: read.provenance,
                diagnostics: converted.diagnostics,
                rounds,
            },
            sourceRevision: {
                revision: read.fingerprint,
                contentCursor: lastSequence === null ? null : String(lastSequence),
                eventWatermark: String(read.provenance.sourceMtimeMs),
                sequence: lastSequence,
            },
            sourceDiagnostics: [
                `DSH 本地 ${read.provenance.format}: ${rounds.length} 轮/${read.events.length} 事件`,
                `DSH format v${read.header.version}，source=${read.provenance.sourcePath}`,
                ...(read.provenance.ignoredTrailingTextRecord || read.provenance.ignoredTrailingZstdFrame
                    ? ["DSH 活动日志存在尚未提交完成的尾部，本次缓存只包含最后一个完整记录"]
                    : []),
                ...converted.diagnostics.slice(0, 20).map(item => `DSH ${item.code}@${item.eventIndex}/${item.eventType}: ${item.detail}`),
            ],
        };
    }

    const codexData = await loadCodexConversationAsync(effectiveId, options.link || "summary", 0, {
        expectedSource: options.expectedCodexSource,
        isCancelled: options.isCancelled,
        expansionBudgetBytes: options.codexExpansionBudgetBytes,
    });
    if (!codexData) return null;
    const rounds = mergeConsecutiveHumanRounds(codexData.rounds);
    const normalizedCheckpoints = normalizeCodexCacheCheckpoints(codexData, rounds.map(codexCacheRoundMapping));
    return {
        chainUsed: "codex",
        conversationId: effectiveId,
        rounds,
        totalSteps: codexData.totalSteps,
        codexData: { ...codexData, ...normalizedCheckpoints, rounds },
    };
}
