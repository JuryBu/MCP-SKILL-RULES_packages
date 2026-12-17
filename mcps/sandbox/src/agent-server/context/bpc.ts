import { randomUUID } from 'node:crypto';
import type { ReceiptKey } from '../storage/port.js';
import { AgentFault } from '../protocol.js';
import type { JsonObject } from '../protocol.js';
import type { CompactionCandidate, CompactionPort, CompactionReason, CompactionViewEstimator, ContextCapture, ContextEstimate, ContextLimits, ContextSourcePort,
    ExecutionLease, FrozenCompressionConfig, MaintenanceCallbacks, Publication, SchedulerCheckpoint, TokenCounter, CompressionModelPort, SummaryView } from './contracts.js';
import { backgroundInputTokens, backgroundTriggerTokens, checkContextGate, minimumLocalWindowTokens, totalContextTokens } from './budget.js';
import { freezeValue, hashContext } from './config.js';
import { checkAbort, contextFailure, ContextFault, ContextHistoryBuildLimit } from './errors.js';
import { factsOnlyCompressionResult, generateCompaction, prepareCompaction, previewCompaction, fitCompactionSummary,
    planSettledTruncationRecovery, validateCompressionResult, verifyManifestSources } from './compaction.js';
import type { CompactionPreview } from './compaction.js';
import { createSourceManifest, readSelectedHistory } from './rounds.js';
import { sealPublishedSummaryView, validatePublication } from './view.js';
import { applyPublishedHistoryFeedback } from './feedback.js';
import { captureCompletedFragments } from './completed-fragments.js';
import { awaitingTruncationSettlement, CompactionGeneration, revokeDrainedCompaction, sameExecution, waitForCompactionWork } from './compaction-drain.js';
import { recheckPublishedLimit, sameCapture } from './published-limit.js';
import { CompactionTimings } from './compaction-timing.js';

interface ActiveCompaction {
    candidate: CompactionCandidate;
    abort: AbortController;
    generation: CompactionGeneration;
    completion: Promise<CompactionCandidate>;
    settled: boolean;
    estimateCompaction?: CompactionViewEstimator;
    drain?: Promise<ContextExecutionCleanup>;
}

interface StartingCompaction {
    abort: AbortController;
    config: FrozenCompressionConfig;
    execution: ExecutionLease;
    candidateId: string;
    reason: CompactionReason;
    startedAt: string;
    settled: Promise<void>;
}

export interface CompactionHandle {
    candidateId: string;
    execution: ExecutionLease;
    completion: Promise<CompactionCandidate>;
}

export interface ContextExecutionCleanup {
    state: 'not_needed' | 'released' | 'unconfirmed';
    candidateId: string | null;
}

export interface CompactionProgress {
    candidateId: string;
    runId: string;
    runEpoch: number;
    reason: string;
    state: string;
    startedAt: string;
    completedChunks: number;
    inFlight: boolean;
    stopNewChunks: boolean;
}

const emptyCheckpoint = (): SchedulerCheckpoint => ({ state: 'idle', cooldownUntil: null, lastPublishStep: null,
    immediateRetriggers: 0, lastFailure: null, lastPublishRevision: null, lastRetriggeredRevision: null });

function pausedCompactionFault(failure: SchedulerCheckpoint['lastFailure']): AgentFault {
    if (failure?.mayHaveStarted === false) return failure.code.startsWith('CONTEXT_') || failure.code === 'BUDGET_REQUIRED'
        ? new ContextFault(failure.code, failure.message, failure.details) : new AgentFault(failure.code, failure.message, failure.details);
    return new ContextFault('ATTEMPT_UNKNOWN', '整理的原请求或发布结果尚未确认，请先核对原记录再继续', { failure }, true);
}

export class ContextCompactor {
    private readonly active = new Map<string, ActiveCompaction>();
    private readonly starting = new Map<string, StartingCompaction>();
    private readonly recovering = new Set<string>();
    private readonly checkpoints = new Map<string, SchedulerCheckpoint>();
    private readonly finishedMaintenance = new Map<string, { conversationId: string; result: 'published' | 'cancelled' | 'failed' | 'unknown' }>();
    private readonly stoppedBackground = new Set<string>();
    private readonly now: () => number;
    private readonly maxCachedConversations: number;
    private readonly timings: CompactionTimings;

    constructor(private readonly options: {
        port: CompactionPort;
        sources: ContextSourcePort;
        model: CompressionModelPort;
        maintenance?: MaintenanceCallbacks;
        countTokens?: TokenCounter;
        now?: () => number;
        maxCachedConversations?: number;
        runBackground?: <Value>(operation: () => Value) => Value;
    }) {
        this.now = options.now ?? Date.now;
        this.maxCachedConversations = options.maxCachedConversations ?? 16;
        this.timings = new CompactionTimings(this.maxCachedConversations * 4);
        if (!Number.isSafeInteger(this.maxCachedConversations) || this.maxCachedConversations < 1) throw new ContextFault('CONFIG_INVALID', 'Context调度缓存上限须为正安全整数');
    }

    canReleaseCachedConversation(conversationId: string, options: { confirmedUnknownCandidateId?: string } = {}): boolean {
        const active = this.active.get(conversationId);
        const confirmedUnknown = active?.candidate.state === 'unknown'
            && active.candidate.candidateId === options.confirmedUnknownCandidateId;
        if (this.starting.has(conversationId) || this.recovering.has(conversationId)
            || active && (!active.settled || ['snapshotting', 'generating', 'ready', 'publishing'].includes(active.candidate.state)
                || active.candidate.state === 'unknown' && !confirmedUnknown)) return false;
        return true;
    }

    releaseCachedConversation(conversationId: string, options: { confirmedUnknownCandidateId?: string } = {}): boolean {
        if (!this.canReleaseCachedConversation(conversationId, options)) return false;
        this.active.delete(conversationId);
        this.checkpoints.delete(conversationId);
        this.timings.release(conversationId);
        for (const [runId, owner] of this.finishedMaintenance) if (owner.conversationId === conversationId) this.finishedMaintenance.delete(runId);
        return true;
    }

    hasLocalCompaction(conversationId: string, options: { runningOnly?: boolean } = {}): boolean {
        const active = this.active.get(conversationId);
        return Boolean(active && (!options.runningOnly || !active.settled)) || this.starting.has(conversationId) || this.recovering.has(conversationId);
    }

    takeCompactionIntervals(conversationId: string, runId: string, runEpoch: number) {
        return this.timings.take(conversationId, runId, runEpoch);
    }

    getCompactionProgress(conversationId: string): CompactionProgress | null {
        const active = this.active.get(conversationId);
        if (active) {
            const { candidate, generation, abort } = active;
            return { candidateId: candidate.candidateId, runId: candidate.snapshot.runId, runEpoch: candidate.snapshot.runEpoch,
                reason: candidate.reason, state: candidate.state, startedAt: candidate.snapshot.createdAt,
                completedChunks: candidate.chunks.length, inFlight: generation.inFlight,
                stopNewChunks: generation.stopNewChunks || abort.signal.aborted };
        }
        const starting = this.starting.get(conversationId);
        return starting ? { candidateId: starting.candidateId, runId: starting.execution.runId, runEpoch: starting.execution.runEpoch,
            reason: starting.reason, state: 'snapshotting', startedAt: starting.startedAt, completedChunks: 0, inFlight: false,
            stopNewChunks: starting.abort.signal.aborted } : null;
    }

    private trimIdleCheckpoints(): void {
        for (const conversationId of this.checkpoints.keys()) {
            if (this.checkpoints.size <= this.maxCachedConversations) break;
            if (!this.active.has(conversationId) && !this.starting.has(conversationId)) this.checkpoints.delete(conversationId);
        }
    }

    private async checkpoint(conversationId: string): Promise<SchedulerCheckpoint> {
        let checkpoint = this.checkpoints.get(conversationId);
        if (!checkpoint) {
            checkpoint = await this.options.port.loadScheduler(conversationId) ?? emptyCheckpoint();
            this.checkpoints.set(conversationId, checkpoint);
            this.trimIdleCheckpoints();
        }
        if (checkpoint.state === 'cooldown' && (checkpoint.cooldownUntil ?? 0) <= this.now()) {
            checkpoint.state = 'idle';
            checkpoint.cooldownUntil = null;
            await this.persist(conversationId, checkpoint);
        }
        return checkpoint;
    }

    private async persist(conversationId: string, checkpoint: SchedulerCheckpoint): Promise<void> {
        this.checkpoints.set(conversationId, checkpoint);
        await this.options.port.saveScheduler(conversationId, structuredClone(checkpoint));
        this.trimIdleCheckpoints();
    }

    private executionKey(execution: ExecutionLease): string {
        return JSON.stringify([execution.conversationId, execution.runId, execution.runEpoch, execution.rootBudgetId]);
    }

    private stopBackground(execution: ExecutionLease): void {
        const key = this.executionKey(execution);
        this.stoppedBackground.delete(key);
        this.stoppedBackground.add(key);
        while (this.stoppedBackground.size > this.maxCachedConversations * 4) {
            this.stoppedBackground.delete(this.stoppedBackground.values().next().value!);
        }
    }

