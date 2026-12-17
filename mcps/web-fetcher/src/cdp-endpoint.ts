import fs from "fs";
import http from "http";
import https from "https";
import os from "os";
import path from "path";
import { appendTiming } from "./constants.js";

export const CDP_BROWSER_CHANNELS = [
    "chrome",
    "chrome-beta",
    "chrome-dev",
    "chrome-canary",
    "msedge",
    "msedge-beta",
    "msedge-dev",
    "msedge-canary",
] as const;

export type CdpBrowserChannel = (typeof CDP_BROWSER_CHANNELS)[number];

export type CdpConnectionMode = "legacy-http" | "devtools-active-port" | "direct-ws";

export type CdpAttachErrorCode =
    | "INVALID_PARAMS"
    | "DEVTOOLS_ACTIVE_PORT_NOT_FOUND"
    | "DEVTOOLS_ACTIVE_PORT_INVALID"
    | "ENDPOINT_UNREACHABLE"
    | "STALE_DEVTOOLS_ACTIVE_PORT"
    | "HTTP_DISCOVERY_UNAVAILABLE"
    | "PERMISSION_DENIED"
    | "APPROVAL_TIMEOUT"
    | "CONNECT_TIMEOUT"
    | "PROTOCOL_ERROR";

export type CdpAttachErrorCategory =
    | "validation"
    | "not_found"
    | "network"
    | "permission"
    | "timeout"
    | "protocol";

export interface CdpAttachErrorDetails {
    code: CdpAttachErrorCode;
    category: CdpAttachErrorCategory;
    retryable: boolean;
    message: string;
    hint: string;
    channel?: CdpBrowserChannel;
    connectionMode?: CdpConnectionMode;
    port?: number;
    sourceKind?: "endpoint" | "port" | "devtools-active-port";
}

export class CdpAttachError extends Error {
    readonly details: CdpAttachErrorDetails;
    readonly cause?: unknown;

    constructor(details: CdpAttachErrorDetails, cause?: unknown) {
        super(details.message);
        this.name = "CdpAttachError";
        this.details = details;
        this.cause = cause;
    }
}

export interface ResolveCdpEndpointParams {
    endpoint?: string;
    port?: number;
    browser?: CdpBrowserChannel;
    userDataDir?: string;
    /** HTTP /json/version 探测超时毫秒数（默认 2500） */
    probeTimeoutMs?: number;
    /** 可选取消信号，用于在探测阶段立即中止 HTTP /json/version */
    signal?: AbortSignal;
    /** 仅供隔离测试覆盖平台与环境变量 */
    platform?: NodeJS.Platform;
    env?: NodeJS.ProcessEnv;
}

export interface ResolvedCdpEndpoint {
    wsEndpoint: string;
    displayEndpoint: string;
    connectionMode: CdpConnectionMode;
    port?: number;
    channel?: CdpBrowserChannel;
    fromDevToolsActivePort: boolean;
    defaultSyncStorage: boolean;
}

const CHANNEL_SET = new Set<string>(CDP_BROWSER_CHANNELS);
const DEFAULT_PROBE_TIMEOUT_MS = 2500;
const MIN_PROBE_TIMEOUT_MS = 200;
const MAX_PROBE_TIMEOUT_MS = 15000;

export function isCdpBrowserChannel(value: unknown): value is CdpBrowserChannel {
    return typeof value === "string" && CHANNEL_SET.has(value.trim().toLowerCase());
}

export function normalizeCdpBrowserChannel(value: string): CdpBrowserChannel | undefined {
    const lower = value.trim().toLowerCase();
    return CHANNEL_SET.has(lower) ? (lower as CdpBrowserChannel) : undefined;
}

