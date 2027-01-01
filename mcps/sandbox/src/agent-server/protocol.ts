import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { z } from 'zod';
import { PROVIDER_RPC_SIGNATURES } from './profiles/rpc-signatures.js';
import { providerDescriptionSection, providerMethodDetails } from './profiles/profile-description.js';
import { WORKSPACE_RPC_METHOD_SPECS } from './workspace/rpc-signatures.js';
import { INPUT_ATTACHMENT_RPC_METHOD_SPECS } from './media/input-rpc.js';
import { MODULE_RPC_SPECS as CONFIGURATION_RPC_SPECS } from './configuration/rpc-specs.js';
import { CONVERSATION_LIFECYCLE_RPC_METHOD_SPECS } from './conversation-lifecycle/rpc-signatures.js';

export const PROTOCOL_VERSION = 1;
export const SERVER_VERSION = (createRequire(import.meta.url)('../../package.json') as { version: string }).version;
export const MAX_FRAME_BYTES = 1024 * 1024;
export const DEFAULT_PAGE_SIZE = 50;
export const MAX_PAGE_SIZE = 200;
export const MAX_READ_BATCH_REQUESTS = 16;
export const MAX_OBSERVATION_BYTES = 512 * 1024;

export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };
export type JsonObject = { [key: string]: JsonValue };

export interface ClientIdentity {
    principalId: string;
    clientId: string;
    callerHost?: string;
    callerConversationId?: string | null;
}

export interface AgentError {
    code: string;
    message: string;
    retryable: boolean;
    mayHaveStarted: boolean;
    actionId?: string;
    attemptId?: string;
    retryAfterMs?: number;
    details?: Record<string, unknown>;
}

export interface RpcResult<Data = unknown> {
    ok: boolean;
    data?: Data;
    error?: AgentError;
    receiptId?: string;
    eventCursor?: string;
    presentation?: { format: 'markdown'; text: string };
}

export interface AgentEvent {
    schemaVersion: 1;
    eventId: string;
    eventSeq: string;
    conversationId: string;
    runId: string | null;
    runEpoch: number | null;
    occurredAt: string;
    type: string;
    payload: Record<string, unknown>;
}

export type RetainPolicy = {
    mode: 'temporary' | 'ttl' | 'archive';
    ttlDurationMs?: number;
};
export type RetentionPolicy = RetainPolicy;

export type RunState = 'accepted' | 'queued' | 'running' | 'waiting' | 'stopping' | 'paused'
    | 'recovering' | 'outcome_unknown' | 'succeeded' | 'failed' | 'cancelled';
export type RunPhase = 'admitting' | 'preparing' | 'uploading' | 'awaiting_response' | 'streaming'
    | 'executing_tools' | 'retry_backoff' | null;
export type CleanupState = 'not_needed' | 'pending' | 'running' | 'released' | 'unconfirmed';
export type ResultStatus = 'success' | 'partial' | 'failed' | 'cancelled' | 'unknown' | null;

export interface RunSnapshot {
    conversationId: string;
    runId: string;
    desktopDeclined?: true;
    kind: 'task' | 'maintenance';
    runEpoch: number;
    state: RunState;
    phase: RunPhase;
    resultStatus: ResultStatus;
    stopReason: string | null;
    effectState: 'none' | 'confirmed' | 'unknown';
    cleanupState: CleanupState;
    activeRoundId: string | null;
    activeStepId: string | null;
    pendingInteractionIds: string[];
    budget: Record<string, unknown>;
    nextCheckpointAt: string | null;
    eventCursor: string | null;
    [key: string]: unknown;
}

export interface ServerDescriptor {
    schemaVersion: 1;
    serverInstanceId: string;
    pid: number;
    processStartedAt: string;
    endpoint: string;
    protocolVersion: 1;
    serverVersion: string;
    credentialRef: string;
    principalId: string;
    dataDir: string;
}

export interface RpcRequest {
    jsonrpc: '2.0';
    id: string | number;
    method: string;
    params?: Record<string, unknown>;
}

export class AgentFault extends Error {
    readonly code: string;
    readonly details?: Record<string, unknown>;
    readonly mayHaveStarted: boolean;
    readonly retryable: boolean;

    constructor(code: string, message: string, details?: Record<string, unknown>, mayHaveStarted = false, retryable = false) {
        super(message);
        this.name = 'AgentFault';
        this.code = code;
        this.details = details;
        this.mayHaveStarted = mayHaveStarted;
        this.retryable = retryable;
    }

    toJSON(): AgentError {
        return { code: this.code, message: this.message, retryable: this.retryable,
            mayHaveStarted: this.mayHaveStarted, ...(this.details ? { details: this.details } : {}) };
    }
}

export function failure(error: unknown): RpcResult {
    if (error instanceof AgentFault) return { ok: false, error: error.toJSON() };
    return { ok: false, error: { code: 'INTERNAL_ERROR', message: 'Agent Server内部操作失败',
        retryable: false, mayHaveStarted: true } };
}

