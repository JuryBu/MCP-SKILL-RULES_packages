import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { codexTemporaryRoot, holdTemporaryView, pointerIsRetiring, reserveTemporaryView, sweepTemporaryCodexViews, temporaryViewStamp, temporaryViewUnavailable } from "./codex-history-view-retention.js";
import path from "node:path";
import { Readable } from "node:stream";
import * as zlib from "node:zlib";
import { Decompress } from "fzstd";
import { CodexHistorySourceMismatchError, hashCodexPrefix, hashCodexPrefixSync, throwIfCodexReadCancelled } from "./codex-history-integrity.js";

const CHUNK_BYTES = 64 * 1024;
const FORMAT = "memory-store-codex-history-view-v1";
const POINTER_FORMAT = "memory-store-codex-history-view-pointer-v1";
const MASK64 = (1n << 64n) - 1n;
const PRIMES = [11400714785074694791n, 14029467366897019727n, 1609587929392839161n, 9650029242287828579n, 2870177450012600261n];
const rotate64 = (value: bigint, bits: bigint): bigint => ((value << bits) | (value >> (64n - bits))) & MASK64;
const round64 = (accumulator: bigint, value: bigint): bigint => rotate64((accumulator + value * PRIMES[1]!) & MASK64, 31n) * PRIMES[0]! & MASK64;

class Checksum64 {
    private lanes = [(PRIMES[0]! + PRIMES[1]!) & MASK64, PRIMES[1]!, 0n, (-PRIMES[0]!) & MASK64];
    private tail = Buffer.alloc(0);
    private length = 0;

    update(value: Buffer): void {
        this.length += value.length;
        const input = this.tail.length ? Buffer.concat([this.tail, value]) : value;
        let position = 0;
        for (; position + 32 <= input.length; position += 32) {
            for (let lane = 0; lane < 4; lane += 1) this.lanes[lane] = round64(this.lanes[lane]!, input.readBigUInt64LE(position + lane * 8));
        }
        this.tail = Buffer.from(input.subarray(position));
    }

    digest(): number {
        let result = this.length >= 32
            ? this.lanes.reduce((sum, lane, index) => sum + rotate64(lane, [1n, 7n, 12n, 18n][index]!), 0n) & MASK64
            : PRIMES[4]!;
        if (this.length >= 32) for (const lane of this.lanes) result = ((result ^ round64(0n, lane)) * PRIMES[0]! + PRIMES[3]!) & MASK64;
        result = (result + BigInt(this.length)) & MASK64;
        let position = 0;
        for (; position + 8 <= this.tail.length; position += 8) result = (rotate64(result ^ round64(0n, this.tail.readBigUInt64LE(position)), 27n) * PRIMES[0]! + PRIMES[3]!) & MASK64;
        if (position + 4 <= this.tail.length) {
            result = (rotate64(result ^ (BigInt(this.tail.readUInt32LE(position)) * PRIMES[0]! & MASK64), 23n) * PRIMES[1]! + PRIMES[2]!) & MASK64;
            position += 4;
        }
        for (; position < this.tail.length; position += 1) result = rotate64(result ^ (BigInt(this.tail[position]!) * PRIMES[4]! & MASK64), 11n) * PRIMES[0]! & MASK64;
        result ^= result >> 33n;
        result = result * PRIMES[1]! & MASK64;
        result ^= result >> 29n;
        result = result * PRIMES[2]! & MASK64;
        return Number((result ^ (result >> 32n)) & 0xffffffffn);
    }
}

export interface CodexHistoryArchiveOptions {
    cacheRoot?: string;
    ownerId?: string;
    maxCompressedBytes?: number;
    maxDecompressedBytes?: number;
    maxWindowBytes?: number;
    minFreeBytes?: number;
    isCancelled?: () => boolean;
    decoder?: "auto" | "fzstd";
    streamChunkBytes?: number;
    calculateLogicalSha256?: boolean;
}

export interface CodexHistoryArchiveView {
    format: typeof FORMAT;
    ownerId: string;
    sourcePath: string;
    sourceSize: number;
    sourceMtimeMs: number;
    sourceSha256: string;
    viewPath: string;
    logicalSize: number;
    logicalSha256: string;
    rebuildable: true;
    cleanupCondition: string;
}

export interface CodexHistoryArchiveStreamIdentity {
    sourceSha256: string;
    logicalSha256?: string;
    logicalSize: number;
    decoder: "native" | "fzstd";
}

