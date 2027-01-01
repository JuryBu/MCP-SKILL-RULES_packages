import { randomUUID } from 'node:crypto';
import { AgentFault, canonicalJson } from '../protocol.js';
import type { JsonObject, JsonValue } from '../protocol.js';
import { validatePrice } from '../accounting/usage.js';
import type { PriceEntry } from '../accounting/usage.js';
import { immutableJson, objectValue, stringValue } from '../providers/assemble.js';
import { normalizeCompatibleChatMetadata } from '../providers/compatible-chat.js';
import { normalizeProgrokMetadata } from './progrok.js';
import type { DiscoveryPage, ProviderAdapter, ProviderProfile, ProviderProtocol, SendContext } from '../providers/types.js';
import { requireEvidence, validateEvidence } from './evidence.js';
import type { Evidence, EvidenceScope } from './evidence.js';
import { catalogLayers, composeCatalogEntries, effectiveCatalog } from './catalog-layers.js';
import type { CatalogSourceScope } from './catalog-layers.js';
import { normalizeDocumentedMetadata } from './metadata.js';
import { catalogState } from './catalog-state.js';
import { openAIImageEntry } from './openai-images.js';
import { catalogDeclarationGuidance, catalogDiscoveryDisabled, catalogRefreshAfterRecovery, catalogRefreshCommand, formatCatalogLocalTime } from './catalog-guidance.js';
import { assertCatalogActive, catalogCancellation, catalogTransport } from './catalog-transport.js';

export interface ParameterSpec {
    type: 'number' | 'integer' | 'string' | 'boolean' | 'object' | 'array';
    enum?: JsonValue[];
    min?: number;
    max?: number;
    default?: JsonValue;
    required?: boolean;
    wirePath: string;
    outputLimitKind?: 'visible_tokens' | 'all_output_tokens';
    outputLimitSourceRef?: string;
    schema?: JsonObject;
}

export interface ModelEntry {
    modelId: string;
    displayName: string;
    protocol: ProviderProtocol;
    routeId: string | null;
    contextWindow: Evidence<number>;
    maxInputTokens?: Evidence<number>;
    thinking?: Evidence<boolean>;
    maxOutputTokens: Evidence<number>;
    inputModalities: Evidence<string[]>;
    outputModalities: Evidence<string[]>;
    tools: Evidence<boolean>;
    streaming: Evidence<boolean>;
    parameters: Record<string, Evidence<ParameterSpec>>;
    pricing: Evidence<PriceEntry>;
    rawMetadata: JsonObject;
    retired: boolean;
    contextLimitMode?: 'combined' | 'separate';
}

export interface CatalogSnapshot {
    schemaVersion: 1;
    catalogVersion: string;
    profileId: string;
    profileRevision: number;
    observedAt: string;
    expiresAt: string;
    entries: ModelEntry[];
    sourceScope?: CatalogSourceScope;
    discoveryEntries?: ModelEntry[];
    declarations?: ModelEntry[];
}

export interface CatalogPort {
    read(profileId: string): Promise<CatalogSnapshot | null>;
    publish(snapshot: CatalogSnapshot, expectedVersion: string | null): Promise<void>;
}

export class MemoryCatalogPort implements CatalogPort {
    private readonly catalogs = new Map<string, CatalogSnapshot>();
    async read(profileId: string): Promise<CatalogSnapshot | null> {
        const current = this.catalogs.get(profileId);
        return current ? structuredClone(current) : null;
    }
    async publish(snapshot: CatalogSnapshot, expectedVersion: string | null): Promise<void> {
        if ((this.catalogs.get(snapshot.profileId)?.catalogVersion ?? null) !== expectedVersion) {
            throw new AgentFault('E_CATALOG_CONFLICT', '模型目录已被其他刷新更新');
        }
        this.catalogs.set(snapshot.profileId, immutableJson(snapshot));
    }
}

export function modelScope(profile: ProviderProfile, modelId: string, routeId: string | null): EvidenceScope {
    return { endpoint: profile.baseUrl.replace(/\/+$/, ''), modelId, routeId };
}

