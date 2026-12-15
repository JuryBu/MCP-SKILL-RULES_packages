import type { ExecutionLease } from './contracts.js';

export interface CompactionInterval {
    candidateId: string;
    startedAt: string;
    endedAt: string;
}

interface TimingGroup {
    conversationId: string;
    intervals: CompactionInterval[];
}

export class CompactionTimings {
    private readonly runs = new Map<string, TimingGroup>();

    constructor(private readonly capacity: number) {}

    record(execution: ExecutionLease, candidateId: string, start: number, end: number): void {
        if (execution.kind !== 'task' || !Number.isFinite(start) || !Number.isFinite(end)) return;
        const { conversationId, runId, runEpoch } = execution;
        const key = JSON.stringify([conversationId, runId, runEpoch]);
        const group: TimingGroup = this.runs.get(key) ?? { conversationId, intervals: [] };
        group.intervals.push({ candidateId, startedAt: new Date(start).toISOString(),
            endedAt: new Date(Math.max(start, end)).toISOString() });
        if (group.intervals.length > 128) group.intervals.shift();
        this.runs.delete(key);
        this.runs.set(key, group);
        while (this.runs.size > this.capacity) this.runs.delete(this.runs.keys().next().value!);
    }

    take(conversationId: string, runId: string, runEpoch: number): CompactionInterval[] {
        const key = JSON.stringify([conversationId, runId, runEpoch]);
        const group = this.runs.get(key);
        this.runs.delete(key);
        return group?.intervals ?? [];
    }

    release(conversationId: string): void {
        for (const [key, group] of this.runs) if (group.conversationId === conversationId) this.runs.delete(key);
    }
}
