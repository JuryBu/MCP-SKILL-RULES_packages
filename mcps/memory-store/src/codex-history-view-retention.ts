import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const DAY = 24 * 60 * 60 * 1000;
const MAX_IDLE_BYTES = 1536 * 1024 * 1024;
const FORMAT = "memory-store-codex-history-view-v1";
const readerName = ".reader-" + process.pid;
const digest = (input: string) => createHash("sha256").update(input).digest("hex");

export function codexTemporaryRoot(): string {
    return path.resolve(os.tmpdir(), "memory-store-codex-history-views-v1");
}

function archiveStamp(source: fs.Stats): string {
    return [source.dev, source.ino, source.size, source.mtimeMs, source.ctimeMs].join(":");
}

function directoryExists(directory: string): boolean {
    const stat = fs.lstatSync(directory);
    return !stat.isSymbolicLink() && stat.isDirectory();
}

function ownFile(file: string): fs.Stats {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) throw new Error("Not a private view file");
    return stat;
}

function metadata(file: string) {
    if (ownFile(file).size > 16384) throw new Error("Oversized view metadata");
    return JSON.parse(fs.readFileSync(file, "utf8"));
}

function gone(pid: number): boolean {
    if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fffffff || pid === process.pid) return false;
    try { process.kill(pid, 0); }
    catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH"; }
    return false;
}

export function temporaryViewUnavailable(error: unknown): boolean {
    return ["ENOENT", "EPERM", "EACCES", "EBUSY"].includes((error as NodeJS.ErrnoException)?.code ?? "");
}

function reaperGone(directory: string, name: string): boolean {
    const file = path.join(directory, name);
    if (name === ".reaping") {
        try {
            const record = metadata(file);
            return Object.keys(record).length === 1 && gone(record.pid);
        } catch { return false; }
    }
    const match = /^\.reaping-([1-9]\d{0,9})-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.exec(name);
    if (!match) return false;
    try { return ownFile(file).size === 0 && gone(Number(match[1])); }
    catch { return false; }
}

function retiring(directory: string): boolean {
    return fs.readdirSync(directory).some(name => name.startsWith(".reaping") && !reaperGone(directory, name));
}

function claimReader(directory: string, marker: string): boolean {
    let created = false;
    try {
        if (!directoryExists(directory)) return false;
        try {
            fs.writeFileSync(marker, "", { flag: "wx", mode: 0o600 });
            created = true;
        }
        catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "EEXIST" || ownFile(marker).size !== 0) throw error;
        }
        if (!retiring(directory) && fs.existsSync(path.join(directory, "content.jsonl"))) return true;
        if (created) fs.unlinkSync(marker);
        return false;
    } catch (error) {
        if (created) {
            try { fs.unlinkSync(marker); } catch { return false; }
        }
        if (temporaryViewUnavailable(error)) return false;
        throw error;
    }
}

export function holdTemporaryView(directory: string): boolean {
    return claimReader(directory, path.join(directory, readerName));
}

export function reserveTemporaryView(directory: string) {
    const marker = path.join(directory, readerName + "-" + randomUUID());
    const release = () => {
        try { fs.unlinkSync(marker); }
        catch (error) { if (!temporaryViewUnavailable(error)) throw error; }
    };
    if (claimReader(directory, marker)) return { release, retain: () => holdTemporaryView(directory) };
    return undefined;
}

export function temporaryViewStamp(directory: string, source: fs.Stats): string {
    const stat = fs.lstatSync(directory, { bigint: true });
    return [os.hostname(), stat.dev, stat.ino, stat.birthtimeNs, archiveStamp(source)].join(":");
}

function inspect(directory: string, ownerId: string, ownLock?: string) {
    if (!directoryExists(path.dirname(directory)) || !directoryExists(directory)) return;
    const name = path.basename(directory);
    const key = name.slice(0, 64);
    const manifestPath = path.join(directory, "manifest.json");
    const view = metadata(manifestPath);
    const content = path.join(directory, "content.jsonl");
    if (view.format !== FORMAT || view.ownerId !== ownerId || view.viewPath !== content || view.rebuildable !== true
        || typeof view.temporarySourceStamp !== "string" || typeof view.sourcePath !== "string"
        || !path.isAbsolute(view.sourcePath) || /^[\\/]{2}/.test(view.sourcePath) || !/\.jsonl\.zst$/i.test(view.sourcePath)
        || !/^[a-f0-9]{64}$/.test(view.sourceSha256) || !/^[a-f0-9]{64}$/.test(view.logicalSha256)
        || digest(view.sourcePath + "\0" + view.sourceSha256) !== key) return;
    const stat = ownFile(content);
    if (stat.size !== view.logicalSize) return;
    const source = fs.lstatSync(view.sourcePath);
    if (!source.isFile() || source.isSymbolicLink() || source.size !== view.sourceSize || temporaryViewStamp(directory, source) !== view.temporarySourceStamp) return;
    const readers: string[] = [];
    let lastRead = ownFile(manifestPath).mtimeMs;
    let busy = false;
    for (const entry of fs.readdirSync(directory)) {
        if (entry === "manifest.json" || entry === "content.jsonl" || entry === ownLock) continue;
        if (entry.startsWith(".reaping")) {
            if (!reaperGone(directory, entry)) return;
            readers.push(path.join(directory, entry));
            continue;
        }
        const match = /^\.reader-([1-9]\d{0,9})(?:-[a-f0-9-]{36})?$/.exec(entry);
        if (!match) return;
        const marker = path.join(directory, entry);
        const attrs = ownFile(marker);
        if (attrs.size !== 0) return;
        lastRead = Math.max(lastRead, attrs.mtimeMs);
        if (!gone(Number(match[1]))) busy = true;
        readers.push(marker);
    }
    const pointer = path.join(path.dirname(directory), key + ".pointer.json");
    const current = fs.existsSync(pointer) ? metadata(pointer).directory === name : false;
    return { directory, ownerId, content, manifestPath, pointer, readers, busy, current, lastRead, bytes: stat.size, stamp: archiveStamp(stat) };
}