export async function* streamCodexHistoryArchive(
    filePath: string,
    options: CodexHistoryArchiveOptions & { onComplete?: (identity: CodexHistoryArchiveStreamIdentity) => void } = {},
): AsyncGenerator<Buffer> {
    throwIfCodexReadCancelled(options.isCancelled);
    const streamChunkBytes = options.streamChunkBytes ?? 1024 * 1024;
    if (!Number.isSafeInteger(streamChunkBytes) || streamChunkBytes < 16 * 1024 || streamChunkBytes > 4 * 1024 * 1024) throw new Error("Codex archive stream chunk size is outside its bounded range");
    const sourcePath = path.resolve(filePath);
    const limits = resolveCodexHistoryArchiveStreamLimits(options);
    const source = checkedSource(sourcePath, {});
    const input = fs.openSync(sourcePath, "r");
    const physicalHash = crypto.createHash("sha256");
    const logicalHash = options.calculateLogicalSha256 === false ? undefined : crypto.createHash("sha256");
    const native = options.decoder !== "fzstd" && typeof zlib.createZstdDecompress === "function";
    let logicalSize = 0;
    let compressedBytes = 0;
    let position = 0;
    let frameCount = 0;
    const read = (start: number, count: number): Buffer => {
        throwIfCodexReadCancelled(options.isCancelled);
        if (start + count > source.size) fail("has an incomplete zstd frame");
        if (limits.compressed !== undefined && compressedBytes + count > limits.compressed) fail("exceeds the compressed size limit");
        const value = Buffer.allocUnsafe(count);
        if (fs.readSync(input, value, 0, count, start) !== count) fail("shortened during decompression");
        compressedBytes += count;
        physicalHash.update(value);
        return value;
    };
    try {
        while (position < source.size) {
            throwIfCodexReadCancelled(options.isCancelled);
            if (++frameCount > 100000) fail("exceeds the frame count limit");
            const headerParts: Buffer[] = [];
            const frame = readFrameHeader((start, count) => {
                const value = read(start, count);
                headerParts.push(value);
                return value;
            }, position, { window: limits.window });
            position = frame.headerEnd;
            let frameSize = 0;
            const accept = (value: Buffer): Buffer => {
                throwIfCodexReadCancelled(options.isCancelled);
                logicalSize += value.length;
                frameSize += value.length;
                if (!Number.isSafeInteger(logicalSize) || limits.logical !== undefined && logicalSize > limits.logical) fail("exceeds the decompressed size limit");
                logicalHash?.update(value);
                return value;
            };
            if (frame.skippedBytes !== undefined) {
                const end = position + frame.skippedBytes;
                if (end > source.size) fail("has an incomplete skippable frame");
                while (position < end) {
                    const count = Math.min(CHUNK_BYTES, end - position);
                    read(position, count);
                    position += count;
                    await new Promise<void>(resolve => setImmediate(resolve));
                }
                continue;
            }
            let expectedChecksum: number | undefined;
            function* compressedChunks(): Generator<Buffer> {
                yield Buffer.concat(headerParts);
                for (;;) {
                    const header = read(position, 3);
                    const block = header.readUIntLE(0, 3);
                    const type = (block >> 1) & 3;
                    const blockSize = block >> 3;
                    if (type === 3 || blockSize > Math.min(frame.window, 128 * 1024)) fail("has an invalid zstd block");
                    position += 3;
                    const end = position + (type === 1 ? 1 : blockSize);
                    if (end > source.size) fail("has an incomplete zstd block");
                    yield header;
                    while (position < end) {
                        const count = Math.min(CHUNK_BYTES, end - position);
                        const value = read(position, count);
                        position += count;
                        yield value;
                    }
                    if (block & 1) break;
                }
                if (frame.hasChecksum) {
                    const value = read(position, 4);
                    expectedChecksum = value.readUInt32LE();
                    position += 4;
                    yield value;
                }
            }
            if (native) {
                function* bufferedChunks(): Generator<Buffer> {
                    let parts: Buffer[] = [];
                    let bytes = 0;
                    for (const value of compressedChunks()) {
                        parts.push(value);
                        bytes += value.length;
                        if (bytes >= streamChunkBytes || parts.length >= 128) {
                            yield Buffer.concat(parts, bytes);
                            parts = [];
                            bytes = 0;
                        }
                    }
                    if (bytes) yield Buffer.concat(parts, bytes);
                }
                const raw = Readable.from(bufferedChunks(), { objectMode: false, highWaterMark: streamChunkBytes });
                const decoder = zlib.createZstdDecompress({ chunkSize: streamChunkBytes });
                raw.on("error", error => decoder.destroy(error));
                raw.pipe(decoder);
                try {
                    for await (const chunk of decoder) yield accept(chunk as Buffer);
                } finally { raw.destroy(); decoder.destroy(); }
            } else {
                const checksum = frame.hasChecksum ? new Checksum64() : undefined;
                let output: Buffer[] = [];
                const decoder = new Decompress(chunk => {
                    const value = Buffer.from(chunk);
                    checksum?.update(value);
                    output.push(accept(value));
                });
                for (const chunk of compressedChunks()) {
                    decoder.push(chunk, false);
                    for (const value of output) yield value;
                    output = [];
                    await new Promise<void>(resolve => setImmediate(resolve));
                }
                decoder.push(Buffer.alloc(0), true);
                for (const value of output) yield value;
                if (checksum && checksum.digest() !== expectedChecksum) fail("zstd content checksum mismatch");
            }
            if (frame.contentSize !== undefined && frameSize !== frame.contentSize) fail("declared content size disagrees with decoded bytes");
        }
        if (frameCount === 0) fail("is empty");
        const sourceSha256 = physicalHash.digest("hex");
        if (!sameStat(source, regularFile(sourcePath)) || await fileHashAsync(sourcePath, options.isCancelled) !== sourceSha256) fail("changed during decompression");
        throwIfCodexReadCancelled(options.isCancelled);
        options.onComplete?.({ sourceSha256, logicalSha256: logicalHash?.digest("hex"), logicalSize, decoder: native ? "native" : "fzstd" });
    } finally { fs.closeSync(input); }
}

