import { fileURLToPath } from 'node:url';
import { AgentFault, canonicalJson } from '../protocol.js';
import { assertModelArguments, pathIdentity } from '../security/policy.js';
import { assertReadablePath } from '../workspace/versions.js';
import { createBrokerMcpClient, validateBrokerConfiguration } from './broker-client.js';
import type { BrokerClientFactory, BrokerMcpClient, SharedServiceConfiguration } from './broker-client.js';
import { ToolSchemaCache, validateToolArguments } from './schema-cache.js';
import { isSandboxStatusRead, sandboxStatusModelSchema, sandboxStatusToolId, sandboxStatusShortName, sandboxToolSpecs } from './adapters/sandbox.js';
import { memoryToolSpecs } from './adapters/memory.js';
import { assertWebToolArgumentSchema, disabledWebToolSpecs, oneShotWebScreenshotSpec,
    webToolAllowedArguments, webToolNoModelArgumentFact, webToolSpecs } from './adapters/web.js';
import { exaToolSpecs } from './adapters/exa.js';
import { AeroDeskSessions, aeroDeskExecutable } from './aerodesk-client.js';
import { aeroDeskFields, aeroDeskSpecs, desktopAccessReason, DesktopRun, noDesktopReason } from './adapters/aerodesk.js';
import type { AeroDeskPort } from './adapters/aerodesk.js';
import { LocalSequentialThinking } from './adapters/sequential.js';
import { inspectMcpOutcome, isStatelessMcpRead, readTimeoutFailure } from './remote-outcome.js';
import type { McpToolIdentity } from './remote-outcome.js';
import type { SharedServiceId, SharedToolSpec } from './adapters/types.js';
import type { BoundToolContext, ModelFunctionSchema, ToolCatalogEntry } from './types.js';
import type { ChildToolCatalogFact } from '../delegation/tool-policy.js';
import type { ResourceConversationOwner } from '../resources/registry.js';

const specs = [...sandboxToolSpecs, ...memoryToolSpecs, ...webToolSpecs, oneShotWebScreenshotSpec,
    ...disabledWebToolSpecs.filter(spec => spec.name !== oneShotWebScreenshotSpec.name), ...exaToolSpecs, ...aeroDeskSpecs];

export function isSharedToolName(name: string): boolean {
    return name.startsWith('mcp_') || /^(?:sandbox|memory-store|web-fetcher|exa|sequential-thinking|aero-desk)\./u.test(name);
}
const hiddenArguments = new Set(['ownerId', 'owner', 'principalId', 'conversationId', 'runId', 'rootRunId', 'runEpoch', 'policyRevision',
    'credentialRef', 'authorization', 'authToken', 'apiKey', 'modelChain', 'chain', 'dataChain']);
const localSequentialSchema: Record<string, unknown> = { type: 'object', additionalProperties: false,
    required: ['thought', 'thoughtNumber', 'totalThoughts', 'nextThoughtNeeded'], properties: {
        thought: { type: 'string', maxLength: 8000 }, thoughtNumber: { type: 'integer', minimum: 1, maximum: 128 },
        totalThoughts: { type: 'integer', minimum: 1, maximum: 128 }, nextThoughtNeeded: { type: 'boolean' },
    } };

interface LoadedModelTool { toolId: string; schemaHash: string; function: ModelFunctionSchema }

export interface ClassifiedMcpToolFailure {
    readonly code: 'TOOL_REMOTE_ERROR' | ReturnType<typeof readTimeoutFailure>['code'];
    readonly message: string;
    readonly mayHaveStarted: boolean;
    readonly retryable: boolean;
    readonly details: Record<string, unknown>;
}

const UNKNOWN_MCP_OUTCOME_CODES = new Set([
    'TOOL_RESULT_UNKNOWN', 'RESOURCE_UNRESOLVED', 'OUTCOME_UNKNOWN',
    'EXECUTION_TIMEOUT', 'COMMUNICATION_TIMEOUT', 'E_RESULT_UNKNOWN',
    'CHANGE_COMMIT_UNKNOWN', 'APPROVED_ACTION_RESULT_UNCONFIRMED',
    'TIMEOUT', 'ETIMEDOUT', 'REQUEST_TIMEOUT', 'DEADLINE_EXCEEDED',
    'GATEWAY_TIMEOUT', 'ABORTED', 'ECONNRESET', 'EPIPE', 'SOCKET_HANG_UP',
]);
const DETERMINISTIC_PRE_EXEC_CODES = new Set([
    'INVALID_PARAMS', 'INVALID_ARGUMENT', 'VALIDATION_ERROR', 'BAD_REQUEST',
    'PERMISSION_DENIED', 'FORBIDDEN', 'UNAUTHORIZED', 'NOT_FOUND',
    'HTTP_400', 'HTTP_401', 'HTTP_403', 'HTTP_404', 'HTTP_422',
    'PATH_OUTSIDE_ROOT', 'UNSUPPORTED', 'ADMISSION_TIMEOUT',
]);
const UNKNOWN_TEXT_PATTERN = /(?:\b(?:timed?\s*out|timeout|ETIMEDOUT|ECONNRESET|EPIPE|socket\s+hang\s+up|execution_timeout|communication_timeout|cleanup\s+unconfirmed|outcome_unknown)\b|超时|连接已断开|连接中断|远端断开|状态未确认|清理未确认|结果未确认)/i;
const MAX_MCP_ERROR_CONTENT_CHARS = 32 * 1024;
const MAX_MCP_ERROR_SUMMARY_CHARS = 500;

