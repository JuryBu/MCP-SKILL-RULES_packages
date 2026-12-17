import { createHash } from 'node:crypto';
import { AgentFault } from '../protocol.js';
import type { AgentError } from '../protocol.js';
import type { UpperBound } from '../accounting/budget-ledger.js';
import type { NormalizedUsage } from '../accounting/usage.js';
import { normalizeScopedProviderUsage } from '../accounting/usage.js';
import { freezeOwned, prepareAttempt } from './assemble.js';
import { attemptTimeout, safeTransportCause } from './http.js';
import { ProviderFault } from './types.js';
import { sharedQuotaScheduler } from './quota.js';
import { originalResponseId, preserveUnknown, retainObservedUsage, retryDelay, retryDisposition } from './attempt-recovery.js';
import type { RetryProgress } from './attempt-recovery.js';
import { assertProfileCanSend } from '../profiles/dispatch-policy.js';
import type { ProfileSpend } from '../profiles/dispatch-policy.js';
import type { ProviderProfile } from './types.js';
import type { QuotaScheduler } from './quota.js';
import type { Acceptance, HttpTransport, LookupResult, NormalizedResponse, ProviderAdapter, ProviderAttempt, ProviderPartial, RawProviderResponse, RequestSnapshot } from './types.js';

export interface RecordedFailure {
    error: AgentError;
    acceptance: Acceptance;
    rawResponse?: RawProviderResponse;
    partialResponse?: NormalizedResponse;
    usage?: NormalizedUsage;
}

export type PreparedDispatch = { status: 'send' } | { status: 'committed'; response: NormalizedResponse }
    | { status: 'unknown' | 'already_dispatching' | 'rejected' };

export interface DispatchJournalPort {
    prepareAttempt(attempt: ProviderAttempt, upperBound: UpperBound): Promise<PreparedDispatch>;
    commitResponse(attempt: ProviderAttempt, response: NormalizedResponse): Promise<{ canExecuteTools: boolean; acceptedForAction?: false }>;
    recordFailure(attempt: ProviderAttempt, failure: RecordedFailure): Promise<void>;
    recordPartial?(attempt: ProviderAttempt, partial: ProviderPartial): Promise<void>;
}

export interface CredentialAccess {
    withCredential<Value>(credentialRef: string, generation: number, use: (credential: string) => Promise<Value>): Promise<Value>;
}

interface AttemptOptions {
    signal?: AbortSignal;
    stopNewRequests?: AbortSignal;
    attemptId?: string;
    onAttemptReserved?: (attempt: ProviderAttempt) => Promise<void>;
    onPartial?: (attempt: ProviderAttempt, partial: ProviderPartial) => void | Promise<void>;
    onRetry?: (waiting: boolean, details: RetryProgress) => Promise<void>;
}

export interface DispatchOptions {
    journal: DispatchJournalPort;
    transport: HttpTransport;
    credentials?: CredentialAccess;
    maxAttempts?: number;
    random?: () => number;
    now?: () => number;
    sleep?: (milliseconds: number, signal?: AbortSignal) => Promise<void>;
    quotaScheduler?: QuotaScheduler;
    onPartial?: (attempt: ProviderAttempt, partial: ProviderPartial) => void | Promise<void>;
    readProfileForDispatch?: (profileId: string) => Promise<ProviderProfile | null>;
    readProfileSpend?: (profileId: string, excludeAttemptId?: string) => Promise<ProfileSpend>;
}

export function abortableSleep(milliseconds: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return Promise.reject(new ProviderFault('E_CANCELLED', '等待期间已取消', { acceptance: 'not_sent' }));
    return new Promise((resolve, reject) => {
        const onAbort = (): void => { clearTimeout(timer); signal?.removeEventListener('abort', onAbort);
            reject(new ProviderFault('E_CANCELLED', '等待期间已取消', { acceptance: 'not_sent' })); };
        const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, milliseconds);
        signal?.addEventListener('abort', onAbort, { once: true });
    });
}