export function entryFromMetadata(profile: ProviderProfile, metadata: JsonObject, observedAt: string, expiresAt: string): ModelEntry {
    const modelId = stringValue(metadata.id) ?? stringValue(metadata.name)?.replace(/^models\//, '');
    if (!modelId) throw new AgentFault('E_CATALOG_INCOMPLETE', '模型目录条目缺少精确模型ID');
    const scope = modelScope(profile, modelId, null);
    const base = { source: 'api' as const, sourceRef: profile.baseUrl, observedAt, expiresAt, scope,
        version: `metadata-${observedAt}`, confidence: 'declared' as const };
    const unknown = <Value>(): Evidence<Value> => ({ ...base, value: null, status: 'unknown' });
    const count = (value: JsonValue | undefined): Evidence<number> => typeof value === 'number' && Number.isSafeInteger(value) && value > 0
        ? { ...base, value, status: 'supported' } : unknown<number>();
    const entry: ModelEntry = { modelId, displayName: stringValue(metadata.displayName) ?? modelId, protocol: profile.protocol, routeId: null,
        contextWindow: count(profile.protocol === 'gemini' ? metadata.inputTokenLimit : undefined),
        maxOutputTokens: count(profile.protocol === 'gemini' ? metadata.outputTokenLimit : undefined),
        inputModalities: unknown(), outputModalities: unknown(), tools: unknown(), streaming: unknown(), parameters: {},
        pricing: unknown(), rawMetadata: metadata, retired: false, contextLimitMode: profile.protocol === 'gemini' ? 'separate' : 'combined' };
    if (profile.protocol === 'progrok') return normalizeDocumentedMetadata(profile, normalizeProgrokMetadata(profile, entry));
    return normalizeDocumentedMetadata(profile, profile.protocol === 'compatible_chat' ? normalizeCompatibleChatMetadata(entry) : entry);
}

export function validateModelEntry(entry: ModelEntry, profile: ProviderProfile): void {
    if (!entry || typeof entry !== 'object' || typeof entry.modelId !== 'string' || !entry.modelId || entry.protocol !== profile.protocol
        || (entry.routeId !== null && typeof entry.routeId !== 'string') || typeof entry.displayName !== 'string'
        || !objectValue(entry.parameters) || !objectValue(entry.rawMetadata) || typeof entry.retired !== 'boolean') {
        throw new AgentFault('E_MODEL_INVALID', '目录模型缺少有效身份、协议或字段定义');
    }
    const scope = modelScope(profile, entry.modelId, entry.routeId);
    const evidence = [entry.contextWindow, entry.maxOutputTokens, entry.inputModalities, entry.outputModalities,
        entry.tools, entry.streaming, entry.pricing, ...Object.values(entry.parameters),
        ...(entry.maxInputTokens ? [entry.maxInputTokens] : []), ...(entry.thinking ? [entry.thinking] : [])];
    for (const item of evidence) {
        validateEvidence<unknown>(item);
        if (canonicalJson(item.scope) !== canonicalJson(scope)) throw new AgentFault('E_EVIDENCE_SCOPE', '目录条目的证据范围不匹配');
    }
    for (const item of [entry.contextWindow, entry.maxOutputTokens, ...(entry.maxInputTokens ? [entry.maxInputTokens] : [])]) {
        if (item.status === 'supported' && (!Number.isSafeInteger(item.value) || Number(item.value) < 1)) throw new AgentFault('E_MODEL_INVALID', '模型限制必须为正整数');
    }
    for (const item of [entry.inputModalities, entry.outputModalities]) {
        if (item.status === 'supported' && (!Array.isArray(item.value) || !item.value.length || item.value.some(value => typeof value !== 'string' || !value))) {
            throw new AgentFault('E_MODEL_INVALID', '模型模态声明必须为非空字符串数组');
        }
    }
    for (const item of [entry.tools, entry.streaming, ...(entry.thinking ? [entry.thinking] : [])]) if (item.status === 'supported' && typeof item.value !== 'boolean') throw new AgentFault('E_MODEL_INVALID', '模型能力开关必须为布尔值');
    if (entry.pricing.status === 'supported') validatePrice(entry.pricing.value!, Date.parse(entry.pricing.observedAt));
    for (const item of Object.values(entry.parameters)) {
        if (item.status !== 'supported') continue;
        const specification = item.value!;
        if (!objectValue(specification) || !['number', 'integer', 'string', 'boolean', 'object', 'array'].includes(specification.type)
            || typeof specification.wirePath !== 'string' || !specification.wirePath
            || (specification.outputLimitKind !== undefined && !['visible_tokens', 'all_output_tokens'].includes(specification.outputLimitKind))
            || (['object', 'array'].includes(specification.type) && !objectValue(specification.schema))
            || (specification.min !== undefined && !Number.isFinite(specification.min))
            || (specification.max !== undefined && !Number.isFinite(specification.max))
            || (specification.min !== undefined && specification.max !== undefined && specification.min > specification.max)
            || (specification.default !== undefined && !parameterMatches(specification.default, specification))) {
            throw new AgentFault('E_PARAMETER_SCHEMA', '模型参数声明缺少合法类型、范围、默认值或原生路径');
        }
    }
}

interface RefreshOptions {
    signal?: AbortSignal;
    enrich?: (entry: ModelEntry) => ModelEntry;
    beforePublish?: () => Promise<void>;
    automatic?: boolean;
}

interface CatalogRefresh {
    work: Promise<CatalogSnapshot>;
    controller: AbortController;
    waiters: number;
}

async function waitForRefresh(refresh: CatalogRefresh, signal?: AbortSignal): Promise<CatalogSnapshot> {
    refresh.waiters++;
    let onAbort: (() => void) | undefined;
    try {
        if (!signal) return await refresh.work;
        const cancelled = new Promise<never>((_resolve, reject) => {
            onAbort = () => reject(catalogCancellation(signal));
            if (signal.aborted) onAbort();
            else signal.addEventListener('abort', onAbort, { once: true });
        });
        return await Promise.race([refresh.work, cancelled]);
    } finally {
        if (onAbort) signal?.removeEventListener('abort', onAbort);
        if (--refresh.waiters === 0 && signal?.aborted) refresh.controller.abort(signal.reason);
    }
}

function retainUnchangedEvidence(previous: ModelEntry | undefined, next: ModelEntry, now: number): ModelEntry {
    if (!previous || previous.retired) return next;
    const comparable = structuredClone(next);
    const matchClock = (prior: Evidence<unknown> | undefined, fresh: Evidence<unknown> | undefined) => {
        if (!prior || !fresh) return !prior && !fresh;
        if (!(Date.parse(prior.observedAt) <= now && now < Date.parse(prior.expiresAt)
            && Date.parse(prior.expiresAt) <= Date.parse(fresh.expiresAt))) return false;
        if (prior.source === 'api' && fresh.source === 'api' && prior.version === 'metadata-' + prior.observedAt
            && fresh.version === 'metadata-' + fresh.observedAt) {
            fresh.observedAt = prior.observedAt;
            fresh.version = prior.version;
        }
        fresh.expiresAt = prior.expiresAt;
        return true;
    };
    for (const field of ['contextWindow', 'maxInputTokens', 'maxOutputTokens', 'thinking', 'inputModalities',
        'outputModalities', 'tools', 'streaming', 'pricing'] as const) {
        if (!matchClock(previous[field], comparable[field])) return next;
    }
    for (const [name, parameter] of Object.entries(comparable.parameters)) {
        if (!matchClock(previous.parameters[name], parameter)) return next;
    }
    return canonicalJson(previous) === canonicalJson(comparable) ? previous : next;
}

export class ModelCatalog {
    private readonly refreshes = new Map<string, CatalogRefresh>();
    constructor(readonly port: CatalogPort, private readonly now: () => number = Date.now) {}

    async get(profileId: string, modelId: string, routeId: string | null = null): Promise<{ catalog: CatalogSnapshot; entry: ModelEntry }> {
        const stored = await this.port.read(profileId);
        const catalog = stored ? effectiveCatalog(stored, this.now()) : null;
        const entry = catalog?.entries.find(item => item.modelId === modelId && item.routeId === routeId);
        if (!catalog || !entry) throw new AgentFault('E_MODEL_NOT_FOUND', '本地模型目录没有该模型及路由');
        return { catalog, entry };
    }

    async list(profileId: string, cursor: string | null = null, limit = 50): Promise<{ catalogVersion: string | null; entries: ModelEntry[]; nextCursor: string | null;
        catalog: ReturnType<typeof catalogState> }> {
        if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) throw new AgentFault('INVALID_PARAMS', '目录页大小须为1至200');
        const stored = await this.port.read(profileId);
        const catalog = stored ? effectiveCatalog(stored, this.now()) : null;
        const index = cursor === null ? 0 : Number(cursor);
        if (!Number.isSafeInteger(index) || index < 0 || (cursor !== null && String(index) !== cursor)) throw new AgentFault('E_CURSOR_INVALID', '目录游标无效');
        const entries = catalog?.entries.slice(index, index + limit) ?? [];
        return { catalogVersion: catalog?.catalogVersion ?? null, catalog: catalogState(catalog, this.now()), entries,
            nextCursor: catalog && index + limit < catalog.entries.length ? String(index + limit) : null };
    }

    async declare(profile: ProviderProfile, entry: ModelEntry, expectedCatalogVersion: string | null): Promise<CatalogSnapshot> {
        validateModelEntry(entry, profile);
        const previous = await this.port.read(profile.profileId);
        if ((previous?.catalogVersion ?? null) !== expectedCatalogVersion) throw new AgentFault('E_CATALOG_CONFLICT', '模型声明所依据的目录版本已变化');
        const current = previous ? effectiveCatalog(previous, this.now()).entries.find(value => value.modelId === entry.modelId && value.routeId === entry.routeId) : undefined;
        const displayed = current && openAIImageEntry(profile, current, this.now());
        if (current && displayed && canonicalJson({ ...entry, pricing: current.pricing }) === canonicalJson(displayed)) {
            entry = { ...current, pricing: entry.pricing };
        }
        const { pricing: _newPricing, ...newCapabilities } = entry;
        const { pricing: _oldPricing, ...oldCapabilities } = current ?? entry;
        const pricingOnly = current !== undefined && canonicalJson(newCapabilities) === canonicalJson(oldCapabilities);
        if (pricingOnly && entry.pricing.status === 'supported') validatePrice(entry.pricing.value!, this.now());
        const evidence: Evidence<unknown>[] = [entry.contextWindow, entry.maxOutputTokens, entry.inputModalities, entry.outputModalities,
            entry.tools, entry.streaming, entry.pricing, ...Object.values(entry.parameters),
            ...(entry.maxInputTokens ? [entry.maxInputTokens] : []), ...(entry.thinking ? [entry.thinking] : [])];
        const pendingEvidence = pricingOnly ? [entry.pricing] as Evidence<unknown>[] : [...evidence];
        let checkedEvidence = 0;
        while (pendingEvidence.length) {
            const item = pendingEvidence.pop()!;
            checkedEvidence++;
            if (checkedEvidence > 256) throw new AgentFault('E_CATALOG_LIMIT', '模型声明的证据树超过有界上限');
            validateEvidence(item);
            if (canonicalJson(item.scope) !== canonicalJson(modelScope(profile, entry.modelId, entry.routeId))) throw new AgentFault('E_EVIDENCE_SCOPE', '声明中的证据范围不匹配');
            if (!['manual', 'verified_fixture'].includes(item.source) || item.confidence === 'live_verified') {
                throw new AgentFault('E_DECLARATION_SOURCE', '人工声明仅接受manual或verified_fixture来源，实机验证状态由核心另行核实');
            }
            if (Date.parse(item.expiresAt) <= this.now() || Date.parse(item.observedAt) > this.now()) throw new AgentFault('E_CAPABILITY_UNKNOWN', '人工声明证据已经过期或时间无效');
            if (item.conflicts !== undefined) {
                if (!Array.isArray(item.conflicts)) throw new AgentFault('E_EVIDENCE_INVALID', '冲突证据需要结构化列表');
                pendingEvidence.push(...item.conflicts);
            }
        }
        const { discoveryEntries: previousDiscovery, declarations: originalDeclarations } = catalogLayers(previous);
        const discoveryEntries = pricingOnly ? [...previousDiscovery.filter(value => value.modelId !== entry.modelId || value.routeId !== entry.routeId
            || value.protocol !== entry.protocol || value.contextWindow.scope.endpoint !== current!.contextWindow.scope.endpoint), immutableJson(current!)] : previousDiscovery;
        const sourceScope = { endpoint: profile.baseUrl.replace(/\/+$/, ''), protocol: profile.protocol };
        const declarations = [...originalDeclarations.filter(value => value.modelId !== entry.modelId || value.routeId !== entry.routeId
            || value.protocol !== entry.protocol || value.contextWindow.scope.endpoint !== sourceScope.endpoint), immutableJson(entry)];
        const entries = composeCatalogEntries(discoveryEntries, declarations, sourceScope, this.now());
        if (entries.length > 10_000 || declarations.length > 10_000 || Buffer.byteLength(canonicalJson(entry)) > 1_048_576) throw new AgentFault('E_CATALOG_LIMIT', '人工模型声明超过有界目录上限');
        const expiresAt = new Date(Math.max(previous ? Date.parse(previous.expiresAt) : 0,
            Math.min(...evidence.map(item => Date.parse(item.expiresAt))))).toISOString();
        const snapshot = immutableJson({ schemaVersion: 1 as const, catalogVersion: randomUUID(), profileId: profile.profileId,
            profileRevision: profile.revision, observedAt: new Date(this.now()).toISOString(), expiresAt, entries,
            sourceScope, discoveryEntries, declarations });
        await this.port.publish(snapshot, expectedCatalogVersion);
        return snapshot;
    }

    refresh(profile: ProviderProfile, adapter: ProviderAdapter, context: SendContext, options: RefreshOptions = {}): Promise<CatalogSnapshot> {
        if (options.signal?.aborted) return Promise.reject(catalogCancellation(options.signal));
        const refreshKey = canonicalJson([profile.profileId, profile.revision, profile.protocol, profile.baseUrl]);
        let refresh = this.refreshes.get(refreshKey);
        if (!refresh || refresh.controller.signal.aborted) {
            const controller = new AbortController();
            const active: CatalogRefresh = { controller, waiters: 0,
                work: this.performRefresh(profile, adapter, context, { ...options, signal: controller.signal }).finally(() => {
                    if (this.refreshes.get(refreshKey) === active) this.refreshes.delete(refreshKey);
                }),
            };
            this.refreshes.set(refreshKey, active);
            refresh = active;
        }
        return waitForRefresh(refresh, options.signal);
    }

    private async performRefresh(profile: ProviderProfile, adapter: ProviderAdapter, context: SendContext, options: RefreshOptions): Promise<CatalogSnapshot> {
        if (!profile.discovery.enabled || adapter.protocol !== profile.protocol) {
            const reason = profile.discovery.enabled ? '此 API 配置没有匹配的协议目录入口。' : catalogDiscoveryDisabled;
            throw new AgentFault('E_DISCOVERY_DISABLED', reason + catalogDeclarationGuidance(profile.profileId),
                { profileId: profile.profileId });
        }
        const previous = await this.port.read(profile.profileId);
        const layers = catalogLayers(previous);
        const sourceScope = { endpoint: profile.baseUrl.replace(/\/+$/, ''), protocol: profile.protocol };
        const observedAt = new Date(this.now()).toISOString();
        const expiresAt = new Date(this.now() + 24 * 60 * 60 * 1000).toISOString();
        const entries: ModelEntry[] = [];
        const seenCursors = new Set<string>();
        const discovery = { ...context, transport: catalogTransport(context.transport, profile.protocol, options.signal) };
        let cursor: string | null = null;
        for (let pageIndex = 0; pageIndex < 100; pageIndex++) {
            assertCatalogActive(options.signal);
            const page: DiscoveryPage = await adapter.discover(profile, cursor, discovery, options.signal).catch((error: unknown) => {
                if (!options.automatic && error instanceof AgentFault && error.details?.httpStatus === 503
                    && ['E_RESULT_UNKNOWN', 'E_RESPONSE_INCOMPLETE', 'E_PROVIDER_TEMPORARY'].includes(error.code)) {
                    error.message = '模型目录请求失败（HTTP 503），未发布新目录。' + catalogRefreshAfterRecovery(profile.profileId)
                        + catalogDeclarationGuidance(profile.profileId);
                }
                throw error;
            });
            assertCatalogActive(options.signal);
            for (const metadata of page.models) {
                const entry = entryFromMetadata(profile, metadata, observedAt, expiresAt);
                const enriched = options.enrich ? options.enrich(entry) : entry;
                validateModelEntry(enriched, profile);
                if (entries.some(item => item.modelId === enriched.modelId && item.routeId === enriched.routeId)) {
                    throw new AgentFault('E_CATALOG_INCOMPLETE', '分页目录含重复身份，保留旧版');
                }
                entries.push(enriched);
                if (entries.length > 10_000) throw new AgentFault('E_CATALOG_LIMIT', '模型目录超过本次有界刷新上限');
            }
            if (page.complete && page.nextCursor === null) {
                for (const old of layers.discoveryEntries) {
                    if (old.protocol !== profile.protocol || old.contextWindow.scope.endpoint !== sourceScope.endpoint) continue;
                    if (!entries.some(item => item.modelId === old.modelId && item.routeId === old.routeId)) entries.push({ ...old, retired: true });
                }
                await options.beforePublish?.();
                assertCatalogActive(options.signal);
                const publishedAt = this.now();
                if (options.automatic && previous?.profileRevision === profile.revision && Date.parse(previous.expiresAt) > publishedAt) {
                    const identity = (entry: ModelEntry) => canonicalJson([entry.modelId, entry.routeId]);
                    const siblings = new Map(layers.discoveryEntries.map(entry => [identity(entry), entry]));
                    for (const [index, entry] of entries.entries()) {
                        entries[index] = retainUnchangedEvidence(siblings.get(identity(entry)), entry, publishedAt);
                    }
                }
                const effective = composeCatalogEntries(entries, layers.declarations, sourceScope, publishedAt);
                if (entries.length > 10_000 || effective.length > 10_000) throw new AgentFault('E_CATALOG_LIMIT', '模型目录与人工声明超过有界上限');
                const snapshot = immutableJson({ schemaVersion: 1 as const, catalogVersion: randomUUID(), profileId: profile.profileId,
                    profileRevision: profile.revision, observedAt, expiresAt, entries: effective,
                    sourceScope, discoveryEntries: entries, declarations: layers.declarations });
                await this.port.publish(snapshot, previous?.catalogVersion ?? null);
                return snapshot;
            }
            if (page.complete || !page.nextCursor || seenCursors.has(page.nextCursor)) throw new AgentFault('E_CATALOG_INCOMPLETE', '目录分页未完整结束，保留旧版');
            cursor = page.nextCursor;
            seenCursors.add(cursor);
        }
        throw new AgentFault('E_CATALOG_LIMIT', '目录分页超过本次有界刷新上限，保留旧版');
    }
}

