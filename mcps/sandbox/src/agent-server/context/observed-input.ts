import type { NativeSendView, NormalizedResponse } from '../providers/types.js';
import { canonicalJson } from '../protocol.js';
import { ContextUsageTracker, totalContextTokens } from './budget.js';
import type { UsageIdentity } from './budget.js';
import type { ContextEstimate } from './contracts.js';
import { hashContext } from './config.js';
import type { ContextPreparedMeasurement } from './server-controls.js';

export interface CommittedInput {
    conversationId: string;
    modelId: string;
    attemptId: string;
    bodyHash: string;
    view: NativeSendView;
    usage: NormalizedResponse['usage'];
}

type ProjectionScope = Pick<ContextPreparedMeasurement, 'historyEpoch' | 'viewRevision'> & { route: string };

interface PrefixSample extends ProjectionScope {
    identity: UsageIdentity;
    prefixLength: number;
    prefixHash: string;
    tracker: ContextUsageTracker;
}

function sequence(view: NativeSendView) {
    const key = view.protocol === 'gemini' ? 'contents' : view.protocol === 'openai_responses' ? 'input' : 'messages';
    const entries = view[key] ?? [];
    return { entries, prefixHash: (length: number) => hashContext({ ...view, [key]: entries.slice(0, length) }) };
}

function observedUsage(usage: NormalizedResponse['usage']): number | null {
    if (!usage || usage.issues?.length || usage.inputTokens === null) return null;
    const amounts = [usage.inputTokens, usage.cacheReadTokens, usage.cacheWriteTokens];
    if (amounts.some(amount => amount !== null && (!Number.isSafeInteger(amount) || amount < 0))) return null;
    if (!usage.inputIncludesCache && amounts.includes(null)) return null;
    const tokens = usage.inputTokens + (usage.inputIncludesCache ? 0 : (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0));
    return Number.isSafeInteger(tokens) && tokens > 0 ? tokens : null;
}

export class ObservedInput {
    private readonly samples = new Map<string, PrefixSample>();

    constructor(private readonly maxConversations: number) {}

    record(input: CommittedInput, measurement?: ContextPreparedMeasurement): void {
        const { conversationId, modelId, attemptId, bodyHash, view, usage } = input;
        const actual = observedUsage(usage);
        if (!measurement?.route || !measurement.textOnly || measurement.modelId !== modelId
            || measurement.confidence !== 'conservative' || !actual || !attemptId || !bodyHash
            || measurement.viewHash !== hashContext(view)) return;
        const { entries, prefixHash } = sequence(view);
        const prefixLength = entries.length - 1;
        if (prefixLength < 1) return;
        const previous = this.samples.get(conversationId);
        if (previous?.identity.attemptId === attemptId) return;
        const tracker = new ContextUsageTracker();
        const identity = { attemptId, bodyHash, modelFingerprint: measurement.route, adapterVersion: view.protocol, modality: 'text' };
        tracker.record(identity, measurement.inputTokens, { inputTokens: actual, cacheRead: usage.cacheReadTokens, cacheWrite: usage.cacheWriteTokens });
        this.samples.delete(conversationId);
        this.samples.set(conversationId, { identity, tracker, prefixLength, prefixHash: prefixHash(prefixLength),
            route: measurement.route, historyEpoch: measurement.historyEpoch, viewRevision: measurement.viewRevision });
        while (this.samples.size > this.maxConversations) this.samples.delete(this.samples.keys().next().value!);
    }

    calibrate(conversationId: string, current: ProjectionScope, view: NativeSendView, estimate: ContextEstimate): ContextEstimate {
        const sample = this.samples.get(conversationId);
        if (!sample || estimate.confidence !== 'conservative' || estimate.media !== 0 || estimate.inputUpperBoundReliable === false
            || sample.route !== current.route || sample.historyEpoch !== current.historyEpoch
            || sample.viewRevision !== current.viewRevision) return estimate;
        const { entries, prefixHash } = sequence(view);
        if (entries.length <= sample.prefixLength || prefixHash(sample.prefixLength) !== sample.prefixHash) return estimate;
        const actual = sample.tracker.exact(sample.identity);
        if (actual === null) return estimate;
        const extra = Buffer.byteLength(canonicalJson(entries.slice(sample.prefixLength)));
        return { ...estimate, backgroundInputTokens: Math.min(totalContextTokens(estimate), actual + extra) };
    }

    release(conversationId: string): void { this.samples.delete(conversationId); }
}
