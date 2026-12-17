import { AgentClient, clientFailure } from '../agent-client/client.js';
import { AgentFault, METHOD_SPECS, type AgentEvent, type RpcResult } from '../agent-server/protocol.js';
import type { EventPage } from '../agent-client/events.js';
import { decodeArtifactJson } from '../agent-client/artifacts.js';

const SNAPSHOT_RETRY_DELAYS_MS = [0, 250, 750] as const;
const MAX_SNAPSHOT_REPLACEMENTS_WITHOUT_PROGRESS = 2;

export async function resolveRunResult(client: AgentClient, conversationId: string, result: RpcResult<Record<string, unknown>>): Promise<RpcResult<Record<string, unknown>>> {
    const contentId = result.data?.resultContentId;
    if (!result.ok || typeof contentId !== 'string' || !METHOD_SPECS['conversations.readArtifact']) return result;
    const artifact = await client.readArtifact(conversationId, contentId);
    if (!artifact.ok || !artifact.data) return { ...artifact, data: { run: result.data } };
    try {
        const { bytes: _bytes, ...reference } = artifact.data;
        return { ...result, data: { ...result.data, result: decodeArtifactJson(artifact.data), resultArtifact: reference } };
    } catch (error) { return { ...clientFailure(error), data: { run: result.data } }; }
}

export async function resolveContentPage(client: AgentClient, conversationId: string, result: RpcResult<Record<string, unknown>>, field: 'content' | 'value'): Promise<RpcResult<Record<string, unknown>>> {
    if (!result.ok || !Array.isArray(result.data?.items) || !METHOD_SPECS['conversations.readArtifact']) return result;
    const items: unknown[] = [];
    let remaining = 32 * 1024 * 1024;
    for (const source of result.data.items) {
        const item = source as Record<string, unknown>;
        if (Object.hasOwn(item, field) || typeof item.contentId !== 'string') { items.push(item); continue; }
        const objectRef = item.objectRef as Record<string, unknown> | undefined;
        const expected = field === 'value' && typeof objectRef?.hash === 'string' && typeof objectRef.rawBytes === 'number'
            ? { sha256: objectRef.hash, totalBytes: objectRef.rawBytes, mime: 'application/json' } : undefined;
        const artifact = await client.readArtifact(conversationId, item.contentId, { maxTotalBytes: remaining, expected });
        if (!artifact.ok || !artifact.data) return { ...artifact, data: { page: result.data, resolvedItems: items } };
        try {
            const { bytes: _bytes, ...reference } = artifact.data;
            items.push({ ...item, [field]: decodeArtifactJson(artifact.data), contentArtifact: reference });
            remaining -= artifact.data.totalBytes;
        } catch (error) { return { ...clientFailure(error), data: { page: result.data, resolvedItems: items } }; }
    }
    return { ...result, data: { ...result.data, items } };
}

export function eventText(event: AgentEvent): string | undefined {
    const payload = event.payload;
    for (const key of ['delta', 'text', 'textDelta', 'outputText']) if (typeof payload[key] === 'string') return payload[key] as string;
    const content = payload.content;
    if (typeof content === 'string') return content;
    return undefined;
}

export class ConversationMonitor {
    private running = false;
    private work: Promise<void> | null = null;
    private subscriptionId?: string;
    private wake?: () => void;
    private lastSnapshotAt = 0;
    private reconnectEvents = false;
    private retryEventsAt = 0;
    private eventsDisconnects = 0;
    private readonly onEventsDisconnected = () => {
        this.eventsDisconnects += 1;
        this.subscriptionId = undefined;
        this.reconnectEvents = true;
        this.retryEventsAt = 0;
        this.wake?.();
    };
    private readonly onNotification = (notification: { params?: Record<string, unknown> }) => {
        if (this.subscriptionId && notification.params?.subscriptionId === this.subscriptionId) this.wake?.();
    };

    constructor(readonly client: AgentClient, readonly conversationId: string, readonly handlers: {
        event?: (event: AgentEvent) => void | Promise<void>;
        snapshot?: (snapshot: Record<string, unknown>) => void | Promise<void>;
        error?: (result: RpcResult) => void | Promise<void>;
    }) {}

    async start(): Promise<void> {
        if (this.work) return;
        this.running = true;
        this.client.on('notification', this.onNotification);
        this.client.on('eventsDisconnected', this.onEventsDisconnected);
        const initializing = this.initialize();
        this.work = this.observe(initializing);
        await initializing.catch(() => {});
    }

    async stop(): Promise<void> {
        this.running = false;
        this.wake?.();
        await this.work;
    }