function parameterMatches(value: JsonValue, specification: ParameterSpec): boolean {
    if (specification.enum && !specification.enum.some(item => canonicalJson(item) === canonicalJson(value))) return false;
    if (specification.type === 'integer' && !(typeof value === 'number' && Number.isSafeInteger(value))) return false;
    if (specification.type === 'number' && !(typeof value === 'number' && Number.isFinite(value))) return false;
    if (['string', 'boolean'].includes(specification.type) && typeof value !== specification.type) return false;
    if (specification.type === 'object' && !objectValue(value)) return false;
    if (specification.type === 'array' && !Array.isArray(value)) return false;
    if (typeof value === 'number' && ((specification.min !== undefined && value < specification.min) || (specification.max !== undefined && value > specification.max))) return false;
    if (specification.schema && !matchesParameterSchema(value, specification.schema)) return false;
    return true;
}

function matchesParameterSchema(value: JsonValue, schema: JsonObject, depth = 0): boolean {
    if (depth > 32) throw new AgentFault('E_PARAMETER_SCHEMA', '参数schema嵌套超过上限');
    const allowed = new Set(['type', 'properties', 'required', 'additionalProperties', 'items', 'enum', 'const', 'minimum', 'maximum', 'minItems', 'maxItems', 'minLength', 'maxLength', 'description', 'title']);
    for (const name of Object.keys(schema)) if (!allowed.has(name)) throw new AgentFault('E_PARAMETER_SCHEMA', '该参数schema含尚未实现的约束，需明确转换');
    if (Array.isArray(schema.enum) && !schema.enum.some(item => canonicalJson(item) === canonicalJson(value))) return false;
    if (schema.const !== undefined && canonicalJson(schema.const) !== canonicalJson(value)) return false;
    if (schema.type === 'object') {
        const object = objectValue(value);
        if (!object) return false;
        const properties = objectValue(schema.properties) ?? {};
        if (Array.isArray(schema.required) && schema.required.some(name => typeof name !== 'string' || !Object.hasOwn(object, name))) return false;
        for (const [name, child] of Object.entries(object)) {
            const specification = objectValue(properties[name]);
            if (specification) { if (!matchesParameterSchema(child, specification, depth + 1)) return false; }
            else if (schema.additionalProperties === false) return false;
            else if (objectValue(schema.additionalProperties) && !matchesParameterSchema(child, schema.additionalProperties as JsonObject, depth + 1)) return false;
        }
    } else if (schema.type === 'array') {
        if (!Array.isArray(value) || (typeof schema.minItems === 'number' && value.length < schema.minItems)
            || (typeof schema.maxItems === 'number' && value.length > schema.maxItems)) return false;
        const item = objectValue(schema.items);
        if (item && value.some(child => !matchesParameterSchema(child, item, depth + 1))) return false;
    } else if (schema.type === 'string') {
        if (typeof value !== 'string' || (typeof schema.minLength === 'number' && value.length < schema.minLength)
            || (typeof schema.maxLength === 'number' && value.length > schema.maxLength)) return false;
    } else if (schema.type === 'boolean' && typeof value !== 'boolean') return false;
    else if (schema.type === 'null' && value !== null) return false;
    else if (schema.type === 'number' || schema.type === 'integer') {
        if (typeof value !== 'number' || !Number.isFinite(value) || (schema.type === 'integer' && !Number.isSafeInteger(value))
            || (typeof schema.minimum === 'number' && value < schema.minimum) || (typeof schema.maximum === 'number' && value > schema.maximum)) return false;
    } else if (schema.type !== undefined && !['object', 'array', 'string', 'boolean', 'null', 'number', 'integer'].includes(String(schema.type))) {
        throw new AgentFault('E_PARAMETER_SCHEMA', '该参数schema类型尚未实现');
    }
    return true;
}