    private receipt(candidate: CompactionCandidate): ReceiptKey {
        return candidate.publicationReceiptKey ?? { principalId: 'sandbox-agent-runtime', clientId: 'context-compactor',
            conversationId: candidate.conversationId, clientCommandId: `publish:${candidate.candidateId}` };
    }

    async context(conversationId: string): Promise<{ capture: ContextCapture; scheduler: SchedulerCheckpoint; candidate: CompactionCandidate | null }> {
        const capture = await this.options.port.inspect(conversationId);
        const candidate = this.active.get(conversationId)?.candidate
            ?? (capture.candidateId ? await this.options.port.getCandidate(conversationId, capture.candidateId) : null);
        return { capture, scheduler: structuredClone(await this.checkpoint(conversationId)), candidate: candidate ? structuredClone(candidate) : null };
    }

    async preview(conversationId: string, config: FrozenCompressionConfig): Promise<CompactionPreview> {
        return previewCompaction(await captureCompletedFragments(this.options.port, await this.options.port.inspect(conversationId), config.policy), config);
    }

    async readView(conversationId: string, input?: { policy: import('./contracts.js').ContextPolicy; signal?: AbortSignal }): Promise<SummaryView> {
        if (input && this.options.port.ensureCommunicationWindow) return this.options.port.ensureCommunicationWindow({ conversationId, ...input });
        return (await this.options.port.inspect(conversationId)).view;
    }

    async start(input: { conversationId: string; config: FrozenCompressionConfig; execution: ExecutionLease; reason: CompactionReason;
        limits?: ContextLimits; estimateCompaction?: CompactionViewEstimator }): Promise<CompactionHandle> {
        if (input.reason === 'background' && this.stoppedBackground.has(this.executionKey(input.execution))) {
            throw new ContextFault('CANCELLED', '本次执行的后台压缩已停止新增');
        }
        if (this.active.has(input.conversationId) || this.starting.has(input.conversationId) || this.recovering.has(input.conversationId)) throw new ContextFault('COMPACTION_BUSY', '会话已有压缩所有者');
        const abort = new AbortController();
        const startedAt = this.now();
        const candidateId = randomUUID();
        let finishStarting: () => void = () => {};
        const settled = new Promise<void>(resolve => { finishStarting = resolve; });
        this.starting.set(input.conversationId, { abort, config: input.config, execution: input.execution, settled, candidateId,
            reason: input.reason, startedAt: new Date(startedAt).toISOString() });
        try {
            const checkpoint = await this.checkpoint(input.conversationId);
            checkAbort(abort.signal);
            if (checkpoint.state === 'hardPaused') throw pausedCompactionFault(checkpoint.lastFailure);
            if (input.reason === 'background' && checkpoint.state !== 'idle') throw new ContextFault('COMPACTION_PAUSED', '后台压缩处于冷却或熔断状态');
            await this.options.port.ensureCommunicationWindow?.({ conversationId: input.conversationId, policy: input.config.policy, signal: abort.signal });
            checkAbort(abort.signal);
            const current = await this.options.port.inspect(input.conversationId);
            if (current.candidateId) {
                const candidate = await this.options.port.getCandidate(input.conversationId, current.candidateId);
                if (candidate && ['snapshotting', 'generating', 'ready', 'publishing', 'unknown'].includes(candidate.state)) {
                    throw new ContextFault('COMPACTION_BUSY', '持久状态已有待处理压缩候选', { candidateId: candidate.candidateId });
                }
            }
            checkAbort(abort.signal);
            const capture = await this.options.port.claim({ conversationId: input.conversationId, expectedHistoryEpoch: current.historyEpoch,
                expectedViewRevision: current.viewRevision, expectedGeneration: current.compressionGeneration,
                compressionGeneration: randomUUID(), execution: input.execution });
            let candidate = await prepareCompaction({ port: this.options.port, sources: this.options.sources, capture,
                config: input.config, execution: input.execution, reason: input.reason, signal: abort.signal, candidateId, now: startedAt });
            if (input.estimateCompaction && input.limits) {
                const fixed = await input.estimateCompaction(candidate.snapshot, { coveredEndSeq: candidate.snapshot.coveredEndSeq, text: '', tokens: 0 }, abort.signal);
                const fixedInputTokens = totalContextTokens(fixed.estimate);
                const target = Math.min(input.limits.target, input.limits.inputBudget);
                const summaryBudget = Math.min(input.limits.summaryBudget, input.limits.inputBudget - fixedInputTokens - 1);
                if (summaryBudget <= 0) throw new ContextFault('SUMMARY_BUDGET', '保留原文、当前输入及工具schema已占满安全输入预算，摘要模型尚未调用',
                    { fixedInputTokens, target, inputBudget: input.limits.inputBudget, summaryBudget, conversationId: input.conversationId, historyEpoch: candidate.snapshot.historyEpoch,
                        appendSeq: candidate.snapshot.snapshotAppendSeq, nativeViewHash: fixed.nativeViewHash });
                candidate = { ...candidate, snapshot: freezeValue({ ...candidate.snapshot, requestBudget: { target, inputBudget: input.limits.inputBudget, summaryBudget, fixedInputTokens,
                    nativeViewHash: fixed.nativeViewHash, modelId: fixed.modelId, adapterVersion: fixed.adapterVersion } }) };
            }
            if (abort.signal.aborted) throw new ContextFault('CANCELLED', '压缩快照已取消');
            await this.options.port.saveCandidate(structuredClone(candidate));
            if (abort.signal.aborted) {
                await this.options.port.discardCandidate({ conversationId: input.conversationId, candidateId: candidate.candidateId,
                    generation: candidate.snapshot.compressionGeneration, state: 'cancelled' });
                throw new ContextFault('CANCELLED', '压缩快照已取消');
            }
            return this.run(candidate, capture, abort, input.estimateCompaction);
        } catch (error) {
            this.timings.record(input.execution, candidateId, startedAt, this.now());
            throw error;
        } finally { this.starting.delete(input.conversationId); finishStarting(); }
    }

    private run(candidate: CompactionCandidate, capture: ContextCapture, abort: AbortController, estimateCompaction?: CompactionViewEstimator): CompactionHandle {
        const startGeneration = () => this.startBackgroundGeneration(candidate, capture, abort, estimateCompaction);
        return this.options.runBackground ? this.options.runBackground(startGeneration) : startGeneration();
    }

    private startBackgroundGeneration(candidate: CompactionCandidate, capture: ContextCapture, abort: AbortController, estimateCompaction?: CompactionViewEstimator): CompactionHandle {
        const current = this.starting.get(candidate.conversationId);
        const startedAt = current?.candidateId === candidate.candidateId ? Date.parse(current.startedAt) : this.now();
        let settled = false;
        const generation = new CompactionGeneration();
        const completion = generateCompaction({ candidate, priorView: capture.view, port: this.options.port, sources: this.options.sources,
            model: this.options.model, signal: abort.signal, countTokens: this.options.countTokens, now: this.now, estimateCompaction, generation }).then(async result => {
            if (abort.signal.aborted || generation.stopNewChunks || candidate.publicationRevoked
                || this.active.get(candidate.conversationId)?.candidate !== candidate) return candidate;
            if (result.snapshot.execution.kind === 'maintenance') {
                await this.publish(candidate.conversationId, capture.stepSeq);
                await this.finishMaintenance(candidate, 'published');
            }
            return result;
        }).catch(async error => {
            if (generation.stopNewChunks) return candidate;
            let failure = error;
            if (!abort.signal.aborted && candidate.reason === 'background' && !candidate.pendingRequest
                && candidate.snapshot.execution.kind !== 'maintenance' && error instanceof ContextFault
                && !error.mayHaveStarted && (error.code === 'CONTEXT_CONFIG_INVALID' || error.code === 'CONTEXT_SUMMARY_BUDGET'
                    || error.code === 'CONTEXT_SOURCE_GAP' && error.details?.knownInvalidDigest === true
                        && candidate.state === 'failed' && candidate.error?.details?.knownInvalidDigest === true)) {
                const checkpoint = await this.checkpoint(candidate.conversationId);
                checkpoint.state = 'circuitBroken';
                checkpoint.lastFailure = contextFailure(error);
                await this.persist(candidate.conversationId, checkpoint);
                if (this.active.get(candidate.conversationId)?.candidate.candidateId === candidate.candidateId) {
                    this.active.delete(candidate.conversationId);
                }
                return candidate;
            }
            if (!abort.signal.aborted && candidate.reason === 'background' && !candidate.pendingRequest
                && error instanceof AgentFault && !error.mayHaveStarted && error.code === 'E_BACKGROUND_BUDGET_DEFERRED'
                && candidate.error?.details?.budgetReservationRejected === true) {
                try {
                    await this.options.port.discardCandidate({ conversationId: candidate.conversationId, candidateId: candidate.candidateId,
                        generation: candidate.snapshot.compressionGeneration, state: 'discarded' });
                    candidate.state = 'discarded';
                    const checkpoint = await this.checkpoint(candidate.conversationId);
                    checkpoint.state = 'idle';
                    checkpoint.lastFailure = candidate.error;
                    await this.persist(candidate.conversationId, checkpoint);
                    if (this.active.get(candidate.conversationId)?.candidate.candidateId === candidate.candidateId) {
                        this.active.delete(candidate.conversationId);
                    }
                    return candidate;
                } catch {
                    failure = new ContextFault('COMMIT_UNKNOWN', '后台预算延期的候选收尾尚未确认',
                        { candidateId: candidate.candidateId, budgetDeferralCleanup: true }, true);
                    candidate.state = 'unknown';
                    candidate.error = contextFailure(failure);
                    await this.options.port.saveCandidate(structuredClone(candidate)).catch(() => {});
                }
            }
            if (!abort.signal.aborted) {
                const checkpoint = await this.checkpoint(candidate.conversationId);
                if (generation.stopNewChunks) return candidate;
                checkpoint.lastFailure = contextFailure(failure);
                checkpoint.state = 'hardPaused';
                await this.persist(candidate.conversationId, checkpoint);
                if (candidate.snapshot.execution.kind === 'maintenance') await this.finishMaintenance(candidate,
                    candidate.state === 'unknown' ? 'unknown' : 'failed');
            }
            throw failure;
        }).finally(() => {
            settled = true;
            this.timings.record(candidate.snapshot.execution, candidate.candidateId, startedAt, this.now());
        });
        this.active.set(candidate.conversationId, { candidate, abort, generation, completion, estimateCompaction, get settled() { return settled; } });
        void completion.catch(() => {});
        return { candidateId: candidate.candidateId, execution: candidate.snapshot.execution, completion };
    }

