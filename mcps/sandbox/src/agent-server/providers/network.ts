import { AsyncLocalStorage } from 'node:async_hooks';
import { spawnSync } from 'node:child_process';
import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import { isIP } from 'node:net';
import { Agent, Pool, ProxyAgent } from 'undici';
import type { Dispatcher } from 'undici';
import { parseWindowsProxyServer } from '../../council/agy-runtime.js';
import type { TransportSubPhase } from './types.js';

type ProxyEnvironmentKey = 'HTTP_PROXY' | 'http_proxy' | 'HTTPS_PROXY' | 'https_proxy' | 'ALL_PROXY' | 'all_proxy';
type ProxySource = ProxyEnvironmentKey | 'windows_system' | 'none';
type NativeFetchInit = Omit<RequestInit, 'dispatcher'> & { dispatcher: Dispatcher };
type NativeFetchWithDispatcher = (
    input: Parameters<typeof globalThis.fetch>[0], init: NativeFetchInit,
) => ReturnType<typeof globalThis.fetch>;

export interface ProviderWindowsProxySettings {
    enabled: boolean;
    server?: string;
    override?: string;
    pacConfigured: boolean;
}

export interface ProviderNetworkRoute {
    readonly route: 'direct' | 'proxy';
    readonly source: ProxySource;
    readonly reason: 'loopback' | 'no_proxy' | 'configured_proxy' | 'no_proxy_configured';
    readonly proxyConfigured: boolean;
}

export interface RequestTransportTelemetry {
    readonly subPhase: TransportSubPhase;
    readonly elapsedMs: number;
    readonly reusedSocket?: boolean;
    readonly bytesWritten?: number;
    readonly observedByChannel: boolean;
}

export interface ProviderFetchHooks {
    onSubPhase?: (detail: { subPhase: TransportSubPhase; reusedSocket?: boolean; bytesWritten?: number }) => void;
}

export interface ProviderFetchResult {
    readonly response: Response;
    getTelemetry(overrideSubPhase?: TransportSubPhase): RequestTransportTelemetry;
    reportBodyError(error: unknown): void;
    releaseBody?(): void;
}

export interface ProviderNetworkOptions {
    env?: Readonly<NodeJS.ProcessEnv>;
    platform?: NodeJS.Platform;
    windowsProxySettings?: ProviderWindowsProxySettings;
    timeoutMs?: number;
    standaloneTimeoutMs?: number;
    connectTimeoutMs?: number;
    headersTimeoutMs?: number;
    bodyTimeoutMs?: number;
    keepAliveTimeoutMs?: number;
    proxyKeepAliveTimeoutMs?: number;
    keepAliveMaxTimeoutMs?: number;
    tcpKeepAliveInitialDelayMs?: number;
    largeProxyBodyBytes?: number;
    onRoute?: (route: ProviderNetworkRoute) => void;
}

export interface ProviderNetwork {
    readonly fetch: typeof globalThis.fetch;
    fetchWithTelemetry?(
        input: Parameters<typeof globalThis.fetch>[0],
        init?: Parameters<typeof globalThis.fetch>[1],
        hooks?: ProviderFetchHooks,
    ): Promise<ProviderFetchResult>;
    readonly diagnostics: readonly string[];
    routeFor(url: string | URL): ProviderNetworkRoute;
    stats?(): { activePools: number; retiredPools: number; ephemeralPools: number; totalRetired: number; totalLargeProxyBypass: number };
    close(): Promise<void>;
}

export class ProviderNetworkError extends Error {
    constructor(readonly code: 'E_NETWORK_CONFIGURATION' | 'E_PROXY_CONFIGURATION' | 'E_NETWORK_URL' | 'E_NETWORK_CLOSED', message: string) {
        super(message);
        this.name = 'ProviderNetworkError';
    }
}

interface ProxySetting {
    address?: string;
    source: ProxySource;
}