function plainRecord(value: unknown): Record<string, unknown> | undefined {
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function recordDeclaresUnknownOutcome(record: Record<string, unknown> | undefined): boolean {
    if (!record) return false;
    if (record.mayHaveStarted === true) return true;
    if (record.timedOut === true || record.timeout === true) return true;
    const outcome = typeof record.outcome === 'string' ? record.outcome.toLowerCase() : '';
    if (outcome === 'unknown' || outcome === 'outcome_unknown') return true;
    if (typeof record.resultStatus === 'string' && record.resultStatus.toLowerCase() === 'unknown') return true;
    if (typeof record.cleanupState === 'string' && record.cleanupState.toLowerCase() === 'unconfirmed') return true;
    if (typeof record.effectState === 'string' && record.effectState.toLowerCase() === 'unknown') return true;
    if (typeof record.executionState === 'string' && record.executionState.toLowerCase() === 'unknown') return true;
    const state = typeof record.state === 'string' ? record.state.toLowerCase() : '';
    if (state === 'outcome_unknown' || state === 'unresolved') return true;
    const status = typeof record.status === 'string' ? record.status.toLowerCase() : '';
    if (status === 'timeout' || status === 'interrupted' || status === 'unknown') return true;
    const rawCodes = [record.code, record.errorCode, record.errorType]
        .filter((v): v is string => typeof v === 'string' && v.trim().length > 0);
    for (const rawCode of rawCodes) {
        const upper = rawCode.toUpperCase();
        if (UNKNOWN_MCP_OUTCOME_CODES.has(upper)) return true;
        if (/timeout|timed_out|unknown|unconfirmed|interrupted|hang_up/i.test(rawCode)) return true;
    }
    return false;
}

function recordDeclaresExplicitNotStarted(candidates: ReadonlyArray<Record<string, unknown> | undefined>): boolean {
    return candidates.some(rec => rec?.mayHaveStarted === false);
}

function hasRemoteUnknownOutcome(
    envelope: Record<string, unknown>,
    structured?: Record<string, unknown>,
    content?: unknown[],
): boolean {
    const structuredError = plainRecord(structured?.error);
    const envelopeError = plainRecord(envelope.error);
    const candidates = [
        envelope,
        structured,
        structuredError,
        plainRecord(structuredError?.details),
        plainRecord(structured?.ownedResource),
        envelopeError,
        plainRecord(envelopeError?.details),
    ];
    if (candidates.some(recordDeclaresUnknownOutcome)) return true;
    if (!recordDeclaresExplicitNotStarted(candidates)) {
        const summaryText = extractMcpErrorSummary(content, structured);
        if (summaryText && UNKNOWN_TEXT_PATTERN.test(summaryText)) return true;
    }
    return false;
}

function sanitizeMcpErrorContent(rawContent: unknown): unknown[] | undefined {
    if (!Array.isArray(rawContent)) return undefined;
    const sanitized: unknown[] = [];
    let budget = MAX_MCP_ERROR_CONTENT_CHARS;
    for (const entry of rawContent.slice(0, 32)) {
        const part = plainRecord(entry);
        if (!part) continue;
        const type = typeof part.type === 'string' ? part.type : 'unknown';
        if (type === 'text' && typeof part.text === 'string') {
            if (budget <= 0) {
                sanitized.push({ type: 'text', text: '…（其余错误正文已截断）' });
                break;
            }
            const text = part.text.length <= budget ? part.text : `${part.text.slice(0, budget)}…（其余错误正文已截断）`;
            budget -= Math.min(part.text.length, budget);
            sanitized.push({ type: 'text', text });
        } else if (typeof part.data === 'string' && part.data.length > 512) {
            sanitized.push({
                type,
                ...(typeof part.mimeType === 'string' ? { mimeType: part.mimeType } : {}),
                omittedBytes: Buffer.byteLength(part.data, 'utf8'),
            });
        } else {
            sanitized.push(structuredClone(part));
        }
    }
    return sanitized;
}

function extractMcpErrorSummary(content: unknown[] | undefined, structured: Record<string, unknown> | undefined): string {
    const structuredError = plainRecord(structured?.error);
    const candidates = [
        structuredError?.message,
        structured?.message,
        ...(content ?? []).map(part => {
            const record = plainRecord(part);
            return record?.type === 'text' ? record.text : undefined;
        }),
    ];
    for (const candidate of candidates) {
        if (typeof candidate !== 'string') continue;
        const normalized = candidate.replace(/\s+/g, ' ').trim();
        if (normalized) {
            return normalized.length <= MAX_MCP_ERROR_SUMMARY_CHARS
                ? normalized
                : `${normalized.slice(0, MAX_MCP_ERROR_SUMMARY_CHARS)}…`;
        }
    }
    return '';
}

export function classifyMcpToolFailure(
    result: unknown,
    meta: McpToolIdentity,
    boundReadArgs?: Record<string, unknown>,
): ClassifiedMcpToolFailure | null {
    const envelope = plainRecord(result);
    if (!envelope) return null;
    const structured = plainRecord(envelope.structuredContent);
    const structuredError = plainRecord(structured?.error);
    const envelopeError = plainRecord(envelope.error);
    const explicitNotStarted = recordDeclaresExplicitNotStarted([envelope, structured, structuredError, envelopeError]);
    const rawRemoteCode = typeof structuredError?.code === 'string' ? structuredError.code
        : typeof structured?.code === 'string' ? structured.code
            : typeof structured?.errorType === 'string' ? structured.errorType : undefined;
    const remoteErrorCode = rawRemoteCode && /^[A-Za-z0-9_.-]{1,80}$/.test(rawRemoteCode) ? rawRemoteCode : undefined;
    const firstContent = Array.isArray(envelope.content) ? plainRecord(envelope.content[0]) : undefined;
    const legacyStatusError = meta.toolId === sandboxStatusToolId && firstContent?.type === 'text'
        && typeof firstContent.text === 'string' && firstContent.text.startsWith('❌ 异常:');
    const isTopLevelError = envelope.isError === true || legacyStatusError;
    const hasStructuredError = structured?.ok === false || Boolean(structured?.error) || Boolean(envelopeError);
    const declared = inspectMcpOutcome([envelope, structured], { traverse: false });
    if (!isTopLevelError && !hasStructuredError && !declared.unknown && !declared.timeout && envelope.mayHaveStarted !== true) {
        return null;
    }
    const evidence = inspectMcpOutcome(envelope, { readErrorText: true });
    if (boundReadArgs && isStatelessMcpRead(meta, boundReadArgs) && evidence.timeout && !evidence.unknown && !evidence.pending) {
        return readTimeoutFailure(meta);
    }
    const content = sanitizeMcpErrorContent(envelope.content);
    let unknownMarked = evidence.unknown || evidence.timeout && (evidence.pending || !explicitNotStarted)
        || hasRemoteUnknownOutcome(envelope, structured, content);
    const hasSideEffects = Array.isArray(meta.effects) && meta.effects.some(effect =>
        ['write', 'process', 'external', 'delete', 'configuration', 'network_write', 'destructive'].includes(effect));
    if (!unknownMarked && hasSideEffects && !explicitNotStarted) {
        const isPreExecRejection = Boolean(remoteErrorCode && DETERMINISTIC_PRE_EXEC_CODES.has(remoteErrorCode.toUpperCase()));
        if (!isPreExecRejection) {
            unknownMarked = true;
        }
    }
    const retryable = !unknownMarked && (structuredError?.retryable === true || structured?.retryable === true);
    const summary = extractMcpErrorSummary(content, structured);
    const message = unknownMarked
        ? (summary ? `共享MCP返回未确认执行态的远端错误，保留原动作先核状态：${summary}` : '共享MCP返回未确认执行态的远端错误，保留原动作先核状态')
        : (summary ? `共享MCP返回工具错误：${summary}` : '共享MCP返回工具错误');
    const details: Record<string, unknown> = {
        source: 'mcp_tool_error',
        serviceId: meta.serviceId,
        toolName: meta.toolName,
        toolId: meta.toolId,
        ...(remoteErrorCode ? { remoteErrorCode } : {}),
        ...(unknownMarked ? { remoteOutcomeUnknown: true } : {}),
        ...(content !== undefined ? { content } : {}),
        ...(structured !== undefined ? { structuredContent: structuredClone(structured) } : {}),
    };
    return {
        code: 'TOOL_REMOTE_ERROR',
        message,
        mayHaveStarted: unknownMarked,
        retryable,
        details,
    };
}

function requireSuccessfulMcpResult(result: unknown, meta: McpToolIdentity, boundReadArgs?: Record<string, unknown>): unknown {
    const failure = classifyMcpToolFailure(result, meta, boundReadArgs);
    if (failure) {
        throw new AgentFault(failure.code, failure.message, failure.details, failure.mayHaveStarted, failure.retryable);
    }
    return result;
}

export interface SharedResourceTools {
    readonly specifications: readonly SharedToolSpec[];
    allowedArguments(toolName: string): readonly string[];
    nativeSchema(toolName: string, client: BrokerMcpClient, signal?: AbortSignal): Promise<Record<string, unknown>>;
    execute(toolName: string, args: Record<string, unknown>, context: BoundToolContext, client: BrokerMcpClient): Promise<unknown>;
    release?(context: BoundToolContext): Promise<void>;
    close?(): Promise<void>;
    prepareTemporaryConversationClose?(owner: ResourceConversationOwner): Promise<void>;
    forgetTemporaryConversation?(owner: ResourceConversationOwner): Promise<void>;
}

export class SharedMcpCatalog {
    readonly cache = new ToolSchemaCache();
    private readonly configurations = new Map<SharedServiceId, SharedServiceConfiguration>();
    private readonly clients = new Map<SharedServiceId, Promise<BrokerMcpClient>>();
    private readonly liveClients = new Set<BrokerMcpClient>();
    private readonly nativeSchemas = new Map<string, Record<string, unknown>>();
    private readonly schemaFailures = new Map<string, { code: string; reason: string }>();
    private readonly loadedScopes = new Map<string, { conversationId: string; principalId: string; runId: string; rootRunId: string;
        runEpoch: number; tools: Map<string, LoadedModelTool>; desktop?: DesktopRun }>();
    private readonly desktop?: AeroDeskPort;
    private desktopDirectory?: Promise<Map<string, Record<string, unknown>>>;
    private readonly sequential = new LocalSequentialThinking();
    private readonly specifications: readonly SharedToolSpec[];
    private readonly resourceToolIds = new Set<string>();
    private closed = false;

    constructor(configurations: readonly SharedServiceConfiguration[] = [], readonly clientFactory: BrokerClientFactory = createBrokerMcpClient,
        readonly resourceTools?: SharedResourceTools, desktop?: AeroDeskPort | null) {
        const replacements = new Map<string, SharedToolSpec>();
        for (const spec of resourceTools?.specifications ?? []) {
            const key = this.toolId(spec.serviceId, spec.name);
            if (spec.serviceId !== 'web-fetcher' || !['web_interact', 'web_pipeline', 'web_extract_tables', 'web_download'].includes(spec.name)
                || replacements.has(key)) throw new AgentFault('INVALID_PARAMS', '资源工具接线只接受已分类且无重复的网页能力');
            const fields = resourceTools!.allowedArguments(spec.name);
            if (!fields.length || fields.some(field => typeof field !== 'string' || hiddenArguments.has(field)
                || ['sessionId', 'requestId', 'leaseUntil', 'outputRoot'].includes(field))) {
                throw new AgentFault('INVALID_PARAMS', '资源工具的模型参数须保留核心绑定字段');
            }
            replacements.set(key, spec);
            this.resourceToolIds.add(key);
        }
        this.specifications = [...specs.map(spec => replacements.get(this.toolId(spec.serviceId, spec.name)) ?? spec),
            ...[...replacements.values()].filter(spec => !specs.some(original => this.toolId(original.serviceId, original.name) === this.toolId(spec.serviceId, spec.name)))];
        for (const configuration of configurations) {
            if (configuration.serviceId === 'aero-desk') {
                if (configuration.endpoint !== undefined || !configuration.revision || typeof configuration.enabled !== 'boolean') {
                    throw new AgentFault('INVALID_PARAMS', 'AeroDesk 只使用本机按会话创建的连接。');
                }
                if (configuration.enabled) this.desktop = desktop === undefined
                    ? aeroDeskExecutable() ? new AeroDeskSessions() : undefined
                    : desktop ?? undefined;
            } else validateBrokerConfiguration(configuration);
            if (this.configurations.has(configuration.serviceId)) throw new AgentFault('INVALID_PARAMS', '共享MCP服务配置重复');
            this.configurations.set(configuration.serviceId, structuredClone(configuration));
        }
    }

    private modelName(serviceId: string, name: string): string { return `mcp_${serviceId.replaceAll('-', '_')}__${name}`; }
    private toolId(serviceId: string, name: string): string { return `${serviceId}.${name}`; }

    list(input: { cursor?: string; limit?: number; includeUnavailable?: boolean } = {}): { entries: ToolCatalogEntry[]; nextCursor: string | null } {
        const limit = input.limit ?? 24;
        if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new AgentFault('INVALID_PARAMS', '工具目录页大小须为1至100');
        const offset = input.cursor ? Number(input.cursor) : 0;
        if (!Number.isSafeInteger(offset) || offset < 0) throw new AgentFault('INVALID_PARAMS', '工具目录cursor无效');
        const all: ToolCatalogEntry[] = [];
        for (const configuration of this.configurations.values()) {
            if (!configuration.enabled) continue;
            if (configuration.serviceId === 'sequential-thinking') {
                const cached = this.cache.get('sequential-thinking', 'sequentialthinking', configuration.revision);
                all.push({ toolId: 'sequential-thinking.sequentialthinking', serviceId: configuration.serviceId,
                    name: this.modelName(configuration.serviceId, 'sequentialthinking'), summary: '本地run级步骤管理，无共享状态和外部模型调用',
                    effectKinds: [], modelEffect: 'none', resourceKind: null, schemaHash: cached?.schemaHash ?? null,
                    adapterVersion: configuration.revision, availability: 'available', reason: 'local' });
            }
            for (const spec of this.specifications.filter(entry => entry.serviceId === configuration.serviceId)) {
                if (spec.disabledReason && !input.includeUnavailable) continue;
                const cached = this.cache.get(spec.serviceId, spec.name, configuration.revision);
                const failure = spec.serviceId === 'aero-desk' && !this.desktop
                    ? { code: 'TOOL_SERVICE_UNAVAILABLE', reason: noDesktopReason }
                    : this.schemaFailures.get(this.toolId(spec.serviceId, spec.name));
                all.push({ toolId: this.toolId(spec.serviceId, spec.name), serviceId: spec.serviceId, name: this.modelName(spec.serviceId, spec.name),
                    summary: spec.summary, effectKinds: spec.effects, modelEffect: 'none', resourceKind: null, schemaHash: cached?.schemaHash ?? null,
                    adapterVersion: configuration.revision, availability: spec.disabledReason ? 'disabled' : cached ? 'available' : failure ? 'unavailable' : 'schema_pending',
                    schemaStatus: cached ? 'verified' : failure?.code === 'TOOL_CAPABILITY_UNVERIFIED' ? 'unsupported' : 'pending',
                    reason: spec.disabledReason ?? (cached ? null : failure?.reason ?? '已明确配置，尚未核对schema；使用tool_describe或tool_load进行检查') });
            }
        }
        return { entries: all.slice(offset, offset + limit), nextCursor: offset + limit < all.length ? String(offset + limit) : null };
    }

    private resolve(name: string): { configuration: SharedServiceConfiguration; spec: SharedToolSpec } {
        for (const spec of this.specifications) if (name === this.toolId(spec.serviceId, spec.name) || name === this.modelName(spec.serviceId, spec.name)) {
            const configuration = this.configurations.get(spec.serviceId);
            if (!configuration?.enabled) break;
            if (spec.serviceId === 'aero-desk' && !this.desktop) throw new AgentFault('TOOL_SERVICE_UNAVAILABLE', noDesktopReason);
            if (spec.disabledReason) throw new AgentFault('TOOL_CAPABILITY_UNVERIFIED', spec.disabledReason);
            return { configuration, spec };
        }
        throw new AgentFault('TOOL_NOT_ALLOWED', '该共享工具未在明确配置的白名单中启用');
    }

    childToolFacts(): ChildToolCatalogFact[] {
        const facts: ChildToolCatalogFact[] = [];
        let cursor: string | undefined;
        do {
            const page = this.list({ cursor, limit: 100, includeUnavailable: true });
            for (const entry of page.entries) {
                const sequential = entry.serviceId === 'sequential-thinking';
                const spec = this.specifications.find(candidate => this.toolId(candidate.serviceId, candidate.name) === entry.toolId);
                const temporary = sequential || spec?.supportsTemporary === true;
                const available = entry.availability === 'available';
                const native = this.nativeSchemas.get(entry.toolId)?.properties as Record<string, unknown> | undefined;
                const webFact = spec?.serviceId === 'web-fetcher' ? this.resourceToolIds.has(entry.toolId)
                    ? { scope: 'all_allowed_arguments' as const, modelEffect: 'none' as const, allowedArguments: this.resourceTools!.allowedArguments(spec.name) }
                    : webToolNoModelArgumentFact(spec.name) : undefined;
                const classified = sequential || entry.serviceId === 'exa' || entry.toolId === sandboxStatusToolId
                    || entry.toolId === 'sandbox.smart_search' && Boolean(native && Object.hasOwn(native, 'mode'))
                    || Boolean(webFact);
                const availability = entry.availability === 'schema_pending' ? 'unknown' : entry.availability;
                facts.push({ ...entry, availability, retentionAvailability: {
                    temporary: available && temporary ? 'available' : 'unavailable',
                    ttl: available ? 'available' : availability, archive: available ? 'available' : availability },
                    ...(available && classified && entry.schemaHash && (sequential || spec && !spec.disabledReason) ? { argumentPolicy: {
                        scope: 'all_allowed_arguments', modelEffect: 'none', schemaHash: entry.schemaHash,
                        adapterVersion: entry.adapterVersion,
                        sourceRef: `sandbox-agent:bound-adapter:${entry.toolId}@${entry.adapterVersion}` } } : {}) });
            }
            cursor = page.nextCursor ?? undefined;
        } while (cursor);
        return facts;
    }

    private client(configuration: SharedServiceConfiguration, allowReplacement = true): Promise<BrokerMcpClient> {
        if (this.closed) throw new AgentFault('TOOL_SERVICE_UNAVAILABLE', '本工具连接已关闭');
        let pending = this.clients.get(configuration.serviceId);
        if (!pending) {
            pending = Promise.resolve().then(() => this.clientFactory(configuration)).then(async client => {
                if (this.closed) {
                    await client.close();
                    throw new AgentFault('TOOL_SERVICE_UNAVAILABLE', '本工具连接已关闭');
                }
                this.liveClients.add(client);
                void client.whenClosed?.then(() => this.liveClients.delete(client), () => {});
                return client;
            });
            this.clients.set(configuration.serviceId, pending);
            void pending.catch(() => { if (this.clients.get(configuration.serviceId) === pending) this.clients.delete(configuration.serviceId); });
        }
        return pending.then(client => {
            if (client.isAvailable?.() !== false) return client;
            if (!allowReplacement) throw new AgentFault('TOOL_SERVICE_UNAVAILABLE', '共享MCP新连接已失效');
            if (this.clients.get(configuration.serviceId) === pending) this.clients.delete(configuration.serviceId);
            return this.client(configuration, false);
        });
    }

    webResourceClient(): Promise<BrokerMcpClient> {
        const configuration = this.configurations.get('web-fetcher');
        if (!configuration?.enabled) throw new AgentFault('TOOL_SERVICE_UNAVAILABLE', '网页资源服务尚未启用');
        return this.client(configuration);
    }

    private async readDesktopDirectory(): Promise<Map<string, Record<string, unknown>>> {
        const definitions = new Map<string, Record<string, unknown>>();
        const pages = new Set<string>();
        let cursor: string | undefined;
        do {
            const page = await this.desktop!.listTools(cursor);
            if (page.tools.length > 500) throw new AgentFault('TOOL_CAPABILITY_UNVERIFIED', '桌面工具目录超过读取预算。');
            for (const tool of page.tools) {
                if (!Object.hasOwn(aeroDeskFields, tool.name)) continue;
                if (definitions.has(tool.name)) throw new AgentFault('TOOL_CAPABILITY_UNVERIFIED', '桌面工具定义重复。');
                definitions.set(tool.name, tool.inputSchema);
            }
            cursor = page.nextCursor;
            if (cursor && (pages.size >= 7 || pages.has(cursor))) throw new AgentFault('TOOL_CAPABILITY_UNVERIFIED', '桌面工具目录分页未前进或超限。');
            if (cursor) pages.add(cursor);
        } while (cursor);
        return definitions;
    }

    private async desktopSchema(name: string, signal?: AbortSignal): Promise<Record<string, unknown> | undefined> {
        if (signal?.aborted) throw new AgentFault('TOOL_CANCELLED', '桌面工具加载已取消。');
        this.desktopDirectory ??= this.readDesktopDirectory().catch(error => {
            this.desktopDirectory = undefined;
            throw error;
        });
        const definitions = await this.desktopDirectory;
        if (this.closed || signal?.aborted) throw new AgentFault('TOOL_CANCELLED', '桌面工具加载已取消。');
        return definitions.get(name);
    }

    async describe(name: string, signal?: AbortSignal): Promise<{ toolId: string; schemaHash: string; function: ModelFunctionSchema }> {
        try {
            const description = await this.describeSchema(name, signal);
            this.schemaFailures.delete(description.toolId);
            return description;
        } catch (error) {
            const spec = this.specifications.find(entry => name === this.toolId(entry.serviceId, entry.name)
                || name === this.modelName(entry.serviceId, entry.name));
            if (spec && error instanceof AgentFault && !['TOOL_CANCELLED', 'INVALID_PARAMS'].includes(error.code)) {
                this.schemaFailures.set(this.toolId(spec.serviceId, spec.name), { code: error.code, reason: error.message });
            }
            throw error;
        }
    }

    private async describeSchema(name: string, signal?: AbortSignal): Promise<{ toolId: string; schemaHash: string; function: ModelFunctionSchema }> {
        if (this.closed) throw new AgentFault('TOOL_SERVICE_UNAVAILABLE', '本工具连接已关闭');
        const sequential = this.configurations.get('sequential-thinking');
        if (sequential?.enabled && ['sequential-thinking.sequentialthinking', this.modelName('sequential-thinking', 'sequentialthinking')].includes(name)) {
            const cached = this.cache.get(sequential.serviceId, 'sequentialthinking', sequential.revision) ?? this.cache.put(sequential.serviceId, 'sequentialthinking', sequential.revision, localSequentialSchema);
            return { toolId: 'sequential-thinking.sequentialthinking', schemaHash: cached.schemaHash,
                function: { type: 'function', name: this.modelName(sequential.serviceId, 'sequentialthinking'), description: '本地run级步骤管理，零外部模型调用', parameters: cached.schema } };
        }
        const { configuration, spec } = this.resolve(name);
        const ownedResource = this.resourceToolIds.has(this.toolId(spec.serviceId, spec.name));
        let cached = this.cache.get(spec.serviceId, spec.name, configuration.revision);
        if (!cached) {
            const client = spec.serviceId === 'aero-desk' ? undefined : await this.client(configuration);
            let cursor: string | undefined;
            let found: Record<string, unknown> | undefined;
            if (!client) {
                found = await this.desktopSchema(spec.name, signal);
            } else if (ownedResource) {
                found = await this.resourceTools!.nativeSchema(spec.name, client, signal);
            }
            for (let pageNumber = 0; client && !ownedResource && !found && pageNumber < 8; pageNumber++) {
                const page = await client.listTools(cursor, signal);
                if (page.tools.length > 500) throw new AgentFault('TOOL_CAPABILITY_UNVERIFIED', '共享服务目录超过本次接入预算');
                found = page.tools.find(tool => tool.name === spec.name)?.inputSchema;
                if (found || !page.nextCursor) break;
                if (page.nextCursor === cursor) throw new AgentFault('TOOL_CAPABILITY_UNVERIFIED', '共享服务目录分页未前进');
                cursor = page.nextCursor;
            }
            if (!found) throw new AgentFault('TOOL_SERVICE_UNAVAILABLE', '已配置服务尚未提供该白名单工具', { toolId: this.toolId(spec.serviceId, spec.name) });
            const schema = this.toolId(spec.serviceId, spec.name) === sandboxStatusToolId
                ? sandboxStatusModelSchema(found) : structuredClone(found);
            const properties = (schema.properties ?? {}) as Record<string, unknown>;
            const webFields = ownedResource ? this.resourceTools!.allowedArguments(spec.name)
                : spec.serviceId === 'web-fetcher' ? webToolAllowedArguments(spec.name) : undefined;
            if (webFields && !ownedResource) assertWebToolArgumentSchema(spec.name, found);
            const exposed = spec.serviceId === 'aero-desk' ? aeroDeskFields[spec.name] : webFields;
            schema.properties = Object.fromEntries(Object.entries(properties).filter(([key]) =>
                !hiddenArguments.has(key) && (!exposed || exposed.includes(key))));
            schema.required = ((schema.required ?? []) as string[]).filter(key => Object.hasOwn(schema.properties as object, key));
            schema.additionalProperties = false;
            cached = this.cache.put(spec.serviceId, spec.name, configuration.revision, schema);
            this.nativeSchemas.set(this.toolId(spec.serviceId, spec.name), structuredClone(found));
            if (this.nativeSchemas.size > 64) this.nativeSchemas.delete(this.nativeSchemas.keys().next().value!);
        }
        return { toolId: this.toolId(spec.serviceId, spec.name), schemaHash: cached.schemaHash,
            function: { type: 'function', name: this.modelName(spec.serviceId, spec.name), description: spec.summary, parameters: cached.schema } };
    }

    private scopeKey(context: BoundToolContext): string {
        return canonicalJson({ conversationId: context.conversationId, principalId: context.principalId, runId: context.runId,
            rootRunId: context.rootRunId, runEpoch: context.runEpoch, policyRevision: context.policyRevision,
            roots: context.roots.map(pathIdentity).sort(), protectedPaths: (context.protectedPaths ?? []).map(pathIdentity).sort(), retention: context.retention });
    }

    modelPublicationReason(name: string, context: BoundToolContext): string | null {
        if (['sequential-thinking.sequentialthinking', this.modelName('sequential-thinking', 'sequentialthinking')].includes(name)) return null;
        if (!this.desktop && (name.startsWith('aero-desk.') || name.startsWith('mcp_aero_desk__'))) return noDesktopReason;
        const { spec } = this.resolve(name);
        if (spec.serviceId === 'aero-desk') return desktopAccessReason(spec, context);
        return context.retention.mode === 'temporary' && !spec.supportsTemporary
            ? '此工具尚未验证临时会话路由；当前临时会话保持未加载，可由主调用方选择支持的保存方式' : null;
    }

    async load(names: readonly string[], context: BoundToolContext): Promise<LoadedModelTool[]> {
        if (this.closed) throw new AgentFault('TOOL_SERVICE_UNAVAILABLE', '本工具连接已关闭');
        if (!Array.isArray(names) || names.length < 1 || names.length > 32 || names.some(name => typeof name !== 'string' || !name)) {
            throw new AgentFault('INVALID_PARAMS', '共享工具加载需要明确选择1至32个名称');
        }
        if (context.signal.aborted) throw new AgentFault('TOOL_CANCELLED', '工具加载已取消');
        await context.assertCurrent?.();
        const descriptions: LoadedModelTool[] = [];
        for (const name of [...new Set(names)]) {
            if (!['sequential-thinking.sequentialthinking', this.modelName('sequential-thinking', 'sequentialthinking')].includes(name)) {
                const { spec } = this.resolve(name);
                if (spec.serviceId === 'aero-desk') {
                    const refusal = desktopAccessReason(spec, context);
                    if (refusal) throw new AgentFault('TOOL_NOT_ALLOWED', refusal);
                }
                if (context.retention.mode === 'temporary' && !spec.supportsTemporary) {
                    throw new AgentFault('TOOL_CAPABILITY_UNVERIFIED', '该共享工具尚未验证无正文落盘路由，临时会话保持关闭');
                }
            }
            descriptions.push(await this.describe(name, context.signal));
        }
        await context.assertCurrent?.();
        if (context.signal.aborted || this.closed) throw new AgentFault('TOOL_CANCELLED', '工具加载提交前已取消');
        const key = this.scopeKey(context);
        const scope = this.loadedScopes.get(key) ?? { conversationId: context.conversationId, principalId: context.principalId,
            runId: context.runId, rootRunId: context.rootRunId, runEpoch: context.runEpoch, tools: new Map<string, LoadedModelTool>() };
        for (const description of descriptions) scope.tools.set(description.function.name, structuredClone(description));
        this.loadedScopes.set(key, scope);
        return structuredClone(descriptions);
    }

    modelFunctionSchemas(context?: BoundToolContext): ModelFunctionSchema[] {
        if (!context || this.closed) return [];
        return structuredClone([...(this.loadedScopes.get(this.scopeKey(context))?.tools.values() ?? [])].map(entry => entry.function));
    }

    modelSchemaHashes(context: BoundToolContext): Readonly<Record<string, string>> {
        if (this.closed) return Object.freeze({});
        return Object.freeze(Object.fromEntries([...(this.loadedScopes.get(this.scopeKey(context))?.tools.values() ?? [])]
            .map(entry => [entry.function.name, entry.schemaHash])));
    }

    releaseLoadedTools(context: BoundToolContext): void {
        for (const [key, scope] of this.loadedScopes) if (scope.conversationId === context.conversationId && scope.principalId === context.principalId
            && scope.runId === context.runId && scope.rootRunId === context.rootRunId && scope.runEpoch === context.runEpoch) this.loadedScopes.delete(key);
    }

    isIndependentRead(name: string, args: Record<string, unknown>): boolean {
        if (name === sandboxStatusToolId || name === this.modelName('sandbox', sandboxStatusShortName)) {
            return isSandboxStatusRead(args);
        }
        if (['sandbox.smart_search', 'mcp_sandbox__smart_search'].includes(name)) {
            const searches = Array.isArray(args.queries) ? args.queries : [args];
            return (args.mode === undefined || args.mode === 'exact') && !args.taskId && !args.cancel
                && searches.every(query => query && typeof query === 'object'
                    && ((query as Record<string, unknown>).mode === undefined || (query as Record<string, unknown>).mode === 'exact'));
        }
        return ['exa.web_search_exa', 'exa.web_fetch_exa', 'mcp_exa__web_search_exa', 'mcp_exa__web_fetch_exa'].includes(name);
    }

    async execute(name: string, args: unknown, context: BoundToolContext): Promise<unknown> {
        if (this.closed) throw new AgentFault('TOOL_SERVICE_UNAVAILABLE', '本工具连接已关闭');
        assertModelArguments(args);
        const descriptor = await this.describe(name, context.signal);
        if (!context.toolSchemaHash || context.toolSchemaHash !== descriptor.schemaHash) throw new AgentFault('TOOL_SCHEMA_STALE', '工具执行需要最终模型请求固定的schemaHash，请刷新定义后用于下一请求');
        validateToolArguments(args, descriptor.function.parameters);
        if (descriptor.toolId === 'sequential-thinking.sequentialthinking') return this.sequential.execute(args as Record<string, unknown>, context);
        const { configuration, spec } = this.resolve(name);
        if (context.retention.mode === 'temporary' && !spec.supportsTemporary) throw new AgentFault('TOOL_CAPABILITY_UNVERIFIED', '该共享工具尚未验证无正文落盘路由，临时会话保持关闭');
        if (spec.serviceId === 'aero-desk') {
            const refusal = desktopAccessReason(spec, context);
            if (refusal) throw new AgentFault('TOOL_NOT_ALLOWED', refusal);
        }
        const raw = spec.bind(args as Record<string, unknown>, context);
        if (typeof raw.url === 'string' && raw.url.startsWith('file:')) await assertReadablePath(fileURLToPath(raw.url), context);
        if (this.resourceToolIds.has(descriptor.toolId)) {
            await context.assertCurrent?.();
            if (context.signal.aborted) throw new AgentFault('TOOL_CANCELLED', '网页资源开始前已取消');
            try {
                return requireSuccessfulMcpResult(
                    await this.resourceTools!.execute(spec.name, raw, context, await this.client(configuration)),
                    { serviceId: spec.serviceId, toolName: spec.name, toolId: descriptor.toolId, effects: spec.effects },
                );
            }
            catch (error) {
                if (error instanceof AgentFault) throw error;
                throw new AgentFault('TOOL_RESULT_UNKNOWN', '网页资源调用未获得可确认结果，保留原请求并先核状态', { toolId: descriptor.toolId }, true);
            }
        }
        const nativeSchema = this.nativeSchemas.get(descriptor.toolId);
        if (!nativeSchema) throw new AgentFault('TOOL_SCHEMA_STALE', '共享工具原生schema已淘汰，请重新描述');
        if (spec.serviceId === 'web-fetcher') assertWebToolArgumentSchema(spec.name, nativeSchema);
        const known = (nativeSchema.properties ?? {}) as Record<string, unknown>;
        const bound = Object.fromEntries(Object.entries(raw).filter(([key]) => Object.hasOwn(known, key)));
        validateToolArguments(bound, nativeSchema);
        await context.assertCurrent?.();
        if (context.signal.aborted) throw new AgentFault('TOOL_CANCELLED', '共享工具开始前已取消');
        if (spec.serviceId === 'aero-desk') {
            const scope = this.loadedScopes.get(this.scopeKey(context));
            if (!scope || scope.tools.get(descriptor.function.name)?.schemaHash !== context.toolSchemaHash) {
                throw new AgentFault('TOOL_SCHEMA_STALE', '桌面工具需由当前执行加载，请勿沿用其它会话或旧轮的定义。');
            }
            scope.desktop ??= new DesktopRun();
            return scope.desktop.call(this.desktop!, spec.name, bound, context);
        }
        const meta = { serviceId: spec.serviceId, toolName: spec.name, toolId: descriptor.toolId, effects: spec.effects };
        try {
            const result = await (await this.client(configuration)).invoke(spec.name, bound, context.signal);
            return requireSuccessfulMcpResult(result, meta, context.signal.aborted ? undefined : bound);
        }
        catch (error) {
            if (error instanceof AgentFault) throw error;
            if (!context.signal.aborted && isStatelessMcpRead(meta, bound)) {
                const evidence = inspectMcpOutcome(error);
                if (evidence.timeout && !evidence.unknown && !evidence.pending) {
                    const failure = readTimeoutFailure(meta);
                    throw new AgentFault(failure.code, failure.message, failure.details, failure.mayHaveStarted, failure.retryable);
                }
            }
            throw new AgentFault('TOOL_RESULT_UNKNOWN', '共享工具调用未获得可确认结果，保留原动作并先核状态', { toolId: descriptor.toolId }, true);
        }
    }

    releaseLocalRun(conversationId: string, runId: string): void { this.sequential.release(conversationId, runId); }

    async releaseResourceLeases(context: BoundToolContext): Promise<void> {
        try { await this.desktop?.release(context); }
        finally { await this.resourceTools?.release?.(context); }
    }

    async confirmDesktopReleased(context: BoundToolContext): Promise<void> {
        await this.desktop?.release(context);
    }

    async prepareTemporaryConversationClose(owner: ResourceConversationOwner): Promise<void> {
        await this.desktop?.forget(owner);
        await this.resourceTools?.prepareTemporaryConversationClose?.(owner);
    }

    async forgetTemporaryConversation(owner: ResourceConversationOwner): Promise<void> {
        await this.resourceTools?.forgetTemporaryConversation?.(owner);
    }

    async close(): Promise<void> {
        this.closed = true;
        this.desktopDirectory = undefined;
        let leaseFailed = false;
        let leaseError: unknown;
        try { await this.desktop?.close(); } catch (error) { leaseFailed = true; leaseError = error; }
        try { await this.resourceTools?.close?.(); } catch (error) { leaseFailed = true; leaseError = error; }
        this.sequential.clear();
        this.loadedScopes.clear();
        this.cache.clear();
        this.nativeSchemas.clear();
        this.schemaFailures.clear();
        const pendingClients = [...this.clients.values()];
        const clients = new Set(this.liveClients);
        this.clients.clear();
        await Promise.all(pendingClients.map(async pending => { try { clients.add(await pending); } catch {} }));
        await Promise.all([...clients].map(async client => { try { await client.close(); } catch {} }));
        this.liveClients.clear();
        if (leaseFailed) throw leaseError;
    }
}
