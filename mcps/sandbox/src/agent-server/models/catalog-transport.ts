import { setTimeout as sleep } from 'node:timers/promises';
import { AgentFault } from '../protocol.js';
import { objectValue } from '../providers/assemble.js';
import { decodeResponse, parseRetryAfter, safeTransportCause } from '../providers/http.js';
import { ProviderFault } from '../providers/types.js';
import type { HttpRequest, HttpResponse, HttpTransport, ProviderProtocol } from '../providers/types.js';

const temporaryStatuses = new Set([429, 500, 502, 503, 504]);
const temporaryResponseCodes = new Set(['E_RATE_LIMIT', 'E_PROVIDER_TEMPORARY', 'E_RESULT_UNKNOWN', 'E_RESPONSE_INCOMPLETE']);
const temporaryTransportCodes = new Set<string | number>([
    'ECONNRESET', 'ECONNABORTED', 'ECONNREFUSED', 'EAI_AGAIN', 'EPIPE', 'ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT',
    'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'UND_ERR_SOCKET', 'UND_ERR_CLOSED', 'UND_ERR_RES_CONTENT_LENGTH_MISMATCH',
]);
const authenticationCodes = new Set(['invalid_api_key', 'authentication_error', 'unauthenticated', 'permission_denied', 'forbidden']);
const maxRetries = 2;

function catalogTimeout(): AgentFault {
    return new AgentFault('E_CATALOG_TIMEOUT', '目录刷新已到等待期限，保留旧目录');
}

export function catalogCancellation(signal: AbortSignal): AgentFault {
    return signal.reason instanceof DOMException && signal.reason.name === 'TimeoutError'
        ? catalogTimeout() : new AgentFault('E_CANCELLED', '目录刷新已取消，保留旧目录');
}

export function assertCatalogActive(signal?: AbortSignal): void {
    if (signal?.aborted) throw catalogCancellation(signal);
}

function connectionInterrupted(error: unknown): boolean {
    if (error instanceof AgentFault && (!(error instanceof ProviderFault)
        || !['E_RESULT_UNKNOWN', 'E_TRANSPORT_UNSENT'].includes(error.code)
        || (error.httpStatus !== undefined && !(error.httpStatus >= 200 && error.httpStatus < 300)))) return false;
    const cause = error instanceof ProviderFault ? error.transportCause : safeTransportCause(error);
    return [cause?.code, cause?.causeCode].some(code => code !== undefined && temporaryTransportCodes.has(code));
}

function responseRetryDelay(response: HttpResponse, protocol: ProviderProtocol, endpoint: string): number | undefined {
    if (!temporaryStatuses.has(response.status)) return undefined;
    try {
        decodeResponse(response, protocol, endpoint);
    } catch (error) {
        if (!(error instanceof ProviderFault) || !temporaryResponseCodes.has(error.code)) return undefined;
        const native = objectValue(error.rawResponse?.json?.error);
        if ([native?.code, native?.type, native?.status].some(code => typeof code === 'string' && authenticationCodes.has(code.toLowerCase()))) {
            throw new AgentFault('E_AUTH', '模型目录接口未获授权或没有访问权限，保留旧目录', { httpStatus: response.status });
        }
        const header = Object.entries(response.headers).find(([name]) => name.toLowerCase() === 'retry-after')?.[1];
        return Math.max(parseRetryAfter(header) ?? 0, error.retryAfterMs ?? 0);
    }
    return undefined;
}

async function requestCatalogGet(transport: HttpTransport, protocol: ProviderProtocol, request: HttpRequest,
    signal?: AbortSignal): Promise<HttpResponse> {
    const deadline = performance.now() + request.timeoutMs;
    for (let retryIndex = 0; ; retryIndex++) {
        assertCatalogActive(signal);
        const timeoutMs = retryIndex === 0 ? request.timeoutMs : Math.floor(deadline - performance.now());
        if (timeoutMs < 1) throw catalogTimeout();
        let response: HttpResponse | undefined;
        let fault: unknown;
        try {
            response = await transport.request({ ...request, timeoutMs }, signal);
        } catch (error) {
            assertCatalogActive(signal);
            if (!connectionInterrupted(error)) throw error;
            fault = error;
        }
        assertCatalogActive(signal);
        if (response && performance.now() >= deadline) throw catalogTimeout();
        const retryAfter = response ? responseRetryDelay(response, protocol, request.url) : 0;
        const backoff = 150 * 2 ** retryIndex;
        const waitMs = Math.ceil(Math.max(backoff, retryAfter ?? 0) + Math.random() * backoff);
        if (retryAfter === undefined || retryIndex === maxRetries || performance.now() + waitMs >= deadline) {
            if (response) return response;
            throw fault;
        }
        try {
            await sleep(waitMs, undefined, { signal });
        } catch (error) {
            assertCatalogActive(signal);
            throw error;
        }
    }
}

export function catalogTransport(transport: HttpTransport, protocol: ProviderProtocol, refreshSignal?: AbortSignal): HttpTransport {
    return { request(request, requestSignal) {
        const signal = refreshSignal && requestSignal && refreshSignal !== requestSignal
            ? AbortSignal.any([refreshSignal, requestSignal]) : requestSignal ?? refreshSignal;
        if (request.method !== 'GET' || request.body !== undefined || request.onChunk) return transport.request(request, signal);
        return requestCatalogGet(transport, protocol, request, signal);
    } };
}
