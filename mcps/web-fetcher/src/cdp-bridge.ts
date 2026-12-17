import crypto from "crypto";
import http from "http";
import https from "https";
import type net from "net";
import type { Browser } from "playwright";
import {
    CdpAttachError,
    resolveCdpEndpoint,
    sanitizeTargetUrlForDiagnostics,
    type CdpBrowserChannel,
    type CdpConnectionMode,
    type ResolveCdpEndpointParams,
    type ResolvedCdpEndpoint,
} from "./cdp-endpoint.js";

export interface SkippedCdpTarget {
    targetId?: string;
    url?: string;
    reason: "unresponsive-during-attach";
}

export interface CdpConnectionDiagnostics {
    connectionMode: CdpConnectionMode;
    displayEndpoint: string;
    port?: number;
    channel?: CdpBrowserChannel;
    fromDevToolsActivePort: boolean;
    defaultSyncStorage: boolean;
    transport: "local-bridge";
    handshakeMs: number;
    attachMs: number;
    preservedBrowserDefaults: boolean;
    skippedTargets: SkippedCdpTarget[];
}

export interface ControlledCdpConnection {
    browser: Browser;
    connectionMode: CdpConnectionMode;
    endpoint: string;
    port?: number;
    defaultSyncStorage: boolean;
    diagnostics: CdpConnectionDiagnostics;
    /** 幂等断开本次 CDP 连接并物理释放上游与本地桥 socket（绝不关闭外部浏览器进程） */
    dispose: () => Promise<void>;
}

export interface ConnectControlledCdpParams extends ResolveCdpEndpointParams {
    /** 总连接超时毫秒数（含等待用户点击 Chrome Allow 弹窗），默认 45000，上限 90000 */
    timeoutMs?: number;
    /** 初始化阶段单个忙/休眠标签页宽限毫秒数，默认 2000；设为 0 禁用 */
    initPageGraceMs?: number;
    /** 为 true 时拦截 Browser.setDownloadBehavior，避免覆写用户日常浏览器下载设置 */
    preserveBrowserDefaults?: boolean;
    signal?: AbortSignal;
}

const DEFAULT_TIMEOUT_MS = 45_000;
const MIN_TIMEOUT_MS = 1_000;
const MAX_TIMEOUT_MS = 90_000;
const DEFAULT_INIT_PAGE_GRACE_MS = 2_000;
const MAX_INIT_PAGE_GRACE_MS = 15_000;
const WS_MAGIC_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const INTERNAL_CDP_ID_BASE = 900_000_000;
const MAX_WS_PAYLOAD_BYTES = 256 * 1024 * 1024;

const ALLOWED_WS_OPCODES = new Set([0x0, 0x1, 0x2, 0x8, 0x9, 0xa]);

function encodeWsFrame(opcode: number, payload: Buffer, masked: boolean): Buffer {
    const len = payload.length;
    const maskBit = masked ? 0x80 : 0;
    let headerLen: number;
    if (len < 126) headerLen = 2;
    else if (len < 65_536) headerLen = 4;
    else headerLen = 10;

    const frame = Buffer.allocUnsafe(headerLen + (masked ? 4 : 0) + len);
    frame[0] = 0x80 | (opcode & 0x0f);
    if (len < 126) {
        frame[1] = maskBit | len;
    } else if (len < 65_536) {
        frame[1] = maskBit | 126;
        frame.writeUInt16BE(len, 2);
    } else {
        frame[1] = maskBit | 127;
        frame.writeBigUInt64BE(BigInt(len), 2);
    }

    if (masked) {
        const mask = crypto.randomBytes(4);
        mask.copy(frame, headerLen);
        const bodyOffset = headerLen + 4;
        for (let i = 0; i < len; i++) {
            frame[bodyOffset + i] = payload[i] ^ mask[i & 3];
        }
    } else {
        payload.copy(frame, headerLen);
    }
    return frame;
}

function writeWsFrame(socket: net.Socket, opcode: number, payload: Buffer, masked: boolean): boolean {
    if (!masked && payload.length >= 65_536) {
        const header = Buffer.allocUnsafe(10);
        header[0] = 0x80 | (opcode & 0x0f);
        header[1] = 127;
        header.writeBigUInt64BE(BigInt(payload.length), 2);
        socket.cork();
        try {
            socket.write(header);
            return socket.write(payload);
        } finally {
            socket.uncork();
        }
    }
    return socket.write(encodeWsFrame(opcode, payload, masked));
}

