import { AgentFault } from '../protocol.js';
import type { RequestSnapshot } from '../providers/types.js';
import type { SqlDatabase, SqlRow } from './internal.js';
import type { ObjectFiles } from './objects.js';
import type { StoreAttemptIdentity } from './port.js';

export type ProviderAttemptIdentity = StoreAttemptIdentity;

interface FrozenIdentity {
    conversationId: string;
    objectHash: string;
    snapshotHash: string;
    modelId: string;
    endpoint: string;
}

const BATCH_SIZE = 128;
const CACHE_SIZE = 4096;

export class ProviderAttemptIdentities {
    private readonly cache = new Map<string, FrozenIdentity>();

    constructor(private readonly database: SqlDatabase, private readonly files: ObjectFiles) {}

    read(conversationId: string, attemptIds: string[]): ProviderAttemptIdentity[] {
        const ids = [...new Set(attemptIds)];
        const identities: ProviderAttemptIdentity[] = [];
        for (let offset = 0; offset < ids.length; offset += BATCH_SIZE) {
            const batch = ids.slice(offset, offset + BATCH_SIZE);
            const rows = this.database.prepare(`SELECT attempts.attempt_id,attempts.run_id,attempts.run_epoch,attempts.action_id,
                attempts.body_hash,attempts.snapshot_hash,journal.snapshot_object_hash,journal.state,journal.tools_authorized
                FROM attempts JOIN provider_attempt_journal AS journal USING(attempt_id)
                WHERE attempts.cid = ? AND attempts.attempt_id IN (${batch.map(() => '?').join(',')})`).all(conversationId, ...batch);
            const byId = new Map(rows.map(row => [String(row.attempt_id), row]));
            for (const attemptId of batch) {
                const row = byId.get(attemptId);
                if (!row) continue;
                const { modelId, endpoint } = this.frozen(attemptId, conversationId, row);
                identities.push({ attemptId, modelId, endpoint, toolsAuthorized: Number(row.tools_authorized) === 1, state: String(row.state) });
            }
        }
        return identities;
    }

    remember(attemptId: string, objectHash: string, snapshot: RequestSnapshot): FrozenIdentity {
        const identity = { conversationId: snapshot.conversationId, objectHash, snapshotHash: snapshot.snapshotHash,
            modelId: snapshot.modelId, endpoint: snapshot.endpoint };
        this.touch(attemptId, identity);
        return identity;
    }

    private touch(attemptId: string, identity: FrozenIdentity): void {
        this.cache.delete(attemptId);
        this.cache.set(attemptId, identity);
        if (this.cache.size > CACHE_SIZE) this.cache.delete(this.cache.keys().next().value!);
    }

    private frozen(attemptId: string, conversationId: string, row: SqlRow): FrozenIdentity {
        const objectHash = String(row.snapshot_object_hash);
        const known = this.cache.get(attemptId);
        if (known?.conversationId === conversationId && known.objectHash === objectHash && known.snapshotHash === row.snapshot_hash) {
            this.touch(attemptId, known);
            return known;
        }
        const snapshot = this.files.read(this.database, objectHash) as RequestSnapshot;
        if (!snapshot || snapshot.conversationId !== conversationId || snapshot.snapshotHash !== row.snapshot_hash
            || snapshot.runId !== row.run_id || snapshot.runEpoch !== Number(row.run_epoch)
            || snapshot.actionId !== row.action_id || snapshot.bodyHash !== row.body_hash
            || typeof snapshot.modelId !== 'string' || typeof snapshot.endpoint !== 'string') {
            throw new AgentFault('STORAGE_SEGMENT_CORRUPT', '供应商尝试的索引与冻结请求身份不一致', { attemptId });
        }
        return this.remember(attemptId, objectHash, snapshot);
    }
}
