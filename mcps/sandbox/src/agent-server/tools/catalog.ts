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
import { aeroDeskFields, aeroDeskSpecs, desktopAccessReason, desktopApprovalRequired, DesktopRun, noDesktopReason } from './adapters/aerodesk.js';
import type { AeroDeskPort } from './adapters/aerodesk.js';
import { LocalSequentialThinking } from './adapters/sequential.js';
import { inspectMcpOutcome, isStatelessMcpRead, readTimeoutFailure } from './remote-outcome.js';
import type { McpToolIdentity } from './remote-outcome.js';
import type { SharedServiceId, SharedToolSpec } from './adapters/types.js';
import type { BoundToolContext, ModelFunctionSchema, ToolCatalogEntry } from './types.js';
import type { ChildToolCatalogFact, ChildToolSelectionInput } from '../delegation/tool-policy.js';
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
    'PATH_OUTSIDE_ROOT', 'UNSUPPORTED',
]);
const SANDBOX_ADMISSION_CODES = new Set(['ADMISSION_TIMEOUT', 'ADMISSION_ABORTED', 'ADMISSION_QUEUE_FULL',
    'RESERVATION_EXCEEDS_ADMISSION_LIMIT', 'RESERVATION_EXCEEDS_HARD_LIMIT']);
const STARTED_FAILURE_CODES = new Set(['EXECUTION_TIMEOUT', 'COMMUNICATION_TIMEOUT',
    'BROKER_BACKEND_TIMEOUT', 'CALLER_DEADLINE_EXCEEDED']);
const UNKNOWN_TEXT_PATTERN = /(?:\b(?:timed?\s*out|timeout|ETIMEDOUT|ECONNRESET|EPIPE|socket\s+hang\s+up|execution_timeout|communication_timeout|cleanup\s+unconfirmed|outcome_unknown)\b|超时|连接已断开|连接中断|远端断开|状态未确认|清理未确认|结果未确认)/i;
const MAX_MCP_ERROR_CONTENT_CHARS = 32 * 1024;
const MAX_MCP_ERROR_SUMMARY_CHARS = 500;