export function canonicalJson(value: unknown): string {
    if (value === null || typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
    if (typeof value === 'number') {
        if (!Number.isFinite(value)) throw new AgentFault('INVALID_PARAMS', '数值必须有限');
        return JSON.stringify(value);
    }
    if (Array.isArray(value)) return `[${value.map(entry => canonicalJson(entry)).join(',')}]`;
    if (typeof value === 'object' && value !== null) {
        const object = value as Record<string, unknown>;
        return `{${Object.keys(object).filter(key => object[key] !== undefined).sort()
            .map(key => `${JSON.stringify(key)}:${canonicalJson(object[key])}`).join(',')}}`;
    }
    throw new AgentFault('INVALID_PARAMS', '参数须为JSON兼容值');
}

export function operationHash(method: string, params: Record<string, unknown>): string {
    const { controlLeaseId: _lease, controlEpoch: _controlEpoch, ...operation } = params;
    if (method === 'conversations.branch') delete operation.previewToken;
    return createHash('sha256').update(canonicalJson({ method, params: operation })).digest('hex');
}

export function handshakePayload(clientNonce: string, serverNonce: string, clientId: string): string {
    return canonicalJson({ clientNonce, serverNonce, clientId, protocolVersion: PROTOCOL_VERSION });
}

const identifier = z.string().min(1).max(256);
const revision = z.number().int().nonnegative();
const commandFields = { clientCommandId: identifier };
const controlFields = { controlLeaseId: identifier.optional(), controlEpoch: revision.optional() };
const conversationFields = { conversationId: identifier };
const runFields = { ...conversationFields, runId: identifier, expectedRunEpoch: revision.optional() };
const pageFields = { cursor: z.string().max(2048).optional(), limit: z.number().int().min(1).max(MAX_PAGE_SIZE).optional() };
const content = z.object({ text: z.string().max(MAX_FRAME_BYTES).default(''), references: z.array(z.unknown()).max(100).optional() }).strict();
export const readBatchItemSchema = z.object({ method: identifier, params: z.record(z.unknown()).optional() }).strict();
export const retainPolicySchema = z.object({ mode: z.enum(['temporary', 'ttl', 'archive']),
    ttlDurationMs: z.number().int().min(60_000).max(365 * 24 * 60 * 60 * 1000).optional() }).strict()
    .superRefine((policy, context) => {
        if (policy.mode === 'ttl' && policy.ttlDurationMs === undefined) context.addIssue({ code: z.ZodIssueCode.custom, message: 'ttl必须显式提供ttlDurationMs' });
        if (policy.mode !== 'ttl' && policy.ttlDurationMs !== undefined) context.addIssue({ code: z.ZodIssueCode.custom, message: '仅ttl接受ttlDurationMs' });
    });

export interface MethodSpec {
    schema: z.ZodTypeAny;
    writes: boolean;
    scope: 'none' | 'server' | 'conversation';
    description: string;
}

function spec(shape: z.ZodRawShape, writes: boolean, scope: MethodSpec['scope'], description: string): MethodSpec {
    return { schema: z.object(shape).strict(), writes, scope, description };
}

const terminalEventStateSchema = z.enum(['succeeded', 'failed', 'cancelled', 'paused', 'outcome_unknown', 'waiting']);
export const onTerminalEventSchema = z.object({
    enabled: z.boolean().optional(),
    sink: identifier.optional(),
    topic: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/).optional(),
    events: z.array(terminalEventStateSchema).min(1).max(8).optional(),
    traceId: z.string().min(1).max(128).optional(),
    metadata: z.record(z.union([z.string().max(256), z.number().finite(), z.boolean()])).optional(),
}).strict();

