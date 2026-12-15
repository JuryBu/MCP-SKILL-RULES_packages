import { AgentFault } from '../protocol.js';
import type { JsonObject } from '../protocol.js';
import { objectValue, stringValue } from './assemble.js';
import { normalizeProgrokUsage, normalizeUsage } from '../accounting/usage.js';
import { ProviderFault } from './types.js';
import { createProviderNetwork, getErrorTransportTelemetry, ProviderNetworkError } from './network.js';
import { SANDBOX_AGENT_USER_AGENT } from './request-identity.js';
import type { ProviderFetchResult, ProviderNetwork, ProviderNetworkOptions, RequestTransportTelemetry } from './network.js';
import type { HttpRequest, HttpResponse, HttpTransport, ProviderAttempt, ProviderProtocol, RawProviderResponse, TransportCause, TransportPhase } from './types.js';

export type FullRawProviderResponse = RawProviderResponse & {
    headers: Record<string, string>;
    body: string;
    json: JsonObject;
};

const MAX_RESPONSE_BYTES = 64 * 1024 * 1024;
const safeErrorNames = new Set(['Error', 'TypeError', 'RangeError', 'AbortError', 'TimeoutError', 'FetchError', 'SystemError', 'AggregateError', 'DOMException', 'ProviderNetworkError']);
const safeErrorCodes = new Set(['ECONNRESET', 'ECONNREFUSED', 'ECONNABORTED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH',
    'ENETDOWN', 'EPIPE', 'ETIMEDOUT', 'EADDRNOTAVAIL', 'EACCES', 'EPERM', 'ABORT_ERR', 'ERR_INVALID_URL', 'ERR_INVALID_ARG_TYPE',
    'ERR_HTTP_INVALID_HEADER_VALUE', 'ERR_INVALID_CHAR', 'ERR_TLS_CERT_ALTNAME_INVALID', 'CERT_HAS_EXPIRED', 'CERT_NOT_YET_VALID',
    'DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
    'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'UND_ERR_SOCKET', 'UND_ERR_ABORTED', 'UND_ERR_INVALID_ARG',
    'UND_ERR_REQ_CONTENT_LENGTH_MISMATCH', 'UND_ERR_RES_CONTENT_LENGTH_MISMATCH', 'UND_ERR_RESPONSE_STATUS_CODE', 'UND_ERR_DESTROYED', 'UND_ERR_CLOSED',
    'E_NETWORK_CONFIGURATION', 'E_PROXY_CONFIGURATION', 'E_NETWORK_URL', 'E_NETWORK_CLOSED']);

const RETRYABLE_UNSENT_CODES = new Set([
    'ECONNRESET', 'ECONNREFUSED', 'ECONNABORTED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', 'ENETDOWN',
    'EPIPE', 'ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_SOCKET', 'UND_ERR_CLOSED', 'UND_ERR_DESTROYED', 'UND_ERR_ABORTED',
]);

function errorField(error: unknown, key: string): unknown {
    try { return error && typeof error === 'object' ? (error as Record<string, unknown>)[key] : undefined; }
    catch { return undefined; }
}

export function safeTransportCause(error: unknown, telemetry?: RequestTransportTelemetry): TransportCause {
    const nativeName = errorField(error, 'name');
    const name = typeof nativeName === 'string' && safeErrorNames.has(nativeName) ? nativeName : 'Error';
    const accepted = (value: unknown): value is string | number => typeof value === 'string' ? safeErrorCodes.has(value)
        : (name === 'AbortError' && value === 20) || (name === 'TimeoutError' && value === 23);
    const code = errorField(error, 'code');
    let causeCode: unknown;
    let current = errorField(error, 'cause');
    for (let depth = 0; depth < 3 && current && typeof current === 'object'; depth++) {
        const candidate = errorField(current, 'code');
        if (accepted(candidate)) {
            causeCode = candidate;
            break;
        }
        current = errorField(current, 'cause');
    }
    const resolvedTelemetry = telemetry ?? getErrorTransportTelemetry(error);
    return {
        name,
        ...(accepted(code) ? { code } : {}),
        ...(accepted(causeCode) ? { causeCode } : {}),
        ...(resolvedTelemetry?.subPhase ? { subPhase: resolvedTelemetry.subPhase } : {}),
        ...(resolvedTelemetry?.elapsedMs !== undefined ? { elapsedMs: resolvedTelemetry.elapsedMs } : {}),
        ...(resolvedTelemetry?.reusedSocket !== undefined ? { reusedSocket: resolvedTelemetry.reusedSocket } : {}),
        ...(resolvedTelemetry?.bytesWritten !== undefined ? { bytesWritten: resolvedTelemetry.bytesWritten } : {}),
    };
}