    private async initialize(): Promise<void> {
        await this.refresh();
        if (this.running) await this.subscribe();
    }

    private async observe(initializing: Promise<void>): Promise<void> {
        try {
            await initializing;
            await this.poll();
        } catch (error) {
            if (this.running) {
                try { await this.handlers.error?.(clientFailure(error)); } catch { }
            }
        } finally {
            this.running = false;
            this.client.removeListener('notification', this.onNotification);
            this.client.removeListener('eventsDisconnected', this.onEventsDisconnected);
            try { await this.dropSubscription(); }
            catch (error) { try { await this.handlers.error?.(clientFailure(error)); } catch { } }
            finally { this.work = null; }
        }
    }

    private async dropSubscription(): Promise<void> {
        const subscriptionId = this.subscriptionId;
        this.subscriptionId = undefined;
        if (subscriptionId) await this.client.unsubscribeEvents(subscriptionId);
    }

    private async subscribe(): Promise<void> {
        const disconnects = this.eventsDisconnects;
        const result = await this.client.subscribeEvents(this.conversationId, this.client.eventCursor.get(this.conversationId));
        const subscriptionId = (result.data as Record<string, unknown> | undefined)?.subscriptionId;
        if (!this.running || disconnects !== this.eventsDisconnects) {
            if (result.ok && typeof subscriptionId === 'string') await this.client.unsubscribeEvents(subscriptionId);
        } else if (result.ok && typeof subscriptionId === 'string' && subscriptionId) {
            this.subscriptionId = subscriptionId;
            this.reconnectEvents = false;
            this.retryEventsAt = 0;
        } else {
            this.reconnectEvents = true;
            this.retryEventsAt = Date.now() + 5000;
            await this.handlers.error?.(result.ok
                ? clientFailure(new AgentFault('PROTOCOL_MISMATCH', '事件订阅回执缺少订阅编号')) : result);
        }
    }

    private async refresh(replaceCursor = false): Promise<RpcResult> {
        const result = await this.client.request<Record<string, unknown>>('conversations.get', { conversationId: this.conversationId });
        this.lastSnapshotAt = Date.now();
        if (!this.running) return result;
        if (!result.ok || !result.data || (result.data.conversationId !== undefined && result.data.conversationId !== this.conversationId)
            || (replaceCursor && !result.eventCursor)) {
            const failed = result.ok ? clientFailure(new AgentFault('PROTOCOL_MISMATCH', '会话快照缺少当前会话或恢复所需的游标')) : result;
            await this.handlers.error?.(failed);
            return failed;
        }
        if (replaceCursor && result.eventCursor === this.client.eventCursor.get(this.conversationId)) {
            const stalled = clientFailure(new AgentFault('EVENT_SNAPSHOT_NOT_ADVANCED', '快照没有越过已知事件缺口', undefined, false, true));
            await this.handlers.error?.(stalled);
            return stalled;
        }
        await this.handlers.snapshot?.(result.data);
        if (this.running && result.eventCursor && (replaceCursor || this.client.eventCursor.get(this.conversationId) === undefined)) {
            this.client.eventCursor.reset(this.conversationId, result.eventCursor);
        }
        return result;
    }

    private async recoverSnapshot(cause: RpcResult): Promise<boolean> {
        await this.handlers.error?.(cause);
        let lastCode = cause.error?.code;
        for (const delayMs of SNAPSHOT_RETRY_DELAYS_MS) {
            const retryAt = Date.now() + delayMs;
            while (this.running && Date.now() < retryAt) await this.wait(retryAt - Date.now());
            if (!this.running) return false;
            const snapshot = await this.refresh(true);
            if (!this.running) return false;
            if (snapshot.ok) {
                await this.dropSubscription();
                this.reconnectEvents = true;
                this.retryEventsAt = 0;
                return true;
            }
            lastCode = snapshot.error?.code;
            if (!snapshot.error?.retryable && !['CONNECTION_LOST', 'IPC_UNAVAILABLE', 'IPC_TIMEOUT'].includes(lastCode ?? '')) break;
        }
        await this.reportRecoveryExhausted(lastCode);
        return false;
    }

    private async reportRecoveryExhausted(cause?: string): Promise<void> {
        await this.handlers.error?.(clientFailure(new AgentFault('EVENT_RECOVERY_EXHAUSTED',
            '事件观察已停止：无法补齐会话快照，原游标已保留。可重新打开原会话继续查看',
            { conversationId: this.conversationId, afterCursor: this.client.eventCursor.get(this.conversationId), cause }, false, true)));
    }

