import fs from "node:fs/promises";
import { codexHistoryPhysicalIdentity, type CodexHistoryPhysicalIdentity, type CodexStreamingHistorySource } from "./codex-history-source.js";
import { codexRegularFileStat, CodexHistorySourceMismatchError, hashCodexPrefix, throwIfCodexReadCancelled } from "./codex-history-integrity.js";

export interface CodexWindowWitness {
    rolloutId: string;
    physical: CodexHistoryPhysicalIdentity;
    endByte: number;
    sha256: string;
    stamp?: string;
}

export interface CodexWindowProofs {
    previous?: CodexWindowWitness[];
    captured: CodexWindowWitness[];
    verificationBytes: number;
}

function appended(before: CodexHistoryPhysicalIdentity, after: CodexHistoryPhysicalIdentity): boolean {
    return after.size > before.size && after.dev === before.dev && after.ino === before.ino && after.ino !== 0 && after.birthtimeMs === before.birthtimeMs;
}

async function preciseStamp(file: string): Promise<string | undefined> {
    const info = await fs.lstat(file, { bigint: true });
    if (!info.isFile() || info.isSymbolicLink()) throw new CodexHistorySourceMismatchError("Codex window requires a regular file");
    return info.ino && info.ctimeNs && info.birthtimeNs
        ? [info.dev, info.ino, info.birthtimeNs, info.size, info.mtimeNs, info.ctimeNs].join(":") : undefined;
}

export async function createCodexHistoryWindowSourceGuard(source: CodexStreamingHistorySource, isCancelled?: () => boolean,
    proofs?: CodexWindowProofs): Promise<() => Promise<void>> {
    const verified = new Map<string, CodexHistoryPhysicalIdentity>();
    const prefixes = new Map<string, CodexWindowWitness>();
    const digest = async (file: string, endByte: number) => {
        if (proofs) proofs.verificationBytes += endByte;
        return hashCodexPrefix(file, endByte, isCancelled);
    };
    for (const segment of source.segments) {
        throwIfCodexReadCancelled(isCancelled);
        const current = codexHistoryPhysicalIdentity(await codexRegularFileStat(segment.path));
        if (JSON.stringify(current) !== JSON.stringify(segment.physical)) throw new CodexHistorySourceMismatchError("Codex window source changed before capture");
        verified.set(segment.path, current);
    }
    for (const segment of source.segments) {
        if (/\.zst$/iu.test(segment.path)) continue;
        const { path: file, physical, rolloutId } = segment;
        const prior = proofs?.previous?.find(item => item.rolloutId === rolloutId);
        const stamp = proofs ? await preciseStamp(file) : undefined;
        const same = prior && prior.stamp && stamp === prior.stamp;
        const endByte = prior?.endByte ?? segment.endByte ?? physical.size;
        if (!Number.isSafeInteger(endByte) || endByte < 1 || endByte > physical.size
            || (segment.endByte !== undefined && endByte !== segment.endByte)
            || (prior && !same && !(prior.stamp === undefined && JSON.stringify(prior.physical) === JSON.stringify(physical))
                && !appended(prior.physical, physical))) {
            throw new CodexHistorySourceMismatchError("CODEX_PAGE_CHANGED: 上一页的来源身份或大小已改变。");
        }
        const sha256 = prior && same ? prior.sha256 : await digest(file, endByte);
        if (prior && sha256 !== prior.sha256) throw new CodexHistorySourceMismatchError("CODEX_PAGE_CHANGED: 旧内容已变，不能拼接不同版本。");
        const witness = { rolloutId, physical, endByte, sha256, stamp };
        prefixes.set(file, witness);
        proofs?.captured.push(witness);
    }
    return async () => {
        for (const segment of source.segments) {
            throwIfCodexReadCancelled(isCancelled);
            const before = verified.get(segment.path)!;
            const current = codexHistoryPhysicalIdentity(await codexRegularFileStat(segment.path));
            const witness = prefixes.get(segment.path);
            if (JSON.stringify(current) === JSON.stringify(before)
                && (!witness?.stamp || await preciseStamp(segment.path) === witness.stamp)) continue;
            if (!witness || !appended(before, current)
                || await digest(segment.path, witness.endByte) !== witness.sha256) {
                throw new CodexHistorySourceMismatchError("Codex window source changed");
            }
            const after = codexHistoryPhysicalIdentity(await codexRegularFileStat(segment.path));
            if (JSON.stringify(after) !== JSON.stringify(current) && !appended(current, after)) {
                throw new CodexHistorySourceMismatchError("Codex window source changed during prefix verification");
            }
            verified.set(segment.path, after);
            witness.physical = after;
            witness.stamp = undefined;
        }
    };
}
