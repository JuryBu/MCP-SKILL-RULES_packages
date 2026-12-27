import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import http from "node:http";
import https from "node:https";
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { BrowserContext } from "playwright";
import { browserManager } from "./browser.js";
import { DEFAULT_USER_AGENT, DOWNLOADS_DIR } from "./constants.js";
import { generateCacheKey } from "./temp-store.js";

const execFileAsync = promisify(execFile);

export type MediaQualityPreference = "best" | "1080p" | "720p" | "480p" | "360p" | "audio";

export interface StreamDownloadOptions {
    url: string;
    destPath: string;
    referer?: string;
    /** 仅同源且未降级时发送（跨站或 HTTPS->HTTP 降级时自动剥离） */
    cookieHeader?: string;
    /** 每跳按实际目标 URL 独立匹配 Cookie（遇 HTTPS->HTTP 降级时不调用） */
    resolveCookieHeader?: (hopUrl: string, initialUrl: string) => Promise<string> | string;
    userAgent?: string;
    timeoutMs?: number;
    /** 首响应头限时保护（毫秒），默认 min(timeoutMs, 12000) */
    headerTimeoutMs?: number;
    maxBytes?: number;
    maxRedirects?: number;
    signal?: AbortSignal;
}

export interface StreamDownloadResult {
    finalUrl: string;
    bytes: number;
    contentType: string;
    contentDisposition: string;
}

export interface BilibiliDownloadOptions {
    url: string;
    savePath?: string;
    quality?: MediaQualityPreference;
    page?: number;
    timeoutMs?: number;
}

export interface BilibiliDownloadResult {
    ok: true;
    bvid: string;
    title: string;
    partTitle?: string;
    pageNumber: number;
    totalPages: number;
    durationSec?: number;
    qualityLabel: string;
    resolution?: string;
    audioOnly: boolean;
    mergedWithFfmpeg: boolean;
    availableQualities: string[];
    outputPaths: string[];
    totalBytes: number;
    note?: string;
}

export class MediaDownloadError extends Error {
    constructor(
        public readonly code: string,
        public readonly category: "validation" | "auth" | "not_found" | "network" | "limit" | "state",
        message: string,
        public readonly hint: string,
        public readonly retryable = false,
        public readonly detail?: Record<string, unknown>,
    ) {
        super(message);
        this.name = "MediaDownloadError";
    }
}

export const DEFAULT_MAX_DOWNLOAD_BYTES = (() => {
    const raw = Number(process.env.WEB_FETCHER_MAX_DOWNLOAD_BYTES);
    return Number.isFinite(raw) && raw > 0 ? raw : 512 * 1024 * 1024;
})();

const REFERER_RULES: Array<{ match: RegExp; referer: string }> = [
    { match: /(?:^|\.)(?:bilivideo\.com|bilivideo\.cn|hdslb\.com|bilibili\.com|acgvideo\.com)$/i, referer: "https://www.bilibili.com/" },
    { match: /(?:^|\.)(?:zhimg\.com|zhihu\.com)$/i, referer: "https://www.zhihu.com/" },
    { match: /(?:^|\.)(?:xhscdn\.com|xiaohongshu\.com)$/i, referer: "https://www.xiaohongshu.com/" },
    { match: /(?:^|\.)(?:sinaimg\.cn|weibo\.com|weibocdn\.com)$/i, referer: "https://weibo.com/" },
    { match: /(?:^|\.)(?:douyinpic\.com|douyinvod\.com|douyin\.com|ibytedtos\.com|snssdk\.com)$/i, referer: "https://www.douyin.com/" },
    { match: /(?:^|\.)(?:qpic\.cn|qlogo\.cn|weixin\.qq\.com)$/i, referer: "https://mp.weixin.qq.com/" },
    { match: /(?:^|\.)pximg\.net$/i, referer: "https://www.pixiv.net/" },
];

const BILIBILI_FIRST_PARTY_COOKIE_HOST = /(?:^|\.)(?:bilibili\.com|hdslb\.com)$/i;

export function sanitizeUrlForError(rawUrl: string): string {
    try {
        const parsed = new URL(rawUrl);
        if (parsed.protocol === "http:" || parsed.protocol === "https:") {
            return `${parsed.origin}${parsed.pathname}`;
        }
        return `${parsed.protocol}//[redacted]`;
    } catch {
        return "[invalid-url]";
    }
}

export function parseSafeHttpUrl(rawUrl: string, baseUrl?: string, errorCode = "INVALID_URL"): URL {
    let parsed: URL;
    try {
        parsed = baseUrl ? new URL(rawUrl, baseUrl) : new URL(rawUrl);
    } catch {
        throw new MediaDownloadError(errorCode, "validation", `无效下载地址: ${sanitizeUrlForError(rawUrl)}`, "请检查 URL 或重定向目标是否合法。");
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        throw new MediaDownloadError(errorCode, "validation", `不支持的下载协议: ${parsed.protocol}`, "下载仅允许 http:// 或 https:// 地址。");
    }
    if (parsed.username || parsed.password) {
        throw new MediaDownloadError(errorCode, "validation", "下载地址禁止包含内嵌用户名或密码", "请移除 URL 中的凭据信息后重试。");
    }
    return parsed;
}