    private async poll(): Promise<void> {
        let attemptsSincePage = 0;
        const recover = async (cause: RpcResult): Promise<boolean> => {
            if (++attemptsSincePage <= MAX_SNAPSHOT_REPLACEMENTS_WITHOUT_PROGRESS) return this.recoverSnapshot(cause);
            await this.reportRecoveryExhausted(cause.error?.code);
            return false;
        };
        while (this.running) {
            if (this.reconnectEvents && Date.now() >= this.retryEventsAt) await this.subscribe();
            if (!this.running) break;
            const result = await this.client.readEvents(this.conversationId, { limit: 100, maxBytes: 256 * 1024 });
            if (!this.running) break;
            if (result.ok && result.data) {
                const page = result.data as EventPage;
                let cursor: string;
                try {
                    cursor = await this.client.eventCursor.apply(this.conversationId, page, async event => { await this.handlers.event?.(event); });
                } catch (error) {
                    if (!(error instanceof AgentFault) || error.code !== 'EVENT_GAP') throw error;
                    if (!await recover(clientFailure(error))) break;
                    continue;
                }
                attemptsSincePage = 0;
                if (!this.running) break;
                const ack = await this.client.ackEvents(this.conversationId, cursor, this.subscriptionId);
                if (!ack.ok && this.running) {
                    await this.dropSubscription();
                    this.reconnectEvents = true;
                    await this.handlers.error?.(ack);
                }
                if (!this.running) break;
                if (page.events.length || Date.now() - this.lastSnapshotAt >= 1000) await this.refresh();
                if (page.hasMore) continue;
            } else if (result.error?.code === 'CURSOR_EXPIRED') {
                if (!await recover(result)) break;
                continue;
            } else await this.handlers.error?.(result);
            if (this.running) await this.wait(500);
        }
    }

    private async wait(delayMs: number): Promise<void> {
        await new Promise<void>(resolveWait => {
            const finish = () => { clearTimeout(timer); this.wake = undefined; resolveWait(); };
            const timer = setTimeout(finish, delayMs);
            this.wake = finish;
            if (!this.running) finish();
        });
    }
}

export interface RunRecoveryHandle {
    conversationId: string;
    runId: string;
    run?: Record<string, unknown>;
    startReceiptId?: string;
    lastConfirmedCursor?: string;
}

export function preserveRunOnFailure(result: RpcResult, handle: RunRecoveryHandle): RpcResult {
    if (result.ok) return result;
    const data = result.data && typeof result.data === 'object' && !Array.isArray(result.data) ? result.data as Record<string, unknown> : {};
    return { ...result, data: {
        ...data, conversationId: handle.conversationId, runId: handle.runId,
        ...(handle.run && !data.run ? { run: handle.run } : {}),
        ...(handle.startReceiptId ? { startReceiptId: handle.startReceiptId } : {}),
        ...(handle.lastConfirmedCursor && !data.lastConfirmedCursor ? { lastConfirmedCursor: handle.lastConfirmedCursor } : {}),
    } };
}

export async function waitForExecution(client: AgentClient, conversationId: string, runId: string, options: {
    event?: (event: AgentEvent) => void | Promise<void>;
    onRunObserved?: (run: Record<string, unknown>, cursor?: string) => void;
    signal?: AbortSignal;
    nonInteractive?: boolean;
    afterCursor?: string;
    cleanupTimeoutMs?: number;
} = {}): Promise<RpcResult> {
    const monitor = new ConversationMonitor(client, conversationId, { event: options.event });
    const handle: RunRecoveryHandle = { conversationId, runId, lastConfirmedCursor: options.afterCursor };
    const finish = async (result: RpcResult<Record<string, unknown>>): Promise<RpcResult> =>
        preserveRunOnFailure(await resolveRunResult(client, conversationId, result), handle);
    let cleanupDeadline: number | undefined;
    try {
        if (options.afterCursor !== undefined) client.eventCursor.reset(conversationId, options.afterCursor);
        await monitor.start();
        while (!options.signal?.aborted) {
            const result = await client.request<Record<string, unknown>>('runs.get', { conversationId, runId });
            if (!result.ok) return preserveRunOnFailure(result, handle);
            if (result.data?.runId !== runId || result.data.conversationId !== conversationId) {
                throw new AgentFault('PROTOCOL_MISMATCH', '查询响应未确认原会话及执行身份');
            }
            const run = result.data;
            handle.run = run;
            handle.lastConfirmedCursor = result.eventCursor ?? handle.lastConfirmedCursor;
            if (!options.signal?.aborted) options.onRunObserved?.(run, result.eventCursor);
            if (run.state === 'outcome_unknown' || run.cleanupState === 'unconfirmed') return await finish(result);
            if (['succeeded', 'failed', 'cancelled', 'paused'].includes(String(run.state))) {
                if (['released', 'not_needed'].includes(String(run.cleanupState))) return await finish(
                    options.nonInteractive && run.state === 'paused' ? { ...result, data: { ...run, waitingForHuman: true } } : result);
                cleanupDeadline ??= Date.now() + (options.cleanupTimeoutMs ?? 30_000);
                if (Date.now() >= cleanupDeadline) return preserveRunOnFailure(clientFailure(new AgentFault('CLEANUP_UNCONFIRMED',
                    '执行已到终态，资源收尾仍待确认，请查询原执行', { conversationId, runId }, true)), handle);
            } else cleanupDeadline = undefined;
            if (options.nonInteractive && (run.state === 'waiting' || Array.isArray(run.pendingInteractionIds) && run.pendingInteractionIds.length)) {
                return { ...result, data: { ...run, waitingForHuman: true } };
            }
            await new Promise<void>(resolveWait => setTimeout(resolveWait, 200));
        }
        return preserveRunOnFailure(clientFailure(new AgentFault('FRONTEND_DETACHED', '前台已退出，原执行保留在核心，请按原执行号查询', { conversationId, runId }, true)), handle);
    } catch (error) {
        return preserveRunOnFailure(clientFailure(error), handle);
    } finally { await monitor.stop(); }
}

