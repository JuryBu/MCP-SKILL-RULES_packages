import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js';
import { isSandboxStatusRead, sandboxStatusToolId } from './adapters/sandbox.js';

export interface McpToolIdentity {
    serviceId: string;
    toolName: string;
    toolId: string;
    effects?: readonly string[];
}

const readTimeoutCode = 'TOOL_READ_TIMEOUT';
const readTimeoutSource = 'mcp_read_timeout';
const exactSearchFields = new Set(['query', 'searchPath', 'mode', 'includes', 'excludes', 'maxResults',
    'caseSensitive', 'isRegex', 'matchPerLine', 'context']);
const timeoutCodes = new Set(['TIMEOUT', 'ETIMEDOUT', 'REQUEST_TIMEOUT', 'DEADLINE_EXCEEDED', 'GATEWAY_TIMEOUT',
    'EXECUTION_TIMEOUT', 'COMMUNICATION_TIMEOUT', 'BROKER_BACKEND_TIMEOUT', 'CALLER_DEADLINE_EXCEEDED',
    'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'HTTP_504']);
const operationStateFields = ['resultStatus', 'resultState', 'effectState', 'executionState', 'writeState', 'cleanupState',
    'resourceState', 'leaseState', 'lifecycleState', 'chargeState', 'costState', 'feeState', 'billingState', 'paymentState', 'acceptance'];
const outcomeFields = ['outcome', 'status', 'state', ...operationStateFields];
const unknownState = /^(?:unknown|outcome_unknown|unconfirmed|unresolved|interrupted)$/i;
const pendingState = /^(?:pending|running|in_flight|allocating|releasing)$/i;
const unknownText = /\b(?:outcome[_ ]unknown|(?:status|outcome|result|effect|execution|cleanup|lifecycle|resource|write|charge|cost|fee|billing|payment)(?:(?:State|Status)?["']?\s*:\s*["']?| (?:is )?)(?:unknown|unconfirmed|unresolved|pending))\b|(?:结果|状态|清理|写入|资源|生命周期|费用|扣费)(?:仍|尚)?(?:未知|未确认|未查回|待核对)/i;
const timeoutText = /\b(?:timed?\s*out|timeout|ETIMEDOUT)\b|超时/i;

function record(value: unknown): Record<string, unknown> | undefined {
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

export function isStatelessMcpRead(meta: McpToolIdentity, args: Record<string, unknown>): boolean {
    if (meta.serviceId !== 'sandbox' || meta.effects?.length !== 1 || meta.effects[0] !== 'read') return false;
    if (meta.toolId === sandboxStatusToolId) return isSandboxStatusRead(args);
    if (meta.toolId !== 'sandbox.smart_search' || args.mode !== 'exact' || args.background !== false) return false;
    if (Object.keys(args).some(key => !exactSearchFields.has(key) && !['background', 'queries', 'ownerId'].includes(key))) return false;
    return args.queries === undefined || Array.isArray(args.queries) && args.queries.every(query => {
        const item = record(query);
        return item?.mode === 'exact' && Object.keys(item).every(key => exactSearchFields.has(key));
    });
}

export function inspectMcpOutcome(value: unknown, { readErrorText = false, traverse = true } = {}): {
    timeout: boolean; unknown: boolean; pending: boolean;
} {
    const evidence = { timeout: false, unknown: false, pending: false };
    const remaining = [value];
    const seen = new Set<object>();
    let inspected = 0;
    while (remaining.length) {
        if (++inspected > 256) return { ...evidence, pending: true };
        const candidate = remaining.pop();
        if (Array.isArray(candidate)) {
            if (candidate.length > 64) evidence.pending = true;
            remaining.push(...candidate.slice(0, 64));
            continue;
        }
        const item = record(candidate);
        if (!item || seen.has(item)) continue;
        seen.add(item);
        const codes = [item.code, item.errorCode, item.errorType, item.type];
        if ((candidate instanceof McpError || readErrorText) && item.code === ErrorCode.RequestTimeout
            || candidate instanceof DOMException && candidate.name === 'TimeoutError'
            || (candidate instanceof Error || readErrorText) && item.code === 504
            || codes.some(code => typeof code === 'string' && timeoutCodes.has(code.toUpperCase()))
            || item.timedOut === true || item.timeout === true || item.status === 'timeout') evidence.timeout = true;
        if (item.remoteOutcomeUnknown === true || item.outcomeUnknown === true || item.resultUnknown === true
            || ['pendingWrite', 'pendingCharge', 'cleanupUnconfirmed'].some(field => item[field] === true || record(item[field]))
            || outcomeFields.some(field => typeof item[field] === 'string' && unknownState.test(item[field] as string))
            || operationStateFields.some(field => typeof item[field] === 'string' && pendingState.test(item[field] as string))
            || codes.some(code => typeof code === 'string' && /unknown|unconfirmed|unresolved|interrupted/i.test(code))) evidence.unknown = true;
        if (['mayHaveStarted', 'commandStarted', 'mayHaveWritten', 'mayHaveCharged', 'cleanupUnconfirmed'].some(field => item[field] === true)
            || ['taskId', 'resourceId', 'sessionId', 'reservationId', 'artifactId', 'ownedResource', 'pendingWrite', 'pendingCharge']
                .some(field => item[field] != null && item[field] !== false && item[field] !== '')
            || outcomeFields.some(field => typeof item[field] === 'string' && pendingState.test(item[field] as string))) evidence.pending = true;
        for (const message of [item.message, item.type === 'text' ? item.text : undefined]) {
            if (typeof message !== 'string') continue;
            if (unknownText.test(message)) evidence.unknown = true;
            if (readErrorText && timeoutText.test(message)) evidence.timeout = true;
        }
        if (traverse) {
            for (const child of Object.values(item)) if (child !== null && typeof child === 'object') remaining.push(child);
            if (candidate instanceof Error && candidate.cause !== undefined) remaining.push(candidate.cause);
        }
    }
    return evidence;
}

export function readTimeoutFailure(meta: McpToolIdentity) {
    return { code: readTimeoutCode, message: '共享MCP只读查询超时，未取得结果，远端是否执行尚不明确。请换用其他获准的查询或资料；没有自动重试。',
        details: { source: readTimeoutSource, serviceId: meta.serviceId, toolName: meta.toolName, toolId: meta.toolId },
        mayHaveStarted: true, retryable: false } as const;
}

export function requiresToolOutcomeReconciliation(error?: { code?: unknown; mayHaveStarted?: unknown; details?: unknown } | null): boolean {
    return error?.mayHaveStarted === true && !(error.code === readTimeoutCode
        && record(error.details)?.source === readTimeoutSource);
}
