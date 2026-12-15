import { createHash, randomUUID } from 'node:crypto';
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, renameSync, unlinkSync, writeSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { AgentFault, canonicalJson } from '../protocol.js';
import type { SqlDatabase, SqlRow } from './internal.js';
import { DEFAULT_ARTIFACT_BYTES, MAX_ARTIFACT_BYTES } from './port.js';
import { BinaryObjectFiles } from '../media/binary-files.js';
import { canonicalJsonByteChunks, MediaPayloadCodec, MEDIA_PAYLOAD_CODEC } from '../media/payload-codec.js';
import type { EncodedMediaPayload } from '../media/payload-codec.js';
import type { BinaryPayloadRef, PreparedBinaryPayload } from '../media/types.js';
import { insertBinaryObject } from './media-transactions.js';
import { COLD_PROVIDER_RAW_CODEC, COLD_PROVIDER_RAW_KIND, compressColdProviderRaw, decompressColdProviderRaw } from './object-compression.js';
import { ObjectSlices, readVerifiedObjectFile } from './object-slices.js';

export interface PreparedObject {
    hash: string;
    kind: string;
    bytes: number;
    path: string;
    created: boolean;
    codec?: 'identity' | typeof MEDIA_PAYLOAD_CODEC | typeof COLD_PROVIDER_RAW_CODEC;
    storedHash?: string;
    storedBytes?: number;
    mediaRefs?: BinaryPayloadRef[];
}

export interface ObjectFilesOptions {
    isolatedColdProviderRawCodec?: typeof COLD_PROVIDER_RAW_CODEC;
}

export function storagePath(root: string, storedPath: string): string {
    const fullPath = resolve(root, storedPath);
    const inside = relative(root, fullPath);
    if (!inside || inside.startsWith(`..${sep}`) || inside === '..' || resolve(storedPath) === storedPath) {
        throw new AgentFault('STORAGE_SEGMENT_CORRUPT', '存储索引中的文件位置无效');
    }
    return fullPath;
}

export function sha256(bytes: Uint8Array | string): string {
    return createHash('sha256').update(bytes).digest('hex');
}

export class ObjectFiles {
    private readonly payloadCodec: MediaPayloadCodec;
    private readonly slices = new ObjectSlices();
    private readonly representationLimit: number;
    private readonly sourceLimit: number;
    private readonly writeColdZstd: boolean;

    constructor(private readonly root: string, private readonly maxBytes: number, options: ObjectFilesOptions = {}) {
        this.writeColdZstd = options.isolatedColdProviderRawCodec === COLD_PROVIDER_RAW_CODEC;
        const maxPayloadBytes = Math.min(maxBytes, 32 * 1024 * 1024);
        this.representationLimit = maxBytes + Math.min(maxBytes, 8 * 1024 * 1024);
        this.sourceLimit = Math.min(256 * 1024 * 1024, maxBytes * 8);
        this.payloadCodec = new MediaPayloadCodec(new BinaryObjectFiles(root, maxPayloadBytes),
            { maxSourceBytes: this.sourceLimit, maxPayloadBytes, maxTotalPayloadBytes: maxPayloadBytes,
                maxMetadataBytes: this.representationLimit, maxDecodedBytes: maxBytes });
    }