function isRetryableUnsentCause(cause: TransportCause): boolean {
    return (typeof cause.code === 'string' && RETRYABLE_UNSENT_CODES.has(cause.code))
        || (typeof cause.causeCode === 'string' && RETRYABLE_UNSENT_CODES.has(cause.causeCode));
}

export function transportFailure(error: unknown, input: {
    phase: TransportPhase;
    httpStatus?: number;
    aborted?: boolean;
    timedOut?: boolean;
    telemetry?: RequestTransportTelemetry;
}): ProviderFault {
    const resolvedTelemetry = input.telemetry ?? getErrorTransportTelemetry(error);
    const cause = safeTransportCause(error, resolvedTelemetry);
    const preflightUnsent = input.phase === 'preflight';
    const provenPreSendFailure = !preflightUnsent
        && input.phase === 'fetch_invoked'
        && input.httpStatus === undefined
        && !input.aborted
        && !input.timedOut
        && resolvedTelemetry?.observedByChannel === true
        && resolvedTelemetry.bytesWritten === 0
        && (resolvedTelemetry.subPhase === 'connecting' || resolvedTelemetry.subPhase === 'sending_request')
        && isRetryableUnsentCause(cause);
    if (provenPreSendFailure) {
        return new ProviderFault('E_TRANSPORT_UNSENT', '请求发送前连接中断，远端尚未收到请求字节，可安全重试', {
            acceptance: 'not_sent',
            phase: 'prepared',
            transportPhase: input.phase,
            transportCause: cause,
            retryable: true,
        });
    }
    const unsent = preflightUnsent;
    const accepted = !unsent && input.httpStatus !== undefined && input.httpStatus >= 200 && input.httpStatus < 300;
    const message = unsent ? '请求发送前的网络准备或参数校验未完成'
        : input.timedOut ? '网络请求超时，远端受理状态待核实，保留原尝试及费用预留'
        : input.aborted ? '请求已取消，远端受理状态待核实，保留原尝试及费用预留'
        : '网络请求结果未知，保留原尝试及费用预留';
    return new ProviderFault(unsent ? 'E_TRANSPORT_UNSENT' : 'E_RESULT_UNKNOWN', message,
        { acceptance: unsent ? 'not_sent' : accepted ? 'accepted' : 'unknown', phase: unsent ? 'prepared' : accepted ? 'accepted' : 'dispatching',
            httpStatus: input.httpStatus, transportPhase: input.phase, transportCause: cause, retryable: false });
}

function validateHttpRequest(request: HttpRequest): number {
    const url = new URL(request.url);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || !['GET', 'POST'].includes(request.method)
        || (request.body !== undefined && typeof request.body !== 'string') || (request.method === 'GET' && request.body !== undefined)) {
        throw new TypeError('HTTP request preflight failed');
    }
    new Headers(request.headers);
    const maximum = request.maxResponseBytes ?? MAX_RESPONSE_BYTES;
    if (!Number.isSafeInteger(maximum) || maximum < 1) throw new RangeError('HTTP response bound is invalid');
    return Math.min(maximum, MAX_RESPONSE_BYTES);
}

export class FetchTransport implements HttpTransport {
    private network?: ProviderNetwork;
    private closed = false;
    private closing?: Promise<void>;

    constructor(private readonly networkOptions: ProviderNetworkOptions = {}) {}

    private networkForRequest(): ProviderNetwork {
        if (this.closed) throw new ProviderNetworkError('E_NETWORK_CLOSED', '供应商HTTP传输已关闭');
        return this.network ??= createProviderNetwork(this.networkOptions);
    }

    close(): Promise<void> {
        if (this.closing) return this.closing;
        this.closed = true;
        this.closing = this.network?.close() ?? Promise.resolve();
        return this.closing;
    }

