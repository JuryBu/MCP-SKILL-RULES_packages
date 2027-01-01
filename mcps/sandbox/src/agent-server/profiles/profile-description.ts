import type { PriceEntry } from '../accounting/usage.js';
import type { ModelEntry, ParameterSpec } from '../models/catalog.js';
import type { Evidence, EvidenceScope } from '../models/evidence.js';
import type { ProviderProfile, RoutePolicy } from '../providers/types.js';

interface FieldDescription {
    type: string;
    required: boolean;
    nullable?: true;
    enumValues?: readonly (boolean | number | string)[];
    fields?: DescribedFields;
    items?: FieldDescription;
    values?: FieldDescription;
    strict?: true;
    integer?: true;
    min?: number;
    max?: number;
    minLength?: number;
    maxLength?: number;
    minItems?: number;
    maxItems?: number;
    format?: string;
    pattern?: string;
    default?: null;
    requiredWhen?: Record<string, readonly string[]>;
    forbiddenWhen?: Record<string, readonly string[]>;
    definition?: string;
    value?: FieldDescription;
    describeWith?: string;
    description?: string;
}

type DescribedFields = Record<string, FieldDescription>;
type ContractFields<Contract extends object> = {
    [Key in keyof Contract]-?: FieldDescription & { required: {} extends Pick<Contract, Key> ? false : true };
};
type FieldDetails = Omit<FieldDescription, 'type' | 'required'>;

const required = (type: string, details?: FieldDetails) => ({ type, required: true as const, ...details });
const optional = (type: string, details?: FieldDetails) => ({ type, required: false as const, ...details });
const positiveInteger = { integer: true, min: 1 } as const;
const nonnegativeInteger = { integer: true, min: 0 } as const;
const nonemptyString = { minLength: 1 } as const;
const nullable = { nullable: true } as const;
const nullableInteger = { ...nonnegativeInteger, ...nullable } as const;
const currencyCode = { pattern: '^[A-Z]{3}$' } as const;
const timestamp = { format: 'date-time with timezone' } as const;
const protocolField = required('enum', { enumValues: ['compatible_chat', 'gemini', 'openai_responses', 'anthropic', 'progrok'] satisfies ProviderProfile['protocol'][] });

const routeFields = {
    version: required('string', nonemptyString),
    kind: required('enum', { enumValues: ['direct', 'pinned_aggregator'] satisfies RoutePolicy['kind'][] }),
    allowedModels: required('array', { items: required('string', nonemptyString), maxItems: 256 }),
    allowedRoutes: required('array', { items: required('string', nonemptyString), maxItems: 256 }),
    provider: optional('string', { ...nonemptyString, requiredWhen: { kind: ['pinned_aggregator'] } }),
    requireParameters: optional('boolean', { requiredWhen: { kind: ['pinned_aggregator'] },
        description: 'pinned_aggregator 必须为 true。' }),
    allowFallbacks: required('literal', { enumValues: [false] }),
    evidenceRef: required('string', nonemptyString),
} satisfies ContractFields<RoutePolicy>;

const informationFields = {
    source: optional('string', { maxLength: 2048 }), purpose: optional('string', { maxLength: 2048 }),
    notes: optional('string', { maxLength: 8192 }), lastTestedAt: optional('string', { ...timestamp, ...nullable }),
    updatedAt: optional('string', timestamp),
} satisfies ContractFields<NonNullable<ProviderProfile['information']>>;

const dispatchPolicyFields = {
    enabled: optional('boolean'), expiresAt: optional('string', { ...timestamp, ...nullable }),
    maxCumulativeCost: optional('object', { strict: true, fields: {
        currency: required('string', currencyCode),
        amountMicros: required('number', { ...nonnegativeInteger, max: Number.MAX_SAFE_INTEGER }),
    } satisfies ContractFields<NonNullable<NonNullable<ProviderProfile['dispatchPolicy']>['maxCumulativeCost']>> }),
} satisfies ContractFields<NonNullable<ProviderProfile['dispatchPolicy']>>;