    private async finishMaintenance(candidate: CompactionCandidate, result: 'published' | 'cancelled' | 'failed' | 'unknown'): Promise<void> {
        const previous = this.finishedMaintenance.get(candidate.snapshot.runId);
        if (candidate.snapshot.execution.kind !== 'maintenance' || previous && (previous.result !== 'unknown' || result === 'unknown')) return;
        if (!this.options.maintenance) throw new ContextFault('CONFIG_INVALID', '维护run缺少结束与清理回调');
        await this.options.maintenance.finishRun({ execution: candidate.snapshot.execution, result, ...(candidate.error ? { failure: candidate.error } : {}) });
        this.finishedMaintenance.set(candidate.snapshot.runId, { conversationId: candidate.conversationId, result });
        while (this.finishedMaintenance.size > this.maxCachedConversations * 4) this.finishedMaintenance.delete(this.finishedMaintenance.keys().next().value!);
    }

    async manual(input: { conversationId: string; config: FrozenCompressionConfig; budget?: JsonObject; operationId?: string }): Promise<{ preview: CompactionPreview; handle: CompactionHandle | null }> {
        const capture = await captureCompletedFragments(this.options.port, await this.options.port.inspect(input.conversationId), input.config.policy);
        const preview = previewCompaction(capture, input.config);
        if (!preview.roundIds.length) return { preview, handle: null };
        let execution = capture.execution;
        if (!execution) {
            if (!this.options.maintenance) throw new ContextFault('BUDGET_REQUIRED', '空闲压缩需要维护run及独立根预算，预览已保留', { preview });
            try { execution = await this.options.maintenance.createRun({ conversationId: input.conversationId, config: input.config,
                ...(input.budget ? { budget: input.budget } : {}), ...(input.operationId ? { operationId: input.operationId } : {}) }); }
            catch (error) {
                if (error instanceof Error && 'code' in error && error.code === 'BUDGET_REQUIRED') throw new ContextFault('BUDGET_REQUIRED', error.message, { preview });
                throw error;
            }
        }
        try {
            if (capture.execution === null && (execution.kind !== 'maintenance' || execution.roundId !== null)) {
                throw new ContextFault('CONFIG_INVALID', '空闲压缩回调须创建无人工轮的维护run');
            }
            const config = execution.kind === 'maintenance' && this.options.maintenance?.prepareRun
                ? await this.options.maintenance.prepareRun({ execution, config: input.config }) : input.config;
            return { preview, handle: await this.start({ conversationId: input.conversationId, config, execution, reason: 'manual' }) };
        }
        catch (error) {
            if (capture.execution === null && execution.kind === 'maintenance' && this.options.maintenance) {
                const failure = contextFailure(error);
                await this.options.maintenance.finishRun({ execution,
                    result: failure.code === 'CONTEXT_CANCELLED' ? 'cancelled' : 'failed', failure });
            }
            throw error;
        }
    }

    async publish(conversationId: string, stepSeq: number, receiptKey?: ReceiptKey, estimateCompaction?: CompactionViewEstimator): Promise<Publication | null> {
        const active = this.active.get(conversationId);
        const capture = await this.options.port.inspect(conversationId);
        const candidate = active?.candidate ?? (capture.candidateId ? await this.options.port.getCandidate(conversationId, capture.candidateId) : null);
        if (!candidate) return null;
        if (candidate.state === 'published') return this.options.port.getPublication(this.receipt(candidate));
        if (candidate.publicationRevoked || active?.generation.stopNewChunks) return null;
        if (candidate.state !== 'ready') return null;
        if (receiptKey && receiptKey.conversationId !== conversationId) throw new ContextFault('CONFIG_INVALID', '发布回执必须属于当前会话');
        const startedAt = this.now();
        try {
            return await this.publishReady(candidate, capture, active, stepSeq, receiptKey, estimateCompaction);
        } finally {
            this.timings.record(candidate.snapshot.execution, candidate.candidateId, startedAt, this.now());
        }
    }

    private async publishReady(candidate: CompactionCandidate, capture: ContextCapture, active: ActiveCompaction | undefined,
        stepSeq: number, receiptKey?: ReceiptKey, estimateCompaction?: CompactionViewEstimator): Promise<Publication | null> {
        const { conversationId } = candidate;
        await verifyManifestSources(candidate.snapshot.manifest, this.options.sources, candidate.snapshot.config.policy.readFrameBytes, active?.abort.signal);
        validatePublication(candidate, capture, candidate.snapshot.manifest.prefixHash);
        if (!candidate.coverage?.completeRoundIds.length || !candidate.nextView || !candidate.batch
            || candidate.nextView.coveredEndSeq !== candidate.coverage.coveredEndSeq || candidate.batch.lastSeq !== candidate.coverage.coveredEndSeq) {
            throw new ContextFault('SOURCE_GAP', '候选尚未形成真实连续覆盖视图');
        }
        if (candidate.snapshot.requestBudget) {
            const estimator = estimateCompaction ?? active?.estimateCompaction;
            if (!estimator) throw new ContextFault('CONFIG_INVALID', '带原生请求预算的候选发布需要当前只读完整请求估计');
            const fitted = await fitCompactionSummary({ snapshot: candidate.snapshot, nodes: candidate.nextView.nodes,
                coveredEndSeq: candidate.nextView.coveredEndSeq, countTokens: this.options.countTokens,
                summaryBudget: candidate.nextView.summaryBudget, estimateCompaction: estimator, signal: active?.abort.signal,
                communicationWindow: candidate.nextView.communicationWindow });
            candidate.nextView = freezeValue({ ...candidate.nextView, summaryBudget: fitted.budget, renderedLevels: fitted.rendered.levels,
                ...(fitted.rendered.communicationRendering ? { communicationRendering: fitted.rendered.communicationRendering } : {}),
                ...(fitted.fitEvidence ? { fitEvidence: fitted.fitEvidence } : {}) });
        }
        const feedback = await this.options.port.readHistoryFeedback?.({ conversationId, historyEpoch: candidate.snapshot.historyEpoch,
            nodes: candidate.nextView.nodes });
        if (active?.generation.stopNewChunks) return null;
        candidate.nextView = sealPublishedSummaryView(feedback ? applyPublishedHistoryFeedback(candidate.nextView, feedback, stepSeq) : candidate.nextView,
            candidate.snapshot.config.policy, candidate.nextView.summaryBudget, this.options.countTokens);
        candidate.publicationReceiptKey = receiptKey ?? this.receipt(candidate);
        await this.options.port.saveCandidate(structuredClone(candidate));
        if (active?.generation.stopNewChunks) return null;
        const ready = structuredClone(candidate);
        candidate.state = 'publishing';
        let publication: Publication;
        try { publication = await this.options.port.publishCandidate({ candidate: ready, receiptKey: this.receipt(candidate) }); }
        catch (error) {
            if (error instanceof AgentFault && !error.mayHaveStarted) {
                if (active?.abort.signal.aborted) {
                    await this.options.port.discardCandidate({ conversationId, candidateId: candidate.candidateId,
                        generation: candidate.snapshot.compressionGeneration, state: 'cancelled' });
                    candidate.state = 'cancelled';
                    const cancelled = await this.checkpoint(conversationId);
                    cancelled.state = (cancelled.cooldownUntil ?? 0) > this.now() ? 'cooldown' : 'idle';
                    cancelled.lastFailure = null;
                    await this.persist(conversationId, cancelled);
                    this.active.delete(conversationId);
                    throw new ContextFault('CANCELLED', '候选在发布提交前已取消');
                }
                candidate.state = 'ready';
                if (['CONTEXT_HISTORY_STALE', 'CONTEXT_PARENT_STALE', 'CONTEXT_MODEL_STALE'].includes(error.code)) this.active.delete(conversationId);
                throw error;
            }
            const known = await this.options.port.getPublication(this.receipt(candidate)).catch(() => null);
            if (known) publication = known;
            else {
                candidate.state = 'unknown';
                candidate.error = { code: 'CONTEXT_COMMIT_UNKNOWN', message: '发布尚未取得原事务回执，需要查询后恢复', mayHaveStarted: true,
                    details: { cause: contextFailure(error), receiptKey: this.receipt(candidate) } };
                await this.options.port.saveCandidate(structuredClone(candidate));
                const checkpoint = await this.checkpoint(conversationId);
                checkpoint.state = 'hardPaused';
                checkpoint.lastFailure = candidate.error;
                await this.persist(conversationId, checkpoint);
                throw new ContextFault('COMMIT_UNKNOWN', candidate.error.message, candidate.error.details, true);
            }
        }
        candidate.state = 'published';
        candidate.publishedViewRevision = publication.viewRevision;
        const checkpoint = await this.checkpoint(conversationId);
        if (checkpoint.state === 'idle' && checkpoint.lastPublishRunId !== candidate.snapshot.runId) {
            checkpoint.immediateRetriggers = 0;
        }
        checkpoint.lastPublishRunId = candidate.snapshot.runId;
        checkpoint.lastPublishStep = stepSeq;
        checkpoint.lastPublishRevision = publication.viewRevision;
        if (checkpoint.state === 'hardPaused' && ['CONTEXT_ATTEMPT_UNKNOWN', 'CONTEXT_COMMIT_UNKNOWN'].includes(checkpoint.lastFailure?.code ?? '')) {
            checkpoint.state = (checkpoint.cooldownUntil ?? 0) > this.now() ? 'cooldown' : 'idle';
        }
        checkpoint.lastFailure = null;
        await this.persist(conversationId, checkpoint);
        if (active?.candidate.candidateId === candidate.candidateId) this.active.delete(conversationId);
        this.options.sources.releaseCached?.([...candidate.snapshot.manifest.blocks, ...candidate.snapshot.referenceBlocks]);
        return publication;
    }