interface Limits {
    compressed: number;
    logical: number;
    window: number;
    reserve: number;
}

interface StreamLimits {
    compressed?: number;
    logical?: number;
    window: number;
    reserve: number;
}

interface Frame {
    start: number;
    end: number;
    contentSize?: number;
    checksum?: number;
    skippable?: boolean;
}

const FRAME_LAYOUT_SOURCE_LIMIT = 64;
const FRAME_LAYOUT_RECORD_LIMIT = 4096;
const frameLayouts = new Map<string, readonly Frame[]>();
let frameLayoutRecords = 0;

export class CodexHistoryArchiveLogicalLimitError extends CodexHistorySourceMismatchError {}

function fail(message: string): never {
    if (message === "exceeds the decompressed size limit") throw new CodexHistoryArchiveLogicalLimitError(`Codex history archive ${message}`);
    throw new CodexHistorySourceMismatchError(`Codex history archive ${message}`);
}

export function getCodexHistoryArchiveLogicalLimit(): number {
    return limitsFor({}).logical;
}

export function resolveCodexHistoryArchiveLimits(options: CodexHistoryArchiveOptions = {}): Readonly<Limits> {
    return limitsFor(options);
}

export function resolveCodexHistoryArchiveStreamLimits(options: CodexHistoryArchiveOptions = {}): Readonly<StreamLimits> {
    const limits = limitsFor(options);
    return {
        ...limits,
        compressed: options.maxCompressedBytes !== undefined || process.env.MEMORY_STORE_CODEX_HISTORY_MAX_COMPRESSED_BYTES !== undefined ? limits.compressed : undefined,
        logical: options.maxDecompressedBytes !== undefined || process.env.MEMORY_STORE_CODEX_HISTORY_MAX_DECOMPRESSED_BYTES !== undefined ? limits.logical : undefined,
    };
}

function limitsFor(options: CodexHistoryArchiveOptions): Limits {
    const configured = (name: string, fallback: number): number => {
        const raw = process.env[name];
        if (raw === undefined) return fallback;
        if (!/^\d+$/u.test(raw)) fail(`has invalid ${name} configuration`);
        return Number(raw);
    };
    const values = {
        compressed: options.maxCompressedBytes ?? configured("MEMORY_STORE_CODEX_HISTORY_MAX_COMPRESSED_BYTES", 2 * 1024 * 1024 * 1024),
        logical: options.maxDecompressedBytes ?? configured("MEMORY_STORE_CODEX_HISTORY_MAX_DECOMPRESSED_BYTES", 4 * 1024 * 1024 * 1024),
        window: options.maxWindowBytes ?? configured("MEMORY_STORE_CODEX_HISTORY_MAX_WINDOW_BYTES", 128 * 1024 * 1024),
        reserve: options.minFreeBytes ?? configured("MEMORY_STORE_CODEX_HISTORY_MIN_FREE_BYTES", 64 * 1024 * 1024),
    };
    for (const [name, value] of Object.entries(values)) if (!Number.isSafeInteger(value) || value < (name === "reserve" ? 0 : 1)) fail(`has invalid ${name} limit`);
    if (!Number.isSafeInteger(values.logical + values.reserve)) fail("has an unsafe disk-space reservation");
    return values;
}

function digest(value: string): string { return crypto.createHash("sha256").update(value).digest("hex"); }

function sameStat(before: fs.Stats, after: fs.Stats): boolean {
    return before.isFile() && after.isFile() && before.size === after.size && before.mtimeMs === after.mtimeMs && before.ctimeMs === after.ctimeMs && before.ino === after.ino && before.dev === after.dev;
}

