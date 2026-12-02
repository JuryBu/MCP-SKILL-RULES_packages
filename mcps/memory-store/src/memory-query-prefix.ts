import fs from "node:fs/promises";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { BoundedLru } from "./cache.js";
import { fileStamp } from "./file-stamp.js";
import { registerMemoryFileCacheInvalidator, statMemoryFile, type MemoryFileObservation } from "./memory-file-observation.js";

type PrefixHandle = Awaited<ReturnType<typeof fs.open>>;
const prefixes = new BoundedLru<string, { value: string; stamp: string }>(2048, 13 * 1024 * 1024);
registerMemoryFileCacheInvalidator(filePath => {
    for (const key of prefixes.keys()) if (key.startsWith(`${filePath}\0`)) prefixes.delete(key);
}, directory => {
    if (!directory) prefixes.clear();
    else for (const key of prefixes.keys()) if (key.startsWith(directory)) prefixes.delete(key);
});

async function handleStamp(handle: PrefixHandle): Promise<string | undefined> {
    try {
        return typeof handle.stat === "function" ? fileStamp(await handle.stat({ bigint: true })) : undefined;
    } catch {
        return undefined;
    }
}

async function readPrefix(
    filePath: string,
    maxChars: number,
    kind: "body" | "raw",
    read: (handle: PrefixHandle) => Promise<string>,
    observation?: MemoryFileObservation,
): Promise<string | null> {
    const key = `${path.resolve(filePath)}\0${kind}\0${maxChars}`;
    const cached = prefixes.get(key);
    if (cached) {
        try {
            if (fileStamp(await statMemoryFile(filePath, observation)) === cached.stamp) return cached.value;
        } catch {}
        prefixes.delete(key);
    }
    let handle: PrefixHandle;
    try { handle = await fs.open(filePath, "r"); } catch (error) {
        if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code || "")) return null;
        throw error;
    }
    try {
        const before = await handleStamp(handle);
        const value = await read(handle);
        if (before && await handleStamp(handle) === before) {
            prefixes.set(key, { value, stamp: before }, (key.length + value.length + before.length) * 2 + 128);
        }
        return value;
    } finally { await handle.close(); }
}

export async function readMemoryQueryBodyPrefix(filePath: string, maxChars: number, observation?: MemoryFileObservation): Promise<string | null> {
    const headerBudget = 64 * 1024;
    const maxBytes = headerBudget + maxChars * 3 + 4;
    if (!Number.isSafeInteger(maxChars) || maxChars < 1 || !Number.isSafeInteger(maxBytes)) throw new RangeError("Memory body prefix length must be a positive safe integer");
    return readPrefix(filePath, maxChars, "body", async handle => {
        const decoder = new StringDecoder("utf8");
        const buffer = Buffer.allocUnsafe(4096);
        let text = "";
        let total = 0;
        let bodyOffset: number | null = null;
        while (total < maxBytes) {
            const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, maxBytes - total), null);
            total += bytesRead;
            text += bytesRead ? decoder.write(buffer.subarray(0, bytesRead)) : decoder.end();
            if (bodyOffset === null) {
                const header = text.match(bytesRead === 0
                    ? /^\uFEFF?---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/u
                    : /^\uFEFF?---\r?\n[\s\S]*?\r?\n---\r?\n/u);
                if (header) {
                    if (Buffer.byteLength(header[0], "utf8") > headerBudget) return "";
                    bodyOffset = header[0].length;
                } else if (total >= headerBudget || bytesRead === 0) return "";
            }
            if (bodyOffset !== null && (text.length - bodyOffset >= maxChars || bytesRead === 0)) return text.slice(bodyOffset, bodyOffset + maxChars);
        }
        return bodyOffset === null ? "" : text.slice(bodyOffset, bodyOffset + maxChars);
    }, observation);
}

export async function readMemoryQueryPrefix(filePath: string, maxChars: number, observation?: MemoryFileObservation): Promise<string | null> {
    const maxBytes = maxChars * 3 + 3;
    if (!Number.isSafeInteger(maxChars) || maxChars < 1 || !Number.isSafeInteger(maxBytes)) {
        throw new RangeError("Memory query prefix length must be a positive safe integer");
    }
    return readPrefix(filePath, maxChars, "raw", async handle => {
        const decoder = new StringDecoder("utf8");
        const buffer = Buffer.allocUnsafe(Math.min(4096, maxBytes));
        let prefix = "";
        let bytesReadTotal = 0;
        while (prefix.length < maxChars && bytesReadTotal < maxBytes) {
            const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, maxBytes - bytesReadTotal), null);
            if (bytesRead === 0) {
                prefix += decoder.end();
                break;
            }
            bytesReadTotal += bytesRead;
            prefix += decoder.write(buffer.subarray(0, bytesRead));
        }
        return prefix.slice(0, maxChars);
    }, observation);
}