function asProviderFault(error: unknown): ProviderFault {
    if (error instanceof ProviderFault) return error;
    return new ProviderFault('E_RESULT_UNKNOWN', '本次请求未取得可确认的完整结果，保留原尝试及费用预留',
        { acceptance: 'unknown', phase: 'dispatching', transportCause: safeTransportCause(error) });
}

function identifyFailure(fault: ProviderFault, attempt: ProviderAttempt): ProviderFault {
    const identified = new ProviderFault(fault.code, fault.message, { acceptance: fault.acceptance, phase: fault.phase,
        httpStatus: fault.httpStatus, nativeCode: fault.nativeCode, nativeReason: fault.nativeReason,
        transportCause: fault.transportCause, transportPhase: fault.transportPhase, retryAfterMs: fault.retryAfterMs,
        retryable: fault.retryable, rawResponse: fault.rawResponse,
        partialResponse: fault.partialResponse ? { ...fault.partialResponse, usage: normalizeScopedProviderUsage(fault.partialResponse.usage, attempt.snapshot.endpoint) } : undefined,
        usage: fault.usage ? normalizeScopedProviderUsage(fault.usage, attempt.snapshot.endpoint) : undefined,
        attemptId: attempt.attemptId, actionId: attempt.snapshot.actionId });
    if (fault.acceptance === 'not_sent' && fault.code.startsWith('E_PROFILE_') && fault.details && identified.details) {
        for (const key of ['profileId', 'expiresAt', 'maxCumulativeCost', 'spend']) {
            if (Object.hasOwn(fault.details, key)) identified.details[key] = fault.details[key];
        }
    }
    return identified;
}

function routeChecked(snapshot: RequestSnapshot, response: NormalizedResponse): NormalizedResponse {
    response = freezeOwned({
        ...response,
        requestModelId: response.requestModelId ?? snapshot.modelId,
        requestEndpoint: response.requestEndpoint ?? snapshot.endpoint,
        usage: normalizeScopedProviderUsage(response.usage, snapshot.endpoint),
    });
    const policy = snapshot.profile.routePolicy;
    const wrongModel = response.modelId !== null && !policy.allowedModels.includes(response.modelId);
    const wrongRoute = response.routeId !== null && policy.allowedRoutes.length > 0 && !policy.allowedRoutes.includes(response.routeId);
    const unverifiedAggregator = policy.kind === 'pinned_aggregator' && response.routeId === null;
    if (!wrongModel && !wrongRoute && !unverifiedAggregator) return response;
    return freezeOwned({ ...response, canExecuteTools: false, stop: { ...response.stop, kind: 'unknown' },
        problems: [...response.problems, 'E_ROUTE_MISMATCH'] });
}

export class ProviderDispatcher {
    private readonly now: () => number;
    private readonly sleep: (milliseconds: number, signal?: AbortSignal) => Promise<void>;
    private readonly maxAttempts: number;
    private readonly inFlightActions = new Set<string>();

    constructor(private readonly options: DispatchOptions) {
        this.now = options.now ?? Date.now;
        this.sleep = options.sleep ?? abortableSleep;
        this.maxAttempts = options.maxAttempts ?? 3;
        if (!Number.isSafeInteger(this.maxAttempts) || this.maxAttempts < 1 || this.maxAttempts > 3) {
            throw new AgentFault('E_ATTEMPT_LIMIT', '同一动作提交上限必须为一至三次');
        }
    }

    private async checkProfile(snapshot: RequestSnapshot, excludeAttemptId?: string): Promise<void> {
        const profile = this.options.readProfileForDispatch ? await this.options.readProfileForDispatch(snapshot.profile.profileId) : snapshot.profile;
        if (!profile) throw new ProviderFault('E_PROFILE_DISABLED', '此API配置已在本地停用', { acceptance: 'not_sent' });
        const spend = profile.dispatchPolicy?.maxCumulativeCost ? await this.options.readProfileSpend?.(profile.profileId, excludeAttemptId) : undefined;
        assertProfileCanSend(profile, spend, this.now());
    }

