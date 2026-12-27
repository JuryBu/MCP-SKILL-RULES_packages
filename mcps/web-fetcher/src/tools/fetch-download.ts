import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { browserManager } from "../browser.js";
import { touchActivity } from "../lifecycle.js";
import { appendTiming, DOWNLOADS_DIR } from "../constants.js";
import { saveTempFile, generateCacheKey } from "../temp-store.js";
import {
    buildCookieHeaderForUrl,
    downloadBilibiliVideo,
    inferRefererForUrl,
    isBilibiliVideoUrl,
    MediaDownloadError,
    parseSafeHttpUrl,
    sanitizeFilename,
    sanitizeRefererForHop,
    sanitizeUrlForError,
    streamDownloadToFile,
} from "../media-download.js";
import fs from "fs";
import fsp from "fs/promises";
import path from "path";

const FALLBACK_BUFFER_MAX_BYTES = 64 * 1024 * 1024; // 代理整包回退上限 64 MiB，防止堆内存 OOM

const FetchDownloadInputSchema = z.object({
    url: z
        .string()
        .refine(s => /^(https?|file):\/\//i.test(s), "请提供有效的 URL（支持 http/https/file 协议）")
        .describe("要下载的文件 URL 或 B 站视频页 URL（bilibili.com/video/BV...、b23.tv）"),
    savePath: z
        .string()
        .optional()
        .describe("可选，保存到指定路径。不指定则保存到临时目录"),
    timeout: z
        .number()
        .int()
        .min(1000)
        .max(120000)
        .optional()
        .describe("超时毫秒数，普通下载默认 30000，视频下载默认 90000"),
    referer: z
        .string()
        .optional()
        .describe("可选，自定义 HTTP Referer；未提供时对 B 站、知乎、小红书、抖音等防盗链域名自动补全"),
    quality: z
        .enum(["best", "1080p", "720p", "480p", "360p", "audio"])
        .optional()
        .describe("可选，视频页下载清晰度偏好（best/1080p/720p/480p/360p/audio），默认 best；仅视频页 URL 生效"),
    page: z
        .number()
        .int()
        .min(1)
        .optional()
        .describe("可选，多 P 视频的分 P 编号（从 1 开始），仅 B 站多 P 视频生效"),
});

type FetchDownloadInput = z.infer<typeof FetchDownloadInputSchema>;

function sanitizeErrorText(raw: string): string {
    return raw
        .replace(/https?:\/\/[^\s"'<>]+/gi, (m) => sanitizeUrlForError(m))
        .replace(/\r?\n[\s\S]*$/, "")
        .slice(0, 240);
}

function resolveLocalFileUrl(fileUrl: string): string {
    try {
        return fileURLToPath(fileUrl);
    } catch {
        return decodeURIComponent(fileUrl.replace(/^file:\/\/\/?/, ""));
    }
}

function formatDownloadBusinessError(
    err: MediaDownloadError | { code: string; category: string; message: string; hint: string; retryable: boolean },
    startTime: number,
) {
    const safeMessage = sanitizeErrorText(err.message);
    const text = [
        `下载未完成（${err.code}）`,
        `- 原因：${safeMessage}`,
        `- 分类：${err.category}｜可重试：${err.retryable ? "是" : "否"}`,
        `- 建议：${err.hint}`,
    ].join("\n");
    return appendTiming({
        content: [{ type: "text" as const, text }],
        structuredContent: {
            ok: false,
            error: {
                code: err.code,
                category: err.category,
                message: safeMessage,
                retryable: err.retryable,
                hint: err.hint,
            },
        },
    }, startTime);
}

export function registerFetchDownload(server: McpServer): void {
    server.registerTool(
        "web_download",
        {
            title: "下载文件",
            description: `通过浏览器下载文件或视频（自动携带已登录 Cookie 与防盗链 Referer，原生流式落盘防大文件占内存）。
适用于下载需要登录态的文件（如知乎导出、Google Drive、防盗链图片/附件）以及 B 站视频页（自动解析当前账号有权播放的 DASH 音视频流并在本机有 ffmpeg 时无损封装为完整 .mp4）。
也支持 file:// 协议复制本地文件。

参数:
  - url (string, 必须): 要下载的文件 URL 或 B 站视频页 URL（支持 http/https/file 协议）
  - savePath (string, 可选): 保存到指定路径。不指定则保存到临时目录
  - timeout (number, 可选): 超时毫秒数，普通下载默认 30000，视频下载默认 90000
  - referer (string, 可选): 自定义 HTTP Referer，未传时自动补全常见防盗链域名
  - quality (string, 可选): 视频清晰度偏好 best/1080p/720p/480p/360p/audio（仅视频页生效，默认 best）
  - page (number, 可选): 多 P 视频分 P 编号（默认 1，仅 B 站视频页生效）

返回: 文件路径 + 大小 + 耗时（视频另含清晰度、分辨率、音画合流与可用清晰度列表）`,
            inputSchema: {
                url: FetchDownloadInputSchema.shape.url,
                savePath: FetchDownloadInputSchema.shape.savePath,
                timeout: FetchDownloadInputSchema.shape.timeout,
                referer: FetchDownloadInputSchema.shape.referer,
                quality: FetchDownloadInputSchema.shape.quality,
                page: FetchDownloadInputSchema.shape.page,
            },
            annotations: {
                readOnlyHint: false,
                destructiveHint: false,
                idempotentHint: true,
                openWorldHint: true,
            },
        },
        async (params: FetchDownloadInput) => {
            touchActivity();
            const startTime = Date.now();

            try {
                // 1. file:// 协议：直接流式复制文件，避免整包读入内存
                if (/^file:\/\//i.test(params.url)) {
                    const srcPath = path.resolve(resolveLocalFileUrl(params.url));
                    if (!fs.existsSync(srcPath)) {
                        return formatDownloadBusinessError({
                            code: "FILE_NOT_FOUND",
                            category: "not_found",
                            message: `本地源文件不存在: ${path.basename(srcPath)}`,
                            hint: "请确认本地文件路径拼写无误。",
                            retryable: false,
                        }, startTime);
                    }

                    const st = await fsp.stat(srcPath);
                    if (!st.isFile()) {
                        return formatDownloadBusinessError({
                            code: "NOT_A_FILE",
                            category: "validation",
                            message: "目标路径不是普通文件（可能是目录或特殊文件）",
                            hint: "web_download 的 file:// 协议仅支持复制普通文件。",
                            retryable: false,
                        }, startTime);
                    }

                    const ext = path.extname(srcPath);
                    const basename = path.basename(srcPath);
                    let finalPath: string;

                    if (params.savePath) {
                        finalPath = path.resolve(params.savePath);
                        const isSamePath = process.platform === "win32"
                            ? finalPath.toLowerCase() === srcPath.toLowerCase()
                            : finalPath === srcPath;
                        if (isSamePath) {
                            return formatDownloadBusinessError({
                                code: "SAME_SOURCE_AND_DEST",
                                category: "validation",
                                message: "源路径与保存路径指向同一文件，已阻止自覆盖",
                                hint: "请指定不同的 savePath。",
                                retryable: false,
                            }, startTime);
                        }
                        await fsp.mkdir(path.dirname(finalPath), { recursive: true });
                        await fsp.copyFile(srcPath, finalPath);
                    } else {
                        await fsp.mkdir(DOWNLOADS_DIR, { recursive: true });
                        const cacheKey = generateCacheKey(srcPath, "download");
                        finalPath = path.join(DOWNLOADS_DIR, `${cacheKey}${ext}`);
                        await fsp.copyFile(srcPath, finalPath);
                    }

                    const sizeStr = formatSize(st.size);
                    return appendTiming({
                        content: [{
                            type: "text" as const,
                            text: `✅ 文件复制完成\n文件名: ${basename}\n大小: ${sizeStr}\n路径: ${finalPath}`,
                        }],
                        structuredContent: { ok: true, filename: basename, bytes: st.size, path: finalPath },
                    }, startTime);
                }

                // 提前校验 HTTP(S) 与禁内嵌帐密
                const initialDownloadUrl = parseSafeHttpUrl(params.url, undefined, "INVALID_URL");
                let downloadUrl = initialDownloadUrl.href;

                // 2. B 站视频页直下：读取已登录账号合法流并流式下载 + ffmpeg 无损合流
                const wantsHtml = Boolean(params.savePath && /\.html?$/i.test(params.savePath));
                if (!wantsHtml && isBilibiliVideoUrl(downloadUrl)) {
                    try {
                        const result = await downloadBilibiliVideo({
                            url: downloadUrl,
                            savePath: params.savePath,
                            quality: params.quality,
                            page: params.page,
                            timeoutMs: params.timeout ?? 90_000,
                        });
                        const lines = [
                            `✅ B 站视频下载完成`,
                            `标题: ${result.title}${result.partTitle && result.totalPages > 1 ? ` (P${result.pageNumber}/${result.totalPages}: ${result.partTitle})` : ""}`,
                            `BV 号: ${result.bvid}`,
                            `清晰度: ${result.qualityLabel}${result.resolution ? ` (${result.resolution})` : ""}`,
                            result.durationSec ? `时长: ${result.durationSec}s` : "",
                            `音画合流: ${result.audioOnly ? "仅音频" : result.mergedWithFfmpeg ? "已通过 ffmpeg 无损封装 MP4" : "单流/分轨输出"}`,
                            `大小: ${formatSize(result.totalBytes)}`,
                            `路径: ${result.outputPaths.join(" ; ")}`,
                            result.availableQualities.length ? `账号可选清晰度: ${result.availableQualities.join(" / ")}` : "",
                            result.note ? `说明: ${result.note}` : "",
                        ].filter(Boolean);
                        return appendTiming({
                            content: [{ type: "text" as const, text: lines.join("\n") }],
                            structuredContent: { ok: true, bilibili: result },
                        }, startTime);
                    } catch (biliErr) {
                        // b23.tv 短链落地页并非视频页时，若其为合法 HTTP(S) 链接则交由后续普通下载或直接返回清晰错误
                        if (biliErr instanceof MediaDownloadError && biliErr.code === "BILIBILI_NOT_VIDEO_LINK"
                            && typeof biliErr.detail?.resolvedUrl === "string") {
                            downloadUrl = parseSafeHttpUrl(biliErr.detail.resolvedUrl, undefined, "INVALID_REDIRECT").href;
                        } else {
                            throw biliErr;
                        }
                    }
                }

                // 3. 普通 HTTP(S) 下载：每跳独立按 URL 匹配 Cookie + 防盗链 Referer，优先原生流式落盘
                const context = await browserManager.getContext();
                const timeout = params.timeout ?? 30000;
                const deadline = startTime + timeout;
                const targetParsed = parseSafeHttpUrl(downloadUrl, undefined, "INVALID_URL");
                if (targetParsed.origin === initialDownloadUrl.origin) {
                    await browserManager.prepareAuthForUrl(context, downloadUrl);
                }
                const referer = inferRefererForUrl(downloadUrl, params.referer);

                const guessedFromUrl = sanitizeFilename(path.basename(targetParsed.pathname) || "download");
                const tempWorkName = `${generateCacheKey(downloadUrl, "stream")}-${process.pid}-${randomUUID().slice(0, 8)}${path.extname(guessedFromUrl) || ".tmp"}`;
                const provisionalDest = params.savePath
                    ? path.resolve(params.savePath)
                    : path.join(DOWNLOADS_DIR, tempWorkName);

                let streamRes;
                try {
                    streamRes = await streamDownloadToFile({
                        url: downloadUrl,
                        destPath: provisionalDest,
                        referer,
                        resolveCookieHeader: (hopUrl) => buildCookieHeaderForUrl(context, hopUrl),
                        timeoutMs: Math.max(1000, deadline - Date.now()),
                    });
                } catch (streamErr) {
                    // 仅对网络直连异常（例如系统代理环境）且尚有剩余预算时回退 Playwright context.request；绝不对磁盘/4xx/超限/参数错误重发
                    const canFallbackToBrowserRequest = streamErr instanceof MediaDownloadError
                        && streamErr.category === "network"
                        && (streamErr.code === "CONNECT_TIMEOUT" || streamErr.code === "NETWORK_ERROR");
                    const remainingBudget = deadline - Date.now();
                    if (!canFallbackToBrowserRequest || remainingBudget < 1500) {
                        if (streamErr instanceof MediaDownloadError) {
                            return formatDownloadBusinessError(streamErr, startTime);
                        }
                        throw streamErr;
                    }

                    const safeRef = sanitizeRefererForHop(referer, targetParsed);
                    // 代理回退前先 HEAD 预检体积与跨站跳转，避免 Playwright APIResponse 先把超大文件整包读入堆内存
                    const headBudget = Math.min(5000, remainingBudget);
                    try {
                        const headResp = await context.request.head(downloadUrl, {
                            timeout: headBudget,
                            maxRedirects: 0,
                            ...(safeRef ? { headers: { Referer: safeRef } } : {}),
                        });
                        try {
                            const headStatus = headResp.status();
                            if ([301, 302, 303, 307, 308].includes(headStatus)) {
                                const loc = headResp.headers()["location"];
                                if (loc) {
                                    const nextParsed = parseSafeHttpUrl(loc, downloadUrl, "INVALID_REDIRECT");
                                    if (nextParsed.origin !== targetParsed.origin) {
                                        return formatDownloadBusinessError({
                                            code: "FALLBACK_CROSS_ORIGIN_REDIRECT",
                                            category: "validation",
                                            message: `代理回退遇到跨站重定向（目标: ${sanitizeUrlForError(nextParsed.href)}），已阻止自动携带其它站点身份或 Referer`,
                                            hint: "请直接使用最终目标 URL 下载，或确保网络可走流式直连。",
                                            retryable: false,
                                        }, startTime);
                                    }
                                }
                            }
                            const headLen = Number(headResp.headers()["content-length"] || 0);
                            if (Number.isFinite(headLen) && headLen > FALLBACK_BUFFER_MAX_BYTES) {
                                return formatDownloadBusinessError({
                                    code: "FALLBACK_FILE_TOO_LARGE",
                                    category: "limit",
                                    message: `目标文件体积 (${(headLen / 1024 / 1024).toFixed(1)} MB) 超过代理回退安全上限 (64 MB)，已提前中止`,
                                    hint: "大文件需走原生流式落盘，请确认网络或代理配置支持直连。",
                                    retryable: false,
                                }, startTime);
                            }
                        } finally {
                            await headResp.dispose().catch(() => undefined);
                        }
                    } catch {
                        // 目标不支持 HEAD 或预检超时时继续受控 GET（仍强制 maxRedirects: 0 与 finally dispose）
                    }

                    const getBudget = deadline - Date.now();
                    if (getBudget < 1000) {
                        return formatDownloadBusinessError(streamErr, startTime);
                    }
                    const response = await context.request.get(downloadUrl, {
                        timeout: getBudget,
                        maxRedirects: 0,
                        ...(safeRef ? { headers: { Referer: safeRef } } : {}),
                    });
                    try {
                        const status = response.status();
                        if ([301, 302, 303, 307, 308].includes(status)) {
                            const loc = response.headers()["location"];
                            const safeNext = loc ? sanitizeUrlForError(parseSafeHttpUrl(loc, downloadUrl, "INVALID_REDIRECT").href) : "[unknown]";
                            return formatDownloadBusinessError({
                                code: "FALLBACK_REDIRECT_STOPPED",
                                category: "validation",
                                message: `代理回退遇重定向（HTTP ${status} -> ${safeNext}），已停止自动跟随以防跨站携带 Referer 或目标站私有 Cookie`,
                                hint: "请改用最终目标 URL 重新调用 web_download。",
                                retryable: false,
                            }, startTime);
                        }
                        if (!response.ok()) {
                            return formatDownloadBusinessError({
                                code: `HTTP_${status}`,
                                category: status === 401 || status === 403 ? "auth" : status === 404 ? "not_found" : "network",
                                message: `下载失败: HTTP ${status} ${response.statusText()}`,
                                hint: status === 403
                                    ? "目标拒绝访问（可能是防盗链或登录态过期），可传 referer 参数或更新登录态。"
                                    : "请检查链接有效性或稍后重试。",
                                retryable: status >= 500 || status === 429,
                            }, startTime);
                        }
                        const declaredLen = Number(response.headers()["content-length"] || 0);
                        if (Number.isFinite(declaredLen) && declaredLen > FALLBACK_BUFFER_MAX_BYTES) {
                            return formatDownloadBusinessError({
                                code: "FALLBACK_FILE_TOO_LARGE",
                                category: "limit",
                                message: `代理回退下载体积 (${(declaredLen / 1024 / 1024).toFixed(1)} MB) 超过内存回退安全上限 (64 MB)`,
                                hint: "大文件请使用直连网络以走流式落盘。",
                                retryable: false,
                            }, startTime);
                        }
                        const body = await response.body();
                        if (body.length > FALLBACK_BUFFER_MAX_BYTES) {
                            return formatDownloadBusinessError({
                                code: "FALLBACK_FILE_TOO_LARGE",
                                category: "limit",
                                message: `代理回退下载体积 (${(body.length / 1024 / 1024).toFixed(1)} MB) 超过内存回退安全上限 (64 MB)`,
                                hint: "大文件请使用直连网络以走流式落盘。",
                                retryable: false,
                            }, startTime);
                        }
                        const contentType = response.headers()["content-type"] || "";
                        const contentDisposition = response.headers()["content-disposition"] || "";
                        const filename = resolveFilename(downloadUrl, contentDisposition, contentType);
                        const ext = path.extname(filename) || guessExtFromContentType(contentType);

                        let finalPath: string;
                        if (params.savePath) {
                            finalPath = path.resolve(params.savePath);
                            await fsp.mkdir(path.dirname(finalPath), { recursive: true });
                            await fsp.writeFile(finalPath, body);
                        } else {
                            const cacheKey = generateCacheKey(downloadUrl, "download");
                            finalPath = saveTempFile("downloads", cacheKey, ext, body);
                        }

                        return appendTiming({
                            content: [{
                                type: "text" as const,
                                text: `✅ 下载完成\n文件名: ${filename}\n大小: ${formatSize(body.length)}\n类型: ${contentType}\n路径: ${finalPath}`,
                            }],
                            structuredContent: {
                                ok: true,
                                filename,
                                bytes: body.length,
                                contentType,
                                path: finalPath,
                            },
                        }, startTime);
                    } finally {
                        await response.dispose().catch(() => undefined);
                    }
                }

                // 流式落盘成功后的文件名规整（独立异常处理，绝不触发二次下载）
                const filename = resolveFilename(streamRes.finalUrl, streamRes.contentDisposition, streamRes.contentType);
                const ext = path.extname(filename) || guessExtFromContentType(streamRes.contentType);
                let finalPath = provisionalDest;
                if (!params.savePath) {
                    const normalizedPath = path.join(DOWNLOADS_DIR, `${generateCacheKey(downloadUrl, "download")}${ext}`);
                    if (normalizedPath !== provisionalDest) {
                        try {
                            await fsp.rename(provisionalDest, normalizedPath);
                            finalPath = normalizedPath;
                        } catch {
                            await fsp.rm(provisionalDest, { force: true }).catch(() => undefined);
                            return formatDownloadBusinessError({
                                code: "DISK_RENAME_ERROR",
                                category: "state",
                                message: "下载已完成但临时文件归档重命名失败",
                                hint: "请检查临时目录磁盘空间或目标文件占用情况后重试。",
                                retryable: true,
                            }, startTime);
                        }
                    }
                }
                return appendTiming({
                    content: [{
                        type: "text" as const,
                        text: `✅ 下载完成\n文件名: ${filename}\n大小: ${formatSize(streamRes.bytes)}\n类型: ${streamRes.contentType || "application/octet-stream"}\n路径: ${finalPath}`,
                    }],
                    structuredContent: {
                        ok: true,
                        filename,
                        bytes: streamRes.bytes,
                        contentType: streamRes.contentType,
                        path: finalPath,
                    },
                }, startTime);
            } catch (error) {
                if (error instanceof MediaDownloadError) {
                    return formatDownloadBusinessError(error, startTime);
                }
                const message = error instanceof Error ? error.message : String(error);
                return formatDownloadBusinessError({
                    code: "DOWNLOAD_FAILED",
                    category: "network",
                    message: sanitizeErrorText(message),
                    hint: "请检查目标链接、网络连接或尝试增大 timeout 参数。",
                    retryable: true,
                }, startTime);
            }
        }
    );
}

function resolveFilename(url: string, contentDisposition: string, contentType: string): string {
    let filename = "";
    const cdMatch = contentDisposition.match(/filename[*]?=(?:UTF-8''|"?)([^";\n]+)/i);
    if (cdMatch) {
        try {
            filename = decodeURIComponent(cdMatch[1].trim());
        } catch {
            filename = cdMatch[1].trim();
        }
    } else {
        try {
            const urlPath = new URL(url).pathname;
            filename = path.basename(urlPath) || "download";
        } catch {
            filename = "download";
        }
    }
    filename = sanitizeFilename(filename, "download");
    const ext = path.extname(filename) || guessExtFromContentType(contentType);
    if (!path.extname(filename)) filename += ext;
    return filename;
}

function formatSize(bytes: number): string {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function guessExtFromContentType(ct: string): string {
    const map: Record<string, string> = {
        'application/pdf': '.pdf',
        'application/zip': '.zip',
        'application/x-gzip': '.gz',
        'application/json': '.json',
        'text/html': '.html',
        'text/plain': '.txt',
        'text/csv': '.csv',
        'image/png': '.png',
        'image/jpeg': '.jpg',
        'image/gif': '.gif',
        'image/webp': '.webp',
        'audio/mpeg': '.mp3',
        'audio/mp4': '.m4a',
        'video/mp4': '.mp4',
    };
    for (const [mime, ext] of Object.entries(map)) {
        if (ct.includes(mime)) return ext;
    }
    return '.bin';
}