export function inferRefererForUrl(url: string, explicitReferer?: string): string | undefined {
    if (explicitReferer && explicitReferer.trim()) return explicitReferer.trim();
    try {
        const hostname = new URL(url).hostname;
        for (const rule of REFERER_RULES) {
            if (rule.match.test(hostname)) return rule.referer;
        }
    } catch { /* ignore */ }
    return undefined;
}

/**
 * 按浏览器 strict-origin-when-cross-origin 策略净化每一跳的 Referer：
 * - 拒绝非 http(s) 或无效 Referer；
 * - 强制剥离 username/password/hash；
 * - HTTPS -> HTTP 协议降级时不发送 Referer；
 * - 跨源时剥离路径与查询参数，仅保留 origin + "/"。
 */
export function sanitizeRefererForHop(rawReferer: string | undefined, targetUrl: URL): string | undefined {
    if (!rawReferer || !rawReferer.trim()) return undefined;
    let refUrl: URL;
    try {
        refUrl = new URL(rawReferer.trim());
    } catch {
        return undefined;
    }
    if (refUrl.protocol !== "http:" && refUrl.protocol !== "https:") return undefined;
    if (refUrl.protocol === "https:" && targetUrl.protocol === "http:") return undefined;
    if (refUrl.origin !== targetUrl.origin) {
        return `${refUrl.origin}/`;
    }
    return `${refUrl.origin}${refUrl.pathname}${refUrl.search}`;
}

export function isBilibiliVideoUrl(url: string): boolean {
    try {
        const parsed = new URL(url);
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
        const host = parsed.hostname.toLowerCase();
        if (host === "b23.tv" || host.endsWith(".b23.tv")) return true;
        if ((host === "bilibili.com" || host.endsWith(".bilibili.com")) && /^\/video\/(?:BV[A-Za-z0-9]+|av\d+)/i.test(parsed.pathname)) {
            return true;
        }
    } catch { /* ignore */ }
    return false;
}

export function sanitizeFilename(name: string, fallback = "download"): string {
    const cleaned = name
        .replace(/[<>:"/\\|?*\x00-\x1f]/g, "_")
        .replace(/\s+/g, " ")
        .trim()
        .replace(/[. ]+$/, "");
    return (cleaned || fallback).slice(0, 120);
}

export async function buildCookieHeaderForUrl(context: BrowserContext, url: string): Promise<string> {
    try {
        const cookies = await context.cookies(url);
        if (!cookies.length) return "";
        const dedup = new Map<string, string>();
        for (const c of cookies) dedup.set(c.name, c.value);
        return Array.from(dedup.entries()).map(([k, v]) => `${k}=${v}`).join("; ");
    } catch {
        return "";
    }
}

async function waitStreamClosed(ws: fs.WriteStream | null, maxWaitMs = 600): Promise<void> {
    if (!ws || ws.closed) return;
    await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, maxWaitMs);
        const done = () => {
            clearTimeout(timer);
            resolve();
        };
        ws.once("close", done);
        ws.once("error", done);
        try { ws.destroy(); } catch { done(); }
    });
}

async function renameFileWithRetry(src: string, dst: string): Promise<void> {
    let lastErr: unknown;
    for (let attempt = 0; attempt < 8; attempt++) {
        try {
            await fsp.rename(src, dst);
            return;
        } catch (err: any) {
            lastErr = err;
            if (!["EPERM", "EBUSY", "EACCES"].includes(err?.code)) throw err;
            await new Promise((r) => setTimeout(r, 40 * (attempt + 1)));
        }
    }
    throw lastErr;
}

/**
 * 原生 Node 流式下载到本地临时文件并原子落盘，避免大文件整包读入 V8 内存堆。
 * 安全与边界保证：
 * - 首跳及每一跳重定向均强制仅允许 http(s) 且禁止 URL 内嵌帐密；
 * - 每一跳独立按目标 URL 解析 Cookie，跨站重定向或 HTTPS->HTTP 降级绝不泄露原站 Cookie；
 * - 跨源 Referer 按 strict-origin-when-cross-origin 剥离路径/查询参数与凭据，HTTPS->HTTP 降级不发；
 * - 硬超时覆盖全程与慢滴流，校验 res.complete 与 Content-Length，失败/超限等待句柄关闭后彻底清零 .part。
 */
