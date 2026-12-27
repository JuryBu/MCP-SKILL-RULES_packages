import { setTimeout as delay } from "node:timers/promises";
import { OpenCodeFault } from "./contract.js";

export type Entry = Record<string, unknown>;
export const record = (value: unknown): Entry => typeof value === "object" && value !== null && !Array.isArray(value) ? value as Entry : {};
export const array = (value: unknown): Entry[] => Array.isArray(value) ? value.map(record) : [];
export const string = (value: unknown): string => typeof value === "string" ? value : "";
export const count = (value: unknown): number | undefined => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;

export class ApiFault extends OpenCodeFault {
    constructor(readonly status: number, readonly retryAfterMs?: number) {
        const code = status === 401 || status === 403 ? "OPENCODE_AUTH" : status === 404 ? "OPENCODE_MISSING"
            : status === 409 ? "OPENCODE_CONFLICT" : status === 429 ? "OPENCODE_BUSY" : "OPENCODE_HTTP";
        const reason = status === 404 ? "记录或接口不存在" : status === 409 ? "会话状态冲突"
            : status === 401 || status === 403 ? "私有服务拒绝访问" : status === 429 ? "服务限流" : "本机服务暂时不能完成这项操作";
        super(code, "OpenCode " + reason + "（HTTP " + status + "）", "请查看原任务状态和已安装版本，勿重复提交可能受理的操作。");
    }
}

export function retryDelay(header: string | null, now = Date.now()): number | undefined {
    if (!header?.trim()) return;
    const value = header.trim();
    const ms = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - now;
    if (Number.isFinite(ms)) return Math.max(0, ms);
}

export type Retry = (info: { reason: string; retryNumber: number; retryAfterMs: number }) => void;
export type Request = (method: "GET" | "POST" | "PATCH", path: string, body?: Entry, signal?: AbortSignal, timeoutMs?: number) => Promise<Entry>;

async function decode(response: Response): Promise<Entry> {
    if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        throw new ApiFault(response.status, retryDelay(response.headers.get("retry-after")));
    }
    if (response.status === 204) return {};
    const reader = response.body?.getReader();
    if (!reader) throw new OpenCodeFault("OPENCODE_EMPTY", "本机服务没有返回内容。", "保留任务编号，查看这次会话的状态。");
    const decoder = new TextDecoder();
    const chunks: string[] = [];
    let size = 0;
    for (;;) {
        const part = await reader.read();
        if (part.done) break;
        size += part.value.byteLength;
        if (size > 16 * 1024 * 1024) {
            await reader.cancel().catch(() => {});
            throw new OpenCodeFault("OPENCODE_FRAME", "这页会话记录过大。", "缩小读取范围，原会话仍保留。");
        }
        chunks.push(decoder.decode(part.value, { stream: true }));
    }
    chunks.push(decoder.decode());
    try {
        const parsed = JSON.parse(chunks.join(""));
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw Error();
        return parsed as Entry;
    } catch {
        throw new OpenCodeFault("OPENCODE_REPLY", "OpenCode 回执格式不完整。", "请核对原任务，不要再次发送同一动作。");
    }
}

export function localApi(port: number, password: string, onRetry: Retry, send: typeof fetch = fetch): Request {
    if (!Number.isInteger(port) || port < 1024 || port > 65535 || port === 28894 || !password) {
        throw new OpenCodeFault("OPENCODE_ADDRESS", "私有服务的地址或认证信息无效。", "请重新检查本次启动记录。");
    }
    const authorization = "Basic " + Buffer.from("opencode:" + password).toString("base64");
    return async (method, path, body, signal, timeoutMs = 10_000) => {
        if (!path.startsWith("/api/") || /[\\\s#]|\/\.\.?(?:\/|$)/u.test(path)) throw new TypeError("invalid local API path");
        for (let attempt = 0; ; attempt++) {
            signal?.throwIfAborted();
            const limit = AbortSignal.timeout(timeoutMs);
            try {
                const response = await send("http://127.0.0.1:" + port + path, {
                    method, redirect: "error",
                    headers: { authorization, "content-type": "application/json" },
                    body: body === undefined ? undefined : JSON.stringify(body),
                    signal: signal ? AbortSignal.any([signal, limit]) : limit,
                });
                return await decode(response);
            } catch (error) {
                signal?.throwIfAborted();
                const transient = error instanceof ApiFault ? [408, 429, 500, 502, 503, 504].includes(error.status)
                    : !(error instanceof OpenCodeFault);
                const retryAfterMs = Math.max(error instanceof ApiFault ? error.retryAfterMs ?? 0 : 0,
                    350 * 2 ** attempt + Math.floor(Math.random() * 180));
                if (method !== "GET" || !transient || attempt >= 2 || retryAfterMs > 30_000) {
                    if (error instanceof OpenCodeFault) throw error;
                    throw new OpenCodeFault("OPENCODE_DISCONNECTED", "与 OpenCode 的连接中断。", "先按原任务编号查询进度，不要重新提交。");
                }
                onRetry({ retryAfterMs, retryNumber: attempt + 1, reason: "重新读取原会话" });
                await delay(retryAfterMs, undefined, { signal });
            }
        }
    };
}