function createWsFrameReader(onFrame: (opcode: number, payload: Buffer) => void, onProtocolError: () => void) {
    let chunks: Buffer[] = [];
    let headOffset = 0;
    let bufferedBytes = 0;
    let fragmentedOpcode = 0;
    let fragmentedChunks: Buffer[] = [];
    let fragmentedBytes = 0;
    let failed = false;

    const fail = () => {
        if (failed) return;
        failed = true;
        chunks = [];
        headOffset = 0;
        bufferedBytes = 0;
        fragmentedOpcode = 0;
        fragmentedChunks = [];
        fragmentedBytes = 0;
        onProtocolError();
    };

    const peekByte = (index: number): number => {
        let remaining = index + headOffset;
        for (let i = 0; i < chunks.length; i++) {
            const c = chunks[i];
            if (remaining < c.length) return c[remaining];
            remaining -= c.length;
        }
        return 0;
    };

    const discardBytes = (length: number) => {
        let left = length;
        while (left > 0) {
            const cur = chunks[0];
            const avail = cur.length - headOffset;
            const take = Math.min(avail, left);
            headOffset += take;
            bufferedBytes -= take;
            left -= take;
            if (headOffset >= cur.length) {
                chunks.shift();
                headOffset = 0;
            }
        }
        if (bufferedBytes === 0) {
            chunks = [];
            headOffset = 0;
        }
    };

    const readBytes = (length: number): Buffer => {
        if (length === 0) return Buffer.alloc(0);
        const first = chunks[0];
        const availInFirst = first.length - headOffset;
        if (availInFirst >= length) {
            const out = Buffer.from(first.subarray(headOffset, headOffset + length));
            headOffset += length;
            bufferedBytes -= length;
            if (headOffset >= first.length) {
                chunks.shift();
                headOffset = 0;
            }
            if (bufferedBytes === 0) {
                chunks = [];
                headOffset = 0;
            }
            return out;
        }
        const out = Buffer.allocUnsafe(length);
        let written = 0;
        while (written < length) {
            const cur = chunks[0];
            const avail = cur.length - headOffset;
            const take = Math.min(avail, length - written);
            cur.copy(out, written, headOffset, headOffset + take);
            written += take;
            headOffset += take;
            bufferedBytes -= take;
            if (headOffset >= cur.length) {
                chunks.shift();
                headOffset = 0;
            }
        }
        if (bufferedBytes === 0) {
            chunks = [];
            headOffset = 0;
        }
        return out;
    };

    return (chunk: Buffer) => {
        if (failed || !chunk.length) return;
        chunks.push(chunk);
        bufferedBytes += chunk.length;

        while (bufferedBytes >= 2) {
            const b0 = peekByte(0);
            const b1 = peekByte(1);
            if ((b0 & 0x70) !== 0) {
                fail();
                return;
            }
            const fin = (b0 & 0x80) !== 0;
            const opcode = b0 & 0x0f;
            if (!ALLOWED_WS_OPCODES.has(opcode)) {
                fail();
                return;
            }
            const masked = (b1 & 0x80) !== 0;
            let payloadLen = b1 & 0x7f;
            let offset = 2;

            if (payloadLen === 126) {
                if (bufferedBytes < 4) return;
                payloadLen = (peekByte(2) << 8) | peekByte(3);
                offset = 4;
            } else if (payloadLen === 127) {
                if (bufferedBytes < 10) return;
                if ((peekByte(2) & 0x80) !== 0) {
                    fail();
                    return;
                }
                let bigLen = 0n;
                for (let i = 0; i < 8; i++) {
                    bigLen = (bigLen << 8n) | BigInt(peekByte(2 + i));
                }
                if (bigLen > BigInt(MAX_WS_PAYLOAD_BYTES)) {
                    fail();
                    return;
                }
                payloadLen = Number(bigLen);
                offset = 10;
            }

            if (opcode >= 0x8 && (!fin || payloadLen > 125)) {
                fail();
                return;
            }
            if (payloadLen > MAX_WS_PAYLOAD_BYTES) {
                fail();
                return;
            }

            const maskLen = masked ? 4 : 0;
            if (bufferedBytes < offset + maskLen + payloadLen) return;

            discardBytes(offset);
            const mask = masked ? readBytes(4) : null;
            const payload = readBytes(payloadLen);

            if (mask) {
                for (let i = 0; i < payload.length; i++) {
                    payload[i] ^= mask[i & 3];
                }
            }

            if (opcode >= 0x8) {
                try {
                    onFrame(opcode, payload);
                } catch {
                    fail();
                    return;
                }
                continue;
            }

            if (opcode !== 0) {
                if (fragmentedOpcode !== 0) {
                    fail();
                    return;
                }
                fragmentedOpcode = opcode;
                fragmentedChunks = [payload];
                fragmentedBytes = payload.length;
            } else {
                if (!fragmentedOpcode) {
                    fail();
                    return;
                }
                fragmentedBytes += payload.length;
                if (fragmentedBytes > MAX_WS_PAYLOAD_BYTES) {
                    fail();
                    return;
                }
                fragmentedChunks.push(payload);
            }

            if (fin) {
                const full = fragmentedChunks.length === 1 ? fragmentedChunks[0] : Buffer.concat(fragmentedChunks, fragmentedBytes);
                const finalOpcode = fragmentedOpcode;
                fragmentedOpcode = 0;
                fragmentedChunks = [];
                fragmentedBytes = 0;
                try {
                    onFrame(finalOpcode, full);
                } catch {
                    fail();
                    return;
                }
            }
        }
    };
}

function forceCloseSocket(socket: net.Socket | null | undefined, sendWsClose: boolean, masked: boolean): Promise<void> {
    if (!socket || socket.destroyed) return Promise.resolve();
    return new Promise<void>(resolve => {
        let done = false;
        const finish = () => {
            if (done) return;
            done = true;
            clearTimeout(destroyTimer);
            resolve();
        };
        socket.once("close", finish);
        if (sendWsClose && socket.writable) {
            try {
                socket.write(encodeWsFrame(0x8, Buffer.alloc(0), masked));
            } catch {
                // ignore
            }
        }
        try {
            socket.end();
        } catch {
            // ignore
        }
        const destroyTimer = setTimeout(() => {
            if (!socket.destroyed) {
                if (typeof (socket as any).resetAndDestroy === "function") {
                    (socket as any).resetAndDestroy();
                } else {
                    socket.destroy();
                }
            }
            finish();
        }, 80);
        destroyTimer.unref?.();
    });
}

