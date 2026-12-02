import type { BigIntStats } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";

export interface MemoryFileObservation {
    filePath: string;
    stat?: Promise<BigIntStats>;
}

const invalidators = new Set<(filePath: string) => void>();
const clearers = new Set<(directory?: string) => void>();

export function statMemoryFile(filePath: string, observation?: MemoryFileObservation): Promise<BigIntStats> {
    if (observation?.filePath === filePath) {
        return observation.stat ??= fs.stat(filePath, { bigint: true });
    }
    return fs.stat(filePath, { bigint: true });
}

export function registerMemoryFileCacheInvalidator(invalidate: (filePath: string) => void, clear: (directory?: string) => void): void {
    invalidators.add(invalidate);
    clearers.add(clear);
}

export function invalidateMemoryFileCaches(filePath: string): void {
    const absolute = path.resolve(filePath);
    for (const invalidate of invalidators) invalidate(absolute);
}

export function clearMemoryFileCaches(directory?: string): void {
    const absolute = directory === undefined ? undefined : path.resolve(directory) + path.sep;
    for (const clear of clearers) clear(absolute);
}
