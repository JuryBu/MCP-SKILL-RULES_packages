import type { CompactionPort, ContextCapture, ContextEstimate, ContextLimits, ExecutionLease, SchedulerCheckpoint } from './contracts.js';
import { checkContextGate } from './budget.js';
import { sameExecution } from './compaction-drain.js';
import { ContextFault } from './errors.js';

export async function recheckPublishedLimit(input: {
    conversationId: string; execution: ExecutionLease; limits: ContextLimits; estimate(): Promise<ContextEstimate>;
}, port: CompactionPort, previous: SchedulerCheckpoint, current: () => boolean) {
    const failure = previous.lastFailure;
    const prior = failure?.details;
    if (previous.state !== 'hardPaused' || failure?.code !== 'CONTEXT_SUMMARY_BUDGET' || failure.mayHaveStarted !== false
        || failure.attemptId || !prior?.estimate || !Number.isSafeInteger(prior.inputTokens) || !Number.isSafeInteger(prior.inputBudget)
        || Number(prior.inputTokens) < Number(prior.inputBudget) || !previous.lastPublishRevision || !current()) return null;
    const before = await port.inspect(input.conversationId);
    if (!before.candidateId || before.viewRevision !== previous.lastPublishRevision
        || !before.execution || !sameExecution(before.execution, input.execution)) return null;
    const published = await port.getCandidate(input.conversationId, before.candidateId);
    if (published?.state !== 'published' || published.pendingRequest || published.publicationRevoked
        || published.snapshot.historyEpoch !== before.historyEpoch || published.publishedViewRevision !== before.viewRevision
        || published.candidateId !== before.candidateId || !published.publicationReceiptKey) return null;
    const receipt = await port.getPublication(published.publicationReceiptKey);
    if (!receipt || receipt.candidateId !== before.candidateId || receipt.viewRevision !== before.viewRevision
        || receipt.coveredEndSeq !== before.view.coveredEndSeq) return null;
    const estimate = await input.estimate();
    const gate = checkContextGate(estimate, input.limits);
    if (!gate.allowed) return null;
    const after = await port.inspect(input.conversationId);
    if (!current() || !sameCapture(before, after)) throw new ContextFault('HISTORY_STALE', '重新计算输入时对话或整理状态已变化');
    const checkpoint: SchedulerCheckpoint = { ...previous, state: 'idle', lastFailure: null };
    if (port.resumeAfterPublishedLimit) await port.resumeAfterPublishedLimit(after, previous, checkpoint);
    else await port.saveScheduler(input.conversationId, checkpoint);
    return { estimate, inputTokens: gate.inputTokens, checkpoint };
}

export function sameCapture(before: ContextCapture, after: ContextCapture): boolean {
    return before.conversationId === after.conversationId && before.candidateId === after.candidateId
        && before.historyEpoch === after.historyEpoch && before.appendSeq === after.appendSeq
        && before.viewRevision === after.viewRevision && before.workspaceRevision === after.workspaceRevision
        && before.compressionGeneration === after.compressionGeneration && before.effectiveModelFingerprint === after.effectiveModelFingerprint
        && Boolean(before.execution && after.execution && sameExecution(before.execution, after.execution));
}