    async cancel(conversationId: string, options: { human?: boolean } = {}): Promise<{ state: 'cancelled' | 'unknown' | 'idle'; cooldownUntil: number | null }> {
        const capture = await this.options.port.inspect(conversationId);
        const active = this.active.get(conversationId);
        const candidate = active?.candidate ?? (capture.candidateId ? await this.options.port.getCandidate(conversationId, capture.candidateId) : null);
        const checkpoint = await this.checkpoint(conversationId);
        if (!candidate || ['published', 'discarded', 'cancelled'].includes(candidate.state)) {
            const starting = this.starting.get(conversationId);
            if (!starting) return { state: 'idle', cooldownUntil: checkpoint.cooldownUntil };
            starting.abort.abort();
            if (options.human ?? true) {
                checkpoint.state = 'cooldown';
                checkpoint.cooldownUntil = this.now() + starting.config.policy.cooldownMs;
                await this.persist(conversationId, checkpoint);
            }
            return { state: 'cancelled', cooldownUntil: checkpoint.cooldownUntil };
        }
        this.starting.get(conversationId)?.abort.abort();
        candidate.publicationRevoked ??= { reason: 'cancelled', revokedAt: new Date(this.now()).toISOString(),
            pendingAttemptId: candidate.pendingRequest?.attemptId ?? null };
        active?.abort.abort();
        this.options.sources.releaseCached?.([...candidate.snapshot.manifest.blocks, ...candidate.snapshot.referenceBlocks]);
        if (options.human ?? true) checkpoint.cooldownUntil = this.now() + candidate.snapshot.config.policy.cooldownMs;
        let confirmation: 'cancelled' | 'completed' | 'unknown' = 'cancelled';
        if (candidate.pendingRequest) confirmation = await this.options.model.cancel(candidate.pendingRequest).catch(() => 'unknown' as const);
        if (confirmation === 'unknown' || candidate.state === 'publishing' || (candidate.state === 'unknown' && !candidate.pendingRequest)) {
            const originalFailure = candidate.state === 'unknown' ? candidate.error : null;
            candidate.state = 'unknown';
            const cancellation = { code: 'CONTEXT_ATTEMPT_UNKNOWN', message: '取消回执或原发布结果尚未查明', mayHaveStarted: true,
                ...(candidate.pendingRequest ? { attemptId: candidate.pendingRequest.attemptId } : {}) };
            candidate.error = originalFailure ? { ...originalFailure, mayHaveStarted: true,
                details: { ...originalFailure.details, cancellation } } : cancellation;
            await this.options.port.saveCandidate(structuredClone(candidate));
            checkpoint.state = 'hardPaused';
            checkpoint.lastFailure = candidate.error;
            await this.persist(conversationId, checkpoint);
            await this.finishMaintenance(candidate, 'unknown');
            return { state: 'unknown', cooldownUntil: checkpoint.cooldownUntil };
        }
        candidate.state = 'cancelled';
        await this.options.port.discardCandidate({ conversationId, candidateId: candidate.candidateId,
            generation: candidate.snapshot.compressionGeneration, state: 'cancelled' });
        if (options.human ?? true) {
            checkpoint.state = 'cooldown';
            checkpoint.cooldownUntil = this.now() + candidate.snapshot.config.policy.cooldownMs;
        }
        await this.persist(conversationId, checkpoint);
        this.active.delete(conversationId);
        await this.finishMaintenance(candidate, 'cancelled');
        return { state: 'cancelled', cooldownUntil: checkpoint.cooldownUntil };
    }

    async restart(conversationId: string): Promise<void> {
        const checkpoint = await this.checkpoint(conversationId);
        const failure = checkpoint.lastFailure;
        const quotaText = failure ? JSON.stringify({ code: failure.code, details: failure.details }) : '';
        if (/QUOTA|CREDIT|INSUFFICIENT_BALANCE|PAYMENT|BILLING|insufficient_quota|quota_exceeded|"httpStatus":402/i.test(quotaText)) {
            throw new ContextFault('MODEL_REQUESTS_STOPPED', '额度错误已停止本窗口新增模型请求，保留原错误和预算状态', { failure });
        }
        const capture = await this.options.port.inspect(conversationId);
        const active = this.active.get(conversationId);
        const candidate = active?.candidate ?? (capture.candidateId ? await this.options.port.getCandidate(conversationId, capture.candidateId) : null);
        if (candidate && ['snapshotting', 'generating', 'ready', 'publishing', 'unknown'].includes(candidate.state)) {
            throw new ContextFault(candidate.state === 'unknown' ? 'ATTEMPT_UNKNOWN' : 'COMPACTION_BUSY', '先核实或取消原候选，再重启压缩');
        }
        this.active.delete(conversationId);
        await this.persist(conversationId, emptyCheckpoint());
    }

    async invalidate(conversationId: string, reason: NonNullable<CompactionCandidate['publicationRevoked']>['reason']): Promise<CompactionCandidate | null> {
        this.starting.get(conversationId)?.abort.abort();
        const capture = await this.options.port.inspect(conversationId);
        const active = this.active.get(conversationId);
        const candidate = active?.candidate ?? (capture.candidateId ? await this.options.port.getCandidate(conversationId, capture.candidateId) : null);
        if (!candidate || ['published', 'cancelled', 'discarded'].includes(candidate.state)) return candidate;
        if (candidate.state === 'publishing') throw new ContextFault('COMMIT_UNKNOWN', '先核原发布回执，再撤销候选发布资格', undefined, true);
        candidate.publicationRevoked ??= { reason, revokedAt: new Date(this.now()).toISOString(), pendingAttemptId: candidate.pendingRequest?.attemptId ?? null };
        active?.abort.abort();
        if (candidate.pendingRequest) {
            await this.options.model.cancel(candidate.pendingRequest).catch(() => 'unknown');
            candidate.state = 'unknown';
            candidate.error = { code: 'CONTEXT_ATTEMPT_UNKNOWN', message: '候选发布资格已撤销；原attempt费用与结果沿原身份继续核对',
                mayHaveStarted: true, attemptId: candidate.pendingRequest.attemptId };
            if (!this.options.port.revokeCandidatePublication) {
                await this.options.port.saveCandidate(structuredClone(candidate));
                throw new ContextFault('ATTEMPT_UNKNOWN', '存储尚未接入保留原费用未知的发布资格撤销事务', { candidateId: candidate.candidateId }, true);
            }
        } else candidate.state = 'discarded';
        if (this.options.port.revokeCandidatePublication) await this.options.port.revokeCandidatePublication(structuredClone(candidate));
        else await this.options.port.discardCandidate({ conversationId, candidateId: candidate.candidateId,
            generation: candidate.snapshot.compressionGeneration, state: 'discarded' });
        if (this.active.get(conversationId) === active) this.active.delete(conversationId);
        this.options.sources.releaseCached?.([...candidate.snapshot.manifest.blocks, ...candidate.snapshot.referenceBlocks]);
        return structuredClone(candidate);
    }

