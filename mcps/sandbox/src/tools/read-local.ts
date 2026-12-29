import { constants, type BigIntStats } from "node:fs";
import { lstat, open, opendir, realpath } from "node:fs/promises";
import path from "node:path";

const fileLimit = 2 * 1024 * 1024;
const device = /^(?:con|conin\$|conout\$|prn|aux|nul|(?:com|lpt)[0-9¹²³]) *(?:\.|$)|~[0-9]/iu;
const privateName = /^(?:\.git|\.git-credentials|\.gitconfig|\.claude|\.ssh|\.gnupg|\.aws|\.kube|\.azure|\.codex|\.gemini|\.opencode|opencode\.jsonc?|[._]netrc|\.npmrc|\.pypirc|\.docker|\.config|\.envrc|\.env(?:\..*)?|id_(?:rsa|ecdsa|ed25519|dsa)(?:\..*)?|(?:auth|credentials|secrets?|tokens?|service[-_]?account.*|client[-_]?secret.*)\.json|.*\.(?:env|key|pem|p12|pfx|ppk|kdbx))$/iu;
const faults = {
    READ_PATH: ["需要本机绝对路径。", "请使用普通文件或目录，不能含父目录跳转、网络路径、数据流或设备名。"],
    READ_PROTECTED: ["该路径受保护或含链接。", "请选择有权读取的普通本地文件或目录。"],
    READ_NOT_FOUND: ["未找到文件或目录。", "请核对绝对路径。"],
    READ_IO: ["无法读取该项。", "请检查文件权限和占用情况。"],
    READ_KIND: ["操作与对象类型不符。", "读取文件用 text，查看目录用 list，检查类型用 stat。"],
    READ_TOO_LARGE: ["文件超过轻量读取的 2 MiB 上限。", "查找内容可用 smart_search，检查大小用 stat。"],
    READ_TOO_MANY: ["目录超过轻量列举上限。", "请选择具体子目录或文件。"],
    READ_ENCODING: ["不是支持的 UTF-8 文本，或含二进制控制字符。", "请核对文件编码，查看大小用 stat。"],
    READ_PAGE: ["分页位置超出范围或截断字符、换行。", "从首页开始，续读直接传上一页的 nextOffset，不再传 startLine。"],
    READ_CHANGED: ["文件或目录已变化。", "请等写入完成后从首页读取。"],
    READ_CANCELLED: ["读取已取消。", "需要时重新请求。"],
    READ_BUSY: ["轻量读取正忙。", "稍后再读。"],
    READ_TIMEOUT: ["本次读取超过 5 秒。", "请检查本地文件是否就绪。"],
} as const;

export class ReadFault extends Error {
    constructor(readonly code: keyof typeof faults) {
        super(faults[code][0]);
    }
    static from(error: unknown) {
        const system = (error as NodeJS.ErrnoException | null)?.code;
        const code = error instanceof ReadFault ? error.code
            : system === "ENOENT" ? "READ_NOT_FOUND"
            : system === "EACCES" || system === "EPERM" ? "READ_PROTECTED" : "READ_IO";
        const [message, hint] = faults[code];
        return { code, message, hint, retryable: code === "READ_TIMEOUT" || code === "READ_BUSY" };
    }
}