    private async recordFailure(attempt: ProviderAttempt, failure: RecordedFailure): Promise<void> {
        try {
            await this.options.journal.recordFailure(attempt, failure);
            return;
        } catch (error) {
            const persistenceCode = error instanceof AgentFault ? error.code : 'E_FAILURE_PERSISTENCE';
            if (['MEDIA_CODEC_LIMIT', 'STORAGE_CONTENT_LIMIT', 'STORAGE_DECOMPRESS_LIMIT'].includes(persistenceCode)
                && (failure.rawResponse || failure.partialResponse)) {
                const raw = failure.rawResponse ?? failure.partialResponse?.raw;
                const rawBody = typeof raw?.body === 'string' ? raw.body : undefined;
                const rawStats = rawBody !== undefined
                    ? { bodyBytes: Buffer.byteLength(rawBody), bodySha256: createHash('sha256').update(rawBody).digest('hex') }
                    : raw?.rawRef
                        ? { bodyBytes: raw.rawRef.bodyBytes, bodySha256: raw.rawRef.bodySha256 }
                        : {};
                const compact: RecordedFailure = { acceptance: failure.acceptance,
                    error: { ...failure.error, details: { ...failure.error.details,
                        responsePersistence: { code: persistenceCode, completeResponseSaved: false,
                            ...(raw ? { httpStatus: raw.httpStatus, ...rawStats } : {}) } } },
                    ...(failure.usage ? { usage: failure.usage } : {}) };
                try {
                    await this.options.journal.recordFailure(attempt, compact);
                    return;
                } catch {}
            }
            throw new ProviderFault(failure.error.code, '原请求的派发状态保留，执行回执尚未可靠保存，请核对原尝试',
                { acceptance: failure.acceptance, nativeCode: persistenceCode, nativeReason: failure.error.code,
                    rawResponse: failure.rawResponse, partialResponse: failure.partialResponse, usage: failure.usage,
                    attemptId: attempt.attemptId, actionId: attempt.snapshot.actionId, retryable: false });
        }
    }

    async execute(adapter: ProviderAdapter, snapshot: RequestSnapshot, rootBudgetId: string, upperBound: UpperBound,
        options: AttemptOptions = {}): Promise<NormalizedResponse> {
        adapter.validate(snapshot);
        if (options.stopNewRequests?.aborted) {
            throw new ProviderFault('E_CANCELLED', '已停止发起新请求，在途请求继续收尾', { acceptance: 'not_sent' });
        }
        const queueSignal = options.signal && options.stopNewRequests
            ? AbortSignal.any([options.signal, options.stopNewRequests])
            : (options.signal ?? options.stopNewRequests);
        const action = JSON.stringify([snapshot.conversationId, snapshot.runId, snapshot.runEpoch, snapshot.actionId]);
        if (this.inFlightActions.has(action)) throw new AgentFault('E_ACTION_IN_PROGRESS', '原步骤正在等待结果，请继续观察原任务');
        this.inFlightActions.add(action);
        const recovery: { unresolved?: ProviderFault } = {};
        try {
            return await (this.options.quotaScheduler ?? sharedQuotaScheduler).run(snapshot.profile.quotaScopeId,
                () => this.executeWithinQuota(adapter, snapshot, rootBudgetId, upperBound, options, recovery),
                { signal: queueSignal, deadlineAt: snapshot.deadlineAt });
        } catch (error) {
            if (recovery.unresolved && !(error instanceof ProviderFault && ['accepted', 'unknown'].includes(error.acceptance))) {
                throw preserveUnknown(recovery.unresolved, error);
            }
            throw error;
        } finally {
            this.inFlightActions.delete(action);
        }
    }

    private async waitForRetry(options: AttemptOptions, details: RetryProgress): Promise<void> {
        const signal = options.signal && options.stopNewRequests
            ? AbortSignal.any([options.signal, options.stopNewRequests]) : options.signal ?? options.stopNewRequests;
        try {
            await options.onRetry?.(true, details);
            await this.sleep(details.retryAfterMs, signal);
            if (signal?.aborted) throw new ProviderFault('E_CANCELLED', '已停止等待', { acceptance: 'not_sent' });
        } finally {
            await options.onRetry?.(false, details);
        }
    }

