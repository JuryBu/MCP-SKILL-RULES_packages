import { createHash } from "node:crypto";
import fs, { type FileHandle } from "node:fs/promises";
import type { BigIntStats } from "node:fs";
import path from "node:path";
import { assertAntigravityReadActive, type AntigravityLocalFile, type AntigravityLocalOptions } from "./antigravity-local-sources.js";
import type { AntigravityAnchorLogProof } from "./conversation-corpus-types.js";

const pageBytes = 64 * 1024;
const digestChunkBytes = 512 * 1024;
const anchorSampleBytes = 64 * 1024;
const smallProofBytes = 4 * 1024 * 1024;
const proofBytes = 256 * 1024 * 1024;
const recentWriteMs = 3 * 60 * 1000;

export function unstableLog(): Error {
    return new Error("ANTIGRAVITY_WINDOW_CHANGED: 日志被替换、截断或原有内容无法核实。未拼接新旧版本；请待写入稳定后重新取最近几轮。");
}

export function invalidAnchor(detail?: string): Error {
    return new Error("ANTIGRAVITY_ANCHOR_INVALID: 无法继续往前翻页" + (detail ? "（" + detail + "）" : "")
        + "。原日志可能已缺失、改写或来源变动无法核实，未自动回退到最新或全量读取；请重新读取最近轮次。");
}

function sameIdentity(before: BigIntStats, after: BigIntStats): boolean {
    return after.isFile() && before.dev === after.dev && before.ino === after.ino
        && before.birthtimeNs === after.birthtimeNs;
}

export class GrowthBeforeCapture extends Error {
    constructor() {
        super("ANTIGRAVITY_WINDOW_CHANGED: 还没固定读取范围，日志已连续增长。请待写入放缓后续读。");
    }
}

export class UnwitnessedColdAppend extends Error {
    constructor() {
        super("ANTIGRAVITY_WINDOW_CHANGED: 日志被替换、截断或原有内容无法核实。未拼接新旧版本；请待写入稳定后重新取最近几轮。");
    }
}

async function readExactly(handle: FileHandle, buffer: Buffer, start: number, options: AntigravityLocalOptions): Promise<void> {
    let filled = 0;
    while (filled < buffer.length) {
        assertAntigravityReadActive(options);
        const { bytesRead } = await handle.read(buffer, filled, buffer.length - filled, start + filled);
        if (!bytesRead) throw unstableLog();
        filled += bytesRead;
    }
}

async function digest(handle: FileHandle, from: number, end: number, options: AntigravityLocalOptions): Promise<string> {
    const hash = createHash("sha256");
    if (end <= from) return hash.digest("hex");
    const scratch = Buffer.allocUnsafe(Math.min(end - from, digestChunkBytes));
    for (let offset = from; offset < end; offset += scratch.length) {
        const page = scratch.subarray(0, Math.min(end - offset, scratch.length));
        await readExactly(handle, page, offset, options);
        hash.update(page);
    }
    return hash.digest("hex");
}

export class RecentLog {
    private prefix?: string;
    private advancedDuringHash = false;
    private unterminatedRecord = false;
    private readonly pages: Array<{ start: number; end: number; hash: string }> = [];
    private constructor(readonly file: AntigravityLocalFile, private readonly handle: FileHandle,
        private readonly stamp: BigIntStats, private readonly options: AntigravityLocalOptions) {}

    static async open(file: AntigravityLocalFile, options: AntigravityLocalOptions): Promise<RecentLog> {
        assertAntigravityReadActive(options);
        const handle = await fs.open(file.path, "r");
        try {
            const stamp = await handle.stat({ bigint: true });
            if (stamp.isFile() && stamp.ino !== 0n && Number(stamp.ino) === file.ino
                && Number.isSafeInteger(file.size) && file.size >= 0 && stamp.size > BigInt(file.size)) throw new GrowthBeforeCapture();
            if (!stamp.isFile() || !Number.isSafeInteger(file.size) || file.size < 0 || Number(stamp.ino) !== file.ino
                || Number(stamp.size) !== file.size || Math.abs(Number(stamp.mtimeNs) / 1e6 - file.mtimeMs) > 0.01
                || Math.abs(Number(stamp.ctimeNs) / 1e6 - file.ctimeMs) > 0.01) throw unstableLog();
            return new RecentLog(file, handle, stamp, options);
        } catch (error) {
            await handle.close();
            throw error;
        }
    }

    async witness(required = false): Promise<void> {
        if (this.file.size <= proofBytes && (required || this.file.size <= smallProofBytes || Date.now() - this.file.mtimeMs <= recentWriteMs)) {
            if (await this.checkStamp()) throw new GrowthBeforeCapture();
            const prefix = await digest(this.handle, 0, this.file.size, this.options);
            if (await this.checkStamp()) {
                if (!this.stamp.ino || prefix !== await digest(this.handle, 0, this.file.size, this.options)
                    || !await this.checkStamp()) throw unstableLog();
                this.advancedDuringHash = true;
            }
            this.prefix = prefix;
        }
    }

