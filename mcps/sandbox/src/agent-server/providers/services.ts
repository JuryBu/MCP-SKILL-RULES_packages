import { AgentFault, canonicalJson } from '../protocol.js';
import type { JsonObject } from '../protocol.js';
import { BudgetLedger } from '../accounting/budget-ledger.js';
import type { AccountingPort, UpperBound } from '../accounting/budget-ledger.js';
import { estimateUpperBound } from '../accounting/usage.js';
import { ModelCatalog, modelScope, resolveParameters, validateCapabilities, validateModelEntry } from '../models/catalog.js';
import type { CatalogPort, ModelEntry } from '../models/catalog.js';
import { createExecutionCatalog } from '../models/execution-catalog.js';
import { requireEvidence } from '../models/evidence.js';
import { enrichGoogleCatalogEntry } from '../models/google.js';
import { checkImageCount } from '../models/image-generation.js';
import { hostedImageTool, imageDefaults, isOpenAIImageModel, openAIImageEntry } from '../models/openai-images.js';
import { isOpenAIImagePrice, openAIImageRequestRate } from '../models/openai-image-rate.js';
import { imagePriceVersion, imageRequestRate } from '../models/google-image-rate.js';
import { ProfileStore } from '../profiles/profile-store.js';
import type { ProfilePort } from '../profiles/profile-store.js';
import { freezeRequest, sha256 } from './assemble.js';
import { CompatibleChatAdapter } from './compatible-chat.js';
import { GeminiAdapter } from './gemini.js';
import { OpenAIResponsesAdapter } from './openai-responses.js';
import { AnthropicAdapter } from './anthropic.js';
import { ProgrokAdapter } from './progrok.js';
import { createGeminiTokenCounter } from './gemini-count-tokens.js';
import { ProviderDispatcher } from './dispatch.js';
import type { CredentialAccess, DispatchJournalPort, DispatchOptions } from './dispatch.js';
import { FetchTransport } from './http.js';
import { assertProfileCanSend } from '../profiles/dispatch-policy.js';
import type { ProfileSpend } from '../profiles/dispatch-policy.js';
import type { HttpTransport, NativeSendView, ProviderAdapter, ProviderProfile, ProviderProtocol, RequestSnapshot, RequestVersions } from './types.js';

export interface ProviderServiceOptions {
    accountingPort: AccountingPort;
    profilePort: ProfilePort;
    catalogPort: CatalogPort;
    credentialAccess?: CredentialAccess;
    transport?: HttpTransport;
    now?: () => number;
    readProfileSpend?: (profileId: string, excludeAttemptId?: string) => Promise<ProfileSpend>;
}

export interface PrepareProviderRequest {
    rootBudgetId: string;
    profileRevision?: number;
    compressionDigest?: boolean;
    imageGeneration?: JsonObject;
    profileId: string;
    modelId: string;
    routeId?: string | null;
    parameters: JsonObject;
    view: NativeSendView;
    versions: Omit<RequestVersions, 'catalogVersion' | 'capabilityVersion' | 'priceVersion'>;
    inputModalities: string[];
    outputModalities: string[];
    inputTokenUpperBound: number;
    inputUpperBoundReliable: boolean;
    maxOutputTokens: number;
    timeoutMs?: number;
    deadlineAt?: string;
}