    async beforeRequest(input: { conversationId: string; execution: ExecutionLease; config: FrozenCompressionConfig;
        stepSeq: number; limits: ContextLimits; estimateCompaction?: CompactionViewEstimator;
        estimate(): Promise<ContextEstimate> }): Promise<{ estimate: ContextEstimate; inputTokens: number; backgroundCandidateId: string | null }> {
        let checkpoint = await this.checkpoint(input.conversationId);
        if (checkpoint.state === 'hardPaused' && checkpoint.lastFailure?.code === 'CONTEXT_CONFIG_INVALID'
            && !checkpoint.lastFailure.mayHaveStarted) {
            const capture = await this.options.port.inspect(input.conversationId);
            const candidate = capture.candidateId ? await this.options.port.getCandidate(input.conversationId, capture.candidateId) : null;
            if (candidate?.state === 'failed' && !candidate.pendingRequest
                && candidate.error?.code === 'CONTEXT_CONFIG_INVALID' && !candidate.error.mayHaveStarted) {
                checkpoint.state = 'circuitBroken';
                await this.persist(input.conversationId, checkpoint);
                if (this.active.get(input.conversationId)?.candidate.candidateId === candidate.candidateId) this.active.delete(input.conversationId);
            }
        }
        if (checkpoint.state === 'hardPaused') {
            const failure = checkpoint.lastFailure;
            if (failure?.mayHaveStarted !== false) throw pausedCompactionFault(failure);
            const pause = pausedCompactionFault(failure);
            if (failure.code === 'CONTEXT_SUMMARY_BUDGET' && failure.details?.estimate) {
                const result = await recheckPublishedLimit(input, this.options.port, checkpoint, () =>
                    this.checkpoints.get(input.conversationId) === checkpoint && checkpoint.lastFailure === failure
                    && !this.hasLocalCompaction(input.conversationId)).catch(error => {
                    if (error instanceof ContextHistoryBuildLimit) throw pause;
                    throw error;
                });
                if (result) {
                    this.checkpoints.set(input.conversationId, result.checkpoint);
                    return { estimate: result.estimate, inputTokens: result.inputTokens, backgroundCandidateId: null };
                }
                throw pause;
            }
            if (failure?.details?.budgetReservationRejected === true && !failure.mayHaveStarted
                && ['E_BUDGET_EXCEEDED', 'E_GLOBAL_BUDGET_EXCEEDED'].includes(failure.code)) {
                throw pause;
            }
            const before = await this.options.port.inspect(input.conversationId);
            const candidate = before.candidateId ? await this.options.port.getCandidate(input.conversationId, before.candidateId) : null;
            if (candidate?.pendingRequest || candidate?.state === 'unknown' || candidate?.state === 'publishing') {
                throw new ContextFault('ATTEMPT_UNKNOWN', '整理仍有未确认的请求或发布，需先核对原记录',
                    { candidateId: before.candidateId, attemptId: candidate.pendingRequest?.attemptId }, true);
            }
            if (!before.execution || !sameExecution(before.execution, input.execution)
                || before.candidateId && (!candidate || !['failed', 'cancelled', 'discarded', 'published'].includes(candidate.state))
                || this.hasLocalCompaction(input.conversationId, { runningOnly: true })) throw pause;
            const estimate = await input.estimate().catch(error => {
                if (error instanceof ContextHistoryBuildLimit) throw pause;
                throw error;
            });
            const gate = checkContextGate(estimate, input.limits);
            if (!gate.allowed) throw pause;
            const after = await this.options.port.inspect(input.conversationId);
            if (!sameCapture(before, after) || this.checkpoints.get(input.conversationId) !== checkpoint
                || checkpoint.lastFailure !== failure || this.hasLocalCompaction(input.conversationId, { runningOnly: true })) {
                throw new ContextFault('HISTORY_STALE', '重估缩小后的输入时，历史或整理状态已变化，请按当前内容重估');
            }
            return { estimate, inputTokens: gate.inputTokens, backgroundCandidateId: null };
        }
        const previous = this.active.get(input.conversationId)?.candidate;
        if (previous && previous.snapshot.effectiveModelFingerprint !== input.config.modelFingerprint) {
            await this.invalidate(input.conversationId, 'model_changed');
        }
        await this.publish(input.conversationId, input.stepSeq, undefined, input.estimateCompaction);
        const measure = async () => {
            const estimate = await input.estimate();
            return { estimate, gate: checkContextGate(estimate, input.limits) };
        };
        let measured = await measure().catch(error => {
            if (error instanceof ContextHistoryBuildLimit) return { buildLimit: error };
            throw error;
        });
        if ('buildLimit' in measured || !measured.gate.allowed) {
            const active = this.active.get(input.conversationId);
            if (active) {
                if (this.options.port.revokeCandidatePublication && active.candidate.state !== 'publishing') {
                    await this.invalidate(input.conversationId, 'hard_takeover');
                } else {
                    const cancellation = await this.cancel(input.conversationId, { human: false });
                    if (cancellation.state === 'unknown') throw new ContextFault('ATTEMPT_UNKNOWN', '原后台attempt尚未结清，硬压缩保持阻塞', undefined, true);
                }
            }
            const capture = await this.options.port.inspect(input.conversationId);
            if ('buildLimit' in measured) {
                const { history } = measured.buildLimit;
                if (history.historyEpoch !== capture.historyEpoch || history.appendSeq !== capture.appendSeq
                    || history.viewRevision !== capture.viewRevision) throw new ContextFault('HISTORY_STALE', '整理前历史已更新，需要按当前历史重新构建');
            }
            const preview = previewCompaction(await captureCompletedFragments(this.options.port, capture, input.config.policy), input.config);
            if (!preview.roundIds.length) {
                if ('buildLimit' in measured) throw new ContextFault('INPUT_BUDGET',
                    `${measured.buildLimit.message}，且没有可整理的旧轮。请拆分或缩短当前输入，原文和已完成的工具结果仍保留。`,
                    { ...measured.buildLimit.details, activeRoundId: capture.activeRoundId, retainedRoundIds: preview.retainedRoundIds });
                const { estimate, gate } = measured;
                const minimum = minimumLocalWindowTokens(gate.inputTokens, input.limits, input.config.policy);
                const hint = minimum === null
                    ? '请分批发送剩余内容，或选择可用窗口更大的模型。'
                    : `按本次输入和输出预留，单对话窗口至少需 ${minimum} token。请调大或取消本地窗口限制，留出后续空间。`;
                throw new ContextFault('ACTIVE_ROUND_TOO_LARGE',
                    `当前输入按 ${gate.inputTokens} token 计算，需小于 ${input.limits.inputBudget}，没有可整理的旧轮。${hint}已完成的工具结果保留，无需重做。`,
                    { activeRoundId: capture.activeRoundId, retainedRoundIds: preview.retainedRoundIds, keepCompleteRounds: input.config.policy.keepCompleteRounds,
                        inputTokens: gate.inputTokens, inputBudget: input.limits.inputBudget, target: input.limits.target, limits: input.limits,
                        estimate, estimateConfidence: estimate.confidence, localContextWindowTokens: input.config.policy.localContextWindowTokens,
                        minimumLocalContextWindowTokens: minimum,
                        recovery: [minimum === null ? 'select_model_with_larger_verified_window' : 'clear_or_raise_explicit_local_window_limit',
                            'reduce_or_split_unconsumed_input', 'keep_completed_tool_results_and_artifacts'] });
            }
            const handle = await this.start({ conversationId: input.conversationId, config: input.config, execution: input.execution, reason: 'hard',
                limits: input.limits, estimateCompaction: input.estimateCompaction });
            await handle.completion;
            await this.publish(input.conversationId, input.stepSeq, undefined, input.estimateCompaction);
            measured = await measure();
            const { estimate, gate } = measured;
            if (!gate.allowed) {
                checkpoint = await this.checkpoint(input.conversationId);
                checkpoint.state = 'hardPaused';
                checkpoint.lastFailure = { code: 'CONTEXT_SUMMARY_BUDGET', message: `压缩后完整输入${gate.inputTokens} token达到或超过有效输入预算${input.limits.inputBudget}，压缩目标为${input.limits.target}，暂停相同输入的自动重生成`,
                    mayHaveStarted: false, details: { estimate, inputTokens: gate.inputTokens, inputBudget: input.limits.inputBudget, target: input.limits.target } };
                await this.persist(input.conversationId, checkpoint);
                throw new ContextFault('SUMMARY_BUDGET', checkpoint.lastFailure.message, checkpoint.lastFailure.details);
            }
        }
        const { estimate, gate } = measured;
        const background = await this.postStep({ ...input, estimate });
        return { estimate, inputTokens: gate.inputTokens, backgroundCandidateId: background.backgroundCandidateId };
    }