export const METHOD_SPECS: Record<string, MethodSpec> = {
    'server.info': spec({}, false, 'none', '查看核心版本、实例号(serverInstanceId/pid/startedAt)、能力及分栏运行计数(activeRunCount/pendingApprovalCount/unknownRunCount/pausedRunCount/trackedRunCount)'),
    'server.describeMethod': spec({ method: identifier }, false, 'none', '只读查看RPC参数与常用示例；如有分段说明，按 usage.more 给出的名称查看'),
    'server.readBatch': spec({ requests: z.array(z.unknown()).min(1).max(MAX_READ_BATCH_REQUESTS),
        maxBytes: z.number().int().min(16 * 1024).max(MAX_OBSERVATION_BYTES).optional() }, false, 'none', '有界批量查询明确只读方法，每项独立校验并保留原错误'),
    'server.claimControl': spec({ ...commandFields, scope: z.enum(['server', 'conversation']), conversationId: identifier.optional(), takeover: z.boolean().optional() }, true, 'none', '取得或明确接管控制租约'),
    'server.renewControl': spec({ ...commandFields, ...controlFields, scope: z.enum(['server', 'conversation']), conversationId: identifier.optional() }, true, 'none', '续原控制租约'),
    'server.releaseControl': spec({ ...commandFields, ...controlFields, scope: z.enum(['server', 'conversation']), conversationId: identifier.optional() }, true, 'none', '释放原控制租约'),
    'server.getReceipt': spec({ conversationId: identifier.optional(), targetClientCommandId: identifier }, false, 'none', '按原命令ID查询回执；查会话级写命令务必同时传 conversationId，漏传时若命中同客户端会话将返回 scopeMismatch 防双花提示'),
    'server.readCommandResult': spec({ targetClientCommandId: identifier, offset: z.number().int().min(0).optional(), maxBytes: z.number().int().min(1).max(32768).optional() }, false, 'none', '按原命令ID分片读取完整大结果'),
    'server.tools.list': spec({ cursor: z.string().max(128).optional(), limit: z.number().int().min(1).max(100).optional() }, false, 'none', '分页查看基础工具与本机已接入工具的摘要'),
    'server.tools.describe': spec({ toolId: identifier }, false, 'none', '按需加载一个工具的完整参数定义'),
    'server.shutdown': spec({ ...commandFields, ...controlFields, mode: z.enum(['drain', 'cancel']).default('drain'), graceMs: z.number().int().min(0).max(30_000).optional() }, true, 'server', '停止本核心并核资源清理'),
    'conversations.prepareTemporaryCreate': spec({}, false, 'none', '为一次明确的临时新建签发五分钟有效的原命令号；未知结果只查原号'),
    'conversations.create': {
        schema: z.object({
            ...commandFields,
            retention: retainPolicySchema,
            title: z.string().max(256).optional(),
            options: z.record(z.unknown()).optional(),
            callerHost: identifier.optional(),
            callerConversationId: identifier.nullable().optional(),
        }).strict().superRefine((data, ctx) => {
            if (data.title !== undefined && data.options && data.options.title !== undefined && data.options.title !== data.title) {
                ctx.addIssue({
                    code: z.ZodIssueCode.custom,
                    path: ['title'],
                    message: '顶层 title 与 options.title 不一致，请只填写一处或保持相同',
                });
            }
        }).transform((data) => {
            if (data.title === undefined) return data;
            const { title, ...rest } = data;
            return { ...rest, options: { ...(rest.options ?? {}), title } };
        }),
        writes: true,
        scope: 'none',
        description: '创建临时、限时或归档会话（支持顶层 title 或 options.title）；temporary 省略 clientCommandId 时由共同客户端自动领号。options 常用：profileId + modelId、compressionModelSelection（省略时自动降思考档）、contextPolicy.localContextWindowTokens',
    },
    'conversations.list': spec({ ...pageFields, state: identifier.optional(), mode: z.enum(['temporary', 'ttl', 'archive']).optional() }, false, 'none', '分页查看会话摘要'),
    'conversations.get': spec(conversationFields, false, 'conversation', '查看会话及当前执行'),
    'conversations.update': spec({ ...conversationFields, ...commandFields, ...controlFields, expectedRevision: revision, options: z.record(z.unknown()) }, true, 'conversation', '更新下一请求使用的配置（自动保留 options.parameters 与 options.contextPolicy 已有同级项，显式传 null 可清除单个子项）'),
    'conversations.close': spec({ ...conversationFields, ...commandFields, ...controlFields, reason: z.string().max(2048).optional() }, true, 'conversation', '关闭会话并回收派生资源'),
    'conversations.reopen': spec({ ...conversationFields, ...commandFields, ...controlFields }, true, 'conversation', '重开未过期持久会话'),
    'conversations.readHistory': spec({ ...conversationFields, ...pageFields, startRound: revision.optional(), endRound: revision.optional(), direction: z.enum(['forward', 'backward']).optional(), maxBytes: z.number().int().min(1).max(512 * 1024).optional() }, false, 'conversation', '有界读取原始历史，可从最近记录向前读取'),
    'conversations.export': spec({ ...conversationFields, ...pageFields, startRound: revision.optional(), endRound: revision.optional(),
        lastRounds: z.number().int().min(1).max(200).optional().describe('只导出最近N轮（1～200），查看近期对话推荐直接传lastRounds=5'),
        direction: z.enum(['forward', 'backward']).optional().describe('导出顺序：forward正序（默认）或backward倒序'),
        format: z.enum(['markdown', 'jsonl']).optional().describe('导出格式：markdown（默认，可读折叠）或jsonl（每行一条紧凑结构化记录）'),
        thoughtMode: z.enum(['fold', 'full', 'omit']).optional().describe('思考过程展示：omit默认省略（仅留字数与展开提示，阅读清爽）、fold折叠呈现、full完整展开'),
        toolOutputMode: z.enum(['fold', 'full', 'omit']).optional().describe('工具结果展示：fold默认首尾折叠、full完整展开、omit仅留状态与原件引用'),
        toolPreviewChars: z.number().int().min(100).max(20_000).optional().describe('toolOutputMode=fold时的单条预览字符上限（100～20000，默认600）'),
        thoughtPreviewChars: z.number().int().min(200).max(64_000).optional().describe('thoughtMode=fold时的单条思考过程折叠字符上限（200～64000，默认4000）'),
        maxBytes: z.number().int().min(4096).max(MAX_OBSERVATION_BYTES).optional() }, false, 'conversation', '分页导出可读Markdown或结构化JSONL，支持lastRounds、倒序与思考/工具折叠，保留原件引用，不写文件'),
    'conversations.context': spec({ ...conversationFields, candidateId: identifier.optional() }, false, 'conversation', '查看上下文水位、生效压缩配置（含模型来源/自动降思考档/输出上限与调优提示）及实时压缩进度'),
    'conversations.countTokens': spec({ ...conversationFields, input: z.object({ text: z.string().max(512 * 1024).optional(),
        references: z.array(z.record(z.unknown())).max(32).optional() }).strict(),
        timeoutMs: z.number().int().min(1).max(120_000).optional() }, false, 'conversation', '只计数指定输入与已准备附件，不生成、不追加历史或修改预算'),
    'conversations.compact': spec({ ...conversationFields, ...commandFields, ...controlFields,
        mode: z.enum(['preview', 'manual']).default('manual'), budget: z.record(z.unknown()).optional() },
    true, 'conversation', '预览压缩范围（mode=preview）或发起手动压缩（mode=manual）；压缩进度可通过runs.observe与conversations.context实时查看'),
    'conversations.cancelCompaction': spec({ ...conversationFields, ...commandFields, ...controlFields,
        candidateId: identifier.optional(), expectedHistoryEpoch: revision.optional(), expectedRunEpoch: revision.optional() },
    true, 'conversation', '仅取消当前会话压缩并进入冷却，保留正常任务与未知原attempt'),
    'conversations.restartCompaction': spec({ ...conversationFields, ...commandFields, ...controlFields,
        candidateId: identifier.optional(), expectedHistoryEpoch: revision.optional(), expectedRunEpoch: revision.optional() },
    true, 'conversation', '查明原attempt后解除压缩冷却或熔断，不新发压缩请求'),
    'conversations.recoverCompaction': spec({ ...conversationFields, ...commandFields, ...controlFields,
        candidateId: identifier, expectedHistoryEpoch: revision.optional(), expectedRunEpoch: revision.optional(),
        retryKnownFailure: z.boolean().optional(), expectedConfigFingerprint: identifier.optional(), budget: z.record(z.unknown()).optional(),
        pricingCompatibility: z.object({ previousEntry: z.record(z.unknown()), expectedCapabilityVersion: identifier }).strict().optional() },
    true, 'conversation', '按原candidateId和冻结配置恢复；retryKnownFailure=true仅重试确定未发送的已知预算失败，须新budget、expectedConfigFingerprint及有效控制租约，先reopen已关闭会话；新建维护执行并复用已提交块，原failed、原请求和费用保留，未知结果不重发。仅pricing变化可显式提供pricingCompatibility.previousEntry及expectedCapabilityVersion，原语义身份保持，新请求仍须正式hard计价'),
    'conversations.readArtifact': spec({ ...conversationFields, artifactId: identifier, offset: revision.default(0),
        maxBytes: z.number().int().min(1).max(512 * 1024).default(256 * 1024) }, false, 'conversation', '按原内容引用有界读取JSON或媒体分片及校验信息'),
    'conversations.listArtifacts': spec({ ...conversationFields, ...pageFields,
        maxBytes: z.number().int().min(1).max(256 * 1024).optional() }, false, 'conversation', '分页查看所属会话的媒体原件和待获取状态'),
    'runs.start': spec({ ...conversationFields, ...commandFields, ...controlFields, input: content, budget: z.record(z.unknown()), options: z.record(z.unknown()).optional(), onTerminalEvent: onTerminalEventSchema.optional(), callerHost: identifier.optional(), callerConversationId: identifier.nullable().optional() }, true, 'conversation', '启动有界预算执行（须绑定quotaLimitId）；服务端已配event-hooks.json时，MCP发起的run默认自动发射6态事件sandbox.run.<state>（关闭传onTerminalEvent:{enabled:false}）'),
    'runs.startInteractive': spec({ ...conversationFields, ...commandFields, ...controlFields, input: content, options: z.record(z.unknown()).optional(), onTerminalEvent: onTerminalEventSchema.optional(), callerHost: identifier.optional(), callerConversationId: identifier.nullable().optional() }, true, 'conversation', '启动按量交互执行（免传budget）；支持多参考图input.references；服务端已配event-hooks.json时，MCP发起的run默认自动发射6态事件sandbox.run.<state>（关闭传onTerminalEvent:{enabled:false}）'),
    'usage.overview': spec({ conversationId: identifier.optional(), profileId: identifier.optional() }, false, 'none', '查询当前对话实际用量与供应商可取得的余额'),
    'runs.get': spec({ ...conversationFields, runId: identifier }, false, 'conversation', '查询原执行状态、全过程统计(metrics)与实时压缩进度(compaction)'),
    'runs.observe': spec({ ...conversationFields, runId: identifier, afterCursor: z.string().max(2048).optional(),
        limit: z.number().int().min(1).max(MAX_PAGE_SIZE).optional(),
        maxBytes: z.number().int().min(4096).max(MAX_OBSERVATION_BYTES).optional(),
        view: z.enum(['full', 'tail', 'summary']).optional(),
        maxPreviewChars: z.number().int().min(64).max(65536).optional() }, false, 'conversation', '在同一事件水位读取原执行、过程统计(metrics)、压缩进度(compaction)、可见正文和有界事件页；日常推荐view=summary或view=tail（自动合并碎progress防超10KiB落盘）'),
    'runs.list': spec({ ...conversationFields, ...pageFields }, false, 'conversation', '分页查询执行记录'),
    'runs.cancel': spec({ ...runFields, ...commandFields, ...controlFields, reason: z.string().max(2048).optional(), acknowledgeUnknown: z.literal(true).optional() }, true, 'conversation', '取消原执行；显式acknowledgeUnknown只结束已清理的本地等待，原结果及费用未知继续保留'),
    'runs.interrupt': spec({ ...runFields, ...commandFields, ...controlFields, reason: z.string().max(2048).optional() }, true, 'conversation', '中断至可恢复安全位置'),
    'runs.resume': spec({ ...runFields, ...commandFields, ...controlFields, expectedHistoryEpoch: revision, budget: z.record(z.unknown()).optional() }, true, 'conversation', '核原状态后继续执行'),
    'inputs.submit': spec({ ...runFields, ...commandFields, ...controlFields, mode: z.enum(['queue', 'steer']), content, draftId: identifier.optional(), draftRevision: revision.optional(), targetRoundId: identifier.optional(), expectedHistoryEpoch: revision }, true, 'conversation', '排下一轮或补充当前轮'),
    'inputs.list': spec({ ...conversationFields, runId: identifier.optional(), ...pageFields }, false, 'conversation', '查询待消费输入'),
    'inputs.update': spec({ ...runFields, ...commandFields, ...controlFields, inputId: identifier, content, expectedRevision: revision }, true, 'conversation', '修改未认领输入'),
    'inputs.remove': spec({ ...runFields, ...commandFields, ...controlFields, inputId: identifier, expectedRevision: revision }, true, 'conversation', '撤回未认领输入'),
    'inputs.reorder': spec({ ...runFields, ...commandFields, ...controlFields, inputIds: z.array(identifier).max(200), expectedRevision: revision }, true, 'conversation', '重排完整未认领队列'),
    'interactions.list': spec({ ...conversationFields, ...pageFields, runId: identifier.optional(), state: identifier.optional(),
        maxBytes: z.number().int().min(1).max(512 * 1024).optional() }, false, 'conversation', '分页查询所属任务等待批准的原动作'),
    'interactions.respond': spec({ ...conversationFields, ...commandFields, ...controlFields, interactionId: identifier,
        runId: identifier.optional(), expectedRunEpoch: revision, expectedRevision: revision,
        scopeHash: z.string().min(1).max(256), actionHash: z.string().min(1).max(256), policyRevision: revision,
        decision: z.enum(['approve', 'deny']) }, true, 'conversation', '主调用方核对原动作及范围后批准或拒绝'),
    'events.read': spec({ ...conversationFields, afterCursor: z.string().max(2048).optional(), limit: z.number().int().min(1).max(200).optional(), maxBytes: z.number().int().min(1).max(512 * 1024).optional(), waitMs: z.number().int().min(0).max(45_000).optional() }, false, 'conversation', '按游标补读事件'),
    'events.ack': spec({ ...conversationFields, appliedCursor: z.string().max(2048), subscriptionId: identifier.optional(), clientId: identifier.optional() }, false, 'conversation', '确认客户端已应用的游标'),
    'events.subscribe': spec({ ...conversationFields, afterCursor: z.string().max(2048).optional() }, false, 'conversation', '订阅当前会话事件'),
    'events.unsubscribe': spec({ subscriptionId: identifier }, false, 'none', '取消本客户端订阅'),
    'budgets.configureLimit': spec({ ...commandFields, ...controlFields, definition: z.object({
        amountMode: z.enum(['hard', 'estimated']).optional().describe('默认hard；estimated需根任务同时明确选择，单次实际收费可能超出估计金额'),
        quotaLimitId: identifier, currency: z.string().regex(/^[A-Z]{3}$/), maxCostMicros: z.number().int().safe().nonnegative(),
        quotaScopeIds: z.array(z.string().min(1).max(512)).min(1).max(128), sourceRef: z.string().min(1).max(8192),
    }).strict() }, true, 'server', '配置跨全部根任务共享且不可静默提高的供应商费用上限'),
    'budgets.get': spec({ rootBudgetId: identifier }, false, 'none', '读取原根预算、费用预留及关联总上限'),
    'budgets.listLimits': spec({ quotaLimitId: identifier.optional() }, false, 'none', '只读查询供应商总限额及当前已用、冻结与剩余余额'),
    'budgets.reconcileResponses': spec({ ...commandFields, ...controlFields, attemptIds: z.array(identifier).min(1).max(32) }, true, 'server', '按原完整响应和冻结价格复核未知预留，不重发模型或工具'),
};