const profileFields = {
    schemaVersion: required('literal', { enumValues: [1] }),
    profileId: required('string', { ...nonemptyString, maxLength: 512 }),
    revision: required('number', nonnegativeInteger),
    label: required('string', { ...nonemptyString, maxLength: 200 }),
    protocol: protocolField,
    baseUrl: required('string', { ...nonemptyString, maxLength: 8192,
        description: 'HTTP(S)，无内嵌凭据、查询或片段。' }),
    credentialRef: required('string', { ...nullable, ...nonemptyString, maxLength: 512,
        description: '不透明引用；为 null 当且仅当代次为 0。' }),
    credentialGeneration: required('number', { ...nonnegativeInteger,
        description: '创建用 0，更新保留，由凭据入口递增。' }),
    quotaScopeId: required('string', { ...nonemptyString, maxLength: 512 }),
    quotaLimitId: optional('string', { ...nullable, ...nonemptyString, maxLength: 512, default: null }),
    defaultModel: required('string', { ...nullable, ...nonemptyString,
        description: '非 null 时须列入 allowedModels。' }),
    routePolicy: required('object', { fields: routeFields, strict: true }),
    parameterDefaults: required('record'),
    discovery: required('object', { strict: true, fields: {
        enabled: required('boolean'), pageSize: required('number', { ...positiveInteger, max: 1000 }),
    } satisfies ContractFields<ProviderProfile['discovery']> }),
    remoteRetention: required('enum', { enumValues: ['disabled', 'allowed'] satisfies ProviderProfile['remoteRetention'][] }),
    globalModelRulesRef: required('string', nullable),
    compressionModelRef: required('string', nullable),
    information: optional('object', { strict: true, describeWith: 'profiles.put#options' }),
    dispatchPolicy: optional('object', { strict: true, describeWith: 'profiles.put#options' }),
} satisfies ContractFields<ProviderProfile>;

const profileExample = {
    schemaVersion: 1, profileId: 'demo', revision: 0,
    label: 'Demo', protocol: 'compatible_chat', baseUrl: 'https://example.invalid/v1',
    credentialRef: null, credentialGeneration: 0, quotaScopeId: 'unverified-provider:compatible_chat',
    defaultModel: 'demo-model', routePolicy: {
        version: 'demo-v1', kind: 'direct', allowedModels: ['demo-model'], allowedRoutes: [], allowFallbacks: false, evidenceRef: 'manual',
    },
    parameterDefaults: {}, discovery: { enabled: false, pageSize: 100 },
    remoteRetention: 'disabled', globalModelRulesRef: null, compressionModelRef: null,
} satisfies ProviderProfile;

const exampleControl = { controlLeaseId: '<lease>', controlEpoch: 1 };
const writeControl = '写入用 server.claimControl(scope="server") 返回的租约 ID 和代次。';
const profileDescription = required('object', { strict: true, fields: profileFields });

function profileMethodDetails(method: string): ProviderMethodDetails | undefined {
    if (method === 'profiles.validate') return {
        fields: { profile: profileDescription },
        usage: { note: '只验完整配置，不联网、不保存。规范化后上限 64 KiB；通过不代表已验证账号或路由。',
            example: { profile: profileExample }, more: ['profiles.put#options'] },
    };
    if (method === 'profiles.put') return {
        fields: { profile: profileDescription },
        usage: {
            note: writeControl + '创建用 expectedRevision=0；服务端分配 revision。更新规则见分段示例。',
            example: { ...exampleControl, clientCommandId: 'create-demo', expectedRevision: 0, profile: profileExample },
            updateExample: 'profiles.put#update',
            more: ['profiles.put#update', 'profiles.put#options'],
        },
    };
    if (method === 'profiles.importSecret') return {
        fields: { field: { ...optional('string'), requiredWhen: { format: ['env', 'json'] }, forbiddenWhen: { format: ['plain'] } } },
        usage: {
            note: writeControl + 'expectedRevision 用 profiles.get 返回的当前版本。首次设置和轮换都走本入口；只返回引用与新代次，不返回源文件内容。示例路径和字段名需自行替换。',
            example: { ...exampleControl, clientCommandId: 'import-demo', profileId: 'demo', expectedRevision: 1,
                sourcePath: 'C:/example/credentials.env', format: 'env', field: 'API_KEY' },
            updateExample: { ...exampleControl, clientCommandId: 'rotate-demo', profileId: 'demo', expectedRevision: 2,
                sourcePath: 'C:/example/credentials.txt', format: 'plain' },
        },
    };
    return undefined;
}

const evidenceFields = {
    status: required('enum', { enumValues: ['supported', 'unsupported', 'unknown'] satisfies Evidence<unknown>['status'][] }),
    value: required('variant', nullable),
    source: required('enum', { enumValues: ['manual', 'verified_fixture'] satisfies Evidence<unknown>['source'][] }),
    sourceRef: required('string', nonemptyString),
    observedAt: required('string'),
    expiresAt: required('string'),
    scope: required('object', { fields: {
        endpoint: required('string', nonemptyString), modelId: required('string', nonemptyString), routeId: required('string', nullable),
    } satisfies ContractFields<EvidenceScope> }),
    version: required('string', nonemptyString),
    confidence: required('enum', { enumValues: ['declared', 'contract_checked'] satisfies Evidence<unknown>['confidence'][] }),
    conflicts: optional('array', { items: required('object', { definition: 'Evidence' }) }),
} satisfies ContractFields<Evidence<unknown>>;

