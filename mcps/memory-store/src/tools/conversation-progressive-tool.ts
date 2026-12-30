import type { CodexInteractionView, CodexPersonalCoverage, CorpusConversation, CorpusMessage, CorpusMessageRole, CorpusSearchExpression } from "../conversation-corpus-types.js";
import { formatCorpusReadProjection } from "../conversation-corpus-output.js";
import type { Depth, ExtraType } from "../trajectory.js";
import type { ConversationLinkMode } from "../chain.js";
import { normalizeProgressiveProjection, type ProgressiveRequest } from "../conversation-progressive-task-types.js";
import { availableProgressiveRoles } from "../conversation-progressive-projection.js";
import type { ProgressiveSource } from "../conversation-progressive-types.js";
import { selectedProgressiveStatus } from "../conversation-progressive-presentation.js";
import { isRequestHeadingAttachment } from "../conversation-attachments.js";
import { normalizeCodexCorpusConversationId } from "../conversation-corpus-search.js";
import { getCodexThreadMetadataByIdAsync } from "../codex-client.js";
import { logWindowFields } from "../conversation-read-guidance.js";
import { assertEarlierOptions, recentSearch, searchPageCall, type earlierCall } from "../conversation-earlier.js";
import { resolveCorpusSources } from "../conversation-corpus-sources.js";
import type { ProgressiveSelection, ProgressiveReadResult } from "../conversation-progressive-types.js";
import { codexPersonalCoverage, projectCodexPersonalRow } from "../codex-interaction-window.js";
import { ToolBusinessError } from "../tool-business-error.js";
import { directReplyView } from "../codex-child-view.js";
import {
    cancelProgressivePreparation, getProgressiveTaskStatus, openProgressiveTaskCache,
    resumeProgressivePreparation, startProgressivePreparation,
} from "../conversation-progressive-task.js";

export interface ProgressiveToolParams {
    action: string;
    conversationId?: string;
    conversationIds?: string[];
    taskId?: string;
    beforeTaskId?: string;
    cacheGeneration?: string;
    continuationCursor?: string;
    progressiveTaskId?: string;
    buildOrder?: "latest" | "oldest";
    blockId?: string;
    rangeRef?: string;
    lastRounds?: number;
    interactionView?: CodexInteractionView;
    startRound?: number;
    endRound?: number;
    prepareCache?: boolean;
    progressive?: boolean;
    forceRefresh?: boolean;
    source?: string;
    sourceRevision?: string;
    waitSeconds?: number;
    afterProgressRevision?: string;
    query?: string;
    maxHits?: number;
    allTerms?: string[];
    anyTerms?: string[];
    excludeTerms?: string[];
    searchExpression?: CorpusSearchExpression;
    intersectionScope?: "conversation" | "round" | "message";
    searchSort?: "latest_match" | "activity" | "occurrences" | "messages";
    caseSensitive?: boolean;
    messageRoles?: string[];
    dataChain?: string;
    dataChains?: string[];
    chain?: string;
    depth?: string;
    extraTypes?: string[];
    link?: ConversationLinkMode;
    deadlineMs?: number;
    fullFetchCache?: boolean;
    forceRawCacheRebuild?: boolean;
}

interface ProgressiveToolPreparation {
    request: ProgressiveRequest;
    rangeAvailable?: boolean;
    ready?: { source: ProgressiveSource };
    earlier?: ReturnType<typeof earlierCall>;
}

export function isProgressiveAction(params: ProgressiveToolParams): boolean {
    return params.beforeTaskId !== undefined || params.interactionView === "personal" || ["prepare", "prepare_status", "prepare_cancel", "prepare_resume", "read_ready", "search_ready", "locate_ready", "extract_ready"].includes(params.action)
        || (Boolean(params.progressiveTaskId) && ["read", "search"].includes(params.action));
}

function roles(params: ProgressiveToolParams): CorpusMessageRole[] {
    const selection = normalizeProgressiveProjection(params.messageRoles, params.depth).messageRoles;
    if (params.messageRoles === undefined && params.extraTypes?.some(type => type !== "thinking") && !selection.includes("tool")) selection.push("tool");
    return selection;
}

export function progressiveReadRoles(params: ProgressiveToolParams, available: readonly CorpusMessageRole[]): CorpusMessageRole[] {
    return params.messageRoles === undefined ? [...available] : roles(params);
}