const providerReadMethods = new Set(['profiles.list', 'profiles.get', 'profiles.validate', 'models.list', 'models.get']);
Object.assign(METHOD_SPECS, WORKSPACE_RPC_METHOD_SPECS);
Object.assign(METHOD_SPECS, INPUT_ATTACHMENT_RPC_METHOD_SPECS);
for (const [method, schema] of Object.entries(PROVIDER_RPC_SIGNATURES)) {
    const writes = !providerReadMethods.has(method);
    METHOD_SPECS[method] = { schema: writes ? schema.extend(controlFields) : schema,
        writes, scope: writes ? 'server' : 'none', description: method.startsWith('profiles.') ? '管理脱敏API配置和受保护凭据引用' : '查询或刷新服务商模型目录' };
}
Object.assign(METHOD_SPECS, CONFIGURATION_RPC_SPECS);
Object.assign(METHOD_SPECS, CONVERSATION_LIFECYCLE_RPC_METHOD_SPECS);

export const rpcRequestSchema = z.object({ jsonrpc: z.literal('2.0'), id: z.union([z.string().max(256), z.number().int().safe()]),
    method: identifier, params: z.record(z.unknown()).optional() }).strict();

export function validateParams(method: string, params: unknown): Record<string, unknown> {
    const methodSpec = METHOD_SPECS[method];
    if (!methodSpec) throw new AgentFault('METHOD_NOT_AVAILABLE', '该方法尚未安装或不可用', { method });
    const parsed = methodSpec.schema.safeParse(params ?? {});
    if (!parsed.success) throw new AgentFault('INVALID_PARAMS', '请求参数不符合方法定义', {
        method, fields: parsed.error.issues.map(issue => ({ path: issue.path.join('.'), message: issue.message })) });
    return parsed.data as Record<string, unknown>;
}

