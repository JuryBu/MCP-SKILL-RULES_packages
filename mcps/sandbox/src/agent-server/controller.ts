import { randomUUID } from 'node:crypto';
import { AgentFault } from './protocol.js';
import type { ClientIdentity } from './protocol.js';
import type { StoreKey, StoreRecord } from './storage/port.js';

export const CONTROL_LEASE_MS = 90_000;

export interface ControlLease extends Record<string, unknown> {
    scope: 'server' | 'conversation';
    conversationId: string | null;
    principalId: string;
    clientId: string;
    controlLeaseId: string;
    controlEpoch: number;
    expiresAt: string;
    released: boolean;
}

export function controlKey(conversationId: string | null): StoreKey {
    return { conversationId, kind: 'control', id: conversationId ?? 'server' };
}

export function claimControl(previous: StoreRecord<ControlLease> | undefined, conversationId: string | null,
    client: ClientIdentity, takeover: boolean, now: number): StoreRecord<ControlLease> {
    const current = previous?.value;
    const active = current && !current.released && Date.parse(current.expiresAt) > now;
    const sameOwner = current?.principalId === client.principalId && current?.clientId === client.clientId;
    if (active && !sameOwner && (!takeover || current.principalId !== client.principalId)) {
        const remainingSeconds = Math.ceil((Date.parse(current.expiresAt) - now) / 1000);
        const samePrincipal = current.principalId === client.principalId;
        const hint = samePrincipal ? '可以让原窗口释放控制权，确认它不再操作后也可显式接管。' : '请联系原持有人释放控制权。';
        throw new AgentFault('CONTROL_CONFLICT',
            `另一个窗口正在控制${conversationId ? '这段对话' : '服务配置'}。若不再续期，约 ${remainingSeconds} 秒后可接手。${hint}`,
            { controlEpoch: current.controlEpoch, expiresAt: current.expiresAt, remainingSeconds, canTakeover: samePrincipal,
                ...(samePrincipal ? { holderClientId: current.clientId } : {}), hint });
    }
    return { key: controlKey(conversationId), revision: (previous?.revision ?? 0) + 1,
        value: { scope: conversationId ? 'conversation' : 'server', conversationId,
            principalId: client.principalId, clientId: client.clientId,
            controlLeaseId: active && sameOwner && !takeover ? current.controlLeaseId : randomUUID(),
            controlEpoch: active && sameOwner && !takeover ? current.controlEpoch : (current?.controlEpoch ?? 0) + 1,
            expiresAt: new Date(now + CONTROL_LEASE_MS).toISOString(), released: false } };
}

export function requireControl(record: StoreRecord<ControlLease> | undefined, params: Record<string, unknown>,
    client: ClientIdentity, now: number): ControlLease {
    const lease = record?.value;
    if (!lease || lease.released || Date.parse(lease.expiresAt) <= now || lease.principalId !== client.principalId
        || lease.clientId !== client.clientId || lease.controlLeaseId !== params.controlLeaseId || lease.controlEpoch !== params.controlEpoch) {
        throw new AgentFault('CONTROL_REQUIRED', '需要当前客户端持有的有效控制租约',
            { controlEpoch: lease?.controlEpoch ?? null, expiresAt: lease?.expiresAt ?? null });
    }
    return lease;
}