export async function streamDownloadToFile(options: StreamDownloadOptions): Promise<StreamDownloadResult> {
    const initialParsed = parseSafeHttpUrl(options.url, undefined, "INVALID_URL");
    const timeoutMs = Math.max(1000, options.timeoutMs ?? 60_000);
    const maxBytes = options.maxBytes ?? DEFAULT_MAX_DOWNLOAD_BYTES;
    const maxRedirects = options.maxRedirects ?? 5;
    const deadline = Date.now() + timeoutMs;

    await fsp.mkdir(path.dirname(options.destPath), { recursive: true });
    const partPath = `${options.destPath}.${process.pid}.${randomUUID().slice(0, 8)}.part`;

    let activeWriteStream: fs.WriteStream | null = null;

    const fetchUrl = async (
        targetParsed: URL,
        redirectsLeft: number,
        previousProtocol: string,
    ): Promise<StreamDownloadResult> => {
        if (options.signal?.aborted) {
            throw new MediaDownloadError("DOWNLOAD_ABORTED", "network", "下载已取消", "可重新发起下载。", true);
        }
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
            throw new MediaDownloadError("DOWNLOAD_TIMEOUT", "network", `下载超过 ${Math.round(timeoutMs / 1000)}s 超时限制`, "可增大 timeout 参数或选择较低清晰度后重试。", true);
        }

        const downgradedToHttp = (initialParsed.protocol === "https:" || previousProtocol === "https:") && targetParsed.protocol === "http:";
        const sameOrigin = targetParsed.origin === initialParsed.origin;
        const headers: Record<string, string> = {
            "User-Agent": options.userAgent || DEFAULT_USER_AGENT,
            "Accept": "*/*",
            "Accept-Encoding": "identity",
        };

        const rawReferer = inferRefererForUrl(targetParsed.href, options.referer);
        const safeReferer = sanitizeRefererForHop(rawReferer, targetParsed);
        if (safeReferer) headers["Referer"] = safeReferer;

        // 跨源重定向或 HTTPS->HTTP 降级时一律清零 Cookie（覆盖 resolveCookieHeader 真实回调，防止短链跳转到其它站点自动携带该站私有身份）
        if (!downgradedToHttp && sameOrigin) {
            let hopCookie = "";
            if (options.resolveCookieHeader) {
                hopCookie = (await options.resolveCookieHeader(targetParsed.href, initialParsed.href)) || "";
            } else if (options.cookieHeader) {
                hopCookie = options.cookieHeader;
            }
            if (hopCookie) headers["Cookie"] = hopCookie;
        }

        const hopOutcome = await new Promise<
            | { kind: "redirect"; nextUrl: URL }
            | { kind: "done"; result: StreamDownloadResult }
        >((resolve, reject) => {
            const client = targetParsed.protocol === "https:" ? https : http;
            let settled = false;
            let req: http.ClientRequest | null = null;
            let resRef: http.IncomingMessage | null = null;
            let hardTimer: ReturnType<typeof setTimeout> | null = null;
            let headerTimer: ReturnType<typeof setTimeout> | null = null;

            const cleanupTimersAndSignal = () => {
                if (hardTimer) { clearTimeout(hardTimer); hardTimer = null; }
                if (headerTimer) { clearTimeout(headerTimer); headerTimer = null; }
                if (options.signal) options.signal.removeEventListener("abort", onAbort);
            };

            const fail = (err: Error) => {
                if (settled) return;
                settled = true;
                cleanupTimersAndSignal();
                try { req?.destroy(); } catch { /* ignore */ }
                try { resRef?.destroy(); } catch { /* ignore */ }
                try { activeWriteStream?.destroy(); } catch { /* ignore */ }
                reject(err);
            };

            const onAbort = () => {
                fail(new MediaDownloadError("DOWNLOAD_ABORTED", "network", "下载已中止", "任务已取消或同伴流失败中止。", true));
            };
            if (options.signal) {
                if (options.signal.aborted) {
                    onAbort();
                    return;
                }
                options.signal.addEventListener("abort", onAbort, { once: true });
            }

            const nowRemaining = Math.max(1, deadline - Date.now());
            hardTimer = setTimeout(() => {
                fail(new MediaDownloadError("DOWNLOAD_TIMEOUT", "network", `下载超过 ${Math.round(timeoutMs / 1000)}s 总超时限制`, "大文件或慢流建议增大 timeout（最大 120000ms）或选择较低清晰度。", true));
            }, nowRemaining);

            const headerBudget = Math.min(nowRemaining, options.headerTimeoutMs ?? 12_000);
            headerTimer = setTimeout(() => {
                fail(new MediaDownloadError("CONNECT_TIMEOUT", "network", `连接或等待响应头超过 ${Math.round(headerBudget / 1000)}s`, "若目标需系统代理或网络较慢，建议改用浏览器上下文请求或增大 timeout。", true));
            }, headerBudget);

            req = client.get(targetParsed, { headers }, (res) => {
                resRef = res;
                if (headerTimer) { clearTimeout(headerTimer); headerTimer = null; }

                const status = res.statusCode ?? 0;
                const location = res.headers.location;
                if ([301, 302, 303, 307, 308].includes(status) && location) {
                    res.resume();
                    if (redirectsLeft <= 0) {
                        fail(new MediaDownloadError("TOO_MANY_REDIRECTS", "network", "下载重定向次数过多", "请检查目标链接是否存在循环跳转。"));
                        return;
                    }
                    try {
                        const nextUrl = parseSafeHttpUrl(location, targetParsed.href, "INVALID_REDIRECT");
                        settled = true;
                        cleanupTimersAndSignal();
                        resolve({ kind: "redirect", nextUrl });
                    } catch (err) {
                        fail(err instanceof Error ? err : new MediaDownloadError("INVALID_REDIRECT", "validation", "重定向目标地址无效", "请检查服务端返回的 Location 响应头。"));
                    }
                    return;
                }

                if (status < 200 || status >= 300) {
                    res.resume();
                    const cat = status === 401 || status === 403 ? "auth" : status === 404 ? "not_found" : "network";
                    const hint = status === 403
                        ? "目标资源拒绝访问（防盗链或登录态过期），可尝试显式传入 referer 或先更新登录态。"
                        : status === 404
                            ? "目标资源不存在或链接已失效。"
                            : "服务端返回异常状态码，可稍后重试。";
                    fail(new MediaDownloadError(`HTTP_${status}`, cat, `下载失败: HTTP ${status} ${res.statusMessage || ""}`.trim(), hint, status >= 500 || status === 429));
                    return;
                }

                const rawLength = res.headers["content-length"];
                const contentLengthHeader = rawLength !== undefined ? Number(rawLength) : NaN;
                if (Number.isFinite(contentLengthHeader) && contentLengthHeader > maxBytes) {
                    res.destroy();
                    fail(new MediaDownloadError(
                        "FILE_TOO_LARGE",
                        "limit",
                        `文件体积 (${(contentLengthHeader / 1024 / 1024).toFixed(1)} MB) 超过单次下载上限 (${(maxBytes / 1024 / 1024).toFixed(0)} MB)`,
                        "可选择较低清晰度（如 quality=\"720p\" 或 \"480p\"）或调大 WEB_FETCHER_MAX_DOWNLOAD_BYTES。",
                    ));
                    return;
                }

                const ws = fs.createWriteStream(partPath);
                activeWriteStream = ws;
                let received = 0;

                res.on("data", (chunk: Buffer) => {
                    received += chunk.length;
                    if (received > maxBytes) {
                        fail(new MediaDownloadError(
                            "FILE_TOO_LARGE",
                            "limit",
                            `下载流体积超过上限 (${(maxBytes / 1024 / 1024).toFixed(0)} MB)`,
                            "可改选较低清晰度（如 720p/480p）或仅下载音频（quality=\"audio\"）。",
                        ));
                    }
                });

                res.on("aborted", () => {
                    fail(new MediaDownloadError("INCOMPLETE_DOWNLOAD", "network", "下载连接提前中断，文件未完整接收", "网络波动导致流提前断开，请重试。", true));
                });

                res.on("error", (err) => {
                    fail(new MediaDownloadError("STREAM_ERROR", "network", `下载流中断: ${err.message}`, "网络波动导致流中断，可直接重试。", true));
                });

                ws.on("error", (err) => {
                    fail(new MediaDownloadError("DISK_WRITE_ERROR", "state", `写入本地文件失败: ${err.message}`, "请检查目标路径权限与磁盘空间。"));
                });

                ws.on("finish", async () => {
                    if (settled) return;
                    if (!res.complete) {
                        fail(new MediaDownloadError("INCOMPLETE_DOWNLOAD", "network", "服务端连接提前结束，文件不完整", "请重新下载。", true));
                        return;
                    }
                    if (Number.isFinite(contentLengthHeader) && contentLengthHeader > 0 && received !== contentLengthHeader) {
                        fail(new MediaDownloadError(
                            "INCOMPLETE_DOWNLOAD",
                            "network",
                            `接收字节数 (${received}) 与声明大小 (${contentLengthHeader}) 不一致`,
                            "服务端提前断连或传输不完整，请重试。",
                            true,
                        ));
                        return;
                    }
                    try {
                        await renameFileWithRetry(partPath, options.destPath);
                        settled = true;
                        cleanupTimersAndSignal();
                        activeWriteStream = null;
                        resolve({
                            kind: "done",
                            result: {
                                finalUrl: targetParsed.href,
                                bytes: received,
                                contentType: String(res.headers["content-type"] || ""),
                                contentDisposition: String(res.headers["content-disposition"] || ""),
                            },
                        });
                    } catch (err: any) {
                        fail(new MediaDownloadError("DISK_RENAME_ERROR", "state", `落盘重命名失败: ${err?.message || err}`, "请检查目标文件是否被占用。"));
                    }
                });

                res.pipe(ws);
            });

            req.on("error", (err) => {
                fail(new MediaDownloadError("NETWORK_ERROR", "network", `网络请求失败: ${err.message}`, "请检查网络连接或代理配置。", true));
            });
        });

        if (hopOutcome.kind === "redirect") {
            return fetchUrl(hopOutcome.nextUrl, redirectsLeft - 1, targetParsed.protocol);
        }
        return hopOutcome.result;
    };

    try {
        return await fetchUrl(initialParsed, maxRedirects, initialParsed.protocol);
    } catch (error) {
        await waitStreamClosed(activeWriteStream, 800);
        activeWriteStream = null;
        await fsp.rm(partPath, { force: true, maxRetries: 8, retryDelay: 60 }).catch(() => undefined);
        throw error;
    }
}

