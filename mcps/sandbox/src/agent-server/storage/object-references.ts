import type { SqlDatabase } from './internal.js';

export const objectReferenceColumns = {
    server_refs: ['target_id'],
    content_items: ['object_hash'],
    items: ['object_hash'],
    manifests: ['object_hash'],
    receipts: ['result_hash'],
    events: ['payload_hash'],
    workspace_changes: ['content_hash'],
    restore_plans: ['content_hash'],
    provider_attempt_journal: ['attempt_object_hash', 'snapshot_object_hash', 'response_object_hash', 'raw_object_hash', 'failure_object_hash'],
    provider_tool_intents: ['object_hash'],
    provider_tool_batches: ['object_hash'],
} as const;

export const GC_MICRO_BATCH_SIZE = 16;

export function managedObjectPath(path: string): boolean {
    return /^objects\/[a-f0-9]{2}\/[a-f0-9]{64}(?:\.media-json|\.zstd-v1)?$/.test(path.replaceAll('\\', '/'));
}

export function managedSegmentPath(path: string): boolean {
    return /^segments\/[a-f0-9]{64}\/[a-f0-9-]+\.sah$/.test(path.replaceAll('\\', '/'));
}

export function rowsOf(database: SqlDatabase, sql: string): Iterable<Record<string, unknown>> {
    const stmt = database.prepare(sql);
    return typeof stmt.iterate === 'function' ? stmt.iterate() : stmt.all();
}

export function collectObjectReferences(database: SqlDatabase) {
    const direct = new Set<string>();
    for (const row of rowsOf(database, "SELECT target_id FROM refs WHERE target_kind = 'object'")) {
        direct.add(String(row.target_id));
    }
    for (const [table, columns] of Object.entries(objectReferenceColumns)) {
        for (const row of rowsOf(database, `SELECT ${columns.join(',')} FROM ${table}`)) {
            for (const column of columns) {
                const value = row[column];
                if (typeof value === 'string') direct.add(value);
            }
        }
    }

    const incoming = new Map<string, number>();
    const payloadsBySource = new Map<string, string[]>();
    for (const row of rowsOf(database, 'SELECT source_hash,payload_hash FROM object_dependencies')) {
        const source = String(row.source_hash);
        const payload = String(row.payload_hash);
        incoming.set(payload, (incoming.get(payload) ?? 0) + 1);
        const payloads = payloadsBySource.get(source);
        if (payloads) payloads.push(payload);
        else payloadsBySource.set(source, [payload]);
    }

    return {
        has(hash: string): boolean {
            return direct.has(hash) || incoming.has(hash);
        },
        releaseCommittedSource(hash: string): string[] {
            const released: string[] = [];
            for (const payload of payloadsBySource.get(hash) ?? []) {
                const count = incoming.get(payload)!;
                if (count > 1) incoming.set(payload, count - 1);
                else {
                    incoming.delete(payload);
                    if (!direct.has(payload)) released.push(payload);
                }
            }
            payloadsBySource.delete(hash);
            return released;
        },
    };
}

export function collectReferencedSegmentIds(database: SqlDatabase): Set<string> {
    const referenced = new Set<string>();
    for (const row of rowsOf(database, 'SELECT DISTINCT segment_id FROM items WHERE segment_id IS NOT NULL')) {
        if (typeof row.segment_id === 'string') referenced.add(row.segment_id);
    }
    for (const row of rowsOf(database, "SELECT target_id FROM refs WHERE target_kind = 'segment'")) {
        if (typeof row.target_id === 'string') referenced.add(row.target_id);
    }
    return referenced;
}