const METHOD_USAGE_EXAMPLES: Record<string, Record<string, unknown>> = {
    'conversations.create': {
        note: '创建会话时必须选 retention.mode（temporary / ttl / archive；ttl 必须给 ttlDurationMs），支持顶层 title 或 options.title，并在 options 指定 profileId 与 modelId（也兼容 modelSelection:{profileId,modelId}）。执行期如目录过期且配置开启 discovery，服务端会自动按需单飞刷新。不配 compressionModelSelection 时服务端也会自动为上下文整理降思考档并收窄摘要输出上限；单对话压缩窗口可传 options.contextPolicy.localContextWindowTokens（含默认完整工具清单时建议 >= 48000～65536）。',
        example: {
            clientCommandId: '<unique-cmd-id>',
            title: '示例会话',
            retention: { mode: 'ttl', ttlDurationMs: 7_200_000 },
            options: {
                profileId: '<profileId>',
                modelId: '<modelId>',
                compressionModelSelection: { profileId: '<profileId>', modelId: '<fast-or-balanced-model>', parameters: { reasoningEffort: 'low' } },
                contextPolicy: { localContextWindowTokens: 131072 },
            },
        },
    },
    'conversations.references.prepare': {
        note: 'kind 仅接受 "file" | "attachment" | "conversation"；本地多张参考图请多次调用（或串行调用）并将返回的 reference 放进 runs.start* 的 input.references 数组。',
        example: { conversationId: '<cid>', clientCommandId: '<unique-cmd-id>', kind: 'file', source: 'C:/path/to/ref.png' },
    },
    'conversations.update': {
        note: '更新会话下一请求生效的配置。1) 调高输出上限可直接传 options.parameters.maxOutputTokens（服务端自动保留 reasoningEffort 等已有同级 parameters，传 null 显式清除单键；值勿超过 models.get 公布的上限，长思考模型可设 131072）。2) 单独指定压缩模型传 options.compressionModelSelection。3) 单对话独立压缩窗口传 options.contextPolicy.localContextWindowTokens（同样保留已有同级 contextPolicy 字段）。新配置对下一条新任务生效，runs.resume 仍沿用原冻结配置。',
        example: {
            conversationId: '<cid>',
            expectedRevision: 1,
            clientCommandId: '<unique-cmd-id>',
            options: {
                parameters: { reasoningEffort: 'high', maxOutputTokens: 131072 },
                compressionModelSelection: { profileId: '<profileId>', modelId: '<fast-model>', parameters: { reasoningEffort: 'low' } },
                contextPolicy: { localContextWindowTokens: 131072 },
            },
        },
    },
    'conversations.context': {
        note: '只读查看上下文水位、当前生效的压缩模型配置（configuration.modelId / modelSource / reasoningEffort / maxOutputTokens / adjustmentHint）及实时压缩分块进度；开箱未配独立压缩模型时，可在此核对自动降思考档后的实际生效参数。',
        example: { conversationId: '<cid>' },
    },
    'conversations.compact': {
        note: '先用 mode="preview" 只读预览可压缩轮次范围，再用 mode="manual" 发起压缩；压缩过程中可通过 runs.observe(view="summary") 或 conversations.context 实时查看分块进度。',
        example: { conversationId: '<cid>', clientCommandId: '<unique-cmd-id>', mode: 'preview' },
    },
    'conversations.export': {
        note: '查看近期对话首选 format="markdown", lastRounds=5（默认 thoughtMode="omit" 保持正文清爽并提示如何展开思考、toolOutputMode="fold" 首尾折叠工具输出、toolPreviewChars=600，保留 contentId 原件引用）；想同时看思考过程可传 thoughtMode="fold"（折叠）或 "full"（展开）；需要程序解析时传 format="jsonl"；也可按 startRound/endRound 或 direction="backward" 分页导出。',
        example: {
            conversationId: '<cid>',
            format: 'markdown',
            lastRounds: 5,
            thoughtMode: 'fold',
            toolOutputMode: 'fold',
            toolPreviewChars: 600,
        },
    },
    'runs.start': {
        note: '启动有界预算执行，仅接受绑定全局限额 quotaLimitId 的 costMode="hard" 或 "estimated" 有界预算，拒收 costMode="metered"；按量交互请改用 runs.startInteractive。服务端已配 event-hooks.json 时，MCP 发起的 run 默认自动发射 6 态事件 sandbox.run.<state>（succeeded / failed / cancelled / paused / outcome_unknown / waiting），无需每次手开；如需关闭传 onTerminalEvent: { enabled: false }，定向分组传 onTerminalEvent: { enabled: true, topic: "sandbox.run.<自定义>" }。配合 communication_events(subscribe) 时，匹配条件直接写顶层字段 callerHost 与 callerConversationId（切勿加 payload. 前缀）。',
        example: {
            conversationId: '<cid>',
            clientCommandId: '<unique-cmd-id>',
            input: { text: '有界预算任务' },
            budget: { wallMs: 300000, maxModelCalls: 8, currency: 'USD', maxCostMicros: 500000, quotaLimitId: '<quotaLimitId>', costMode: 'hard' },
            onTerminalEvent: { enabled: true, topic: 'sandbox.run.custom' },
        },
        subscribeMatchExample: {
            provider: 'local_event',
            source: { topic_pattern: 'sandbox.run.*' },
            match: {
                conditions: [
                    { field: 'callerHost', op: 'eq', value: '<宿主如antigravity/codex>' },
                    { field: 'callerConversationId', op: 'eq', value: '<当前对话ID>' },
                ],
            },
        },
    },
    'runs.startInteractive': {
        note: '按量交互启动（最常用），无需且不可传 budget；文字模型如需调高输出上限请通过 conversations.update(options.parameters.maxOutputTokens) 调整（不超过 models.get 公布的上限）。input 支持纯文本或 { text, references: [...] } 多参考图数组。服务端已配 event-hooks.json 时，MCP 发起的 run 默认自动发射 6 态终态/等待事件 sandbox.run.<state>（succeeded / failed / cancelled / paused / outcome_unknown / waiting），无需每次手开；关闭传 onTerminalEvent: { enabled: false }，定向分组传 onTerminalEvent: { enabled: true, topic: "sandbox.run.<自定义>" }。订阅 communication_events(provider="local_event", source={topic_pattern:"sandbox.run.*"}) 时，匹配条件直接写顶层 callerHost 与 callerConversationId（切勿加 payload. 前缀）。',
        openAIImagesExample: {
            input: { text: '透明背景的纸雕小灯塔' },
            options: { profileId: '<profileId>', modelId: 'gpt-image-2.6-sunburst', toolsEnabled: false,
                parameters: { background: 'transparent', output_format: 'png', quality: 'medium', n: 1 } },
        },
        imageGuidance: '官方直连 OpenAI 图片模型只发本轮输入，不用文本 maxOutputTokens；编辑须显式附带原图。对话主模型在当次 options 中设置 toolsEnabled: true、tools: [] 和 imageGeneration: {model, action}，另计图片费。',
        example: {
            conversationId: '<cid>',
            clientCommandId: '<unique-cmd-id>',
            input: { text: '请结合这些参考图生成2K图', references: [{ referenceId: 'attachment:<64-hex>' }] },
            onTerminalEvent: { enabled: true, topic: 'sandbox.run.custom' },
        },
        disableTerminalEventExample: { onTerminalEvent: { enabled: false } },
        subscribeMatchExample: {
            provider: 'local_event',
            source: { topic_pattern: 'sandbox.run.*' },
            match: {
                conditions: [
                    { field: 'callerHost', op: 'eq', value: '<宿主如antigravity/codex>' },
                    { field: 'callerConversationId', op: 'eq', value: '<当前对话ID>' },
                ],
            },
        },
    },
    'runs.observe': {
        note: '查终态或实时进度首选 view="summary" 或 view="tail"（MCP sandbox_agent 省略 view 时默认走 view="tail" 防撞 10 KiB 落盘）：view="summary" 直读结果预览、产物摘要、全过程统计与压缩进度；view="tail" 返回紧凑合并后的最近关键事件与结果预览；显式传 view="full" 保留逐条完整增量回放。',
        example: {
            conversationId: '<cid>',
            runId: '<runId>',
            view: 'summary',
            maxPreviewChars: 4000,
        },
    },
    'models.get': {
        note: '返回能力、当前目录时效和声明来源。生图模型可查 entry.imageGeneration 的参考图限制、输出格式或比例；目录过期或配置变更先看 catalogGuidance。官方 OpenAI Images 不要求填写文字上下文窗口或 maxOutputTokens。',
        example: { profileId: '<profileId>', modelId: 'gemini-nano-banana-3' },
    },
    'server.getReceipt': {
        note: '查询会话级写命令（如 runs.startInteractive / conversations.references.prepare / conversations.update）回执时务必同时传入 conversationId；若命令仍在处理中会返回 inFlight=true；若漏传 conversationId 且命中同客户端会话级回执/在途命令，会返回 scopeMismatch=true 与 matchedConversationIds/inFlightConversationIds，切勿换号重发。',
        example: { conversationId: '<cid>', targetClientCommandId: '<original-client-command-id>' },
    },
    'budgets.listLimits': {
        note: '只读查询全部或指定 quotaLimitId 的已用/冻结/上限状态，不修改账本。',
        example: {},
    },
};