    async postStep(input: { conversationId: string; execution: ExecutionLease; config: FrozenCompressionConfig;
        stepSeq: number; limits: ContextLimits; estimate: ContextEstimate; estimateCompaction?: CompactionViewEstimator }): Promise<{ backgroundCandidateId: string | null }> {
        const executionKey = this.executionKey(input.execution);
        if (this.stoppedBackground.has(executionKey)) return { backgroundCandidateId: null };
        const checkpoint = await this.checkpoint(input.conversationId);
        if (this.stoppedBackground.has(executionKey)) return { backgroundCandidateId: null };
        if (checkpoint.lastFailure?.code === 'E_BACKGROUND_BUDGET_DEFERRED'
            && checkpoint.lastFailure.details?.rootBudgetId === input.execution.rootBudgetId) {
            return { backgroundCandidateId: this.active.get(input.conversationId)?.candidate.candidateId ?? null };
        }
        const gate = checkContextGate(input.estimate, input.limits);
        const trigger = backgroundTriggerTokens(input.limits, input.config.policy);
        const reserveReached = gate.inputTokens >= trigger && gate.remaining <= input.limits.margin;
        if (gate.allowed && (reserveReached || backgroundInputTokens(input.estimate) >= trigger)
            && checkpoint.state === 'idle' && !this.active.has(input.conversationId) && !this.starting.has(input.conversationId) && !this.recovering.has(input.conversationId)) {
            const preview = await this.preview(input.conversationId, input.config);
            if (!preview.roundIds.length || this.stoppedBackground.has(executionKey) || this.checkpoints.get(input.conversationId) !== checkpoint
                || checkpoint.state !== 'idle' || this.active.has(input.conversationId) || this.starting.has(input.conversationId)
                || this.recovering.has(input.conversationId)) {
                return { backgroundCandidateId: this.active.get(input.conversationId)?.candidate.candidateId ?? null };
            }
            if (checkpoint.lastPublishRunId && checkpoint.lastPublishRunId !== input.execution.runId) {
                checkpoint.immediateRetriggers = 0;
            } else if (checkpoint.lastPublishStep !== null && input.stepSeq >= checkpoint.lastPublishStep
                && input.stepSeq - checkpoint.lastPublishStep <= input.config.policy.immediateRetriggerSteps
                && checkpoint.lastRetriggeredRevision !== checkpoint.lastPublishRevision) {
                checkpoint.immediateRetriggers++;
                checkpoint.lastRetriggeredRevision = checkpoint.lastPublishRevision;
            } else if (checkpoint.lastPublishStep !== null && input.stepSeq - checkpoint.lastPublishStep > input.config.policy.immediateRetriggerSteps) checkpoint.immediateRetriggers = 0;
            if (checkpoint.immediateRetriggers >= input.config.policy.immediateRetriggerLimit) checkpoint.state = 'circuitBroken';
            await this.persist(input.conversationId, checkpoint);
            if (checkpoint.state === 'idle' && !this.stoppedBackground.has(executionKey)) {
                try {
                    await this.start({ conversationId: input.conversationId, config: input.config, execution: input.execution, reason: 'background',
                        limits: input.limits, estimateCompaction: input.estimateCompaction });
                } catch (error) {
                    if (!(error instanceof ContextFault) || error.code !== 'CONTEXT_SUMMARY_BUDGET'
                        || typeof error.details?.fixedInputTokens !== 'number') throw error;
                    checkpoint.lastFailure = contextFailure(error);
                    await this.persist(input.conversationId, checkpoint);
                }
            }
        }
        return { backgroundCandidateId: this.active.get(input.conversationId)?.candidate.candidateId ?? null };
    }

    private async settleOwnedCompaction(conversationId: string, execution: ExecutionLease, signal?: AbortSignal): Promise<boolean> {
        while (true) {
            const starting = this.starting.get(conversationId);
            const active = this.active.get(conversationId);
            const snapshot = starting && sameExecution(starting.execution, execution) ? starting : undefined;
            const generation = active && sameExecution(active.candidate.snapshot.execution, execution) ? active : undefined;
            const pending = snapshot?.settled ?? generation?.completion;
            if (!pending) return true;
            const remaining = Date.parse(execution.deadlineAt) - this.now();
            if (!await waitForCompactionWork(pending, remaining, signal)) return false;
            if (!snapshot) return !signal?.aborted && Date.parse(execution.deadlineAt) > this.now();
        }
    }

    private async finishFailedBackground(conversationId: string, execution: ExecutionLease, signal?: AbortSignal): Promise<ContextExecutionCleanup | null> {
        if (conversationId !== execution.conversationId) return { state: 'not_needed', candidateId: null };
        this.stopBackground(execution);
        const active = this.active.get(conversationId);
        if (active) {
            if (active.candidate.reason !== 'background' || !sameExecution(active.candidate.snapshot.execution, execution)) return null;
            active.generation.requestStop();
            active.drain ??= this.drainBackgroundCandidate(execution, active.candidate.candidateId, active, signal);
            return active.drain;
        }
        const starting = this.starting.get(conversationId);
        if (starting) {
            if (starting.reason !== 'background' || !sameExecution(starting.execution, execution)) return null;
            starting.abort.abort();
            if (!await waitForCompactionWork(starting.settled, Date.parse(execution.deadlineAt) - this.now(), signal)) {
                return { state: 'unconfirmed', candidateId: starting.candidateId };
            }
            const stored = await this.options.port.getCandidate(conversationId, starting.candidateId);
            return stored ? this.drainBackgroundCandidate(execution, starting.candidateId, undefined, signal, stored)
                : { state: 'released', candidateId: null };
        }
        const capture = await this.options.port.inspect(conversationId);
        if (this.active.has(conversationId) || this.starting.has(conversationId)) return this.finishFailedBackground(conversationId, execution, signal);
        if (!capture.candidateId) return { state: 'not_needed', candidateId: null };
        const stored = await this.options.port.getCandidate(conversationId, capture.candidateId);
        if (this.active.has(conversationId) || this.starting.has(conversationId)) return this.finishFailedBackground(conversationId, execution, signal);
        return stored?.reason === 'background' ? this.drainBackgroundCandidate(execution, stored.candidateId, undefined, signal, stored) : null;
    }

    private async drainBackgroundCandidate(execution: ExecutionLease, candidateId: string, active?: ActiveCompaction, signal?: AbortSignal,
        stored?: CompactionCandidate): Promise<ContextExecutionCleanup> {
        const conversationId = execution.conversationId;
        const settled = !active || active.settled
            || await waitForCompactionWork(active.completion, Date.parse(execution.deadlineAt) - this.now(), signal);
        const candidate = stored ?? await this.options.port.getCandidate(conversationId, candidateId);
        if (!candidate) return { state: 'unconfirmed', candidateId };
        if (candidate.reason !== 'background' || !sameExecution(candidate.snapshot.execution, execution)) return { state: 'not_needed', candidateId: null };
        if (active?.candidate.state === 'publishing' || candidate.state === 'publishing'
            || candidate.state === 'unknown' && !candidate.pendingRequest) return { state: 'unconfirmed', candidateId };
        if (candidate.state === 'published' || ['cancelled', 'discarded'].includes(candidate.state) && !candidate.pendingRequest) {
            return { state: 'released', candidateId };
        }
        if ((!settled || candidate.publicationRevoked) && !this.options.port.revokeCandidatePublication) {
            return { state: 'unconfirmed', candidateId };
        }
        const revoked = await revokeDrainedCompaction({ candidate, port: this.options.port, model: this.options.model,
            generation: active?.generation, settled, now: this.now() });
        if (active && this.active.get(conversationId) === active) {
            if (settled) Object.assign(active.candidate, revoked);
            if (this.options.port.revokeCandidatePublication || !revoked.pendingRequest) {
                this.active.delete(conversationId);
                active.generation.releaseSources(() => this.options.sources.releaseCached?.([...candidate.snapshot.manifest.blocks, ...candidate.snapshot.referenceBlocks]));
            }
        }
        return { state: revoked.pendingRequest || !['discarded', 'cancelled', 'published'].includes(revoked.state) ? 'unconfirmed' : 'released', candidateId };
    }

    async finishExecution(conversationId: string, execution: ExecutionLease, stepSeq: number,
        options: { publishReady?: boolean; signal?: AbortSignal; drainMode?: 'normal' | 'fail_fast_soft_drain' } = {}): Promise<ContextExecutionCleanup> {
        if (options.drainMode === 'fail_fast_soft_drain') {
            const drained = await this.finishFailedBackground(conversationId, execution, options.signal);
            if (drained) return drained;
        }
        const publishReady = options.publishReady !== false && !options.signal?.aborted
            && await this.settleOwnedCompaction(conversationId, execution, options.signal);
        const starting = this.starting.get(conversationId);
        if (starting?.execution.runId === execution.runId && starting.execution.runEpoch === execution.runEpoch
            && starting.execution.rootBudgetId === execution.rootBudgetId) {
            const cancelled = await this.cancel(conversationId, { human: false });
            return { state: cancelled.state === 'unknown' ? 'unconfirmed' : 'released', candidateId: null };
        }
        const state = await this.context(conversationId);
        if (!state.candidate || state.candidate.snapshot.runId !== execution.runId || state.candidate.snapshot.runEpoch !== execution.runEpoch
            || state.candidate.snapshot.execution.rootBudgetId !== execution.rootBudgetId) return { state: 'not_needed', candidateId: null };
        const candidateId = state.candidate.candidateId;
        if (state.candidate.state === 'ready') {
            if (!publishReady || options.signal?.aborted) {
                const cancelled = await this.cancel(conversationId, { human: false });
                return { state: cancelled.state === 'unknown' ? 'unconfirmed' : 'released', candidateId };
            }
            try {
                await this.publish(conversationId, stepSeq);
            } catch (error) {
                const failure = contextFailure(error);
                if (state.candidate.reason !== 'background' || !(error instanceof ContextFault)
                    || error.code !== 'CONTEXT_SUMMARY_BUDGET' || error.mayHaveStarted
                    || state.candidate.pendingRequest || state.candidate.publicationReceiptKey) throw error;
                const current = await this.context(conversationId);
                if (current.candidate?.candidateId !== candidateId || current.candidate.state !== 'ready'
                    || current.candidate.pendingRequest || current.candidate.publicationReceiptKey) throw error;
                const candidate = { ...current.candidate, error: failure };
                await this.options.port.saveCandidate(structuredClone(candidate));
                await this.options.port.discardCandidate({ conversationId, candidateId,
                    generation: candidate.snapshot.compressionGeneration, state: 'discarded' });
                const checkpoint = await this.checkpoint(conversationId);
                checkpoint.state = 'circuitBroken';
                checkpoint.lastFailure = failure;
                await this.persist(conversationId, checkpoint);
                if (this.active.get(conversationId)?.candidate.candidateId === candidateId) this.active.delete(conversationId);
            }
            return { state: 'released', candidateId };
        }
        if (['snapshotting', 'generating', 'publishing', 'unknown'].includes(state.candidate.state) || state.candidate.pendingRequest) {
            if (publishReady) return { state: 'unconfirmed', candidateId };
            const cancelled = await this.cancel(conversationId, { human: false });
            return { state: cancelled.state === 'unknown' ? 'unconfirmed' : 'released', candidateId };
        }
        return { state: 'not_needed', candidateId };
    }