interface ActiveRequestTelemetry {
    readonly startedAt: number;
    observedByChannel: boolean;
    primaryRequest?: object;
    socket?: { bytesWritten?: number; bytesRead?: number };
    initialSocketBytesWritten?: number;
    reusedSocket?: boolean;
    sendHeadersObserved: boolean;
    bodyChunkSentBytes: number;
    bodySent: boolean;
    responseHeadersReceived: boolean;
    subPhase: TransportSubPhase;
    errorBytesWritten?: number;
    onSubPhase?: ProviderFetchHooks['onSubPhase'];
}

interface ManagedPool {
    readonly key: string;
    readonly dispatcher: Dispatcher;
    inFlight: number;
    retired: boolean;
    closing: boolean;
}

const DEFAULT_DIRECT_KEEP_ALIVE_MS = 10_000;
const DEFAULT_PROXY_KEEP_ALIVE_MS = 5_000;
const DEFAULT_KEEP_ALIVE_MAX_MS = 15_000;
const DEFAULT_TCP_KEEP_ALIVE_INITIAL_DELAY_MS = 10_000;
const DEFAULT_LARGE_PROXY_BODY_BYTES = 128 * 1024;
const BROKEN_SOCKET_CODES = new Set(['UND_ERR_SOCKET', 'ECONNRESET', 'EPIPE', 'ECONNABORTED', 'UND_ERR_CLOSED', 'UND_ERR_DESTROYED']);

const requestTelemetryStorage = new AsyncLocalStorage<ActiveRequestTelemetry>();
const undiciRequestToTelemetry = new WeakMap<object, ActiveRequestTelemetry>();
const errorToTelemetry = new WeakMap<object, RequestTransportTelemetry>();
const seenTransportSockets = new WeakSet<object>();

function computeRequestBytesWritten(ctx: ActiveRequestTelemetry): number | undefined {
    if (!ctx.observedByChannel) return undefined;
    if (!ctx.sendHeadersObserved) return 0;
    const socketDelta = typeof ctx.socket?.bytesWritten === 'number' && ctx.initialSocketBytesWritten !== undefined
        ? Math.max(0, ctx.socket.bytesWritten - ctx.initialSocketBytesWritten)
        : undefined;
    if (socketDelta !== undefined) {
        const written = Math.max(socketDelta, ctx.bodyChunkSentBytes);
        return ctx.bodySent ? Math.max(1, written) : written;
    }
    if (ctx.bodySent || ctx.bodyChunkSentBytes > 0) return Math.max(1, ctx.bodyChunkSentBytes);
    return undefined;
}

function snapshotRequestTelemetry(ctx: ActiveRequestTelemetry, overrideSubPhase?: TransportSubPhase): RequestTransportTelemetry {
    const bytesWritten = ctx.errorBytesWritten !== undefined ? ctx.errorBytesWritten : computeRequestBytesWritten(ctx);
    return Object.freeze({
        subPhase: overrideSubPhase ?? ctx.subPhase,
        elapsedMs: Math.max(0, Math.round(performance.now() - ctx.startedAt)),
        ...(ctx.reusedSocket !== undefined ? { reusedSocket: ctx.reusedSocket } : {}),
        ...(bytesWritten !== undefined ? { bytesWritten } : {}),
        observedByChannel: ctx.observedByChannel,
    });
}

function notifySubPhase(ctx: ActiveRequestTelemetry): void {
    if (!ctx.onSubPhase) return;
    const bytesWritten = computeRequestBytesWritten(ctx);
    try {
        ctx.onSubPhase({
            subPhase: ctx.subPhase,
            ...(ctx.reusedSocket !== undefined ? { reusedSocket: ctx.reusedSocket } : {}),
            ...(bytesWritten !== undefined ? { bytesWritten } : {}),
        });
    } catch {}
}

function onUndiciRequestCreate(rawMessage: unknown): void {
    const ctx = requestTelemetryStorage.getStore();
    if (!ctx || ctx.primaryRequest) return;
    const message = rawMessage as { request?: object & { method?: unknown } } | undefined;
    const req = message?.request;
    if (!req || typeof req !== 'object') return;
    if (String(req.method ?? '').toUpperCase() === 'CONNECT') return;
    ctx.primaryRequest = req;
    undiciRequestToTelemetry.set(req, ctx);
    ctx.observedByChannel = true;
    ctx.subPhase = 'connecting';
    notifySubPhase(ctx);
}