    private async tryOriginal(adapter: ProviderAdapter, attempt: ProviderAttempt, fault: ProviderFault,
        observedId: string | undefined, options: AttemptOptions): Promise<NormalizedResponse | undefined> {
        const providerResponseId = originalResponseId(fault, observedId);
        if (!adapter.supportsResponseLookup || !providerResponseId || !['accepted', 'unknown'].includes(fault.acceptance)
            || options.signal?.aborted || fault.code === 'E_CANCELLED' || fault.code === 'E_COMMIT_UNKNOWN'
            || options.stopNewRequests?.aborted || attempt.snapshot.profile.remoteRetention !== 'allowed') return;
        const signal = options.signal && options.stopNewRequests
            ? AbortSignal.any([options.signal, options.stopNewRequests]) : options.signal ?? options.stopNewRequests;
        try {
            const found = await this.lookup(adapter, attempt, signal, {
                providerResponseId, onRetry: options.onRetry, retryAfterMs: fault.retryAfterMs });
            if (found.status === 'found') return retainObservedUsage(found.response, fault);
            if (fault.details) fault.details.lookupStatus = found.status;
        } catch (error) {
            if (fault.details) fault.details.lookupStatus = error instanceof AgentFault ? error.code : 'unavailable';
        }
        return;
    }

    private async recordAndBackOff(attempt: ProviderAttempt, fault: ProviderFault, options: AttemptOptions,
        index: number, sawPartial: boolean, recovery: { unresolved?: ProviderFault }): Promise<void> {
        const { snapshot } = attempt;
        await this.recordFailure(attempt, { error: { ...fault.toJSON(), actionId: snapshot.actionId, attemptId: attempt.attemptId },
            acceptance: fault.acceptance, ...(fault.rawResponse ? { rawResponse: fault.rawResponse } : {}),
            ...(fault.partialResponse ? { partialResponse: fault.partialResponse } : {}), ...(fault.usage ? { usage: fault.usage } : {}) });
        const disposition = retryDisposition(snapshot, fault, sawPartial);
        if (!disposition || index + 1 >= this.maxAttempts || options.signal?.aborted || options.stopNewRequests?.aborted) throw fault;
        if (disposition === 'reserved') recovery.unresolved = fault;
        const wait = retryDelay(index, this.options.random?.() ?? Math.random(), fault.retryAfterMs);
        if (this.now() + wait >= Date.parse(snapshot.deadlineAt) || wait > 2_147_483_647) {
            if (recovery.unresolved) throw recovery.unresolved;
            throw new ProviderFault('E_RETRY_DEADLINE', '服务商要求等待的时间超过了本次时限，已停止重试', {
                acceptance: fault.acceptance, retryAfterMs: wait, httpStatus: fault.httpStatus,
                attemptId: attempt.attemptId, actionId: snapshot.actionId, nativeCode: fault.nativeCode,
                transportPhase: fault.transportPhase, transportCause: fault.transportCause });
        }
        try {
            await this.waitForRetry(options, { provider: snapshot.profile.protocol, retryAfterMs: wait,
                retryNumber: index + 1, maxRetries: this.maxAttempts - 1, previousAttemptId: attempt.attemptId,
                operation: 'resubmit', ...(disposition === 'reserved' ? { previousAcceptanceUnknown: true } : {}) });
        } catch (error) {
            if (options.stopNewRequests?.aborted && !options.signal?.aborted) throw fault;
            throw error;
        }
    }