    async request(request: HttpRequest, signal?: AbortSignal): Promise<HttpResponse> {
        if (signal?.aborted) throw new ProviderFault('E_CANCELLED', '请求发送前已取消', { acceptance: 'not_sent' });
        if (!Number.isSafeInteger(request.timeoutMs) || request.timeoutMs < 1 || request.timeoutMs > 2_147_483_647) {
            throw new ProviderFault('E_DEADLINE', '请求发送前已到期限', { acceptance: 'not_sent' });
        }
        let maximum: number;
        try { maximum = validateHttpRequest(request); }
        catch (error) { throw transportFailure(error, { phase: 'preflight' }); }
        const controller = new AbortController();
        let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
        const abort = (): void => {
            controller.abort();
            void reader?.cancel().catch(() => {});
        };
        signal?.addEventListener('abort', abort, { once: true });
        let timedOut = false;
        const timer = setTimeout(() => { timedOut = true; abort(); }, request.timeoutMs);
        const deadlineAt = Date.now() + request.timeoutMs;
        let status: number | undefined;
        let transportPhase: TransportPhase = 'preflight';
        let fetched: ProviderFetchResult | undefined;
        const chunks: Uint8Array[] = [];
        const headers: Record<string, string> = {};
        try {
            if (signal?.aborted) throw new ProviderFault('E_CANCELLED', '请求发送前已取消', { acceptance: 'not_sent', transportPhase });
            const network = this.networkForRequest();
            if (controller.signal.aborted || signal?.aborted) throw new ProviderFault('E_CANCELLED', '网络准备期间请求已取消', { acceptance: 'not_sent', transportPhase });
            if (Date.now() >= deadlineAt) throw new ProviderFault('E_DEADLINE', '网络准备完成前已到请求期限', { acceptance: 'not_sent', transportPhase });
            transportPhase = 'fetch_invoked';
            try { request.onPhase?.(transportPhase, { route: network.routeFor(request.url) }); } catch {}
            const outgoingHeaders = { ...Object.fromEntries(Object.entries(request.headers).filter(([name]) => name.toLowerCase() !== 'user-agent')),
                'User-Agent': SANDBOX_AGENT_USER_AGENT };
            const init: RequestInit = { method: request.method, headers: outgoingHeaders,
                body: request.body, signal: controller.signal, redirect: 'error' };
            let response: Response;
            if (network.fetchWithTelemetry) {
                fetched = await network.fetchWithTelemetry(request.url, init, {
                    onSubPhase: detail => {
                        try { request.onPhase?.(transportPhase, detail); } catch {}
                    },
                });
                response = fetched.response;
            } else {
                response = await network.fetch(request.url, init);
            }
            status = response.status;
            response.headers.forEach((value, name) => {
                if (!/authorization|cookie|api.?key|token|secret/i.test(name)) headers[name] = value;
            });
            transportPhase = 'response_headers';
            try { request.onPhase?.(transportPhase, { httpStatus: status }); } catch {}
            const declared = Number(response.headers.get('content-length'));
            if (Number.isFinite(declared) && declared > maximum) {
                await response.body?.cancel();
                throw new ProviderFault('E_RESPONSE_LIMIT', '供应商响应超过本次接收上限',
                    { acceptance: status >= 200 && status < 300 ? 'accepted' : 'unknown', httpStatus: status, transportPhase });
            }
            transportPhase = 'response_body';
            try { request.onPhase?.(transportPhase, { httpStatus: status }); } catch {}
            reader = response.body?.getReader();
            let total = 0;
            if (reader) {
                try {
                    while (true) {
                        const item = await reader.read();
                        controller.signal.throwIfAborted();
                        if (item.done) break;
                        total += item.value.byteLength;
                        if (total > maximum) {
                            await reader.cancel();
                            throw new ProviderFault('E_RESPONSE_LIMIT', '供应商响应超过本次接收上限',
                                { acceptance: status >= 200 && status < 300 ? 'accepted' : 'unknown', httpStatus: status, transportPhase });
                        }
                        chunks.push(item.value);
                        await request.onChunk?.(item.value, { status, headers });
                    }
                } catch (error) {
                    await reader.cancel().catch(() => {});
                    throw error;
                } finally { reader.releaseLock(); }
            }
            return { status, headers, body: Buffer.concat(chunks).toString('utf8') };
        } catch (error) {
            controller.abort();
            if (fetched && transportPhase === 'response_body') fetched.reportBodyError(error);
            const telemetry = fetched ? fetched.getTelemetry(transportPhase === 'response_body' ? 'response_body' : undefined) : getErrorTransportTelemetry(error);
            const fault = error instanceof ProviderFault ? error : error instanceof ProviderNetworkError
                ? transportFailure(error, { phase: 'preflight', telemetry })
                : transportFailure(error, { phase: transportPhase, httpStatus: status, aborted: signal?.aborted, timedOut, telemetry });
            if (!fault.rawResponse && chunks.length && status !== undefined) {
                throw new ProviderFault(fault.code, fault.message, { acceptance: fault.acceptance, phase: fault.phase,
                    httpStatus: status, transportPhase: fault.transportPhase ?? transportPhase, transportCause: fault.transportCause,
                    rawResponse: { httpStatus: status, headers, body: Buffer.concat(chunks).toString('utf8'), json: {} } });
            }
            throw fault;
        } finally {
            fetched?.releaseBody?.();
            clearTimeout(timer);
            signal?.removeEventListener('abort', abort);
        }
    }
}