function regularFile(filePath: string): fs.Stats {
    const stats = fs.lstatSync(filePath);
    if (!stats.isFile() || stats.isSymbolicLink()) fail("requires a regular, non-linked file");
    return stats;
}

function fileHash(filePath: string, isCancelled?: () => boolean): string {
    throwIfCodexReadCancelled(isCancelled);
    const digest = hashCodexPrefixSync(filePath, regularFile(filePath).size, undefined, isCancelled);
    throwIfCodexReadCancelled(isCancelled);
    return digest;
}

async function fileHashAsync(filePath: string, isCancelled?: () => boolean): Promise<string> {
    return hashCodexPrefix(filePath, regularFile(filePath).size, isCancelled, undefined, "stream");
}

function frameReader(descriptor: number, size: number): (position: number, count: number) => Buffer {
    const buffer = Buffer.allocUnsafe(CHUNK_BYTES);
    let start = -1;
    let bytes = 0;
    return (position, count) => {
        if (position + count > size) fail("has an incomplete zstd frame");
        if (position < start || position + count > start + bytes) {
            start = position;
            bytes = fs.readSync(descriptor, buffer, 0, Math.min(buffer.length, size - position), position);
            if (bytes < count) fail("changed during frame inspection");
        }
        return buffer.subarray(position - start, position - start + count);
    };
}

function frameLayoutIdentity(descriptor: number, size: number): string {
    const stats = fs.fstatSync(descriptor, { bigint: true });
    if (!stats.isFile() || stats.size !== BigInt(size)) fail("changed during frame inspection");
    return [stats.dev, stats.ino, stats.size, stats.mtimeNs, stats.ctimeNs, stats.birthtimeNs].join(":");
}

function readFrameHeader(readBytes: (position: number, count: number) => Buffer, start: number, limits: { logical?: number; window: number }): { headerEnd: number; window: number; contentSize?: number; hasChecksum: boolean; skippedBytes?: number } {
    let position = start;
    const magic = readBytes(position, 4).readUInt32LE();
    position += 4;
    if ((magic & 0xfffffff0) === 0x184d2a50) return { headerEnd: position + 4, window: 0, hasChecksum: false, skippedBytes: readBytes(position, 4).readUInt32LE() };
    if (magic !== 0xfd2fb528) fail("has invalid zstd magic or trailing data");
    const flags = readBytes(position++, 1)[0]!;
    if (flags & 0x18) fail("has unsupported reserved zstd flags");
    const single = Boolean(flags & 0x20);
    let window = 0;
    if (!single) {
        const descriptorByte = readBytes(position++, 1)[0]!;
        const windowBase = 2 ** (10 + (descriptorByte >> 3));
        window = windowBase + windowBase / 8 * (descriptorByte & 7);
    }
    const dictionaryBytes = [0, 1, 2, 4][flags & 3]!;
    if (dictionaryBytes && readBytes(position, dictionaryBytes).some(value => value !== 0)) fail("requires an unsupported zstd dictionary");
    position += dictionaryBytes;
    const contentBytes = (flags >> 6) === 0 ? (single ? 1 : 0) : 2 ** (flags >> 6);
    let contentSize: number | undefined;
    if (contentBytes) {
        const value = readBytes(position, contentBytes);
        const declared = (contentBytes === 8 ? value.readBigUInt64LE() : BigInt(value.readUIntLE(0, contentBytes))) + (contentBytes === 2 ? 256n : 0n);
        if (declared > BigInt(Number.MAX_SAFE_INTEGER) || limits.logical !== undefined && declared > BigInt(limits.logical)) fail("exceeds the decompressed size limit");
        contentSize = Number(declared);
        position += contentBytes;
    }
    if (single) window = contentSize!;
    if (window > limits.window) fail("exceeds the zstd window limit");
    return { headerEnd: position, window, contentSize, hasChecksum: Boolean(flags & 4) };
}

function* frames(descriptor: number, size: number, limits: Limits, isCancelled?: () => boolean): Generator<Frame> {
    throwIfCodexReadCancelled(isCancelled);
    const physical = frameLayoutIdentity(descriptor, size);
    const key = `${physical}:${JSON.stringify(limits)}`;
    let layout = frameLayouts.get(key);
    if (layout) {
        frameLayouts.delete(key);
        frameLayouts.set(key, layout);
    } else {
        const inspected: Frame[] = [];
        const iterator = inspectFrames(descriptor, size, limits, isCancelled);
        for (const frame of iterator) {
            if (inspected.length === FRAME_LAYOUT_RECORD_LIMIT) {
                if (physical !== frameLayoutIdentity(descriptor, size)) fail("changed during frame inspection");
                for (const prior of inspected) {
                    throwIfCodexReadCancelled(isCancelled);
                    yield prior;
                }
                throwIfCodexReadCancelled(isCancelled);
                yield frame;
                yield* iterator;
                return;
            }
            inspected.push(frame);
        }
        throwIfCodexReadCancelled(isCancelled);
        if (physical !== frameLayoutIdentity(descriptor, size)) fail("changed during frame inspection");
        while (frameLayouts.size >= FRAME_LAYOUT_SOURCE_LIMIT || frameLayoutRecords + inspected.length > FRAME_LAYOUT_RECORD_LIMIT) {
            const oldest = frameLayouts.keys().next().value!;
            frameLayoutRecords -= frameLayouts.get(oldest)!.length;
            frameLayouts.delete(oldest);
        }
        layout = inspected;
        frameLayouts.set(key, layout);
        frameLayoutRecords += layout.length;
    }
    if (physical !== frameLayoutIdentity(descriptor, size)) fail("changed before frame layout reuse");
    for (const frame of layout) {
        throwIfCodexReadCancelled(isCancelled);
        yield frame;
    }
}

