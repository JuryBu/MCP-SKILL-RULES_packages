import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const COPY_CHUNK_BYTES = 256 * 1024;
const MAX_KEY_BYTES = 1024 * 1024;

interface IndexedOrigin {
    readonly keyStart: number;
    readonly keyEnd: number;
    readonly start: number;
    readonly end: number;
    readonly digest: string;
}

type FileStamp = Pick<fs.BigIntStats, "size" | "mtimeNs" | "ctimeNs" | "ino">;

interface IndexedBackup extends FileStamp {
    readonly filePath: string;
    readonly entries: ReadonlyMap<string, IndexedOrigin>;
}

type OriginUpdates = ReadonlyMap<string, Record<string, string>>;

function invalidIndex(): Error {
    return new Error("invalid localStorage write index");
}

function staleIndex(): Error {
    return new Error("stale localStorage index");
}

function checkedEntries(index: IndexedBackup): [string, IndexedOrigin][] {
    if (!index || typeof index.filePath !== "string" || !index.filePath || index.filePath.includes("\0")
        || typeof index.size !== "bigint" || index.size < 2n || index.size > BigInt(Number.MAX_SAFE_INTEGER)
        || typeof index.mtimeNs !== "bigint" || typeof index.ctimeNs !== "bigint" || typeof index.ino !== "bigint"
        || !(index.entries instanceof Map)) {
        throw invalidIndex();
    }

    const size = Number(index.size);
    const entries = Array.from(index.entries);
    for (const [origin, entry] of entries) {
        if (typeof origin !== "string" || !entry
            || !Number.isSafeInteger(entry.keyStart) || !Number.isSafeInteger(entry.keyEnd)
            || !Number.isSafeInteger(entry.start) || !Number.isSafeInteger(entry.end)
            || entry.keyStart < 1 || entry.keyEnd - entry.keyStart < 2 || entry.keyEnd - entry.keyStart > MAX_KEY_BYTES
            || entry.keyEnd >= entry.start || entry.start >= entry.end || entry.end >= size
            || typeof entry.digest !== "string" || !/^[0-9a-f]{64}$/.test(entry.digest)) {
            throw invalidIndex();
        }
    }
    entries.sort((first, second) => first[1].keyStart - second[1].keyStart);
    let previousEnd = 0;
    for (const [, entry] of entries) {
        if (entry.keyStart <= previousEnd) throw invalidIndex();
        previousEnd = entry.end;
    }
    return entries;
}

function checkStamp(index: FileStamp, stat: fs.BigIntStats, device = stat.dev): void {
    if (!stat.isFile() || stat.dev !== device || stat.size !== index.size || stat.mtimeNs !== index.mtimeNs
        || stat.ctimeNs !== index.ctimeNs || stat.ino !== index.ino) {
        throw staleIndex();
    }
}

function isJsonWhitespace(byte: number): boolean {
    return byte === 0x20 || byte === 0x09 || byte === 0x0a || byte === 0x0d;
}

class JsonValueDigest {
    private readonly hash = createHash("sha256");
    private inString = false;
    private escaped = false;

    update(rawBytes: Buffer): void {
        let inString = this.inString;
        let escaped = this.escaped;
        let runStart = 0;
        for (let offset = 0; offset < rawBytes.length; offset++) {
            const byte = rawBytes[offset];
            if (inString) {
                if (escaped) escaped = false;
                else if (byte === 0x5c) escaped = true;
                else if (byte === 0x22) inString = false;
            } else if (byte === 0x22) {
                inString = true;
            } else if (isJsonWhitespace(byte)) {
                if (runStart < offset) this.hash.update(rawBytes.subarray(runStart, offset));
                runStart = offset + 1;
            }
        }
        this.inString = inString;
        this.escaped = escaped;
        if (runStart < rawBytes.length) {
            this.hash.update(runStart === 0 ? rawBytes : rawBytes.subarray(runStart));
        }
    }

    digest(): string {
        return this.hash.digest("hex");
    }
}

export function computeJsonValueDigest(rawBytes: Buffer): string {
    const digest = new JsonValueDigest();
    digest.update(rawBytes);
    return digest.digest();
}

function writeAll(fd: number, bytes: Buffer): void {
    let offset = 0;
    while (offset < bytes.length) {
        const count = fs.writeSync(fd, bytes, offset, bytes.length - offset, null);
        if (count === 0) throw new Error("incomplete localStorage backup write");
        offset += count;
    }
}

function encodeValues(values: Record<string, string>): Buffer {
    const prototype = values && typeof values === "object" ? Object.getPrototypeOf(values) : undefined;
    if (prototype !== Object.prototype && prototype !== null) {
        throw new TypeError("invalid localStorage origin values");
    }
    const serializable: Record<string, string> = Object.create(null);
    for (const key of Reflect.ownKeys(values)) {
        const descriptor = Object.getOwnPropertyDescriptor(values, key);
        if (typeof key !== "string" || !descriptor?.enumerable || typeof descriptor.value !== "string") {
            throw new TypeError("invalid localStorage origin values");
        }
        serializable[key] = descriptor.value;
    }
    return Buffer.from(JSON.stringify(serializable));
}