    async retryKnownFailure(input: { conversationId: string; candidateId: string; budget: JsonObject; operationId: string;
        estimateCompaction(execution: ExecutionLease): Promise<CompactionViewEstimator>;
        prepareCandidate?(candidate: CompactionCandidate): Promise<void> }): Promise<CompactionHandle> {
        const conversationId = input.conversationId;
        if (this.recovering.has(conversationId) || this.starting.has(conversationId)
            || this.hasLocalCompaction(conversationId, { runningOnly: true })) throw new ContextFault('COMPACTION_BUSY', '原压缩仍在运行');
        this.recovering.add(conversationId);
        let execution: ExecutionLease | undefined;
        try {
            const original = await this.options.port.getCandidate(conversationId, input.candidateId);
            if (!original || original.state !== 'failed' || original.pendingRequest || original.publicationReceiptKey
                || original.publicationRevoked || !original.error || original.error.mayHaveStarted
                || !(['CONTEXT_CONFIG_INVALID', 'CONTEXT_SUMMARY_BUDGET'].includes(original.error.code)
                    || original.error.details?.budgetReservationRejected === true
                    || original.error.code === 'CONTEXT_SOURCE_GAP' && original.error.details?.knownInvalidDigest === true
                        && original.failedResult && input.prepareCandidate)) {
                throw new ContextFault('COMPACTION_PAUSED', '仅确定未发送的预算失败或已核验原完整响应的摘要失败可以显式重试，原未知请求及发布保持');
            }
            if (!this.options.maintenance) throw new ContextFault('BUDGET_REQUIRED', '已知失败重试需要独立维护执行');
            const before = await this.options.port.inspect(conversationId);
            const snapshot = original.snapshot;
            if (before.execution || before.historyEpoch !== snapshot.historyEpoch || before.viewRevision !== snapshot.parentViewRevision
                || before.appendSeq < snapshot.snapshotAppendSeq) throw new ContextFault('HISTORY_STALE', '原失败来源所属历史或父视图已改变');
            if (before.candidateId && before.candidateId !== original.candidateId) {
                const current = await this.options.port.getCandidate(conversationId, before.candidateId);
                if (current && !['failed', 'cancelled', 'discarded', 'published'].includes(current.state)) throw new ContextFault('COMPACTION_BUSY', '当前会话已有其它有效候选');
            }
            const referenceRoundIds = new Set(snapshot.referenceBlocks.map(block => block.roundId));
            const rounds = [...snapshot.manifest.rounds, ...before.rounds.filter(round => referenceRoundIds.has(round.roundId))];
            const items = await readSelectedHistory(this.options.port, { ...before, appendSeq: snapshot.snapshotAppendSeq }, rounds,
                snapshot.config.policy.readFrameBytes);
            const sourceIds = new Set(snapshot.manifest.blocks.map(block => block.itemId));
            const manifest = await createSourceManifest(this.options.sources, items.filter(item => sourceIds.has(item.itemId)), snapshot.manifest.rounds);
            for (const item of items.filter(item => !sourceIds.has(item.itemId))) await this.options.sources.describe(item);
            if (manifest.hash !== snapshot.sourceManifestHash || manifest.prefixHash !== snapshot.sourcePrefixHash) {
                throw new ContextFault('HISTORY_STALE', '原失败冻结来源清单或前缀已经变化');
            }
            await verifyManifestSources(manifest, this.options.sources, snapshot.config.policy.readFrameBytes);
            execution = await this.options.maintenance.createRun({ conversationId, config: snapshot.config,
                budget: input.budget, operationId: input.operationId });
            const config = await this.options.maintenance.prepareRun?.({ execution, config: snapshot.config }) ?? snapshot.config;
            if (hashContext(config) !== hashContext(snapshot.config)) throw new ContextFault('MODEL_STALE', '新维护预算须完整承接原冻结模型参数及输出额度');
            const capture = await this.options.port.claim({ conversationId, execution, expectedHistoryEpoch: before.historyEpoch,
                expectedViewRevision: before.viewRevision, expectedGeneration: before.compressionGeneration, compressionGeneration: randomUUID() });
            const candidateId = randomUUID();
            const candidate: CompactionCandidate = { ...structuredClone(original), candidateId, state: 'snapshotting',
                snapshot: freezeValue({ ...structuredClone(snapshot), candidateId, runId: execution.runId, runEpoch: execution.runEpoch,
                    execution, compressionGeneration: capture.compressionGeneration, createdAt: new Date(this.now()).toISOString(),
                    semanticCandidateId: snapshot.semanticCandidateId ?? snapshot.candidateId,
                    retryOf: { candidateId: original.candidateId, runId: snapshot.runId, runEpoch: snapshot.runEpoch,
                        rootBudgetId: snapshot.execution.rootBudgetId, sourceManifestHash: snapshot.sourceManifestHash, sourcePrefixHash: snapshot.sourcePrefixHash } }),
                error: null, pendingRequest: null, failedResult: null, batch: null, folds: [], nextView: null, coverage: null,
                publicationReceiptKey: null, publishedViewRevision: null };
            const estimateCompaction = await input.estimateCompaction(execution);
            if (candidate.snapshot.requestBudget) await estimateCompaction(candidate.snapshot,
                { coveredEndSeq: candidate.snapshot.coveredEndSeq, text: '', tokens: 0 });
            this.active.delete(conversationId);
            await this.persist(conversationId, emptyCheckpoint());
            await this.options.port.saveCandidate(structuredClone(candidate));
            await input.prepareCandidate?.(candidate);
            return this.run(candidate, capture, new AbortController(), estimateCompaction);
        } catch (error) {
            if (execution) await this.options.maintenance!.finishRun({ execution, result: 'failed', failure: contextFailure(error) });
            throw error;
        } finally { this.recovering.delete(conversationId); }
    }

    async recover(conversationId: string, candidateId: string, estimateCompaction?: CompactionViewEstimator): Promise<CompactionHandle | CompactionCandidate> {
        if (this.recovering.has(conversationId) || this.starting.has(conversationId)) throw new ContextFault('COMPACTION_BUSY', '当前会话正在准备或恢复压缩');
        this.recovering.add(conversationId);
        try { return await this.recoverCandidate(conversationId, candidateId, estimateCompaction); }
        finally { this.recovering.delete(conversationId); }
    }