function* inspectFrames(descriptor: number, size: number, limits: Limits, isCancelled?: () => boolean): Generator<Frame> {
    let position = 0;
    let frameCount = 0;
    const readBytes = frameReader(descriptor, size);
    while (position < size) {
        throwIfCodexReadCancelled(isCancelled);
        if (++frameCount > 100000) fail("exceeds the frame count limit");
        const start = position;
        const header = readFrameHeader(readBytes, position, limits);
        position = header.headerEnd;
        if (header.skippedBytes !== undefined) {
            position += header.skippedBytes;
            if (position > size) fail("has an incomplete skippable frame");
            yield { start, end: position, skippable: true };
            continue;
        }
        for (;;) {
            throwIfCodexReadCancelled(isCancelled);
            const block = readBytes(position, 3).readUIntLE(0, 3);
            position += 3;
            const type = (block >> 1) & 3;
            const blockSize = block >> 3;
            if (type === 3 || blockSize > Math.min(header.window, 128 * 1024)) fail("has an invalid zstd block");
            position += type === 1 ? 1 : blockSize;
            if (position > size) fail("has an incomplete zstd block");
            if (block & 1) break;
        }
        const checksum = header.hasChecksum ? readBytes(position, 4).readUInt32LE() : undefined;
        if (checksum !== undefined) position += 4;
        yield { start, end: position, contentSize: header.contentSize, checksum };
    }
    if (frameCount === 0) fail("is empty");
}

function freeSpace(directory: string, required: number): void {
    const statfs = (fs as { statfsSync?: typeof fs.statfsSync }).statfsSync;
    let available: bigint;
    if (statfs) {
        const stats = statfs(directory, { bigint: true });
        available = stats.bavail * stats.bsize;
    } else {
        try {
            if (process.platform === "win32") {
                if (!process.env.SystemRoot) fail("cannot locate the read-only disk-space helper");
                const executable = path.join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
                const result = execFileSync(executable, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", "([System.IO.DriveInfo]::new([System.IO.Path]::GetPathRoot($env:MEMORY_STORE_CODEX_ARCHIVE_DISK_PATH))).AvailableFreeSpace"], { encoding: "utf8", windowsHide: true, timeout: 10000, maxBuffer: 4096, env: { ...process.env, MEMORY_STORE_CODEX_ARCHIVE_DISK_PATH: directory } }).trim();
                if (!/^\d+$/.test(result)) fail("received an invalid disk-space sample");
                available = BigInt(result);
            } else {
                const result = execFileSync("df", ["-Pk", directory], { encoding: "utf8", timeout: 10000, maxBuffer: 16384, env: { ...process.env, LC_ALL: "C" } });
                const columns = result.trim().split(/\r?\n/).at(-1)!.trim().split(/\s+/);
                if (columns.length < 6 || !/^\d+$/.test(columns[3]!)) fail("received an invalid disk-space sample");
                available = BigInt(columns[3]!) * 1024n;
            }
        } catch { fail("cannot verify free disk space on this runtime"); }
    }
    if (available < BigInt(required)) fail("has insufficient free disk space");
}

function ownerRoot(options: CodexHistoryArchiveOptions) {
    const ownerId = options.ownerId ?? "memory-store-codex-history";
    if (!ownerId.trim() || Buffer.byteLength(ownerId) > 1024) fail("requires a bounded ownerId");
    const cacheRoot = path.resolve(options.cacheRoot ?? codexTemporaryRoot());
    const temporary = path.relative(codexTemporaryRoot(), cacheRoot) === "";
    fs.mkdirSync(cacheRoot, { recursive: true, mode: 0o700 });
    if (fs.lstatSync(cacheRoot).isSymbolicLink()) fail("cache root must not be a link");
    const root = path.join(fs.realpathSync(cacheRoot), digest(ownerId));
    fs.mkdirSync(root, { recursive: true, mode: 0o700 });
    if (fs.lstatSync(root).isSymbolicLink()) fail("owner directory must not be a link");
    const marker = path.join(root, "owner.json");
    const expected = JSON.stringify({ format: FORMAT, ownerId });
    try { fs.writeFileSync(marker, expected, { flag: "wx", mode: 0o600 }); }
    catch (error: unknown) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    regularFile(marker);
    if (fs.readFileSync(marker, "utf8") !== expected) fail("cache ownership mismatch");
    return { root, ownerId, temporary };
}

function cachedView(directory: string, sourcePath: string, source: fs.Stats, sourceSha256: string, ownerId: string, limits: Limits): CodexHistoryArchiveView | undefined {
    try {
        if (fs.lstatSync(directory).isSymbolicLink()) fail("view directory must not be a link");
        const manifestPath = path.join(directory, "manifest.json");
        if (regularFile(manifestPath).size > 16384) fail("view manifest exceeds its limit");
        const { temporarySourceStamp: _stamp, ...view } = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as CodexHistoryArchiveView & { temporarySourceStamp?: string };
        const viewPath = path.join(directory, "content.jsonl");
        if (view.format !== FORMAT || view.sourcePath !== sourcePath || view.sourceSha256 !== sourceSha256 || view.sourceSize !== source.size || view.ownerId !== ownerId || view.viewPath !== viewPath || !Number.isSafeInteger(view.logicalSize) || view.logicalSize < 0 || view.logicalSize > limits.logical || !/^[a-f0-9]{64}$/.test(view.logicalSha256)) fail("view manifest mismatch");
        if (regularFile(viewPath).size !== view.logicalSize) fail("view size changed");
        return { ...view, sourceMtimeMs: source.mtimeMs };
    } catch (error: unknown) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
        throw error;
    }
}