interface BiliDashStream {
    id: number;
    baseUrl?: string;
    base_url?: string;
    backupUrl?: string[];
    backup_url?: string[];
    bandwidth?: number;
    width?: number;
    height?: number;
    codecs?: string;
    codecid?: number;
}

interface BiliExtractedPlayInfo {
    bvid: string;
    title: string;
    partTitle?: string;
    pageNumber: number;
    loadedPageNumber: number;
    totalPages: number;
    pageOutOfRange: boolean;
    durationSec?: number;
    acceptQuality: number[];
    acceptDescription: string[];
    dashVideo: BiliDashStream[];
    dashAudio: BiliDashStream[];
    durl: Array<{ url: string; backup_url?: string[]; size?: number }>;
    finalPageUrl: string;
}

const QUALITY_ID_LABEL: Record<number, string> = {
    127: "8K",
    126: "杜比视界",
    125: "HDR",
    120: "4K",
    116: "1080P60",
    112: "1080P+",
    80: "1080P",
    64: "720P",
    32: "480P",
    16: "360P",
};

const TARGET_MAX_QN: Record<Exclude<MediaQualityPreference, "audio">, number> = {
    best: 999,
    "1080p": 116,
    "720p": 64,
    "480p": 32,
    "360p": 16,
};

export function selectBilibiliDashStreams(
    videos: BiliDashStream[],
    audios: BiliDashStream[],
    preference: MediaQualityPreference = "best",
): { video: BiliDashStream | null; audio: BiliDashStream | null } {
    const sortedAudios = [...audios].sort((a, b) => (b.bandwidth ?? 0) - (a.bandwidth ?? 0));
    const audio = sortedAudios[0] ?? null;

    if (preference === "audio" || videos.length === 0) {
        return { video: null, audio };
    }

    const maxQn = TARGET_MAX_QN[preference] ?? 999;
    const eligible = videos.filter(v => v.id <= maxQn);
    const pool = eligible.length > 0 ? eligible : videos;

    const codecRank = (s: BiliDashStream): number => {
        if (s.codecid === 7 || /^avc/i.test(s.codecs || "")) return 3;
        if (s.codecid === 12 || /^(?:hev|hvc)/i.test(s.codecs || "")) return 2;
        return 1;
    };

    const sortedVideos = [...pool].sort((a, b) => {
        if (b.id !== a.id) return b.id - a.id;
        const cr = codecRank(b) - codecRank(a);
        if (cr !== 0) return cr;
        return (b.bandwidth ?? 0) - (a.bandwidth ?? 0);
    });

    return { video: sortedVideos[0] ?? null, audio };
}

