import type { JsonObject } from '../protocol.js';
import { SUMMARY_END, SUMMARY_LENGTH } from './display-summary.js';
import { assembleResponse, freezeOwned, immutableJson, objectValue, stringValue } from './assemble.js';
import { decodeResponse, responseUsage, safeTransportCause } from './http.js';
import { ProviderStreamAssembly } from './stream-assembly.js';
import { ProviderFault } from './types.js';
import { providerRequestHeaders } from './request-identity.js';
import { watchProviderContent } from './provider-idle.js';
import type { HttpRequest, HttpResponse, NormalizedResponse, ProviderAttempt, RawProviderResponse, SendContext, TransportPhase } from './types.js';

interface ChunkClassification {
    keepAliveOnly: boolean;
    commentLines: number;
    coalesceWithEvent: boolean;
}

interface ChunkPushSummary extends ChunkClassification {
    eventCount: number;
}

class EventStreamDecoder {
    private readonly decoder = new TextDecoder('utf-8', { fatal: true });
    private buffer = '';
    private data: string[] = [];
    private eventType = 'message';
    private inCommentLine = false;
    private readonly wire: string[] = [];

    constructor(private readonly accept: (type: string, data: JsonObject | null) => Promise<void>) {}

    get body(): string { return this.wire.join(''); }

    classifyDecodedText(text: string, final = false, rawByteLength = text.length): ChunkClassification {
        let preview = this.buffer + text;
        let pendingData = this.data.length;
        const hadPendingData = pendingData > 0;
        let inComment = this.inCommentLine;
        let commentLines = 0;
        let blankLines = 0;
        let hasNonComment = false;
        let emittedEvents = 0;
        while (true) {
            const newline = preview.search(/[\r\n]/);
            if (newline < 0 || (!final && preview[newline] === '\r' && newline === preview.length - 1)) break;
            const line = preview.slice(0, newline);
            const skip = preview[newline] === '\r' && preview[newline + 1] === '\n' ? 2 : 1;
            preview = preview.slice(newline + skip);
            if (!line) {
                inComment = false;
                blankLines++;
                if (pendingData > 0) {
                    emittedEvents++;
                    pendingData = 0;
                }
            } else if (line.startsWith(':')) {
                commentLines++;
                inComment = false;
            } else {
                inComment = false;
                hasNonComment = true;
                const separator = line.indexOf(':');
                const name = separator < 0 ? line : line.slice(0, separator);
                if (name === 'data') pendingData++;
            }
        }
        const trailingComment = preview.startsWith(':');
        const trailingBlankCr = preview === '\r';
        const trailingNonComment = preview.length > 0 && !trailingComment && !trailingBlankCr;
        if (trailingComment && (text.length > 0 || (inComment && rawByteLength > 0))) {
            commentLines++;
        }
        const hasKeepAliveSignal = commentLines > 0 || blankLines > 0 || trailingBlankCr;
        const keepAliveOnly = hasKeepAliveSignal && !hasNonComment && emittedEvents === 0
            && !hadPendingData && pendingData === 0 && !trailingNonComment;
        const coalesceWithEvent = emittedEvents > 0;
        return { keepAliveOnly, commentLines, coalesceWithEvent };
    }