function invalidName(name: string): boolean {
    return /[. ]$|[\x00-\x1f\x7f:*?"<>|]/u.test(name) || device.test(name) || Buffer.from(name).toString() !== name;
}

function partsOf(input: string): string[] {
    const invalidRoot = process.platform === "win32" ? !/^[a-z]:[/\\]/i.test(input)
        : !input.startsWith("/") || input.startsWith("//") || input.includes("\\") || /^\/(?:dev|proc|sys)(?:\/|$)/.test(input);
    if (invalidRoot || Buffer.byteLength(input) > 4096) throw new ReadFault("READ_PATH");
    if (process.platform === "win32") {
        const system = process.env.SystemRoot ?? process.env.WINDIR ?? "";
        if (!/^[a-z]:[/\\]/i.test(system) || input[0].toUpperCase() !== system[0].toUpperCase()) throw new ReadFault("READ_PATH");
    }
    const parts = input.slice(path.parse(input).root.length).split(/[/\\]/).filter(Boolean);
    if (parts.some(invalidName)) throw new ReadFault("READ_PATH");
    if (parts.some(name => privateName.test(name))) throw new ReadFault("READ_PROTECTED");
    return parts;
}

async function checkedStat(input: string): Promise<BigIntStats> {
    const info = await lstat(input, { bigint: true });
    if (!info.isDirectory() && !info.isFile()) throw new ReadFault("READ_PROTECTED");
    return info;
}

export function checkCancelled(signal?: AbortSignal) {
    if (signal?.aborted) throw new ReadFault("READ_CANCELLED");
}

export async function checkedPath(input: string, signal?: AbortSignal): Promise<string> {
    const parts = partsOf(input);
    let current = path.parse(input).root;
    for (const part of parts) {
        checkCancelled(signal);
        current = path.join(current, part);
        await checkedStat(current);
    }
    checkCancelled(signal);
    if (/[/\\]$/.test(input) && (await checkedStat(current)).isFile()) throw new ReadFault("READ_PATH");
    const actual = await realpath(current);
    partsOf(actual);
    return actual;
}

function sameObject(left: BigIntStats, right: BigIntStats) {
    return left.dev === right.dev && left.ino === right.ino && left.size === right.size && left.mtimeNs === right.mtimeNs;
}

export async function fileBytes(actual: string, signal?: AbortSignal): Promise<Buffer> {
    checkCancelled(signal);
    if (!(await checkedStat(actual)).isFile()) throw new ReadFault("READ_KIND");
    const flags = process.platform === "win32" ? constants.O_RDONLY
        : constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
    checkCancelled(signal);
    const handle = await open(actual, flags);
    try {
        const before = await handle.stat({ bigint: true });
        if (!before.isFile() || before.nlink !== 1n) throw new ReadFault("READ_PROTECTED");
        if (before.size > BigInt(fileLimit)) throw new ReadFault("READ_TOO_LARGE");
        if (await realpath(actual) !== actual || !sameObject(before, await checkedStat(actual))) throw new ReadFault("READ_CHANGED");
        const bytes = Buffer.alloc(Number(before.size) + 1);
        let offset = 0;
        while (offset < bytes.length) {
            checkCancelled(signal);
            const { bytesRead } = await handle.read(bytes, offset, Math.min(65536, bytes.length - offset), offset);
            if (!bytesRead) break;
            offset += bytesRead;
        }
        if (offset !== Number(before.size) || !sameObject(before, await handle.stat({ bigint: true }))) throw new ReadFault("READ_CHANGED");
        checkCancelled(signal);
        return bytes.subarray(0, offset);
    } finally {
        await handle.close();
    }
}

export async function statEntry(actual: string) {
    const info = await checkedStat(actual);
    if (info.isFile() && info.nlink !== 1n) throw new ReadFault("READ_PROTECTED");
    return {
        type: info.isDirectory() ? "directory" : "file",
        sizeBytes: info.isDirectory() ? null : Number(info.size),
        modifiedAtMs: Number(info.mtimeMs),
    };
}

export async function listEntries(actual: string, signal?: AbortSignal) {
    const before = await checkedStat(actual);
    checkCancelled(signal);
    if (!before.isDirectory()) throw new ReadFault("READ_KIND");
    const entries: { name: string; type: string }[] = [];
    let omitted = false;
    let scanned = 0;
    for await (const entry of await opendir(actual)) {
        checkCancelled(signal);
        if (++scanned > 8192) throw new ReadFault("READ_TOO_MANY");
        const name = entry.name;
        if (invalidName(name) || privateName.test(name) || (!entry.isDirectory() && !entry.isFile())) {
            omitted = true;
            continue;
        }
        entries.push({ name, type: entry.isDirectory() ? "directory" : "file" });
    }
    if (!sameObject(before, await checkedStat(actual)) || await realpath(actual) !== actual) throw new ReadFault("READ_CHANGED");
    checkCancelled(signal);
    entries.sort((left, right) => Buffer.compare(Buffer.from(left.name), Buffer.from(right.name)));
    return { entries, omitted };
}