export interface CancelExecutionOptions {
    expectedRunEpoch?: number;
    reason?: string;
}

export async function cancelExecution(
    client: AgentClient,
    conversationId: string,
    runId: string,
    timeoutMs = 30_000,
    options: CancelExecutionOptions = {},
): Promise<RpcResult> {
    const handle: RunRecoveryHandle = { conversationId, runId };
    const fixedEpoch = typeof options.expectedRunEpoch === 'number'
        && Number.isSafeInteger(options.expectedRunEpoch)
        && options.expectedRunEpoch >= 1
        ? options.expectedRunEpoch
        : undefined;
    if (fixedEpoch === undefined) {
        return preserveRunOnFailure(clientFailure(new AgentFault(
            'STALE_RUN_EPOCH',
            '前台尚未确认当前执行代次，本次未自动读取最新代次并取消；请先查询 runs.get 确认最新状态后再重试取消',
            { conversationId, runId },
        )), handle);
    }
    const cancelled = await client.request<Record<string, unknown>>('runs.cancel', {
        conversationId,
        runId,
        expectedRunEpoch: fixedEpoch,
        reason: options.reason ?? '人工前台请求取消',
    });
    if (!cancelled.ok) return preserveRunOnFailure(cancelled, handle);
    handle.run = cancelled.data;
    handle.lastConfirmedCursor = cancelled.eventCursor;
    if (cancelled.data && typeof cancelled.data === 'object') {
        const data = cancelled.data;
        if (data.state === 'outcome_unknown') return cancelled;
        if (['succeeded', 'failed', 'cancelled'].includes(String(data.state))
            && ['released', 'not_needed'].includes(String(data.cleanupState))) {
            return preserveRunOnFailure(await resolveRunResult(client, conversationId, cancelled), handle);
        }
    }
    const deadline = Date.now() + timeoutMs;
    while (true) {
        const snapshot = await client.request<Record<string, unknown>>('runs.get', { conversationId, runId });
        if (!snapshot.ok) return preserveRunOnFailure(snapshot, handle);
        if (snapshot.data?.runId !== runId || snapshot.data.conversationId !== conversationId) {
            return preserveRunOnFailure(clientFailure(new AgentFault('PROTOCOL_MISMATCH', '取消后的查询未确认原会话及执行身份')), handle);
        }
        handle.run = snapshot.data;
        handle.lastConfirmedCursor = snapshot.eventCursor ?? handle.lastConfirmedCursor;
        if (snapshot.data.state === 'outcome_unknown') return snapshot;
        if (['succeeded', 'failed', 'cancelled'].includes(String(snapshot.data.state))
            && ['released', 'not_needed'].includes(String(snapshot.data.cleanupState))) {
            return preserveRunOnFailure(await resolveRunResult(client, conversationId, snapshot), handle);
        }
        if (Date.now() >= deadline) return preserveRunOnFailure(clientFailure(new AgentFault('CLEANUP_UNCONFIRMED',
            '取消已请求，资源收尾仍待确认，请查询原执行', { conversationId, runId }, true)), handle);
        await new Promise<void>(resolveWait => setTimeout(resolveWait, 100));
    }
}