function plainRecord(value: unknown): Record<string, unknown> | undefined {
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function recordDeclaresUnknownOutcome(record: Record<string, unknown> | undefined): boolean {
    if (!record) return false;
    if (record.mayHaveStarted === true || record.commandStarted === true) return true;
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
        .filter((code): code is string => typeof code === 'string' && code.trim().length > 0);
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
    const outcomeRecords = [structuredError, structured, plainRecord(structuredError?.details), envelopeError, plainRecord(envelopeError?.details), envelope];
    const remoteCodes = [structuredError?.code, structuredError?.errorType, structuredError?.type, structured?.code, structured?.errorType]
        .filter((code): code is string => typeof code === 'string');
    const rawRemoteCode = remoteCodes[0];
    const remoteErrorCode = rawRemoteCode && /^[A-Za-z0-9_.-]{1,80}$/.test(rawRemoteCode) ? rawRemoteCode : undefined;
    const admissionCode = meta.serviceId === 'sandbox' ? remoteCodes.map(code => code.toUpperCase()).find(code => SANDBOX_ADMISSION_CODES.has(code)) : undefined;
    const sandboxAdmission = admissionCode !== undefined;
    const firstContent = Array.isArray(envelope.content) ? plainRecord(envelope.content[0]) : undefined;
    const legacyStatusError = meta.toolId === sandboxStatusToolId && firstContent?.type === 'text'
        && typeof firstContent.text === 'string' && firstContent.text.startsWith('❌ 异常:');
    const isTopLevelError = envelope.isError === true || legacyStatusError;
    const hasStructuredError = structured?.ok === false || Boolean(structured?.error) || Boolean(envelopeError);
    const declared = inspectMcpOutcome([envelope, structured], { traverse: false });
    if (!isTopLevelError && !hasStructuredError && !sandboxAdmission && !declared.unknown && !declared.timeout && envelope.mayHaveStarted !== true) {
        return null;
    }
    const evidence = inspectMcpOutcome(envelope, { readErrorText: true });
    const admissionRecord = [structuredError, structured].find(record => record?.commandStarted === false && record.mayHaveStarted === false);
    const admissionNotStarted = sandboxAdmission && !!admissionRecord && !evidence.unknown && !evidence.pending
        && !outcomeRecords.some(record => [record?.code, record?.errorCode, record?.errorType, record?.type]
            .some(code => typeof code === 'string' && STARTED_FAILURE_CODES.has(code.toUpperCase())));
    if (!sandboxAdmission && boundReadArgs && isStatelessMcpRead(meta, boundReadArgs)
        && evidence.timeout && !evidence.unknown && !evidence.pending) {
        return readTimeoutFailure(meta);
    }
    const content = sanitizeMcpErrorContent(envelope.content);
    let unknownMarked = evidence.unknown || evidence.timeout && (evidence.pending || !explicitNotStarted)
        || hasRemoteUnknownOutcome(envelope, structured, content);
    const hasSideEffects = Array.isArray(meta.effects) && meta.effects.some(effect =>
        ['write', 'process', 'external', 'delete', 'configuration', 'network_write', 'destructive'].includes(effect));
    if (sandboxAdmission) {
        unknownMarked = !admissionNotStarted;
    } else if (!unknownMarked && hasSideEffects && !explicitNotStarted) {
        const isPreExecRejection = Boolean(remoteErrorCode && DETERMINISTIC_PRE_EXEC_CODES.has(remoteErrorCode.toUpperCase()));
        if (!isPreExecRejection) {
            unknownMarked = true;
        }
    }
    const delay = admissionRecord?.retryAfterMs;
    const retryable = !unknownMarked && (sandboxAdmission
        ? ['ADMISSION_TIMEOUT', 'ADMISSION_QUEUE_FULL'].includes(admissionCode)
            && typeof delay === 'number' && Number.isFinite(delay) && delay > 0
        : structuredError?.retryable === true || structured?.retryable === true);
    const summary = extractMcpErrorSummary(content, structured);
    const message = unknownMarked
        ? (summary ? `共享MCP返回未确认执行态的远端错误，保留原动作先核状态：${summary}` : '共享MCP返回未确认执行态的远端错误，保留原动作先核状态')
        : admissionNotStarted ? (summary ? `Sandbox 未启动命令：${summary}` : 'Sandbox 在启动命令前拒绝了接纳，请查看接纳原因和建议等待时间')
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

    private childSchemaCandidate(entry: ToolCatalogEntry): boolean {
        return entry.serviceId === 'sequential-thinking' || entry.serviceId === 'exa' || entry.toolId === sandboxStatusToolId
            || entry.toolId === 'sandbox.smart_search' || entry.serviceId === 'web-fetcher'
                && (this.resourceToolIds.has(entry.toolId) || Boolean(webToolNoModelArgumentFact(entry.toolId.slice('web-fetcher.'.length))));
    }

    childToolFacts(): ChildToolCatalogFact[];
    childToolFacts(input: Readonly<ChildToolSelectionInput>): Promise<ChildToolCatalogFact[]>;
    childToolFacts(input?: Readonly<ChildToolSelectionInput>): ChildToolCatalogFact[] | Promise<ChildToolCatalogFact[]> {
        return input ? this.verifyChildToolFacts(input) : this.currentChildToolFacts();
    }

    private async verifyChildToolFacts(input: Readonly<ChildToolSelectionInput>): Promise<ChildToolCatalogFact[]> {
        const selected = new Set(input.parentTools ?? []);
        const forced = new Set(input.parentApprovalRequiredTools ?? []);
        const lookupDeadline = AbortSignal.timeout(5000);
        const signal = input.signal ? AbortSignal.any([input.signal, lookupDeadline]) : lookupDeadline;
        let endLookup!: () => void;
        const stopped = new Promise<void>(resolve => { endLookup = resolve; });
        signal.addEventListener('abort', endLookup, { once: true });
        try {
            let cursor: string | undefined;
            do {
                const page = this.list({ cursor, limit: 100 });
                for (const entry of page.entries) {
                    if (input.signal?.aborted || this.closed) throw new AgentFault('TOOL_CANCELLED', '父任务已取消，停止核对子任务工具');
                    if (signal.aborted) return this.currentChildToolFacts();
                    if ((!selected.has(entry.toolId) && !selected.has(entry.name)) || forced.has(entry.toolId) || forced.has(entry.name)
                        || !this.childSchemaCandidate(entry) || entry.availability === 'available') continue;
                    if (input.childRetentionMode === 'temporary' && entry.serviceId !== 'sequential-thinking'
                        && !this.resolve(entry.toolId).spec.supportsTemporary) continue;
                    try { await Promise.race([this.describe(entry.toolId, signal), stopped]); }
                    catch (error) {
                        if (input.signal?.aborted || this.closed) throw new AgentFault('TOOL_CANCELLED', '父任务已取消，停止核对子任务工具');
                        if (error instanceof AgentFault && error.code === 'POLICY_CHANGED') throw error;
                    }
                }
                cursor = page.nextCursor ?? undefined;
            } while (cursor);
            if (input.signal?.aborted || this.closed) throw new AgentFault('TOOL_CANCELLED', '核对子任务工具时原任务已停止');
            return this.currentChildToolFacts();
        } finally { signal.removeEventListener('abort', endLookup); }
    }

    private currentChildToolFacts(): ChildToolCatalogFact[] {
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
                const classified = this.childSchemaCandidate(entry)
                    && (entry.toolId !== 'sandbox.smart_search' || Boolean(native && Object.hasOwn(native, 'mode')));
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
        if (signal?.aborted) throw new AgentFault('TOOL_CANCELLED', '工具定义读取已取消');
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
            if (signal?.aborted || this.closed) throw new AgentFault('TOOL_CANCELLED', '工具定义读取已取消');
            let cursor: string | undefined;
            let found: Record<string, unknown> | undefined;
            if (!client) {
                found = await this.desktopSchema(spec.name, signal);
            } else if (ownedResource) {
                found = await this.resourceTools!.nativeSchema(spec.name, client, signal);
            }
            for (let pageNumber = 0; client && !ownedResource && !found && pageNumber < 8; pageNumber++) {
                const page = await client.listTools(cursor, signal);
                if (signal?.aborted || this.closed) throw new AgentFault('TOOL_CANCELLED', '工具定义读取已取消');
                if (page.tools.length > 500) throw new AgentFault('TOOL_CAPABILITY_UNVERIFIED', '共享服务目录超过本次接入预算');
                found = page.tools.find(tool => tool.name === spec.name)?.inputSchema;
                if (found || !page.nextCursor) break;
                if (page.nextCursor === cursor) throw new AgentFault('TOOL_CAPABILITY_UNVERIFIED', '共享服务目录分页未前进');
                cursor = page.nextCursor;
            }
            if (signal?.aborted || this.closed) throw new AgentFault('TOOL_CANCELLED', '工具定义读取已取消');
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
            roots: context.roots.map(pathIdentity).sort(),
            protectedPaths: [...new Set((context.protectedPaths ?? []).map(pathIdentity))].sort(), retention: context.retention });
    }

    private ensureScope(context: BoundToolContext) {
        const key = this.scopeKey(context);
        const existing = this.loadedScopes.get(key);
        if (existing) return existing;
        const scope = { conversationId: context.conversationId, principalId: context.principalId,
            runId: context.runId, rootRunId: context.rootRunId, runEpoch: context.runEpoch, tools: new Map<string, LoadedModelTool>() };
        this.loadedScopes.set(key, scope);
        return this.loadedScopes.get(key)!;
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
        return this.loadBatch(names, context);
    }

    async loadAvailable(names: readonly string[], context: BoundToolContext): Promise<{ loaded: LoadedModelTool[]; unavailable: ReadonlyMap<string, string> }> {
        const unavailable = new Map<string, string>();
        const loaded = await this.loadBatch(names, context, unavailable);
        return { loaded, unavailable };
    }

    private async loadBatch(names: readonly string[], context: BoundToolContext, unavailable?: Map<string, string>): Promise<LoadedModelTool[]> {
        if (this.closed) throw new AgentFault('TOOL_SERVICE_UNAVAILABLE', '本工具连接已关闭');
        if (!Array.isArray(names) || names.length < 1 || names.length > 32 || names.some(name => typeof name !== 'string' || !name)) {
            throw new AgentFault('INVALID_PARAMS', '共享工具加载需要明确选择1至32个名称');
        }
        if (context.signal.aborted) throw new AgentFault('TOOL_CANCELLED', '工具加载已取消');
        await context.assertCurrent?.();
        const descriptions: LoadedModelTool[] = [];
        for (const name of [...new Set(names)]) {
            await context.assertCurrent?.();
            if (context.signal.aborted || this.closed) throw new AgentFault('TOOL_CANCELLED', '工具加载已取消');
            try {
                const reason = this.modelPublicationReason(name, context);
                if (reason) {
                    const desktop = name.startsWith('aero-desk.') || name.startsWith('mcp_aero_desk__');
                    throw new AgentFault(desktop ? 'TOOL_NOT_ALLOWED' : 'TOOL_CAPABILITY_UNVERIFIED', reason);
                }
                descriptions.push(await this.describe(name, context.signal));
            } catch (error) {
                if (!unavailable || context.signal.aborted || this.closed
                    || error instanceof AgentFault && ['TOOL_CANCELLED', 'POLICY_CHANGED'].includes(error.code)) throw error;
                unavailable.set(name, error instanceof AgentFault ? error.message : '暂时取不到该共享工具的参数定义');
            }
        }
        await context.assertCurrent?.();
        if (context.signal.aborted || this.closed) throw new AgentFault('TOOL_CANCELLED', '工具加载提交前已取消');
        if (!descriptions.length) return [];
        const scope = this.ensureScope(context);
        for (const description of descriptions) scope.tools.set(description.function.name, structuredClone(description));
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

    async execute(name: string, args: unknown, context: BoundToolContext, consumeDesktopApproval?: () => Promise<void>): Promise<unknown> {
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
            const forced = desktopApprovalRequired(spec, context);
            const pending = forced && !!context.pendingExecution && !!context.approvalId && !!consumeDesktopApproval;
            const published = this.loadedScopes.get(this.scopeKey(context))?.tools.get(descriptor.function.name);
            if (!pending && published?.schemaHash !== context.toolSchemaHash) {
                throw new AgentFault('TOOL_SCHEMA_STALE', '桌面工具需由当前执行加载，请勿沿用其它会话或旧轮的定义。');
            }
            if (this.closed) throw new AgentFault('TOOL_CANCELLED', '桌面工具已关闭。');
            const scope = this.ensureScope(context);
            scope.desktop ??= new DesktopRun();
            if (forced) {
                scope.desktop.assertAllowed(spec.name, bound, context);
                if (!pending) throw new AgentFault('APPROVAL_REQUIRED', '本次任务要求可信调用方批准这次桌面操作。');
                await consumeDesktopApproval!();
                await context.assertCurrent?.();
                if (this.closed || context.signal.aborted) throw new AgentFault('TOOL_CANCELLED', '桌面操作发出前已取消。');
            }
            return scope.desktop.call(this.desktop!, spec.name, bound, { ...context, approvalId: undefined, pendingExecution: undefined });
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