function getStreamCandidateUrls(stream: BiliDashStream): string[] {
    const out: string[] = [];
    const primary = stream.baseUrl || stream.base_url;
    if (primary) out.push(primary);
    for (const u of stream.backupUrl || stream.backup_url || []) {
        if (u && !out.includes(u)) out.push(u);
    }
    return out;
}

async function detectFfmpegExecutable(): Promise<string | null> {
    try {
        await execFileAsync("ffmpeg", ["-version"], { timeout: 5000, windowsHide: true });
        return "ffmpeg";
    } catch {
        return null;
    }
}

function stripExtensionSafe(filePath: string): string {
    const ext = path.extname(filePath);
    return path.join(path.dirname(filePath), path.basename(filePath, ext));
}

async function downloadWithBackupUrls(
    urls: string[],
    destPath: string,
    referer: string,
    deadline: number,
    signal?: AbortSignal,
    resolveFirstPartyCookie?: (hopUrl: string) => Promise<string>,
): Promise<StreamDownloadResult> {
    let lastError: unknown;
    for (const candidateUrl of urls) {
        if (signal?.aborted) {
            throw new MediaDownloadError("DOWNLOAD_ABORTED", "network", "下载已取消", "可重新发起下载。", true);
        }
        const remaining = deadline - Date.now();
        if (remaining < 1000) {
            throw new MediaDownloadError("DOWNLOAD_TIMEOUT", "network", "下载总预算已耗尽", "可增大 timeout 参数或选择较低清晰度。", true);
        }
        try {
            // CDN 流默认完全不带 Cookie（鉴权在签名 URL 与 Referer 中，严禁向第三方 CDN/PCDN 泄露 SESSDATA）
            return await streamDownloadToFile({
                url: candidateUrl,
                destPath,
                referer,
                timeoutMs: remaining,
                signal,
            });
        } catch (err) {
            lastError = err;
            if (err instanceof MediaDownloadError && (err.code === "FILE_TOO_LARGE" || err.code === "DOWNLOAD_ABORTED")) {
                throw err;
            }
            // 仅当明确 401/403 且目标确属 B 站本站域（bilibili.com / hdslb.com）时，才按目标 URL 单独查 Cookie 重试一次
            if (err instanceof MediaDownloadError && (err.code === "HTTP_401" || err.code === "HTTP_403") && resolveFirstPartyCookie) {
                try {
                    const parsed = parseSafeHttpUrl(candidateUrl);
                    const retryRem = deadline - Date.now();
                    if (BILIBILI_FIRST_PARTY_COOKIE_HOST.test(parsed.hostname) && retryRem >= 1500) {
                        return await streamDownloadToFile({
                            url: candidateUrl,
                            destPath,
                            referer,
                            resolveCookieHeader: async (hopUrl) => {
                                const h = parseSafeHttpUrl(hopUrl);
                                return BILIBILI_FIRST_PARTY_COOKIE_HOST.test(h.hostname) ? resolveFirstPartyCookie(hopUrl) : "";
                            },
                            timeoutMs: retryRem,
                            signal,
                        });
                    }
                } catch (retryErr) {
                    lastError = retryErr;
                }
            }
        }
    }
    throw lastError instanceof Error
        ? lastError
        : new MediaDownloadError("STREAM_ALL_FAILED", "network", "所有备用流地址均下载失败", "请确认 B 站登录态有效并稍后重试。", true);
}

