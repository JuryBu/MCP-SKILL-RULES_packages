import { createHash } from 'node:crypto';
import { closeSync, fstatSync, lstatSync, openSync, readSync } from 'node:fs';
import type { BigIntStats } from 'node:fs';
import { AgentFault } from '../protocol.js';
import type { SqlDatabase } from './internal.js';
import { COLD_PROVIDER_RAW_CODEC, decompressColdProviderRaw } from './object-compression.js';

const MAX_CACHED_BYTES = 32 * 1024 * 1024;
const READ_CHUNK_BYTES = 64 * 1024;

interface StoredObject {
    path: string;
    storedHash: string;
    storedBytes: number;
}

interface SliceObject extends StoredObject {
    hash: string;
    rawBytes: number;
    revision: string;
    codec: 'identity' | typeof COLD_PROVIDER_RAW_CODEC;
}

interface VerifiedSnapshot {
    database: SqlDatabase;
    object: SliceObject;
    version: BigIntStats;
    bytes: Buffer;
}

function sameFileVersion(previous: BigIntStats, current: BigIntStats): boolean {
    return current.isFile() && previous.dev === current.dev && previous.ino === current.ino
        && previous.birthtimeNs === current.birthtimeNs && previous.ctimeNs === current.ctimeNs
        && previous.mtimeNs === current.mtimeNs && previous.size === current.size && previous.nlink === current.nlink;
}

function stableObjectFile<Result>(object: StoredObject, read: (descriptor: number, version: BigIntStats) => Result): {
    value: Result; version: BigIntStats;
} {
    try {
        const linked = lstatSync(object.path, { bigint: true });
        if (!linked.isFile() || linked.size !== BigInt(object.storedBytes)) throw new Error('file type or size');
        const descriptor = openSync(object.path, 'r');
        try {
            const version = fstatSync(descriptor, { bigint: true });
            if (!sameFileVersion(linked, version)) throw new Error('file changed before read');
            const value = read(descriptor, version);
            if (!sameFileVersion(version, fstatSync(descriptor, { bigint: true }))
                || !sameFileVersion(version, lstatSync(object.path, { bigint: true }))) throw new Error('file changed during read');
            return { value, version };
        } finally {
            closeSync(descriptor);
        }
    } catch (error) {
        if (error instanceof AgentFault) throw error;
        throw new AgentFault('STORAGE_SEGMENT_CORRUPT', '内容对象的文件身份、大小或哈希校验失败', { hash: object.storedHash });
    }
}

function readVerifiedRange(descriptor: number, object: StoredObject, offset: number, byteCount: number): Buffer {
    const page = Buffer.allocUnsafe(byteCount);
    const entire = offset === 0 && byteCount === object.storedBytes;
    const chunk = entire ? page : Buffer.allocUnsafe(Math.min(READ_CHUNK_BYTES, object.storedBytes));
    const checksum = createHash('sha256');
    let position = 0;
    while (position < object.storedBytes) {
        const start = entire ? position : 0;
        const length = readSync(descriptor, chunk, start, Math.min(READ_CHUNK_BYTES, object.storedBytes - position), position);
        if (length === 0) throw new Error('short read');
        checksum.update(chunk.subarray(start, start + length));
        if (!entire) {
            const copyStart = Math.max(position, offset);
            const copyEnd = Math.min(position + length, offset + byteCount);
            if (copyEnd > copyStart) chunk.copy(page, copyStart - offset, copyStart - position, copyEnd - position);
        }
        position += length;
    }
    if (checksum.digest('hex') !== object.storedHash) throw new Error('stored hash');
    return page;
}

export function readVerifiedObjectFile(object: StoredObject): Buffer {
    return stableObjectFile(object, descriptor => readVerifiedRange(descriptor, object, 0, object.storedBytes)).value;
}

function sameObject(previous: SliceObject, current: SliceObject): boolean {
    return previous.path === current.path && previous.hash === current.hash && previous.codec === current.codec
        && previous.storedHash === current.storedHash && previous.storedBytes === current.storedBytes
        && previous.rawBytes === current.rawBytes && previous.revision === current.revision;
}

export class ObjectSlices {
    private cached?: VerifiedSnapshot;

    invalidate(path: string): void {
        if (this.cached?.object.path === path) this.cached = undefined;
    }

    read(database: SqlDatabase, object: SliceObject, offset: number, maxBytes: number) {
        if (offset > object.rawBytes) {
            throw new AgentFault('INVALID_PARAMS', '原件偏移超过总字节数', { totalBytes: object.rawBytes });
        }
        const byteCount = Math.min(maxBytes, object.rawBytes - offset);
        const end = offset + byteCount;
        const target = this.cached?.database === database && sameObject(this.cached.object, object) ? this.cached : undefined;
        this.cached = undefined;
        const { value, version } = stableObjectFile(object, (descriptor, current) => {
            const cacheable = object.rawBytes <= MAX_CACHED_BYTES && current.dev !== 0n && current.ino !== 0n
                && current.birthtimeNs > 0n && current.ctimeNs > 0n && current.nlink === 1n;
            if (cacheable && target && sameFileVersion(target.version, current)) {
                return { page: target.bytes.subarray(offset, end), bytes: target.bytes };
            }
            if (object.codec === COLD_PROVIDER_RAW_CODEC) {
                const stored = readVerifiedRange(descriptor, object, 0, object.storedBytes);
                const decoded = decompressColdProviderRaw(stored, object.rawBytes, object.hash);
                return { page: decoded.subarray(offset, end), bytes: cacheable ? decoded : undefined };
            }
            if (cacheable) {
                const bytes = readVerifiedRange(descriptor, object, 0, object.rawBytes);
                return { page: bytes.subarray(offset, end), bytes };
            }
            return { page: readVerifiedRange(descriptor, object, offset, byteCount), bytes: undefined };
        });
        if (value.bytes) this.cached = { database, object, version, bytes: value.bytes };
        return { mime: 'application/json' as const, totalBytes: object.rawBytes, sha256: object.hash, offset,
            dataBase64: value.page.toString('base64'), nextOffset: end < object.rawBytes ? end : null,
            complete: end === object.rawBytes };
    }
}