const protectedRoots = new Set(['model', 'messages', 'contents', 'input', 'tools', 'stream', 'provider', 'headers', 'systemInstruction', 'cachedContent']);

const capabilityLabels = {
    inputModalities: '输入类型', outputModalities: '输出类型', tools: '工具调用', contextWindow: '上下文窗口',
    maxInputTokens: '最大输入量', maxOutputTokens: '最大输出量', parameters: '请求参数',
} as const;

type Capability = keyof typeof capabilityLabels;
type CapabilityIssue = 'missing' | 'expired' | 'future' | 'scope_mismatch';

function catalogOnlyIdentifiesModel(entry: ModelEntry): boolean {
    return entry.contextWindow.source === 'api' && [entry.contextWindow, entry.maxInputTokens, entry.maxOutputTokens, entry.inputModalities,
        entry.outputModalities, entry.tools, entry.streaming, entry.thinking, entry.pricing, ...Object.values(entry.parameters)]
        .every(item => !item || (item.status === 'unknown' && !item.conflicts?.length));
}

function capabilityUnavailable(entry: ModelEntry, profile: ProviderProfile, capability: Capability, issue: CapabilityIssue,
    evidence?: Evidence<unknown>): AgentFault {
    const expires = issue === 'expired' ? formatCatalogLocalTime(evidence?.expiresAt) : null;
    const reason = { missing: '缺少有效声明', expired: expires ? `声明已于 ${expires} 过期` : '声明已过期',
        future: '声明记录时间晚于当前时间', scope_mismatch: '声明不适用于当前端点或路由' }[issue];
    const namesOnly = issue === 'missing' && catalogOnlyIdentifiesModel(entry) ? '目录只确认了模型名称或 ID，' : '';
    const discovery = !profile.discovery.enabled ? catalogDiscoveryDisabled
        : issue === 'expired' ? '若该 API 的目录有新版声明，可用 ' + catalogRefreshCommand(profile.profileId) + '（models.refresh）更新后核对。' : '';
    return new AgentFault('E_CAPABILITY_UNKNOWN', `${namesOnly}${capabilityLabels[capability]}${reason}。` + discovery
        + catalogDeclarationGuidance(profile.profileId),
        { capability, evidenceState: issue, ...(issue === 'expired' && evidence ? { evidenceExpiresAt: evidence.expiresAt } : {}) });
}

