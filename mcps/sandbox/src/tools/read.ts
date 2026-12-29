import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { createHash, type Hash } from "node:crypto";
import { isUtf8 } from "node:buffer";
import { z } from "zod";
import { trackColdWorkerCall } from "../cold-worker-mode.js";
import { buildBusinessToolError, ensureModelVisibleToolResult, touchActivity } from "../lifecycle.js";
import { checkCancelled, checkedPath, fileBytes, listEntries, statEntry, ReadFault } from "./read-local.js";

const pageBytes = 8192;
const shape = {
    action: z.enum(["text", "stat", "list"]).optional().describe("text 读取 UTF-8 文本（默认），stat 查类型、大小和修改时间，list 只列一层。"),
    path: z.string().describe("本机绝对路径。普通文件或目录，不接受链接、设备、网络路径或受保护的名称。"),
    startLine: z.number().int().positive().optional().describe("text 从第几行开始，首行是 1。与 offset 二选一。"),
    offset: z.number().int().nonnegative().optional().describe("原样传回上页 nextOffset。text 为原文件字节位置，list 为项位置，从 0 起。"),
    limit: z.number().int().min(1).max(300).optional().describe("每页最多几行或几项，默认 100。stat 不分页。"),
    ifVersion: z.string().optional().describe("续读时带回上页 version，文件内容或目录清单若有变化会提醒从头读取。"),
    ownerId: z.string().optional().describe("当前对话的稳定标识。"),
};
const schema = z.object(shape).strict();
const invalidInput = Object.freeze({ path: "" });
const inputSchema = Object.assign(schema.catch(() => invalidInput), { shape });
type Query = z.infer<typeof schema>;

function verifyVersion(query: Query, hash: Hash): string {
    const version = hash.digest("hex").slice(0, 16);
    if (query.ifVersion !== undefined && version !== query.ifVersion) throw new ReadFault("READ_CHANGED");
    return version;
}

function lineEnd(bytes: Buffer, index: number): boolean {
    return bytes[index] === 10 || (bytes[index] === 13 && bytes[index + 1] !== 10);
}

function invalidBoundary(bytes: Buffer, index: number): boolean {
    return (bytes[index] & 0xc0) === 0x80 || (bytes[index - 1] === 13 && bytes[index] === 10);
}

function success(text: string, meta: Record<string, unknown>) {
    return ensureModelVisibleToolResult({
        content: [{ type: "text" as const, text }],
        structuredContent: { ok: true, ...meta },
    });
}