interface RawUpstreamWebSocket {
    sendText: (text: string) => boolean;
    onMessage: (listener: (text: string) => void) => void;
    onClose: (listener: () => void) => void;
    onDrain: (listener: () => void) => void;
    pause: () => void;
    resume: () => void;
    close: () => Promise<void>;
    isOpen: () => boolean;
}

/**
 * 使用 Node 原生 http/https Upgrade 建立单条上游 CDP WebSocket 连接：
 * - 不发送 perMessageDeflate 与 Origin 头，完全兼容 Chrome 144+/159 内置远程调试；
 * - 精准捕获 HTTP 403 / 404 响应状态码（区分用户点 Cancel 拒绝 vs 端口错误）；
 * - 持有底层 net.Socket 物理句柄，dispose/超时时可在 80ms 内硬销毁，绝不因静默对端泄露上游连接。
 */
async function openUpstreamRawWebSocket(
    resolved: ResolvedCdpEndpoint,
    timeoutMs: number,
    signal?: AbortSignal,
): Promise<RawUpstreamWebSocket> {
    if (signal?.aborted) {
        throw new CdpAttachError({
            code: "CONNECT_TIMEOUT",
            category: "timeout",
            retryable: true,
            message: "附着请求在建立 WebSocket 连接前已被取消。",
            hint: "如需继续附着，请重新发起调用。",
            channel: resolved.channel,
            connectionMode: resolved.connectionMode,
            port: resolved.port,
        }, signal.reason);
    }

    const parsed = new URL(resolved.wsEndpoint);
    const isSecure = parsed.protocol === "wss:";
    const client = isSecure ? https : http;
    const wsKey = crypto.randomBytes(16).toString("base64");
    const expectedAccept = crypto.createHash("sha1").update(wsKey + WS_MAGIC_GUID).digest("base64");

    return await new Promise<RawUpstreamWebSocket>((resolve, reject) => {
        let settled = false;
        let upgradedSocket: net.Socket | null = null;

        const req = client.request({
            hostname: parsed.hostname.replace(/^\[|\]$/g, ""),
            port: parsed.port ? Number(parsed.port) : (isSecure ? 443 : 80),
            path: `${parsed.pathname}${parsed.search}`,
            method: "GET",
            headers: {
                Host: parsed.host,
                Upgrade: "websocket",
                Connection: "Upgrade",
                "Sec-WebSocket-Key": wsKey,
                "Sec-WebSocket-Version": "13",
            },
        });

        const cleanupHandshake = () => {
            clearTimeout(timer);
            signal?.removeEventListener("abort", onAbort);
        };

        const rejectHandshake = (err: CdpAttachError) => {
            if (settled) return;
            settled = true;
            cleanupHandshake();
            try { req.destroy(); } catch { /* ignore */ }
            if (upgradedSocket && !upgradedSocket.destroyed) {
                try { upgradedSocket.destroy(); } catch { /* ignore */ }
            }
            reject(err);
        };

        const onAbort = () => {
            rejectHandshake(new CdpAttachError({
                code: "CONNECT_TIMEOUT",
                category: "timeout",
                retryable: true,
                message: "CDP 附着握手在完成前已被取消。",
                hint: "如需继续附着，请重新发起调用。",
                channel: resolved.channel,
                connectionMode: resolved.connectionMode,
                port: resolved.port,
                sourceKind: resolved.fromDevToolsActivePort ? "devtools-active-port" : "endpoint",
            }, signal?.reason));
        };

        const timer = setTimeout(() => {
            if (resolved.connectionMode === "devtools-active-port" || resolved.connectionMode === "direct-ws") {
                rejectHandshake(new CdpAttachError({
                    code: "APPROVAL_TIMEOUT",
                    category: "timeout",
                    retryable: true,
                    message: `等待浏览器远程调试握手超时（${Math.round(timeoutMs / 1000)} 秒）。`,
                    hint: "新版 Chrome 内置远程调试（chrome://inspect/#remote-debugging）在建立连接时可能等待浏览器侧确认授权或调试服务未就绪；请检查 Chrome 窗口与调试状态后再重试。",
                    channel: resolved.channel,
                    connectionMode: resolved.connectionMode,
                    port: resolved.port,
                    sourceKind: resolved.fromDevToolsActivePort ? "devtools-active-port" : "endpoint",
                }));
            } else {
                rejectHandshake(new CdpAttachError({
                    code: "CONNECT_TIMEOUT",
                    category: "timeout",
                    retryable: true,
                    message: `连接 CDP WebSocket 超时（${Math.round(timeoutMs / 1000)} 秒）。`,
                    hint: "请确认目标浏览器未卡死且远程调试端口正常响应后重试。",
                    channel: resolved.channel,
                    connectionMode: resolved.connectionMode,
                    port: resolved.port,
                    sourceKind: "endpoint",
                }));
            }
        }, timeoutMs);
        timer.unref?.();

        signal?.addEventListener("abort", onAbort, { once: true });

        req.on("response", res => {
            const status = res.statusCode ?? 0;
            // Immediately terminate handshake on non-101 status; never await body end and never echo upstream body
            try { res.resume(); } catch { /* ignore */ }
            try { res.destroy(); } catch { /* ignore */ }

            if (status === 403) {
                rejectHandshake(new CdpAttachError({
                    code: "PERMISSION_DENIED",
                    category: "permission",
                    retryable: false,
                    message: "目标浏览器拒绝了本次远程调试连接（HTTP 403）。",
                    hint: "需要由用户主动在 Chrome 确认远程调试授权（chrome://inspect/#remote-debugging 并允许该次连接）后，再重新发起附着。",
                    channel: resolved.channel,
                    connectionMode: resolved.connectionMode,
                    port: resolved.port,
                    sourceKind: resolved.fromDevToolsActivePort ? "devtools-active-port" : "endpoint",
                }));
                return;
            }
            if (status === 404) {
                rejectHandshake(new CdpAttachError({
                    code: resolved.fromDevToolsActivePort ? "STALE_DEVTOOLS_ACTIVE_PORT" : "PROTOCOL_ERROR",
                    category: resolved.fromDevToolsActivePort ? "not_found" : "protocol",
                    retryable: true,
                    message: `目标 WebSocket 路径返回 HTTP 404（${resolved.displayEndpoint}）。`,
                    hint: resolved.fromDevToolsActivePort
                        ? "DevToolsActivePort 中的路径可能已过期，请在 chrome://inspect/#remote-debugging 重新开关远程调试后重试。"
                        : "请确认 ws:// 端点中的 /devtools/browser/<id> 路径与当前运行浏览器一致。",
                    channel: resolved.channel,
                    connectionMode: resolved.connectionMode,
                    port: resolved.port,
                    sourceKind: resolved.fromDevToolsActivePort ? "devtools-active-port" : "endpoint",
                }));
                return;
            }
            rejectHandshake(new CdpAttachError({
                code: "PROTOCOL_ERROR",
                category: "protocol",
                retryable: false,
                message: `CDP WebSocket 升级失败，服务端返回 HTTP ${status}。`,
                hint: "请确认目标端点是有效的 Chrome/Chromium DevTools WebSocket 服务。",
                channel: resolved.channel,
                connectionMode: resolved.connectionMode,
                port: resolved.port,
                sourceKind: resolved.fromDevToolsActivePort ? "devtools-active-port" : "endpoint",
            }));
        });

        req.on("error", (err: NodeJS.ErrnoException) => {
            const code = err.code || "";
            if (code === "ECONNREFUSED" || code === "ENOTFOUND" || code === "EHOSTUNREACH" || code === "ECONNRESET") {
                if (resolved.fromDevToolsActivePort) {
                    rejectHandshake(new CdpAttachError({
                        code: "STALE_DEVTOOLS_ACTIVE_PORT",
                        category: "network",
                        retryable: true,
                        message: `读取到 DevToolsActivePort（端口 ${resolved.port ?? "unknown"}），但该端口已无浏览器监听（${code}，疑似关闭调试或退出 Chrome 后残留的旧文件）。`,
                        hint: "请打开目标 Chrome 访问 chrome://inspect/#remote-debugging，确认“Allow remote debugging for this browser instance”处于勾选状态并显示 Server running 后再试。",
                        channel: resolved.channel,
                        connectionMode: resolved.connectionMode,
                        port: resolved.port,
                        sourceKind: "devtools-active-port",
                    }, err));
                    return;
                }
                rejectHandshake(new CdpAttachError({
                    code: "ENDPOINT_UNREACHABLE",
                    category: "network",
                    retryable: true,
                    message: `无法连接到 CDP WebSocket 端点 ${resolved.displayEndpoint}（${code}）。`,
                    hint: "请确认目标浏览器正在运行且远程调试端口与路径正确。",
                    channel: resolved.channel,
                    connectionMode: resolved.connectionMode,
                    port: resolved.port,
                    sourceKind: "endpoint",
                }, err));
                return;
            }
            rejectHandshake(new CdpAttachError({
                code: "PROTOCOL_ERROR",
                category: "protocol",
                retryable: true,
                message: `CDP WebSocket 握手连接异常（${code || "SOCKET_ERROR"}）。`,
                hint: "请确认目标端点有效且浏览器运行正常后重试。",
                channel: resolved.channel,
                connectionMode: resolved.connectionMode,
                port: resolved.port,
                sourceKind: resolved.fromDevToolsActivePort ? "devtools-active-port" : "endpoint",
            }, err));
        });

        req.on("upgrade", (res, socket, head) => {
            upgradedSocket = socket as net.Socket;
            const earlySocketError = () => {
                try { upgradedSocket?.destroy(); } catch { /* ignore */ }
            };
            upgradedSocket.on("error", earlySocketError);
            const accept = res.headers["sec-websocket-accept"];
            if (accept !== expectedAccept) {
                rejectHandshake(new CdpAttachError({
                    code: "PROTOCOL_ERROR",
                    category: "protocol",
                    retryable: false,
                    message: "CDP WebSocket 握手校验失败（Sec-WebSocket-Accept 不匹配）。",
                    hint: "请确认目标端口运行的是标准 Chrome DevTools Protocol 服务。",
                    channel: resolved.channel,
                    connectionMode: resolved.connectionMode,
                    port: resolved.port,
                }));
                return;
            }

            if (settled) {
                upgradedSocket.destroy();
                return;
            }
            settled = true;
            cleanupHandshake();
            upgradedSocket.setNoDelay(true);

            let open = true;
            let closePromise: Promise<void> | undefined;
            const messageListeners: Array<(text: string) => void> = [];
            const closeListeners: Array<() => void> = [];

            const emitClose = () => {
                if (!open) return;
                open = false;
                for (const fn of closeListeners) {
                    try { fn(); } catch { /* ignore */ }
                }
            };

            const close = (): Promise<void> => {
                if (closePromise) return closePromise;
                const wasOpen = open;
                emitClose();
                closePromise = forceCloseSocket(upgradedSocket, wasOpen, true);
                return closePromise;
            };

            const reader = createWsFrameReader(
                (opcode, payload) => {
                    if (opcode === 0x8) {
                        void close();
                        return;
                    }
                    if (opcode === 0x9) {
                        if (open && upgradedSocket && !upgradedSocket.destroyed && upgradedSocket.writable) {
                            try {
                                upgradedSocket.write(encodeWsFrame(0xa, payload, true));
                            } catch { /* ignore */ }
                        }
                        return;
                    }
                    if (opcode === 0xa) return;
                    if (opcode !== 0x1) return;
                    const text = payload.toString("utf8");
                    for (const fn of messageListeners) {
                        try { fn(text); } catch { /* ignore */ }
                    }
                },
                () => {
                    void close();
                },
            );

            upgradedSocket.removeListener("error", earlySocketError);
            upgradedSocket.on("data", reader);
            upgradedSocket.on("close", emitClose);
            upgradedSocket.on("error", () => void close());

            const handle: RawUpstreamWebSocket = {
                sendText: (text: string): boolean => {
                    if (!open || !upgradedSocket || upgradedSocket.destroyed || !upgradedSocket.writable) return true;
                    try {
                        return writeWsFrame(upgradedSocket, 0x1, Buffer.from(text, "utf8"), true);
                    } catch {
                        void close();
                        return true;
                    }
                },
                onMessage: (listener) => {
                    messageListeners.push(listener);
                },
                onClose: (listener) => {
                    if (!open) {
                        listener();
                        return;
                    }
                    closeListeners.push(listener);
                },
                onDrain: (listener) => {
                    if (!open || !upgradedSocket || upgradedSocket.destroyed) {
                        listener();
                        return;
                    }
                    upgradedSocket.once("drain", listener);
                },
                pause: () => {
                    if (upgradedSocket && !upgradedSocket.destroyed) {
                        upgradedSocket.pause();
                    }
                },
                resume: () => {
                    if (open && upgradedSocket && !upgradedSocket.destroyed) {
                        upgradedSocket.resume();
                    }
                },
                close,
                isOpen: () => open && Boolean(upgradedSocket && !upgradedSocket.destroyed),
            };

            resolve(handle);
            if (head && head.length) {
                queueMicrotask(() => reader(head));
            }
        });

        req.end();
    });
}