export function formatProgressiveReadRows(result: Pick<ProgressiveReadResult, "rows" | "messages" | "status">, params: ProgressiveToolParams, selectedRoles = roles(params)) {
    const source = result.status.source;
    const presentedMessages = result.messages.map(original => {
        const message = directReplyView(original, selectedRoles);
        return message.attachments
            ? { ...message, attachments: message.attachments.filter(attachment => !isRequestHeadingAttachment(attachment)) } : message;
    });
    const userOnly = selectedRoles.length === 1 && selectedRoles[0] === "user";
    const formatted = formatCorpusReadProjection({
        conversation: source.conversation || { source: source.host as CorpusConversation["source"], id: source.conversationId, title: "", workspace: "" },
        revision: source.revision, complete: result.status.complete, warnings: [],
        messages: presentedMessages, rounds: result.rows.map(item => item.round),
    }, {
        depth: params.depth as Depth | undefined, messageRoles: selectedRoles,
        extraTypes: userOnly ? [] : params.extraTypes as ExtraType[] | undefined,
    }) as { messages: CorpusMessage[]; rounds: Array<Record<string, unknown>> };
    const showToolSummary = params.depth !== "full" && selectedRoles.some(role => role === "assistant" || role === "tool" || role === "subagent");
    const rounds = result.rows.map((item, index) => {
        const counts = new Map<string, number>();
        if (showToolSummary) {
            if (!item.round.toolCalls.length && item.round.toolSummary) for (const tool of item.round.toolSummary) counts.set(tool.name, tool.count);
            const names = item.round.toolCalls.length ? item.round.toolCalls.map(tool => tool.name)
                : item.round.toolSummary ? []
                : result.messages.filter(message => message.round === item.round.roundIndex && message.role === "tool").map(message => message.text.split("\n", 1)[0]!);
            for (const name of names) if (name) counts.set(name, (counts.get(name) || 0) + 1);
        }
        const details = formatted.rounds[index];
        const visibleMessages = presentedMessages.filter(message => message.round === item.round.roundIndex && selectedRoles.includes(message.role));
        const visibleSteps = new Set(visibleMessages.flatMap(message => [message.position?.ordinal, message.interactionStep,
            ...(message.attachments || []).map(attachment => attachment.stepIndex)]).filter((step): step is number => typeof step === "number"));
        const visibleReferences = new Set(visibleMessages.flatMap(message => [...(message.mediaAttachments || []),
            ...(message.attachments || []).flatMap(attachment => [attachment.reference, attachment.originalPath, attachment.tempPath].filter((value): value is string => Boolean(value)))]).map(value => value.replace(/\\/gu, "/")));
        const attachments = (item.round.attachments || visibleMessages.flatMap(message => message.attachments || [])).filter(attachment => !isRequestHeadingAttachment(attachment)).filter(attachment => typeof attachment.stepIndex === "number"
            ? visibleSteps.has(attachment.stepIndex)
            : [attachment.reference, attachment.originalPath, attachment.tempPath].some(value => typeof value === "string" && visibleReferences.has(value.replace(/\\/gu, "/"))));
        const mediaAttachments = item.round.mediaAttachments.filter(value => visibleReferences.has(value.replace(/\\/gu, "/")));
        return { ...details, ...(attachments ? { attachments } : {}), ...(mediaAttachments ? { mediaAttachments } : {}), ...(userOnly ? { compactionSummaries: undefined } : {}),
            ref: item.ref, blockId: item.blockId, round: item.round.roundIndex, roundNumbering: item.kind,
            ...(showToolSummary ? { toolSummary: [...counts].map(([name, count]) => ({ name, count })),
                toolSummaryAvailable: item.round.toolSummary !== undefined || availableProgressiveRoles(source).includes("tool") || counts.size > 0 } : {}) };
    });
    const messages = !codexPersonalCoverage(source) ? formatted.messages : formatted.messages.map(message => {
        if (message.interactionStep === undefined) return message;
        const { interactionStep: _step, interactionOrigin, interactionContext, ...body } = message;
        return params.interactionView === "personal" && !params.rangeRef ? { ...body,
            ...(interactionOrigin ? { interactionOrigin } : {}), ...(interactionContext ? { interactionContext } : {}) } : body;
    });
    return { rounds, messages };
}