function requestParameters(entry: ModelEntry, profile: Parameters<typeof resolveParameters>[1], values: JsonObject, now: number,
    mode: 'metered' | 'bounded' | 'count', compressionDigest = false) {
    const limit = entry.parameters.maxOutputTokens;
    const nativeImage = mode !== 'bounded' && profile.protocol === 'gemini' && profile.routePolicy.kind === 'direct'
        && profile.baseUrl.replace(/\/+$/, '') === 'https://generativelanguage.googleapis.com/v1beta'
        && entry.protocol === 'gemini' && entry.routeId === null && entry.modelId === 'gemini-nano-banana-3'
        && limit?.status === 'unsupported';
    if (!nativeImage) return { parameters: resolveParameters(entry, profile, values, now, compressionDigest ? 'compression' : 'chat'), nativeImage: false };
    const scope = modelScope(profile, entry.modelId, null);
    try { requireEvidence(limit, scope, now); }
    catch (error) {
        if (!(error instanceof AgentFault) || error.code !== 'E_PARAMETER_UNSUPPORTED') throw error;
    }
    const modalities = requireEvidence(entry.outputModalities, scope, now);
    const maximum = requireEvidence(entry.maxOutputTokens, scope, now);
    const overrides = { ...profile.parameterDefaults, ...values };
    if (mode === 'metered' && overrides.maxOutputTokens !== undefined && overrides.maxOutputTokens !== maximum) {
        throw new AgentFault('E_PARAMETER_UNSUPPORTED', `这款 Gemini 图片模型不能设置输出长度。请使用模型默认上限 ${maximum}，实际费用按回执记录。`);
    }
    delete overrides.maxOutputTokens;
    const parameters = resolveParameters(entry, { ...profile, parameterDefaults: {} }, overrides, now);
    const generation = parameters.generationConfig as JsonObject | undefined;
    if (!modalities.includes('image') || !Array.isArray(generation?.responseModalities)
        || !generation.responseModalities.includes('IMAGE') || generation.maxOutputTokens !== undefined) {
        throw new AgentFault('E_PARAMETER_UNSUPPORTED', '只有明确请求图片输出的 Gemini 生图请求可省略输出长度参数');
    }
    return { parameters, nativeImage: true };
}