    prepare(value: unknown, kind: string, onPreparedBinary?: (payload: PreparedBinaryPayload) => void): PreparedObject {
        const encoded = this.payloadCodec.encode(value, onPreparedBinary);
        if (!encoded) {
            try { for (const _chunk of canonicalJsonByteChunks(value, { maxBytes: this.maxBytes })) { } }
            catch (error) {
                if (error instanceof AgentFault && error.code === 'TEMPORARY_CONTENT_LIMIT') {
                    throw new AgentFault('STORAGE_CONTENT_LIMIT', '单个持久对象超过当前读取上限', { maxBytes: this.maxBytes });
                }
                throw error;
            }
        }
        const bytes = Buffer.from(canonicalJson(encoded ?? value));
        const rawBytes = encoded?.sourceBytes ?? bytes.length;
        const hash = encoded?.sourceHash ?? sha256(bytes);
        if (rawBytes > (encoded ? this.sourceLimit : this.maxBytes) || bytes.length > this.representationLimit) {
            throw new AgentFault('STORAGE_CONTENT_LIMIT', '单个持久对象超过当前读取上限',
                { bytes: rawBytes, maxBytes: encoded ? this.sourceLimit : this.maxBytes });
        }
        const identityPath = join('objects', hash.slice(0, 2), hash);
        const cold = !encoded && this.writeColdZstd && kind === COLD_PROVIDER_RAW_KIND;
        if ((encoded || cold) && rawBytes <= this.maxBytes && existsSync(storagePath(this.root, identityPath))) {
            this.readBytes(identityPath, hash, rawBytes);
            return { hash, kind, bytes: rawBytes, path: identityPath, created: false,
                codec: 'identity', storedHash: hash, storedBytes: rawBytes, mediaRefs: [] };
        }
        const compressed = cold ? compressColdProviderRaw(bytes) : undefined;
        const stored = compressed ?? bytes;
        const codec = encoded ? MEDIA_PAYLOAD_CODEC : compressed ? COLD_PROVIDER_RAW_CODEC : 'identity';
        const storedHash = codec === 'identity' ? hash : sha256(stored);
        const storedPath = codec === 'identity' ? identityPath : join('objects', storedHash.slice(0, 2),
            `${storedHash}.${codec === MEDIA_PAYLOAD_CODEC ? 'media-json' : COLD_PROVIDER_RAW_CODEC}`);
        const finalPath = storagePath(this.root, storedPath);
        const prepared: Omit<PreparedObject, 'created'> = { hash, kind, bytes: rawBytes, path: storedPath, codec, storedHash, storedBytes: stored.length,
            mediaRefs: encoded ? this.payloadCodec.references(encoded) : [] };
        if (existsSync(finalPath)) {
            this.readBytes(storedPath, storedHash, stored.length, this.representationLimit);
            return { ...prepared, created: false };
        }
        const stagingPath = join(this.root, 'staging', `${randomUUID()}.object`);
        mkdirSync(join(this.root, 'staging'), { recursive: true });
        mkdirSync(dirname(finalPath), { recursive: true });
        let descriptor: number | undefined;
        try {
            descriptor = openSync(stagingPath, 'wx', 0o600);
            let offset = 0;
            while (offset < stored.length) offset += writeSync(descriptor, stored, offset, Math.min(64 * 1024, stored.length - offset));
            fsyncSync(descriptor);
            closeSync(descriptor);
            descriptor = undefined;
            renameSync(stagingPath, finalPath);
            return { ...prepared, created: true };
        } catch {
            throw new AgentFault('STORAGE_DURABILITY_FAILED', '对象字节未能可靠保存，事务未提交');
        } finally {
            if (descriptor !== undefined) closeSync(descriptor);
            if (existsSync(stagingPath)) unlinkSync(stagingPath);
        }
    }