const evidenceValue = (type: string, details?: FieldDetails) => required('object', { definition: 'Evidence', value: required(type, details) });
const tokenCount = { ...positiveInteger, max: Number.MAX_SAFE_INTEGER } as const;
const modelFields = {
    modelId: required('string', nonemptyString),
    displayName: required('string'),
    protocol: protocolField,
    routeId: required('string', nullable),
    contextWindow: evidenceValue('number', tokenCount),
    maxInputTokens: { ...evidenceValue('number', tokenCount), required: false },
    thinking: { ...evidenceValue('boolean'), required: false },
    maxOutputTokens: evidenceValue('number', tokenCount),
    inputModalities: evidenceValue('array', { minItems: 1, items: required('string', nonemptyString) }),
    outputModalities: evidenceValue('array', { minItems: 1, items: required('string', nonemptyString) }),
    tools: evidenceValue('boolean'),
    streaming: evidenceValue('boolean'),
    parameters: required('record', { values: evidenceValue('object', { describeWith: 'models.declare#parameters' }) }),
    pricing: evidenceValue('object', { describeWith: 'models.declare#pricing' }),
    rawMetadata: required('object'),
    retired: required('boolean'),
    contextLimitMode: optional('enum', { enumValues: ['combined', 'separate'] satisfies NonNullable<ModelEntry['contextLimitMode']>[] }),
} satisfies ContractFields<ModelEntry>;

const parameterFields = {
    type: required('enum', { enumValues: ['number', 'integer', 'string', 'boolean', 'object', 'array'] satisfies ParameterSpec['type'][] }),
    enum: optional('array', { items: required('json') }),
    min: optional('number'),
    max: optional('number'),
    default: optional('json'),
    required: optional('boolean'),
    wirePath: required('string', { ...nonemptyString, pattern: '^[A-Za-z][A-Za-z0-9_]*(?:\\.[A-Za-z][A-Za-z0-9_]*)*$',
        description: '英文名用点号分层；禁止 constructor、prototype、__proto__ 及与模型、输入、工具等核心字段冲突的路径' }),
    outputLimitKind: optional('enum', { enumValues: ['visible_tokens', 'all_output_tokens'] satisfies NonNullable<ParameterSpec['outputLimitKind']>[] }),
    outputLimitSourceRef: optional('string'),
    schema: optional('object', { requiredWhen: { type: ['object', 'array'] } }),
} satisfies ContractFields<ParameterSpec>;

const imageInputRates = optional('record', { values: required('number', nullableInteger),
    description: '按输入类型分价。OpenAI Images 核对 text 与 image 两项；仅声明费率不会启用计费' });

const priceFields = {
    priceVersion: required('string', nonemptyString),
    currency: required('string', currencyCode),
    unitTokens: required('number', tokenCount),
    inputUncached: required('number', nullableInteger),
    inputCacheRead: required('number', nullableInteger),
    inputCacheWrite: required('number', nullableInteger),
    output: required('number', nullableInteger),
    reasoningBilledSeparately: required('boolean'),
    media: required('enum', { enumValues: ['included_in_tokens', 'separate', 'unknown'] satisfies PriceEntry['media'][] }),
    serverTools: required('enum', { enumValues: ['disabled', 'separate', 'unknown'] satisfies PriceEntry['serverTools'][] }),
    sourceRef: required('string', nonemptyString),
    validFrom: required('string'),
    expiresAt: required('string'),
    coversAllParameters: optional('boolean'),
    parameterHash: optional('string'),
    inputCacheReadUpperBound: optional('number', nonnegativeInteger),
    inputByModality: imageInputRates,
    inputCacheReadByModality: imageInputRates,
    outputByModality: optional('record', { values: required('number', nullableInteger) }),
    reasoning: optional('number', nullableInteger),
} satisfies ContractFields<PriceEntry>;

function modelExampleEntry(displayName = 'Demo model'): ModelEntry {
    const now = Date.now();
    const toUtcSeconds = (millis: number) => new Date(millis).toISOString().slice(0, 19) + 'Z';
    const unknownEvidence = {
        status: 'unknown', value: null, source: 'manual', sourceRef: 'demo',
        observedAt: toUtcSeconds(now - 1000), expiresAt: toUtcSeconds(now + 3_600_000),
        scope: { endpoint: profileExample.baseUrl, modelId: 'demo-model', routeId: null },
        version: '1', confidence: 'declared',
    } satisfies Evidence<never>;
    return { modelId: 'demo-model', displayName, protocol: profileExample.protocol, routeId: null,
        contextWindow: unknownEvidence, maxOutputTokens: unknownEvidence, inputModalities: unknownEvidence, outputModalities: unknownEvidence,
        tools: unknownEvidence, streaming: unknownEvidence, pricing: unknownEvidence, parameters: {}, rawMetadata: {}, retired: false };
}

