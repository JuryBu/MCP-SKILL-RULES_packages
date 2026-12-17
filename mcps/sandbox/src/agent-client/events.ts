import { AgentFault, type AgentEvent } from '../agent-server/protocol.js';

export interface EventPage {
    events: AgentEvent[];
    nextCursor: string;
    hasMore: boolean;
    snapshot?: unknown;
}

export class AppliedEventCursor {
    private readonly sequences = new Map<string, bigint>();
    private readonly eventIds = new Map<string, string>();
    private readonly cursors = new Map<string, string>();
    private readonly maxRememberedIds = 2048;

    get(conversationId: string): string | undefined {
        return this.cursors.get(conversationId);
    }

    reset(conversationId: string, cursor?: string, eventSeq?: string): void {
        const sequence = eventSeq === undefined ? this.cursorSequence(conversationId, cursor) : this.parseSequence(eventSeq);
        this.sequences.delete(conversationId);
        if (sequence !== undefined) this.sequences.set(conversationId, sequence);
        if (cursor === undefined) this.cursors.delete(conversationId);
        else this.cursors.set(conversationId, cursor);
        for (const [key, owner] of this.eventIds) if (owner === conversationId) this.eventIds.delete(key);
    }

    async apply(conversationId: string, page: EventPage, handler: (event: AgentEvent) => void | Promise<void>): Promise<string> {
        for (const event of page.events) {
            if (event.conversationId !== conversationId) throw new AgentFault('PROTOCOL_MISMATCH', '事件页包含其他会话的事件');
            const sequence = this.parseSequence(event.eventSeq);
            const previous = this.sequences.get(conversationId);
            const idKey = JSON.stringify([conversationId, event.eventId]);
            if (this.eventIds.has(idKey) || (previous !== undefined && sequence <= previous)) continue;
            if (previous !== undefined && sequence !== previous + 1n) throw new AgentFault('EVENT_GAP', '事件序号存在缺口，请从已应用游标补读', {
                conversationId, afterCursor: this.get(conversationId), expectedEventSeq: String(previous + 1n), actualEventSeq: event.eventSeq,
            });
            await handler(event);
            this.sequences.set(conversationId, sequence);
            this.eventIds.set(idKey, conversationId);
            if (this.eventIds.size > this.maxRememberedIds) this.eventIds.delete(this.eventIds.keys().next().value!);
        }
        this.cursors.set(conversationId, page.nextCursor);
        return page.nextCursor;
    }

    private cursorSequence(conversationId: string, cursor?: string): bigint | undefined {
        if (!cursor?.startsWith('v1.')) return undefined;
        try {
            const value: unknown = JSON.parse(Buffer.from(cursor.slice(3), 'base64url').toString('utf8'));
            if (Array.isArray(value) && value.length === 3 && value[0] === conversationId && typeof value[2] === 'string') {
                return this.parseSequence(value[2]);
            }
        } catch { }
        throw new AgentFault('PROTOCOL_MISMATCH', '快照游标不属于当前会话或格式无效', { conversationId });
    }

    private parseSequence(value: string): bigint {
        if (!/^(0|[1-9][0-9]*)$/.test(value)) throw new AgentFault('PROTOCOL_MISMATCH', '事件序号须为非负十进制字符串');
        return BigInt(value);
    }
}