function copyWithUpdates(
    sourceFd: number,
    outputFd: number,
    size: number,
    entries: [string, IndexedOrigin][],
    updates: OriginUpdates,
    additions: [string, Record<string, string>][],
): void {
    const buffer = Buffer.allocUnsafe(COPY_CHUNK_BYTES);
    const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
    const emit = (bytes: Buffer) => writeAll(outputFd, bytes);
    const visit = (start: number, end: number, consume: (chunk: Buffer) => void) => {
        for (let offset = start; offset < end;) {
            const count = fs.readSync(sourceFd, buffer, 0, Math.min(buffer.length, end - offset), offset);
            if (count === 0) throw staleIndex();
            consume(buffer.subarray(0, count));
            offset += count;
        }
    };
    const copyPunctuation = (start: number, end: number, expected: string, beforeLast?: () => void) => {
        let matched = 0;
        visit(start, end, chunk => {
            let unprinted = 0;
            for (let offset = 0; offset < chunk.length; offset++) {
                const byte = chunk[offset];
                if (isJsonWhitespace(byte)) continue;
                if (byte !== expected.charCodeAt(matched)) throw staleIndex();
                if (beforeLast && matched === expected.length - 1) {
                    emit(chunk.subarray(unprinted, offset));
                    beforeLast();
                    unprinted = offset;
                }
                matched++;
            }
            emit(chunk.subarray(unprinted));
        });
        if (matched !== expected.length) throw staleIndex();
    };
    const emitAdditions = (leadingComma: boolean) => {
        for (const [encodedOrigin, values] of additions) {
            emit(Buffer.from(`${leadingComma ? "," : ""}${encodedOrigin}:`));
            emit(encodeValues(values));
            leadingComma = true;
        }
    };

    if (entries.length === 0) {
        copyPunctuation(0, size, "{}", () => emitAdditions(false));
        return;
    }

    let previousEnd = 0;
    for (const [origin, entry] of entries) {
        copyPunctuation(previousEnd, entry.keyStart, previousEnd === 0 ? "{" : ",");
        let rawKey = "";
        visit(entry.keyStart, entry.keyEnd, chunk => {
            rawKey += decoder.decode(chunk, { stream: true });
            emit(chunk);
        });
        rawKey += decoder.decode();
        if (!rawKey.startsWith('"') || !rawKey.endsWith('"') || JSON.parse(rawKey) !== origin) throw staleIndex();
        copyPunctuation(entry.keyEnd, entry.start, ":");

        const replace = updates.has(origin);
        const digest = new JsonValueDigest();
        visit(entry.start, entry.end, chunk => {
            digest.update(chunk);
            if (!replace) emit(chunk);
        });
        if (digest.digest() !== entry.digest) throw staleIndex();
        if (replace) emit(encodeValues(updates.get(origin)!));
        previousEnd = entry.end;
    }

    emitAdditions(true);
    copyPunctuation(previousEnd, size, "}");
}

export function writeIndexedOrigins(index: IndexedBackup, updates: OriginUpdates): void {
    const entries = checkedEntries(index);
    if (!(updates instanceof Map)) throw new TypeError("invalid localStorage origin updates");
    const additions: [string, Record<string, string>][] = [];
    for (const [origin, values] of updates) {
        if (typeof origin !== "string" || !origin) throw new TypeError("invalid localStorage origin");
        if (!index.entries.has(origin)) {
            const encodedOrigin = JSON.stringify(origin);
            if (Buffer.byteLength(encodedOrigin) > MAX_KEY_BYTES) throw new TypeError("invalid localStorage origin");
            additions.push([encodedOrigin, values]);
        }
    }

    const filePath = path.resolve(index.filePath);
    const initial = fs.lstatSync(filePath, { bigint: true });
    checkStamp(index, initial);
    if (updates.size === 0) return;

    const temporaryPath = path.join(path.dirname(filePath), `.localstorage-write-${randomUUID()}.tmp`);
    let temporaryCreated = false;
    try {
        const sourceFd = fs.openSync(filePath, "r");
        try {
            checkStamp(index, fs.fstatSync(sourceFd, { bigint: true }), initial.dev);
            const outputFd = fs.openSync(temporaryPath, "wx", Number(initial.mode & 0o777n));
            temporaryCreated = true;
            try {
                copyWithUpdates(sourceFd, outputFd, Number(index.size), entries, updates, additions);
                fs.fsyncSync(outputFd);
            } finally {
                fs.closeSync(outputFd);
            }
            checkStamp(index, fs.fstatSync(sourceFd, { bigint: true }), initial.dev);
        } finally {
            fs.closeSync(sourceFd);
        }

        checkStamp(index, fs.lstatSync(filePath, { bigint: true }), initial.dev);
        fs.renameSync(temporaryPath, filePath);
        temporaryCreated = false;
    } finally {
        if (temporaryCreated) fs.unlinkSync(temporaryPath);
    }
}