export function endpointUrl(baseUrl: string, suffix: string): string {
    let parsed: URL;
    try { parsed = new URL(baseUrl); } catch { throw new AgentFault('E_PROFILE_INVALID', 'API地址必须为有效HTTP或HTTPS地址'); }
    if (!['https:', 'http:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.search || parsed.hash) {
        throw new AgentFault('E_PROFILE_INVALID', 'API地址不得包含凭据、查询参数或片段');
    }
    const normalized = parsed.href.replace(/\/+$/, '');
    return normalized.endsWith(suffix) ? normalized : `${normalized}${suffix}`;
}

export function attemptTimeout(attempt: ProviderAttempt, now = Date.now()): number {
    const remaining = Date.parse(attempt.snapshot.deadlineAt) - now;
    if (!Number.isFinite(remaining) || remaining <= 0) {
        throw new ProviderFault('E_DEADLINE', '请求发送前已到根期限', { acceptance: 'not_sent' });
    }
    return Math.min(attempt.snapshot.timeoutMs, remaining, 2_147_483_647);
}

export function parseRetryAfter(value: string | undefined, now = Date.now()): number | undefined {
    if (!value) return undefined;
    const seconds = Number(value);
    if (Number.isFinite(seconds) && seconds >= 0) return Math.ceil(seconds * 1000);
    const timestamp = Date.parse(value);
    return Number.isFinite(timestamp) ? Math.max(0, timestamp - now) : undefined;
}

function modelUnavailableReason(httpStatus: number, native: JsonObject | null): string | undefined {
    if (![403, 404, 410].includes(httpStatus) || !native) return undefined;
    const message = (stringValue(native.message) ?? '').slice(0, 4096);
    const code = stringValue(native.code) ?? stringValue(native.type) ?? '';
    if (!/\bmodels?\b/i.test(message) && !/model[_-](?:not[_-]found|unavailable|access)/i.test(code)) return undefined;
    if (/(?:no longer available|not available|unavailable).{0,60}(?:new users|new accounts)/i.test(message)) return 'model_unavailable_for_new_users';
    if (httpStatus === 403 && /access|permission|authoriz|your account|your project/i.test(message)) return 'model_account_access_unavailable';
    if ([404, 410].includes(httpStatus) && /not[_ -]found|does not exist|not supported|no longer available|not available|unavailable|retired|deprecated|decommission/i.test(`${code} ${message}`)) {
        return 'model_not_found_or_unsupported';
    }
    return undefined;
}

function providerPolicyReason(httpStatus: number, native: JsonObject | null): string | undefined {
    if (![400, 403, 451].includes(httpStatus) || !native) return undefined;
    const code = `${stringValue(native.code) ?? ''} ${stringValue(native.type) ?? ''}`;
    const message = (stringValue(native.message) ?? '').slice(0, 4096);
    if (/unsupported_country|region_restricted|country_region_territory|geographic_restriction|location_not_supported/i.test(code)
        || /(?:not (?:available|supported)|unavailable|restricted|blocked).{0,80}(?:your (?:region|country|location)|(?:in|from) (?:this|your|the current) (?:region|country|location))|(?:your (?:region|country|location)|(?:current|account) region).{0,80}(?:not supported|restricted|blocked|unavailable)/i.test(message)) {
        return 'provider_region_restriction';
    }
    return undefined;
}

export function responseUsage(protocol: ProviderProtocol, json: JsonObject): import('../accounting/usage.js').NormalizedUsage {
    return protocol === 'progrok' ? normalizeProgrokUsage(json.usage)
        : normalizeUsage(protocol, protocol === 'gemini' ? json.usageMetadata : json.usage);
}

function geminiCapacityFailure(endpoint: string | undefined, response: JsonObject, error: JsonObject | null): boolean {
    if (!endpoint || error?.status !== 'UNAVAILABLE' || error.code !== 503 || Object.keys(response).some(key => key !== 'error')) return false;
    let url: URL;
    try { url = new URL(endpoint); } catch { return false; }
    if (url.origin !== 'https://generativelanguage.googleapis.com' || url.username || url.password
        || !/^\/v1(?:beta|alpha)?\/models\/[^/]+:(?:streamGenerateContent|generateContent)$/.test(url.pathname)) return false;
    const message = stringValue(error.message)?.slice(0, 4096) ?? '';
    return /\b(?:at capacity|overloaded|experiencing (?:very )?high demand|capacity exhausted)\b/i.test(message)
        && !/\b(?:quota|billing|payment|balance|already processed)\b/i.test(message);
}

function geminiRetryDelay(error: JsonObject | null): number | undefined {
    if (!Array.isArray(error?.details)) return undefined;
    let delay: number | undefined;
    for (const value of error.details) {
        const detail = objectValue(value);
        if (detail?.['@type'] !== 'type.googleapis.com/google.rpc.RetryInfo') continue;
        const match = /^(\d+(?:\.\d{1,9})?)s$/.exec(stringValue(detail.retryDelay) ?? '');
        if (match) delay = Math.max(delay ?? 0, Math.ceil(Number(match[1]) * 1000));
    }
    return delay;
}

function knownTemporaryRejection(protocol: ProviderProtocol | undefined, endpoint: string | undefined, status: number,
    nativeCode: string | undefined, native: JsonObject | null, retryAfterMs: number | undefined): boolean {
    if (!endpoint || !protocol) return false;
    let url: URL;
    try { url = new URL(endpoint); } catch { return false; }
    if (url.protocol !== 'https:' || url.port || url.username || url.password) return false;
    const type = stringValue(native?.type);
    if (protocol === 'openai_responses' && url.hostname === 'api.openai.com') {
        return status === 429 && retryAfterMs !== undefined && (['rate_limit_exceeded', 'slow_down'].includes(nativeCode ?? '') || type === 'rate_limit_error')
            || status === 503 && nativeCode === 'server_is_overloaded';
    }
    if (protocol === 'anthropic' && url.hostname === 'api.anthropic.com') {
        return status === 429 && type === 'rate_limit_error' && retryAfterMs !== undefined || status === 529 && type === 'overloaded_error';
    }
    if (protocol === 'gemini' && url.hostname === 'generativelanguage.googleapis.com' && status === 429 && nativeCode === 'RESOURCE_EXHAUSTED') {
        const details = Array.isArray(native?.details) ? native.details.map(objectValue).filter(value => value !== null) : [];
        return retryAfterMs !== undefined && details.some(detail => detail.reason === 'RATE_LIMIT_EXCEEDED');
    }
    return false;
}

export function decodeResponse(response: HttpResponse, protocol?: ProviderProtocol, endpoint?: string): FullRawProviderResponse {
    let json: JsonObject | null = null;
    try { json = objectValue(JSON.parse(response.body)); } catch {}
    if (!json) {
        throw new ProviderFault('E_RESPONSE_INCOMPLETE', '供应商未返回完整JSON对象',
            { acceptance: response.status >= 200 && response.status < 300 ? 'accepted' : 'unknown', httpStatus: response.status,
                rawResponse: { httpStatus: response.status, headers: response.headers, body: response.body, json: {}, parseError: 'invalid_json_or_non_object' } });
    }
    const raw = { httpStatus: response.status, headers: response.headers, body: response.body, json };
    if (response.status >= 200 && response.status < 300 && (!json.error || protocol === 'openai_responses'
        && ['failed', 'incomplete', 'cancelled'].includes(String(json.status)) && Array.isArray(json.output))) return raw;
    const native = objectValue(json.error);
    const nativeValue = stringValue(native?.code) ?? stringValue(native?.status) ?? stringValue(native?.type);
    const nativeCode = nativeValue && /^[A-Za-z0-9_.-]{1,80}$/.test(nativeValue) ? nativeValue : undefined;
    const httpStatus = response.status;
    const quota = httpStatus === 402 || /insufficient_quota|insufficient_balance|billing_hard_limit|quota_exceeded|credit_balance_exhausted|(?:organization|project)_(?:spend|usage)_limit_exceeded/i.test(nativeCode ?? '');
    const capacity = protocol === 'gemini' && httpStatus === 503 && geminiCapacityFailure(endpoint, json, native);
    const headerDelay = parseRetryAfter(response.headers['retry-after']);
    const nativeDelay = protocol === 'gemini' ? geminiRetryDelay(native) : undefined;
    const retryAfterMs = nativeDelay === undefined ? headerDelay : Math.max(headerDelay ?? 0, nativeDelay);
    const temporary = !quota && (capacity || knownTemporaryRejection(protocol, endpoint, httpStatus, nativeCode, native, retryAfterMs));
    const policyReason = providerPolicyReason(httpStatus, native);
    const nativeReason = policyReason ?? modelUnavailableReason(httpStatus, native);
    const code = quota ? 'E_QUOTA' : policyReason ? 'E_PROVIDER_POLICY' : nativeReason ? 'E_MODEL_UNAVAILABLE' : [401, 403].includes(httpStatus) ? 'E_AUTH' : httpStatus === 429 ? 'E_RATE_LIMIT' : temporary ? 'E_PROVIDER_TEMPORARY'
        : [400, 404, 405, 413, 422].includes(httpStatus) ? 'E_PARAMETER_INVALID' : 'E_RESULT_UNKNOWN';
    const executionEvidence = json.usage != null || json.usageMetadata != null
        || (Array.isArray(json.output) && json.output.length > 0) || (Array.isArray(json.candidates) && json.candidates.length > 0)
        || (Array.isArray(json.choices) && json.choices.length > 0);
    const metadata = objectValue(json.metadata);
    const goLimit = !executionEvidence && protocol === 'compatible_chat' && httpStatus === 429
        && endpoint === 'https://opencode.ai/inference/go/openai/v1/chat/completions'
        && json.type === 'error' && native?.type === 'GoUsageLimitError' && metadata?.product === 'go'
        && retryAfterMs !== undefined && retryAfterMs > 0 && !json.id && !json.response && !json.content;
    const rejected = !executionEvidence && ([400, 401, 402, 403, 404, 405, 410, 413, 422, 451].includes(httpStatus) || temporary || goLimit) && native !== null;
    const summary = goLimit ? `OpenCode Go 的${metadata.limitName === '5 hour' ? '五小时' : ''}用量已达上限，这次请求未受理。可在约 ${Math.ceil(retryAfterMs / 60000)} 分钟后继续，或换模型服务商`
        : capacity ? 'Gemini 现在请求太多，暂时接不了这条消息'
        : policyReason ? '供应商限制了当前账号或地区的访问，请在服务商控制台核对地区与账号条件'
        : nativeReason === 'model_unavailable_for_new_users' ? '供应商当前未向新用户提供所选模型，请核对账户可用性与目录'
        : nativeReason === 'model_account_access_unavailable' ? '当前账户或项目无权使用所选模型，请核对账户可用性'
        : nativeReason ? '供应商未找到所选模型或不支持该模型操作，请核对最新目录与账户可用性' : '供应商请求未成功';
    throw new ProviderFault(goLimit ? 'E_QUOTA' : code, `${summary}（HTTP ${httpStatus}），原始响应已保留`,
        { acceptance: executionEvidence ? 'accepted' : rejected ? 'rejected' : 'unknown', phase: executionEvidence ? 'accepted' : rejected ? 'rejected' : 'unknown',
            httpStatus, nativeCode, ...(nativeReason ? { nativeReason } : {}),
            retryAfterMs, rawResponse: raw, retryable: temporary && rejected,
            ...(protocol && (json.usage !== undefined || json.usageMetadata !== undefined) ? { usage: responseUsage(protocol, json) } : {}) });
}

export function bearerHeaders(credential?: string): Record<string, string> {
    if (credential === undefined) return {};
    if (!credential || /[\r\n]/.test(credential)) throw new ProviderFault('E_AUTH', '凭据内容无效', { acceptance: 'not_sent' });
    return { Authorization: `Bearer ${credential}` };
}