const modelSummaryFields = {
    modelId: modelFields.modelId,
    protocol: modelFields.protocol,
    routeId: modelFields.routeId,
    contextWindow: modelFields.contextWindow,
    parameters: modelFields.parameters,
    pricing: modelFields.pricing,
};

const modelUpdateParams = {
    ...exampleControl, profileId: profileExample.profileId, clientCommandId: 'update-model', expectedCatalogVersion: '<catalogVersion>',
};

interface ProviderMethodDetails {
    fields?: DescribedFields;
    definitions?: Record<string, { describeWith: string }>;
    usage?: Record<string, unknown>;
}

export function providerMethodDetails(method: string): ProviderMethodDetails | undefined {
    if (method !== 'models.declare') return profileMethodDetails(method);
    return {
        fields: { entry: required('object', { fields: modelSummaryFields, describeWith: 'models.declare#entry' }) },
        definitions: { Evidence: { describeWith: 'models.declare#evidence' } },
        usage: {
            note: writeControl + 'expectedCatalogVersion 原样用 models.list 的 catalogVersion。unknown 表示无证据。',
            example: { ...exampleControl, profileId: profileExample.profileId, clientCommandId: 'declare-model',
                expectedCatalogVersion: null, entry: modelExampleEntry() },
            updateExample: 'models.declare#update',
            more: ['models.declare#entry', 'models.declare#evidence', 'models.declare#parameters', 'models.declare#pricing', 'models.declare#update'],
        },
    };
}

export function providerDescriptionSection(method: string): (ProviderMethodDetails & { section: string }) | undefined {
    switch (method) {
        case 'profiles.put#options': return {
            section: 'options', fields: {
                information: optional('object', { strict: true, fields: informationFields }),
                dispatchPolicy: optional('object', { strict: true, fields: dispatchPolicyFields }),
            },
        };
        case 'profiles.put#update': return {
            section: 'update',
            usage: { note: writeControl + '从 profiles.get 取完整 profile，expectedRevision 填该版本。'
                + '仅修改目标字段，保留原 quotaScopeId、credentialRef 和 credentialGeneration；不要传凭据正文。',
                example: { ...exampleControl, clientCommandId: 'update-demo', expectedRevision: 1,
                    profile: { ...profileExample, revision: 1, label: 'Demo updated' } } },
        };
        case 'models.declare#entry': return {
            section: 'entry', fields: modelFields,
            definitions: { Evidence: { describeWith: 'models.declare#evidence' } },
            usage: { note: '传完整 entry。每项 Evidence 的 value 类型按字段说明；尚无证据用 status="unknown"、value=null。'
                + 'imageGeneration 与 advertised 是读取结果的派生信息，不是声明证据。' },
        };
        case 'models.declare#evidence': return {
            section: 'evidence', fields: evidenceFields,
            usage: { note: '每个 Evidence.scope 与配置 baseUrl（去尾斜杠）、modelId、routeId 一致，entry.protocol 与配置一致。'
                + 'unknown 的 value 为 null；supported 的 value 用对应字段的类型。observedAt ≤ 当前时间 < expiresAt，且 expiresAt 晚于 observedAt。'
                + '人工证据（含 conflicts）最多 256 项，不可声称 live_verified；仅更新已有条目的价格时，未变能力的旧证据可以保留。' },
        };
        case 'models.declare#parameters': return {
            section: 'parameters', fields: parameterFields,
            usage: { note: 'parameters 是参数名到 Evidence 的映射，supported 时 value 为本页对象。min/max 须有限且 min≤max，默认值须符合类型和约束。' },
        };
        case 'models.declare#pricing': return {
            section: 'pricing', fields: priceFields,
            usage: { note: 'pricing 是 Evidence，supported 时 value 为本页对象。金额用非负整数微单位；unknown 时 value 为 null。'
                + '有效期覆盖证据观测时刻；仅更新价格还须覆盖当前时间。输出预留不得低于已知子模态或 reasoning 费率。' },
        };
        case 'models.declare#update': return {
            section: 'update',
            usage: { note: writeControl + '用 models.list 的当前 catalogVersion，保留原人工声明全部字段，只改所需内容。'
                + '示例延续 demo 配置；非此示例须用自己的来源、范围和有效期，不要把发现结果标成已验证人工声明。',
                example: { ...modelUpdateParams, entry: modelExampleEntry('Demo model updated') } },
        };
        default: return undefined;
    }
}
