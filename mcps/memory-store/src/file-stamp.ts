import type { BigIntStats } from "node:fs";

export function fileStamp(stats: BigIntStats): string | undefined {
    const fields = [stats.dev, stats.ino, stats.size, stats.mtimeNs, stats.ctimeNs];
    if (!fields.every(field => typeof field === "bigint")) return undefined;
    return fields.join(":");
}