function requireModelCapability<Value>(entry: ModelEntry, profile: ProviderProfile, evidence: Evidence<Value>, scope: EvidenceScope,
    now: number, capability: Capability): Value {
    try {
        return requireEvidence(evidence, scope, now);
    } catch (error) {
        if (!(error instanceof AgentFault) || error.code !== 'E_CAPABILITY_UNKNOWN') throw error;
        const issue = canonicalJson(evidence.scope) !== canonicalJson(scope) ? 'scope_mismatch'
            : Date.parse(evidence.observedAt) > now ? 'future'
            : evidence.status !== 'unknown' && Date.parse(evidence.expiresAt) <= now ? 'expired' : 'missing';
        throw capabilityUnavailable(entry, profile, capability, issue, evidence);
    }
}

export function requireModelContextWindow(entry: ModelEntry, profile: ProviderProfile, now = Date.now()): number {
    return requireModelCapability(entry, profile, entry.contextWindow, modelScope(profile, entry.modelId, entry.routeId), now, 'contextWindow');
}

export function resolveParameters(entry: ModelEntry, profile: ProviderProfile, overrides: JsonObject, now = Date.now(),
    purpose: 'chat' | 'compression' = 'chat'): JsonObject {
    const scope = modelScope(profile, entry.modelId, entry.routeId);
    const values: JsonObject = {};
    for (const [name, evidence] of Object.entries(entry.parameters)) {
        if (evidence.status === 'supported' && evidence.value?.default !== undefined) values[name] = evidence.value.default;
    }
    Object.assign(values, profile.parameterDefaults);
    if (purpose === 'compression') {
        for (const name of ['thinking', 'thinkingBudget', 'thinkingLevel', 'reasoningEffort']) {
            const spec = entry.parameters[name]?.value;
            if (spec?.required && spec.default !== undefined) values[name] = spec.default;
            else delete values[name];
        }
    }
    Object.assign(values, overrides);
    if (purpose === 'compression' && typeof values.maxOutputTokens === 'number') {
        const thinking = objectValue(values.thinking);
        const maximum = values.maxOutputTokens;
        if ([values.thinkingBudget, thinking?.budget_tokens, thinking?.budgetTokens].some(
            budget => typeof budget === 'number' && budget >= maximum)) {
            throw new AgentFault('E_PARAMETER_INVALID', '整理模型的思考预算必须小于输出上限，请检查整理参数和必填默认值');
        }
    }
    const output: JsonObject = {};
    for (const [name, value] of Object.entries(values)) {
        const evidence = entry.parameters[name];
        if (!evidence) throw new AgentFault('E_PARAMETER_UNSUPPORTED', `模型目录没有参数${name}的定义`);
        const specification = requireModelCapability(entry, profile, evidence, scope, now, name === 'maxOutputTokens' ? 'maxOutputTokens' : 'parameters');
        if (!['number', 'integer', 'string', 'boolean', 'object', 'array'].includes(specification.type)
            || (['object', 'array'].includes(specification.type) && !specification.schema)) {
            throw new AgentFault('E_PARAMETER_SCHEMA', `参数${name}缺少可核对的完整类型约束`);
        }
        if (!parameterMatches(value, specification)) throw new AgentFault('E_PARAMETER_INVALID', `参数${name}不符合模型目录约束`);
        const path = specification.wirePath.split('.');
        if (!path.length || path.some(part => !/^[A-Za-z][A-Za-z0-9_]*$/.test(part) || ['constructor', 'prototype', '__proto__'].includes(part)) || protectedRoots.has(path[0])) {
            throw new AgentFault('E_PARAMETER_CONFLICT', `参数${name}试图覆盖核心请求字段`);
        }
        let target = output;
        for (const segment of path.slice(0, -1)) {
            if (target[segment] === undefined) target[segment] = {};
            const object = objectValue(target[segment]);
            if (!object) throw new AgentFault('E_PARAMETER_CONFLICT', '参数映射的原生路径发生冲突');
            target = object;
        }
        if (Object.hasOwn(target, path.at(-1)!)) throw new AgentFault('E_PARAMETER_CONFLICT', '多个参数映射到同一个原生字段');
        target[path.at(-1)!] = value;
    }
    for (const [name, evidence] of Object.entries(entry.parameters)) {
        if (evidence.value?.required && values[name] === undefined) throw new AgentFault('E_PARAMETER_INVALID', `缺少模型必需参数${name}`);
    }
    return immutableJson(output);
}