function textPage(query: Query, bytes: Buffer) {
    const version = verifyVersion(query, createHash("sha256").update(bytes));
    if (!isUtf8(bytes) || /[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(bytes.toString("latin1"))) throw new ReadFault("READ_ENCODING");
    const first = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? 3 : 0;
    let start = query.offset || first;
    if (start < first || start > bytes.length || invalidBoundary(bytes, start)) throw new ReadFault("READ_PAGE");
    let line = 1;
    if (query.startLine !== undefined) {
        while (line < query.startLine && start < bytes.length) {
            if (lineEnd(bytes, start)) line++;
            start++;
        }
        if (line !== query.startLine || (line > 1 && start === bytes.length)) throw new ReadFault("READ_PAGE");
    } else {
        for (let index = first; index < start; index++) if (lineEnd(bytes, index)) line++;
    }
    let stop = Math.min(bytes.length, start + pageBytes);
    while (invalidBoundary(bytes, stop)) stop--;
    let breaks = 0;
    for (let index = start; index < stop; index++) {
        if (lineEnd(bytes, index) && ++breaks === (query.limit ?? 100)) {
            stop = index + 1;
            break;
        }
    }
    const content = bytes.toString("utf8", start, stop);
    const hasMore = stop < bytes.length;
    const continuedLine = start > first && !lineEnd(bytes, start - 1);
    const suffix = hasMore ? "，续读 offset=" + stop + "，ifVersion=" + version : "";
    const title = content ? "第 " + line + " 行" + (continuedLine ? "（续）" : "") + "起" + suffix : "没有更多文本";
    return success(title + "\n" + content, {
        action: "text", version, content, sizeBytes: bytes.length, startLine: line, offset: start, continuedLine,
        hasMore, nextOffset: hasMore ? stop : null,
    });
}

async function listPage(query: Query, actual: string, signal?: AbortSignal) {
    const { entries, omitted } = await listEntries(actual, signal);
    const hash = createHash("sha256");
    for (const entry of entries) hash.update(entry.type + "\0" + entry.name + "\0");
    const version = verifyVersion(query, hash);
    const start = query.offset ?? 0;
    if (start > entries.length) throw new ReadFault("READ_PAGE");
    const items = [];
    const lines = [];
    let used = 0;
    for (const item of entries.slice(start, start + (query.limit ?? 100))) {
        const row = (item.type === "directory" ? "\n目录  " : "\n文件  ") + item.name;
        used += Buffer.byteLength(row);
        if (used > pageBytes) {
            if (items.length === 0) throw new ReadFault("READ_PAGE");
            break;
        }
        lines.push(row);
        items.push(item);
    }
    const stop = start + items.length;
    const hasMore = stop < entries.length;
    let title = "本页 " + items.length + " 项，共 " + entries.length + " 项";
    if (omitted) title += "（已略过受保护或特殊项）";
    if (hasMore) title += "，续读 offset=" + stop + "，ifVersion=" + version;
    return success(title + lines.join(""), {
        action: "list", version, items, total: entries.length, offset: start, omitted,
        hasMore, nextOffset: hasMore ? stop : null,
    });
}

async function read(query: Query, signal?: AbortSignal) {
    const actual = await checkedPath(query.path, signal);
    checkCancelled(signal);
    if (query.action === "list") return listPage(query, actual, signal);
    if (query.action === "stat") {
        const entry = await statEntry(actual);
        const label = entry.type === "file" ? "文件，" + entry.sizeBytes + " 字节" : "目录";
        return success(label + "，修改时间（Unix 毫秒）" + entry.modifiedAtMs, { action: "stat", ...entry });
    }
    return textPage(query, await fileBytes(actual, signal));
}

let active = 0;

export async function handleReadCall(raw: unknown, signal?: AbortSignal) {
    touchActivity();
    const input = raw === invalidInput ? undefined : schema.safeParse(raw).data;
    if (!input || (input.startLine !== undefined && (input.offset !== undefined || (input.action ?? "text") !== "text"))
        || (input.action === "stat" && (input.offset !== undefined || input.limit !== undefined || input.ifVersion !== undefined))) {
        return ensureModelVisibleToolResult(buildBusinessToolError({
            code: "INVALID_PARAMS", message: "读取参数不正确。", hint: "text 用 startLine 或 offset，list 用 offset，limit 为 1–300；stat 不分页。",
        }));
    }
    let timer: NodeJS.Timeout | undefined;
    try {
        checkCancelled(signal);
        if (active >= 4) throw new ReadFault("READ_BUSY");
        const deadline = new AbortController();
        const combined = signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal;
        active++;
        const running = read(input, combined).finally(() => { active--; });
        const timeout = new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
                deadline.abort();
                reject(new ReadFault("READ_TIMEOUT"));
            }, 5000);
        });
        const result = await Promise.race([running, timeout]);
        checkCancelled(signal);
        return result;
    } catch (error) {
        return ensureModelVisibleToolResult(buildBusinessToolError(ReadFault.from(error)));
    } finally {
        clearTimeout(timer);
    }
}

export function registerRead(server: McpServer): void {
    const handler = trackColdWorkerCall((input: unknown, extra: { signal?: AbortSignal }) => handleReadCall(input, extra.signal));
    server.registerTool("sandbox_read", {
        description: "直接读本机小文件、看大小和目录，无需启动命令行。text 支持 2 MiB 以内 UTF-8，content 保留原换行并去掉开头 BOM。每页最多约 8 KiB，hasMore 为真时用 offset=nextOffset 续读，长行也能接上。list 按 UTF-8 文件名排序，最多扫描 8192 项。Windows 独立 Node 版仅支持系统盘，请选已下载的本地文件。",
        inputSchema,
        annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    }, handler);
}
