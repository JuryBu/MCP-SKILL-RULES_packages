import { AgentFault } from '../protocol.js';
import type { ProviderProfile } from '../providers/types.js';
import type { CatalogSnapshot, ModelCatalog, ModelEntry } from './catalog.js';
import { catalogDeclarationGuidance, catalogRefreshAfterRecovery, catalogRefreshCommand, formatCatalogLocalTime } from './catalog-guidance.js';

export interface ExecutionLookup {
    routeId?: string | null;
    role?: '主模型' | '压缩模型' | '计数模型' | '子任务模型';
    signal?: AbortSignal;
    deadlineAt?: string;
    readOnly?: boolean;
}

interface Failure {
    code: string;
    reason: string;
    httpStatus?: number;
}

const timeoutMs = 12_000;
const cooldownMs = 15_000;

function failureOf(error: unknown): Failure {
    const status = error instanceof AgentFault ? error.details?.httpStatus : undefined;
    const code = error instanceof AgentFault ? error.code : '';
    if (code === 'E_CATALOG_TIMEOUT') return { code, reason: '等待目录超时' };
    if (typeof status === 'number' && Number.isInteger(status) && status >= 400 && status <= 599) {
        const reason = status === 401 || status === 403 ? '目录访问未获授权' : status === 429 ? '服务商限制了刷新频率' : '服务商未能返回目录';
        return { code: 'E_CATALOG_HTTP', httpStatus: status, reason: reason + '（HTTP ' + status + '）' };
    }
    if (code === 'E_CATALOG_CONFLICT') return { code, reason: '刷新期间目录有其他更新' };
    if (code === 'E_CATALOG_INCOMPLETE' || code === 'E_CATALOG_LIMIT') return { code, reason: '服务商返回的目录不完整或超限' };
    if (code === 'E_SECRET_BACKEND') return { code, reason: '无法读取此配置的凭据' };
    return { code: 'E_CATALOG_REFRESH', reason: '未能取得模型目录，请检查连接和 API 配置' };
}

async function waitFor<Value>(work: Promise<Value>, signal: AbortSignal, error: () => AgentFault): Promise<Value> {
    let onAbort: () => void;
    const cancelled = new Promise<never>((_, reject) => {
        onAbort = () => reject(error());
        if (signal.aborted) onAbort();
        else signal.addEventListener('abort', onAbort, { once: true });
    });
    try { return await Promise.race([work, cancelled]); }
    finally { signal.removeEventListener('abort', onAbort!); }
}

function expiredLimit(entry: ModelEntry | undefined, now: number) {
    if (!entry || entry.retired) return undefined;
    return [entry.contextWindow, entry.maxOutputTokens, entry.parameters.maxOutputTokens]
        .find(item => item && item.status !== 'unknown' && Date.parse(item.expiresAt) <= now);
}

function refreshRecovery(profileId: string, failure: Failure): string {
    if (failure.code === 'E_CAPABILITY_UNKNOWN') return '';
    if (failure.httpStatus === 503) return catalogRefreshAfterRecovery(profileId);
    const prerequisite = failure.httpStatus === 401 || failure.httpStatus === 403 ? '确认该 API 配置的凭据和目录访问权限后'
        : failure.httpStatus === 429 ? '等服务商解除目录请求限流后' : '排除上述目录问题后';
    return prerequisite + '，可用 ' + catalogRefreshCommand(profileId) + '（models.refresh）单独刷新目录。';
}