function verifiedSourceRange(source: ProgressiveSource): boolean {
    return (source.snapshot as { source?: { sourceRangeVerified?: boolean } })?.source?.sourceRangeVerified !== false;
}

function personalCoverageWarning(coverage: CodexPersonalCoverage): string {
    const limit = coverage.stopReason === "scan-limit" ? `达到本次向前查找上限（${{ bytes: "字节", records: "记录数", "record-size": "单条记录体积" }[coverage.limit!] || "读取预算"}）`
        : coverage.stopReason === "history-start" ? "已查到该来源开头"
            : coverage.stopReason === "ancestry-unverified" ? "较早的来源尚未核实" : "已找到请求数量的可辨认交流";
    const unknown = coverage.coveredUnknownRounds > 0 ? `；另保留 ${coverage.coveredUnknownRounds} 轮来源未知的原文，不计作本人${coverage.unknownRows.length <= 8 ? `（相对轮次 ${coverage.unknownRows.join("、")}）` : ""}` : "";
    return `${coverage.earlierPage ? "较早一页的" : ""}本人交流：请求 ${coverage.requested} 次，找到 ${coverage.matched} 次${unknown}。检查了 ${coverage.inspectedRounds} 轮，${limit}。${!coverage.snapshotEndReached ? "末尾未能取齐；这不是完整的最近范围。" : coverage.openAtSnapshot ? "记录末尾的交流尚未结束。" : ""}${coverage.earlierStopReason ? " " + coverage.earlierStopReason : ""}`;
}

function withAvailableRoles(value: unknown): unknown {
    const status = value as { taskId?: string; request?: ProgressiveRequest; ready?: { source: ProgressiveSource }; next?: { action?: string };
        warnings?: string[]; fullCacheGeneration?: string };
    const projection = normalizeProgressiveProjection(status.request?.messageRoles, status.request?.depth);
    const availableMessageRoles = status.ready?.source ? availableProgressiveRoles(status.ready.source) : undefined;
    const request = status.request;
    const coverage = request?.interactionView === "personal" ? codexPersonalCoverage(status.ready?.source) : undefined;
    const personalNext = coverage && request && status.taskId ? { action: "read_ready", conversationId: request.ownerId, taskId: status.taskId,
        dataChain: "codex", interactionView: "personal", lastRounds: request.initialRounds, messageRoles: availableMessageRoles, depth: projection.depth } : undefined;
    const searchNext = request && status.taskId && (status as ProgressiveToolPreparation).rangeAvailable
        ? searchPageCall(request, status.taskId, availableMessageRoles) : undefined;
    return { ...status, requestedMessageRoles: projection.messageRoles, availableMessageRoles,
        ...(searchNext ? { searchNext } : {}),
        messageRolesVerified: availableMessageRoles !== undefined,
        ...(coverage ? { interactionCoverage: coverage, rangeAvailable: true,
            fullSourceComplete: Boolean(status.fullCacheGeneration), warnings: [...(status.warnings || []), personalCoverageWarning(coverage)] } : {}),
        next: personalNext ?? (status.next?.action === "read_ready" && availableMessageRoles
            ? { ...status.next, messageRoles: availableMessageRoles, depth: projection.depth } : status.next),
        preparedDepth: projection.depth };
}

