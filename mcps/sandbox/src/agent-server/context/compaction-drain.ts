import type { CompactionCandidate, CompactionPort, CompressionModelPort, CompressionRequest, CompressionResult,
    ContextFailure, ExecutionLease } from './contracts.js';
import { contextFailure, ContextFault } from './errors.js';

export class CompactionGeneration {
    private readonly stop = new AbortController();
    private sourcesReleased = false;
    inFlight = false;
    attempt?: { request: CompressionRequest; handedOff: boolean; result?: CompressionResult; failure?: ContextFailure };

    get stopNewChunks(): boolean { return this.stop.signal.aborted; }
    requestStop(): void { this.stop.abort(); }
    workSignal(signal: AbortSignal): AbortSignal { return AbortSignal.any([signal, this.stop.signal]); }

    stageAttempt(request: CompressionRequest): void {
        this.attempt = { request, handedOff: false };
    }

    async generate(model: CompressionModelPort, request: CompressionRequest, signal: AbortSignal): Promise<CompressionResult> {
        const attempt = this.attempt!;
        attempt.handedOff = true;
        this.inFlight = true;
        try {
            const result = await model.generate(request, signal, this.stop.signal);
            attempt.result = result;
            return result;
        } catch (error) {
            if (this.stopNewChunks) attempt.failure = contextFailure(error);
            throw error;
        } finally {
            this.inFlight = false;
        }
    }

    releaseSources(release: () => void): void {
        if (this.sourcesReleased) return;
        this.sourcesReleased = true;
        release();
    }
}

export function sameExecution(lease: ExecutionLease, execution: ExecutionLease): boolean {
    return lease.conversationId === execution.conversationId && lease.runId === execution.runId
        && lease.runEpoch === execution.runEpoch && lease.rootBudgetId === execution.rootBudgetId;
}

export async function waitForCompactionWork(work: Promise<unknown>, remaining: number, signal?: AbortSignal): Promise<boolean> {
    if (signal?.aborted || !Number.isFinite(remaining) || remaining <= 0) return false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let interrupt: () => void = () => {};
    const stopped = new Promise<boolean>(resolve => {
        interrupt = () => resolve(false);
        timer = setTimeout(interrupt, Math.min(remaining, 2_147_483_647));
        signal?.addEventListener('abort', interrupt, { once: true });
        if (signal?.aborted) interrupt();
    });
    try { return await Promise.race([work.then(() => true, () => true), stopped]); }
    finally {
        if (timer) clearTimeout(timer);
        signal?.removeEventListener('abort', interrupt);
    }
}

function matchingResult(request: CompressionRequest, result?: CompressionResult): result is CompressionResult {
    const usage = result?.usage && typeof result.usage === 'object' && !Array.isArray(result.usage) ? result.usage : null;
    return Boolean(result && (result.requestAttemptId ?? result.attemptId) === request.attemptId
        && result.inputBodyHash === request.inputBodyHash && result.modelFingerprint === request.snapshot.effectiveModelFingerprint
        && usage?.providerCommitted !== false);
}

export function awaitingTruncationSettlement(result: CompressionResult): boolean {
    const usage = result.usage;
    return !result.complete && !!usage && typeof usage === 'object' && !Array.isArray(usage)
        && usage.providerCommitted === true && usage.providerOutputTruncated === true && usage.providerSettlementConfirmed !== true;
}

export async function revokeDrainedCompaction(input: {
    candidate: CompactionCandidate; port: CompactionPort; model: CompressionModelPort; generation?: CompactionGeneration;
    settled: boolean; now: number;
}): Promise<CompactionCandidate> {
    const { candidate, port, model, generation } = input;
    const pending = candidate.pendingRequest;
    const attempt = generation?.attempt?.request.attemptId === pending?.attemptId ? generation?.attempt : undefined;
    const result = attempt?.result ?? candidate.failedResult ?? undefined;
    let status: 'found' | 'notAccepted' | undefined;
    let evidence: CompressionResult | undefined;
    if (pending) {
        if (attempt && !attempt.handedOff) status = 'notAccepted';
        else if (matchingResult(pending, result)) {
            evidence = result;
            if (!awaitingTruncationSettlement(result)) status = 'found';
        }
        if (!status && input.settled) {
            const observed = await model.lookup(pending).catch(() => null);
            if (observed?.status === 'found' && matchingResult(pending, observed.result)) {
                evidence = observed.result;
                if (!awaitingTruncationSettlement(observed.result)) status = 'found';
            } else if (observed?.status === 'notAccepted'
                && !evidence && !attempt?.failure?.mayHaveStarted && !candidate.error?.mayHaveStarted) status = 'notAccepted';
        }
    }
    const unresolved = pending && !status;
    const originalFailure = candidate.error ?? attempt?.failure;
    const revoked: CompactionCandidate = { ...candidate, state: unresolved ? 'unknown' : 'discarded',
        pendingRequest: unresolved ? pending : null, failedResult: evidence ?? candidate.failedResult,
        error: unresolved ? { code: 'CONTEXT_ATTEMPT_UNKNOWN', message: '后台压缩已止发，原尝试结果及费用仍待核对',
            ...originalFailure, mayHaveStarted: true, attemptId: originalFailure?.attemptId ?? pending.attemptId }
            : originalFailure ?? null,
        publicationRevoked: { ...(candidate.publicationRevoked ?? { reason: 'cancelled', revokedAt: new Date(input.now).toISOString(),
            pendingAttemptId: pending?.attemptId ?? null }),
            ...(pending && status ? { resolution: { attemptId: pending.attemptId, status } } : {}) } };
    if (port.revokeCandidatePublication) await port.revokeCandidatePublication(revoked);
    else {
        await port.saveCandidate(revoked);
        if (!unresolved) await port.discardCandidate({ conversationId: candidate.conversationId, candidateId: candidate.candidateId,
            generation: candidate.snapshot.compressionGeneration, state: 'discarded' });
    }
    const stored = await port.getCandidate(candidate.conversationId, candidate.candidateId);
    if (!stored) throw new ContextFault('COMMIT_UNKNOWN', '后台压缩的原候选撤销回执尚未确认', { candidateId: candidate.candidateId }, true);
    return stored;
}
