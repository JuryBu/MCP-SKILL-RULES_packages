import { performance } from 'node:perf_hooks';
import type { NormalizedUsage } from './accounting/usage.js';

export interface RunCompactionProgress {
    candidateId: string;
    runId: string;
    runEpoch: number;
    reason: string;
    state: string;
    startedAt: string;
    completedChunks: number;
    inFlight: boolean | number;
    stopNewChunks: boolean;
}

export interface RunStepMetricSample {
    stepId: string;
    attemptId: string | null;
    modelId: string | null;
    preparingMs: number;
    ttftFirstEventMs: number | null;
    ttftFirstVisibleContentMs: number | null;
    streamingMs: number;
    retryBackoffMs: number;
    outputTokens: number;
    thoughtTokens: number;
    tps: number | null;
}

export interface RunProcessMetrics {
    schemaVersion: 1;
    modelCalls: number;
    toolCalls: number;
    ttftFirstEventMs: number | null;
    ttftFirstVisibleContentMs: number | null;
    avgTtftFirstEventMs: number | null;
    avgTtftFirstVisibleContentMs: number | null;
    preparingMs: number;
    streamingMs: number;
    retryBackoffMs: number;
    toolMs: number;
    compactionWallMs: number;
    compactionOverlapWallMs: number;
    compactionExclusiveWallMs: number;
    wallMs: number;
    effectiveOutputTokens: number;
    outputTps: number | null;
    inputTokens: number;
    outputTokens: number;
    thoughtTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens: number;
    cacheReadRate: number | null;
    cacheReadKnownRate: number | null;
    cacheReadKnownSteps: number;
    cacheReadTotalSteps: number;
    cacheReadKnownDenominator?: number;
    ttftFirstEventSumMs?: number;
    ttftFirstEventCount?: number;
    ttftFirstVisibleSumMs?: number;
    ttftFirstVisibleCount?: number;
    tpsOutputTokens?: number;
    tpsStreamingMs?: number;
    compactionCount: number;
    stepSamples: RunStepMetricSample[];
}

export type TimeInterval = readonly [number, number];

const MAX_STEP_SAMPLES = 16;

function normalizeIntervals(intervals: readonly TimeInterval[]): Array<[number, number]> {
    const valid = intervals
        .filter(([start, end]) => Number.isFinite(start) && Number.isFinite(end) && end > start)
        .map(([start, end]): [number, number] => [start, end])
        .sort((left, right) => left[0] - right[0] || left[1] - right[1]);
    if (!valid.length) return [];
    const merged: Array<[number, number]> = [valid[0]];
    for (let index = 1; index < valid.length; index++) {
        const current = valid[index];
        const previous = merged[merged.length - 1];
        if (current[0] <= previous[1]) {
            if (current[1] > previous[1]) previous[1] = current[1];
        } else {
            merged.push(current);
        }
    }
    return merged;
}

export function mergeIntervalsMs(intervals: readonly TimeInterval[]): number {
    let total = 0;
    for (const [start, end] of normalizeIntervals(intervals)) total += end - start;
    return Math.max(0, Math.round(total));
}

export function intersectIntervalsMs(left: readonly TimeInterval[], right: readonly TimeInterval[]): number {
    const a = normalizeIntervals(left);
    const b = normalizeIntervals(right);
    let i = 0;
    let j = 0;
    let total = 0;
    while (i < a.length && j < b.length) {
        const start = Math.max(a[i][0], b[j][0]);
        const end = Math.min(a[i][1], b[j][1]);
        if (end > start) total += end - start;
        if (a[i][1] < b[j][1]) i++;
        else j++;
    }
    return Math.max(0, Math.round(total));
}

function round2(value: number): number {
    return Math.round(value * 100) / 100;
}

function round4(value: number): number {
    return Math.round(value * 10_000) / 10_000;
}