    async push(chunk: Uint8Array, final = false,
        beforeEvents?: (info: ChunkClassification) => Promise<void> | void): Promise<ChunkPushSummary> {
        const text = this.decoder.decode(chunk, { stream: !final });
        const classification = this.classifyDecodedText(text, final, chunk.byteLength);
        this.wire.push(text);
        if (beforeEvents) await beforeEvents(classification);
        this.buffer += text;
        let eventCount = 0;
        while (true) {
            const newline = this.buffer.search(/[\r\n]/);
            if (newline < 0 || (!final && this.buffer[newline] === '\r' && newline === this.buffer.length - 1)) break;
            const line = this.buffer.slice(0, newline);
            const skip = this.buffer[newline] === '\r' && this.buffer[newline + 1] === '\n' ? 2 : 1;
            this.buffer = this.buffer.slice(newline + skip);
            if (!line) {
                this.inCommentLine = false;
                if (this.data.length) {
                    const payload = this.data.join('\n');
                    eventCount++;
                    if (payload === '[DONE]') await this.accept('[DONE]', null);
                    else {
                        const event = objectValue(JSON.parse(payload));
                        if (!event) throw new Error('Stream data must be an object');
                        await this.accept(this.eventType === 'message' ? stringValue(event.type) ?? 'message' : this.eventType, event);
                    }
                }
                this.data = [];
                this.eventType = 'message';
            } else if (line.startsWith(':')) {
                this.inCommentLine = false;
            } else {
                this.inCommentLine = false;
                const separator = line.indexOf(':');
                const name = separator < 0 ? line : line.slice(0, separator);
                const value = separator < 0 ? '' : line.slice(separator + 1).replace(/^ /, '');
                if (name === 'data') this.data.push(value);
                else if (name === 'event') this.eventType = value;
            }
        }
        this.inCommentLine = this.buffer.startsWith(':');
        if (final && (this.buffer.trim() || this.data.length)) throw new Error('Incomplete stream frame');
        return {
            keepAliveOnly: classification.keepAliveOnly,
            commentLines: classification.commentLines,
            coalesceWithEvent: classification.coalesceWithEvent,
            eventCount,
        };
    }
}