export function defaultOutputBudget(entry: ModelEntry, interactive: boolean, policy?: unknown): number {
    const limit = entry.maxOutputTokens.value ?? 4096;
    if (interactive && entry.protocol === 'gemini' && entry.modelId === 'gemini-nano-banana-3'
        && entry.parameters.maxOutputTokens?.status === 'unsupported' && entry.outputModalities.value?.includes('image')) return limit;
    const bound = entry.parameters.maxOutputTokens?.value?.max;
    const local = (policy as { localContextWindowTokens?: unknown } | null)?.localContextWindowTokens;
    const window = Math.min(entry.contextWindow.value ?? 32768, typeof local === 'number' && Number.isSafeInteger(local) && local > 0 ? local : Infinity);
    const supportsThinking = entry.thinking?.value === true
        || entry.parameters.thinking?.status === 'supported'
        || entry.parameters.reasoningEffort?.status === 'supported'
        || entry.parameters.thinkingLevel?.status === 'supported'
        || entry.parameters.thinkingBudget?.status === 'supported';
    const cap = interactive && limit >= 131072 && (bound === undefined || bound >= 131072) && supportsThinking ? 131072 : 32768;
    const desired = interactive ? Math.min(cap, Math.max(4096, Math.floor(window / 8))) : 4096;
    return Math.min(desired, limit, typeof bound === 'number' && bound >= 1 ? Math.floor(bound) : Infinity);
}