export async function runProgressiveAction(params: ProgressiveToolParams): Promise<unknown> {
    const ownerId = params.conversationId?.trim();
    if (!ownerId) throw new Error("Progressive operations require conversationId for the caller");
    const personalOption = params.interactionView === "personal";
    if (params.beforeTaskId !== undefined && !["prepare", "read_fast"].includes(params.action)) {
        throw new ToolBusinessError("EARLIER_PAGE_OPTIONS", "向前翻页需要先准备上一段。", "请复制 earlier 里的 read_fast 参数。");
    }
    if (personalOption && !["read_fast", "prepare", "read_ready"].includes(params.action)) {
        throw new ToolBusinessError("CODEX_PERSONAL_VIEW_ONLY", "本人交流视图只用于 Codex 最近范围。", "请用 read_fast 或 prepare 准备，再沿 taskId 用 read_ready 阅读。");
    }
    if (params.action === "prepare" || params.action === "read_fast") {
        if (params.action === "prepare" && (params.startRound !== undefined || params.endRound !== undefined)) throw new Error("prepare按lastRounds与buildOrder准备近期或早期范围；指定绝对startRound/endRound请用read_fast，同样可返回后续缓存准备入口");
        const sources = resolveCorpusSources(params);
        if (sources.length !== 1) throw new Error("prepare/read_fast一次准备一个来源的一个对话，请给具体dataChain");
        const dataChain = sources[0]!;
        assertEarlierOptions(params, dataChain);
        if (params.sourceRevision !== undefined && params.beforeTaskId === undefined) {
            throw new ToolBusinessError("EARLIER_PAGE_OPTIONS", "仅凭版本不能定位要翻的那一页。", "向前翻页请保留 earlier 中的 beforeTaskId，查看搜索命中请用 read_hit。");
        }
        if (personalOption && (dataChain !== "codex" || params.buildOrder === "oldest" || params.startRound !== undefined || params.endRound !== undefined
            || params.rangeRef !== undefined || params.blockId !== undefined || params.progressive === false || params.forceRefresh
            || params.source === "cache" || params.source === "ls" || params.fullFetchCache)) {
            throw new ToolBusinessError("CODEX_PERSONAL_VIEW_ONLY", "本人交流只支持 Codex 本地最近范围。", "请用 lastRounds，不指定固定轮次、块、旧缓存或非渐进读取。");
        }
        if (params.conversationIds && params.conversationIds.length !== 1) throw new Error("Preparation accepts exactly one target conversationIds entry");
        const target = params.conversationIds?.[0] || ownerId;
        const planSearch = dataChain === "antigravity" || dataChain === "codex" && !personalOption ? recentSearch(params) : undefined;
        const request: ProgressiveRequest = {
            ...(params.beforeTaskId ? { before: { taskId: params.beforeTaskId, revision: params.sourceRevision! } } : {}),
            ...(planSearch ? { recentSearch: planSearch } : {}),
            ownerId, conversationId: dataChain === "codex" ? normalizeCodexCorpusConversationId(target) : target.trim(),
            direction: params.buildOrder || "latest", initialRounds: params.lastRounds ?? (personalOption ? 3 : 100),
            ...(personalOption ? { interactionView: "personal" } : {}),
            buildFull: params.beforeTaskId ? false : params.prepareCache ?? !(personalOption && params.action === "read_fast"),
            dataChain, link: params.link || "reference", deadlineMs: params.deadlineMs,
            messageRolesExplicit: params.messageRoles !== undefined,
            ...(params.fullFetchCache ? { fullFetchCache: true, forceRawCacheRebuild: params.forceRawCacheRebuild === true } : {}),
            ...normalizeProgressiveProjection(params.messageRoles, params.depth),
        };
        const started = await startProgressivePreparation(request) as { taskId: string };
        const status = await getProgressiveTaskStatus({ ownerId, taskId: started.taskId,
            waitMs: Math.min(45000, Math.max(0, (params.waitSeconds ?? (params.action === "read_fast" ? 1 : 0)) * 1000)) });
        const available = withAvailableRoles(status) as { rangeAvailable?: boolean; next?: object; searchNext?: object; revision?: string };
        const readySource = (status as { ready?: { source?: ProgressiveSource } }).ready?.source;
        const effectiveRoles = params.messageRoles === undefined && readySource?.conversation?.isChildThread
            ? availableProgressiveRoles(readySource) : request.messageRoles;
        return { ...available, next: available.rangeAvailable ? {
            status: { action: "prepare_status", conversationId: ownerId, dataChain, taskId: started.taskId, waitSeconds: 30,
                afterProgressRevision: available.revision },
            read: { ...available.next, action: "read_ready", conversationId: ownerId, dataChain, taskId: started.taskId, lastRounds: request.initialRounds,
                ...(request.direction === "oldest" ? { buildOrder: "oldest" } : {}), messageRoles: effectiveRoles, depth: request.depth },
            ...(personalOption ? {} : { search: available.searchNext ?? { action: "search_ready", conversationId: ownerId, dataChain, taskId: started.taskId, query: "<word>", messageRoles: effectiveRoles, depth: request.depth } }),
        } : available.next };
    }
    const taskId = params.progressiveTaskId || params.taskId;
    if (!taskId) throw new Error("Use the original progressive taskId");
    const identity = { ownerId, taskId };
    let preparation: ProgressiveToolPreparation | undefined;
    if (params.dataChain !== undefined || params.dataChains !== undefined || (params.chain !== undefined && params.chain !== "auto")) {
        const sources = resolveCorpusSources(params);
        preparation = await getProgressiveTaskStatus({ ...identity, waitMs: 0 }) as ProgressiveToolPreparation;
        if (sources.length !== 1 || sources[0] !== preparation.request.dataChain) throw new Error("请求来源与原渐进taskId不同，请沿用原任务的dataChain");
    }
    if (params.action === "prepare_status") return withAvailableRoles(await getProgressiveTaskStatus({ ...identity, afterRevision: params.afterProgressRevision,
        waitMs: Math.min(45000, Math.max(0, (params.waitSeconds || 0) * 1000)) }));
    if (params.action === "prepare_cancel") return cancelProgressivePreparation(identity);
    if (params.action === "prepare_resume") return resumeProgressivePreparation({ ...identity, deadlineMs: params.deadlineMs });
    preparation ??= await getProgressiveTaskStatus({ ...identity, waitMs: 0 }) as ProgressiveToolPreparation;
    if (preparation.request.interactionView === "personal" && ["search", "search_ready", "extract_ready"].includes(params.action)) {
        throw new ToolBusinessError("CODEX_PERSONAL_VIEW_ONLY", "此任务准备的是本人交流，不能对未筛选的原始轮次检索或提取。",
            "用 read_ready 读本人交流，或用 interactionView=all 新建原样任务。");
    }
    const personal = (params.action === "read_ready" || params.action === "read") && !params.rangeRef && preparation.request.interactionView === "personal";
    if (!params.rangeRef && personalOption && !personal) throw new ToolBusinessError("CODEX_PERSONAL_VIEW_ONLY",
        "原任务不是按本人交流准备的。", "请用 interactionView=personal 新建 Codex read_fast 或 prepare。");
    if (personal && (params.interactionView === "all" || params.buildOrder === "oldest" || params.blockId
        || params.startRound !== undefined || params.endRound !== undefined)) {
        throw new ToolBusinessError("CODEX_PERSONAL_VIEW_ONLY", "此任务准备的是 Codex 最近本人交流。", "原样读取请使用原固定 rangeRef，或用 interactionView=all 新建任务。");
    }
    if (!preparation.rangeAvailable && !params.rangeRef && !(personal && codexPersonalCoverage(preparation.ready?.source))) return withAvailableRoles(preparation);
    const { cache, ready, row } = await openProgressiveTaskCache(identity, params.rangeRef);
    const status = await cache.status();
    const availableMessageRoles = availableProgressiveRoles(status.source);
    const selectedRoles = progressiveReadRoles(params, availableMessageRoles);
    if ((params.depth === "full" || params.extraTypes?.length) && preparation.request.depth !== "full") {
        const selectedBlock = params.blockId ? status.blocks.find(block => block.blockId === params.blockId) : undefined;
        const relativeSelection = row?.kind === "relative" || selectedBlock?.coverage.kind === "relative"
            || (!params.blockId && (params.startRound !== undefined || params.endRound !== undefined)
                && status.completeRanges.some(range => range.kind === "relative"));
        const absoluteStart = relativeSelection ? undefined : row?.kind === "absolute" ? row.round.roundIndex : params.startRound;
        const absoluteEnd = relativeSelection ? undefined : row?.kind === "absolute" ? row.round.roundIndex : params.endRound;
        const next = absoluteStart !== undefined || absoluteEnd !== undefined
            ? { action: "read_fast", conversationId: ownerId, conversationIds: [preparation.request.conversationId],
                dataChain: preparation.request.dataChain, startRound: absoluteStart, endRound: absoluteEnd,
                depth: "full", messageRoles: selectedRoles, extraTypes: params.extraTypes, prepareCache: false }
            : { action: "prepare", conversationId: ownerId, conversationIds: [preparation.request.conversationId],
                dataChain: preparation.request.dataChain, lastRounds: params.lastRounds ?? preparation.request.initialRounds,
                buildOrder: params.buildOrder || preparation.request.direction, depth: "full", messageRoles: selectedRoles, prepareCache: false,
                ...(personal ? { interactionView: "personal" } : {}) };
        return { taskId, status: "needs_preparation", phase: "details-not-prepared", rangeAvailable: true,
            preparedDepth: preparation.request.depth || "normal", requestedDepth: "full",
            detail: "已有正文仍可读取；完整思考和工具详情需要补充准备，请按下一步参数继续。原任务和固定引用保留。",
            ...(relativeSelection ? { requestedSelection: { originalRangeRef: params.rangeRef, blockId: params.blockId,
                startRound: params.startRound, endRound: params.endRound, relativeRound: row?.round.roundIndex,
                detail: "这是原窗口中的相对轮次；补充准备后按新窗口的覆盖信息选择详情，原引用继续指向原正文。" } } : {}),
            next };
    }
    const missingRoles = selectedRoles.filter(role => !availableMessageRoles.includes(role));
    if (missingRoles.length && status.source.host === "codex" && !personal
        && (status.source.conversation?.isChildThread || (!status.source.conversation
            && (selectedRoles.includes("subagent") || availableMessageRoles.includes("subagent"))))) {
        const next = { action: "prepare", conversationId: ownerId, conversationIds: [status.source.conversationId],
            dataChain: "codex", lastRounds: params.lastRounds ?? preparation.request.initialRounds,
            buildOrder: preparation.request.direction, prepareCache: false, messageRoles: selectedRoles, depth: params.depth ?? preparation.request.depth };
        throw new ToolBusinessError("CODEX_CHILD_ROLE_NOT_PREPARED", "原任务未准备所选角色：" + missingRoles.join(", ") + "。",
            "原任务和固定引用仍保留。要按新角色读取，用以下参数另行准备，核对新范围后使用新任务：" + JSON.stringify(next), "not_ready");
    }
    if (missingRoles.length) throw new Error("Requested message roles were not prepared: " + missingRoles.join(", ") + ". Available message roles: " + availableMessageRoles.join(", ")
        + ". Next call: " + JSON.stringify(status.source.conversation?.isChildThread
            ? { action: "read_ready", conversationId: ownerId, taskId, dataChain: status.source.host,
                lastRounds: params.lastRounds ?? 5, messageRoles: availableMessageRoles, depth: preparation.request.depth || "normal" }
            : { action: "prepare", conversationId: ownerId, conversationIds: [status.source.conversationId],
                lastRounds: params.lastRounds ?? (personal ? preparation.request.initialRounds : 5), prepareCache: false, dataChain: status.source.host, messageRoles: selectedRoles, depth: params.depth || "normal",
                ...(personal ? { interactionView: "personal" } : {}) }));
    if (params.action === "locate_ready") {
        if (!params.rangeRef || !row) throw new Error("locate_ready requires a previously returned rangeRef");
        return { taskId, source: status.source, ...logWindowFields(status.source), availableMessageRoles, ref: row.ref, blockId: row.blockId,
            publishedRangeComplete: true, sourceRangeVerified: verifiedSourceRange(status.source),
            requestedRangeComplete: verifiedSourceRange(status.source), warnings: ready.warnings,
            round: row.round.roundIndex, roundNumbering: row.kind, messages: row.messages.map(message => directReplyView(message, selectedRoles)).filter(message => selectedRoles.includes(message.role)) };
    }
    const preferredBlockIds = !params.blockId && !row
        ? ready.preferredBlockIds?.filter(blockId => status.blocks.some(block => block.blockId === blockId)) : undefined;
    const selection: ProgressiveSelection = { blockId: params.blockId, startRound: params.startRound, endRound: params.endRound, direction: "oldest",
        ...(preferredBlockIds?.length ? { blockIds: preferredBlockIds } : {}) };
    if ((params.startRound !== undefined || params.endRound !== undefined) && !params.blockId
        && status.completeRanges.some(range => range.kind === "relative")) {
        throw new Error("Accurate global round numbers are still being prepared; use the returned blockId with local bounds, or rangeRef");
    }
    const page = !status.complete && !row && !params.blockId && params.startRound === undefined && params.endRound === undefined
        && preparation.earlier?.sourceRevision === status.source.revision ? preparation.earlier : undefined;
    if (params.action === "search_ready" || params.action === "search") {
        const result = await cache.search({
            query: params.query, allTerms: params.allTerms, anyTerms: params.anyTerms, excludeTerms: params.excludeTerms,
            expression: params.searchExpression, intersectionScope: params.intersectionScope, sort: params.searchSort,
            caseSensitive: params.caseSensitive, messageRoles: selectedRoles, maxHits: params.maxHits,
        }, selection);
        const sourceRangeVerified = verifiedSourceRange(result.status.source);
        const originRevision = (result.status.source.snapshot as { source?: { revision?: string } })?.source?.revision;
        const cacheRevision = result.status.source.revision;
        const sourceRevision = originRevision;
        const referenceCall = (rangeRef: string) => ({ action: "read_ready", conversationId: ownerId,
            dataChain: preparation!.request.dataChain, taskId, rangeRef, messageRoles: selectedRoles, depth: params.depth || "normal" });
        const search = recentSearch(params);
        const earlier = page && search ? { ...page, ...search, messageRoles: [...selectedRoles] } : undefined;
        const window = logWindowFields(result.status.source);
        const incomplete = !result.status.complete || !sourceRangeVerified;
        return { taskId, phase: ready.phase, availableMessageRoles, ...result, status: selectedProgressiveStatus(result.status, selection.blockIds),
            ...window, ...(earlier ? { earlier, ...(!result.totalHits ? { next: earlier } : {}) } : {}),
            fullSourceComplete: result.status.complete,
            ...(incomplete ? { searchScopeNote: result.totalHits > 0
                ? "只检索了本页已准备的范围；跨页的组合词和排除条件未在全篇核实。"
                : "本页已准备的范围没有匹配，不能据此判断整段对话都没有。" } : {}),
            cacheRevision, originRevision,
            match: result.match ? { ...result.match, sourceRevision,
                snippets: result.match.snippets.map(snippet => ({ ...snippet, sourceRevision })) } : null,
            hits: result.hits.map(hit => ({ ...hit, next: referenceCall(hit.ref) })),
            publishedRangeComplete: result.requestedRangeComplete, sourceRangeVerified,
            requestedRangeComplete: result.requestedRangeComplete && sourceRangeVerified,
            provisional: result.provisional || !sourceRangeVerified, warnings: ready.warnings };
    }
    if (params.lastRounds !== undefined && (params.startRound !== undefined || params.endRound !== undefined)) throw new Error("lastRounds and explicit round bounds are mutually exclusive");
    let result: ProgressiveReadResult;
    let interactionCoverage: CodexPersonalCoverage | undefined;
    if (row) result = { rows: [row], rounds: [row.round], messages: row.messages, status, requestedRangeComplete: true };
    else if (personal) {
        const prepared = codexPersonalCoverage(status.source);
        if (!prepared) throw new Error("本人交流的范围尚未就绪；请沿用原 taskId 查询 prepare_status");
        const amount = params.lastRounds ?? preparation.request.initialRounds;
        if (!Number.isSafeInteger(amount) || amount < 1 || amount > 100000) throw new Error("lastRounds must be a positive bounded integer");
        if (amount > prepared.requested) return { taskId, status: "needs_preparation", rangeAvailable: true,
            requestedRangeComplete: false, detail: "原任务准备的本人交流次数更少；需要扩大范围时按下一步重新准备，原范围仍可读。",
            next: { action: "prepare", conversationId: ownerId, conversationIds: [preparation.request.conversationId], dataChain: "codex",
                ...(preparation.request.before ? { beforeTaskId: preparation.request.before.taskId,
                    sourceRevision: preparation.request.before.revision, link: preparation.request.link } : {}),
                interactionView: "personal", lastRounds: amount, messageRoles: selectedRoles, depth: preparation.request.depth || "normal", prepareCache: false } };
        const firstRow = prepared.personalRows.at(-amount) ?? 1;
        const personalRows = prepared.personalRows.filter(index => index >= firstRow);
        const unknownRows = prepared.unknownRows.filter(index => index >= firstRow);
        interactionCoverage = { ...prepared, requested: amount, matched: personalRows.length, coveredUnknownRounds: unknownRows.length, personalRows, unknownRows };
        const count = status.relativeReadyRounds - firstRow + 1;
        const reads = count > 0 ? await cache.readLatest({ ...selection, direction: "latest",
            ...(selection.blockIds ? { blockIds: [...selection.blockIds].reverse() } : {}) }, count) : undefined;
        const rows = reads?.rows.slice().reverse().map(projectCodexPersonalRow) ?? [];
        result = { rows, rounds: rows.map(item => item.round), messages: rows.flatMap(item => item.messages), status,
            requestedRangeComplete: personalRows.length >= amount && unknownRows.length === 0 && prepared.snapshotEndReached };
    }
    else if (params.lastRounds !== undefined || (params.startRound === undefined && params.endRound === undefined)) {
        const amount = params.lastRounds ?? preparation.request.initialRounds;
        if (!Number.isSafeInteger(amount) || amount < 1 || amount > 100000) throw new Error("lastRounds must be a positive bounded integer");
        if ((params.buildOrder || preparation.request.direction) === "oldest") {
            let initialBlocks = status.blocks.filter(block => selection.blockId ? block.blockId === selection.blockId
                : !ready.preferredBlockIds?.length || ready.preferredBlockIds.includes(block.blockId));
            if (!initialBlocks.length && !selection.blockId) initialBlocks = status.blocks.filter(block => block.coverage.kind === "absolute");
            if (!initialBlocks.length) throw new Error("The initial oldest range is unavailable in this cache generation; use its original rangeRef");
            const startRound = Math.min(...initialBlocks.map(block => block.coverage.startRound));
            const earliest = await cache.read({ ...selection, blockIds: initialBlocks.map(block => block.blockId),
                startRound, endRound: startRound + amount - 1, direction: "oldest" });
            const expectedRounds = status.complete && status.source.totalRounds !== undefined
                ? Math.min(amount, Math.max(0, status.source.totalRounds - startRound + 1)) : amount;
            result = { ...earliest, requestedRangeComplete: earliest.rows.length === expectedRounds };
        } else {
            const latest = await cache.readLatest({ ...selection, direction: "latest",
                ...(selection.blockIds ? { blockIds: [...selection.blockIds].reverse() } : {}) }, amount);
            const rows = latest.rows.slice().reverse();
            const reachedStart = !params.blockId && ready.requestedRangeComplete && rows.length === status.relativeReadyRounds
                && logWindowFields(status.source).logWindow?.earlierUnavailableReason === "at_start";
            result = { ...latest, rows, rounds: rows.map(item => item.round), messages: rows.flatMap(item => item.messages),
                requestedRangeComplete: latest.requestedRangeComplete || latest.status.complete || reachedStart
                    || (Boolean(preparation.request.before) && !params.blockId && ready.requestedRangeComplete && rows[0]?.kind === "absolute" && rows[0]?.round.roundIndex === 1) };
        }
    } else result = await cache.read(selection);
    result = { ...result, status: selectedProgressiveStatus(result.status, selection.blockIds) };
    const { messages, rounds } = formatProgressiveReadRows(result, personal ? { ...params, interactionView: "personal" } : params, selectedRoles);
    const sourceRangeVerified = verifiedSourceRange(result.status.source);
    const incompleteLegacyView = result.status.source.host === "codex" && !result.status.source.conversation && !personal
        && selectedRoles.includes("assistant") && !messages.length && result.rows.some(item => item.round.aiResponses.length > 0);
    let conversation = result.status.source.conversation;
    if (result.status.source.host === "codex" && !conversation?.title) {
        const thread = await getCodexThreadMetadataByIdAsync(result.status.source.conversationId).catch(() => null);
        if (thread) conversation = { ...conversation, id: thread.id, source: "codex", title: thread.title || thread.id,
            workspace: conversation?.workspace || thread.cwd || "" };
    }
    return {
        taskId, phase: ready.phase, requestedRangeComplete: result.requestedRangeComplete && sourceRangeVerified,
        ...logWindowFields(result.status.source),
        ...(page && (params.lastRounds ?? preparation.request.initialRounds) >= preparation.request.initialRounds
            ? { earlier: page } : {}),
        publishedRangeComplete: result.requestedRangeComplete, sourceRangeVerified,
        fullSourceComplete: personal ? Boolean(ready.fullCacheGeneration) : result.status.complete, coverage: result.status.completeRanges,
        source: result.status.source, ...(conversation ? { conversation } : {}), availableMessageRoles,
        rounds,
        messages, ...(params.action === "extract_ready" ? { text: messages.map(message => "[" + message.role + "] " + message.text).join("\n\n") } : {}),
        ...(interactionCoverage ? { interactionCoverage } : {}),
        warnings: interactionCoverage ? [...ready.warnings, personalCoverageWarning(interactionCoverage)] : incompleteLegacyView
            ? [...ready.warnings, "旧任务未保存可供此角色展示的消息。要读子代理答复，请对原目标重新调用 read_fast，指定 messageRoles=[\"assistant\"]，再用新任务核对范围；旧引用不变。"]
            : ready.warnings,
    };
}