function finiteNonNeg(value: unknown): number | null {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

function effectiveInputTokens(usage: NormalizedUsage | null | undefined): number | null {
    if (!usage) return null;
    const input = finiteNonNeg(usage.inputTokens);
    if (input === null) return null;
    if (usage.inputIncludesCache) return input;
    return input + (finiteNonNeg(usage.cacheReadTokens) ?? 0) + (finiteNonNeg(usage.cacheWriteTokens) ?? 0);
}

function effectiveOutputTokensFor(usage: NormalizedUsage | null | undefined): number | null {
    if (!usage) return null;
    const output = finiteNonNeg(usage.outputTokens);
    const reasoning = finiteNonNeg(usage.reasoningTokens);
    if (output === null) {
        return reasoning;
    }
    if (usage.outputIncludesReasoning) return output;
    return output + (reasoning ?? 0);
}

export class RunMetricsCollector {
    private readonly startedWallMs: number;
    private readonly startedMonoMs: number;
    private readonly runId: string;
    private readonly runEpoch: number;

    private modelCalls = 0;
    private toolCalls = 0;
    private preparingMs = 0;
    private streamingMs = 0;
    private retryBackoffMs = 0;
    private toolMs = 0;

    private firstStepEventMs: number | null = null;
    private firstStepVisibleMs: number | null = null;
    private ttftEventSumMs = 0;
    private ttftEventCount = 0;
    private ttftVisibleSumMs = 0;
    private ttftVisibleCount = 0;

    private inputTokens = 0;
    private outputTokens = 0;
    private thoughtTokens = 0;
    private effectiveOutputTokens = 0;
    private cacheReadTokens = 0;
    private cacheWriteTokens = 0;
    private cacheKnownReadTokens = 0;
    private cacheKnownDenominator = 0;
    private cacheReadKnownSteps = 0;
    private cacheReadTotalSteps = 0;

    private tpsOutputTokens = 0;
    private tpsStreamingMs = 0;

    private readonly foregroundIntervals: Array<[number, number]> = [];
    private readonly compactionCandidateIntervals = new Map<string, [number, number]>();
    private readonly completedCompactionIds = new Set<string>();
    private readonly completedCompactionIntervals: Array<[number, number]> = [];
    private readonly extraCompactionIntervals: Array<[number, number]> = [];
    private readonly stepSamples: RunStepMetricSample[] = [];
    private priorWallMs = 0;
    private priorCompactionWallMs = 0;
    private priorCompactionOverlapWallMs = 0;
    private priorCompactionCount = 0;

    constructor(
        identity: { runId: string; runEpoch: number },
        options?: { nowWallMs?: number; nowMonoMs?: number; initialMetrics?: RunProcessMetrics | null },
    ) {
        this.runId = identity.runId;
        this.runEpoch = identity.runEpoch;
        this.startedWallMs = options?.nowWallMs ?? Date.now();
        this.startedMonoMs = options?.nowMonoMs ?? performance.now();
        const prev = options?.initialMetrics;
        if (prev && typeof prev === 'object') {
            this.modelCalls = prev.modelCalls ?? 0;
            this.toolCalls = prev.toolCalls ?? 0;
            this.preparingMs = prev.preparingMs ?? 0;
            this.streamingMs = prev.streamingMs ?? 0;
            this.retryBackoffMs = prev.retryBackoffMs ?? 0;
            this.toolMs = prev.toolMs ?? 0;
            this.inputTokens = prev.inputTokens ?? 0;
            this.outputTokens = prev.outputTokens ?? 0;
            this.thoughtTokens = prev.thoughtTokens ?? 0;
            this.effectiveOutputTokens = prev.effectiveOutputTokens ?? 0;
            this.cacheReadTokens = prev.cacheReadTokens ?? 0;
            this.cacheWriteTokens = prev.cacheWriteTokens ?? 0;
            this.cacheReadKnownSteps = prev.cacheReadKnownSteps ?? 0;
            this.cacheReadTotalSteps = prev.cacheReadTotalSteps ?? 0;
            this.cacheKnownReadTokens = this.cacheReadTokens;
            if (typeof prev.cacheReadKnownDenominator === 'number' && Number.isFinite(prev.cacheReadKnownDenominator) && prev.cacheReadKnownDenominator >= 0) {
                this.cacheKnownDenominator = Math.round(prev.cacheReadKnownDenominator);
            } else if (prev.cacheReadKnownRate !== null && prev.cacheReadKnownRate !== undefined && prev.cacheReadKnownSteps && prev.inputTokens > 0) {
                if (prev.cacheReadKnownRate > 0) {
                    this.cacheKnownDenominator = Math.round(this.cacheReadTokens / prev.cacheReadKnownRate);
                } else if (this.cacheReadKnownSteps === this.cacheReadTotalSteps) {
                    this.cacheKnownDenominator = prev.inputTokens;
                }
            }
            if (typeof prev.tpsOutputTokens === 'number' && Number.isFinite(prev.tpsOutputTokens)
                && typeof prev.tpsStreamingMs === 'number' && Number.isFinite(prev.tpsStreamingMs)
                && prev.tpsOutputTokens >= 0 && prev.tpsStreamingMs >= 0) {
                this.tpsOutputTokens = Math.round(prev.tpsOutputTokens);
                this.tpsStreamingMs = Math.round(prev.tpsStreamingMs);
            } else if (prev.outputTps !== null && prev.outputTps !== undefined && prev.outputTps > 0 && prev.effectiveOutputTokens > 0) {
                this.tpsOutputTokens = prev.effectiveOutputTokens;
                this.tpsStreamingMs = Math.max(1, Math.round((prev.effectiveOutputTokens / prev.outputTps) * 1000));
            }
            this.firstStepEventMs = prev.ttftFirstEventMs ?? null;
            this.firstStepVisibleMs = prev.ttftFirstVisibleContentMs ?? null;
            if (typeof prev.ttftFirstEventSumMs === 'number' && Number.isFinite(prev.ttftFirstEventSumMs)
                && typeof prev.ttftFirstEventCount === 'number' && Number.isSafeInteger(prev.ttftFirstEventCount) && prev.ttftFirstEventCount > 0) {
                this.ttftEventSumMs = Math.max(0, Math.round(prev.ttftFirstEventSumMs));
                this.ttftEventCount = prev.ttftFirstEventCount;
            } else if (Array.isArray(prev.stepSamples) && prev.stepSamples.length > 0) {
                const vals = prev.stepSamples.map(s => s.ttftFirstEventMs).filter((v): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0);
                if (vals.length > 0) {
                    this.ttftEventSumMs = vals.reduce((sum, item) => sum + item, 0);
                    this.ttftEventCount = vals.length;
                }
            } else if (prev.avgTtftFirstEventMs !== null && prev.avgTtftFirstEventMs !== undefined && this.modelCalls > 0) {
                this.ttftEventSumMs = Math.round(prev.avgTtftFirstEventMs * this.modelCalls);
                this.ttftEventCount = this.modelCalls;
            } else if (this.firstStepEventMs !== null) {
                this.ttftEventSumMs = this.firstStepEventMs;
                this.ttftEventCount = 1;
            }
            if (typeof prev.ttftFirstVisibleSumMs === 'number' && Number.isFinite(prev.ttftFirstVisibleSumMs)
                && typeof prev.ttftFirstVisibleCount === 'number' && Number.isSafeInteger(prev.ttftFirstVisibleCount) && prev.ttftFirstVisibleCount > 0) {
                this.ttftVisibleSumMs = Math.max(0, Math.round(prev.ttftFirstVisibleSumMs));
                this.ttftVisibleCount = prev.ttftFirstVisibleCount;
            } else if (Array.isArray(prev.stepSamples) && prev.stepSamples.length > 0) {
                const vals = prev.stepSamples.map(s => s.ttftFirstVisibleContentMs).filter((v): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0);
                if (vals.length > 0) {
                    this.ttftVisibleSumMs = vals.reduce((sum, item) => sum + item, 0);
                    this.ttftVisibleCount = vals.length;
                }
            } else if (prev.avgTtftFirstVisibleContentMs !== null && prev.avgTtftFirstVisibleContentMs !== undefined && this.modelCalls > 0) {
                this.ttftVisibleSumMs = Math.round(prev.avgTtftFirstVisibleContentMs * this.modelCalls);
                this.ttftVisibleCount = this.modelCalls;
            } else if (this.firstStepVisibleMs !== null) {
                this.ttftVisibleSumMs = this.firstStepVisibleMs;
                this.ttftVisibleCount = 1;
            }
            if (Array.isArray(prev.stepSamples)) {
                this.stepSamples.push(...prev.stepSamples.slice(-MAX_STEP_SAMPLES).map(s => ({ ...s })));
            }
            this.priorWallMs = Math.max(0, prev.wallMs ?? 0);
            this.priorCompactionWallMs = Math.max(0, prev.compactionWallMs ?? 0);
            this.priorCompactionOverlapWallMs = Math.max(0, prev.compactionOverlapWallMs ?? 0);
            this.priorCompactionCount = Math.max(0, prev.compactionCount ?? 0);
        }
    }

    private toWallMs(monoMs: number): number {
        return this.startedWallMs + Math.max(0, monoMs - this.startedMonoMs);
    }

    recordForegroundInterval(startMonoMs: number, endMonoMs: number): void {
        if (!Number.isFinite(startMonoMs) || !Number.isFinite(endMonoMs) || endMonoMs <= startMonoMs) return;
        this.foregroundIntervals.push([this.toWallMs(startMonoMs), this.toWallMs(endMonoMs)]);
    }

    recordCompactionDrainInterval(startMonoMs: number, endMonoMs: number): void {
        if (!Number.isFinite(startMonoMs) || !Number.isFinite(endMonoMs) || endMonoMs <= startMonoMs) return;
        this.extraCompactionIntervals.push([this.toWallMs(startMonoMs), this.toWallMs(endMonoMs)]);
    }

    recordCompletedCompactionInterval(entry: { candidateId: string; startedAt: string; endedAt: string } | null | undefined): void {
        if (!entry || typeof entry.candidateId !== 'string' || !entry.candidateId) return;
        const parsedStart = Date.parse(entry.startedAt);
        const parsedEnd = Date.parse(entry.endedAt);
        if (!Number.isFinite(parsedStart) || !Number.isFinite(parsedEnd)) return;
        const start = Math.max(this.startedWallMs, parsedStart);
        const end = Math.max(start, parsedEnd);
        this.completedCompactionIds.add(entry.candidateId);
        this.compactionCandidateIntervals.delete(entry.candidateId);
        if (end > start) this.completedCompactionIntervals.push([start, end]);
    }

    observeCompaction(progress: RunCompactionProgress | null | undefined, observedWallMs = Date.now()): void {
        if (!progress) return;
        if (progress.runId !== this.runId || progress.runEpoch !== this.runEpoch) return;
        if (this.completedCompactionIds.has(progress.candidateId)) return;
        const state = String(progress.state ?? '').toLowerCase();
        const isInFlight = progress.inFlight === true
            || (typeof progress.inFlight === 'number' && progress.inFlight > 0)
            || ['pending', 'running', 'snapshotting', 'generating', 'publishing', 'summarizing', 'draining'].includes(state);
        const parsedStart = Date.parse(progress.startedAt);
        const start = Number.isFinite(parsedStart) ? Math.max(this.startedWallMs, parsedStart) : observedWallMs;
        const existing = this.compactionCandidateIntervals.get(progress.candidateId);
        if (!isInFlight) {
            // Once compaction reaches a settled state (ready/published/failed/cancelled), freeze its interval instead of stretching it to Date.now()
            if (!existing) {
                const parsedUpdated = typeof (progress as unknown as { updatedAt?: string }).updatedAt === 'string'
                    ? Date.parse((progress as unknown as { updatedAt?: string }).updatedAt!)
                    : NaN;
                const settledEnd = Number.isFinite(parsedUpdated) ? Math.max(start, parsedUpdated) : start;
                this.compactionCandidateIntervals.set(progress.candidateId, [start, settledEnd]);
            }
            return;
        }
        const end = Math.max(start, observedWallMs);
        if (!existing) {
            this.compactionCandidateIntervals.set(progress.candidateId, [start, end]);
        } else {
            this.compactionCandidateIntervals.set(progress.candidateId, [
                Math.min(existing[0], start),
                Math.max(existing[1], end),
            ]);
        }
    }

    recordToolExecution(durationMs: number, count: number, startMonoMs?: number, endMonoMs?: number): void {
        if (Number.isFinite(durationMs) && durationMs > 0) this.toolMs += durationMs;
        if (Number.isSafeInteger(count) && count > 0) this.toolCalls += count;
        if (startMonoMs !== undefined && endMonoMs !== undefined) {
            this.recordForegroundInterval(startMonoMs, endMonoMs);
        }
    }

    recordModelStep(input: {
        stepId: string;
        attemptId: string | null;
        modelId: string | null;
        preparingMs: number;
        streamingMs: number;
        activeStreamingMs?: number;
        retryBackoffMs?: number;
        ttftFirstEventMs: number | null;
        ttftFirstVisibleContentMs: number | null;
        usage: NormalizedUsage;
        prepStartMonoMs?: number;
        prepEndMonoMs?: number;
        streamStartMonoMs?: number;
        streamEndMonoMs?: number;
    }): void {
        this.modelCalls += 1;
        const prepMs = Math.max(0, Number.isFinite(input.preparingMs) ? Math.round(input.preparingMs) : 0);
        const backoffMs = Math.max(0, Number.isFinite(input.retryBackoffMs ?? 0) ? Math.round(input.retryBackoffMs ?? 0) : 0);
        const rawStreamMs = Math.max(0, Number.isFinite(input.streamingMs) ? Math.round(input.streamingMs) : 0);
        const activeStreamMs = input.activeStreamingMs !== undefined && Number.isFinite(input.activeStreamingMs)
            ? Math.max(0, Math.round(input.activeStreamingMs))
            : Math.max(0, rawStreamMs - backoffMs);

        this.preparingMs += prepMs;
        this.streamingMs += activeStreamMs;
        this.retryBackoffMs += backoffMs;

        if (input.prepStartMonoMs !== undefined && input.prepEndMonoMs !== undefined) {
            this.recordForegroundInterval(input.prepStartMonoMs, input.prepEndMonoMs);
        }
        if (input.streamStartMonoMs !== undefined && input.streamEndMonoMs !== undefined) {
            this.recordForegroundInterval(input.streamStartMonoMs, input.streamEndMonoMs);
        }

        const firstEvent = input.ttftFirstEventMs !== null && Number.isFinite(input.ttftFirstEventMs) && input.ttftFirstEventMs >= 0
            ? Math.round(input.ttftFirstEventMs) : null;
        const firstVisible = input.ttftFirstVisibleContentMs !== null && Number.isFinite(input.ttftFirstVisibleContentMs) && input.ttftFirstVisibleContentMs >= 0
            ? Math.round(input.ttftFirstVisibleContentMs) : null;
        if (firstEvent !== null) {
            if (this.firstStepEventMs === null) this.firstStepEventMs = firstEvent;
            this.ttftEventSumMs += firstEvent;
            this.ttftEventCount += 1;
        }
        if (firstVisible !== null) {
            if (this.firstStepVisibleMs === null) this.firstStepVisibleMs = firstVisible;
            this.ttftVisibleSumMs += firstVisible;
            this.ttftVisibleCount += 1;
        }

        const usage = input.usage;
        const effIn = effectiveInputTokens(usage);
        const cacheRead = finiteNonNeg(usage?.cacheReadTokens);
        const cacheWrite = finiteNonNeg(usage?.cacheWriteTokens);
        if (effIn === null) {
            // Missing input usage still counts toward total steps so cacheReadRate never falsely reports a complete ratio
            this.cacheReadTotalSteps += 1;
        } else {
            this.inputTokens += effIn;
            if (effIn > 0) {
                this.cacheReadTotalSteps += 1;
                if (cacheRead !== null) {
                    const clampedCacheRead = Math.min(effIn, cacheRead);
                    this.cacheReadKnownSteps += 1;
                    this.cacheKnownReadTokens += clampedCacheRead;
                    this.cacheKnownDenominator += effIn;
                    this.cacheReadTokens += clampedCacheRead;
                }
            }
        }
        const outTokens = finiteNonNeg(usage?.outputTokens) ?? 0;
        const reasonTokens = finiteNonNeg(usage?.reasoningTokens) ?? 0;
        const effOut = effectiveOutputTokensFor(usage) ?? 0;
        this.outputTokens += outTokens;
        this.thoughtTokens += reasonTokens;
        this.effectiveOutputTokens += effOut;
        if (cacheWrite !== null) this.cacheWriteTokens += cacheWrite;

        let stepTps: number | null = null;
        if (effOut > 0 && activeStreamMs > 0) {
            stepTps = round2(effOut / (activeStreamMs / 1000));
            this.tpsOutputTokens += effOut;
            this.tpsStreamingMs += activeStreamMs;
        }

        this.stepSamples.push({
            stepId: input.stepId,
            attemptId: input.attemptId,
            modelId: input.modelId,
            preparingMs: prepMs,
            ttftFirstEventMs: firstEvent,
            ttftFirstVisibleContentMs: firstVisible,
            streamingMs: activeStreamMs,
            retryBackoffMs: backoffMs,
            outputTokens: effOut,
            thoughtTokens: reasonTokens,
            tps: stepTps,
        });
        if (this.stepSamples.length > MAX_STEP_SAMPLES) {
            this.stepSamples.splice(0, this.stepSamples.length - MAX_STEP_SAMPLES);
        }
    }

    snapshot(nowMonoMs = performance.now()): RunProcessMetrics {
        const allCompactionIntervals: Array<[number, number]> = [
            ...this.compactionCandidateIntervals.values(),
            ...this.completedCompactionIntervals,
            ...this.extraCompactionIntervals,
        ];
        const compactionWallMs = this.priorCompactionWallMs + mergeIntervalsMs(allCompactionIntervals);
        const compactionOverlapWallMs = this.priorCompactionOverlapWallMs + intersectIntervalsMs(allCompactionIntervals, this.foregroundIntervals);
        const compactionExclusiveWallMs = Math.max(0, compactionWallMs - compactionOverlapWallMs);
        const wallMs = this.priorWallMs + Math.max(0, Math.round(nowMonoMs - this.startedMonoMs));

        const avgFirstEvent = this.ttftEventCount > 0 ? Math.round(this.ttftEventSumMs / this.ttftEventCount) : null;
        const avgFirstVisible = this.ttftVisibleCount > 0 ? Math.round(this.ttftVisibleSumMs / this.ttftVisibleCount) : null;
        const firstStepEventMs = this.firstStepEventMs;
        const firstStepVisibleMs = this.firstStepVisibleMs;

        const outputTps = this.tpsOutputTokens > 0 && this.tpsStreamingMs > 0
            ? round2(this.tpsOutputTokens / (this.tpsStreamingMs / 1000))
            : null;
        const cacheReadKnownRate = this.cacheReadKnownSteps > 0 && this.cacheKnownDenominator > 0
            ? round4(Math.min(1, Math.max(0, this.cacheKnownReadTokens / this.cacheKnownDenominator)))
            : null;
        const cacheReadRate = cacheReadKnownRate !== null && this.cacheReadKnownSteps === this.cacheReadTotalSteps
            ? cacheReadKnownRate
            : null;

        return {
            schemaVersion: 1,
            modelCalls: this.modelCalls,
            toolCalls: this.toolCalls,
            ttftFirstEventMs: firstStepEventMs,
            ttftFirstVisibleContentMs: firstStepVisibleMs,
            avgTtftFirstEventMs: avgFirstEvent,
            avgTtftFirstVisibleContentMs: avgFirstVisible,
            preparingMs: Math.round(this.preparingMs),
            streamingMs: Math.round(this.streamingMs),
            retryBackoffMs: Math.round(this.retryBackoffMs),
            toolMs: Math.round(this.toolMs),
            compactionWallMs,
            compactionOverlapWallMs,
            compactionExclusiveWallMs,
            wallMs,
            effectiveOutputTokens: this.effectiveOutputTokens,
            outputTps,
            inputTokens: this.inputTokens,
            outputTokens: this.outputTokens,
            thoughtTokens: this.thoughtTokens,
            cacheReadTokens: this.cacheReadTokens,
            cacheWriteTokens: this.cacheWriteTokens,
            cacheReadRate,
            cacheReadKnownRate,
            cacheReadKnownSteps: this.cacheReadKnownSteps,
            cacheReadTotalSteps: this.cacheReadTotalSteps,
            cacheReadKnownDenominator: this.cacheKnownDenominator,
            ttftFirstEventSumMs: this.ttftEventSumMs,
            ttftFirstEventCount: this.ttftEventCount,
            ttftFirstVisibleSumMs: this.ttftVisibleSumMs,
            ttftFirstVisibleCount: this.ttftVisibleCount,
            tpsOutputTokens: this.tpsOutputTokens,
            tpsStreamingMs: this.tpsStreamingMs,
            compactionCount: this.priorCompactionCount + new Set([
                ...this.compactionCandidateIntervals.keys(),
                ...this.completedCompactionIds,
            ]).size,
            stepSamples: this.stepSamples.map(sample => ({ ...sample })),
        };
    }

    compactSummary(nowMonoMs = performance.now()): Omit<RunProcessMetrics, 'stepSamples'> {
        const { stepSamples: _ignored, ...summary } = this.snapshot(nowMonoMs);
        return summary;
    }
}