/**
 * 合法利用已登录浏览器上下文从 B 站视频页读取用户当前有权播放的流地址并流式下载，
 * 下载前立即关闭页面以释放 Chromium 内存，有 ffmpeg 时自动无损合并音视频为完整 MP4。
 */
export async function downloadBilibiliVideo(options: BilibiliDownloadOptions): Promise<BilibiliDownloadResult> {
    const initialUrl = parseSafeHttpUrl(options.url, undefined, "INVALID_URL");
    const isShortB23 = initialUrl.hostname.toLowerCase() === "b23.tv" || initialUrl.hostname.toLowerCase().endsWith(".b23.tv");
    const quality: MediaQualityPreference = options.quality ?? "best";
    const timeoutMs = Math.max(10_000, options.timeoutMs ?? 90_000);
    const deadline = Date.now() + timeoutMs;

    let targetUrl = initialUrl.href;
    if (options.page && options.page > 1 && !isShortB23) {
        const u = new URL(targetUrl);
        u.searchParams.set("p", String(options.page));
        targetUrl = u.href;
    }

    // 1. 打开 B 站视频页读取播放元数据后立即关闭页面（绝不在下载期间占用渲染进程内存）
    const navTimeout = Math.min(30_000, Math.max(8_000, deadline - Date.now()));
    const page = await browserManager.navigateTo(targetUrl, { timeout: navTimeout });
    const context = page.context();
    let info: BiliExtractedPlayInfo;
    try {
        const extracted = await page.evaluate(async (requestedPart: number | null) => {
            const win = window as any;
            const init = win.__INITIAL_STATE__ || {};
            const vd = init.videoData || {};
            const pages = Array.isArray(vd.pages) ? vd.pages : [];
            const loadedPageNumber = Number(init.p) || Number(new URLSearchParams(location.search).get("p")) || 1;
            const pNum = requestedPart && requestedPart >= 1 ? requestedPart : loadedPageNumber;
            const pageOutOfRange = Boolean(requestedPart && pages.length > 0 && requestedPart > pages.length);
            const partObj = pageOutOfRange ? null : (pages[pNum - 1] || pages[0]);
            const bvid = vd.bvid || (location.pathname.match(/BV[A-Za-z0-9]+/)?.[0] ?? "");
            const cid = partObj?.cid || vd.cid || 0;

            let play = win.__playinfo__;
            const inlineHasStreams = Boolean(play?.data?.dash?.video?.length || play?.data?.durl?.length);
            const mustFetchTargetPart = !inlineHasStreams || pNum !== loadedPageNumber;

            // 分 P 与当前页面不一致（如 b23.tv 跳转丢失 ?p=）或未内联 __playinfo__ 时，按目标 cid 拉取当前账号合法播放流
            if (!pageOutOfRange && mustFetchTargetPart && bvid && cid) {
                play = null;
                try {
                    const resp = await fetch(
                        `https://api.bilibili.com/x/player/playurl?bvid=${encodeURIComponent(bvid)}&cid=${cid}&qn=116&fnval=4048&fourk=1`,
                        { credentials: "include" },
                    );
                    if (resp.ok) {
                        play = await resp.json();
                    }
                } catch { /* ignore */ }
            }

            const data = play?.data || {};
            const dash = data.dash || {};
            return {
                bvid,
                title: String(vd.title || document.title || "bilibili_video").replace(/_哔哩哔哩_bilibili$/, "").trim(),
                partTitle: partObj?.part ? String(partObj.part) : undefined,
                pageNumber: pNum,
                loadedPageNumber,
                totalPages: pages.length || 1,
                pageOutOfRange,
                durationSec: Number(partObj?.duration || vd.duration || 0) || undefined,
                acceptQuality: Array.isArray(data.accept_quality) ? data.accept_quality : [],
                acceptDescription: Array.isArray(data.accept_description) ? data.accept_description : [],
                dashVideo: Array.isArray(dash.video) ? dash.video : [],
                dashAudio: Array.isArray(dash.audio) ? dash.audio : [],
                durl: Array.isArray(data.durl) ? data.durl : [],
                finalPageUrl: location.href,
            };
        }, options.page ?? null);
        info = extracted;
    } finally {
        await page.close().catch(() => undefined);
    }

    if (!info.bvid) {
        if (isShortB23 && !/\/video\//i.test(info.finalPageUrl)) {
            throw new MediaDownloadError(
                "BILIBILI_NOT_VIDEO_LINK",
                "validation",
                `短链目标并非 B 站视频页（落点: ${sanitizeUrlForError(info.finalPageUrl)}）`,
                "该短链指向专栏、动态或其它资源，请改用最终地址抓取或普通文件下载。",
                false,
                { resolvedUrl: info.finalPageUrl },
            );
        }
        throw new MediaDownloadError(
            "BILIBILI_VIDEO_NOT_FOUND",
            "not_found",
            `未能从目标页面识别 B 站视频信息（落点: ${sanitizeUrlForError(info.finalPageUrl)}）`,
            "请确认 BV 号正确且视频未下架或需额外权限访问。",
        );
    }

    if (info.pageOutOfRange) {
        throw new MediaDownloadError(
            "BILIBILI_PAGE_OUT_OF_RANGE",
            "validation",
            `请求的分 P 编号（P${options.page}）超出该视频总分 P 数（共 ${info.totalPages} P）`,
            `请将 page 参数设为 1 至 ${info.totalPages} 之间的整数。`,
        );
    }

    const availableQualities = info.acceptQuality.length
        ? info.acceptQuality.map((q, idx) => info.acceptDescription[idx] || QUALITY_ID_LABEL[q] || `qn:${q}`)
        : [...new Set(info.dashVideo.map(v => QUALITY_ID_LABEL[v.id] || `qn:${v.id}`))];

    const referer = `https://www.bilibili.com/video/${info.bvid}/`;
    const safeTitle = sanitizeFilename(`${info.title}_${info.bvid}${info.totalPages > 1 ? `_P${info.pageNumber}` : ""}`, info.bvid);
    const resolveFirstPartyCookie = (hopUrl: string) => buildCookieHeaderForUrl(context, hopUrl);

    // 2A. 优先处理 DASH 音视频流
    if (info.dashVideo.length > 0 || info.dashAudio.length > 0) {
        const { video, audio } = selectBilibiliDashStreams(info.dashVideo, info.dashAudio, quality);
        if (quality === "audio") {
            if (!audio) {
                throw new MediaDownloadError("BILIBILI_AUDIO_UNAVAILABLE", "not_found", "当前视频未提供可下载的音频流", "可改用 quality=\"best\" 下载完整视频。");
            }
            const audioUrls = getStreamCandidateUrls(audio);
            const outPath = options.savePath
                ? path.resolve(options.savePath)
                : path.join(DOWNLOADS_DIR, `${safeTitle}_${generateCacheKey(info.bvid, "audio", info.pageNumber)}.m4a`);
            const res = await downloadWithBackupUrls(audioUrls, outPath, referer, deadline, undefined, resolveFirstPartyCookie);
            return {
                ok: true,
                bvid: info.bvid,
                title: info.title,
                partTitle: info.partTitle,
                pageNumber: info.pageNumber,
                totalPages: info.totalPages,
                durationSec: info.durationSec,
                qualityLabel: "仅音频 (m4a)",
                audioOnly: true,
                mergedWithFfmpeg: false,
                availableQualities,
                outputPaths: [outPath],
                totalBytes: res.bytes,
            };
        }

        if (!video) {
            throw new MediaDownloadError("BILIBILI_VIDEO_STREAM_UNAVAILABLE", "auth", "未获取到当前账号有权访问的视频流", "该视频可能需要登录、大会员或地区权限。");
        }

        const videoUrls = getStreamCandidateUrls(video);
        const audioUrls = audio ? getStreamCandidateUrls(audio) : [];
        const qualityLabel = QUALITY_ID_LABEL[video.id] || `qn:${video.id}`;
        const resolution = video.width && video.height ? `${video.width}x${video.height}` : undefined;

        const targetMp4 = options.savePath
            ? path.resolve(options.savePath)
            : path.join(DOWNLOADS_DIR, `${safeTitle}_${qualityLabel}.mp4`);
        await fsp.mkdir(path.dirname(targetMp4), { recursive: true });

        const ffmpegBin = audioUrls.length > 0 ? await detectFfmpegExecutable() : null;
        if (ffmpegBin && audioUrls.length > 0) {
            const tempWork = await fsp.mkdtemp(path.join(os.tmpdir(), "wf-bili-dl-"));
            const vTmp = path.join(tempWork, "video.m4s");
            const aTmp = path.join(tempWork, "audio.m4s");
            const mergedTmp = path.join(tempWork, "merged.mp4");
            const pairAbort = new AbortController();
            const runTracked = (urls: string[], dest: string) =>
                downloadWithBackupUrls(urls, dest, referer, deadline, pairAbort.signal, resolveFirstPartyCookie)
                    .catch((err) => {
                        pairAbort.abort();
                        throw err;
                    });
            const vTask = runTracked(videoUrls, vTmp);
            const aTask = runTracked(audioUrls, aTmp);
            try {
                await Promise.all([vTask, aTask]);
                const ffmpegBudget = Math.max(5_000, Math.min(30_000, deadline - Date.now()));
                await execFileAsync(
                    ffmpegBin,
                    ["-y", "-loglevel", "error", "-i", vTmp, "-i", aTmp, "-c", "copy", "-movflags", "+faststart", mergedTmp],
                    { timeout: ffmpegBudget, windowsHide: true },
                );
                await fsp.copyFile(mergedTmp, targetMp4);
                const st = await fsp.stat(targetMp4);
                return {
                    ok: true,
                    bvid: info.bvid,
                    title: info.title,
                    partTitle: info.partTitle,
                    pageNumber: info.pageNumber,
                    totalPages: info.totalPages,
                    durationSec: info.durationSec,
                    qualityLabel,
                    resolution,
                    audioOnly: false,
                    mergedWithFfmpeg: true,
                    availableQualities,
                    outputPaths: [targetMp4],
                    totalBytes: st.size,
                };
            } finally {
                pairAbort.abort();
                await Promise.allSettled([vTask, aTask]);
                await fsp.rm(tempWork, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }).catch(() => undefined);
            }
        }

        // 无 ffmpeg 或无独立音频轨：保存独立文件并清晰告知（使用安全去后缀函数避免截断含点父目录）
        const baseNoExt = stripExtensionSafe(targetMp4);
        const videoOut = audioUrls.length > 0 ? `${baseNoExt}.video.m4s` : targetMp4;
        const vRes = await downloadWithBackupUrls(videoUrls, videoOut, referer, deadline, undefined, resolveFirstPartyCookie);
        const outputPaths = [videoOut];
        let totalBytes = vRes.bytes;
        let note: string | undefined;
        if (audioUrls.length > 0) {
            const audioOut = `${baseNoExt}.audio.m4s`;
            const aRes = await downloadWithBackupUrls(audioUrls, audioOut, referer, deadline, undefined, resolveFirstPartyCookie);
            outputPaths.push(audioOut);
            totalBytes += aRes.bytes;
            note = `系统未检测到 ffmpeg，已分别保存视频流与音频流；安装 ffmpeg 后可执行：ffmpeg -i "${videoOut}" -i "${audioOut}" -c copy "${targetMp4}"`;
        }
        return {
            ok: true,
            bvid: info.bvid,
            title: info.title,
            partTitle: info.partTitle,
            pageNumber: info.pageNumber,
            totalPages: info.totalPages,
            durationSec: info.durationSec,
            qualityLabel,
            resolution,
            audioOnly: false,
            mergedWithFfmpeg: false,
            availableQualities,
            outputPaths,
            totalBytes,
            note,
        };
    }

    // 2B. 回退单流 durl
    if (info.durl.length > 0) {
        const first = info.durl[0];
        const urls = [first.url, ...(first.backup_url || [])].filter(Boolean);
        const targetMp4 = options.savePath
            ? path.resolve(options.savePath)
            : path.join(DOWNLOADS_DIR, `${safeTitle}.mp4`);
        const res = await downloadWithBackupUrls(urls, targetMp4, referer, deadline, undefined, resolveFirstPartyCookie);
        return {
            ok: true,
            bvid: info.bvid,
            title: info.title,
            partTitle: info.partTitle,
            pageNumber: info.pageNumber,
            totalPages: info.totalPages,
            durationSec: info.durationSec,
            qualityLabel: availableQualities[0] || "单流",
            audioOnly: false,
            mergedWithFfmpeg: false,
            availableQualities,
            outputPaths: [targetMp4],
            totalBytes: res.bytes,
        };
    }

    throw new MediaDownloadError(
        "BILIBILI_NO_PLAYABLE_STREAM",
        "auth",
        `视频 ${info.bvid} 未返回可播放的音视频流`,
        "该视频可能需要登录 B 站账号、大会员权限或受地区版权限制；可先使用 web_login_browser 更新登录态。",
    );
}