    insert(database: SqlDatabase, object: PreparedObject): void {
        if (object.codec === COLD_PROVIDER_RAW_CODEC && (!this.writeColdZstd || object.kind !== COLD_PROVIDER_RAW_KIND)) {
            throw new AgentFault('INVALID_PARAMS', '仅隔离启用的冷供应商原生响应可写入 zstd-v1');
        }
        database.prepare('INSERT INTO objects (hash, kind, mime, raw_bytes, stored_bytes, codec, stored_hash, path, state, generation) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(hash) DO NOTHING')
            .run(object.hash, object.kind, 'application/json', object.bytes, object.storedBytes ?? object.bytes,
                object.codec ?? 'identity', object.storedHash ?? object.hash, object.path, 'ready', 1);
        const actual = this.objectRow(database, object.hash);
        if (Number(actual.raw_bytes) !== object.bytes) throw new AgentFault('STORAGE_SEGMENT_CORRUPT', '对象原字节索引与已准备内容不一致');
        if ((actual.codec === COLD_PROVIDER_RAW_CODEC || object.codec === COLD_PROVIDER_RAW_CODEC)
            && storagePath(this.root, String(actual.path)) !== storagePath(this.root, object.path)) {
            if (actual.codec === MEDIA_PAYLOAD_CODEC) this.payloadCodec.readJsonSlice(this.envelope(actual, object.hash), 0, 1);
            else this.plainObjectBytes(actual, object.hash);
            this.discardUncommitted(database, [object]);
        }
        if (actual.codec === MEDIA_PAYLOAD_CODEC) {
            const references = actual.stored_hash === object.storedHash && object.mediaRefs
                ? object.mediaRefs : this.payloadCodec.references(this.envelope(actual, object.hash));
            for (const reference of references) {
                insertBinaryObject(database, reference);
                database.prepare('INSERT OR IGNORE INTO object_dependencies (source_hash,payload_hash) VALUES (?,?)')
                    .run(object.hash, reference.sha256);
            }
        }
    }

    read(database: SqlDatabase, hash: string): unknown {
        return this.readJson(this.objectRow(database, hash), hash);
    }

    private plainObjectBytes(row: SqlRow, hash: string): Buffer {
        if (row.codec === COLD_PROVIDER_RAW_CODEC) {
            const stored = this.readBytes(String(row.path), String(row.stored_hash), Number(row.stored_bytes));
            return decompressColdProviderRaw(stored, Number(row.raw_bytes), hash);
        }
        return this.readBytes(String(row.path), hash, Number(row.raw_bytes));
    }

    private readJson(row: SqlRow, hash: string): unknown {
        if (row.codec === MEDIA_PAYLOAD_CODEC) return this.payloadCodec.decode(this.envelope(row, hash));
        const bytes = this.plainObjectBytes(row, hash);
        try {
            return JSON.parse(bytes.toString('utf8')) as unknown;
        } catch {
            throw new AgentFault('STORAGE_SEGMENT_CORRUPT', '内容对象JSON校验失败', { hash });
        }
    }

    readProviderResponse(database: SqlDatabase, hash: string): unknown {
        return this.readProviderObject(database, hash, 'provider_response');
    }

    readProviderRawResponse(database: SqlDatabase, hash: string): unknown {
        return this.readProviderObject(database, hash, 'provider_raw_response');
    }

    readProviderFailure(database: SqlDatabase, hash: string): unknown {
        return this.readProviderObject(database, hash, 'provider_failure');
    }

    readContextMediaContent(database: SqlDatabase, hash: string): unknown {
        return this.readProviderObject(database, hash, 'model_step');
    }

    private readProviderObject(database: SqlDatabase, hash: string, kind: 'provider_response' | 'provider_raw_response' | 'provider_failure' | 'model_step'): unknown {
        const row = this.objectRow(database, hash);
        if (row.kind !== kind) {
            throw new AgentFault('INVALID_PARAMS', '供应商对象读取类型与持久索引不一致', { hash, kind });
        }
        if (row.codec === MEDIA_PAYLOAD_CODEC) {
            return this.payloadCodec.decode(this.envelope(row, hash), { maxBytes: this.sourceLimit });
        }
        return this.readJson(row, hash);
    }