function onUndiciSendHeaders(rawMessage: unknown): void {
    const message = rawMessage as { request?: object; socket?: object & { bytesWritten?: number; bytesRead?: number } } | undefined;
    const req = message?.request;
    if (!req || typeof req !== 'object') return;
    const ctx = undiciRequestToTelemetry.get(req);
    if (!ctx || req !== ctx.primaryRequest) return;
    const sock = message?.socket;
    if (sock && typeof sock === 'object') {
        ctx.socket = sock;
        ctx.initialSocketBytesWritten = typeof sock.bytesWritten === 'number' ? sock.bytesWritten : undefined;
        ctx.reusedSocket = seenTransportSockets.has(sock);
        seenTransportSockets.add(sock);
    }
    ctx.sendHeadersObserved = true;
    ctx.subPhase = 'sending_request';
    notifySubPhase(ctx);
}

function onUndiciBodyChunkSent(rawMessage: unknown): void {
    const message = rawMessage as { request?: object; chunk?: unknown } | undefined;
    const req = message?.request;
    if (!req || typeof req !== 'object') return;
    const ctx = undiciRequestToTelemetry.get(req);
    if (!ctx || req !== ctx.primaryRequest) return;
    const chunk = message?.chunk;
    const length = typeof chunk === 'string'
        ? Buffer.byteLength(chunk)
        : chunk && typeof chunk === 'object' && typeof (chunk as { byteLength?: unknown }).byteLength === 'number'
            ? (chunk as { byteLength: number }).byteLength
            : 0;
    ctx.bodyChunkSentBytes += length;
}

function onUndiciBodySent(rawMessage: unknown): void {
    const message = rawMessage as { request?: object } | undefined;
    const req = message?.request;
    if (!req || typeof req !== 'object') return;
    const ctx = undiciRequestToTelemetry.get(req);
    if (!ctx || req !== ctx.primaryRequest) return;
    ctx.bodySent = true;
    ctx.subPhase = 'awaiting_headers';
    notifySubPhase(ctx);
}

function onUndiciHeaders(rawMessage: unknown): void {
    const message = rawMessage as { request?: object } | undefined;
    const req = message?.request;
    if (!req || typeof req !== 'object') return;
    const ctx = undiciRequestToTelemetry.get(req);
    if (!ctx || req !== ctx.primaryRequest) return;
    ctx.responseHeadersReceived = true;
    ctx.subPhase = 'response_body';
    notifySubPhase(ctx);
}

function onUndiciError(rawMessage: unknown): void {
    const message = rawMessage as { request?: object } | undefined;
    const req = message?.request;
    if (!req || typeof req !== 'object') return;
    const ctx = undiciRequestToTelemetry.get(req);
    if (!ctx || req !== ctx.primaryRequest) return;
    if (ctx.errorBytesWritten === undefined) {
        ctx.errorBytesWritten = computeRequestBytesWritten(ctx);
    }
}

const DIAGNOSTIC_SUBSCRIPTIONS: ReadonlyArray<[string, (message: unknown) => void]> = [
    ['undici:request:create', onUndiciRequestCreate],
    ['undici:client:sendHeaders', onUndiciSendHeaders],
    ['undici:request:bodyChunkSent', onUndiciBodyChunkSent],
    ['undici:request:bodySent', onUndiciBodySent],
    ['undici:request:headers', onUndiciHeaders],
    ['undici:request:error', onUndiciError],
];

let diagnosticRefCount = 0;

function acquireTransportDiagnostics(): void {
    if (diagnosticRefCount === 0) {
        for (const [channel, listener] of DIAGNOSTIC_SUBSCRIPTIONS) subscribe(channel, listener);
    }
    diagnosticRefCount++;
}

function releaseTransportDiagnostics(): void {
    if (diagnosticRefCount <= 0) return;
    diagnosticRefCount--;
    if (diagnosticRefCount === 0) {
        for (const [channel, listener] of DIAGNOSTIC_SUBSCRIPTIONS) unsubscribe(channel, listener);
    }
}