function describeZodConstraints(schema: z.ZodTypeAny): Record<string, number | true> {
    if (schema instanceof z.ZodString) return {
        ...(schema.minLength !== null ? { minLength: schema.minLength } : {}),
        ...(schema.maxLength !== null ? { maxLength: schema.maxLength } : {}),
    };
    if (schema instanceof z.ZodNumber) return {
        ...(schema.isInt ? { integer: true } : {}),
        ...(schema.minValue !== null ? { min: schema.minValue } : {}),
        ...(schema.maxValue !== null ? { max: schema.maxValue } : {}),
    };
    return {};
}

function unwrapZodType(schema: z.ZodTypeAny, includeConstraints = false): Record<string, unknown> {
    let current: z.ZodTypeAny = schema;
    let required = true;
    let nullable = false;
    const description = current.description;
    for (let depth = 0; depth < 6; depth += 1) {
        const def = (current as unknown as { _def?: Record<string, unknown> })._def;
        const typeName = String(def?.typeName ?? '');
        if (typeName === 'ZodOptional' || typeName === 'ZodDefault') {
            required = false;
            if (def?.innerType) { current = def.innerType as z.ZodTypeAny; continue; }
        }
        if (typeName === 'ZodNullable' && def?.innerType) {
            nullable = true;
            current = def.innerType as z.ZodTypeAny;
            continue;
        }
        if (typeName === 'ZodEffects' && def?.schema) {
            current = def.schema as z.ZodTypeAny;
            continue;
        }
        const metadata = { ...(description ? { description } : {}),
            ...(includeConstraints && nullable ? { nullable: true } : {}),
            ...(includeConstraints ? describeZodConstraints(current) : {}) };
        if (typeName === 'ZodEnum' && Array.isArray(def?.values)) return { type: 'enum', required, enumValues: def.values, ...metadata };
        if (typeName === 'ZodLiteral') return { type: 'literal', required, enumValues: [def?.value], ...metadata };
        const short = typeName.startsWith('Zod') ? typeName.slice(3).toLowerCase() : 'unknown';
        return { type: short, required, ...metadata };
    }
    return { type: 'unknown', required, ...(description ? { description } : {}) };
}