    private async executeWithinQuota(adapter: ProviderAdapter, snapshot: RequestSnapshot, rootBudgetId: string, upperBound: UpperBound,
        options: AttemptOptions, recovery: { unresolved?: ProviderFault }): Promise<NormalizedResponse> {
        adapter.validate(snapshot);
        for (let index = 0; index < this.maxAttempts; index++) {
            await this.checkProfile(snapshot);
            const attempt = prepareAttempt(snapshot, rootBudgetId, index === 0 ? options.attemptId : undefined);
            if (options.signal?.aborted) throw new ProviderFault('E_CANCELLED', '请求发送前已取消', { acceptance: 'not_sent' });
            if (options.stopNewRequests?.aborted) throw new ProviderFault('E_CANCELLED', '已停止发起新请求，在途请求继续收尾', { acceptance: 'not_sent' });
            attemptTimeout(attempt, this.now());
            const prepared = await this.options.journal.prepareAttempt(attempt, upperBound);
            if (prepared.status === 'committed') return freezeOwned({ ...prepared.response, canExecuteTools: false });
            if (prepared.status !== 'send') {
                throw new ProviderFault('E_RESULT_UNKNOWN', '该尝试已有执行记录，先查询原结果', { acceptance: 'unknown' });
            }
            let response: NormalizedResponse;
            let adapterEntered = false;
            let transportEntered = false;
            let sawPartial = false;
            let observedId: string | undefined;
            const trackedTransport: HttpTransport = { request: (request, signal) => {
                transportEntered = true;
                return this.options.transport.request(request, signal);
            } };
            try {
                if (options.onAttemptReserved) {
                    try { await options.onAttemptReserved(attempt); }
                    catch {
                        throw new ProviderFault('E_DISPATCH_LINK', '未能保存本次请求的恢复编号，已停止发送',
                            { acceptance: 'not_sent', phase: 'prepared', transportPhase: 'preflight' });
                    }
                }
                const send = async (credential?: string): Promise<NormalizedResponse> => {
                    adapterEntered = true;
                    await this.checkProfile(snapshot, attempt.attemptId);
                    if (options.signal?.aborted) throw new ProviderFault('E_CANCELLED', '请求发送前已取消', { acceptance: 'not_sent' });
                    if (options.stopNewRequests?.aborted) throw new ProviderFault('E_CANCELLED', '已停止发起新请求，在途请求继续收尾', { acceptance: 'not_sent' });
                    attemptTimeout(attempt, this.now());
                    const expiry = upperBound.expiresAt ?? snapshot.pricingSnapshot?.expiresAt ?? snapshot.price?.expiresAt;
                    if (expiry && Date.parse(expiry) <= this.now()) throw new ProviderFault('E_PRICE_UNKNOWN', '实际发送前费用上界已过期', { acceptance: 'not_sent' });
                    return adapter.send(attempt, { transport: trackedTransport, credential, conversationId: snapshot.conversationId, onPartial: async partial => {
                        sawPartial = true;
                        if (partial.providerResponseId) observedId ??= partial.providerResponseId;
                        await this.options.journal.recordPartial?.(attempt, partial);
                        await options.onPartial?.(attempt, partial);
                        await this.options.onPartial?.(attempt, partial);
                    } }, options.signal);
                };
                const profile = snapshot.profile;
                if (profile.credentialRef) {
                    if (!this.options.credentials) throw new ProviderFault('E_SECRET_BACKEND', '未提供受保护的凭据读取端口', { acceptance: 'not_sent' });
                    response = await this.options.credentials.withCredential(profile.credentialRef, snapshot.credentialGeneration, send);
                } else response = await send();
            } catch (error) {
                const fault = identifyFailure(error instanceof ProviderFault ? error : !transportEntered
                    ? new ProviderFault(error instanceof AgentFault ? error.code : adapterEntered ? 'E_TRANSPORT_UNSENT' : 'E_SECRET_BACKEND', '请求发送前的准备未完成',
                        { acceptance: 'not_sent', phase: 'prepared', transportPhase: 'preflight', transportCause: safeTransportCause(error) })
                    : asProviderFault(error), attempt);
                const original = await this.tryOriginal(adapter, attempt, fault, observedId, options);
                if (!original) {
                    await this.recordAndBackOff(attempt, fault, options, index, sawPartial, recovery);
                    continue;
                }
                response = original;
            }
            response = routeChecked(snapshot, response);
            let committed: Awaited<ReturnType<DispatchJournalPort['commitResponse']>>;
            try {
                committed = await this.options.journal.commitResponse(attempt, response);
            } catch {
                const fault = new ProviderFault('E_COMMIT_UNKNOWN', '远端结果已收到，本地提交尚未确认，保留原尝试并停止工具执行',
                    { acceptance: 'accepted', attemptId: attempt.attemptId, actionId: snapshot.actionId });
                await this.recordFailure(attempt, { error: { ...fault.toJSON(), attemptId: attempt.attemptId, actionId: snapshot.actionId },
                    acceptance: 'accepted', rawResponse: response.raw, usage: response.usage });
                throw fault;
            }
            if (committed.acceptedForAction === false) {
                throw new ProviderFault('E_RESPONSE_SUPERSEDED', '原步骤已不再等待这份回答，已保留回执和费用，不执行其中的工具',
                    { acceptance: 'accepted', attemptId: attempt.attemptId, actionId: snapshot.actionId });
            }
            return freezeOwned({ ...response, canExecuteTools: response.canExecuteTools && committed.canExecuteTools
                && !options.signal?.aborted });
        }
        throw new AgentFault('E_ATTEMPT_LIMIT', '本动作已达到提交上限');
    }