    get witnessed(): boolean {
        return this.prefix !== undefined;
    }

    get revalidated(): boolean {
        return this.advancedDuringHash;
    }

    async *lines(limit: number, endOffset?: number): AsyncGenerator<{ bytes: Buffer; offset: number; length: number; sealed: boolean }> {
        const maximum = this.options.maxLineBytes ?? 16 * 1024 * 1024;
        const bound = endOffset ?? this.file.size;
        if (!Number.isSafeInteger(bound) || bound < 0 || bound > this.file.size) throw invalidAnchor("翻页偏移超出当前日志范围");
        const anchored = endOffset !== undefined && endOffset < this.file.size;
        if (anchored && bound > 0) {
            const newline = Buffer.allocUnsafe(1);
            await readExactly(this.handle, newline, bound - 1, this.options);
            if (newline[0] !== 10) throw invalidAnchor("翻页偏移未对齐到完整记录边界");
        }
        const start = Math.max(0, bound - limit);
        let right = bound;
        let pieces: Buffer[] = [];
        let pending = 0;
        let sealed = anchored;
        while (right > start) {
            const left = Math.max(start, right - pageBytes);
            const page = Buffer.allocUnsafe(right - left);
            await readExactly(this.handle, page, left, this.options);
            this.pages.push({ start: left, end: right, hash: createHash("sha256").update(page).digest("hex") });
            let end = page.length;
            while (end > 0) {
                const sep = page.lastIndexOf(10, end - 1);
                const piece = page.subarray(sep + 1, end);
                if (piece.length) {
                    pieces.push(piece);
                    pending += piece.length;
                    if (pending > maximum) throw new Error("ANTIGRAVITY_JSONL_LINE_BUDGET: 单条日志超过 " + maximum + " 字节，缩小轮数不能拆开该条。");
                }
                if (sep !== -1 || left === 0) {
                    if (pending) yield { bytes: pieces.length === 1 ? pieces[0]! : Buffer.concat(pieces.reverse(), pending),
                        offset: left + sep + 1, length: pending, sealed };
                    if (left === 0 && sep === 0) yield { bytes: Buffer.alloc(0), offset: 0, length: 0, sealed: true };
                    pending = 0;
                    pieces = [];
                    sealed = true;
                }
                end = sep;
            }
            right = left;
        }
    }

    get bytesRead(): number {
        return this.pages.reduce((sum, page) => sum + (page.end - page.start), 0);
    }

    identityHash(conversationId: string, kind: "primary" | "mirror"): string {
        return createHash("sha256").update(JSON.stringify([
            "antigravity-log-id/v1",
            conversationId,
            kind,
            path.basename(this.file.path),
            String(this.stamp.dev),
            String(this.stamp.ino),
            String(this.stamp.birthtimeNs),
        ])).digest("hex");
    }

    async buildAnchorProof(conversationId: string, kind: "primary" | "mirror", endOffset: number): Promise<AntigravityAnchorLogProof | undefined> {
        if (this.stamp.ino === 0n || !Number.isSafeInteger(endOffset) || endOffset < 0 || endOffset > this.file.size) return undefined;
        if (endOffset > 0 && endOffset < this.file.size) {
            const newline = Buffer.allocUnsafe(1);
            await readExactly(this.handle, newline, endOffset - 1, this.options);
            if (newline[0] !== 10) return undefined;
        }
        const headEnd = Math.min(this.file.size, anchorSampleBytes);
        const headSha256 = await digest(this.handle, 0, headEnd, this.options);
        const boundaryStart = Math.max(0, endOffset - anchorSampleBytes);
        const boundarySha256 = boundaryStart === 0 && endOffset === headEnd
            ? headSha256
            : await digest(this.handle, boundaryStart, endOffset, this.options);
        const prefixSha256 = this.prefix ?? (headEnd === this.file.size ? headSha256 : undefined);
        await this.checkStamp();
        return {
            fileIdentityHash: this.identityHash(conversationId, kind),
            capturedSize: this.file.size,
            capturedMtimeNs: String(this.stamp.mtimeNs),
            capturedCtimeNs: String(this.stamp.ctimeNs),
            headEnd,
            headSha256,
            boundaryStart,
            boundaryEnd: endOffset,
            boundarySha256,
            ...(prefixSha256 ? { prefixSha256 } : {}),
        };
    }

