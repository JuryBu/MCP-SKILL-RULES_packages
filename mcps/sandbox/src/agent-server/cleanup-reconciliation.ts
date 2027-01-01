import { AgentFault } from './protocol.js';
import type { RunSnapshot } from './protocol.js';
import type { CleanupEvidence } from './runtime.js';
import type { BudgetView } from './accounting/budget-ledger.js';
import type { PersistedProviderAttempt } from './storage/provider-journal.js';
import type { UnknownContextCleanupInput } from './context/contracts.js';

export interface RunCleanupInput {
    snapshot: RunSnapshot;
    conversationOptions: Record<string, unknown>;
    preserveUnknownOutcome?: boolean;
}

export interface CleanupReconciliationPorts {
    readBudget(rootBudgetId: string): Promise<BudgetView>;
    readAttempt(attemptId: string): Promise<PersistedProviderAttempt | undefined>;
    releaseTools(input: RunCleanupInput): Promise<'released' | 'not_needed' | 'unconfirmed'>;
    releaseContext(input: RunCleanupInput, verifiedAttempt?: UnknownContextCleanupInput['verifiedAttempt']): Promise<boolean>;
}

export function isReleasedUnknownWait(snapshot: Partial<RunSnapshot>): boolean {
    return snapshot.kind === 'task' && snapshot.state === 'cancelled' && snapshot.stopTarget === 'cancelled'
        && snapshot.cleanupState === 'released'
        && snapshot.internalOwnCleanupState === 'released' && snapshot.resultStatus === 'unknown' && snapshot.effectState === 'unknown'
        && Number.isSafeInteger(snapshot.runEpoch) && Number(snapshot.runEpoch) > 1
        && (snapshot.rootRunId == null || snapshot.rootRunId === snapshot.runId);
}

export function isStoppedUnknownWait(snapshot: Partial<RunSnapshot>): boolean {
    if (isReleasedUnknownWait(snapshot)) return true;
    const cancelled = snapshot.state === 'cancelled' && snapshot.stopTarget === 'cancelled'
        && ((snapshot.resultStatus === 'unknown' && snapshot.effectState === 'unknown')
            || (['BUDGET_EXCEEDED', 'runs.cancel', 'SERVER_CLOSED', 'SERVER_SHUTDOWN'].includes(String(snapshot.stopReason)) && ['cancelled', 'unknown'].includes(String(snapshot.resultStatus))));
    const paused = snapshot.state === 'paused' && snapshot.stopTarget === 'paused'
        && snapshot.resultStatus === 'unknown' && snapshot.effectState === 'unknown';
    const pausedAfterRelease = paused && snapshot.cleanupState === 'released' && snapshot.internalOwnCleanupState === 'released';
    return snapshot.kind === 'task' && (cancelled || paused) && (snapshot.cleanupState === 'unconfirmed' || pausedAfterRelease) && Number.isSafeInteger(snapshot.runEpoch)
        && Number(snapshot.runEpoch) > 1 && (snapshot.rootRunId == null || snapshot.rootRunId === snapshot.runId);
}

async function stoppedUnknownEvidence(input: RunCleanupInput, ports: CleanupReconciliationPorts):
    Promise<false | Pick<UnknownContextCleanupInput, 'verifiedAttempt'>> {
    if (!isStoppedUnknownWait(input.snapshot)) return false;
    const rootBudgetId = input.snapshot.runId;
    const budget = await ports.readBudget(rootBudgetId);
    if (budget.budget.rootBudgetId !== rootBudgetId || budget.budget.amountUnknown !== true) return false;
    let matched = false;
    const priorClose = isReleasedUnknownWait(input.snapshot) && ['SERVER_CLOSED', 'SERVER_SHUTDOWN'].includes(String(input.snapshot.stopReason));
    const failure = input.snapshot.failure as { attemptId?: string } | undefined;
    let verifiedAttempt: UnknownContextCleanupInput['verifiedAttempt'];
    for (const reservation of budget.reservations) {
        if (reservation.callHeld || ['reserved', 'dispatched'].includes(reservation.state)) return false;
        if (reservation.state !== 'unknown') continue;
        const recorded = await ports.readAttempt(reservation.attemptId);
        if (reservation.rootBudgetId !== rootBudgetId || reservation.dispatched !== true || !recorded
            || recorded.state !== 'unknown' || recorded.attempt.rootBudgetId !== rootBudgetId
            || recorded.attempt.snapshot.conversationId !== input.snapshot.conversationId
            || recorded.attempt.snapshot.runId !== input.snapshot.runId
            || !Number.isSafeInteger(recorded.attempt.snapshot.runEpoch) || recorded.attempt.snapshot.runEpoch < 1
            || (input.snapshot.state === 'paused' || priorClose ? recorded.attempt.snapshot.runEpoch >= input.snapshot.runEpoch
                : recorded.attempt.snapshot.runEpoch !== input.snapshot.runEpoch - 1)
            || !recorded.failure || !['accepted', 'unknown'].includes(recorded.failure.acceptance)) return false;
        matched ||= priorClose || recorded.attempt.snapshot.runEpoch === input.snapshot.runEpoch - 1;
        if (failure?.attemptId && failure.attemptId === reservation.attemptId && recorded.attempt.attemptId === reservation.attemptId) {
            verifiedAttempt = { attemptId: reservation.attemptId, runEpoch: recorded.attempt.snapshot.runEpoch };
        }
    }
    return matched && { verifiedAttempt };
}

export async function reconcileRunCleanup(input: RunCleanupInput, ports: CleanupReconciliationPorts): Promise<CleanupEvidence> {
    if (input.snapshot.rootRunId !== undefined && input.snapshot.rootRunId !== null && typeof input.snapshot.rootRunId !== 'string') return 'unconfirmed';
    if (input.preserveUnknownOutcome === true) {
        const evidence = input.snapshot.state === 'outcome_unknown' ? {} : await stoppedUnknownEvidence(input, ports);
        if (!evidence) return 'unconfirmed';
        const tools = await ports.releaseTools(input);
        if (tools === 'unconfirmed' || !await ports.releaseContext(input, evidence.verifiedAttempt)) return 'unconfirmed';
        return 'resources_released';
    }
    const rootBudgetId = typeof input.snapshot.rootRunId === 'string' ? input.snapshot.rootRunId : input.snapshot.runId;
    let budget: BudgetView | undefined;
    try {
        budget = await ports.readBudget(rootBudgetId);
    } catch (error) {
        if (!(error instanceof AgentFault) || error.code !== 'BUDGET_REQUIRED') return 'unconfirmed';
    }
    if (budget && budget.budget.rootBudgetId !== rootBudgetId) return 'unconfirmed';
    for (const reservation of budget?.reservations ?? []) {
        if (reservation.callHeld || ['reserved', 'dispatched', 'unknown'].includes(reservation.state)) return 'unconfirmed';
        const recorded = await ports.readAttempt(reservation.attemptId);
        if (!recorded || recorded.attempt.rootBudgetId !== rootBudgetId
            || recorded.attempt.snapshot.conversationId !== input.snapshot.conversationId) return 'unconfirmed';
        if (recorded.state === 'committed') {
            if (!recorded.response?.complete) return 'unconfirmed';
        } else if (recorded.state !== 'rejected' || !recorded.failure
            || !['not_sent', 'rejected'].includes(recorded.failure.acceptance)) return 'unconfirmed';
    }
    const tools = await ports.releaseTools(input);
    if (tools === 'unconfirmed' || !await ports.releaseContext(input)) return 'unconfirmed';
    return 'resources_released';
}
