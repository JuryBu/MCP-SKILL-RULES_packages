import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import path from "node:path";
import { imageFormats, MarkdownPreviewError, resolveImagePath, selectedImagePaths } from "./markdown-preview-input.js";
import { DEFAULT_MAX_MARKDOWN_INPUT_BYTES, renderMarkdownOffline, type MarkdownImageResolution } from "./markdown-renderer.js";
import { getSharp } from "./sharp-runtime.js";
import { throwIfRequestExpired } from "./request-context.js";

const FILE_LIMIT = 4 * 1024 * 1024;
const TOTAL_LIMIT = 12 * 1024 * 1024;
const MAX_DIMENSION = 8192;
const PIXEL_LIMIT = 16_000_000;
const TOTAL_PIXELS = 32_000_000;
const reasons = {
    denied: "未授权",
    restricted: "访问受限或不是普通文件",
    missing: "文件不存在",
    invalid: "图片损坏或格式不符",
    budget: "超过图片大小、数量或像素限制",
    remote: "授权本地图时不加载远程图",
};
type Reason = keyof typeof reasons;
type Asset = { dataUri: string; bytes: number; pixels: number };

class PreviewIssue extends Error {
    constructor(readonly reason: Reason) { super(reasons[reason]); }
}

async function checkParents(file: string): Promise<void> {
    let parent = path.parse(file).root;
    for (const part of path.dirname(file).slice(parent.length).split(path.sep).filter(Boolean)) {
        parent = path.join(parent, part);
        const directory = await lstat(parent);
        if (!directory.isDirectory() || directory.isSymbolicLink()) throw new PreviewIssue("restricted");
    }
}

async function boundedRead(file: string, limit: number, image: boolean): Promise<Buffer> {
    if (image) await checkParents(file);
    const entry = await lstat(file, { bigint: true });
    if (!entry.isFile() || (image && entry.nlink !== 1n)) throw new PreviewIssue("restricted");
    if (entry.size > limit) throw new PreviewIssue("budget");
    const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
        const current = await handle.stat({ bigint: true });
        if (!current.isFile() || current.dev !== entry.dev || current.ino !== entry.ino ||
            current.size !== entry.size || (image && current.nlink !== 1n)) throw new PreviewIssue("restricted");
        const bytes = Buffer.alloc(Number(current.size));
        let offset = 0;
        while (offset < bytes.length) {
            throwIfRequestExpired();
            const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
            if (!bytesRead) throw new PreviewIssue("invalid");
            offset += bytesRead;
        }
        const end = await handle.stat({ bigint: true });
        if (end.size !== current.size || end.mtimeNs !== current.mtimeNs) throw new PreviewIssue("invalid");
        return bytes;
    } finally {
        await handle.close();
    }
}

async function readImage(file: string, available: number, pixelBudget: number): Promise<Asset | Reason> {
    let bytes: Buffer;
    try {
        bytes = await boundedRead(file, Math.min(FILE_LIMIT, available), true);
    } catch (error) {
        throwIfRequestExpired();
        if (error instanceof PreviewIssue) return error.reason;
        return (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "restricted";
    }
    const format = imageFormats.get(path.extname(file).toLowerCase());
    const sharp = await getSharp();
    try {
        const image = sharp(bytes, { limitInputPixels: PIXEL_LIMIT, failOn: "error" });
        const metadata = await image.metadata();
        if (!format || format !== metadata.format || !metadata.width || !metadata.height) return "invalid";
        const pixels = metadata.width * metadata.height * (metadata.pages ?? 1);
        if (Math.max(metadata.width, metadata.height) > MAX_DIMENSION || pixels > PIXEL_LIMIT || pixels > pixelBudget) return "budget";
        if (format !== "svg") await image.resize(1, 1, { fit: "inside" }).raw().toBuffer();
        const mime = format === "svg" ? "svg+xml" : format;
        return { bytes: bytes.length, pixels, dataUri: "data:image/" + mime + ";base64," + bytes.toString("base64") };
    } catch (error) {
        return error instanceof Error && /pixel limit/i.test(error.message) ? "budget" : "invalid";
    }
}

export async function prepareMarkdownPreview(file: string, allowedLocalImages: readonly string[] = []) {
    const allowed = selectedImagePaths(file, allowedLocalImages);
    if (!allowed) throw new MarkdownPreviewError("MARKDOWN_IMAGES_INVALID", "请只列出要显示的本地静态图片文件。");
    let markdown: string;
    try {
        markdown = (await boundedRead(file, DEFAULT_MAX_MARKDOWN_INPUT_BYTES, false)).toString("utf8");
    } catch (error) {
        throwIfRequestExpired();
        if (error instanceof PreviewIssue && error.reason === "budget") throw new MarkdownPreviewError("MARKDOWN_TOO_LARGE", "Markdown 文档超过 4 MiB，请分段预览。");
        throw new MarkdownPreviewError("MARKDOWN_UNREADABLE", "无法读取 Markdown 文档，请检查文件是否存在、可读且为普通文件。");
    }

    const assets = new Map<string, Asset | Reason>();
    const counts = new Map<Reason, number>();
    let availableBytes = TOTAL_LIMIT;
    let availablePixels = TOTAL_PIXELS;
    function block(reason: Reason): MarkdownImageResolution {
        counts.set(reason, (counts.get(reason) ?? 0) + 1);
        return { kind: "blocked", reasonCode: reason };
    }
    const result = await renderMarkdownOffline(markdown, {
        allowRemoteImages: allowed.length === 0,
        async resolveImage({ rawSrc, index }) {
            throwIfRequestExpired();
            if (index >= 256) return block("budget");
            if (/^data:image\//i.test(rawSrc)) return { kind: "keep", src: rawSrc };
            if (/^https?:\/\//i.test(rawSrc)) {
                return allowed.length ? block("remote") : { kind: "keep", src: rawSrc };
            }
            if (!allowed.length) return block("denied");
            const requested = resolveImagePath(file, rawSrc, true);
            const chosen = requested && allowed.find(candidate => path.relative(requested, candidate) === "");
            if (!chosen) return block("denied");
            let asset = assets.get(chosen);
            if (!asset) {
                asset = await readImage(chosen, availableBytes, availablePixels);
                assets.set(chosen, asset);
            }
            if (typeof asset === "string") return block(asset);
            if (asset.bytes > availableBytes || asset.pixels > availablePixels) return block("budget");
            availableBytes -= asset.bytes;
            availablePixels -= asset.pixels;
            return { kind: "inline", dataUri: asset.dataUri };
        },
    }).catch((error: unknown) => {
        throwIfRequestExpired();
        if (error instanceof Error && error.message.startsWith("Markdown document nesting depth")) {
            throw new MarkdownPreviewError("MARKDOWN_TOO_DEEP", "Markdown 文档嵌套过深，请减少嵌套或分段预览。");
        }
        throw error;
    });
    throwIfRequestExpired();
    const other = result.stats.blockedImages - [...counts.values()].reduce((sum, count) => sum + count, 0);
    if (other > 0) counts.set("invalid", (counts.get("invalid") ?? 0) + other);
    const messages = [...counts].map(([reason, count]) => reasons[reason] + " " + count + " 张");
    if (counts.has("denied")) messages.push("请在 web_fetch_screenshot 的 allowedLocalImages 中逐个指定获准的图片，或在文档内嵌图片");
    return {
        html: result.htmlDocument,
        warning: messages.length ? "部分插图未显示：" + messages.join("；") + "。" : "",
    };
}
