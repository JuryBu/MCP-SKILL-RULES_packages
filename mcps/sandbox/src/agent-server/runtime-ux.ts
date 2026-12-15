import { AgentFault } from './protocol.js';
import type { RunSnapshot } from './protocol.js';
import type { InteractionData } from './storage/port.js';
import { isTerminal } from './state-machine.js';

export function runCounts(runs: ReadonlyMap<string, RunSnapshot>, interactions: ReadonlyMap<string, InteractionData>) {
    let activeRunCount = 0;
    let unknownRunCount = 0;
    let pausedRunCount = 0;
    let pendingApprovalCount = 0;
    for (const run of runs.values()) {
        if (run.state === 'outcome_unknown') unknownRunCount++;
        else if (run.state === 'paused') pausedRunCount++;
        else if (!isTerminal(run)) activeRunCount++;
    }
    for (const item of interactions.values()) {
        if (item.kind === 'approval' && item.state === 'pending') pendingApprovalCount++;
    }
    return { activeRunCount, pendingApprovalCount, unknownRunCount, pausedRunCount, trackedRunCount: runs.size };
}

export function mergeConversationOptions(current: Record<string, unknown>, patch: Record<string, unknown>) {
    const next = { ...current, ...patch };
    for (const field of ['parameters', 'contextPolicy']) {
        if (!Object.hasOwn(patch, field)) continue;
        const change = patch[field];
        if (change === null) {
            delete next[field];
            continue;
        }
        if (!change || typeof change !== 'object' || Array.isArray(change)) {
            throw new AgentFault('INVALID_PARAMS', `options.${field} 须为对象。清除单项请把该项设为 null。`, { field });
        }
        const prior = current[field];
        const merged = { ...(prior && typeof prior === 'object' && !Array.isArray(prior) ? prior : {}), ...change };
        next[field] = Object.fromEntries(Object.entries(merged).filter(([key, value]) => value !== null || !Object.hasOwn(change, key)));
    }
    return next;
}