export function createExecutionCatalog(models: ModelCatalog, refresh: (profile: ProviderProfile, signal: AbortSignal, readOnly: boolean) => Promise<CatalogSnapshot>,
    verify: (profile: ProviderProfile) => Promise<void>, now: () => number) {
    const shutdown = new AbortController();
    const pending = new Map<string, Promise<CatalogSnapshot>>();
    const failures = new Map<string, { version: string | null; until: number; failure: Failure }>();

    const discover = (profile: ProviderProfile, key: string, version: string | null, readOnly: boolean) => {
        const ongoing = pending.get(key);
        if (ongoing) return ongoing;
        const signal = AbortSignal.any([shutdown.signal, AbortSignal.timeout(timeoutMs)]);
        const attempt = async () => {
            const current = await models.port.read(profile.profileId);
            if (current && current.catalogVersion !== version && current.profileRevision === profile.revision
                && Date.parse(current.expiresAt) > now()) return current;
            try {
                return await refresh(profile, signal, readOnly);
            } catch (error) {
                if (!(error instanceof AgentFault) || error.code !== 'E_CATALOG_CONFLICT') throw error;
                const replacement = await models.port.read(profile.profileId);
                if (!replacement || replacement.catalogVersion === version) throw error;
                return replacement;
            }
        };
        const work = waitFor(attempt(), signal, () => new AgentFault('E_CATALOG_TIMEOUT', '自动刷新目录超时'))
            .catch(error => {
                if (failures.size >= 128) failures.delete(failures.keys().next().value!);
                failures.set(key, { version, until: now() + cooldownMs, failure: failureOf(error) });
                throw error;
            }).finally(() => pending.delete(key));
        pending.set(key, work);
        return work;
    };

    const getExecutionModel = async (profile: ProviderProfile, modelId: string, options: ExecutionLookup = {}) => {
        const routeId = options.routeId ?? null;
        const cancelled = () => new AgentFault('E_CANCELLED', '已取消等待模型目录');
        if (options.signal?.aborted || shutdown.signal.aborted) throw cancelled();
        let catalog: CatalogSnapshot | null;
        let staleLimit: ReturnType<typeof expiredLimit>;
        try {
            const result = await models.get(profile.profileId, modelId, routeId);
            catalog = result.catalog;
            staleLimit = expiredLimit(result.entry, now());
            if (!profile.discovery.enabled || (catalog.profileRevision === profile.revision
                && Date.parse(catalog.expiresAt) > now() && !staleLimit)) return result;
        } catch (error) {
            if (!(error instanceof AgentFault) || error.code !== 'E_MODEL_NOT_FOUND' || !profile.discovery.enabled) throw error;
            catalog = await models.port.read(profile.profileId);
            if (catalog && catalog.profileRevision === profile.revision && Date.parse(catalog.expiresAt) > now()) {
                return models.get(profile.profileId, modelId, routeId);
            }
        }

        await verify(profile);
        if (options.signal?.aborted || shutdown.signal.aborted) throw cancelled();
        const readOnly = options.readOnly === true;
        const key = JSON.stringify([profile.profileId, profile.revision, profile.credentialGeneration, readOnly]);
        const version = catalog?.catalogVersion ?? null;
        const previous = failures.get(key);
        const failed = (failure: Failure, snapshot = catalog, limit = staleLimit) => {
            const role = options.role;
            const expiresAt = snapshot?.expiresAt ?? null;
            const evidenceExpiresAt = limit?.expiresAt ?? null;
            const displayExpiry = formatCatalogLocalTime(evidenceExpiresAt ?? expiresAt);
            const reason = !snapshot ? '本地还没有模型目录' : snapshot.profileRevision !== profile.revision ? 'API 配置已变更'
                : displayExpiry ? '模型资料已于 ' + displayExpiry + ' 到期' : '模型资料已到期';
            const failureText = failure.code === 'E_CAPABILITY_UNKNOWN' ? failure.reason : '自动刷新失败：' + failure.reason;
            return new AgentFault(role === '主模型' || role === '压缩模型' ? 'CONTEXT_CONFIG_INVALID' : 'E_CAPABILITY_UNKNOWN',
                (role ?? '模型') + ' ' + modelId + '：' + reason + '。' + failureText + '。'
                    + refreshRecovery(profile.profileId, failure) + catalogDeclarationGuidance(profile.profileId),
                { profileId: profile.profileId, modelId, expiresAt, evidenceExpiresAt, autoRefreshError: failure });
        };
        if (previous && previous.version === version && previous.until > now()) throw failed(previous.failure);
        const remaining = options.deadlineAt ? Date.parse(options.deadlineAt) - now() : Infinity;
        const timeout = () => new AgentFault('E_CATALOG_TIMEOUT', '等待目录的时间已用完');
        if (!(remaining > 0)) throw failed(failureOf(timeout()));
        const signals = [shutdown.signal];
        if (options.signal) signals.push(options.signal);
        if (remaining < timeoutMs) signals.push(AbortSignal.timeout(Math.ceil(remaining)));
        const signal = AbortSignal.any(signals);
        let refreshed: CatalogSnapshot;
        try {
            refreshed = await waitFor(discover(profile, key, version, readOnly), signal,
                () => options.signal?.aborted || shutdown.signal.aborted ? cancelled() : timeout());
        } catch (error) {
            if (options.signal?.aborted || shutdown.signal.aborted) throw cancelled();
            if (error instanceof AgentFault && (error.code === 'MODEL_STALE' || error.code.startsWith('E_PROFILE_'))) throw error;
            throw failed(failureOf(error));
        }
        await verify(profile);
        const fresh = readOnly ? { catalog: refreshed, entry: refreshed.entries.find(item => item.modelId === modelId && item.routeId === routeId) }
            : await models.get(profile.profileId, modelId, routeId);
        if (options.signal?.aborted || shutdown.signal.aborted) throw cancelled();
        if (fresh.catalog.profileRevision !== profile.revision || Date.parse(fresh.catalog.expiresAt) <= now()) {
            throw failed({ code: 'E_CATALOG_CONFLICT', reason: '新目录与当前配置不符或已过期' });
        }
        if (!fresh.entry) throw new AgentFault('E_MODEL_NOT_FOUND', '刷新后的目录没有该模型及路由');
        const refreshedLimit = expiredLimit(fresh.entry, now());
        if (refreshedLimit) {
            const failure = { code: 'E_CAPABILITY_UNKNOWN', reason: '刷新后仍没有有效的模型声明' };
            failures.set(key, { version: fresh.catalog.catalogVersion, until: now() + cooldownMs, failure });
            throw failed(failure, fresh.catalog, refreshedLimit);
        }
        return { catalog: fresh.catalog, entry: fresh.entry };
    };
    return { getExecutionModel, close: () => shutdown.abort() };
}
