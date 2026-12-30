import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { z } from "zod";

export const allowedLocalImagesSchema = z.array(z.string().min(1).max(4096)).max(32).optional()
    .describe("仅用于直接截图本地 .md/.markdown。列出已获准展示的具体图片，最多 32 个。填写相对文档的文件名、本地绝对路径或 file:/// 地址；不自动授权目录或文档列出的其他文件。非空时不加载远程图片。");

export const markdownImagesUsage = "仅本地 Markdown 单文档截图：显式列出获准的图片文件（相对于文档、绝对路径或 file:///，最多 32 个）。默认不读取本地配图；非空时禁用远程图。不要照抄陌生文档里的路径。";

export const imageFormats = new Map([
    [".jpg", "jpeg"], [".jpeg", "jpeg"], [".png", "png"], [".gif", "gif"], [".webp", "webp"], [".svg", "svg"],
]);

function localPath(value: string): string | undefined {
    if (!path.isAbsolute(value) || /^[\\/]{2}/.test(value) || /[\x00-\x1f*?]/.test(value)) return;
    if (process.platform === "win32") {
        if (!/^[a-z]:[\\/]/i.test(value)) return;
        const parts = value.slice(3).split(/[\\/]/);
        if (parts.some(part => /[:<>"|]|[ .]$/.test(part) || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))) return;
    }
    return path.normalize(value);
}

function fromFileUrl(url: URL): string | undefined {
    if (url.protocol !== "file:" || url.host || url.pathname.startsWith("//")) return;
    return localPath(fileURLToPath(url));
}

export function markdownDocumentPath(url: string): string | undefined {
    if (!/^file:\/\//i.test(url)) return;
    try {
        const file = fromFileUrl(new URL(url));
        return file && /\.(?:md|markdown)$/i.test(file) ? file : undefined;
    } catch {
        return;
    }
}

export function resolveImagePath(documentPath: string, source: string, fromDocument = false): string | undefined {
    if (!source || /[\\/]$/.test(source) || source.length > 4096 || /[\x00-\x1f]/.test(source) || /^[\\/]{2}/.test(source)) return;
    try {
        if (/^file:/i.test(source)) {
            if (!/^file:\/\/\/(?!\/)/i.test(source)) return;
            return fromFileUrl(new URL(source));
        }
        if (process.platform === "win32" && /^[a-z]:[\\/]/i.test(source)) {
            return fromDocument ? fromFileUrl(new URL("file:///" + source.replaceAll("\\", "/"))) : localPath(source);
        }
        if (/^[a-z][a-z0-9+.-]*:/i.test(source) || (process.platform === "win32" && /^[\\/]/.test(source))) return;
        if (fromDocument) return fromFileUrl(new URL(source, pathToFileURL(documentPath)));
        return localPath(path.resolve(path.dirname(documentPath), source));
    } catch {
        return;
    }
}

export function selectedImagePaths(documentPath: string, selected: readonly string[]): string[] | undefined {
    if (selected.length > 32) return;
    const files: string[] = [];
    for (const name of selected) {
        const file = resolveImagePath(documentPath, name);
        if (!file || !imageFormats.has(path.extname(file).toLowerCase())) return;
        files.push(file);
    }
    return files;
}

export function checkMarkdownImagesInput(input: {
    url?: string;
    allowedLocalImages?: string[];
    sessionId?: string;
    page?: number;
    pages?: string;
    diff?: string;
}) {
    if (!input.allowedLocalImages?.length) return;
    const documentPath = markdownDocumentPath(input.url ?? "");
    if (documentPath && !input.sessionId && !input.diff && !input.page && !input.pages
        && selectedImagePaths(documentPath, input.allowedLocalImages)) return;
    const message = "allowedLocalImages 仅适用于直接截图本地 .md 或 .markdown。请逐个指定 PNG、JPEG、GIF、WebP 或 SVG 文件，不要填目录、通配符、网络地址或同时传入 sessionId、diff、page、pages。";
    return new MarkdownPreviewError("MARKDOWN_IMAGES_INVALID", message).result(false);
}

export class MarkdownPreviewError extends Error {
    constructor(readonly code: string, message: string) { super(message); }

    result(executionStarted = true) {
        return {
            content: [{ type: "text" as const, text: "**本次未截图。** " + this.message }],
            structuredContent: {
                ok: false, error: { code: this.code, message: this.message, retryable: false },
                status: "needs_input", executionStarted, imageCount: 0,
            },
        };
    }
}