function prepare(sourcePath: string, options: CodexHistoryArchiveOptions, sourceSha256: string, source: fs.Stats, limits: Limits) {
    if (!sameStat(source, regularFile(sourcePath))) fail("changed before decompression");
    const { root, ownerId, temporary } = ownerRoot(options);
    const key = digest(`${sourcePath}\0${sourceSha256}`);
    const pointerPath = path.join(root, `${key}.pointer.json`);
    let cachedDirectory = path.join(root, key);
    let cached: CodexHistoryArchiveView | undefined;
    try {
        if (fs.existsSync(pointerPath)) {
            if (regularFile(pointerPath).size > 4096) fail("view pointer exceeds its limit");
            const pointer = JSON.parse(fs.readFileSync(pointerPath, "utf8")) as { format?: string; directory?: string };
            if (pointer.format !== POINTER_FORMAT || typeof pointer.directory !== "string"
                || !new RegExp(`^${key}\\.[a-f0-9-]{36}$`).test(pointer.directory)) fail("view pointer mismatch");
            cachedDirectory = path.join(root, pointer.directory);
        }
        cached = cachedView(cachedDirectory, sourcePath, source, sourceSha256, ownerId, limits);
    }
    catch (error: unknown) {
        if (!(error instanceof CodexHistorySourceMismatchError) && !(error instanceof SyntaxError) && !(temporary && temporaryViewUnavailable(error))) throw error;
    }
    const directory = path.join(root, `${key}.${crypto.randomUUID()}`);
    const reservation = cached && temporary ? reserveTemporaryView(cachedDirectory) : undefined;
    if (temporary && !reservation) cached = undefined;
    return { root, ownerId, directory, pointerPath, cached, temporary, reservation };
}

function startOutput({ root, temporary }: ReturnType<typeof prepare>, limits: Limits) {
    freeSpace(root, limits.logical + limits.reserve);
    const staging = fs.mkdtempSync(path.join(root, temporary ? ".partial-" + process.pid + "-" : ".partial-"));
    let descriptor = -1;
    try {
        descriptor = fs.openSync(path.join(staging, "content.jsonl"), "wx", 0o600);
        if (temporary && !holdTemporaryView(staging)) fail("temporary output unavailable");
    } catch (error: unknown) {
        if (descriptor >= 0) fs.closeSync(descriptor);
        fs.rmSync(staging, { recursive: true, force: true });
        throw error;
    }
    const hash = crypto.createHash("sha256");
    let size = 0;
    let nextSpaceCheck = 8 * 1024 * 1024;
    const write = (value: Buffer, isCancelled?: () => boolean) => {
        throwIfCodexReadCancelled(isCancelled);
        if (size + value.length > limits.logical) fail("exceeds the decompressed size limit");
        if (size + value.length >= nextSpaceCheck) {
            freeSpace(root, limits.reserve + value.length);
            nextSpaceCheck = size + value.length + 8 * 1024 * 1024;
        }
        for (let position = 0; position < value.length;) {
            const written = fs.writeSync(descriptor, value, position, value.length - position);
            if (!written) fail("could not write the complete view");
            position += written;
        }
        hash.update(value);
        size += value.length;
    };
    return { staging, descriptor, write, finish: () => ({ logicalSize: size, logicalSha256: hash.digest("hex") }) };
}