export function defaultUserDataDirForChannel(
    channel: CdpBrowserChannel,
    platform: NodeJS.Platform = process.platform,
    env: NodeJS.ProcessEnv = process.env,
): string | undefined {
    const home = env.HOME || env.USERPROFILE || os.homedir();
    if (platform === "win32") {
        const localAppData = env.LOCALAPPDATA || path.join(home, "AppData", "Local");
        const map: Record<CdpBrowserChannel, string> = {
            chrome: path.join(localAppData, "Google", "Chrome", "User Data"),
            "chrome-beta": path.join(localAppData, "Google", "Chrome Beta", "User Data"),
            "chrome-dev": path.join(localAppData, "Google", "Chrome Dev", "User Data"),
            "chrome-canary": path.join(localAppData, "Google", "Chrome SxS", "User Data"),
            msedge: path.join(localAppData, "Microsoft", "Edge", "User Data"),
            "msedge-beta": path.join(localAppData, "Microsoft", "Edge Beta", "User Data"),
            "msedge-dev": path.join(localAppData, "Microsoft", "Edge Dev", "User Data"),
            "msedge-canary": path.join(localAppData, "Microsoft", "Edge SxS", "User Data"),
        };
        return map[channel];
    }
    if (platform === "darwin") {
        const appSupport = path.join(home, "Library", "Application Support");
        const map: Record<CdpBrowserChannel, string> = {
            chrome: path.join(appSupport, "Google", "Chrome"),
            "chrome-beta": path.join(appSupport, "Google", "Chrome Beta"),
            "chrome-dev": path.join(appSupport, "Google", "Chrome Dev"),
            "chrome-canary": path.join(appSupport, "Google", "Chrome Canary"),
            msedge: path.join(appSupport, "Microsoft Edge"),
            "msedge-beta": path.join(appSupport, "Microsoft Edge Beta"),
            "msedge-dev": path.join(appSupport, "Microsoft Edge Dev"),
            "msedge-canary": path.join(appSupport, "Microsoft Edge Canary"),
        };
        return map[channel];
    }
    if (platform === "linux") {
        const configHome = env.CHROME_CONFIG_HOME || env.XDG_CONFIG_HOME || path.join(home, ".config");
        const map: Record<CdpBrowserChannel, string> = {
            chrome: path.join(configHome, "google-chrome"),
            "chrome-beta": path.join(configHome, "google-chrome-beta"),
            "chrome-dev": path.join(configHome, "google-chrome-unstable"),
            "chrome-canary": path.join(configHome, "google-chrome-canary"),
            msedge: path.join(configHome, "microsoft-edge"),
            "msedge-beta": path.join(configHome, "microsoft-edge-beta"),
            "msedge-dev": path.join(configHome, "microsoft-edge-dev"),
            "msedge-canary": path.join(configHome, "microsoft-edge-canary"),
        };
        return map[channel];
    }
    return undefined;
}