    async verifyAnchorProof(conversationId: string, kind: "primary" | "mirror", proof: AntigravityAnchorLogProof): Promise<boolean> {
        assertAntigravityReadActive(this.options);
        if (!proof || typeof proof !== "object"
            || typeof proof.fileIdentityHash !== "string" || !proof.fileIdentityHash
            || !Number.isSafeInteger(proof.capturedSize) || proof.capturedSize < 0
            || typeof proof.capturedMtimeNs !== "string" || typeof proof.capturedCtimeNs !== "string"
            || !Number.isSafeInteger(proof.headEnd) || proof.headEnd !== Math.min(proof.capturedSize, anchorSampleBytes)
            || typeof proof.headSha256 !== "string" || !proof.headSha256
            || !Number.isSafeInteger(proof.boundaryStart) || !Number.isSafeInteger(proof.boundaryEnd)
            || proof.boundaryEnd < 0 || proof.boundaryEnd > proof.capturedSize
            || proof.boundaryStart !== Math.max(0, proof.boundaryEnd - anchorSampleBytes)
            || typeof proof.boundarySha256 !== "string" || !proof.boundarySha256) {
            throw invalidAnchor("翻页锚点格式无效");
        }
        if (this.stamp.ino === 0n) throw invalidAnchor("当前日志缺少可校验的文件标识");
        if (this.identityHash(conversationId, kind) !== proof.fileIdentityHash) throw invalidAnchor("原日志已被替换");
        if (this.file.size < proof.capturedSize) throw invalidAnchor("原日志已被截断");
        if (await digest(this.handle, 0, proof.headEnd, this.options) !== proof.headSha256) throw invalidAnchor("原日志前缀内容已变化");
        if (await digest(this.handle, proof.boundaryStart, proof.boundaryEnd, this.options) !== proof.boundarySha256) throw invalidAnchor("翻页边界附近内容已变化");
        if (proof.boundaryEnd > 0 && proof.boundaryEnd < this.file.size) {
            const newline = Buffer.allocUnsafe(1);
            await readExactly(this.handle, newline, proof.boundaryEnd - 1, this.options);
            if (newline[0] !== 10) throw invalidAnchor("翻页边界已不再对齐完整记录");
        }
        if (this.file.size === proof.capturedSize) {
            if (String(this.stamp.mtimeNs) !== proof.capturedMtimeNs || String(this.stamp.ctimeNs) !== proof.capturedCtimeNs) {
                throw invalidAnchor("原日志在相同大小下发生改动");
            }
            if (proof.prefixSha256 && proof.capturedSize <= smallProofBytes
                && await digest(this.handle, 0, proof.capturedSize, this.options) !== proof.prefixSha256) {
                throw invalidAnchor("原日志在相同大小下前缀内容已变化");
            }
            return false;
        }
        if (!proof.prefixSha256 || await digest(this.handle, 0, proof.capturedSize, this.options) !== proof.prefixSha256) {
            throw invalidAnchor("原日志已增长且无法证实历史前缀未被改写");
        }
        return true;
    }

    markValidUnterminatedRecord(): void {
        this.unterminatedRecord = true;
    }

    get key(): string {
        return createHash("sha256").update(JSON.stringify([this.file.path, String(this.stamp.dev),
            String(this.stamp.ino), String(this.stamp.birthtimeNs), this.file.size, this.pages])).digest("hex");
    }

    private async checkStamp(): Promise<boolean> {
        const current = await this.handle.stat({ bigint: true });
        const named = await fs.lstat(this.file.path, { bigint: true });
        for (const stat of [current, named]) {
            if (!sameIdentity(this.stamp, stat) || stat.size < this.stamp.size
                || stat.size === this.stamp.size && (stat.mtimeNs !== this.stamp.mtimeNs || stat.ctimeNs !== this.stamp.ctimeNs)) throw unstableLog();
        }
        return current.size > this.stamp.size || named.size > this.stamp.size;
    }

    async verify(): Promise<boolean> {
        assertAntigravityReadActive(this.options);
        let grew = await this.checkStamp();
        const scratch = Buffer.allocUnsafe(pageBytes);
        for (const { start, end, hash } of this.pages) {
            const page = scratch.subarray(0, end - start);
            await readExactly(this.handle, page, start, this.options);
            if (createHash("sha256").update(page).digest("hex") !== hash) throw unstableLog();
        }
        grew = await this.checkStamp() || grew;
        if (grew) {
            if (!this.prefix) {
                if (this.stamp.ino === 0n) throw unstableLog();
                throw new UnwitnessedColdAppend();
            }
            if (this.stamp.ino === 0n
                || this.prefix !== await digest(this.handle, 0, this.file.size, this.options)) throw unstableLog();
            if (this.unterminatedRecord) {
                const delimiter = Buffer.allocUnsafe(1);
                await readExactly(this.handle, delimiter, this.file.size, this.options);
                if (delimiter[0] === 13) await readExactly(this.handle, delimiter, this.file.size + 1, this.options);
                if (delimiter[0] !== 10) throw unstableLog();
            }
            if (!await this.checkStamp()) throw unstableLog();
        }
        return grew;
    }

    close(): Promise<void> {
        return this.handle.close();
    }
}
