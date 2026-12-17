import { AgentFault } from './protocol.js';
import type { RunSnapshot } from './protocol.js';
import type { InteractionData, StorePort, StoreRecord } from './storage/port.js';
import { isTerminal, transitionRun } from './state-machine.js';

export function isPendingApproval(interaction: InteractionData): boolean {
    return interaction.state === 'pending' || interaction.state === 'approved' || interaction.state === 'denied';
}

export async function* recoveryRecords<Value>(store: Pick<StorePort, 'listRecords' | 'capabilities'>,
    kind: 'run' | 'interaction'): AsyncGenerator<StoreRecord<Value>> {
    const recoveryOnly = store.capabilities.persistent ? true : undefined;
    let cursor: string | undefined;
    for (;;) {
        const page = await store.listRecords<Value>({ kind, ...(recoveryOnly ? { recoveryOnly } : {}), limit: 200, cursor });
        yield* page.items;
        if (!page.hasMore) return;
        if (!page.nextCursor || page.nextCursor === cursor || !page.items.length) {
            throw new AgentFault('STORAGE_CURSOR_STALE', '恢复分页没有向前推进，保留原运行状态');
        }
        cursor = page.nextCursor;
    }
}

export function recoverRun<Value extends RunSnapshot>(run: Value): Value {
    if (isTerminal(run) || run.state === 'paused' || run.state === 'outcome_unknown') return run;
    const uncertain = run.state === 'running' || run.state === 'stopping' || run.effectState === 'unknown';
    const recovering = transitionRun(run, 'recovering', { runEpoch: run.runEpoch + 1 } as Partial<Value>);
    return transitionRun(recovering, uncertain ? 'outcome_unknown' : 'paused', {
        phase: null, stopReason: uncertain ? 'RESTART_RECONCILIATION_REQUIRED' : 'RESTART_RESUME_REQUIRED',
        effectState: uncertain ? 'unknown' : run.effectState,
        resultStatus: uncertain ? 'unknown' : run.resultStatus,
        cleanupState: uncertain ? 'unconfirmed' : 'not_needed',
    } as Partial<Value>);
}