    async lookup(adapter: ProviderAdapter, attempt: ProviderAttempt, signal?: AbortSignal,
        options: { providerResponseId?: string; onRetry?: AttemptOptions['onRetry']; retryAfterMs?: number } = {}): Promise<LookupResult> {
        const waits = [2000, 5000, 15_000];
        const query = async (): Promise<LookupResult> => {
            const lookup = async (credential?: string): Promise<LookupResult> => {
                if (signal?.aborted) throw new ProviderFault('E_CANCELLED', '已停止查原单', { acceptance: 'not_sent' });
                const timeout = attemptTimeout(attempt, this.now());
                const limited = AbortSignal.timeout(timeout);
                return adapter.lookup({ attemptId: attempt.attemptId, snapshot: attempt.snapshot,
                    ...(options.providerResponseId ? { providerResponseId: options.providerResponseId } : {}) },
                { transport: this.options.transport, credential }, signal ? AbortSignal.any([signal, limited]) : limited);
            };
            if (!attempt.snapshot.profile.credentialRef) return lookup();
            if (!this.options.credentials) throw new ProviderFault('E_SECRET_BACKEND', '原结果查询缺少受保护凭据端口', { acceptance: 'not_sent' });
            return this.options.credentials.withCredential(attempt.snapshot.profile.credentialRef, attempt.snapshot.credentialGeneration, lookup);
        };
        let result: LookupResult = { status: 'pending' };
        let minimum = options.retryAfterMs ?? 0;
        for (const [index, scheduled] of waits.entries()) {
            const wait = Math.max(scheduled, minimum);
            minimum = 0;
            if (signal?.aborted || wait > 2_147_483_647 || this.now() + wait >= Date.parse(attempt.snapshot.deadlineAt)) break;
            await this.waitForRetry({ signal, onRetry: options.onRetry }, { provider: attempt.snapshot.profile.protocol,
                operation: 'lookup', previousAttemptId: attempt.attemptId, retryNumber: index + 1,
                maxRetries: waits.length, retryAfterMs: wait });
            if (signal?.aborted || this.now() >= Date.parse(attempt.snapshot.deadlineAt)) break;
            try {
                result = await query();
            } catch (error) {
                if (signal?.aborted || index + 1 === waits.length || !(error instanceof ProviderFault)
                    || (!error.retryable && error.code !== 'E_RESULT_UNKNOWN')) throw error;
                minimum = error.retryAfterMs ?? 0;
                continue;
            }
            if (result.status === 'pending') continue;
            if (result.status !== 'found') return result;
            if (result.response.attemptId !== attempt.attemptId
                || options.providerResponseId && result.response.providerResponseId !== options.providerResponseId) {
                throw new AgentFault('E_RESPONSE_IDENTITY', '原单查询返回了不同的请求标识，已停止采用结果');
            }
            if (!result.response.complete) return { status: 'pending' };
            return { status: 'found', response: routeChecked(attempt.snapshot, result.response) };
        }
        return result;
    }
}