type Candidate = NonNullable<ReturnType<typeof inspect>>;

export function pointerIsRetiring(pointer: string): boolean {
    try {
        const target = metadata(pointer).directory;
        if (typeof target !== "string" || !/^[a-f0-9]{64}\.[a-f0-9-]{36}$/.test(target)) return false;
        return retiring(path.join(path.dirname(pointer), target));
    } catch { return false; }
}

function forgetPointer(candidate: Candidate): void {
    if (!candidate.current) return;
    const pending = path.basename(candidate.pointer) + ".partial-";
    if (fs.readdirSync(path.dirname(candidate.pointer)).some(entry => entry.startsWith(pending))) return;
    const pointer = metadata(candidate.pointer);
    if (pointer.format === "memory-store-codex-history-view-pointer-v1" && pointer.directory === path.basename(candidate.directory)) {
        fs.unlinkSync(candidate.pointer);
    }
}

function reclaim(candidate: Candidate): boolean {
    const ownLock = ".reaping-" + process.pid + "-" + randomUUID();
    const lock = path.join(candidate.directory, ownLock);
    fs.writeFileSync(lock, "", { flag: "wx", mode: 0o600 });
    try {
        const verified = inspect(candidate.directory, candidate.ownerId, ownLock);
        if (!verified || verified.busy || verified.lastRead !== candidate.lastRead || verified.stamp !== candidate.stamp
            || verified.current !== candidate.current || !directoryExists(candidate.directory)
            || archiveStamp(ownFile(verified.content)) !== verified.stamp) return false;
        forgetPointer(verified);
        fs.unlinkSync(verified.content);
        fs.unlinkSync(verified.manifestPath);
        for (const marker of verified.readers) fs.unlinkSync(marker);
    } finally {
        fs.unlinkSync(lock);
    }
    fs.rmdirSync(candidate.directory);
    return true;
}

function removeAbandonedBuild(directory: string, pid: number): void {
    if (!gone(pid) || !directoryExists(directory)) return;
    const entries = fs.readdirSync(directory);
    if (!entries.includes(".reader-" + pid) || entries.some(entry => !["content.jsonl", "manifest.json", ".reader-" + pid].includes(entry))) return;
    const files = entries.map(entry => path.join(directory, entry));
    if (files.some(file => Date.now() - ownFile(file).mtimeMs < DAY)) return;
    for (const file of files) fs.unlinkSync(file);
    fs.rmdirSync(directory);
}

export function sweepTemporaryCodexViews(budgetBytes = MAX_IDLE_BYTES): number {
    const root = codexTemporaryRoot();
    const candidates: Candidate[] = [];
    let bytes = 0;
    try {
        if (!directoryExists(root)) return 0;
        const physicalRoot = fs.realpathSync(root);
        for (const owner of fs.readdirSync(physicalRoot)) {
            if (!/^[a-f0-9]{64}$/.test(owner)) continue;
            try {
                const base = path.join(physicalRoot, owner);
                if (!directoryExists(base)) continue;
                const { format, ownerId } = metadata(path.join(base, "owner.json"));
                if (format !== FORMAT || typeof ownerId !== "string" || digest(ownerId) !== owner) continue;
                for (const entry of fs.readdirSync(base)) {
                    try {
                        const directory = path.join(base, entry);
                        const partial = /^\.partial-([1-9]\d{0,9})-[a-zA-Z0-9]{6}$/.exec(entry);
                        if (partial) removeAbandonedBuild(directory, Number(partial[1]));
                        if (!/^[a-f0-9]{64}\.[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(entry)) continue;
                        const item = inspect(directory, ownerId);
                        if (!item) continue;
                        bytes += item.bytes;
                        if (!item.busy) candidates.push(item);
                    } catch { continue; }
                }
            } catch { continue; }
        }
    } catch { return 0; }
    let released = 0;
    candidates.sort((left, right) => Number(left.current) - Number(right.current) || left.lastRead - right.lastRead);
    for (const candidate of candidates) {
        if (candidate.current && bytes <= budgetBytes && Date.now() - candidate.lastRead < DAY) continue;
        try {
            if (reclaim(candidate)) {
                released += candidate.bytes;
                bytes -= candidate.bytes;
            }
        } catch { continue; }
    }
    return released;
}
