import { AgentFault } from '../../protocol.js';
import { assertNotProtected, isWithin } from '../../security/policy.js';
import { requireSupportedSchema, validateToolArguments } from '../schema-cache.js';
import type { SharedToolSpec } from './types.js';
import { ownerArguments, requireExact } from './types.js';

export const sandboxStatusToolId = 'sandbox.sandbox_status';
export const sandboxStatusShortName = 'sandbox_status';
const statusReadActions = ['overview', 'envs'] as const;

export function isSandboxStatusRead(args: Record<string, unknown>): boolean {
    return Object.keys(args).every(key => key === 'action')
        && (args.action === undefined || statusReadActions.some(action => action === args.action));
}

export function sandboxStatusModelSchema(nativeSchema: Record<string, unknown>): Record<string, unknown> {
    const properties = nativeSchema.properties;
    if (nativeSchema.type !== 'object' || !properties || typeof properties !== 'object'
        || Array.isArray(properties) || !Object.hasOwn(properties, 'action')) {
        throw new AgentFault('TOOL_CAPABILITY_UNVERIFIED', '状态服务没有可核对的action参数，保持关闭');
    }
    requireSupportedSchema(nativeSchema);
    try {
        for (const action of statusReadActions) validateToolArguments({ action }, nativeSchema);
    } catch (error) {
        if (!(error instanceof AgentFault) || error.code !== 'INVALID_PARAMS') throw error;
        throw new AgentFault('TOOL_CAPABILITY_UNVERIFIED', '状态服务未提供已验证的overview和envs读取动作，保持关闭');
    }
    return { type: 'object', additionalProperties: false, properties: {
        action: { type: 'string', enum: [...statusReadActions], description: 'overview查看资源概况（默认），envs列出语言环境' },
    } };
}

export const sandboxToolSpecs: SharedToolSpec[] = [
    { serviceId: 'sandbox', name: 'smart_search', summary: '只读exact代码搜索', effects: ['read'], supportsTemporary: false,
        bind(args, context) {
            requireExact(args);
            const searches = Array.isArray(args.queries) ? args.queries : [args];
            for (const entry of searches) {
                if (!entry || typeof entry !== 'object') throw new AgentFault('INVALID_PARAMS', '搜索参数无效');
                const query = entry as Record<string, unknown>;
                requireExact(query);
                const searchPath = query.searchPath ?? args.searchPath;
                if (typeof searchPath !== 'string') throw new AgentFault('INVALID_PARAMS', '代码搜索需要明确的绝对搜索根');
                assertNotProtected(searchPath, context);
                if ((context.protectedPaths ?? []).some(protectedPath => isWithin(protectedPath, searchPath))) throw new AgentFault('TOOL_NOT_ALLOWED', '该搜索根包含核心保留路径，请缩小搜索范围');
            }
            return { ...args, mode: 'exact', background: false, ...ownerArguments(context),
                ...(Array.isArray(args.queries) ? { queries: args.queries.map(query => ({ ...(query as object), mode: 'exact' })) } : {}) };
        } },
    { serviceId: 'sandbox', name: sandboxStatusShortName, summary: '只读Sandbox环境与资源概况；仅overview和envs', effects: ['read'], supportsTemporary: true,
        bind(args) {
            if (!isSandboxStatusRead(args)) throw new AgentFault('TOOL_NOT_ALLOWED', '状态入口只开放overview和envs读取，不接受维护参数');
            return { action: args.action ?? 'overview' };
        } },
];