export function getErrorTransportTelemetry(error: unknown): RequestTransportTelemetry | undefined {
    return error && typeof error === 'object' ? errorToTelemetry.get(error) : undefined;
}

export function isBrokenSocketError(error: unknown): boolean {
    let current: unknown = error;
    for (let depth = 0; depth < 4 && current && typeof current === 'object'; depth++) {
        const code = (current as { code?: unknown }).code;
        if (typeof code === 'string' && BROKEN_SOCKET_CODES.has(code)) return true;
        current = (current as { cause?: unknown }).cause;
    }
    return false;
}

function estimateBodyBytes(input: Parameters<typeof globalThis.fetch>[0], init?: Parameters<typeof globalThis.fetch>[1]): number {
    const body = init?.body;
    if (typeof body === 'string') return Buffer.byteLength(body, 'utf8');
    if (body instanceof ArrayBuffer) return body.byteLength;
    if (ArrayBuffer.isView(body)) return body.byteLength;
    if (typeof Blob !== 'undefined' && body instanceof Blob) return body.size;
    if (body instanceof URLSearchParams) return Buffer.byteLength(body.toString(), 'utf8');
    if (body === undefined && input instanceof Request) {
        const headerLength = Number(input.headers.get('content-length'));
        if (Number.isFinite(headerLength) && headerLength > 0) return headerLength;
    }
    return 0;
}

function boundedTimeout(value: number | undefined, fallback: number): number {
    const timeout = value ?? fallback;
    if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > 2_147_483_647) {
        throw new ProviderNetworkError('E_NETWORK_CONFIGURATION', '网络超时必须为有效的正整数毫秒数');
    }
    return timeout;
}

function readWindowsProxySettings(platform: NodeJS.Platform): ProviderWindowsProxySettings {
    if (platform !== 'win32') return { enabled: false, pacConfigured: false };
    const base = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings';
    const readValue = (name: string): string | undefined => {
        try {
            const result = spawnSync('reg.exe', ['query', base, '/v', name], {
                encoding: 'utf8', windowsHide: true, timeout: 1000, maxBuffer: 64 * 1024,
            });
            if (result.error) throw new Error();
            if (result.status !== 0) return undefined;
            const line = result.stdout.split(/\r?\n/u).find(value => new RegExp(`\\s${name}\\s`, 'iu').test(value));
            return line?.match(/REG_\w+\s+(.+)$/iu)?.[1]?.trim();
        } catch {
            throw new ProviderNetworkError('E_NETWORK_CONFIGURATION', '读取 Windows 系统固定代理失败');
        }
    };
    const enabled = readValue('ProxyEnable');
    return { enabled: enabled === '0x1' || enabled === '1', server: readValue('ProxyServer'),
        override: readValue('ProxyOverride'), pacConfigured: Boolean(readValue('AutoConfigURL')) };
}

function proxyAddress(value: string | undefined): string | undefined {
    if (!value?.trim()) return undefined;
    try {
        const raw = value.trim();
        if (/[\r\n]/u.test(raw)) throw new Error();
        const parsed = new URL(/^[a-z][a-z\d+.-]*:\/\//iu.test(raw) ? raw : `http://${raw}`);
        if (!['http:', 'https:'].includes(parsed.protocol) || parsed.pathname !== '/' || parsed.search || parsed.hash) throw new Error();
        return parsed.href;
    } catch {
        throw new ProviderNetworkError('E_PROXY_CONFIGURATION', '供应商代理须为有效的 HTTP 或 HTTPS 代理地址');
    }
}

function environmentProxy(env: Readonly<NodeJS.ProcessEnv>, keys: ProxyEnvironmentKey[], system?: string): ProxySetting {
    for (const key of keys) {
        if (env[key]?.trim()) return { address: proxyAddress(env[key]), source: key };
    }
    const address = proxyAddress(system);
    return { address, source: address ? 'windows_system' : 'none' };
}

function requestUrl(value: string | URL): URL {
    try {
        const parsed = new URL(value);
        if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) throw new Error();
        return parsed;
    } catch {
        throw new ProviderNetworkError('E_NETWORK_URL', '供应商请求须使用不含地址内凭据的 HTTP 或 HTTPS URL');
    }
}