export function resolveRuntimeOutputBudget(entry: ModelEntry, profile: ProviderProfile, requested: number, now = Date.now()): number {
    if (!Number.isSafeInteger(requested) || requested < 1) throw new AgentFault('E_CONTEXT_LIMIT', '运行输出预算须为正安全整数');
    const scope = modelScope(profile, entry.modelId, entry.routeId);
    if (entry.maxOutputTokens.status !== 'unknown') return Math.min(requested, requireModelCapability(entry, profile, entry.maxOutputTokens, scope, now, 'maxOutputTokens'));
    const evidence = entry.parameters.maxOutputTokens;
    if (!evidence) throw capabilityUnavailable(entry, profile, 'maxOutputTokens', 'missing');
    const specification = requireModelCapability(entry, profile, evidence, scope, now, 'maxOutputTokens');
    if (!specification.outputLimitKind || specification.type !== 'integer') {
        throw new AgentFault('E_CAPABILITY_UNKNOWN', '最大输出参数缺少明确的整数限制或限制类型，请依据该端点的资料补充声明。');
    }
    if (!parameterMatches(requested, specification)) {
        throw new AgentFault('E_CAPABILITY_UNKNOWN', '请求的最大输出量不在该模型已声明的范围内，请按已核实的范围填写。');
    }
    return requested;
}