export function createProviderServices(options: ProviderServiceOptions) {
    const now = options.now ?? Date.now;
    const ledger = new BudgetLedger(options.accountingPort);
    const profiles = new ProfileStore(options.profilePort);
    const models = new ModelCatalog(options.catalogPort, now);
    const transport = options.transport ?? new FetchTransport();
    const tokenCounter = createGeminiTokenCounter({ profiles, transport, credentialAccess: options.credentialAccess, now });
    const adapters = new Map<ProviderProtocol, ProviderAdapter>([
        ['compatible_chat', new CompatibleChatAdapter()], ['gemini', new GeminiAdapter()],
        ['openai_responses', new OpenAIResponsesAdapter()], ['anthropic', new AnthropicAdapter()], ['progrok', new ProgrokAdapter()],
    ]);
    const adapterFor = (protocol: ProviderProtocol): ProviderAdapter => {
        const adapter = adapters.get(protocol);
        if (!adapter) throw new AgentFault('E_PROTOCOL_UNAVAILABLE', '该协议尚未接入正式Provider');
        return adapter;
    };

    const verifyProfile = async (profile: ProviderProfile) => {
        const latest = await profiles.get(profile.profileId);
        if (!latest || latest.revision !== profile.revision || latest.credentialGeneration !== profile.credentialGeneration) {
            throw new AgentFault('MODEL_STALE', '模型目录刷新时 API 配置或凭据已变化，请重新选择配置');
        }
    };
    const refreshProfile = async (profile: ProviderProfile, signal?: AbortSignal, target = models, automatic = false) => {
        const adapter = adapterFor(profile.protocol);
        const settings = { signal, automatic, enrich: (entry: ModelEntry) => enrichGoogleCatalogEntry(profile, entry, now()),
            beforePublish: () => verifyProfile(profile) };
        if (!profile.credentialRef || profile.protocol === 'progrok') return target.refresh(profile, adapter, { transport }, settings);
        if (!options.credentialAccess) throw new AgentFault('E_SECRET_BACKEND', '缺少受保护的凭据读取端口');
        return options.credentialAccess.withCredential(profile.credentialRef, profile.credentialGeneration,
            credential => target.refresh(profile, adapter, { transport, credential }, settings));
    };
    const refreshModels = async (profileId: string, signal?: AbortSignal) => {
        const profile = await profiles.get(profileId);
        if (!profile) throw new AgentFault('E_PROFILE_NOT_FOUND', 'API配置不存在或已停用');
        return refreshProfile(profile, signal);
    };
    const countingCatalog = new ModelCatalog({ read: id => options.catalogPort.read(id), publish: async () => {} }, now);
    const executionCatalog = createExecutionCatalog(models, async (profile, signal, readOnly) => {
        assertProfileCanSend(profile, profile.dispatchPolicy?.maxCumulativeCost ? await options.readProfileSpend?.(profile.profileId) : undefined, now());
        return refreshProfile(profile, signal, readOnly ? countingCatalog : models, true);
    }, verifyProfile, now);
    const { getExecutionModel } = executionCatalog;

    const prepare = async (input: PrepareProviderRequest): Promise<{ adapter: ProviderAdapter; snapshot: RequestSnapshot; upperBound: UpperBound; missingPricing: string[] }> => {
        const profile = await profiles.get(input.profileId);
        if (!profile) throw new AgentFault('E_PROFILE_NOT_FOUND', 'API配置不存在或已停用');
        assertProfileCanSend(profile, profile.dispatchPolicy?.maxCumulativeCost ? await options.readProfileSpend?.(profile.profileId) : undefined, now());
        const adapter = adapterFor(profile.protocol);
        if (input.profileRevision !== undefined && input.profileRevision !== profile.revision) {
            throw new AgentFault('MODEL_STALE', '准备请求时 API 配置已变化，未发送模型请求');
        }
        const { catalog, entry: stored } = input.compressionDigest || input.profileRevision !== undefined
            ? await models.get(input.profileId, input.modelId, input.routeId ?? null)
            : await getExecutionModel(profile, input.modelId, { routeId: input.routeId, deadlineAt: input.deadlineAt });
        if (catalog.profileRevision !== profile.revision || Date.parse(catalog.expiresAt) <= now()) {
            throw new AgentFault('E_CAPABILITY_UNKNOWN', '目录与当前API配置版本不同或已过期');
        }
        const images = openAIImageEntry(profile, stored, now());
        if (!images && isOpenAIImageModel(profile, input.modelId)) {
            throw new AgentFault('E_CAPABILITY_UNKNOWN', '请核对模型目录、官方服务地址和当前配置允许的生图模型');
        }
        const entry = images ?? stored;
        checkImageCount(profile, entry, input.view, now());
        const account = await ledger.read(input.rootBudgetId);
        const metered = account.budget.mode === 'metered';
        if (!metered && (!account.budget.quotaLimitId || !account.quotaLimit)) throw new AgentFault('E_GLOBAL_BUDGET_REQUIRED', '正式Provider必须关联跨全部根任务的供应商总限额');
        const estimatedAmountMode = account.budget.mode === 'estimated' && account.quotaLimit?.amountMode === 'estimated';
        if (input.maxOutputTokens > account.budget.maxOutputTokens) throw new AgentFault('E_BUDGET_EXCEEDED', '请求最大输出超过根预算上限');
        if (images) {
            if (!metered || profile.dispatchPolicy?.maxCumulativeCost || account.budget.maxCostMicros != null) {
                throw new AgentFault('BUDGET_UNBOUNDED', 'Images 不提供可保证的输出费用上限，仅支持明确按回执记账且未设金额上限的请求');
            }
            if (input.view.tools?.length || input.view.stream || input.compressionDigest) {
                throw new AgentFault('E_PARAMETER_UNSUPPORTED', 'Images 不能用于工具调用、流式请求或上下文整理');
            }
            validateModelEntry(entry, profile);
            const scope = modelScope(profile, input.modelId, null);
            const allowed = requireEvidence(entry.inputModalities, scope, now());
            if (input.inputModalities.some(type => !allowed.includes(type)) || !allowed.includes('text')
                || input.outputModalities.length !== 1 || input.outputModalities[0] !== 'image'
                || !requireEvidence(entry.outputModalities, scope, now()).includes('image')) {
                throw new AgentFault('E_MODALITY_UNSUPPORTED', '请使用文字或参考图输入，输出只选图片');
            }
        } else validateCapabilities(entry, profile, { inputModalities: input.inputModalities, outputModalities: input.outputModalities,
            usesTools: Boolean(input.view.tools?.length), inputTokenUpperBound: input.inputTokenUpperBound,
            maxOutputTokens: input.maxOutputTokens, now: now() });
        const modelProfile = images ? { ...profile, parameterDefaults: imageDefaults(profile.parameterDefaults) } : profile;
        const { parameters: configured, nativeImage } = requestParameters(entry, modelProfile, input.parameters, now(), metered ? 'metered' : 'bounded', input.compressionDigest);
        const nativeDigest = input.compressionDigest && metered && profile.protocol === 'compatible_chat' && profile.routePolicy.kind === 'direct'
            && ['https://api.deepseek.com', 'https://api.deepseek.com/v1'].includes(profile.baseUrl.replace(/\/+$/, ''))
            && entry.routeId === null && ['deepseek-flash', 'deepseek-v4-pro'].includes(entry.modelId)
            && !input.view.tools?.length && !Object.hasOwn(configured, 'response_format');
        if (profile.protocol === 'openai_responses' && Object.hasOwn(configured, 'imageGeneration')) {
            throw new AgentFault('E_PARAMETER_CONFLICT', '生图工具不能由模型默认值或参数映射自动开启');
        }
        let imageToolPricing;
        if (input.imageGeneration !== undefined) {
            const tool = hostedImageTool(profile, entry.modelId, input.imageGeneration);
            if (!metered || account.budget.maxCostMicros != null || profile.dispatchPolicy?.maxCumulativeCost
                || input.view.tools?.length || input.compressionDigest || !requireEvidence(entry.tools, modelScope(profile, entry.modelId, null), now())) {
                throw new AgentFault('BUDGET_UNBOUNDED', '须使用已声明支持工具的主模型，单独按回执记账，且不设置金额上限');
            }
            const target = catalog.entries.find(item => item.modelId === tool.model && item.routeId === null);
            const enabled = target && openAIImageEntry(profile, target, now());
            if (!enabled || !requireEvidence(enabled.outputModalities, modelScope(profile, enabled.modelId, null), now()).includes('image')) {
                throw new AgentFault('E_CAPABILITY_UNKNOWN', '当前目录没有核实所选图片模型，先查 models.get');
            }
            const { model: _model, action: _action, ...settings } = input.imageGeneration;
            imageToolPricing = openAIImageRequestRate(profile, enabled, settings, enabled.pricing.value, now());
            for (const option of ['tool_choice', 'max_tool_calls', 'parallel_tool_calls']) {
                if (Object.hasOwn(configured, option)) throw new AgentFault('E_PARAMETER_CONFLICT', '生图工具独占本次调用，不能覆盖 ' + option);
            }
        }
        const parameters: JsonObject = input.imageGeneration ? { ...configured, imageGeneration: input.imageGeneration }
            : nativeDigest ? { ...configured, response_format: { type: 'json_object' } } : configured;
        if (['mcp_servers', 'container', 'skills', 'web_search_options', 'cachedContent'].some(name => Object.hasOwn(parameters, name))) {
            throw new AgentFault('BUDGET_UNBOUNDED', '首版硬预算尚未接入这些远端工具或存储费用');
        }
        const nativeMaximum = profile.protocol === 'gemini'
            ? (parameters.generationConfig as JsonObject | undefined)?.maxOutputTokens
            : parameters.max_tokens ?? parameters.max_completion_tokens ?? parameters.max_output_tokens;
        if (!images && (nativeImage ? input.maxOutputTokens !== entry.maxOutputTokens.value : nativeMaximum !== input.maxOutputTokens)) {
            throw new AgentFault('E_BUDGET_UNBOUNDED', '实际请求必须包含与预算一致的最大输出限制');
        }
        let billableOutputMaximum = input.maxOutputTokens;
        let billableOutputReliable = !nativeImage && !images && !input.imageGeneration;
        const outputSpecification = entry.parameters.maxOutputTokens?.value;
        const visibleOutputOnly = outputSpecification?.outputLimitKind === 'visible_tokens'
            || profile.protocol === 'progrok' && outputSpecification?.wirePath === 'max_tokens' && outputSpecification.outputLimitKind !== 'all_output_tokens';
        if (visibleOutputOnly) {
            if (!metered && !estimatedAmountMode) throw new AgentFault('BUDGET_UNBOUNDED', '可见回答限额之外的计费输出缺少可核实上界');
            billableOutputReliable = false;
        }
        const scope = modelScope(profile, entry.modelId, entry.routeId);
        let supportsStreaming = false;
        try { supportsStreaming = requireEvidence(entry.streaming, scope, now()) === true; }
        catch (error) { if (input.view.stream === true) throw error; }
        const streaming = images ? false : input.view.stream ?? supportsStreaming;
        if (streaming && !supportsStreaming) throw new AgentFault('E_PARAMETER_UNSUPPORTED', '当前模型缺少有效流式支持声明');
        if (entry.pricing.source === 'verified_fixture' && !['127.0.0.1', '[::1]'].includes(new URL(profile.baseUrl).hostname)) {
            throw new AgentFault('BUDGET_UNBOUNDED', 'fixture价格只用于本地确定性端点，真实服务需要人工或官方的有效计价证据');
        }
        let price = null;
        try { price = requireEvidence(entry.pricing, scope, now()); }
        catch (error) { if (account.budget.mode === 'hard') throw new AgentFault('BUDGET_UNBOUNDED', '当前模型缺少可靠价格，硬预算阻止付费'); }
        if (images) price = openAIImageRequestRate(profile, entry, parameters, price, now());
        else if (metered && nativeImage && !input.view.tools?.length && (!price || price.coversAllParameters === undefined && price.parameterHash === undefined)) {
            price = imageRequestRate(profile, entry, parameters, price, now());
        }
        if (price && price.coversAllParameters !== true && price.parameterHash !== sha256(canonicalJson(parameters))) {
            if (metered) price = null;
            else throw new AgentFault('E_PRICE_SCOPE', '冻结价格没有覆盖本次实际参数或明确的最坏情况');
        }
        const estimate = price && !images && !input.imageGeneration ? estimateUpperBound({ price, maxInputTokens: input.inputTokenUpperBound, maxOutputTokens: billableOutputMaximum,
            maxCacheWriteTokens: input.inputTokenUpperBound,
            includesMedia: nativeImage || input.inputModalities.concat(input.outputModalities).some(modality => modality !== 'text'), now: now() }) : null;
        const unpricedRoot = metered && account.budget.currency === 'XXX' && price?.currency === 'USD'
            && (nativeImage && price.priceVersion === imagePriceVersion || images && isOpenAIImagePrice(price));
        if (price && price.currency !== account.budget.currency && !unpricedRoot) throw new AgentFault('E_CURRENCY_MISMATCH', '模型价格与根预算币种不同');
        const reliable = Boolean(input.inputUpperBoundReliable && billableOutputReliable && estimate?.amountMicros !== null && estimate?.amountMicros !== undefined);
        if (!metered && !estimatedAmountMode && !reliable) throw new AgentFault('BUDGET_UNBOUNDED', '本次请求缺少可靠输入或费用上界');
        if (estimatedAmountMode && (estimate?.amountMicros === null || estimate?.amountMicros === undefined || estimate.amountMicros < 1)) {
            throw new AgentFault('BUDGET_UNBOUNDED', '估计金额累计模式需要有效单价和有限非零预留金额');
        }
        const deadline = Math.min(Date.parse(account.budget.deadlineAt), input.deadlineAt ? Date.parse(input.deadlineAt) : Infinity);
        if (!Number.isFinite(deadline) || deadline <= now()) throw new AgentFault('E_BUDGET_DEADLINE', '请求期限无效或已到期');
        const snapshot = freezeRequest({ adapter, profile, versions: { ...input.versions, catalogVersion: catalog.catalogVersion,
            capabilityVersion: sha256(canonicalJson(entry)), priceVersion: price?.priceVersion ?? null }, modelId: input.modelId,
            view: input.view, stream: streaming, parameters, rootBudgetId: input.rootBudgetId, pricingSnapshot: price ?? undefined,
            imageToolPricing: imageToolPricing ?? undefined,
            requirePricingSnapshot: account.budget.mode === 'hard' || Boolean(account.quotaLimit), frozenAt: new Date(now()).toISOString(),
            timeoutMs: input.timeoutMs, deadlineAt: new Date(deadline).toISOString() });
        return { adapter, snapshot, upperBound: { currency: account.budget.currency, amountMicros: unpricedRoot ? null : estimate?.amountMicros ?? null,
            reliable, source: reliable ? 'price_table' : 'estimated', sourceRef: price?.sourceRef ?? 'explicit-estimated-root-budget',
            ...(!reliable && !images ? { estimateBasis: { inputTokens: input.inputTokenUpperBound, outputTokens: billableOutputMaximum,
                outputLimitKind: visibleOutputOnly ? 'visible_tokens' : entry.parameters.maxOutputTokens?.value?.outputLimitKind ?? 'all_output_tokens',
                missingHardBounds: [...(!input.inputUpperBoundReliable ? ['input_tokens'] : []), ...(!billableOutputReliable ? ['billable_output_tokens'] : [])] } } : {}),
            ...(price ? { expiresAt: price.expiresAt } : {}) }, missingPricing: estimate?.missing ?? (price ? [] : ['price']) };
    };

    const createDispatcher = (journal: DispatchJournalPort, overrides: Omit<DispatchOptions, 'journal' | 'transport' | 'credentials'> = {}) =>
        new ProviderDispatcher({ journal, transport, credentials: options.credentialAccess, now,
            readProfileForDispatch: profileId => profiles.get(profileId), readProfileSpend: options.readProfileSpend, ...overrides });

    const countRequestTokens = async (profileId: string, modelId: string, source: NativeSendView | ((entry: ModelEntry) => Promise<NativeSendView>),
        signal: AbortSignal | undefined, deadlineAt: string, parameters: JsonObject, identity?: { conversationId: string; profileRevision?: number; credentialGeneration?: number }) => {
        const profile = await profiles.get(profileId);
        if (!profile) throw new AgentFault('E_PROFILE_NOT_FOUND', 'API配置不存在或已停用');
        if (identity?.profileRevision !== undefined && profile.revision !== identity.profileRevision
            || identity?.credentialGeneration !== undefined && profile.credentialGeneration !== identity.credentialGeneration) {
            throw new AgentFault('MODEL_STALE', '计数前 API 配置或凭据已变化');
        }
        const { catalog, entry } = typeof source !== 'function' && identity?.profileRevision !== undefined
            ? await models.get(profileId, modelId)
            : await getExecutionModel(profile, modelId, { role: '计数模型', signal, deadlineAt, readOnly: true });
        if (catalog.profileRevision !== profile.revision || Date.parse(catalog.expiresAt) <= now()) {
            throw new AgentFault('E_CAPABILITY_UNKNOWN', '计数目录与当前API配置版本不同或已过期');
        }
        const view = typeof source === 'function' ? await source(entry) : source;
        checkImageCount(profile, entry, view, now());
        return tokenCounter.countTokens(profileId, modelId, view, signal, deadlineAt,
            requestParameters(entry, profile, parameters, now(), 'count').parameters, identity);
    };

    let closing: Promise<void> | undefined;
    const close = (): Promise<void> => {
        executionCatalog.close();
        return closing ??= tokenCounter.close().then(() => options.transport ? undefined : transport.close?.());
    };

    return { ledger, profiles, models, getExecutionModel, credentialAccess: options.credentialAccess, adapterFor, prepareRequest: prepare, refreshModels, createDispatcher,
        countTokens: tokenCounter.countTokens, countRequestTokens, close };
}