function publish(prepared: ReturnType<typeof prepare>, output: ReturnType<typeof startOutput>, sourcePath: string, source: fs.Stats, sourceSha256: string): CodexHistoryArchiveView {
    const view: CodexHistoryArchiveView = { format: FORMAT, ownerId: prepared.ownerId, sourcePath, sourceSize: source.size, sourceMtimeMs: source.mtimeMs, sourceSha256, viewPath: path.join(prepared.directory, "content.jsonl"), ...output.finish(), rebuildable: true, cleanupCondition: "Rebuild from source; remove only after all active readers and persisted history manifests release this view." };
    const manifest = prepared.temporary ? { ...view, temporarySourceStamp: temporaryViewStamp(output.staging, source) } : view;
    fs.writeFileSync(path.join(output.staging, "manifest.json"), JSON.stringify(manifest), { flag: "wx", mode: 0o600 });
    fs.renameSync(output.staging, prepared.directory);
    const temporaryPointer = `${prepared.pointerPath}.partial-${crypto.randomUUID()}`;
    let descriptor: number | undefined;
    try {
        descriptor = fs.openSync(temporaryPointer, "wx", 0o600);
        fs.writeFileSync(descriptor, JSON.stringify({ format: POINTER_FORMAT, directory: path.basename(prepared.directory) }));
        fs.fsyncSync(descriptor);
        fs.closeSync(descriptor);
        descriptor = undefined;
        if (!prepared.temporary || !pointerIsRetiring(prepared.pointerPath)) fs.renameSync(temporaryPointer, prepared.pointerPath);
    } catch (error) {
        if (!prepared.temporary || !temporaryViewUnavailable(error)) throw error;
    } finally {
        if (descriptor !== undefined) fs.closeSync(descriptor);
        try { fs.rmSync(temporaryPointer, { force: true }); }
        catch (error) { if (!prepared.temporary || !temporaryViewUnavailable(error)) throw error; }
    }
    if (prepared.temporary) sweepTemporaryCodexViews();
    return view;
}

function checkedSource(sourcePath: string, limits: { compressed?: number }): fs.Stats {
    if (!/\.jsonl\.zst$/i.test(sourcePath)) fail("requires a .jsonl.zst source");
    const source = regularFile(sourcePath);
    if (!Number.isSafeInteger(source.size) || source.size < 0) fail("has an unsafe compressed size");
    if (limits.compressed !== undefined && source.size > limits.compressed) fail("exceeds the compressed size limit");
    return source;
}

export function materializeCodexHistoryArchiveSync(filePath: string, options: CodexHistoryArchiveOptions = {}): CodexHistoryArchiveView {
    throwIfCodexReadCancelled(options.isCancelled);
    const sourcePath = path.resolve(filePath);
    const limits = limitsFor(options);
    const source = checkedSource(sourcePath, limits);
    const sourceSha256 = fileHash(sourcePath, options.isCancelled);
    const prepared = prepare(sourcePath, options, sourceSha256, source, limits);
    if (prepared.cached) {
        try {
            let matches = false;
            try { matches = fileHash(prepared.cached.viewPath, options.isCancelled) === prepared.cached.logicalSha256; }
            catch (error) { if (!prepared.temporary || !temporaryViewUnavailable(error)) throw error; }
            if (!sameStat(source, regularFile(sourcePath))) fail("changed while validating the cached view");
            throwIfCodexReadCancelled(options.isCancelled);
            if (matches && (!prepared.reservation || prepared.reservation.retain())) return prepared.cached;
        } finally { prepared.reservation?.release(); }
    }
    const input = fs.openSync(sourcePath, "r");
    let output: ReturnType<typeof startOutput> | undefined;
    let outputClosed = false;
    try {
        output = startOutput(prepared, limits);
        const buffer = Buffer.allocUnsafe(CHUNK_BYTES);
        for (const frame of frames(input, source.size, limits, options.isCancelled)) {
            if (frame.skippable) continue;
            const checksum = frame.checksum === undefined ? undefined : new Checksum64();
            let frameSize = 0;
            const decoder = new Decompress(chunk => {
                const value = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
                output!.write(value, options.isCancelled);
                checksum?.update(value);
                frameSize += value.length;
            });
            for (let position = frame.start; position < frame.end;) {
                throwIfCodexReadCancelled(options.isCancelled);
                const count = fs.readSync(input, buffer, 0, Math.min(buffer.length, frame.end - position), position);
                if (!count) fail("shortened during decompression");
                position += count;
                decoder.push(Buffer.from(buffer.subarray(0, count)), position === frame.end);
            }
            if (frame.contentSize !== undefined && frameSize !== frame.contentSize) fail("declared content size disagrees with decoded bytes");
            if (checksum && checksum.digest() !== frame.checksum) fail("zstd content checksum mismatch");
        }
        if (!sameStat(source, regularFile(sourcePath)) || fileHash(sourcePath, options.isCancelled) !== sourceSha256) fail("changed during decompression");
        throwIfCodexReadCancelled(options.isCancelled);
        fs.fsyncSync(output.descriptor);
        fs.closeSync(output.descriptor);
        outputClosed = true;
        return publish(prepared, output, sourcePath, source, sourceSha256);
    } finally {
        fs.closeSync(input);
        if (output) {
            if (!outputClosed) fs.closeSync(output.descriptor);
            fs.rmSync(output.staging, { recursive: true, force: true });
        }
    }
}

