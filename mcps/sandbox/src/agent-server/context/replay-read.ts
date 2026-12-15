import type { JsonValue } from '../protocol.js';
import type { NormalizedResponse } from '../providers/types.js';
import type { HistoryItem, StoreAttemptIdentity, StorePort } from '../storage/port.js';
import type { PersistedProviderAttempt } from '../storage/provider-journal.js';
import { AgentFault, canonicalJson } from '../protocol.js';
import { hotProviderResponse } from '../storage/raw-projection.js';
import { hashBytes } from './config.js';
import { checkAbort, ContextFault } from './errors.js';
import { readHistoryArtifact } from './artifact-source.js';
import type { ToolDelivery, ToolDeliveryIdentity } from './tool-delivery.js';

export interface ReplayIdentity {
    modelId: string | null;
    endpoint?: string;
    sourceAttempt?: Pick<StoreAttemptIdentity, 'state' | 'toolsAuthorized'>;
}

type ReadAttempt = (attemptId: string) => Promise<PersistedProviderAttempt | undefined>;

export function replayIdentities(store: StorePort, conversationId: string, readAttempt: ReadAttempt) {
    const batch = new Map<string, StoreAttemptIdentity>();
    const prefetch = async (ids: string[]) => {
        if (!store.readAttemptIdentities) return;
        const missing = [...new Set(ids)].filter(id => !batch.has(id));
        for (let offset = 0; offset < missing.length; offset += 128) {
            const keys = missing.slice(offset, offset + 128);
            let rows: StoreAttemptIdentity[];
            try {
                rows = await store.readAttemptIdentities(conversationId, keys);
            } catch (error) {
                if (error instanceof AgentFault && error.code === 'TEMPORARY_BACKEND_UNSUPPORTED') return;
                throw error;
            }
            for (const row of rows) {
                if (!keys.includes(row.attemptId) || batch.has(row.attemptId)) {
                    throw new ContextFault('SOURCE_GAP', '历史原请求与批量返回的身份不同');
                }
                batch.set(row.attemptId, row);
            }
        }
    };
    const resolve = async (item: HistoryItem, response: NormalizedResponse): Promise<ReplayIdentity> => {
        const attemptId = response.attemptId;
        if (!attemptId || item.attemptId && item.attemptId !== attemptId) {
            throw new ContextFault('SOURCE_GAP', '历史原请求与响应或历史条目attempt不同', { itemId: item.itemId, attemptId });
        }
        const known = batch.get(attemptId);
        if (known) return { modelId: known.modelId, endpoint: known.endpoint,
            sourceAttempt: { state: known.state, toolsAuthorized: known.toolsAuthorized } };
        const original = await readAttempt(attemptId);
        if (!original) return { modelId: null };
        if (original.attempt.attemptId !== attemptId) {
            throw new ContextFault('SOURCE_GAP', '历史原请求与响应身份不同', { itemId: item.itemId, attemptId });
        }
        const snapshot = original.attempt.snapshot;
        return { modelId: snapshot.modelId, endpoint: snapshot.endpoint, ...(snapshot.conversationId === conversationId
            ? { sourceAttempt: { state: original.state, toolsAuthorized: original.toolsAuthorized } } : {}) };
    };
    const originalRaw = async (response: NormalizedResponse): Promise<NormalizedResponse['raw'] | undefined> => {
        const { attemptId, raw } = response;
        if (!raw.rawRef || !attemptId) return undefined;
        const original = await readAttempt(attemptId);
        if (!original?.response || original.attempt.attemptId !== attemptId || original.response.attemptId !== attemptId
            || original.attempt.snapshot.conversationId !== conversationId || original.state !== 'committed'
            || original.toolsAuthorized !== false || original.response.raw.rawRef
            || canonicalJson(hotProviderResponse(original.response).raw) !== canonicalJson(raw)) return undefined;
        return original.response.raw;
    };
    return Object.assign(resolve, { prefetch, originalRaw });
}