export function describeMethodSpec(method: string): Record<string, unknown> {
    const section = providerDescriptionSection(method);
    const targetMethod = section ? method.split('#', 1)[0] : method;
    const methodSpec = METHOD_SPECS[targetMethod];
    if (!methodSpec) {
        throw new AgentFault('METHOD_NOT_AVAILABLE', '该方法尚未安装或不可用', {
            method,
            availableMethods: Object.keys(METHOD_SPECS),
        });
    }
    if (section) return { method: targetMethod, section: section.section, writes: methodSpec.writes, scope: methodSpec.scope,
        description: methodSpec.description, fields: section.fields ?? {},
        ...(section.definitions ? { definitions: section.definitions } : {}), ...(section.usage ? { usage: section.usage } : {}) };
    const provider = providerMethodDetails(method);
    const fields: Record<string, unknown> = {};
    let current: z.ZodTypeAny = methodSpec.schema;
    for (let i = 0; i < 4; i += 1) {
        const def = (current as unknown as { _def?: Record<string, unknown> })._def;
        if (def?.typeName === 'ZodEffects' && def.schema) { current = def.schema as z.ZodTypeAny; continue; }
        break;
    }
    const shapeGetter = (current as unknown as { shape?: Record<string, z.ZodTypeAny> | (() => Record<string, z.ZodTypeAny>) }).shape;
    const shape = typeof shapeGetter === 'function' ? shapeGetter() : shapeGetter;
    if (shape && typeof shape === 'object') {
        for (const [key, fieldSchema] of Object.entries(shape)) {
            fields[key] = { ...unwrapZodType(fieldSchema, Boolean(provider)), ...provider?.fields?.[key],
                ...(provider && methodSpec.writes && (key === 'controlLeaseId' || key === 'controlEpoch') ? { requiredForWrite: true } : {}) };
        }
    }
    const extra = provider?.usage ?? METHOD_USAGE_EXAMPLES[method];
    return {
        method,
        writes: methodSpec.writes,
        scope: methodSpec.scope,
        description: methodSpec.description,
        fields,
        ...(provider?.definitions ? { definitions: provider.definitions } : {}),
        ...(extra ? { usage: extra } : {}),
    };
}