export async function requestProviderResponse(attempt: ProviderAttempt, context: SendContext, request: HttpRequest,
    normalize: (attemptId: string, raw: RawProviderResponse) => NormalizedResponse, signal?: AbortSignal,
    options?: { semanticIdleTimeoutMs?: number }): Promise<RawProviderResponse> {
    const protocol = attempt.snapshot.profile.protocol;
    request = { ...request, headers: providerRequestHeaders(attempt.snapshot.profile, request.headers,
        { purpose: 'generation', conversationId: attempt.snapshot.conversationId }) };
    const watchdog = watchProviderContent(request.timeoutMs, signal, options?.semanticIdleTimeoutMs);
    const send = async (onChunk = request.onChunk): Promise<HttpResponse> => {
        let transportPhase: TransportPhase = 'fetch_invoked';
        let httpStatus: number | undefined;
        try {
            const response = await context.transport.request({ ...request, onChunk, onPhase: (phase, detail) => {
                transportPhase = phase;
                httpStatus = detail.httpStatus ?? httpStatus;
                request.onPhase?.(phase, detail);
            } }, watchdog.signal);
            httpStatus = response.status;
            transportPhase = 'response_body';
            watchdog.signal.throwIfAborted();
            return response;
        } catch (error) {
            const code = watchdog.timeoutCode;
            const fault = error instanceof ProviderFault ? error : undefined;
            if (!code || fault && !['E_RESULT_UNKNOWN', 'E_CANCELLED'].includes(fault.code)) throw error;
            const status = fault?.httpStatus ?? httpStatus;
            const acceptance = fault?.acceptance ?? (status !== undefined && status >= 200 && status < 300 ? 'accepted' : 'unknown');
            const message = code === 'E_PROVIDER_FIRST_CONTENT_TIMEOUT' ? '等待供应商首个有效输出超时'
                : '供应商许久未继续输出有效内容';
            throw new ProviderFault(code, `${message}，保留原尝试、已收到的内容和费用预留`, {
                acceptance, phase: fault?.phase, httpStatus: status, transportPhase: fault?.transportPhase ?? transportPhase,
                transportCause: fault?.transportCause ?? safeTransportCause(error), retryable: false,
                rawResponse: fault?.rawResponse, partialResponse: fault?.partialResponse, usage: fault?.usage,
            });
        } finally {
            watchdog.close();
        }
    };
    if (!attempt.snapshot.streaming) return decodeResponse(await send(), protocol, request.url);
    const state = new ProviderStreamAssembly(protocol);
    let displayThought = '';
    let displayTruncated = false;
    let seq = 0;
    let streamed = false;
    let status = 200;
    let headers: Record<string, string> = {};
    const emit = async (type: string, native: JsonObject | null): Promise<void> => {
        const display = state.accept(type, native);
        if (display.semantic === true) watchdog.observeContent();
        if (display.thoughtDelta && !displayTruncated && protocol !== 'gemini') {
            const remaining = SUMMARY_LENGTH - displayThought.length;
            if (display.thoughtDelta.length <= remaining) displayThought += display.thoughtDelta;
            else {
                const prefix = display.thoughtDelta.slice(0, remaining);
                displayThought += prefix.replace(/[\uD800-\uDBFF]$/, '') + SUMMARY_END;
                displayTruncated = true;
            }
        }
        await context.onPartial?.({ attemptId: attempt.attemptId, seq: ++seq, receivedAt: new Date().toISOString(), kind: 'event',
            eventType: type, native: native ? immutableJson(native) : null, providerResponseId: state.responseId, ...display });
    };
    const decoder = new EventStreamDecoder(emit);
    const raw = (complete: boolean, body = decoder.body): RawProviderResponse => ({ httpStatus: status, headers, body,
        json: state.data, stream: { protocol, complete, eventCount: state.eventCount,
            ...(displayThought ? { displayThought } : {}) } });
    try {
        const response = await send(async (chunk, metadata) => {
            status = metadata.status;
            headers = metadata.headers;
            if (status < 200 || status >= 300 || !/text\/event-stream/i.test(headers['content-type'] ?? '')) return;
            streamed = true;
            await decoder.push(chunk, false, async ({ keepAliveOnly, commentLines, coalesceWithEvent }) => {
                await context.onPartial?.({ attemptId: attempt.attemptId, seq: ++seq, receivedAt: new Date().toISOString(), kind: 'transport',
                    eventType: 'transport.chunk', native: null, providerResponseId: state.responseId, receivedBytes: chunk.byteLength,
                    ...(keepAliveOnly ? { keepAliveOnly: true } : {}),
                    ...(commentLines > 0 ? { commentLines } : {}),
                    ...(coalesceWithEvent ? { coalesceWithEvent: true } : {}) });
            });
        });
        status = response.status;
        headers = response.headers;
        if (status < 200 || status >= 300 || !streamed && !/text\/event-stream/i.test(headers['content-type'] ?? '')) return decodeResponse(response, protocol, request.url);
        if (!streamed) { streamed = true; await decoder.push(Buffer.from(response.body)); }
        await decoder.push(new Uint8Array(), true);
        if (!state.complete) throw new ProviderFault(state.failed ? 'E_PROVIDER_STREAM' : 'E_RESPONSE_INCOMPLETE',
            '原生流未完整结束，原事件、部分结果和费用事实保留', { acceptance: 'accepted', rawResponse: raw(false) });
        return raw(true, response.body);
    } catch (error) {
        if (!streamed) throw error;
        const fault = error instanceof ProviderFault ? error : undefined;
        const original = raw(false, fault?.rawResponse?.body || decoder.body);
        let partialResponse: NormalizedResponse | undefined;
        try {
            const normalized = assembleResponse(attempt.attemptId, original, normalize);
            partialResponse = freezeOwned({ ...normalized,
                requestModelId: normalized.requestModelId ?? attempt.snapshot.modelId,
                requestEndpoint: normalized.requestEndpoint ?? attempt.snapshot.endpoint,
                complete: false, canExecuteTools: false,
                usage: { ...normalized.usage, issues: [...normalized.usage.issues, 'partial_stream_usage'] },
                stop: { ...normalized.stop, kind: 'unknown' as const }, problems: [...normalized.problems, 'E_RESPONSE_INCOMPLETE'] });
        } catch {}
        const hasUsage = state.data.usage !== undefined || state.data.usageMetadata !== undefined;
        const usage = hasUsage ? responseUsage(protocol, state.data) : undefined;
        throw new ProviderFault(fault?.code ?? 'E_RESPONSE_INCOMPLETE', fault?.message ?? '原生流接收或保存中断，原请求保留，停止自动重发',
            { acceptance: 'accepted', phase: 'accepted', httpStatus: status, transportPhase: fault?.transportPhase,
                transportCause: fault?.transportCause ?? safeTransportCause(error), rawResponse: original, partialResponse,
                ...(usage ? { usage: { ...usage, issues: [...usage.issues, 'partial_stream_usage'] } } : {}) });
    }
}