function projectModel(value: JsonValue): JsonValue {
    if (!value || typeof value !== 'object' || Array.isArray(value) || value.kind !== 'model') return value;
    const response = value.response;
    if (!response || Array.isArray(response) || typeof response !== 'object'
        || Array.isArray(response.problems) && response.problems.length) return value;
    const raw = response.raw;
    if (!raw || Array.isArray(raw) || typeof raw !== 'object' || (!('body' in raw) && !('json' in raw))) return value;
    const { body: _body, json: _json, ...metadata } = raw;
    return { ...value, response: { ...response, raw: metadata } };
}

interface CacheEntry {
    conversationId: string;
    bytes: number;
    value: JsonValue | ToolDelivery;
}

export class ReplayReadCache {
    private readonly entries = new Map<string, CacheEntry>();
    private readonly covered = new Map<string, Set<string>>();
    private bytes = 0;

    constructor(private readonly store: StorePort, private readonly maximum = 6 * 1024 * 1024) {}

    private remember(key: string, conversationId: string, value: CacheEntry['value']): void {
        if (this.entries.has(key)) return;
        const bytes = Buffer.byteLength(canonicalJson(value)) + Buffer.byteLength(key);
        if (bytes > this.maximum / 2) return;
        while (this.entries.size && (this.bytes + bytes > this.maximum || this.entries.size >= 1024)) {
            this.release(this.entries.keys().next().value!);
        }
        this.entries.set(key, { conversationId, bytes, value: structuredClone(value) });
        this.bytes += bytes;
    }

    private release(key: string): void {
        const entry = this.entries.get(key);
        if (entry) {
            this.bytes -= entry.bytes;
            if (this.covered.get(entry.conversationId)?.has(key)) this.covered.delete(entry.conversationId);
        }
        this.entries.delete(key);
    }

    releaseConversation(conversationId: string): void {
        this.covered.delete(conversationId);
        for (const [key, entry] of this.entries) if (entry.conversationId === conversationId) this.release(key);
    }

    private itemKey(conversationId: string, historyEpoch: number, item: HistoryItem): string {
        return JSON.stringify(['history', conversationId, historyEpoch, item.itemId, item.contentId, item.kind,
            item.objectRef.hash, item.objectRef.rawBytes]);
    }

    cover(conversationId: string, historyEpoch: number, items: HistoryItem[]): void {
        this.covered.delete(conversationId);
        if (!items.length || items.length > this.entries.size) return;
        const keys = items.map(item => this.itemKey(conversationId, historyEpoch, item));
        if (keys.every(key => this.entries.has(key))) this.covered.set(conversationId, new Set(keys));
    }

    hasCoverage(conversationId: string): boolean {
        return this.covered.has(conversationId);
    }

    async read(conversationId: string, historyEpoch: number, item: HistoryItem, maxReadBytes: number, signal: AbortSignal): Promise<JsonValue> {
        checkAbort(signal);
        const { hash, rawBytes } = item.objectRef;
        const key = this.itemKey(conversationId, historyEpoch, item);
        const hit = this.entries.get(key);
        if (hit && item.value === undefined) return structuredClone(hit.value) as JsonValue;
        let value = item.value;
        if (value === undefined) {
            value = await readHistoryArtifact(this.store, { conversationId, item, maxReadBytes, signal, mediaExpansion: item.kind === 'model_step' });
        } else {
            const encoded = canonicalJson(value);
            if (Buffer.byteLength(encoded) !== rawBytes || hashBytes(encoded) !== hash) {
                throw new ContextFault('HISTORY_STALE', '页内正文和原件引用不一致', { itemId: item.itemId });
            }
        }
        checkAbort(signal);
        const replay = item.kind === 'model_step' ? projectModel(value) : value;
        if (rawBytes <= 32 * 1024 * 1024) this.remember(key, conversationId, replay);
        return replay;
    }

    async delivery(identity: ToolDeliveryIdentity, read: (identity: ToolDeliveryIdentity) => Promise<ToolDelivery | null>): Promise<ToolDelivery | null> {
        const key = JSON.stringify(['delivery', identity.conversationId, identity.runId, identity.runEpoch, identity.stepId, identity.callId]);
        const cached = this.entries.get(key);
        if (cached) return structuredClone(cached.value) as ToolDelivery;
        const result = await read(identity);
        if (result) this.remember(key, identity.conversationId, result);
        return result;
    }
}