function normalizedHost(value: string): string {
    const host = value.replace(/^\[|\]$/gu, '').replace(/\.$/u, '').toLowerCase();
    if (isIP(host) === 6) {
        try { return new URL(`http://[${host}]`).hostname.slice(1, -1); } catch {}
    }
    return host;
}

function loopback(hostname: string): boolean {
    const host = normalizedHost(hostname);
    return host === 'localhost' || host.endsWith('.localhost') || host === '::1'
        || (isIP(host) === 4 && /^127\./u.test(host)) || /^::ffff:7f[\da-f]{2}:[\da-f]{1,4}$/u.test(host);
}

function noProxyTarget(entry: string): { host: string; port?: string } | undefined {
    if (isIP(entry)) return { host: normalizedHost(entry) };
    const matched = entry.match(/^(\[[^\]]+\]|[^:]+)(?::(\d+))?$/u);
    if (!matched?.[1]) return undefined;
    const host = normalizedHost(matched[1]);
    if (matched[2] === undefined) return { host };
    const port = Number(matched[2]);
    return Number.isSafeInteger(port) && port >= 0 && port <= 65535 ? { host, port: String(port) } : undefined;
}

function matchesNoProxy(url: URL, entries: string[]): boolean {
    const host = normalizedHost(url.hostname);
    const port = url.port || (url.protocol === 'https:' ? '443' : '80');
    return entries.some(entry => {
        if (entry === '*') return true;
        if (entry.toLowerCase() === '<local>') return loopback(host)
            || (!url.hostname.includes('.') && !host.includes(':') && isIP(host) === 0);
        const target = noProxyTarget(entry);
        if (!target || (target.port !== undefined && target.port !== port)) return false;
        let pattern = target.host;
        if (pattern.startsWith('*')) pattern = pattern.slice(1);
        return pattern.startsWith('.') ? host.endsWith(pattern) : host === pattern;
    });
}