export function validateCapabilities(entry: ModelEntry, profile: ProviderProfile, input: {
    inputModalities: string[]; outputModalities: string[]; usesTools: boolean; inputTokenUpperBound: number;
    maxOutputTokens: number; now?: number;
}): void {
    validateModelEntry(entry, profile);
    if (entry.retired) throw new AgentFault('E_MODEL_RETIRED', '该模型已从当前目录退出，需要重新核实');
    const scope = modelScope(profile, entry.modelId, entry.routeId);
    const now = input.now ?? Date.now();
    const allowedInput = requireModelCapability(entry, profile, entry.inputModalities, scope, now, 'inputModalities');
    const allowedOutput = requireModelCapability(entry, profile, entry.outputModalities, scope, now, 'outputModalities');
    if (input.inputModalities.some(type => !allowedInput.includes(type)) || input.outputModalities.some(type => !allowedOutput.includes(type))) {
        throw new AgentFault('E_MODALITY_UNSUPPORTED', '当前模型没有所需输入或输出模态的有效支持');
    }
    if (input.usesTools && !requireModelCapability(entry, profile, entry.tools, scope, now, 'tools')) throw new AgentFault('E_PARAMETER_UNSUPPORTED', '模型未支持工具调用');
    const context = requireModelContextWindow(entry, profile, now);
    const inputMaximum = entry.maxInputTokens ? requireModelCapability(entry, profile, entry.maxInputTokens, scope, now, 'maxInputTokens') : context;
    const maximum = resolveRuntimeOutputBudget(entry, profile, input.maxOutputTokens, now);
    if (![input.inputTokenUpperBound, input.maxOutputTokens, context, maximum].every(value => Number.isSafeInteger(value) && value >= 0)
        || input.maxOutputTokens < 1 || input.maxOutputTokens > maximum || input.inputTokenUpperBound > inputMaximum
        || (entry.contextLimitMode === 'separate' ? input.inputTokenUpperBound > context : input.inputTokenUpperBound + input.maxOutputTokens > context)) {
        throw new AgentFault('E_CONTEXT_LIMIT', '完整请求与最大输出超过已核实的模型限制');
    }
}
