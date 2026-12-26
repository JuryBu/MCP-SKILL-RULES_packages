import { createHash } from "node:crypto";
import fs, { type FileHandle } from "node:fs/promises";
import type { BigIntStats } from "node:fs";
import { assertAntigravityReadActive, type AntigravityLocalFile, type AntigravityLocalOptions } from "./antigravity-local-sources.js";

const pageBytes = 64 * 1024;
const proofBytes = 256 * 1024 * 1024;
const recentWriteMs = 3 * 60 * 1000;

export function unstableLog(): Error {
    return new Error("ANTIGRAVITY_WINDOW_CHANGED: 日志被替换、截断或原有内容无法核实。未拼接新旧版本；请待写入稳定后重新取最近几轮。");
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
    const scratch = Buffer.allocUnsafe(Math.min(end - from, 512 * 1024));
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
        if (this.file.size <= proofBytes && (required || Date.now() - this.file.mtimeMs <= recentWriteMs)) {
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

    async *lines(limit: number): AsyncGenerator<{ bytes: Buffer; offset: number; sealed: boolean }> {
        const maximum = this.options.maxLineBytes ?? 16 * 1024 * 1024;
        const start = Math.max(0, this.file.size - limit);
        let right = this.file.size;
        let pieces: Buffer[] = [];
        let pending = 0;
        let sealed = false;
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
                        offset: left + sep + 1, sealed };
                    if (left === 0 && sep === 0) yield { bytes: Buffer.alloc(0), offset: 0, sealed: true };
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
        return this.file.size - (this.pages.at(-1)?.start ?? this.file.size);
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
            if (!this.prefix || this.stamp.ino === 0n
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