    private async recoverCandidate(conversationId: string, candidateId: string, estimateCompaction?: CompactionViewEstimator): Promise<CompactionHandle | CompactionCandidate> {
        const local = this.active.get(conversationId);
        if (local && (local.candidate.candidateId !== candidateId || !local.settled)) {
            throw new ContextFault('COMPACTION_BUSY', '原本地压缩执行仍在运行，保留原worker和候选');
        }
        const releaseSettled = () => {
            if (this.active.get(conversationId) !== local || this.starting.has(conversationId) || local && !local.settled) {
                throw new ContextFault('COMPACTION_BUSY', '恢复核对期间本地压缩所有者已经变化');
            }
            if (local) this.active.delete(conversationId);
        };
        const candidate = await this.options.port.getCandidate(conversationId, candidateId);
        if (!candidate) throw new ContextFault('SOURCE_GAP', '待恢复候选不存在');
        if (candidate.publicationRevoked) {
            if (!candidate.pendingRequest && candidate.publicationReceiptKey && ['publishing', 'unknown'].includes(candidate.state)) {
                const publication = await this.options.port.getPublication(candidate.publicationReceiptKey);
                if (!publication) throw new ContextFault('COMMIT_UNKNOWN', '已撤销候选的原发布回执仍未查明', undefined, true);
                candidate.state = 'published';
                candidate.publishedViewRevision = publication.viewRevision;
                candidate.error = null;
                releaseSettled();
                const checkpoint = await this.checkpoint(conversationId);
                checkpoint.state = (checkpoint.cooldownUntil ?? 0) > this.now() ? 'cooldown' : 'idle';
                checkpoint.lastFailure = null;
                checkpoint.lastPublishRevision = publication.viewRevision;
                await this.persist(conversationId, checkpoint);
                await this.finishMaintenance(candidate, 'published');
                return candidate;
            }
            if (candidate.pendingRequest) {
                const lookup = await this.options.model.lookup(candidate.pendingRequest);
                if (lookup.status === 'found') {
                    if ((lookup.result.requestAttemptId ?? lookup.result.attemptId) !== candidate.pendingRequest.attemptId
                        || lookup.result.inputBodyHash !== candidate.pendingRequest.inputBodyHash
                        || lookup.result.modelFingerprint !== candidate.snapshot.effectiveModelFingerprint) throw new ContextFault('USAGE_MISMATCH', '已撤销候选的查回结果与原请求身份不同', undefined, true);
                    candidate.failedResult = structuredClone(lookup.result);
                    if (!awaitingTruncationSettlement(lookup.result)) {
                        candidate.publicationRevoked = { ...candidate.publicationRevoked,
                            resolution: { attemptId: candidate.pendingRequest.attemptId, status: 'found' } };
                        candidate.pendingRequest = null;
                        candidate.state = 'discarded';
                        candidate.error = null;
                    }
                } else if (lookup.status === 'notAccepted') {
                    candidate.publicationRevoked = { ...candidate.publicationRevoked,
                        resolution: { attemptId: candidate.pendingRequest.attemptId, status: 'notAccepted' } };
                    candidate.pendingRequest = null;
                    candidate.state = 'discarded';
                    candidate.error = null;
                }
            }
            if (this.options.port.revokeCandidatePublication) await this.options.port.revokeCandidatePublication(structuredClone(candidate));
            else {
                await this.options.port.saveCandidate(structuredClone(candidate));
                if (candidate.state === 'discarded') await this.options.port.discardCandidate({ conversationId, candidateId,
                    generation: candidate.snapshot.compressionGeneration, state: 'discarded' });
            }
            releaseSettled();
            if (!candidate.pendingRequest && candidate.state === 'discarded') {
                const current = await this.options.port.inspect(conversationId);
                const checkpoint = await this.checkpoint(conversationId);
                if ((!current.candidateId || current.candidateId === candidateId)
                    && checkpoint.lastFailure?.attemptId === candidate.publicationRevoked.pendingAttemptId) {
                    checkpoint.lastFailure = null;
                    checkpoint.state = (checkpoint.cooldownUntil ?? 0) > this.now() ? 'cooldown' : 'idle';
                    await this.persist(conversationId, checkpoint);
                }
                await this.finishMaintenance(candidate, 'cancelled');
            }
            return candidate;
        }
        if (candidate.error?.details?.budgetDeferralCleanup === true) {
            throw new ContextFault('COMMIT_UNKNOWN', '先核实原预算延期候选的持久收尾，不新增压缩请求',
                { candidateId, failure: candidate.error }, true);
        }
        if (candidate.state === 'published') {
            releaseSettled();
            const checkpoint = await this.checkpoint(conversationId);
            checkpoint.state = 'idle';
            checkpoint.lastFailure = null;
            checkpoint.lastPublishRevision = candidate.publishedViewRevision;
            await this.persist(conversationId, checkpoint);
            await this.finishMaintenance(candidate, 'published');
            return candidate;
        }
        if (candidate.publicationReceiptKey && ['publishing', 'unknown'].includes(candidate.state) && !candidate.pendingRequest) {
            const publication = await this.options.port.getPublication(candidate.publicationReceiptKey);
            if (!publication) throw new ContextFault('COMMIT_UNKNOWN', '原发布回执仍不可取，保持阻塞', undefined, true);
            candidate.state = 'published';
            candidate.publishedViewRevision = publication.viewRevision;
            candidate.error = null;
            releaseSettled();
            const checkpoint = await this.checkpoint(conversationId);
            checkpoint.state = 'idle';
            checkpoint.lastFailure = null;
            checkpoint.lastPublishRevision = publication.viewRevision;
            await this.persist(conversationId, checkpoint);
            await this.finishMaintenance(candidate, 'published');
            return candidate;
        }
        const capture = await this.options.port.inspect(conversationId);
        validatePublication(candidate, capture, candidate.snapshot.sourcePrefixHash);
        const referenceRoundIds = new Set(candidate.snapshot.referenceBlocks.map(block => block.roundId));
        const rounds = [...candidate.snapshot.manifest.rounds, ...capture.rounds.filter(round => referenceRoundIds.has(round.roundId))];
        const items = await readSelectedHistory(this.options.port, { ...capture, appendSeq: candidate.snapshot.snapshotAppendSeq }, rounds,
            candidate.snapshot.config.policy.readFrameBytes);
        const sourceItems = new Set(candidate.snapshot.manifest.blocks.map(block => block.itemId));
        const manifest = await createSourceManifest(this.options.sources, items.filter(item => sourceItems.has(item.itemId)), candidate.snapshot.manifest.rounds);
        for (const item of items.filter(entry => !sourceItems.has(entry.itemId))) await this.options.sources.describe(item);
        if (manifest.hash !== candidate.snapshot.sourceManifestHash) throw new ContextFault('HISTORY_STALE', '恢复时不可变来源清单已经变化');
        await verifyManifestSources(manifest, this.options.sources, candidate.snapshot.config.policy.readFrameBytes);
        const abort = new AbortController();
        let recoveredAttemptId: string | undefined;
        if (candidate.pendingRequest) {
            const lookup = await this.options.model.lookup(candidate.pendingRequest);
            if (lookup.status !== 'found') {
                const failure = new ContextFault(lookup.status === 'notAccepted' ? 'ATTEMPT_NOT_ACCEPTED' : 'ATTEMPT_UNKNOWN', '原压缩attempt尚无完整结果，保持原根预算并停止新增请求',
                    { attemptId: candidate.pendingRequest.attemptId, lookupStatus: lookup.status }, lookup.status !== 'notAccepted');
                if (lookup.status === 'notAccepted') {
                    candidate.pendingRequest = null;
                    candidate.state = 'failed';
                    candidate.error = contextFailure(failure);
                    await this.options.port.saveCandidate(structuredClone(candidate));
                }
                const checkpoint = await this.checkpoint(conversationId);
                checkpoint.state = 'hardPaused';
                checkpoint.lastFailure = contextFailure(failure);
                await this.persist(conversationId, checkpoint);
                if (lookup.status === 'notAccepted') {
                    releaseSettled();
                    await this.finishMaintenance(candidate, 'failed');
                }
                throw failure;
            }
            const pending = candidate.pendingRequest;
            const { chunk } = pending;
            let recoveredTruncation = false;
            try { validateCompressionResult(pending, lookup.result); }
            catch (error) {
                const recovery = planSettledTruncationRecovery(candidate, chunk, lookup.result, error);
                if (!recovery || this.now() >= Date.parse(pending.execution.deadlineAt)) throw error;
                candidate.truncationRecoveries = [...(candidate.truncationRecoveries ?? []), recovery];
                candidate.failedResult = structuredClone(lookup.result);
                recoveredTruncation = true;
            }
            recoveredAttemptId = pending.attemptId;
            if (!recoveredTruncation && !candidate.chunks.some(entry => entry.chunkId === chunk.chunkId)) {
                candidate.chunks.push(freezeValue({ ...factsOnlyCompressionResult(lookup.result),
                    chunkId: chunk.chunkId, roundId: chunk.roundId, sourceSpans: chunk.sourceSpans, anchors: chunk.anchors }));
            }
            candidate.pendingRequest = null;
        }
        if (['cancelled', 'discarded', 'failed'].includes(candidate.state)) throw new ContextFault('COMPACTION_PAUSED', '终态候选需显式重启后按新代次生成');
        if (candidate.snapshot.execution.kind === 'maintenance' && candidate.state !== 'ready' && recoveredAttemptId) {
            if (!this.options.maintenance?.prepareRun) throw new ContextFault('CONFIG_INVALID', '维护恢复需要原根预算的可信准备回调');
            const config = await this.options.maintenance.prepareRun({ execution: candidate.snapshot.execution,
                config: candidate.snapshot.config, recoveredAttemptId });
            if (hashContext(config) !== hashContext(candidate.snapshot.config)) throw new ContextFault('MODEL_STALE', '维护恢复必须保留原候选的完整冻结配置');
        }
        releaseSettled();
        candidate.error = null;
        const checkpoint = await this.checkpoint(conversationId);
        checkpoint.state = 'idle';
        checkpoint.lastFailure = null;
        await this.persist(conversationId, checkpoint);
        if (candidate.state === 'ready') {
            this.active.set(conversationId, { candidate, abort, generation: new CompactionGeneration(), completion: Promise.resolve(candidate), settled: true, estimateCompaction });
            if (candidate.snapshot.execution.kind === 'maintenance') {
                await this.publish(conversationId, capture.stepSeq);
                await this.finishMaintenance(candidate, 'published');
            }
            return candidate;
        }
        candidate.state = 'generating';
        await this.options.port.saveCandidate(structuredClone(candidate));
        return this.run(candidate, capture, abort, estimateCompaction);
    }
}