interface EphemeralBridgeHandle {
    localWsUrl: string;
    skippedTargets: SkippedCdpTarget[];
    markInitialized: () => void;
    close: () => Promise<void>;
}

async function createEphemeralCdpBridge(
    upstream: RawUpstreamWebSocket,
    options: {
        initPageGraceMs: number;
        preserveBrowserDefaults: boolean;
    },
): Promise<EphemeralBridgeHandle> {
    if (!upstream.isOpen()) {
        throw new Error("upstream WebSocket closed before local CDP bridge initialized");
    }
    const token = crypto.randomBytes(16).toString("hex");
    const expectedPath = `/devtools/browser/${token}`;

    let clientSocket: net.Socket | null = null;
    let initializing = true;
    let closed = false;
    let closePromise: Promise<void> | null = null;
    let nextInternalId = INTERNAL_CDP_ID_BASE;

    const skippedTargets: SkippedCdpTarget[] = [];
    const attachedTargets = new Map<string, { targetId?: string; type?: string; url?: string }>();
    const pendingInitSessions = new Map<string, { ids: Set<number>; timer: ReturnType<typeof setTimeout> }>();
    const abortedSessions = new Set<string>();
    const internalIds = new Set<number>();

    let upstreamPausedForBackpressure = false;
    const sendRawTextToClient = (rawText: string) => {
        if (!clientSocket || clientSocket.destroyed || !clientSocket.writable) return;
        try {
            const ok = writeWsFrame(clientSocket, 0x1, Buffer.from(rawText, "utf8"), false);
            if (!ok && !upstreamPausedForBackpressure && clientSocket && !clientSocket.destroyed) {
                upstreamPausedForBackpressure = true;
                upstream.pause();
                clientSocket.once("drain", () => {
                    upstreamPausedForBackpressure = false;
                    if (!closed) upstream.resume();
                });
            }
        } catch {
            // ignore write error during shutdown
        }
    };

    const sendToClient = (payload: Record<string, unknown>) => {
        sendRawTextToClient(JSON.stringify(payload));
    };

    const clearAllInitTimers = () => {
        for (const entry of pendingInitSessions.values()) {
            clearTimeout(entry.timer);
        }
        pendingInitSessions.clear();
    };

    const armInitTimer = (sessionId: string, tracker: { ids: Set<number>; timer: ReturnType<typeof setTimeout> }) => {
        clearTimeout(tracker.timer);
        tracker.timer = setTimeout(() => {
            if (!initializing || !pendingInitSessions.has(sessionId)) return;
            abortedSessions.add(sessionId);
            const info = attachedTargets.get(sessionId);
            skippedTargets.push({
                targetId: info?.targetId,
                url: sanitizeTargetUrlForDiagnostics(info?.url),
                reason: "unresponsive-during-attach",
            });
            sendToClient({
                method: "Target.detachedFromTarget",
                params: { sessionId, targetId: info?.targetId },
            });
            for (const pendingId of tracker.ids) {
                sendToClient({
                    id: pendingId,
                    sessionId,
                    error: { code: -32001, message: "Target unresponsive during attach grace period" },
                });
            }
            pendingInitSessions.delete(sessionId);
            // Detach CDP session upstream only — never close the user's browser tab
            if (upstream.isOpen()) {
                const detachId = ++nextInternalId;
                internalIds.add(detachId);
                upstream.sendText(JSON.stringify({
                    id: detachId,
                    method: "Target.detachFromTarget",
                    params: { sessionId },
                }));
            }
        }, options.initPageGraceMs);
        tracker.timer.unref?.();
    };

    const server = http.createServer((_req, res) => {
        res.writeHead(404, { Connection: "close" });
        res.end();
    });

    const close = (): Promise<void> => {
        if (closePromise) return closePromise;
        closePromise = (async () => {
            if (closed) return;
            closed = true;
            initializing = false;
            clearAllInitTimers();
            attachedTargets.clear();

            const sock = clientSocket;
            clientSocket = null;
            await Promise.all([
                forceCloseSocket(sock, true, false),
                upstream.close(),
                new Promise<void>(resolve => {
                    try {
                        server.close(() => resolve());
                        (server as any).closeAllConnections?.();
                    } catch {
                        resolve();
                    }
                }),
            ]);
        })();
        return closePromise;
    };

    server.on("upgrade", (req, socket, head) => {
        const netSocket = socket as net.Socket;
        // Attach error listener immediately so EPIPE/ECONNRESET on 403/400/101 writes can never crash the process
        netSocket.on("error", () => {
            if (clientSocket === netSocket) {
                void close();
            } else {
                try { netSocket.destroy(); } catch { /* ignore */ }
            }
        });

        if (closed || clientSocket || req.url !== expectedPath) {
            try {
                netSocket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
            } catch {
                // ignore
            }
            netSocket.destroy();
            return;
        }

        const wsKey = req.headers["sec-websocket-key"];
        if (typeof wsKey !== "string" || !wsKey) {
            try {
                netSocket.write("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
            } catch {
                // ignore
            }
            netSocket.destroy();
            return;
        }

        const accept = crypto.createHash("sha1").update(wsKey + WS_MAGIC_GUID).digest("base64");
        netSocket.setNoDelay(true);
        try {
            netSocket.write(
                "HTTP/1.1 101 Switching Protocols\r\n" +
                "Upgrade: websocket\r\n" +
                "Connection: Upgrade\r\n" +
                `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
            );
        } catch {
            netSocket.destroy();
            return;
        }

        clientSocket = netSocket;
        // Single-use loopback bridge: immediately stop accepting any second connection
        try {
            server.close();
        } catch {
            // ignore
        }

        let clientPausedForBackpressure = false;
        const forwardToUpstream = (rawText: string) => {
            if (!upstream.isOpen()) return;
            const ok = upstream.sendText(rawText);
            if (!ok && !clientPausedForBackpressure && !netSocket.destroyed) {
                clientPausedForBackpressure = true;
                netSocket.pause();
                upstream.onDrain(() => {
                    clientPausedForBackpressure = false;
                    if (!closed && !netSocket.destroyed) netSocket.resume();
                });
            }
        };

        const reader = createWsFrameReader(
            (opcode, payload) => {
                if (opcode === 0x8) {
                    void close();
                    return;
                }
                if (opcode === 0x9) {
                    if (!netSocket.destroyed && netSocket.writable) {
                        try { netSocket.write(encodeWsFrame(0xa, payload, false)); } catch { /* ignore */ }
                    }
                    return;
                }
                if (opcode === 0xa) return;
                if (opcode !== 0x1) return;

                const text = payload.toString("utf8");
                // Fast zero-parse pass-through for steady-state traffic unless guarded method names appear
                if (
                    !initializing
                    && abortedSessions.size === 0
                    && (!options.preserveBrowserDefaults || (!text.includes("Browser.close") && !text.includes("Browser.setDownloadBehavior")))
                ) {
                    forwardToUpstream(text);
                    return;
                }

                let msg: any;
                try {
                    msg = JSON.parse(text);
                } catch {
                    return;
                }

                // Preserve user's personal Chrome configuration & prevent accidental Browser.close when attaching externally
                if (options.preserveBrowserDefaults && msg.method === "Browser.setDownloadBehavior" && typeof msg.id === "number") {
                    sendToClient({
                        id: msg.id,
                        ...(typeof msg.sessionId === "string" ? { sessionId: msg.sessionId } : {}),
                        result: {},
                    });
                    return;
                }
                if (options.preserveBrowserDefaults && msg.method === "Browser.close") {
                    if (typeof msg.id === "number") {
                        sendToClient({
                            id: msg.id,
                            ...(typeof msg.sessionId === "string" ? { sessionId: msg.sessionId } : {}),
                            error: { code: -32000, message: "Browser.close is blocked on external attached browser" },
                        });
                    }
                    return;
                }

                // Symmetric rejection for sessions already detached during attach grace period (even post-init)
                if (typeof msg.sessionId === "string" && abortedSessions.has(msg.sessionId)) {
                    if (typeof msg.id === "number") {
                        sendToClient({
                            id: msg.id,
                            sessionId: msg.sessionId,
                            error: { code: -32001, message: "Target unresponsive during attach grace period" },
                        });
                    }
                    return;
                }

                // Guard connectOverCDP initialization against sleeping/busy pre-existing pages (#42882/#44052)
                if (initializing && options.initPageGraceMs > 0 && typeof msg.sessionId === "string" && typeof msg.id === "number") {
                    const sessionId = msg.sessionId;
                    let tracker = pendingInitSessions.get(sessionId);
                    const targetInfo = attachedTargets.get(sessionId);
                    if (!tracker && targetInfo?.type === "page") {
                        tracker = { ids: new Set<number>(), timer: undefined as any };
                        pendingInitSessions.set(sessionId, tracker);
                        armInitTimer(sessionId, tracker);
                    }
                    if (tracker) tracker.ids.add(msg.id);
                }

                forwardToUpstream(text);
            },
            () => {
                void close();
            },
        );

        netSocket.on("data", reader);
        netSocket.on("close", () => void close());
        if (head && head.length) {
            queueMicrotask(() => reader(head));
        }
    });

    upstream.onMessage((text: string) => {
        if (closed) return;
        // Fast zero-parse / zero-stringify pass-through for steady-state traffic (avoids O(N) JSON round-trip on 10MB+ screenshots/DOM)
        if (!initializing && internalIds.size === 0 && abortedSessions.size === 0) {
            sendRawTextToClient(text);
            return;
        }

        let msg: any;
        try {
            msg = JSON.parse(text);
        } catch {
            return;
        }
        if (typeof msg.id === "number" && internalIds.delete(msg.id)) return;

        if (msg.method === "Target.attachedToTarget" && typeof msg.params?.sessionId === "string") {
            if (initializing) {
                attachedTargets.set(msg.params.sessionId, {
                    targetId: msg.params.targetInfo?.targetId,
                    type: msg.params.targetInfo?.type,
                    url: msg.params.targetInfo?.url,
                });
            }
        } else if (msg.method === "Target.detachedFromTarget" && typeof msg.params?.sessionId === "string") {
            const detachedSid = msg.params.sessionId;
            const tracker = pendingInitSessions.get(detachedSid);
            if (tracker) {
                clearTimeout(tracker.timer);
                pendingInitSessions.delete(detachedSid);
            }
            attachedTargets.delete(detachedSid);
            // Deduplicate upstream detach event after bridge already emitted synthetic Target.detachedFromTarget
            if (abortedSessions.delete(detachedSid)) {
                return;
            }
        }

        if (typeof msg.sessionId === "string" && abortedSessions.has(msg.sessionId)) return;

        if (initializing && typeof msg.sessionId === "string" && typeof msg.id === "number") {
            const tracker = pendingInitSessions.get(msg.sessionId);
            if (tracker) {
                tracker.ids.delete(msg.id);
                if (tracker.ids.size === 0) {
                    clearTimeout(tracker.timer);
                    pendingInitSessions.delete(msg.sessionId);
                } else {
                    // Keep grace guard alive while remaining concurrent init commands on this page are still pending
                    armInitTimer(msg.sessionId, tracker);
                }
            }
        }

        sendRawTextToClient(text);
    });

    await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => {
            server.removeListener("error", reject);
            server.on("error", () => void close());
            resolve();
        });
    });

    const address = server.address();
    if (!address || typeof address === "string") {
        await close();
        throw new Error("failed to bind ephemeral loopback CDP bridge");
    }

    // Bind upstream close AFTER server.listen completes so close() always tears down the listening server
    upstream.onClose(() => {
        void close();
    });

    if (!upstream.isOpen()) {
        await close();
        throw new Error("upstream WebSocket closed during local CDP bridge setup");
    }

    return {
        localWsUrl: `ws://127.0.0.1:${address.port}${expectedPath}`,
        skippedTargets,
        markInitialized: () => {
            initializing = false;
            clearAllInitTimers();
            attachedTargets.clear();
        },
        close,
    };
}

export async function connectControlledCdp(params: ConnectControlledCdpParams): Promise<ControlledCdpConnection> {
    const totalTimeoutMs = Math.min(
        MAX_TIMEOUT_MS,
        Math.max(MIN_TIMEOUT_MS, params.timeoutMs ?? DEFAULT_TIMEOUT_MS),
    );
    const initPageGraceMs = params.initPageGraceMs === 0
        ? 0
        : Math.min(MAX_INIT_PAGE_GRACE_MS, Math.max(250, params.initPageGraceMs ?? DEFAULT_INIT_PAGE_GRACE_MS));

    const startedAt = Date.now();
    const deadline = startedAt + totalTimeoutMs;
    const remainingMs = () => Math.max(200, deadline - Date.now());

    const resolved = await resolveCdpEndpoint({
        endpoint: params.endpoint,
        port: params.port,
        browser: params.browser,
        userDataDir: params.userDataDir,
        probeTimeoutMs: params.probeTimeoutMs ?? Math.min(2500, Math.max(500, Math.floor(totalTimeoutMs / 4))),
        signal: params.signal,
        platform: params.platform,
        env: params.env,
    });

    const preserveBrowserDefaults = params.preserveBrowserDefaults ?? (resolved.connectionMode !== "legacy-http");

    const wsStart = Date.now();
    const upstream = await openUpstreamRawWebSocket(resolved, remainingMs(), params.signal);
    const handshakeMs = Date.now() - wsStart;

    let bridge: EphemeralBridgeHandle;
    try {
        bridge = await createEphemeralCdpBridge(upstream, {
            initPageGraceMs,
            preserveBrowserDefaults,
        });
    } catch (error) {
        await upstream.close().catch(() => undefined);
        throw error;
    }

    let browser: Browser | undefined;
    let disposed = false;
    let disposePromise: Promise<void> | undefined;

    const dispose = (): Promise<void> => {
        if (disposePromise) return disposePromise;
        disposePromise = (async () => {
            disposed = true;
            const currentBrowser = browser;
            browser = undefined;
            // Tear down local bridge + physically destroy upstream socket so neither Playwright closeAndWait nor silent Chrome can linger
            await bridge.close().catch(() => undefined);
            if (currentBrowser) {
                let timer: ReturnType<typeof setTimeout> | undefined;
                await Promise.race([
                    currentBrowser.close().catch(() => undefined),
                    new Promise<void>(resolve => {
                        timer = setTimeout(resolve, 1500);
                        timer.unref?.();
                    }),
                ]).finally(() => {
                    if (timer) clearTimeout(timer);
                });
            }
        })();
        return disposePromise;
    };

    if (params.signal?.aborted) {
        await dispose();
        throw new CdpAttachError({
            code: "CONNECT_TIMEOUT",
            category: "timeout",
            retryable: true,
            message: "CDP 附着在初始化开始前已被取消。",
            hint: "如需继续附着，请重新发起调用。",
            channel: resolved.channel,
            connectionMode: resolved.connectionMode,
            port: resolved.port,
        }, params.signal.reason);
    }

    const onAbort = () => {
        void dispose();
    };
    params.signal?.addEventListener("abort", onAbort, { once: true });

    let attachTimedOut = false;
    const hardTimer = setTimeout(() => {
        attachTimedOut = true;
        void bridge.close();
    }, remainingMs());
    hardTimer.unref?.();

    try {
        const { chromium } = await import("playwright");
        browser = await chromium.connectOverCDP(bridge.localWsUrl, { timeout: remainingMs() });
        clearTimeout(hardTimer);

        if (disposed || attachTimedOut || params.signal?.aborted) {
            await dispose();
            throw new CdpAttachError({
                code: "CONNECT_TIMEOUT",
                category: "timeout",
                retryable: true,
                message: "CDP 附着在握手完成后被取消或超时。",
                hint: "请重新发起附着请求。",
                channel: resolved.channel,
                connectionMode: resolved.connectionMode,
                port: resolved.port,
            });
        }

        bridge.markInitialized();
        params.signal?.removeEventListener("abort", onAbort);

        browser.once("disconnected", () => {
            void bridge.close();
        });

        const attachMs = Date.now() - startedAt;
        const diagnostics: CdpConnectionDiagnostics = {
            connectionMode: resolved.connectionMode,
            displayEndpoint: resolved.displayEndpoint,
            port: resolved.port,
            channel: resolved.channel,
            fromDevToolsActivePort: resolved.fromDevToolsActivePort,
            defaultSyncStorage: resolved.defaultSyncStorage,
            transport: "local-bridge",
            handshakeMs,
            attachMs,
            preservedBrowserDefaults: preserveBrowserDefaults,
            skippedTargets: bridge.skippedTargets.map(item => ({ ...item })),
        };

        return {
            browser,
            connectionMode: resolved.connectionMode,
            endpoint: resolved.displayEndpoint,
            port: resolved.port,
            defaultSyncStorage: resolved.defaultSyncStorage,
            diagnostics,
            dispose,
        };
    } catch (error) {
        clearTimeout(hardTimer);
        params.signal?.removeEventListener("abort", onAbort);
        await dispose();
        if (error instanceof CdpAttachError) throw error;
        if (attachTimedOut || params.signal?.aborted || /timeout|timed out/i.test(error instanceof Error ? error.message : String(error))) {
            throw new CdpAttachError({
                code: "CONNECT_TIMEOUT",
                category: "timeout",
                retryable: true,
                message: `CDP 协议初始化超时（总预算 ${Math.round(totalTimeoutMs / 1000)} 秒）。`,
                hint: "目标浏览器已完成 WebSocket 握手但初始化未在限期内响应，请检查浏览器状态或调大 timeoutMs 后重试。",
                channel: resolved.channel,
                connectionMode: resolved.connectionMode,
                port: resolved.port,
                sourceKind: resolved.fromDevToolsActivePort ? "devtools-active-port" : "endpoint",
            }, error);
        }
        throw new CdpAttachError({
            code: "PROTOCOL_ERROR",
            category: "protocol",
            retryable: false,
            message: "CDP 会话初始化失败，协议握手未能完成。",
            hint: "请确认目标浏览器版本与远程调试端点正常，然后重试。",
            channel: resolved.channel,
            connectionMode: resolved.connectionMode,
            port: resolved.port,
            sourceKind: resolved.fromDevToolsActivePort ? "devtools-active-port" : "endpoint",
        }, error);
    }
}