export function createProviderNetwork(options: ProviderNetworkOptions = {}): ProviderNetwork {
    const timeoutMs = options.timeoutMs === undefined ? undefined : boundedTimeout(options.timeoutMs, 300_000);
    const standaloneTimeoutMs = boundedTimeout(options.standaloneTimeoutMs, 300_000);
    const connectTimeoutMs = Math.min(boundedTimeout(options.connectTimeoutMs, 10_000), timeoutMs ?? Infinity);
    const headersTimeoutMs = boundedTimeout(options.headersTimeoutMs, 600_000);
    const bodyTimeoutMs = boundedTimeout(options.bodyTimeoutMs, 600_000);
    const directKeepAliveTimeoutMs = boundedTimeout(options.keepAliveTimeoutMs, DEFAULT_DIRECT_KEEP_ALIVE_MS);
    const proxyKeepAliveTimeoutMs = boundedTimeout(options.proxyKeepAliveTimeoutMs, DEFAULT_PROXY_KEEP_ALIVE_MS);
    const keepAliveMaxTimeoutMs = boundedTimeout(options.keepAliveMaxTimeoutMs, DEFAULT_KEEP_ALIVE_MAX_MS);
    const tcpKeepAliveInitialDelayMs = boundedTimeout(options.tcpKeepAliveInitialDelayMs, DEFAULT_TCP_KEEP_ALIVE_INITIAL_DELAY_MS);
    const largeProxyBodyBytes = boundedTimeout(options.largeProxyBodyBytes, DEFAULT_LARGE_PROXY_BODY_BYTES);
    const env = options.env ?? process.env;
    const configured = {
        'http:': environmentProxy(env, ['HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy']),
        'https:': environmentProxy(env, ['HTTPS_PROXY', 'https_proxy', 'ALL_PROXY', 'all_proxy']),
    };
    const exclusions = env.NO_PROXY?.trim() || env.no_proxy;
    const loadProxy = () => {
        const system = options.windowsProxySettings ?? readWindowsProxySettings(options.platform ?? process.platform);
        const diagnostics: string[] = [];
        if (system.pacConfigured) diagnostics.push('检测到系统 PAC，供应商网络仅支持固定代理，PAC 未执行');
        const fixed = system.enabled && !system.pacConfigured ? parseWindowsProxyServer(system.server) : {};
        const parts = system.server?.split(';').map(part => part.trim()).filter(Boolean) ?? [];
        const common = parts.length === 1 && !parts[0].includes('=') ? fixed.all : undefined;
        if (system.enabled && !system.pacConfigured && parts.some(part => /^(?:socks|ftp)\s*=/iu.test(part))) {
            diagnostics.push('系统代理中的 SOCKS 或 FTP 专用项未用于供应商 HTTP 请求');
        }
        const proxies = {
            'http:': configured['http:'].address ? configured['http:'] : environmentProxy({}, [], fixed.http ?? common),
            'https:': configured['https:'].address ? configured['https:'] : environmentProxy({}, [], fixed.https ?? common),
        };
        const noProxy = [exclusions, system.override].flatMap(value => value?.split(/[,;\s]+/u).filter(Boolean) ?? []);
        return { proxies, noProxy, diagnostics: Object.freeze(diagnostics) };
    };
    let resolvedProxy: ReturnType<typeof loadProxy> | undefined;
    const proxyConfig = () => resolvedProxy ??= loadProxy();
    const selectRoute = (url: URL): { route: ProviderNetworkRoute; address?: string } => {
        const local = loopback(url.hostname);
        const proxies = local ? configured : proxyConfig().proxies;
        const proxy = proxies[url.protocol as keyof typeof proxies];
        const reason = local ? 'loopback' : matchesNoProxy(url, proxyConfig().noProxy) ? 'no_proxy'
            : proxy.address ? 'configured_proxy' : 'no_proxy_configured';
        const route = Object.freeze({ route: reason === 'configured_proxy' ? 'proxy' as const : 'direct' as const,
            source: proxy.source, reason, proxyConfigured: Boolean(proxy.address) });
        return { route, address: route.route === 'proxy' ? proxy.address : undefined };
    };
    const activePools = new Map<string, ManagedPool>();
    const retiredPools = new Set<ManagedPool>();
    const ephemeralDispatchers = new Set<Dispatcher>();
    const pendingSignals = new Map<AbortSignal, AbortSignal[]>();
    const shutdown = new AbortController();
    const nativeFetch = globalThis.fetch as unknown as NativeFetchWithDispatcher;
    let totalRetired = 0;
    let totalLargeProxyBypass = 0;
    let closed = false;
    let closing: Promise<void> | undefined;
    let diagnosticsReleased = false;
    acquireTransportDiagnostics();

    const buildDispatcher = (address: string | undefined, ephemeralProxy = false): Dispatcher => {
        try {
            if (address) {
                const keepAliveTimeout = ephemeralProxy ? Math.min(1_000, proxyKeepAliveTimeoutMs) : proxyKeepAliveTimeoutMs;
                const keepAliveMaxTimeout = Math.max(ephemeralProxy ? 2_000 : keepAliveMaxTimeoutMs, keepAliveTimeout);
                const tlsOptions = {
                    timeout: connectTimeoutMs,
                    keepAlive: true,
                    keepAliveInitialDelay: tcpKeepAliveInitialDelayMs,
                };
                return new ProxyAgent({
                    uri: address,
                    connectTimeout: connectTimeoutMs,
                    headersTimeout: headersTimeoutMs,
                    bodyTimeout: bodyTimeoutMs,
                    keepAliveTimeout,
                    keepAliveMaxTimeout,
                    proxyTls: tlsOptions,
                    requestTls: tlsOptions,
                    clientFactory: (origin, opts) => new Pool(origin, {
                        ...opts,
                        connectTimeout: connectTimeoutMs,
                        headersTimeout: connectTimeoutMs,
                        keepAliveTimeout,
                        keepAliveMaxTimeout,
                    }),
                });
            }
            const keepAliveTimeout = directKeepAliveTimeoutMs;
            const keepAliveMaxTimeout = Math.max(keepAliveMaxTimeoutMs, keepAliveTimeout);
            return new Agent({
                connectTimeout: connectTimeoutMs,
                headersTimeout: headersTimeoutMs,
                bodyTimeout: bodyTimeoutMs,
                keepAliveTimeout,
                keepAliveMaxTimeout,
                connect: {
                    timeout: connectTimeoutMs,
                    keepAlive: true,
                    keepAliveInitialDelay: tcpKeepAliveInitialDelayMs,
                },
            });
        } catch {
            throw new ProviderNetworkError('E_PROXY_CONFIGURATION', '供应商网络连接配置无效');
        }
    };

    const drainRetiredPool = (pool: ManagedPool): void => {
        if (pool.closing || pool.inFlight > 0) return;
        pool.closing = true;
        void pool.dispatcher.close().catch(() => {}).finally(() => { retiredPools.delete(pool); });
    };

    const retirePool = (pool: ManagedPool): void => {
        if (activePools.get(pool.key) === pool) activePools.delete(pool.key);
        if (!pool.retired) {
            pool.retired = true;
            totalRetired++;
            retiredPools.add(pool);
        }
        drainRetiredPool(pool);
    };

    const getOrCreatePool = (key: string, address: string | undefined): ManagedPool => {
        let pool = activePools.get(key);
        if (!pool) {
            pool = { key, dispatcher: buildDispatcher(address, false), inFlight: 0, retired: false, closing: false };
            activePools.set(key, pool);
        }
        return pool;
    };

    const executeFetch = async (
        input: Parameters<typeof globalThis.fetch>[0],
        init?: Parameters<typeof globalThis.fetch>[1],
        hooks?: ProviderFetchHooks,
        holdPoolForBody = false,
    ): Promise<ProviderFetchResult> => {
        if (closed) throw new ProviderNetworkError('E_NETWORK_CLOSED', '供应商网络已经关闭');
        const url = requestUrl(input instanceof Request ? input.url : input);
        const selected = selectRoute(url);
        const bodyBytes = estimateBodyBytes(input, init);
        const request = new Request(input, init);
        const callerSignal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
        const totalTimeoutMs = timeoutMs ?? (callerSignal ? undefined : standaloneTimeoutMs);
        const connectAbort = selected.address ? new AbortController() : undefined;
        const signals = [request.signal, shutdown.signal];
        if (callerSignal) signals.push(callerSignal);
        if (connectAbort) signals.push(connectAbort.signal);
        if (totalTimeoutMs !== undefined) signals.push(AbortSignal.timeout(totalTimeoutMs));
        const signal = AbortSignal.any(signals);
        signal.throwIfAborted();

        const useFreshProxy = Boolean(selected.address) && bodyBytes >= largeProxyBodyBytes;
        let pool: ManagedPool | undefined;
        let ephemeralDispatcher: Dispatcher | undefined;
        let dispatcher: Dispatcher;
        if (useFreshProxy) {
            ephemeralDispatcher = buildDispatcher(selected.address, true);
            ephemeralDispatchers.add(ephemeralDispatcher);
            totalLargeProxyBypass++;
            dispatcher = ephemeralDispatcher;
        } else {
            const key = selected.address ?? 'direct';
            pool = getOrCreatePool(key, selected.address);
            pool.inFlight++;
            dispatcher = pool.dispatcher;
        }

        let poolReleased = false;
        const releasePool = (): void => {
            if (poolReleased) return;
            poolReleased = true;
            if (pool) {
                pool.inFlight = Math.max(0, pool.inFlight - 1);
                if (pool.retired) drainRetiredPool(pool);
            }
        };

        const dispatched: NativeFetchInit = { signal, dispatcher, redirect: 'error' };
        try { options.onRoute?.(selected.route); } catch {}

        let connectTimer: NodeJS.Timeout | undefined;
        const clearConnectTimer = (): void => {
            if (connectTimer) {
                clearTimeout(connectTimer);
                connectTimer = undefined;
            }
        };

        const telemetry: ActiveRequestTelemetry = {
            startedAt: performance.now(),
            observedByChannel: false,
            sendHeadersObserved: false,
            bodyChunkSentBytes: 0,
            bodySent: false,
            responseHeadersReceived: false,
            subPhase: 'connecting',
            onSubPhase: detail => {
                if (detail.subPhase !== 'connecting') clearConnectTimer();
                hooks?.onSubPhase?.(detail);
            },
        };

        if (connectAbort && connectTimeoutMs > 0) {
            connectTimer = setTimeout(() => {
                connectTimer = undefined;
                if (!telemetry.sendHeadersObserved && !telemetry.responseHeadersReceived) {
                    const timeoutErr = Object.assign(new Error('Proxy CONNECT timeout'), {
                        code: 'UND_ERR_CONNECT_TIMEOUT',
                    });
                    connectAbort.abort(timeoutErr);
                }
            }, connectTimeoutMs);
            connectTimer.unref?.();
        }

        pendingSignals.set(signal, signals);
        try {
            const response = await requestTelemetryStorage.run(telemetry, () => nativeFetch(request, dispatched));
            clearConnectTimer();
            if (ephemeralDispatcher) {
                const owned = ephemeralDispatcher;
                void owned.close().catch(() => {}).finally(() => { ephemeralDispatchers.delete(owned); });
            }
            if (!holdPoolForBody) releasePool();
            return {
                response,
                getTelemetry: (overrideSubPhase?: TransportSubPhase) => snapshotRequestTelemetry(telemetry, overrideSubPhase),
                reportBodyError: (error: unknown) => {
                    if (pool && isBrokenSocketError(error)) retirePool(pool);
                },
                releaseBody: releasePool,
            };
        } catch (error) {
            clearConnectTimer();
            const effectiveError = connectAbort?.signal.aborted && !telemetry.sendHeadersObserved && !telemetry.responseHeadersReceived
                ? (connectAbort.signal.reason ?? error)
                : error;
            if (effectiveError && typeof effectiveError === 'object') {
                errorToTelemetry.set(effectiveError, snapshotRequestTelemetry(telemetry));
            }
            if (pool && isBrokenSocketError(effectiveError)) retirePool(pool);
            if (ephemeralDispatcher) {
                const owned = ephemeralDispatcher;
                void owned.destroy().catch(() => {}).finally(() => { ephemeralDispatchers.delete(owned); });
            }
            releasePool();
            throw effectiveError;
        } finally {
            clearConnectTimer();
            pendingSignals.delete(signal);
        }
    };

    const fetchImpl: typeof globalThis.fetch = async (input, init) => (await executeFetch(input, init, undefined, false)).response;

    return {
        fetch: fetchImpl,
        fetchWithTelemetry: (input, init, hooks) => executeFetch(input, init, hooks, true),
        get diagnostics() { return proxyConfig().diagnostics; },
        routeFor: url => selectRoute(requestUrl(url)).route,
        stats: () => ({
            activePools: activePools.size,
            retiredPools: retiredPools.size,
            ephemeralPools: ephemeralDispatchers.size,
            totalRetired,
            totalLargeProxyBypass,
        }),
        close(): Promise<void> {
            if (closing) return closing;
            closed = true;
            if (!diagnosticsReleased) {
                diagnosticsReleased = true;
                releaseTransportDiagnostics();
            }
            shutdown.abort(new DOMException('供应商网络已经关闭', 'AbortError'));
            const allDispatchers = new Set<Dispatcher>([
                ...[...activePools.values()].map(pool => pool.dispatcher),
                ...[...retiredPools].map(pool => pool.dispatcher),
                ...ephemeralDispatchers,
            ]);
            closing = Promise.allSettled([...allDispatchers].map(dispatcher => dispatcher.destroy())).then(results => {
                activePools.clear();
                retiredPools.clear();
                ephemeralDispatchers.clear();
                if (results.some(result => result.status === 'rejected')) {
                    throw new ProviderNetworkError('E_NETWORK_CLOSED', '供应商网络连接释放失败');
                }
            });
            return closing;
        },
    };
}
