import { randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { AgentFault, canonicalJson } from '../protocol.js';
import type { JsonObject, JsonValue } from '../protocol.js';
import type { ExecutorContext } from '../runtime.js';
import type { ExecutionPlan } from '../execution.js';
import type { StateMutationPort, StateMutationScope, StorePort, StoreRecord, StoreTransition, TransitionExpected } from '../storage/port.js';
import type { ProviderDispatcher } from '../providers/dispatch.js';
import type { createProviderServices } from '../providers/services.js';
import { defaultOutputBudget, requireModelContextWindow, resolveRuntimeOutputBudget } from '../models/catalog.js';
import type { ExecutionLookup } from '../models/execution-catalog.js';
import type { NativeSendView, NormalizedResponse, ProviderAttempt, ProviderProfile, RequestSnapshot } from '../providers/types.js';
import { ProviderFault } from '../providers/types.js';
import type { UpperBound } from '../accounting/budget-ledger.js';
import type { PersistedProviderAttempt } from '../storage/provider-journal.js';
import { StoreCompactionPort } from '../storage/context-port.js';
import { modelStepPairing } from '../storage/model-step-pairing.js';
import { assertContextDispatchFence, contextCandidateKey, contextContent, contextRootBudgetId, contextRunKey, contextStateKey, ContextTransactions, nextContextRecord } from '../storage/context-transactions.js';
import type { ContextCandidateData, ContextStateData } from '../storage/context-transactions.js';
import { ContextService, appendPlainUser, injectSummaryText } from './service.js';
import { createToolDeliveryStore } from './tool-delivery.js';
import { renderTaskPlanSnapshot, taskPlanReadyForTakeover } from './task-plan.js';
import type { TaskPlanSnapshot } from './task-plan.js';
import type { ContextExecutionViewInput, ContextExecutionViewResolver, ContextPrepareView } from './service.js';
import type { ChunkDigest, CompactionCandidate, CompressionModelPort, CompressionModelSelection, CompressionRequest, CompressionResult, ContextPolicy, ContextSourcePort,
    ContextCapture, ConversationContextLimits, ExecutionLease, FrozenCompressionConfig, MaintenanceCallbacks, UnknownContextCleanupInput } from './contracts.js';
import type { ContextExecutionCleanup } from './bpc.js';
import { computeConversationContextLimits, totalContextTokens } from './budget.js';
import { derivedContextId, freezeCompressionConfig, hashBytes, hashContext } from './config.js';
import { checkAbort, contextFailure, ContextFault } from './errors.js';
import { ArtifactProjectionCache, createArtifactHistorySourcePort, readHistoryArtifact } from './artifact-source.js';
import { createContextServerControls } from './server-controls.js';
import { factsOnlyCompressionResult, validateCompressionResult } from './compaction.js';
import { awaitingTruncationSettlement } from './compaction-drain.js';
import type { ContextPreparedMeasurement, ContextServerCompactInput, ContextServerCompactResult, ContextServerControlInput, ContextServerControlResult, ContextServerStatus, ContextServerStatusInput } from './server-controls.js';
import { createContextMaintenanceCallbacks } from './maintenance-budget.js';
import { createHistoricalToolResultResolver } from './history-tool-outcomes.js';
import { automaticRootOutputCeiling, checkCompressionThinking, compressionDefaults } from './compression-defaults.js';
import { resolveLayeredModelSelection } from './model-selection.js';
import type { CompactionInterval } from './compaction-timing.js';
import { ObservedInput } from './observed-input.js';
import { replayIdentities, ReplayReadCache } from './replay-read.js';
import type { CommittedInput } from './observed-input.js';
import type { ContextExecutionViewOverrides } from './service.js';
import type { ContextMaintenanceBudgetOptions } from './maintenance-budget.js';

export type ContextProviderServices = ReturnType<typeof createProviderServices>;
export interface ContextProviderJournal { readAttempt(attemptId: string): Promise<PersistedProviderAttempt | undefined> }

interface DispatchLink extends Record<string, unknown> {
    kind: 'context_dispatch';
    requestHash: string;
    contentId: string;
    attemptId: string;
    providerAttemptId: string | null;
    providerAttemptIds?: string[];
    state: 'prepared' | 'committed' | 'notAccepted' | 'unknown';
}

interface DispatchMaterial { snapshot: RequestSnapshot; upperBound: UpperBound }
type CommittedDispatchReceipt = PersistedProviderAttempt & { response: NormalizedResponse };
const MAX_COMPRESSION_DISPATCH_ATTEMPTS = 3;
interface PricingCompatibilityRecord extends Record<string, unknown> {
    candidateId: string; runId: string; runEpoch: number; rootBudgetId: string; historyEpoch: number; compressionGeneration: string;
    semanticModelFingerprint: string; previousCapabilityVersion: string; currentCapabilityVersion: string;
    previousEntry: JsonObject; capabilityWithoutPricingHash: string; priceEvidenceHash: string; priceVersion: string;
}
const pricingCompatibilityKey = (conversationId: string, candidateId: string) => ({ conversationId, kind: 'step' as const, id: `context:pricing-compatibility:${candidateId}` });
function withoutPricing(entry: object): Record<string, unknown> {
    const { pricing: _pricing, ...capability } = entry as Record<string, unknown>;
    return capability;
}
interface ContextControlWrite { capture: ContextCapture; configFingerprint: string | null; rebindOwnedWrites?: boolean }

export interface CompressionSelection {
    profileId?: string;
    modelId: string;
    parameters?: JsonObject;
    maxOutputTokens?: number;
    routeId?: string | null;
}

export interface ContextServerAdapterOptions {
    store: StorePort;
    provider: ContextProviderServices;
    dispatcher: Pick<ProviderDispatcher, 'execute' | 'lookup'>;
    journal: ContextProviderJournal;
    maintenance?: MaintenanceCallbacks;
    maintenanceBudget?: ContextMaintenanceBudgetOptions;
    policy?: Partial<ContextPolicy>;
    rules?: string;
    resolveSelection?: (context: ExecutorContext, plan: ExecutionPlan) => Promise<{
        global?: CompressionSelection | null; conversation?: CompressionSelection | null;
        policy?: Partial<ContextPolicy>; revision?: number; rules?: string;
    }>;
    resolveView?: ContextExecutionViewResolver;
    resolveRecoveryExecution?(candidate: CompactionCandidate, execution: ExecutionLease): Promise<{ context: ExecutorContext; plan: ExecutionPlan; tools: import('../providers/types.js').FunctionTool[] }>;
    sourceForConversation?: (conversationId: string) => ContextSourcePort;
    authorizeControlWrite?: (conversationId: string) => Promise<TransitionExpected | void>;
    now?: () => number;
    maxCachedConversations?: number;
    maxSourceCacheBytes?: number;
    readTaskPlan?: (context: ExecutorContext, plan: ExecutionPlan) => Promise<TaskPlanSnapshot | null>;
}

export interface ContextServerBinding {
    config: FrozenCompressionConfig;
    execution: ExecutionLease;
    limits: ConversationContextLimits;
    stepSeq: number;
}

export interface ContextServerAdapter {
    service: ContextService;
    prepareView: ContextPrepareView;
    bind(context: ExecutorContext, plan: ExecutionPlan): Promise<ContextServerBinding>;
    postStep(context: ExecutorContext, plan: ExecutionPlan, input?: ContextExecutionViewInput): ReturnType<ContextService['postStep']>;
    finishExecution(context: ExecutorContext, drainMode?: 'normal' | 'fail_fast_soft_drain'): Promise<ContextExecutionCleanup>;
    takeCompactionIntervals(conversationId: string, runId: string, runEpoch: number): CompactionInterval[];
    getCompactionProgress(conversationId: string): { candidateId: string; runId: string; runEpoch: number; reason: string;
        state: string; startedAt: string; completedChunks: number; inFlight: boolean; stopNewChunks: boolean } | null;
    reconcileCleanup(input: { conversationId: string; runId: string }): Promise<boolean>;
    confirmUnknownCleanup(input: UnknownContextCleanupInput): Promise<boolean>;
    status(input: ContextServerStatusInput): Promise<ContextServerStatus>;
    compact(input: ContextServerCompactInput): Promise<ContextServerCompactResult>;
    cancelCompaction(input: ContextServerControlInput): Promise<ContextServerControlResult>;
    restartCompaction(input: ContextServerControlInput): Promise<ContextServerControlResult>;
    recoverCompaction(input: ContextServerControlInput & { candidateId: string }): Promise<ContextServerControlResult>;
    readPreparedEstimate(input: { conversationId: string; view: NativeSendView; modelId: string }): ContextPreparedMeasurement | null;
    recordCommittedInput(input: CommittedInput): void;
    releaseConversation(conversationId: string): boolean;
    cacheSnapshot(): { sourcePorts: number; sourceBytes: number; indexConversations: number; indexItems: number };
    compactionPort: StoreCompactionPort;
    compressionModel: ProviderCompressionModelPort;
    preserveToolResult: ReturnType<typeof createToolDeliveryStore>['preserve'];
}

function dispatchKey(request: CompressionRequest) {
    return { conversationId: request.execution.conversationId, kind: 'step' as const, id: `context:dispatch:${request.attemptId}` };
}

function requestIdentity(request: CompressionRequest): string {
    return hashContext({ attemptId: request.attemptId, actionId: request.actionId, stepId: request.stepId,
        execution: request.execution, chunkId: request.chunk.chunkId, inputBodyHash: request.inputBodyHash,
        modelFingerprint: request.snapshot.effectiveModelFingerprint, compressionGeneration: request.snapshot.compressionGeneration,
        ...(request.validationRepair ? { validationRepair: request.validationRepair } : {}) });
}

export const COMPRESSION_INSTRUCTIONS = [
    'Create durable working memory. Return exactly one JSON object in the shape below. No tools or Markdown fences.',
    'Keep the current user goal, constraints, decisions and reasons, exact identifiers, numbers, units, formulas, file/artifact locations, results, failures and unfinished work needed later.',
    'Separate corrections, rejected proposals and superseded values from the current decision. Keep why it changed. Never report a plan, test fixture result, unverified claim or failed action as real success.',
    'A sourceRoundOutcome ends a local round, not the user goal. Preserve its actual failure/cancellation and pending requirements.',
    'Keep a new unanswered request pending without a matching receipt. A successful write confirms that write, not validation or permission to start reserved future work. If only a report is due, do not repeat the action.',
    'Keep tool inputs, outputs, effects and uncertainty. A missing test report does not prove a test never ran. Preserve source itemId/blockId and retrieval anchors for media, signatures and raw tool records. Never invent contents.',
    'The title and skeleton must each be accurate alone. Use observed status, not a requested URL, test goal or filename. Partial reads leave unseen behavior unverified. A stale file cannot undo a correction.',
    'Keep in the skeleton the literal decision condition (field, operator, value), all joint prerequisites and their order. A candidate is not permission. Separate missing from invalid and IDs from grouping keys.',
    'Name the changed field: fixed input vs derived result; keep earlier and corrected values. Pair baseline, retest and corrected result with scope, denominator, counted unit and source. One failed check may span events. Keep exact lists; omit unconfirmed counts.',
    'The main model exclusively owns Task.md, Plan.md and task completion states. Omit resolutions. Never create, edit or resolve a compression-owned task list, even without workspace files or a plan.',
    'Existing requirement records are read-only. The host preserves them until workspace files take over display. taskPlanManaged affects display only. Keep user constraints and their sources.',
    'Compress only targets. References and priorGuidance explain the delta, not new facts. When folding, retain active obligations, anchors and relationships.',
    'Use useful-history feedback for relevance. Retain useful facts and unresolved obligations even without hits. Follow the supplied rules and budget.',
    'If present, requestBudget.summaryBudget is the remaining TOTAL encoded summary allowance after originals, current input, rules and tools. Share it across all active summaries, folds, titles, anchors and verbatim unresolved obligations, not per chunk.',
    'In both body and skeleton preserve the concrete facts: active decision, constraints, unresolved work and lookup anchors. Each must stand alone. Cut background first.',
    'Write the skeleton in short, complete sentences. Name failed actions and when, from the observer’s side; do not infer what the other side did. Include exact replacement path or value, verified scope and next concrete action. Disproved guesses are not decisions.',
    'In both fields preserve prohibitions as prohibitions, with scope. “not observed” does not mean “did not happen”. Use an exact quote if uncertain.',
    'Consolidate identical reads. Retain version, range and edits since; an old read cannot prove the current file version. Keep locations, not a read inventory.',
].join('\n');

function digestShape(payload: { semanticTail?: { continuesPreviousRequired?: boolean } | null } | null): string {
    const fields = '"skeleton":"...","body":"...","title":"..."';
    if (!payload) return `Fold these summaries. Return only {${fields}} with their facts and retrieval anchors.`;
    if (!payload.semanticTail) return `Return {${fields},"unresolved":[]} for the targets.`;
    const combined = `{"continuesPrevious":true,${fields},"unresolved":[]}`;
    const choice = payload.semanticTail.continuesPreviousRequired
        ? `Same round: merge semanticTail and targets into one digest. Return ${combined}.`
        : `Choose one: if the targets continue semanticTail, merge both into ${combined}. Otherwise return {"continuesPrevious":false,"reorganizedTail":{${fields}},${fields},"unresolved":[]} with the updated old segment in reorganizedTail and the new segment at top level.`;
    return `This request HAS a semanticTail. Start the JSON with the required top-level boolean "continuesPrevious". ${choice} Preserve facts and retrieval identifiers from BOTH parts. Earlier segments are immutable.`;
}

export function compressionRequestView(protocol: NativeSendView['protocol'], request: CompressionRequest): NativeSendView {
    const payload = request.reason === 'fold' ? null : JSON.parse(request.chunk.body);
    const requiredOutput = digestShape(payload);
    const size = request.chunk.digestByteLimit ?? payload?.digestBudget?.maxUtf8Bytes;
    const budgetTarget = typeof size === 'number' && Number.isSafeInteger(size) && size > 0
        ? Math.max(1, Math.min(2400, Math.floor(size / 6))) : 2400;
    const sourceChars = !payload?.semanticTail && Array.isArray(payload?.targets)
        ? payload.targets.reduce((sum: number, part: { text?: unknown }) => sum + (typeof part?.text === 'string' ? part.text.length : 0), 0) : 0;
    const target = sourceChars ? Math.min(budgetTarget, Math.max(720, sourceChars)) : budgetTarget;
    const instructions = [
        COMPRESSION_INSTRUCTIONS,
        ...(Array.isArray(payload?.targets) && payload.targets.some((part: { sameContentAs?: unknown }) => part?.sameContentAs)
            ? ['sameContentAs reuses only result.data.content from a full read earlier in these targets. Cite the relevant evidence once; unchanged reads are not new changes.'] : []),
        'In both fields bind each affected object to its own result: allowed scope, actual action, what is unverified. State pending status beside its identifier. Keep restrictions local to their source. Do not add duties, infer prohibitions from silence or treat session settings as source facts.',
        ...(payload?.sealedPredecessor ? ['The preceding segment is already stored verbatim. Use sealedPredecessor only for orientation. Summarize the current targets independently, including any corrections. Do not repeat or rewrite the prior segment.'] : []),
        `Rewrite, do not append. Aim for at most ${target} characters across all fields. Use about one third for the skeleton; give details in the body.`,
        'In the skeleton alone keep a chronological evidence trail: one short clause per distinct stage, even before a correction. Label the numerator and denominator of each explicit ratio; separate the event count. Include ALL conditions, input vs result, prohibitions and next work. Do not repeat raw records.',
        'Use plain prose inside strings. Describe command results by key values and exit codes instead of copying logs, JSON objects or source code. Escape double quotes, backslashes and line breaks in JSON strings.',
        ...(payload ? ['Keep pending facts in prose only. The unresolved field must be an empty array.'] : []),
        `Required output for THIS request (overrides generic field lists in the input): ${requiredOutput}`,
    ].join('\n');
    const view = appendPlainUser(injectSummaryText({ protocol }, instructions), request.chunk.body);
    if (!request.validationRepair) return view;
    return appendPlainUser(view, canonicalJson({ validationRepair: {
        previousAttemptId: request.validationRepair.previousAttemptId, validationError: request.validationRepair.validationError,
        instructions: 'Correct the invalid response for the same frozen targets. Do not omit required fields. Preserve facts and retrieval identifiers.',
        previousResponse: request.validationRepair.previousResponse, requiredOutput,
    } }));
}

function decodeDigest(text: string): Record<string, unknown> {
    try { return JSON.parse(text); }
    catch (error) {
        if (!(error instanceof SyntaxError) || !/[\r\n\t]/.test(text)) throw error;
        let quoted = false;
        let start = 0;
        let normalized = '';
        for (let index = 0; index < text.length; index++) {
            const character = text[index];
            if (quoted && character === '\\') index++;
            else if (character === '"') quoted = !quoted;
            else if (quoted && (character === '\r' || character === '\n' || character === '\t')) {
                normalized += text.slice(start, index) + JSON.stringify(character).slice(1, -1);
                start = index + 1;
            }
        }
        if (!start) throw error;
        return JSON.parse(normalized + text.slice(start));
    }
}

function parseDigest(request: CompressionRequest, response: NormalizedResponse): { digest: CompressionResult['digest']; valid: boolean;
    validationError?: string; repairable?: boolean; omittedReferenceRequirements?: Array<CompressionRequest['chunk']['sourceSpans'][number]>;
    normalizedRequirementSources?: Array<{ itemId: string; blockId: string; providedStartByte: number; startByte: number; endByte: number }> } {
    const text = response.blocks.filter(block => block.type === 'text' && !block.thought).map(block => block.text ?? '').join('\n').trim();
    let parsingResponse = true;
    try {
        const cleaned = text.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
        const value = decodeDigest(cleaned);
        parsingResponse = false;
        if (!value || typeof value.body !== 'string' || typeof value.skeleton !== 'string' || typeof value.title !== 'string'
            || (request.reason !== 'fold' && !Array.isArray(value.unresolved))
            || !value.body.trim() || !value.skeleton.trim() || !value.title.trim()) throw new Error('digest shape');
        if (request.reason === 'fold') return { digest: { body: value.body, skeleton: value.skeleton,
            title: value.title, unresolved: [] }, valid: true };
        const payloadValue = JSON.parse(request.chunk.body) as { semanticTail?: { continuesPreviousRequired?: boolean } | null };
        const semantic: Partial<CompressionResult['digest']> = {};
        if (payloadValue.semanticTail) {
            if (payloadValue.semanticTail.continuesPreviousRequired === true && value.continuesPrevious === undefined) value.continuesPrevious = true;
            if (typeof value.continuesPrevious !== 'boolean'
                || payloadValue.semanticTail.continuesPreviousRequired && !value.continuesPrevious) throw new Error('semantic tail continuation');
            semantic.continuesPrevious = value.continuesPrevious;
            if (!value.continuesPrevious) {
                const tail = value.reorganizedTail as Record<string, unknown> | undefined;
                if (!tail || typeof tail.body !== 'string' || !tail.body.trim() || typeof tail.skeleton !== 'string'
                    || !tail.skeleton.trim() || typeof tail.title !== 'string' || !tail.title.trim()) throw new Error('semantic tail reorganization');
                semantic.reorganizedTail = { body: tail.body, skeleton: tail.skeleton, title: tail.title };
            }
        }
        return { digest: { body: value.body, skeleton: value.skeleton,
            title: value.title, unresolved: [], ...semantic }, valid: true };
    } catch (error) { return { digest: { body: text, skeleton: '', title: '', unresolved: [] }, valid: false,
        repairable: (parsingResponse && error instanceof SyntaxError) || (error instanceof Error && ['digest shape',
            'semantic tail continuation', 'semantic tail reorganization'].includes(error.message)),
        validationError: error instanceof Error ? error.message : 'digest validation failed' }; }
}

export function hasKnownDigestFailure(candidate: CompactionCandidate, runKind: unknown): boolean {
    return runKind === 'maintenance' && candidate.state === 'failed' && !candidate.pendingRequest
        && candidate.error?.code === 'CONTEXT_SOURCE_GAP' && candidate.error.details?.knownInvalidDigest === true
        && candidate.error.mayHaveStarted === false;
}

export class ProviderCompressionModelPort implements CompressionModelPort {
    private readonly active = new Map<string, { abort: AbortController; completion: Promise<CompressionResult> }>();
    private readonly now: () => number;

    constructor(private readonly options: Pick<ContextServerAdapterOptions, 'store' | 'provider' | 'dispatcher' | 'journal' | 'now'>) {
        this.now = options.now ?? Date.now;
    }

    private result(request: CompressionRequest, response: NormalizedResponse, snapshot: RequestSnapshot, committed = false): CompressionResult {
        const parsed = parseDigest(request, response);
        const terminalText = committed && response.complete && response.toolCalls.length === 0
            && response.problems.length === 0 && !response.blocks.some(block => block.type === 'refusal');
        const completed = terminalText && response.stop.kind === 'completed';
        return { attemptId: response.attemptId, requestAttemptId: request.attemptId, inputBodyHash: request.chunk.inputBodyHash,
            modelFingerprint: request.snapshot.effectiveModelFingerprint,
            complete: parsed.valid && response.complete && response.stop.kind === 'completed' && response.toolCalls.length === 0 && response.problems.length === 0,
            digest: parsed.digest, coverage: request.chunk.sourceSpans.map(span => ({ span,
                status: span.purpose === 'nativeAnchor' ? 'anchorOnly' as const : 'complete' as const, gaps: [] })),
            usage: JSON.parse(canonicalJson({ providerAttemptId: response.attemptId, requestAttemptId: request.attemptId,
                providerResponseId: response.providerResponseId, bodyHash: snapshot.bodyHash, reason: request.reason, usage: response.usage,
                digestValidation: parsed.validationError ?? 'valid', providerCommitted: committed, providerComplete: response.complete, providerStop: response.stop.kind,
                providerOutputTruncated: terminalText && response.stop.kind === 'truncated',
                validationRepairEligible: completed && !parsed.valid && parsed.repairable === true && parsed.digest.body.trim().length > 0,
                omittedReferenceRequirements: parsed.omittedReferenceRequirements ?? [],
                normalizedRequirementSources: parsed.normalizedRequirementSources ?? [] })) as JsonValue };
    }

    private async committedResult(request: CompressionRequest, response: NormalizedResponse, snapshot: RequestSnapshot): Promise<CompressionResult> {
        const result = this.result(request, response, snapshot, true);
        const usage = result.usage;
        if (!usage || typeof usage !== 'object' || Array.isArray(usage) || usage.providerOutputTruncated !== true) return result;
        const providerSettlementConfirmed = await this.options.provider.ledger.read(request.execution.rootBudgetId)
            .then(view => view.reservations.some(reservation =>
                reservation.attemptId === response.attemptId && reservation.actionId === request.actionId
                && reservation.rootBudgetId === request.execution.rootBudgetId
                && (reservation.snapshotHash === undefined || reservation.snapshotHash === snapshot.snapshotHash)
                && reservation.state === 'settled' && !reservation.amountUnknown && reservation.heldMicros === 0), () => false);
        return { ...result, usage: { ...usage, providerSettlementConfirmed } };
    }

    private async link(request: CompressionRequest): Promise<StoreRecord<DispatchLink> | undefined> {
        const record = await this.options.store.getRecord<DispatchLink>(dispatchKey(request));
        if (record && (record.value.attemptId !== request.attemptId || record.value.requestHash !== requestIdentity(request))) {
            throw new ContextFault('USAGE_MISMATCH', '压缩尝试与原持久请求身份冲突', { attemptId: request.attemptId }, true);
        }
        return record;
    }

    private async updateLink(previous: StoreRecord<DispatchLink>, patch: Partial<DispatchLink>): Promise<StoreRecord<DispatchLink>> {
        const record = nextContextRecord(previous.key, previous, { ...previous.value, ...patch });
        await this.options.store.commitTransition({ expected: [{ key: previous.key, revision: previous.revision }], records: [record] });
        return record;
    }

    private verifyAttemptBinding(attempt: ProviderAttempt, providerAttemptId: string, snapshot: RequestSnapshot, requestAttemptId: string): void {
        if (attempt.attemptId !== providerAttemptId || attempt.rootBudgetId !== snapshot.rootBudgetId
            || hashContext(attempt.snapshot) !== hashContext(snapshot) || hashBytes(snapshot.body) !== snapshot.bodyHash) {
            throw new ContextFault('USAGE_MISMATCH', 'Provider尝试不属于原压缩请求的冻结快照',
                { attemptId: requestAttemptId, providerAttemptId }, true);
        }
    }

    async readMaintenanceReceipt(conversationId: string, attemptId: string): Promise<CommittedDispatchReceipt | undefined> {
        const link = await this.options.store.getRecord<DispatchLink>({ conversationId, kind: 'step', id: `context:dispatch:${attemptId}` });
        if (link?.value.kind !== 'context_dispatch' || link.value.attemptId !== attemptId) return undefined;
        const material = await this.options.store.readContent(conversationId, link.value.contentId) as unknown as DispatchMaterial | undefined;
        if (!material?.snapshot) return undefined;
        return (await this.readDispatchReceipts(link.value, material.snapshot)).committed;
    }

    private async readDispatchReceipts(link: DispatchLink, snapshot: RequestSnapshot, allowUnreserved = false): Promise<{
        committed?: CommittedDispatchReceipt; allRejected: boolean;
    }> {
        const chain = link.providerAttemptIds;
        const pointer = link.providerAttemptId;
        const invalidId = (id: unknown) => typeof id !== 'string' || !id.trim();
        if (chain === undefined ? invalidId(pointer) : !Array.isArray(chain) || chain.length > MAX_COMPRESSION_DISPATCH_ATTEMPTS
            || chain.some(invalidId) || new Set(chain).size !== chain.length
            || (chain.length ? chain[0] !== link.attemptId || !pointer || !chain.includes(pointer)
                || (link.state !== 'committed' && chain.at(-1) !== pointer) : pointer !== null)) {
            throw new ContextFault('USAGE_MISMATCH', '压缩派发的实际尝试链无效', { attemptId: link.attemptId }, true);
        }
        const ids = chain?.length ? chain : [pointer ?? link.attemptId];
        let committed: CommittedDispatchReceipt | undefined;
        let allRejected = true;
        for (const providerAttemptId of ids) {
            const saved = await this.options.journal.readAttempt(providerAttemptId);
            if (!saved) {
                if (chain?.length || !(allowUnreserved || link.state === 'notAccepted')) allRejected = false;
                continue;
            }
            this.verifyAttemptBinding(saved.attempt, providerAttemptId, snapshot, link.attemptId);
            if (saved.state !== 'rejected') allRejected = false;
            if (saved.state !== 'committed' || !saved.response || saved.lateResponse) continue;
            if (saved.response.attemptId !== providerAttemptId || committed
                || (link.state === 'committed' && pointer !== providerAttemptId)) {
                throw new ContextFault('USAGE_MISMATCH', '压缩派发的已提交回执与实际尝试不一致',
                    { attemptId: link.attemptId, providerAttemptId }, true);
            }
            committed = { ...saved, response: saved.response };
        }
        return { committed, allRejected };
    }

    async generate(request: CompressionRequest, signal: AbortSignal, stopNewRequests?: AbortSignal): Promise<CompressionResult> {
        checkAbort(signal);
        if (await this.link(request)) {
            const known = await this.lookup(request);
            if (known.status === 'found') return known.result;
            throw new ContextFault('ATTEMPT_UNKNOWN', '压缩尝试已有持久意图，先恢复原请求', { attemptId: request.attemptId }, known.status !== 'notAccepted');
        }
        const abort = new AbortController();
        const onAbort = () => abort.abort(signal.reason);
        signal.addEventListener('abort', onAbort, { once: true });
        const completion = this.dispatch(request, abort.signal, stopNewRequests).finally(() => {
            signal.removeEventListener('abort', onAbort);
            this.active.delete(request.attemptId);
        });
        this.active.set(request.attemptId, { abort, completion });
        return completion;
    }

    private async dispatch(request: CompressionRequest, signal: AbortSignal, stopNewRequests?: AbortSignal): Promise<CompressionResult> {
        checkAbort(stopNewRequests);
        const selection = request.model;
        const profileId = selection.profileId ?? selection.provider;
        const profile = await this.options.provider.profiles.get(profileId);
        if (!profile || profile.revision !== selection.profileRevision || profile.credentialRef !== selection.credentialRef
            || profile.credentialGeneration !== selection.credentialGeneration || profile.protocol !== selection.protocol
            || hashContext(profile.routePolicy) !== hashContext(selection.routing)) throw new ContextFault('MODEL_STALE', '压缩模型配置或凭据代次已改变');
        const adapter = this.options.provider.adapterFor(profile.protocol);
        if (adapter.version !== selection.adapterVersion || adapter.endpoint(profile, selection.model) !== selection.endpoint) {
            throw new ContextFault('MODEL_STALE', '压缩适配器或发送端点已改变');
        }
        const compatibility = await this.options.store.getRecord<PricingCompatibilityRecord>(pricingCompatibilityKey(request.execution.conversationId, request.snapshot.candidateId));
        if (compatibility) {
            const proof = compatibility.value;
            const ledger = await this.options.provider.ledger.read(request.execution.rootBudgetId);
            const { entry } = await this.options.provider.models.get(profileId, selection.model);
            if (ledger.budget.mode !== 'hard' || !ledger.quotaLimit
                || proof.candidateId !== request.snapshot.candidateId || proof.runId !== request.execution.runId
                || proof.runEpoch !== request.execution.runEpoch || proof.rootBudgetId !== request.execution.rootBudgetId
                || proof.historyEpoch !== request.snapshot.historyEpoch || proof.compressionGeneration !== request.snapshot.compressionGeneration
                || proof.semanticModelFingerprint !== request.snapshot.effectiveModelFingerprint
                || proof.previousCapabilityVersion !== selection.capabilityVersion || hashContext(proof.previousEntry) !== selection.capabilityVersion
                || hashContext(entry) !== proof.currentCapabilityVersion
                || hashContext(withoutPricing(entry)) !== proof.capabilityWithoutPricingHash
                || hashContext(withoutPricing(proof.previousEntry)) !== proof.capabilityWithoutPricingHash
                || hashContext(entry.pricing) !== proof.priceEvidenceHash || entry.pricing.value?.priceVersion !== proof.priceVersion) {
                throw new ContextFault('MODEL_STALE', '计价兼容绑定的执行、语义能力或价格证据已改变');
            }
        }
        if (hashBytes(request.chunk.body) !== request.inputBodyHash || request.inputBodyHash !== request.chunk.inputBodyHash) {
            throw new ContextFault('SOURCE_GAP', '压缩分块实际字节与冻结指纹不同');
        }
        const view = compressionRequestView(profile.protocol, request);
        checkCompressionThinking(selection.parameters, request.maxOutputTokens);
        const versions = { conversationId: request.execution.conversationId, runId: request.execution.runId, runEpoch: request.execution.runEpoch,
                roundId: request.execution.roundId, stepId: request.stepId, actionId: request.actionId,
                historyEpoch: request.snapshot.historyEpoch, appendSeq: request.snapshot.snapshotAppendSeq,
                viewRevision: request.snapshot.parentViewRevision, workspaceRevision: request.snapshot.workspaceRevision,
                toolSchemaHash: hashContext([]), skillVersions: {}, attachmentManifestHash: hashContext(request.chunk.anchors),
                nativeReplayHash: hashContext(view), compressionGeneration: request.snapshot.compressionGeneration,
                compressionCandidateId: request.snapshot.candidateId, compressionRequestAttemptId: request.attemptId,
                effectiveCompressionModelFingerprint: request.snapshot.effectiveModelFingerprint,
                ...((request.originReason ?? (request.reason === 'fold' ? undefined : request.reason)) === undefined ? {}
                    : { compressionOriginReason: request.originReason ?? request.reason }) };
        const prepared = await this.options.provider.prepareRequest({ rootBudgetId: request.execution.rootBudgetId, profileId,
            modelId: selection.model, parameters: selection.parameters, view, versions, compressionDigest: true,
            inputModalities: ['text'], outputModalities: ['text'],
            inputTokenUpperBound: Buffer.byteLength(canonicalJson(view)) + Buffer.byteLength(canonicalJson(selection.parameters)) + selection.model.length + 512,
            inputUpperBoundReliable: true,
            maxOutputTokens: request.maxOutputTokens, deadlineAt: request.execution.deadlineAt });
        if (prepared.snapshot.capabilityVersion !== (compatibility?.value.currentCapabilityVersion ?? selection.capabilityVersion)
            || prepared.snapshot.profileRevision !== selection.profileRevision
            || compatibility && prepared.snapshot.priceVersion !== compatibility.value.priceVersion) {
            throw new ContextFault('MODEL_STALE', '压缩模型能力目录或配置在发送前已改变');
        }
        checkAbort(stopNewRequests);
        const contentId = randomUUID();
        let link = nextContextRecord<DispatchLink>(dispatchKey(request), undefined, { kind: 'context_dispatch', requestHash: requestIdentity(request),
            contentId, attemptId: request.attemptId, providerAttemptId: null, providerAttemptIds: [], state: 'prepared' });
        await this.options.store.commitTransition({ expected: [{ key: link.key, revision: null }], records: [link], contents: [
            contextContent(request.execution.conversationId, contentId, 'context_dispatch_material', { snapshot: prepared.snapshot, upperBound: prepared.upperBound })] });
        checkAbort(signal);
        try {
            const state = await new ContextTransactions(this.options.store).readState(request.execution.conversationId);
            const candidate = await this.options.store.getRecord<ContextCandidateData>(contextCandidateKey(request.execution.conversationId, request.snapshot.candidateId));
            assertContextDispatchFence(state.value, candidate?.value, prepared.snapshot);
            checkAbort(stopNewRequests);
            const response = await this.options.dispatcher.execute(prepared.adapter, prepared.snapshot, request.execution.rootBudgetId,
                prepared.upperBound, { signal, attemptId: request.attemptId, stopNewRequests, onAttemptReserved: async attempt => {
                    const chain = link.value.providerAttemptIds!;
                    const providerAttemptId = attempt.attemptId;
                    if (!providerAttemptId.trim() || (!chain.length && providerAttemptId !== request.attemptId)
                        || chain.includes(providerAttemptId) || chain.length >= MAX_COMPRESSION_DISPATCH_ATTEMPTS) {
                        throw new ContextFault('USAGE_MISMATCH', '压缩发送前的尝试顺序或次数无效', { attemptId: request.attemptId, providerAttemptId });
                    }
                    this.verifyAttemptBinding(attempt, providerAttemptId, prepared.snapshot, request.attemptId);
                    link = await this.updateLink(link, { providerAttemptId, providerAttemptIds: [...chain, providerAttemptId] });
                } });
            const { committed: persisted } = await this.readDispatchReceipts(link.value, prepared.snapshot);
            if (!persisted || persisted.attempt.attemptId !== response.attemptId) {
                throw new ContextFault('USAGE_MISMATCH', '压缩结果缺少同根预算及同请求的持久Provider回执',
                    { attemptId: request.attemptId, providerAttemptId: response.attemptId }, true);
            }
            link = await this.updateLink(link, { providerAttemptId: response.attemptId, state: 'committed',
                providerAttemptIds: link.value.providerAttemptIds?.length ? link.value.providerAttemptIds : [response.attemptId] });
            return this.committedResult(request, persisted.response, prepared.snapshot);
        } catch (error) {
            const acceptance = error instanceof ProviderFault ? error.acceptance : error instanceof AgentFault && !error.mayHaveStarted ? 'not_sent' : 'unknown';
            if (acceptance === 'not_sent' || acceptance === 'rejected') {
                let allRejected: boolean;
                try {
                    const latest = await this.link(request);
                    if (latest) link = latest;
                    allRejected = !!latest && !(error instanceof ProviderFault && error.code === 'E_DISPATCH_LINK')
                        && (await this.readDispatchReceipts(latest.value, prepared.snapshot, true)).allRejected;
                } catch {
                    allRejected = false;
                }
                if (!allRejected) {
                    if (link.value.state !== 'committed') await this.updateLink(link, { state: 'unknown' }).catch(() => {});
                    throw new ContextFault('ATTEMPT_UNKNOWN', '本次未发送或被拒绝，但原压缩尝试仍待核对，保留原请求和费用',
                        { attemptId: request.attemptId, providerAttemptId: link.value.providerAttemptId,
                            causingCode: error instanceof AgentFault ? error.code : undefined }, true);
                }
                try { await this.updateLink(link, { state: 'notAccepted' }); }
                catch {
                    throw new ContextFault('COMMIT_UNKNOWN', '已确认未发送或已被拒绝，本地派发回执尚未确认',
                        { attemptId: request.attemptId }, true);
                }
                if (error instanceof AgentFault && error.details?.budgetReservationRejected === true
                    && error.details.rootBudgetId === request.execution.rootBudgetId) {
                    throw new AgentFault(error.code, error.message, { ...error.details, compressionRequestAttemptId: request.attemptId });
                }
            } else if (link.value.state !== 'committed') {
                await this.updateLink(link, { state: 'unknown' }).catch(() => {});
            }
            throw error;
        }
    }

    async lookup(request: CompressionRequest): ReturnType<CompressionModelPort['lookup']> {
        const link = await this.link(request);
        if (!link) return this.active.has(request.attemptId) ? { status: 'pending' } : { status: 'notAccepted' };
        const material = await this.options.store.readContent(request.execution.conversationId, link.value.contentId) as unknown as DispatchMaterial | undefined;
        const snapshot = material?.snapshot as (RequestSnapshot & Record<string, unknown>) | undefined;
        if (!snapshot || snapshot.actionId !== request.actionId || snapshot.rootBudgetId !== request.execution.rootBudgetId
            || snapshot.conversationId !== request.execution.conversationId || snapshot.runId !== request.execution.runId
            || snapshot.runEpoch !== request.execution.runEpoch || snapshot.stepId !== request.stepId
            || snapshot.compressionRequestAttemptId !== request.attemptId || snapshot.compressionCandidateId !== request.snapshot.candidateId
            || snapshot.compressionGeneration !== request.snapshot.compressionGeneration
            || snapshot.effectiveCompressionModelFingerprint !== request.snapshot.effectiveModelFingerprint) {
            throw new ContextFault('USAGE_MISMATCH', '压缩持久发送快照与原请求不一致', { attemptId: request.attemptId }, true);
        }
        const { committed, allRejected } = await this.readDispatchReceipts(link.value, snapshot);
        if (committed) return { status: 'found', result: await this.committedResult(request, committed.response, committed.attempt.snapshot) };
        if (this.active.has(request.attemptId)) return { status: 'pending' };
        if (link.value.state === 'notAccepted' && allRejected) return { status: 'notAccepted' };
        return { status: 'unknown' };
    }

    async cancel(request: CompressionRequest): Promise<'cancelled' | 'completed' | 'unknown'> {
        const active = this.active.get(request.attemptId);
        active?.abort.abort();
        if (active) {
            let timer: ReturnType<typeof setTimeout> | undefined;
            await Promise.race([active.completion.catch(() => undefined), new Promise<void>(resolve => { timer = setTimeout(resolve, 150); })]);
            if (timer) clearTimeout(timer);
        }
        const status = await this.lookup(request);
        return status.status === 'found' && !awaitingTruncationSettlement(status.result) ? 'completed'
            : status.status === 'notAccepted' ? 'cancelled' : 'unknown';
    }

    async verifyCommittedChunks(candidate: CompactionCandidate, lineage: CompactionCandidate[] = [candidate]): Promise<void> {
        for (const chunk of candidate.chunks) {
            const attemptId = chunk.requestAttemptId ?? chunk.attemptId;
            const link = await this.options.store.getRecord<DispatchLink>({ conversationId: candidate.conversationId, kind: 'step', id: `context:dispatch:${attemptId}` });
            const material = link ? await this.options.store.readContent(candidate.conversationId, link.value.contentId) as unknown as DispatchMaterial : undefined;
            const saved = link && material?.snapshot ? (await this.readDispatchReceipts(link.value, material.snapshot)).committed : undefined;
            const snapshot = saved?.attempt.snapshot as (RequestSnapshot & Record<string, unknown>) | undefined;
            const owner = lineage.find(source => source.candidateId === snapshot?.compressionCandidateId);
            if (!link || link.value.attemptId !== attemptId || !saved || saved.attempt.attemptId !== chunk.attemptId || !material?.snapshot || !snapshot
                || !owner || saved.attempt.rootBudgetId !== owner.snapshot.execution.rootBudgetId
                || snapshot.bodyHash !== material.snapshot.bodyHash
                || snapshot.compressionGeneration !== owner.snapshot.compressionGeneration
                || snapshot.compressionRequestAttemptId !== attemptId || snapshot.effectiveCompressionModelFingerprint !== candidate.snapshot.effectiveModelFingerprint) {
                throw new ContextFault('USAGE_MISMATCH', '导入块缺少原候选、模型和根预算的已提交Provider回执', { attemptId });
            }
            const findBody = (value: unknown): string | undefined => {
                if (typeof value === 'string') return hashBytes(value) === chunk.inputBodyHash ? value : undefined;
                if (value && typeof value === 'object') for (const entry of Object.values(value)) { const found = findBody(entry); if (found) return found; }
                return undefined;
            };
            const encoded = typeof snapshot.body === 'string' ? JSON.parse(snapshot.body) : snapshot.body;
            const body = findBody(encoded);
            if (!body || chunk.modelFingerprint !== candidate.snapshot.effectiveModelFingerprint) throw new ContextFault('SOURCE_GAP', '导入块与原请求输入或模型指纹不同', { attemptId });
            const reorganizationIds = new Set([...(owner.semanticTailReorganizations ?? []),
                ...(owner.semanticTailReorganization ? [owner.semanticTailReorganization] : [])].map(event => event.chunkId));
            const request: CompressionRequest = { attemptId, actionId: snapshot.actionId, stepId: snapshot.stepId,
                reason: reorganizationIds.has(chunk.chunkId) || !owner.snapshot.manifest.rounds.some(round => round.roundId === chunk.roundId) ? 'fold' : owner.reason,
                execution: owner.snapshot.execution, snapshot: owner.snapshot, model: owner.snapshot.config.model,
                chunk: { ...chunk, body, inputTokens: Buffer.byteLength(body), inputBodyHash: chunk.inputBodyHash, referenceSpans: [] },
                maxOutputTokens: candidate.snapshot.config.model.maxOutputTokens, inputBodyHash: chunk.inputBodyHash };
            const verified = factsOnlyCompressionResult(this.result(request, saved.response, snapshot, true));
            if (hashContext(verified.digest) !== hashContext(factsOnlyCompressionResult(chunk).digest)
                || hashContext(verified.coverage) !== hashContext(chunk.coverage) || !chunk.complete) throw new ContextFault('SOURCE_GAP', '导入摘要或覆盖与原完整回执不同', { attemptId });
        }
    }

    async recoverCommittedFailure(candidate: CompactionCandidate, lineage: CompactionCandidate[] = [candidate]): Promise<ChunkDigest> {
        const failed = candidate.failedResult;
        const usage = failed?.usage && typeof failed.usage === 'object' && !Array.isArray(failed.usage) ? failed.usage : null;
        const attemptId = failed?.requestAttemptId;
        if (!failed || !attemptId || candidate.state !== 'failed' || candidate.pendingRequest || candidate.error?.mayHaveStarted !== false
            || candidate.error.code !== 'CONTEXT_SOURCE_GAP' || candidate.error.details?.knownInvalidDigest !== true
            || usage?.digestValidation !== 'semantic tail continuation' || candidate.error.details.attemptId !== attemptId) {
            throw new ContextFault('SOURCE_GAP', '仅可从原已提交响应恢复已知的强制同轮续接字段缺失');
        }
        const link = await this.options.store.getRecord<DispatchLink>({ conversationId: candidate.conversationId, kind: 'step', id: `context:dispatch:${attemptId}` });
        const material = link ? await this.options.store.readContent(candidate.conversationId, link.value.contentId) as unknown as DispatchMaterial : undefined;
        const saved = link && material?.snapshot ? (await this.readDispatchReceipts(link.value, material.snapshot)).committed : undefined;
        const snapshot = saved?.attempt.snapshot as (RequestSnapshot & Record<string, unknown>) | undefined;
        if (!link || !saved || !material?.snapshot || !snapshot || link.value.attemptId !== attemptId
            || saved.attempt.attemptId !== failed.attemptId
            || (usage.providerAttemptId !== undefined && usage.providerAttemptId !== failed.attemptId)
            || (usage.requestAttemptId !== undefined && usage.requestAttemptId !== attemptId)
            || snapshot.compressionCandidateId !== candidate.candidateId || snapshot.compressionRequestAttemptId !== attemptId
            || snapshot.conversationId !== candidate.conversationId || snapshot.runId !== candidate.snapshot.runId
            || snapshot.runEpoch !== candidate.snapshot.runEpoch || snapshot.roundId !== candidate.snapshot.execution.roundId
            || saved.attempt.rootBudgetId !== candidate.snapshot.execution.rootBudgetId || snapshot.rootBudgetId !== candidate.snapshot.execution.rootBudgetId
            || snapshot.compressionGeneration !== candidate.snapshot.compressionGeneration
            || snapshot.effectiveCompressionModelFingerprint !== candidate.snapshot.effectiveModelFingerprint
            || snapshot.historyEpoch !== candidate.snapshot.historyEpoch || snapshot.appendSeq !== candidate.snapshot.snapshotAppendSeq
            || snapshot.viewRevision !== candidate.snapshot.parentViewRevision || snapshot.workspaceRevision !== candidate.snapshot.workspaceRevision
            || hashContext(snapshot) !== hashContext(material.snapshot) || hashBytes(snapshot.body) !== snapshot.bodyHash) {
            throw new ContextFault('USAGE_MISMATCH', '已知失败缺少身份一致的原已提交Provider响应', { attemptId });
        }
        const findBody = (value: unknown): string | undefined => {
            if (typeof value === 'string') return hashBytes(value) === failed.inputBodyHash ? value : undefined;
            if (value && typeof value === 'object') for (const entry of Object.values(value)) { const found = findBody(entry); if (found) return found; }
            return undefined;
        };
        const body = findBody(JSON.parse(snapshot.body));
        if (!body) throw new ContextFault('SOURCE_GAP', '原冻结请求输入字节不可恢复', { attemptId });
        const payload = JSON.parse(body) as { semanticTail?: { continuesPreviousRequired?: boolean }; targets?: Array<{ sourceRoundId: string; span: ChunkDigest['sourceSpans'][number] }>;
            anchors?: unknown[]; references?: Array<{ span: ChunkDigest['sourceSpans'][number] }> };
        if (payload.semanticTail?.continuesPreviousRequired !== true || !payload.targets?.length || !Array.isArray(payload.anchors)
            || payload.anchors.length || !Array.isArray(payload.references)) throw new ContextFault('SOURCE_GAP', '原失败不属于可确定恢复的同轮文本续接', { attemptId });
        const roundId = payload.targets[0].sourceRoundId;
        const sourceSpans = payload.targets.map(target => target.span);
        if (payload.targets.some(target => target.sourceRoundId !== roundId || !candidate.snapshot.manifest.blocks.some(block => block.roundId === roundId
            && block.itemId === target.span.itemId && block.blockId === target.span.blockId && block.sha256 === target.span.blockHash
            && target.span.startByte >= 0 && target.span.endByte > target.span.startByte && target.span.endByte <= block.byteLength))) {
            throw new ContextFault('SOURCE_GAP', '原请求来源与冻结清单不一致', { attemptId });
        }
        const chunkId = derivedContextId([candidate.snapshot.candidateId, roundId, sourceSpans]);
        const request: CompressionRequest = { attemptId, actionId: snapshot.actionId, stepId: snapshot.stepId, reason: candidate.reason,
            execution: candidate.snapshot.execution, snapshot: candidate.snapshot, model: candidate.snapshot.config.model,
            chunk: { chunkId, roundId, sourceSpans, referenceSpans: payload.references.map(reference => reference.span), anchors: [], body,
                inputBodyHash: hashBytes(body), inputTokens: Buffer.byteLength(body) }, inputBodyHash: hashBytes(body),
            maxOutputTokens: candidate.snapshot.config.model.maxOutputTokens };
        if (candidate.validationRepair?.repairAttemptId === attemptId) request.validationRepair = {
            previousAttemptId: candidate.validationRepair.request.attemptId,
            validationError: String((candidate.validationRepair.failedResult.usage as JsonObject)?.digestValidation),
            previousResponse: candidate.validationRepair.failedResult.digest.body };
        const lookup = await this.lookup(request);
        if (lookup.status !== 'found') throw new ContextFault('ATTEMPT_UNKNOWN', '原已知失败响应尚未确定提交', { attemptId }, true);
        validateCompressionResult(request, lookup.result);
        const chunk: ChunkDigest = { ...structuredClone(factsOnlyCompressionResult(lookup.result)), chunkId, roundId, sourceSpans, anchors: [] };
        await this.verifyCommittedChunks({ ...candidate, chunks: [...candidate.chunks, chunk] }, lineage);
        return chunk;
    }
}

function selectionFromOptions(value: unknown): CompressionSelection | null {
    if (value === undefined || value === null) return null;
    if (!value || typeof value !== 'object' || Array.isArray(value) || typeof (value as JsonObject).modelId !== 'string') {
        throw new ContextFault('CONFIG_INVALID', '压缩模型选择需要明确modelId及可选profileId');
    }
    return value as unknown as CompressionSelection;
}

export function interactiveChunkPolicy(policy: Partial<ContextPolicy>, window: number, metered: boolean): Partial<ContextPolicy> {
    if (!metered || policy.chunkInputTokens !== undefined) return policy;
    const available = Math.min(window, policy.localContextWindowTokens ?? window);
    if (!Number.isSafeInteger(available) || !Number.isSafeInteger(window)) return policy;
    const chunkInputTokens = Math.floor(Math.min(96_000, window / 8, available / 4) / 1000) * 1000;
    return chunkInputTokens > 16_000 ? { ...policy, chunkInputTokens } : policy;
}

export function createContextServerAdapter(options: ContextServerAdapterOptions): ContextServerAdapter {
    if (options.maintenance && options.maintenanceBudget) throw new ContextFault('CONFIG_INVALID', '维护执行只允许一个预算所有者');
    const now = options.now ?? Date.now;
    const maximumConversations = options.maxCachedConversations ?? 16;
    const controlWrites = new AsyncLocalStorage<ContextControlWrite>();
    const fenceTransition = async (port: StateMutationPort, transition: StoreTransition, frozen: ContextControlWrite,
        authorization: TransitionExpected | void): Promise<StoreTransition> => {
        const capture = frozen.capture;
        const conversation = await port.getRecord({ conversationId: capture.conversationId, kind: 'conversation', id: capture.conversationId });
        const state = await port.getRecord<ContextStateData>(contextStateKey(capture.conversationId));
        if (!conversation || conversation.value.state !== 'open' || conversation.value.historyEpoch !== capture.historyEpoch
            || state?.value.compressionGeneration !== capture.compressionGeneration
            || state.value.effectiveModelFingerprint !== capture.effectiveModelFingerprint
            || state.value.configFingerprint !== frozen.configFingerprint
            || state.value.candidateId !== null && state.value.candidateId !== capture.candidateId) {
            throw new ContextFault('HISTORY_STALE', '压缩控制等待期间会话、候选或冻结配置已经变化');
        }
        const expected = [...transition.expected];
        const requireRevision = (required: TransitionExpected) => {
            const previous = expected.find(entry => canonicalJson(entry.key) === canonicalJson(required.key));
            if (previous && previous.revision !== required.revision) throw new AgentFault('REVISION_CONFLICT', '压缩控制事务的原版本已经变化', { key: required.key });
            if (!previous) expected.push(required);
        };
        requireRevision({ key: conversation.key, revision: conversation.revision });
        requireRevision({ key: contextStateKey(capture.conversationId), revision: state?.revision ?? null });
        if (capture.execution) {
            const run = await port.getRecord(contextRunKey(capture.conversationId, capture.execution.runId));
            if (conversation.value.activeRunId !== capture.execution.runId || run?.value.runEpoch !== capture.execution.runEpoch
                || contextRootBudgetId(run) !== capture.execution.rootBudgetId) {
                throw new ContextFault('HISTORY_STALE', '压缩控制所属原执行已经结束或更换代次');
            }
            requireRevision({ key: run.key, revision: run.revision });
        }
        if (authorization) requireRevision(authorization);
        return { ...transition, expected };
    };
    const rebindOwnedWrite = (frozen: ContextControlWrite, transition: StoreTransition) => {
        if (!frozen.rebindOwnedWrites) return;
        const next = transition.records?.find(record => canonicalJson(record.key) === canonicalJson(contextStateKey(frozen.capture.conversationId)));
        if (!next) return;
        const state = next.value as unknown as ContextStateData;
        frozen.capture = { ...frozen.capture, compressionGeneration: state.compressionGeneration,
            effectiveModelFingerprint: state.effectiveModelFingerprint, candidateId: state.candidateId, execution: state.execution };
        frozen.configFingerprint = state.configFingerprint;
    };
    const controlStore = new Proxy(options.store, { get(target, property) {
        if (property === 'commitTransition') return async (transition: StoreTransition) => {
            const frozen = controlWrites.getStore();
            if (!frozen) return target.commitTransition(transition);
            const authorization = await options.authorizeControlWrite?.(frozen.capture.conversationId);
            const result = await target.commitTransition(await fenceTransition(target, transition, frozen, authorization));
            rebindOwnedWrite(frozen, transition);
            return result;
        };
        if (property === 'mutateState') {
            if (!target.mutateState) return undefined;
            return async <Value>(scope: StateMutationScope, operation: (port: StateMutationPort) => Promise<Value>): Promise<Value> => {
                const frozen = controlWrites.getStore();
                if (!frozen) return target.mutateState!(scope, operation);
                if (scope.conversationId !== frozen.capture.conversationId) throw new ContextFault('HISTORY_STALE', '压缩控制的状态事务须属于原会话');
                const authorization = await options.authorizeControlWrite?.(frozen.capture.conversationId);
                return target.mutateState!(scope, port => operation({ getRecord: port.getRecord.bind(port),
                    commitTransition: async transition => {
                        const result = await port.commitTransition(await fenceTransition(port, transition, frozen, authorization));
                        rebindOwnedWrite(frozen, transition);
                        return result;
                    } }));
            };
        }
        const value = Reflect.get(target, property, target);
        return typeof value === 'function' ? value.bind(target) : value;
    } });
    const compactionPort: StoreCompactionPort & Required<Pick<import('./contracts.js').CompactionPort, 'readSemanticNodes' | 'readModelStepPairings'>> = Object.assign(
        new StoreCompactionPort(controlStore, { now, maxCachedConversations: maximumConversations }), {
        readSemanticNodes: async (conversationId: string) => {
            const capture = await compactionPort.inspect(conversationId);
            return { historyEpoch: capture.historyEpoch, viewRevision: capture.viewRevision, nodes: capture.view.nodes };
        },
        readModelStepPairings: async (query: import('../storage/port.js').ModelStepPairingQuery) => {
            if (controlStore.readModelStepPairings) return controlStore.readModelStepPairings(query);
            return Promise.all(query.stepIds.map(async stepId => modelStepPairing((await controlStore.getRecord({
                conversationId: query.conversationId, kind: 'step', id: stepId }))?.value)));
        },
    });
    const compressionModel = new ProviderCompressionModelPort(options);
    const sourcePorts = new Map<string, ContextSourcePort>();
    const projectionCache = new ArtifactProjectionCache(options.maxSourceCacheBytes);
    const measurements = new Map<string, ContextPreparedMeasurement>();
    const observed = new ObservedInput(maximumConversations);
    const projection = (context: ExecutorContext, plan: ExecutionPlan) => {
        const route = hashContext([plan.profile.profileId, plan.profile.revision ?? null, plan.profile.credentialGeneration ?? null, plan.modelId,
            plan.adapter.protocol, plan.adapter.version ?? null, plan.parameters ?? null]);
        const calibrateBackground: NonNullable<ContextExecutionViewOverrides['calibrateBackground']> = (history, view, estimate) =>
            observed.calibrate(context.snapshot.conversationId, { ...history, route }, view, estimate);
        return { projectionRoute: route, calibrateBackground };
    };
    const rememberMeasurement = (conversationId: string, measurement: ContextPreparedMeasurement) => {
        measurements.delete(conversationId);
        measurements.set(conversationId, measurement);
        while (measurements.size > maximumConversations) measurements.delete(measurements.keys().next().value!);
    };
    const sourceFor = (conversationId: string): ContextSourcePort => {
        let source = sourcePorts.get(conversationId);
        if (!source) {
            source = options.sourceForConversation?.(conversationId) ?? createArtifactHistorySourcePort(options.store, { conversationId, cache: projectionCache });
        }
        sourcePorts.delete(conversationId);
        sourcePorts.set(conversationId, source);
        while (sourcePorts.size > maximumConversations) {
            const oldest = sourcePorts.keys().next().value!;
            sourcePorts.delete(oldest);
            projectionCache.releaseConversation(oldest);
        }
        return source;
    };
    const sources: ContextSourcePort = {
        async describe(item, signal) {
            const conversationId = compactionPort.ownerOf(item);
            if (!conversationId) throw new ContextFault('SOURCE_GAP', '来源项目没有会话归属');
            const source = sourceFor(conversationId);
            return (await source.describe(item, signal)).map(block => ({ ...block, retrieval: { ...block.retrieval, contextConversationId: conversationId } }));
        },
        async read(request) {
            const conversationId = request.block.retrieval.contextConversationId;
            if (typeof conversationId !== 'string') throw new ContextFault('SOURCE_GAP', '来源块缺少会话归属');
            return sourceFor(conversationId).read(request);
        },
        releaseCached(blocks) {
            for (const [conversationId, source] of sourcePorts) source.releaseCached?.(blocks.filter(block => block.retrieval.contextConversationId === conversationId));
        },
    };
    const maintenanceOwner = options.maintenanceBudget
        ? createContextMaintenanceCallbacks({ ...options.maintenanceBudget, ledger: options.provider.ledger }) : options.maintenance;
    const maintenance: MaintenanceCallbacks | undefined = maintenanceOwner ? {
        async createRun(input) {
            return maintenanceOwner.createRun(input);
        },
        async prepareRun(input) {
            const selected = await maintenanceOwner.prepareRun?.(input) ?? input.config;
            const root = await options.provider.ledger.read(input.execution.rootBudgetId);
            if (root.budget.mode !== 'metered' && (!root.budget.quotaLimitId || !root.quotaLimit)) throw new ContextFault('CONFIG_INVALID', '维护压缩根任务需要全局费用上限');
            const maxOutputTokens = Math.min(selected.model.maxOutputTokens, root.budget.maxOutputTokens);
            checkCompressionThinking(selected.model.parameters, maxOutputTokens);
            const model = { ...selected.model, maxOutputTokens, parameters: { ...selected.model.parameters, maxOutputTokens } };
            const config = freezeCompressionConfig({ currentModel: model,
                ...(selected.modelSource === 'global' ? { globalModel: model } : selected.modelSource === 'conversation' ? { conversationModel: model } : {}),
                policy: selected.policy, revision: selected.revision, rules: selected.rules });
            await compactionPort.bindExecution(input.execution, config);
            return config;
        },
        finishRun: input => maintenanceOwner.finishRun(input),
    } : undefined;
    const toolDeliveries = createToolDeliveryStore(options.store);
    const replayCache = new ReplayReadCache(options.store);
    const service = new ContextService({ preserveToolResult: toolDeliveries.preserve,
        readToolDelivery: identity => replayCache.delivery(identity, toolDeliveries.read),
        compaction: { port: compactionPort, sources, model: compressionModel, maintenance, now,
        runBackground: operation => controlWrites.exit(operation),
        maxCachedConversations: maximumConversations }, policy: options.policy, readVersionState: async conversationId => {
            const record = await options.store.getRecord({ conversationId, kind: 'conversation', id: conversationId });
            const historyEpoch = record?.value.historyEpoch;
            const appendSeq = record?.value.appendSeq;
            const viewRevision = record?.value.viewRevision;
            if (typeof historyEpoch !== 'number' || !Number.isSafeInteger(historyEpoch) || historyEpoch < 1
                || typeof appendSeq !== 'number' || !Number.isSafeInteger(appendSeq) || appendSeq < 0
                || typeof viewRevision !== 'number' || !Number.isSafeInteger(viewRevision) || viewRevision < 0) return undefined;
            return { historyEpoch, appendSeq, viewRevision };
        } });

    const windowFor = (entry: Parameters<typeof requireModelContextWindow>[0], profile: ProviderProfile, role: string): number => {
        try { return requireModelContextWindow(entry, profile, now()); }
        catch (error) {
            if (!(error instanceof AgentFault) || error.code !== 'E_CAPABILITY_UNKNOWN') throw error;
            throw new ContextFault('CONFIG_INVALID', role + ' ' + entry.modelId + '：' + error.message,
                { ...error.details, profileId: profile.profileId, modelId: entry.modelId, routeId: entry.routeId });
        }
    };

    const modelFor = (profile: ProviderProfile, modelId: string, routeId: string | null, lookup?: ExecutionLookup) =>
        lookup && options.provider.getExecutionModel
            ? options.provider.getExecutionModel(profile, modelId, { ...lookup, routeId })
            : options.provider.models.get(profile.profileId, modelId, routeId);
    const makeSelection = async (plan: Pick<ExecutionPlan, 'profile' | 'modelId' | 'parameters'>, selected: CompressionSelection,
        rootMaximum: number, localWindowCap?: number, lookup?: ExecutionLookup): Promise<CompressionModelSelection> => {
        const profileId = selected.profileId ?? plan.profile.profileId;
        const profile = await options.provider.profiles.get(profileId);
        if (!profile) throw new ContextFault('MODEL_STALE', '压缩API配置不可用');
        if (profileId === plan.profile.profileId && profile.revision !== plan.profile.revision) {
            throw new ContextFault('MODEL_STALE', '准备对话时 API 配置已变更，请重新选择配置');
        }
        const { entry } = await modelFor(profile, selected.modelId, selected.routeId ?? null, lookup);
        const contextWindow = windowFor(entry, profile, '压缩模型');
        const effectiveWindow = localWindowCap !== undefined ? Math.min(contextWindow, localWindowCap) : contextWindow;
        let defaults: ReturnType<typeof compressionDefaults>;
        try {
            defaults = compressionDefaults(entry, profile, {
                inherited: profileId === plan.profile.profileId && selected.modelId === plan.modelId ? plan.parameters : {},
                explicit: selected.parameters, selectedMax: selected.maxOutputTokens, rootMaximum, window: effectiveWindow, now: now(),
            });
        } catch (error) {
            if (!(error instanceof AgentFault) || error.code !== 'E_CAPABILITY_UNKNOWN') throw error;
            throw new AgentFault(error.code, '压缩模型 ' + entry.modelId + '：' + error.message,
                { ...error.details, profileId, modelId: entry.modelId, routeId: entry.routeId }, error.mayHaveStarted, error.retryable);
        }
        const { parameters, maxOutputTokens } = defaults;
        const adapter = options.provider.adapterFor(profile.protocol);
        return { profileId, provider: profileId, endpoint: adapter.endpoint(profile, selected.modelId), model: selected.modelId,
            protocol: profile.protocol, adapterVersion: adapter.version, capabilityVersion: hashContext(entry), profileRevision: profile.revision,
            routing: profile.routePolicy as unknown as JsonObject, parameters, accountFingerprint: hashContext({ quotaScopeId: profile.quotaScopeId,
                credentialRef: profile.credentialRef, credentialGeneration: profile.credentialGeneration }), credentialRef: profile.credentialRef,
            credentialGeneration: profile.credentialGeneration, contextWindow, maxOutputTokens };
    };

    const boundPlans = new WeakMap<ExecutionPlan, CompressionModelSelection>();
    const bind = async (context: ExecutorContext, plan: ExecutionPlan) => {
        const run = await options.store.getRecord(contextRunKey(context.snapshot.conversationId, context.snapshot.runId));
        if (!run || run.value.runEpoch !== context.snapshot.runEpoch) throw new ContextFault('HISTORY_STALE', 'Context绑定的Runtime执行已改变');
        const rootBudgetId = contextRootBudgetId(run);
        if (plan.rootBudgetId !== rootBudgetId) throw new ContextFault('CONFIG_INVALID', 'ExecutionPlan根预算须采用Runtime持久rootRunId',
            { rootRunId: rootBudgetId, planRootBudgetId: plan.rootBudgetId });
        const root = await options.provider.ledger.read(rootBudgetId);
        if (root.budget.mode !== 'metered' && (!root.budget.quotaLimitId || !root.quotaLimit)) throw new ContextFault('CONFIG_INVALID', '压缩必须复用当前根任务的全局费用上限');
        const resolved = await options.resolveSelection?.(context, plan);
        const local = resolved && Object.hasOwn(resolved, 'conversation') ? resolved.conversation
            : selectionFromOptions(context.conversationOptions.compressionModelSelection ?? context.conversationOptions.compressionModel);
        const globalSelection = resolved && Object.hasOwn(resolved, 'global') ? resolved.global
            : (plan.profile.compressionModelRef ? { modelId: plan.profile.compressionModelRef } : null);
        const allocation = context.snapshot.parentRunId ? context.snapshot.internalDelegation as { maxContextTokens?: number } | undefined : undefined;
        const maximum = allocation ? Math.min(root.budget.maxOutputTokens, plan.maxOutputTokens) : root.budget.maxOutputTokens;
        const taskPlan = await options.readTaskPlan?.(context, plan);
        const policy = { ...options.policy, ...(context.conversationOptions.contextPolicy as Partial<ContextPolicy> | undefined), ...resolved?.policy };
        if (allocation) {
            const cap = Number(allocation.maxContextTokens);
            if (!Number.isSafeInteger(cap) || cap < 2048) throw new ContextFault('CONFIG_INVALID', '子任务上下文不足以安排历史整理');
            policy.localContextWindowTokens = Math.min(policy.localContextWindowTokens ?? cap, cap);
        }
        const localWindowCap = typeof policy.localContextWindowTokens === 'number'
            && Number.isSafeInteger(policy.localContextWindowTokens) && policy.localContextWindowTokens > 0
            ? policy.localContextWindowTokens : undefined;
        const lookup = !plan.allowDiscovery || boundPlans.has(plan) || context.snapshot.parentRunId || context.continuation ? undefined
            : { signal: context.signal, deadlineAt: plan.deadlineAt };
        const { entry } = await options.provider.models.get(plan.profile.profileId, plan.modelId);
        const mainWindow = windowFor(entry, plan.profile, '主模型');
        const selectedModel = boundPlans.get(plan) ?? await makeSelection(plan, local ?? globalSelection ?? { profileId: plan.profile.profileId, modelId: plan.modelId },
            maximum, localWindowCap, lookup && { ...lookup, role: '压缩模型' });
        if (allocation) {
            const cap = Number(allocation.maxContextTokens);
            selectedModel.contextWindow = Math.min(selectedModel.contextWindow, cap);
            if (root.budget.mode === 'metered' && (selectedModel.profileId !== plan.profile.profileId
                || selectedModel.profileRevision !== plan.profile.revision || selectedModel.credentialGeneration !== plan.profile.credentialGeneration)) {
                throw new ContextFault('MODEL_STALE', '子任务历史整理须沿用本轮已确认的 API 配置');
            }
        }
        const config = freezeCompressionConfig({ currentModel: selectedModel,
            ...(local ? { conversationModel: selectedModel } : globalSelection ? { globalModel: selectedModel } : {}),
            policy: { ...interactiveChunkPolicy(policy, selectedModel.contextWindow, root.budget.mode === 'metered' && !allocation),
                taskPlanManaged: taskPlanReadyForTakeover(taskPlan) },
            revision: resolved?.revision ?? plan.profile.revision, rules: resolved?.rules ?? options.rules });
        const execution: ExecutionLease = { kind: context.snapshot.kind, conversationId: context.snapshot.conversationId,
            runId: context.snapshot.runId, runEpoch: context.snapshot.runEpoch, rootBudgetId,
            roundId: context.snapshot.activeRoundId, stepId: context.snapshot.activeStepId ?? context.snapshot.runId, deadlineAt: plan.deadlineAt };
        await compactionPort.bindExecution(execution, config);
        boundPlans.set(plan, selectedModel);
        const limits = computeConversationContextLimits(mainWindow, plan.maxOutputTokens, config.policy);
        if (allocation) limits.delegatedWindowCap = Number(allocation.maxContextTokens);
        const capture = await compactionPort.inspect(context.snapshot.conversationId);
        return { config, execution, limits, stepSeq: capture.stepSeq };
    };

    const taskPlanDynamicContext = (overrides: Awaited<ReturnType<ContextExecutionViewResolver>>, context: ExecutorContext, plan: ExecutionPlan) => async () => {
            const existing = typeof overrides.dynamicContext === 'function' ? await overrides.dynamicContext() : overrides.dynamicContext;
            const taskPlan = await options.readTaskPlan?.(context, plan);
            return [existing, taskPlan ? renderTaskPlanSnapshot(taskPlan) : ''].filter(Boolean).join('\n\n');
    };
    const historyIdentity = (conversationId: string) => replayIdentities(options.store, conversationId,
        attemptId => options.journal.readAttempt(attemptId));
    const prepareView = service.createPrepareView(async (context, plan, input) => {
        const binding = await bind(context, plan);
        const overrides = await options.resolveView?.(context, plan, input) ?? {};
        return { ...overrides, ...projection(context, plan), dynamicContext: taskPlanDynamicContext(overrides, context, plan), readTailReuse: 'consume', policy: binding.config.policy,
            targetEndpoint: overrides.targetEndpoint ?? plan.adapter.endpoint(plan.profile, plan.modelId),
            resolveHistoryIdentity: overrides.resolveHistoryIdentity ?? historyIdentity(context.snapshot.conversationId),
            replayCache: overrides.readItem ? undefined : replayCache,
            resolveHistoricalToolResults: overrides.resolveHistoricalToolResults ?? createHistoricalToolResultResolver(options.store),
            readItem: overrides.readItem ?? ((item, bounds) => item.value !== undefined ? Promise.resolve(item.value) : readHistoryArtifact(options.store,
                { conversationId: context.snapshot.conversationId, item, maxReadBytes: bounds.maxReadBytes, signal: bounds.signal,
                    mediaExpansion: item.kind === 'model_step' })),
            compression: binding, baseView: { ...(overrides.baseView ?? { protocol: plan.adapter.protocol }), ...(input?.tools ? { tools: input.tools } : {}) } };
    }, (built, details) => {
        const conversationId = details.conversationId;
        if (details.configFingerprint && built.estimate.confidence !== 'unknown') rememberMeasurement(conversationId,
            { ...built.history, configFingerprint: details.configFingerprint, viewHash: hashContext(built.view), modelId: details.modelId,
                inputTokens: totalContextTokens(built.estimate), confidence: built.estimate.confidence, basis: details.estimateBasis,
                ...(details.projectionRoute ? { route: details.projectionRoute } : {}), textOnly: built.estimate.media === 0,
                ...(built.estimate.backgroundInputTokens === undefined ? {} : { backgroundInputTokens: built.estimate.backgroundInputTokens }),
                inputUpperBoundReliable: built.estimate.inputUpperBoundReliable ?? built.estimate.confidence !== 'estimated',
                ...(built.estimate.tokenCountEvidence ? { tokenCountEvidence: built.estimate.tokenCountEvidence } : {}) });
        else measurements.delete(conversationId);
    });

    const postStep = async (context: ExecutorContext, plan: ExecutionPlan, input?: ContextExecutionViewInput) => {
        const binding = await bind(context, plan);
        const overrides = await options.resolveView?.(context, plan, input) ?? {};
        try {
            const viewInput = { ...overrides, ...projection(context, plan), dynamicContext: taskPlanDynamicContext(overrides, context, plan), readTailReuse: 'offer' as const, conversationId: context.snapshot.conversationId, context, adapter: plan.adapter,
                targetEndpoint: overrides.targetEndpoint ?? plan.adapter.endpoint(plan.profile, plan.modelId),
                resolveHistoryIdentity: overrides.resolveHistoryIdentity ?? historyIdentity(context.snapshot.conversationId),
                replayCache: overrides.readItem ? undefined : replayCache,
                resolveHistoricalToolResults: overrides.resolveHistoricalToolResults ?? createHistoricalToolResultResolver(options.store),
                readItem: overrides.readItem ?? ((item, bounds) => item.value !== undefined ? Promise.resolve(item.value) : readHistoryArtifact(options.store,
                    { conversationId: context.snapshot.conversationId, item, maxReadBytes: bounds.maxReadBytes, signal: bounds.signal,
                        mediaExpansion: item.kind === 'model_step' })),
                modelId: plan.modelId, parameters: plan.parameters,
                baseView: { ...(overrides.baseView ?? { protocol: plan.adapter.protocol }), ...(input?.tools ? { tools: input.tools } : {}) } };
            const built = await service.buildView(viewInput);
            if (built.estimate.confidence !== 'unknown') rememberMeasurement(context.snapshot.conversationId,
                { ...built.history, configFingerprint: binding.config.configFingerprint, viewHash: hashContext(built.view), modelId: plan.modelId,
                    inputTokens: totalContextTokens(built.estimate), confidence: built.estimate.confidence,
                    ...(built.estimate.backgroundInputTokens === undefined ? {} : { backgroundInputTokens: built.estimate.backgroundInputTokens }),
                    inputUpperBoundReliable: built.estimate.inputUpperBoundReliable ?? built.estimate.confidence !== 'estimated',
                    basis: built.estimate.tokenCountEvidence ? 'provider_native_count_tokens' : overrides.estimateView ? 'injected_estimator' : 'native_view_utf8_upper_bound',
                    ...(built.estimate.tokenCountEvidence ? { tokenCountEvidence: built.estimate.tokenCountEvidence } : {}) });
            else measurements.delete(context.snapshot.conversationId);
            return service.postStep({ ...binding, conversationId: context.snapshot.conversationId, estimate: built.estimate,
                estimateCompaction: service.createCompactionEstimator(viewInput, binding.execution) });
        } catch (error) {
            if (error instanceof AgentFault && error.code === 'CONTEXT_NATIVE_PAIRING') return { backgroundCandidateId: null };
            throw error;
        }
    };

    const finishExecution = async (context: ExecutorContext, drainMode: 'normal' | 'fail_fast_soft_drain' = 'normal'): Promise<ContextExecutionCleanup> => {
        try {
            if (drainMode === 'fail_fast_soft_drain') {
                const { conversationId, runId, runEpoch } = context.snapshot;
                const lease = await compactionPort.readExecutionForCleanup(conversationId);
                if (!lease || lease.runId !== runId || lease.runEpoch !== runEpoch) return { state: 'not_needed', candidateId: null };
                return await service.compactor!.finishExecution(conversationId, lease, 0,
                    { publishReady: false, signal: context.signal, drainMode });
            }
            const capture = await compactionPort.inspect(context.snapshot.conversationId);
            const execution = capture.execution ?? await compactionPort.readExecutionForCleanup(context.snapshot.conversationId);
            if (!execution || execution.runId !== context.snapshot.runId || execution.runEpoch !== context.snapshot.runEpoch) {
                return { state: 'not_needed', candidateId: null };
            }
            const conversation = await options.store.getRecord({ conversationId: context.snapshot.conversationId,
                kind: 'conversation', id: context.snapshot.conversationId });
            return await service.compactor!.finishExecution(context.snapshot.conversationId, execution, capture.stepSeq,
                { publishReady: !context.signal.aborted && conversation?.value.state === 'open', signal: context.signal, drainMode });
        }
        finally {
            service.releaseReadTail(context.snapshot.conversationId);
            sourcePorts.delete(context.snapshot.conversationId);
            projectionCache.releaseConversation(context.snapshot.conversationId);
            replayCache.releaseConversation(context.snapshot.conversationId);
        }
    };

    const releaseConversation = (conversationId: string, confirmedUnknownCandidateId?: string): boolean => {
        if (!service.compactor!.releaseCachedConversation(conversationId, { confirmedUnknownCandidateId })) return false;
        compactionPort.releaseConversation(conversationId);
        service.releaseReadTail(conversationId);
        sourcePorts.delete(conversationId);
        projectionCache.releaseConversation(conversationId);
        replayCache.releaseConversation(conversationId);
        measurements.delete(conversationId);
        observed.release(conversationId);
        return true;
    };
    const cacheSnapshot = () => ({ sourcePorts: sourcePorts.size, sourceBytes: projectionCache.snapshot().bytes,
        indexConversations: compactionPort.cacheSnapshot().conversations, indexItems: compactionPort.cacheSnapshot().items });

    const confirmUnknownCleanup: ContextServerAdapter['confirmUnknownCleanup'] = async input => {
        if (service.compactor!.hasLocalCompaction(input.conversationId, { runningOnly: true })) return false;
        const capture = await compactionPort.inspect(input.conversationId);
        if (!service.compactor!.canReleaseCachedConversation(input.conversationId,
            { confirmedUnknownCandidateId: capture.candidateId ?? undefined })) return false;
        if (!await compactionPort.confirmUnknownExecutionCleanup(input)) return false;
        return releaseConversation(input.conversationId, capture.candidateId ?? undefined);
    };

    const reconcileCleanup: ContextServerAdapter['reconcileCleanup'] = async input => {
        if (service.compactor!.hasLocalCompaction(input.conversationId)) return false;
        const execution = await compactionPort.readExecutionForCleanup(input.conversationId);
        if (execution && execution.runId !== input.runId) return false;
        if (!releaseConversation(input.conversationId)) return false;
        const result = await compactionPort.reconcileExecutionCleanup(input);
        return result.state !== 'unconfirmed';
    };

    const controls = createContextServerControls({ port: compactionPort, service, model: compressionModel, now, readMeasurement: conversationId => measurements.get(conversationId),
        async validateRetrySource(candidate, pricingCompatibility) {
            const conversation = await options.store.getRecord({ conversationId: candidate.conversationId, kind: 'conversation', id: candidate.conversationId });
            const run = await options.store.getRecord(contextRunKey(candidate.conversationId, candidate.snapshot.runId));
            const failure = run?.value.failure as { acceptance?: string; error?: { details?: { executionProgress?: { currentOperation?: { acceptance?: string } } } } } | undefined;
            const knownDigestFailure = hasKnownDigestFailure(candidate, run?.value.kind);
            if (conversation?.value.state !== 'open' || conversation.value.activeRunId || run?.value.state !== 'failed'
                || run.value.runEpoch !== candidate.snapshot.runEpoch || contextRootBudgetId(run) !== candidate.snapshot.execution.rootBudgetId
                || !['released', 'not_needed'].includes(String(run.value.cleanupState))
                || (failure?.acceptance ?? failure?.error?.details?.executionProgress?.currentOperation?.acceptance) !== 'not_sent'
                    && !(run.value.kind === 'maintenance' && candidate.error?.details?.budgetReservationRejected === true && candidate.error.mayHaveStarted === false)
                    && !knownDigestFailure) {
                throw new ContextFault('HISTORY_STALE', '重试需要已正式重开的空闲会话及确定未发送、清理完成的原失败执行');
            }
            const original = candidate.snapshot.config.model;
            const profile = await options.provider.profiles.get(original.profileId ?? original.provider);
            if (!profile) throw new ContextFault('MODEL_STALE', '原压缩模型配置已不可用');
            const selected = await makeSelection({ profile, modelId: original.model, parameters: original.parameters },
                { profileId: original.profileId, modelId: original.model, parameters: original.parameters, maxOutputTokens: original.maxOutputTokens }, original.maxOutputTokens);
            let pricingProof: Pick<PricingCompatibilityRecord, 'previousCapabilityVersion' | 'currentCapabilityVersion' | 'previousEntry' | 'capabilityWithoutPricingHash' | 'priceEvidenceHash' | 'priceVersion'> | undefined;
            if (hashContext(selected) !== hashContext(original)) {
                const { entry } = await options.provider.models.get(original.profileId ?? original.provider, original.model);
                if (!pricingCompatibility || hashContext(pricingCompatibility.previousEntry) !== original.capabilityVersion
                    || pricingCompatibility.expectedCapabilityVersion !== selected.capabilityVersion
                    || hashContext(withoutPricing(pricingCompatibility.previousEntry)) !== hashContext(withoutPricing(entry))
                    || hashContext({ ...selected, capabilityVersion: original.capabilityVersion }) !== hashContext(original)
                    || entry.pricing.status !== 'supported' || !entry.pricing.value?.priceVersion) {
                    throw new ContextFault('MODEL_STALE', '原能力变化需明确的仅pricing兼容证据，其余冻结模型、参数和规则须保持');
                }
                pricingProof = { previousCapabilityVersion: original.capabilityVersion, currentCapabilityVersion: selected.capabilityVersion,
                    previousEntry: structuredClone(pricingCompatibility.previousEntry), capabilityWithoutPricingHash: hashContext(withoutPricing(entry)),
                    priceEvidenceHash: hashContext(entry.pricing), priceVersion: entry.pricing.value.priceVersion };
            } else if (pricingCompatibility && pricingCompatibility.expectedCapabilityVersion !== selected.capabilityVersion) {
                throw new ContextFault('MODEL_STALE', '显式指定的新计价目录版本已经变化');
            }
            const lineage = [candidate];
            for (let source = candidate; source.snapshot.retryOf;) {
                const previous = await compactionPort.getCandidate(candidate.conversationId, source.snapshot.retryOf.candidateId);
                if (!previous || lineage.some(entry => entry.candidateId === previous.candidateId)
                    || previous.snapshot.sourceManifestHash !== candidate.snapshot.sourceManifestHash
                    || previous.snapshot.sourcePrefixHash !== candidate.snapshot.sourcePrefixHash
                    || previous.snapshot.historyEpoch !== candidate.snapshot.historyEpoch
                    || previous.snapshot.parentViewRevision !== candidate.snapshot.parentViewRevision
                    || previous.snapshot.effectiveModelFingerprint !== candidate.snapshot.effectiveModelFingerprint) {
                    throw new ContextFault('SOURCE_GAP', '导入块的原候选来源链无效');
                }
                lineage.push(previous);
                source = previous;
            }
            await compressionModel.verifyCommittedChunks(candidate, lineage);
            const recovered = knownDigestFailure ? await compressionModel.recoverCommittedFailure(candidate, lineage) : undefined;
            if (pricingProof || recovered) return async retry => {
                if (recovered) {
                    retry.chunks.push(structuredClone(recovered));
                    await compactionPort.saveCandidate(structuredClone(retry));
                }
                if (!pricingProof) return;
                const snapshot = retry.snapshot;
                const value: PricingCompatibilityRecord = { ...pricingProof!, candidateId: retry.candidateId,
                    runId: snapshot.runId, runEpoch: snapshot.runEpoch, rootBudgetId: snapshot.execution.rootBudgetId,
                    historyEpoch: snapshot.historyEpoch, compressionGeneration: snapshot.compressionGeneration,
                    semanticModelFingerprint: snapshot.effectiveModelFingerprint };
                await controlStore.commitTransition({ expected: [{ key: pricingCompatibilityKey(retry.conversationId, retry.candidateId), revision: null }],
                    records: [{ key: pricingCompatibilityKey(retry.conversationId, retry.candidateId), revision: 1, value }] });
            };
        },
        async recoveryEstimator(candidate, execution) {
            if (!options.resolveRecoveryExecution) throw new ContextFault('CONFIG_INVALID', '恢复尚未接入真实完整请求构造');
            const { context, plan, tools } = await options.resolveRecoveryExecution(candidate, execution);
            const overrides = await options.resolveView?.(context, plan, { tools }) ?? {};
            return service.createCompactionEstimator({ ...overrides, conversationId: candidate.conversationId, context,
                adapter: plan.adapter, modelId: plan.modelId, parameters: plan.parameters, policy: candidate.snapshot.config.policy,
                dynamicContext: taskPlanDynamicContext(overrides, context, plan), targetEndpoint: overrides.targetEndpoint ?? plan.adapter.endpoint(plan.profile, plan.modelId),
                resolveHistoryIdentity: overrides.resolveHistoryIdentity ?? historyIdentity(candidate.conversationId),
                replayCache: overrides.readItem ? undefined : replayCache,
                resolveHistoricalToolResults: overrides.resolveHistoricalToolResults ?? createHistoricalToolResultResolver(options.store),
                readItem: overrides.readItem ?? ((item, bounds) => item.value !== undefined ? Promise.resolve(item.value) : readHistoryArtifact(options.store,
                    { conversationId: candidate.conversationId, item, maxReadBytes: bounds.maxReadBytes, signal: bounds.signal, mediaExpansion: item.kind === 'model_step' })),
                baseView: { ...(overrides.baseView ?? { protocol: plan.adapter.protocol }), tools } }, execution);
        },
        async withControl(capture, operation, configFingerprint, rebindOwnedWrites) {
            const state = await options.store.getRecord<ContextStateData>(contextStateKey(capture.conversationId));
            return controlWrites.run({ capture: structuredClone(capture), configFingerprint: configFingerprint ?? state?.value.configFingerprint ?? null, rebindOwnedWrites }, operation);
        },
        async resolveConfiguration(conversationId, budget, execution) {
            const conversation = await options.store.getRecord({ conversationId, kind: 'conversation', id: conversationId });
            if (!conversation) throw new ContextFault('HISTORY_STALE', '上下文状态所属会话不存在');
            const capture = await compactionPort.inspect(conversationId);
            const run = capture.execution ? await options.store.getRecord(contextRunKey(conversationId, capture.execution.runId)) : undefined;
            const conversationOptions = conversation.value.options as JsonObject | undefined;
            const runOptions = run?.value.options as JsonObject | undefined;
            const selectedOptions: Record<string, unknown> = { ...conversationOptions, ...runOptions,
                ...resolveLayeredModelSelection(runOptions, conversationOptions) };
            if (typeof selectedOptions.profileId !== 'string') return null;
            const profile = await options.provider.profiles.get(selectedOptions.profileId) as ProviderProfile | undefined;
            if (!profile) throw new ContextFault('MODEL_STALE', '当前会话API配置不可用');
            const modelId = typeof selectedOptions.modelId === 'string' ? selectedOptions.modelId : profile.defaultModel;
            if (!modelId) return null;
            const fresh = execution && !capture.execution;
            const { entry } = await modelFor(profile, modelId, null, fresh ? { role: '主模型' } : undefined);
            const mainWindow = !fresh && entry.contextWindow.value !== null ? entry.contextWindow.value : windowFor(entry, profile, '主模型');
            const parameters = selectedOptions.parameters && typeof selectedOptions.parameters === 'object' ? selectedOptions.parameters as JsonObject : {};
            const root = capture.execution ? await options.provider.ledger.read(contextRootBudgetId(run!)) : null;
            const interactive = root ? root.budget.mode === 'metered' : !budget || budget.costMode === 'metered';
            const runBudget = run?.value.budget as JsonObject | undefined;
            const requestedMaximum = runBudget?.maxOutputTokens ?? budget?.maxOutputTokens ?? parameters.maxOutputTokens
                ?? profile.parameterDefaults.maxOutputTokens
                ?? defaultOutputBudget(entry, interactive, selectedOptions.contextPolicy);
            if (!Number.isSafeInteger(requestedMaximum) || Number(requestedMaximum) < 1) throw new ContextFault('CONFIG_INVALID', '手动压缩最大输出须为正安全整数');
            const maximum = Math.min(Number(requestedMaximum), root?.budget.maxOutputTokens ?? Infinity);
            const compressionCeiling = root?.budget.maxOutputTokens
                ?? automaticRootOutputCeiling(maximum, interactive && budget?.maxOutputTokens === undefined);
            const current = { profile, modelId, parameters };
            const local = selectionFromOptions(selectedOptions.compressionModelSelection ?? selectedOptions.compressionModel);
            const frozen = capture.execution ? await compactionPort.readConfig(conversationId) : null;
            const globalSelection = profile.compressionModelRef ? { modelId: profile.compressionModelRef } : null;
            const policy = { ...options.policy, ...(selectedOptions.contextPolicy as Partial<ContextPolicy> | undefined) };
            const localWindowCap = typeof policy.localContextWindowTokens === 'number'
                && Number.isSafeInteger(policy.localContextWindowTokens) && policy.localContextWindowTokens > 0
                ? policy.localContextWindowTokens : undefined;
            const selectedModel = frozen ? null : await makeSelection(current, local ?? globalSelection ?? { profileId: profile.profileId, modelId },
                compressionCeiling, localWindowCap, fresh ? { role: '压缩模型' } : undefined);
            const config = frozen ?? freezeCompressionConfig({ currentModel: selectedModel!,
                ...(local ? { conversationModel: selectedModel! } : globalSelection ? { globalModel: selectedModel! } : {}),
                policy: interactiveChunkPolicy(policy, selectedModel!.contextWindow, !budget || budget.costMode === 'metered'),
                revision: profile.revision, rules: options.rules });
            return { config, limits: computeConversationContextLimits(mainWindow, maximum, config.policy) };
        } });

    const readPreparedEstimate = (input: { conversationId: string; view: NativeSendView; modelId: string }): ContextPreparedMeasurement | null => {
        const measurement = measurements.get(input.conversationId);
        if (!measurement || measurement.modelId !== input.modelId || measurement.viewHash !== hashContext(input.view)) return null;
        return structuredClone(measurement);
    };

    return { service, prepareView, postStep, bind, finishExecution, reconcileCleanup, confirmUnknownCleanup, releaseConversation, cacheSnapshot, readPreparedEstimate, compactionPort, compressionModel,
        getCompactionProgress: conversationId => service.compactor!.getCompactionProgress(conversationId),
        takeCompactionIntervals: (conversationId, runId, runEpoch) => service.compactor!.takeCompactionIntervals(conversationId, runId, runEpoch),
        recordCommittedInput: input => observed.record(input, measurements.get(input.conversationId)),
        preserveToolResult: toolDeliveries.preserve, ...controls };
}