export async function materializeCodexHistoryArchive(filePath: string, options: CodexHistoryArchiveOptions = {}): Promise<CodexHistoryArchiveView> {
    throwIfCodexReadCancelled(options.isCancelled);
    const sourcePath = path.resolve(filePath);
    const limits = limitsFor(options);
    const source = checkedSource(sourcePath, limits);
    const sourceSha256 = await fileHashAsync(sourcePath, options.isCancelled);
    const prepared = prepare(sourcePath, options, sourceSha256, source, limits);
    if (prepared.cached) {
        try {
            let matches = false;
            try { matches = await fileHashAsync(prepared.cached.viewPath, options.isCancelled) === prepared.cached.logicalSha256; }
            catch (error) { if (!prepared.temporary || !temporaryViewUnavailable(error)) throw error; }
            if (!sameStat(source, regularFile(sourcePath))) fail("changed while validating the cached view");
            throwIfCodexReadCancelled(options.isCancelled);
            if (matches && (!prepared.reservation || prepared.reservation.retain())) return prepared.cached;
        } finally { prepared.reservation?.release(); }
    }
    const input = fs.openSync(sourcePath, "r");
    let output: ReturnType<typeof startOutput> | undefined;
    let outputClosed = false;
    try {
        output = startOutput(prepared, limits);
        const native = options.decoder !== "fzstd" && typeof zlib.createZstdDecompress === "function";
        for (const frame of frames(input, source.size, limits, options.isCancelled)) {
            if (frame.skippable) continue;
            let frameSize = 0;
            if (native) {
                const raw = fs.createReadStream(sourcePath, { start: frame.start, end: frame.end - 1, highWaterMark: CHUNK_BYTES });
                const decoder = zlib.createZstdDecompress({ chunkSize: CHUNK_BYTES });
                raw.on("error", error => decoder.destroy(error));
                raw.pipe(decoder);
                try {
                    for await (const chunk of decoder) {
                        const value = chunk as Buffer;
                        output.write(value, options.isCancelled);
                        frameSize += value.length;
                    }
                } finally { raw.destroy(); decoder.destroy(); }
            } else {
                const checksum = frame.checksum === undefined ? undefined : new Checksum64();
                const decoder = new Decompress(chunk => {
                    const value = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
                    output!.write(value, options.isCancelled);
                    checksum?.update(value);
                    frameSize += value.length;
                });
                const buffer = Buffer.allocUnsafe(512);
                for (let position = frame.start; position < frame.end;) {
                    throwIfCodexReadCancelled(options.isCancelled);
                    const count = fs.readSync(input, buffer, 0, Math.min(buffer.length, frame.end - position), position);
                    if (!count) fail("shortened during decompression");
                    position += count;
                    decoder.push(Buffer.from(buffer.subarray(0, count)), position === frame.end);
                    await new Promise<void>(resolve => setImmediate(resolve));
                }
                if (checksum && checksum.digest() !== frame.checksum) fail("zstd content checksum mismatch");
            }
            if (frame.contentSize !== undefined && frameSize !== frame.contentSize) fail("declared content size disagrees with decoded bytes");
        }
        if (!sameStat(source, regularFile(sourcePath)) || await fileHashAsync(sourcePath, options.isCancelled) !== sourceSha256) fail("changed during decompression");
        throwIfCodexReadCancelled(options.isCancelled);
        fs.fsyncSync(output.descriptor);
        fs.closeSync(output.descriptor);
        outputClosed = true;
        return publish(prepared, output, sourcePath, source, sourceSha256);
    } finally {
        fs.closeSync(input);
        if (output) {
            if (!outputClosed) fs.closeSync(output.descriptor);
            fs.rmSync(output.staging, { recursive: true, force: true });
        }
    }
}