    readSlice(database: SqlDatabase, hash: string, offset = 0, maxBytes = DEFAULT_ARTIFACT_BYTES) {
        if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(maxBytes)
            || maxBytes < 1 || maxBytes > MAX_ARTIFACT_BYTES) {
            throw new AgentFault('INVALID_PARAMS', '原件分片参数无效', { maxBytes: MAX_ARTIFACT_BYTES });
        }
        const row = this.objectRow(database, hash);
        if (row.codec === MEDIA_PAYLOAD_CODEC) return this.payloadCodec.readJsonSlice(this.envelope(row, hash), offset, maxBytes);
        return this.slices.read(database, { path: storagePath(this.root, String(row.path)), hash,
            rawBytes: Number(row.raw_bytes), revision: String(row.generation),
            codec: row.codec === COLD_PROVIDER_RAW_CODEC ? COLD_PROVIDER_RAW_CODEC : 'identity',
            storedHash: String(row.stored_hash), storedBytes: Number(row.stored_bytes) }, offset, maxBytes);
    }

    discardUncommitted(database: SqlDatabase, objects: PreparedObject[]): void {
        for (const object of objects) {
            if (object.created && !database.prepare('SELECT hash FROM objects WHERE path = ?').get(object.path)) {
                const fullPath = storagePath(this.root, object.path);
                this.slices.invalidate(fullPath);
                if (existsSync(fullPath)) unlinkSync(fullPath);
            }
        }
    }

    private objectRow(database: SqlDatabase, hash: string): SqlRow {
        const row = database.prepare('SELECT kind,path,raw_bytes,stored_bytes,stored_hash,codec,state,generation FROM objects WHERE hash = ?').get(hash);
        if (!row || row.state !== 'ready' || !/^[a-f0-9]{64}$/.test(hash)
            || !['identity', MEDIA_PAYLOAD_CODEC, COLD_PROVIDER_RAW_CODEC].includes(String(row.codec))
            || !Number.isSafeInteger(Number(row.raw_bytes)) || Number(row.raw_bytes) < 0
            || Number(row.raw_bytes) > (row.codec === MEDIA_PAYLOAD_CODEC ? this.sourceLimit : this.maxBytes)
            || !/^[a-f0-9]{64}$/.test(String(row.stored_hash))
            || (row.codec === COLD_PROVIDER_RAW_CODEC && (row.kind !== COLD_PROVIDER_RAW_KIND
                || !Number.isSafeInteger(Number(row.stored_bytes)) || Number(row.stored_bytes) < 1
                || Number(row.stored_bytes) >= Number(row.raw_bytes)))
            || (row.codec === 'identity' && (row.stored_hash !== hash || Number(row.stored_bytes) !== Number(row.raw_bytes)))) {
            throw new AgentFault('STORAGE_SEGMENT_CORRUPT', '内容对象索引缺失或表示不可读', { hash });
        }
        return row;
    }

    private envelope(row: SqlRow, hash: string): EncodedMediaPayload {
        const bytes = this.readBytes(String(row.path), String(row.stored_hash), Number(row.stored_bytes), this.representationLimit);
        let encoded: EncodedMediaPayload;
        try { encoded = JSON.parse(bytes.toString('utf8')) as EncodedMediaPayload; }
        catch { throw new AgentFault('STORAGE_SEGMENT_CORRUPT', '媒体表示清单JSON损坏', { hash }); }
        if (!encoded || typeof encoded !== 'object' || encoded.codec !== MEDIA_PAYLOAD_CODEC
            || encoded.sourceHash !== hash || encoded.sourceBytes !== Number(row.raw_bytes)) {
            throw new AgentFault('STORAGE_SEGMENT_CORRUPT', '媒体表示清单与原件索引不一致', { hash });
        }
        this.payloadCodec.references(encoded);
        return encoded;
    }

    private readBytes(storedPath: string, hash: string, expectedBytes: number, limitBytes = this.maxBytes): Buffer {
        if (!Number.isSafeInteger(expectedBytes) || expectedBytes < 0 || expectedBytes > limitBytes) {
            throw new AgentFault('STORAGE_DECOMPRESS_LIMIT', '对象声明大小超过当前读取上限', { maxBytes: limitBytes });
        }
        return readVerifiedObjectFile({ path: storagePath(this.root, storedPath), storedHash: hash, storedBytes: expectedBytes });
    }
}