export function sanitizeCdpEndpointForDisplay(endpoint: string): string {
    try {
        const parsed = new URL(endpoint);
        const redactedPath = parsed.pathname.replace(
            /(\/devtools\/(?:browser|page)\/)([^/]+)/i,
            (_full, prefix: string, id: string) => `${prefix}${id.length > 8 ? `${id.slice(0, 8)}...` : id}`,
        );
        return `${parsed.protocol}//${parsed.host}${redactedPath === "/" ? "" : redactedPath}`;
    } catch {
        return endpoint
            .replace(/\/\/[^/@\s]+@/g, "//")
            .replace(/[?#][^\s]*/g, "")
            .replace(/(\/devtools\/(?:browser|page)\/)([^\s/?#]+)/i, (_f, p: string, id: string) =>
                `${p}${id.length > 8 ? `${id.slice(0, 8)}...` : id}`);
    }
}

export function sanitizeErrorMessageForDisplay(message: string): string {
    return message
        .replace(/\b(?:wss?|https?):\/\/[^\s"'`）)]+/gi, matched => sanitizeCdpEndpointForDisplay(matched))
        .replace(/(\/devtools\/(?:browser|page)\/)([^\s/?#"'`）)]+)/gi, (_f, p: string, id: string) =>
            `${p}${id.length > 8 ? `${id.slice(0, 8)}...` : id}`);
}

export function sanitizeTargetUrlForDiagnostics(url: string | undefined): string | undefined {
    if (!url) return undefined;
    try {
        const parsed = new URL(url);
        if (parsed.protocol === "http:" || parsed.protocol === "https:") {
            return `${parsed.origin}${parsed.pathname}`;
        }
        return parsed.protocol;
    } catch {
        return undefined;
    }
}

export interface ParsedDevToolsActivePort {
    port: number;
    wsPath: string;
    filePath: string;
}

export async function readDevToolsActivePortFile(userDataDir: string): Promise<ParsedDevToolsActivePort | undefined> {
    const filePath = path.join(userDataDir, "DevToolsActivePort");
    let content: string;
    try {
        content = await fs.promises.readFile(filePath, "utf8");
    } catch (error: any) {
        if (error?.code === "ENOENT" || error?.code === "ENOTDIR") return undefined;
        throw new CdpAttachError({
            code: "DEVTOOLS_ACTIVE_PORT_INVALID",
            category: "protocol",
            retryable: false,
            message: `读取 DevToolsActivePort 失败（${error?.code || "IO_ERROR"}）。`,
            hint: "请检查目标浏览器用户数据目录权限，或直接显式传入 ws:// 调试端点。",
            sourceKind: "devtools-active-port",
        }, error);
    }

    const lines = content
        .replace(/^\uFEFF/, "")
        .split(/\r?\n/)
        .map(line => line.trim())
        .filter(Boolean);
    if (!lines.length) {
        throw new CdpAttachError({
            code: "DEVTOOLS_ACTIVE_PORT_INVALID",
            category: "protocol",
            retryable: false,
            message: "DevToolsActivePort 文件为空，无法解析调试端口与 WebSocket 路径。",
            hint: "请在 Chrome 地址栏打开 chrome://inspect/#remote-debugging 重新勾选“Allow remote debugging for this browser instance”后重试。",
            sourceKind: "devtools-active-port",
        });
    }

    const port = Number(lines[0]);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
        throw new CdpAttachError({
            code: "DEVTOOLS_ACTIVE_PORT_INVALID",
            category: "protocol",
            retryable: false,
            message: "DevToolsActivePort 首行端口格式无效。",
            hint: "请重新在 chrome://inspect/#remote-debugging 开关远程调试，或直接传入有效端口 / ws:// 端点。",
            sourceKind: "devtools-active-port",
        });
    }

    const wsPath = lines[1] ?? "/devtools/browser";
    if (!wsPath.startsWith("/") || /\s/.test(wsPath)) {
        throw new CdpAttachError({
            code: "DEVTOOLS_ACTIVE_PORT_INVALID",
            category: "protocol",
            retryable: false,
            message: "DevToolsActivePort 第二行 WebSocket 路径格式无效。",
            hint: "请重新在 chrome://inspect/#remote-debugging 开关远程调试，或直接传入有效 ws:// 端点。",
            port,
            sourceKind: "devtools-active-port",
        });
    }

    return { port, wsPath, filePath };
}

function isLoopbackHostname(hostname: string): boolean {
    const clean = hostname.replace(/^\[|\]$/g, "").toLowerCase();
    return clean === "localhost" || clean === "127.0.0.1" || clean === "::1" || clean === "0:0:0:0:0:0:0:1";
}

function parseUrlPort(parsed: URL): number {
    if (parsed.port) return Number(parsed.port);
    return parsed.protocol === "https:" || parsed.protocol === "wss:" ? 443 : 80;
}

function parseAttachChannelShorthand(raw: string): { channel: CdpBrowserChannel; userDataDir?: string } | undefined {
    const trimmed = raw.trim();
    const direct = normalizeCdpBrowserChannel(trimmed);
    if (direct) return { channel: direct };
    if (/^remote-debugging:\/\//i.test(trimmed)) {
        try {
            const parsed = new URL(trimmed);
            const channel = normalizeCdpBrowserChannel(parsed.hostname);
            if (!channel) return undefined;
            const userDataDir = parsed.searchParams.get("userDataDir") || undefined;
            return { channel, userDataDir };
        } catch {
            return undefined;
        }
    }
    return undefined;
}

interface HttpVersionProbeResult {
    statusCode?: number;
    wsEndpoint?: string;
    networkErrorCode?: string;
    errorKind?: "missing_ws" | "invalid_json" | "ws_target_mismatch" | "response_error";
}

function isSameCdpProbeHost(baseUrl: URL, wsUrl: URL): boolean {
    if (isLoopbackHostname(baseUrl.hostname) && isLoopbackHostname(wsUrl.hostname)) {
        return true;
    }
    const baseClean = baseUrl.hostname.replace(/^\[|\]$/g, "").toLowerCase();
    const wsClean = wsUrl.hostname.replace(/^\[|\]$/g, "").toLowerCase();
    return baseClean === wsClean;
}

function probeHttpJsonVersion(baseUrl: URL, timeoutMs: number, signal?: AbortSignal): Promise<HttpVersionProbeResult> {
    if (signal?.aborted) {
        return Promise.resolve({ networkErrorCode: "ABORTED" });
    }
    return new Promise(resolve => {
        const targetUrl = new URL(baseUrl.toString());
        if (!targetUrl.pathname.endsWith("/")) targetUrl.pathname += "/";
        targetUrl.pathname += "json/version";
        targetUrl.search = "";
        targetUrl.hash = "";

        const client = targetUrl.protocol === "https:" ? https : http;
        let settled = false;
        const onAbort = () => {
            try { req.destroy(); } catch { /* ignore */ }
            finish({ networkErrorCode: "ABORTED" });
        };
        const finish = (result: HttpVersionProbeResult) => {
            if (settled) return;
            settled = true;
            signal?.removeEventListener("abort", onAbort);
            resolve(result);
        };

        const req = client.request(
            targetUrl,
            { method: "GET", timeout: timeoutMs, headers: { Accept: "application/json" } },
            res => {
                const chunks: Buffer[] = [];
                let totalBytes = 0;
                res.on("data", (chunk: Buffer) => {
                    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
                    if (totalBytes < 64 * 1024) {
                        chunks.push(buf);
                        totalBytes += buf.length;
                    }
                });
                res.on("end", () => {
                    const statusCode = res.statusCode ?? 0;
                    if (statusCode >= 200 && statusCode < 300) {
                        try {
                            const body = Buffer.concat(chunks).toString("utf8");
                            const parsed = JSON.parse(body) as { webSocketDebuggerUrl?: unknown };
                            if (typeof parsed?.webSocketDebuggerUrl === "string" && /^wss?:\/\//i.test(parsed.webSocketDebuggerUrl)) {
                                let wsUrl: URL;
                                try {
                                    wsUrl = new URL(parsed.webSocketDebuggerUrl);
                                } catch {
                                    finish({ statusCode, errorKind: "ws_target_mismatch" });
                                    return;
                                }
                                const expectedPort = parseUrlPort(baseUrl);
                                const actualPort = parseUrlPort(wsUrl);
                                const protocolOk = baseUrl.protocol === "https:"
                                    ? wsUrl.protocol === "wss:"
                                    : (wsUrl.protocol === "ws:" || wsUrl.protocol === "wss:");
                                if (!protocolOk || actualPort !== expectedPort || !isSameCdpProbeHost(baseUrl, wsUrl)) {
                                    finish({ statusCode, errorKind: "ws_target_mismatch" });
                                    return;
                                }
                                finish({ statusCode, wsEndpoint: wsUrl.toString() });
                                return;
                            }
                            finish({ statusCode, errorKind: "missing_ws" });
                            return;
                        } catch {
                            finish({ statusCode, errorKind: "invalid_json" });
                            return;
                        }
                    }
                    finish({ statusCode });
                });
                res.on("error", () => {
                    finish({ statusCode: res.statusCode, errorKind: "response_error" });
                });
            },
        );

        signal?.addEventListener("abort", onAbort, { once: true });

        req.on("timeout", () => {
            req.destroy();
            finish({ networkErrorCode: "ETIMEDOUT" });
        });

        req.on("error", (error: NodeJS.ErrnoException) => {
            finish({ networkErrorCode: error.code });
        });

        req.end();
    });
}

async function findMatchingDevToolsActivePortByPort(
    expectedPort: number,
    options: {
        channel?: CdpBrowserChannel;
        userDataDir?: string;
        platform: NodeJS.Platform;
        env: NodeJS.ProcessEnv;
    },
): Promise<{ parsed: ParsedDevToolsActivePort; channel?: CdpBrowserChannel } | undefined> {
    if (options.userDataDir) {
        const parsed = await readDevToolsActivePortFile(options.userDataDir);
        if (parsed && parsed.port === expectedPort) {
            return { parsed, channel: options.channel };
        }
        return undefined;
    }

    const candidates: CdpBrowserChannel[] = options.channel
        ? [options.channel]
        : [...CDP_BROWSER_CHANNELS];

    const matches: Array<{ parsed: ParsedDevToolsActivePort; channel: CdpBrowserChannel; mtimeMs: number; order: number }> = [];
    for (let i = 0; i < candidates.length; i++) {
        const channel = candidates[i];
        const dir = defaultUserDataDirForChannel(channel, options.platform, options.env);
        if (!dir) continue;
        try {
            const parsed = await readDevToolsActivePortFile(dir);
            if (parsed && parsed.port === expectedPort) {
                const stat = await fs.promises.stat(parsed.filePath).catch(() => undefined);
                matches.push({ parsed, channel, mtimeMs: stat?.mtimeMs ?? 0, order: i });
            }
        } catch {
            // Skip malformed unrelated channel file when searching by explicit port
        }
    }
    if (!matches.length) return undefined;
    matches.sort((a, b) => (b.mtimeMs - a.mtimeMs) || (a.order - b.order));
    return { parsed: matches[0].parsed, channel: matches[0].channel };
}

export async function resolveCdpEndpoint(params: ResolveCdpEndpointParams): Promise<ResolvedCdpEndpoint> {
    const platform = params.platform ?? process.platform;
    const env = params.env ?? process.env;
    const rawEndpoint = typeof params.endpoint === "string" ? params.endpoint.trim() : "";
    const explicitPort = params.port;
    const explicitBrowser = params.browser ? normalizeCdpBrowserChannel(params.browser) : undefined;
    const explicitUserDataDir = typeof params.userDataDir === "string" ? params.userDataDir.trim() : "";

    if (params.browser && !explicitBrowser) {
        throw new CdpAttachError({
            code: "INVALID_PARAMS",
            category: "validation",
            retryable: false,
            message: "不支持的 browser 通道值。",
            hint: `可选通道：${CDP_BROWSER_CHANNELS.join(", ")}。`,
            sourceKind: "endpoint",
        });
    }

    if (explicitPort !== undefined && (!Number.isInteger(explicitPort) || explicitPort < 1 || explicitPort > 65535)) {
        throw new CdpAttachError({
            code: "INVALID_PARAMS",
            category: "validation",
            retryable: false,
            message: "无效的 CDP 端口参数。",
            hint: "port 必须是 1 到 65535 之间的整数。",
            sourceKind: "port",
        });
    }

    if (!rawEndpoint && explicitPort === undefined && !explicitBrowser && !explicitUserDataDir) {
        throw new CdpAttachError({
            code: "INVALID_PARAMS",
            category: "validation",
            retryable: false,
            message: "缺少附着目标：必须明确指定 endpoint、port、browser 或 userDataDir 之一。",
            hint: "新版 Chrome 内置调试推荐传 browser=\"chrome\" 或 port=9222（或直接传 ws:// 端点）；为保护日常浏览器隐私，本工具不会无参自动扫描。",
            sourceKind: "endpoint",
        });
    }

    const probeTimeoutMs = Math.min(
        MAX_PROBE_TIMEOUT_MS,
        Math.max(MIN_PROBE_TIMEOUT_MS, params.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS),
    );

    // 1. Check whether endpoint is a channel shorthand (e.g. "chrome" or "remote-debugging://chrome?userDataDir=...")
    const shorthand = rawEndpoint ? parseAttachChannelShorthand(rawEndpoint) : undefined;
    if (shorthand) {
        if (explicitBrowser && explicitBrowser !== shorthand.channel) {
            throw new CdpAttachError({
                code: "INVALID_PARAMS",
                category: "validation",
                retryable: false,
                message: `endpoint 通道（${shorthand.channel}）与 browser 参数（${explicitBrowser}）冲突。`,
                hint: "请只保留其中一个通道参数，或确保两者一致。",
                channel: explicitBrowser,
                sourceKind: "endpoint",
            });
        }
        if (explicitUserDataDir && shorthand.userDataDir && path.resolve(explicitUserDataDir) !== path.resolve(shorthand.userDataDir)) {
            throw new CdpAttachError({
                code: "INVALID_PARAMS",
                category: "validation",
                retryable: false,
                message: "endpoint 中的 userDataDir 与独立 userDataDir 参数不一致。",
                hint: "请只通过一处指定 userDataDir。",
                channel: shorthand.channel,
                sourceKind: "endpoint",
            });
        }
        return await resolveFromDevToolsActivePort({
            channel: shorthand.channel,
            userDataDir: explicitUserDataDir || shorthand.userDataDir,
            expectedPort: explicitPort,
            platform,
            env,
        });
    }

    // 2. Explicit browser channel or userDataDir without URL endpoint or explicit port
    if (!rawEndpoint && explicitPort === undefined && (explicitBrowser || explicitUserDataDir)) {
        return await resolveFromDevToolsActivePort({
            channel: explicitBrowser,
            userDataDir: explicitUserDataDir || undefined,
            expectedPort: undefined,
            platform,
            env,
        });
    }

    // 3. Explicit ws:// or wss:// endpoint
    if (rawEndpoint && /^wss?:\/\//i.test(rawEndpoint)) {
        let parsed: URL;
        try {
            parsed = new URL(rawEndpoint);
        } catch (error) {
            throw new CdpAttachError({
                code: "INVALID_PARAMS",
                category: "validation",
                retryable: false,
                message: "无效的 WebSocket endpoint 格式。",
                hint: "请确认格式类似 ws://127.0.0.1:9222/devtools/browser/<id>。",
                sourceKind: "endpoint",
            }, error);
        }
        const urlPort = parseUrlPort(parsed);
        if (explicitPort !== undefined && urlPort !== explicitPort) {
            throw new CdpAttachError({
                code: "INVALID_PARAMS",
                category: "validation",
                retryable: false,
                message: `endpoint 端口（${urlPort}）与 port 参数（${explicitPort}）冲突，已拒绝以防误连两台浏览器。`,
                hint: "请只传 endpoint 或只传 port，或确保两者指向同一端口。",
                port: explicitPort,
                sourceKind: "endpoint",
            });
        }
        return {
            wsEndpoint: parsed.toString(),
            displayEndpoint: sanitizeCdpEndpointForDisplay(parsed.toString()),
            connectionMode: "direct-ws",
            port: urlPort,
            channel: explicitBrowser,
            fromDevToolsActivePort: false,
            defaultSyncStorage: false,
        };
    }

    // 4. HTTP(S) endpoint or numeric port
    const normalizedHttp = rawEndpoint
        ? (/^https?:\/\//i.test(rawEndpoint) ? rawEndpoint : `http://${rawEndpoint}`)
        : `http://127.0.0.1:${explicitPort}`;
    let parsedHttp: URL;
    try {
        parsedHttp = new URL(normalizedHttp);
    } catch (error) {
        throw new CdpAttachError({
            code: "INVALID_PARAMS",
            category: "validation",
            retryable: false,
            message: "无法解析 CDP endpoint 格式。",
            hint: "支持 http://127.0.0.1:9222、ws://127.0.0.1:9222/devtools/browser/<id>、port=9222 或 browser=\"chrome\"。",
            sourceKind: "endpoint",
        }, error);
    }

    if (parsedHttp.protocol !== "http:" && parsedHttp.protocol !== "https:") {
        throw new CdpAttachError({
            code: "INVALID_PARAMS",
            category: "validation",
            retryable: false,
            message: `不支持的 CDP 协议：${parsedHttp.protocol}`,
            hint: "仅支持 http://、https://、ws://、wss:// 或浏览器通道名（如 chrome / msedge）。",
            sourceKind: "endpoint",
        });
    }

    const targetPort = parseUrlPort(parsedHttp);
    if (explicitPort !== undefined && targetPort !== explicitPort) {
        throw new CdpAttachError({
            code: "INVALID_PARAMS",
            category: "validation",
            retryable: false,
            message: `endpoint 端口（${targetPort}）与 port 参数（${explicitPort}）冲突，已拒绝以防误连两台浏览器。`,
            hint: "请只传 endpoint 或只传 port，或确保两者端口一致。",
            port: explicitPort,
            sourceKind: "endpoint",
        });
    }

    const probe = await probeHttpJsonVersion(parsedHttp, probeTimeoutMs, params.signal);
    if (probe.networkErrorCode === "ABORTED") {
        throw new CdpAttachError({
            code: "CONNECT_TIMEOUT",
            category: "timeout",
            retryable: true,
            message: "CDP 端点探测在完成前已被取消。",
            hint: "如需继续附着，请重新发起调用。",
            port: targetPort,
            channel: explicitBrowser,
            sourceKind: rawEndpoint ? "endpoint" : "port",
        });
    }
    if (probe.wsEndpoint) {
        return {
            wsEndpoint: probe.wsEndpoint,
            displayEndpoint: `${parsedHttp.protocol}//${parsedHttp.host}`,
            connectionMode: "legacy-http",
            port: targetPort,
            channel: explicitBrowser,
            fromDevToolsActivePort: false,
            defaultSyncStorage: !explicitBrowser && !explicitUserDataDir,
        };
    }

    // Chrome M144+/159 built-in chrome://inspect/#remote-debugging returns HTTP 404 for /json/version
    if ((probe.statusCode === 404 || probe.statusCode === 400 || probe.statusCode === 405) && isLoopbackHostname(parsedHttp.hostname)) {
        const matched = await findMatchingDevToolsActivePortByPort(targetPort, {
            channel: explicitBrowser,
            userDataDir: explicitUserDataDir || undefined,
            platform,
            env,
        });
        if (matched) {
            const rawHost = parsedHttp.hostname.replace(/^\[|\]$/g, "");
            const host = rawHost.includes(":") ? `[${rawHost}]` : rawHost;
            const wsProtocol = parsedHttp.protocol === "https:" ? "wss:" : "ws:";
            const wsEndpoint = `${wsProtocol}//${host}:${matched.parsed.port}${matched.parsed.wsPath}`;
            return {
                wsEndpoint,
                displayEndpoint: sanitizeCdpEndpointForDisplay(wsEndpoint),
                connectionMode: "devtools-active-port",
                port: matched.parsed.port,
                channel: matched.channel ?? explicitBrowser,
                fromDevToolsActivePort: true,
                defaultSyncStorage: false,
            };
        }

        throw new CdpAttachError({
            code: "HTTP_DISCOVERY_UNAVAILABLE",
            category: "not_found",
            retryable: true,
            message: `端口 ${targetPort} 的 HTTP /json/version 返回状态 ${probe.statusCode}，且未在本机默认浏览器目录找到匹配该端口的 DevToolsActivePort 文件。`,
            hint: "若目标为新版 Chrome 内置调试（chrome://inspect/#remote-debugging），请确认浏览器正在监听该端口，或显式传 browser=\"chrome\" / userDataDir / 完整 ws:// 端点。",
            port: targetPort,
            channel: explicitBrowser,
            connectionMode: "devtools-active-port",
            sourceKind: rawEndpoint ? "endpoint" : "port",
        });
    }

    if (probe.networkErrorCode === "ECONNREFUSED" || probe.networkErrorCode === "ENOTFOUND" || probe.networkErrorCode === "EHOSTUNREACH") {
        throw new CdpAttachError({
            code: "ENDPOINT_UNREACHABLE",
            category: "network",
            retryable: true,
            message: `无法连接到 ${parsedHttp.protocol}//${parsedHttp.host}（${probe.networkErrorCode}）。`,
            hint: "请确认目标浏览器已开启远程调试（chrome://inspect/#remote-debugging 或 --remote-debugging-port）且端口号正确。",
            port: targetPort,
            channel: explicitBrowser,
            sourceKind: rawEndpoint ? "endpoint" : "port",
        });
    }

    if (probe.networkErrorCode === "ETIMEDOUT") {
        throw new CdpAttachError({
            code: "CONNECT_TIMEOUT",
            category: "timeout",
            retryable: true,
            message: `探测 ${parsedHttp.protocol}//${parsedHttp.host}/json/version 超时（${probeTimeoutMs}ms）。`,
            hint: "请确认目标端口上运行的是 Chromium/Chrome DevTools 调试服务，且未被防火墙或无响应进程占用。",
            port: targetPort,
            channel: explicitBrowser,
            sourceKind: rawEndpoint ? "endpoint" : "port",
        });
    }

    const reasonText = probe.errorKind === "ws_target_mismatch"
        ? "：/json/version 返回的 WebSocket 目标与请求主机或端口不一致，已拒绝连接"
        : probe.errorKind === "missing_ws"
            ? "：响应缺少有效的 webSocketDebuggerUrl"
            : probe.errorKind === "invalid_json"
                ? "：响应不是有效 JSON"
                : "";
    throw new CdpAttachError({
        code: "PROTOCOL_ERROR",
        category: "protocol",
        retryable: false,
        message: `探测 ${parsedHttp.protocol}//${parsedHttp.host}/json/version 失败（HTTP ${probe.statusCode ?? "unknown"}${reasonText}）。`,
        hint: "请确认端口指向有效的 CDP 服务，或直接传入 ws:// 调试端点。",
        port: targetPort,
        channel: explicitBrowser,
        sourceKind: rawEndpoint ? "endpoint" : "port",
    });
}

async function resolveFromDevToolsActivePort(options: {
    channel?: CdpBrowserChannel;
    userDataDir?: string;
    expectedPort?: number;
    platform: NodeJS.Platform;
    env: NodeJS.ProcessEnv;
}): Promise<ResolvedCdpEndpoint> {
    const targetDir = options.userDataDir
        || (options.channel ? defaultUserDataDirForChannel(options.channel, options.platform, options.env) : undefined);

    if (!targetDir) {
        throw new CdpAttachError({
            code: "DEVTOOLS_ACTIVE_PORT_NOT_FOUND",
            category: "not_found",
            retryable: false,
            message: `当前平台（${options.platform}）没有通道 ${options.channel ?? "unknown"} 的默认用户数据目录映射。`,
            hint: "请显式传入 userDataDir 参数或完整 ws:// 调试端点。",
            channel: options.channel,
            connectionMode: "devtools-active-port",
            sourceKind: "devtools-active-port",
        });
    }

    const parsed = await readDevToolsActivePortFile(targetDir);
    if (!parsed) {
        throw new CdpAttachError({
            code: "DEVTOOLS_ACTIVE_PORT_NOT_FOUND",
            category: "not_found",
            retryable: true,
            message: `未找到 ${options.channel ? `${options.channel} 的 ` : ""}DevToolsActivePort 文件。`,
            hint: "请在目标 Chrome/Edge 地址栏打开 chrome://inspect/#remote-debugging，勾选“Allow remote debugging for this browser instance”后再重试（部分首次开启场景需重启一次浏览器生成文件）。",
            channel: options.channel,
            connectionMode: "devtools-active-port",
            sourceKind: "devtools-active-port",
        });
    }

    if (options.expectedPort !== undefined && parsed.port !== options.expectedPort) {
        throw new CdpAttachError({
            code: "INVALID_PARAMS",
            category: "validation",
            retryable: false,
            message: `DevToolsActivePort 记录端口为 ${parsed.port}，与显式传入的 port=${options.expectedPort} 不一致。`,
            hint: `请移除 port 参数改由 browser="${options.channel ?? "chrome"}" 自动读取，或把 port 改为 ${parsed.port}。`,
            channel: options.channel,
            port: options.expectedPort,
            connectionMode: "devtools-active-port",
            sourceKind: "devtools-active-port",
        });
    }

    const wsEndpoint = `ws://127.0.0.1:${parsed.port}${parsed.wsPath}`;
    return {
        wsEndpoint,
        displayEndpoint: sanitizeCdpEndpointForDisplay(wsEndpoint),
        connectionMode: "devtools-active-port",
        port: parsed.port,
        channel: options.channel,
        fromDevToolsActivePort: true,
        defaultSyncStorage: false,
    };
}

export function classifyCdpAttachError(error: unknown): CdpAttachErrorDetails {
    if (error instanceof CdpAttachError) {
        return {
            ...error.details,
            message: sanitizeErrorMessageForDisplay(error.details.message),
        };
    }
    const raw = error instanceof Error ? error.message : String(error);
    if (/timeout|timed out/i.test(raw)) {
        return {
            code: "CONNECT_TIMEOUT",
            category: "timeout",
            retryable: true,
            message: "CDP 浏览器附着或初始化超时。",
            hint: "若连接的是 Chrome 内置远程调试，请检查 Chrome 窗口授权与调试服务状态后重试。",
        };
    }
    if (/403|rejected|forbidden|denied/i.test(raw)) {
        return {
            code: "PERMISSION_DENIED",
            category: "permission",
            retryable: false,
            message: "目标浏览器拒绝了本次远程调试连接。",
            hint: "需要由用户主动确认远程调试授权后再重新发起附着。",
        };
    }
    if (/ECONNREFUSED|ENOTFOUND|ECONNRESET|EHOSTUNREACH|socket/i.test(raw)) {
        const errCode = raw.match(/\b(ECONNREFUSED|ENOTFOUND|ECONNRESET|EHOSTUNREACH)\b/i)?.[1]?.toUpperCase();
        return {
            code: "ENDPOINT_UNREACHABLE",
            category: "network",
            retryable: true,
            message: `无法连接到目标 CDP 调试端点${errCode ? `（${errCode}）` : ""}。`,
            hint: "请确认目标浏览器正在运行且已开启远程调试端口。",
        };
    }
    return {
        code: "PROTOCOL_ERROR",
        category: "protocol",
        retryable: false,
        message: "CDP 浏览器附着失败（协议或会话状态异常）。",
        hint: "请检查目标端点是否为有效的 Chromium/Chrome DevTools Protocol 服务后重试。",
    };
}

export function formatCdpAttachErrorResult(error: unknown, startMs?: number): {
    content: Array<{ type: "text"; text: string }>;
    structuredContent: { ok: false; error: CdpAttachErrorDetails };
} {
    const details = classifyCdpAttachError(error);
    const lines = [
        `### CDP 浏览器附着未成功（${details.code}）`,
        "",
        `- **原因**：${details.message}`,
        `- **分类**：\`${details.category}\` ｜ **可重试**：${details.retryable ? "是" : "否"}`,
    ];
    if (details.channel) lines.push(`- **浏览器通道**：\`${details.channel}\``);
    if (details.port !== undefined) lines.push(`- **目标端口**：\`${details.port}\``);
    if (details.connectionMode) lines.push(`- **连接模式**：\`${details.connectionMode}\``);
    lines.push(`- **下一步建议**：${details.hint}`);

    const base = {
        content: [{ type: "text" as const, text: lines.join("\n") }],
        structuredContent: { ok: false as const, error: details },
    };
    return startMs !== undefined ? appendTiming(base, startMs) : base;
}
