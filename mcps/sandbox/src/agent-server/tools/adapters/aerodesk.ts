import { AgentFault } from '../../protocol.js';
import type { BoundToolContext } from '../types.js';
import type { AeroDeskSessions } from '../aerodesk-client.js';
import type { SharedToolSpec } from './types.js';

export type AeroDeskPort = Pick<AeroDeskSessions, 'listTools' | 'invoke' | 'release' | 'forget' | 'close'>;

export class UnknownDesktopReceipt extends AgentFault {
    constructor(details: Record<string, unknown>, readonly response: Record<string, unknown>) {
        super('TOOL_RESULT_UNKNOWN', '桌面操作结果未知，保留原始回执，请按原操作号核对，不要重发。', details, true);
    }
}

const receiptHint = '每次新动作使用唯一 operation_id。submitted/unverified 表示已提交，先看返回画面或查原单，不能重新点击。';
export const noDesktopReason = '本机未安装 AeroDesk，其他工具仍可使用。';
const desktopStoppedHint = '本轮不再请求桌面操作。可以用 desktop_status 查询状态或用 desktop_control(action="release") 交还控制权。其他后台工作和汇报照常继续。';

export const aeroDeskFields: Readonly<Record<string, readonly string[]>> = {
    desktop_status: ['operation_id'],
    desktop_windows: ['include_tray', 'query', 'mode'],
    desktop_observe: ['view', 'detail', 'window_id', 'region', 'mode', 'max_edge', 'copy_to_clipboard'],
    desktop_zoom: ['snapshot_id', 'region', 'detail', 'copy_to_clipboard'],
    desktop_launch_app: ['app', 'document', 'mode', 'operation_id', 'post_observe', 'reuse_existing', 'timeout_ms'],
    desktop_act_batch: ['mode', 'operation_id', 'steps', 'post_observe'],
    desktop_control: ['action'],
    desktop_skill: ['action', 'app', 'title', 'note', 'skill', 'skill_id', 'success'],
};

function desktop(name: string, summary: string, effects: SharedToolSpec['effects']): SharedToolSpec {
    return { serviceId: 'aero-desk', name, summary, effects, supportsTemporary: true,
        bind(args, context) {
            if (name === 'desktop_skill' && context.retention.mode === 'temporary'
                && !['list', 'get'].includes(String(args.action))) {
                throw new AgentFault('TOOL_NOT_ALLOWED', '临时对话只可查看桌面技能，不保存、标记或回滚技能。');
            }
            return ['desktop_windows', 'desktop_observe', 'desktop_launch_app', 'desktop_act_batch'].includes(name)
                ? { ...args, caller_label: 'SandboxAgent' } : { ...args };
        } };
}

export const aeroDeskSpecs = [
    desktop('desktop_status', '查询桌面控制归属或原 operation_id 的状态，不获取控制权。', ['read']),
    desktop('desktop_windows', '按名称查找窗口和托盘图标，使用当前会话的窗口标识。', ['read']),
    desktop('desktop_observe', '观察指定窗口。view=both 兼取截图和控件引用。仅在获准复制时用 copy_to_clipboard。', ['read', 'external']),
    desktop('desktop_zoom', '按原截图像素裁剪局部。复制到剪贴板用最新 snapshot_id 和 copy_to_clipboard=true。', ['read', 'external']),
    desktop('desktop_act_batch', '对当前窗口执行获准操作，建议 post_observe=both 核实结果。' + receiptHint, ['external']),
    desktop('desktop_launch_app', '启动或唤醒指定应用。' + receiptHint, ['process', 'external']),
    desktop('desktop_control', '完成时用 release 交回桌面。用户点「暂不」或接管后，本轮停止桌面操作，其他后台工作和汇报继续。', ['external']),
    desktop('desktop_skill', '管理桌面操作经验，临时对话限 list/get。', ['configuration', 'external']),
];

export function isAeroDeskToolName(name: string): boolean {
    return aeroDeskSpecs.some(spec => name === 'aero-desk.' + spec.name || name === 'mcp_aero_desk__' + spec.name);
}

export function desktopApprovalRequired(spec: SharedToolSpec, context: BoundToolContext): boolean {
    return context.approvalRequiredTools?.some(name => name === 'aero-desk.' + spec.name || name === 'mcp_aero_desk__' + spec.name) === true;
}

export function desktopAccessReason(spec: SharedToolSpec, context: BoundToolContext): string | null {
    if (context.runId !== context.rootRunId) return '桌面工具不能转交给子任务。';
    const names = ['aero-desk.' + spec.name, 'mcp_aero_desk__' + spec.name];
    if (!names.some(name => context.modelToolNames?.includes(name))) {
        return '请主调用方在 options.tools 明确选中本次获准的桌面工具：' + names[0] + '。';
    }
    return null;
}

function object(value: unknown): Record<string, unknown> | undefined {
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

export function isDesktopDeclined(value: unknown): boolean {
    const reply = object(value);
    return reply?.isError !== true && object(reply?.structuredContent)?.code === 'user_declined';
}

export class DesktopRun {
    private stopped = false;
    private released = false;
    private active = false;
    private readonly submitted = new Set<string>();

    assertAllowed(name: string, args: Record<string, unknown>, context: BoundToolContext): void {
        if (this.active) throw new AgentFault('TOOL_SERVICE_BUSY', '请先核实同一轮在途的桌面操作。');
        const release = name === 'desktop_control' && args.action === 'release';
        if (name !== 'desktop_status' && (this.released || (this.stopped || context.desktopDeclined) && !release)) {
            throw new AgentFault('TOOL_NOT_ALLOWED', this.released
                ? '本轮已交还桌面，只能查询桌面状态，其他后台工作和汇报可以继续。' : desktopStoppedHint);
        }
    }

    async call(port: AeroDeskPort, name: string, args: Record<string, unknown>, context: BoundToolContext): Promise<unknown> {
        this.assertAllowed(name, args, context);
        this.active = true;
        try { return await this.dispatch(port, name, args, context); }
        finally { this.active = false; }
    }

    private async dispatch(port: AeroDeskPort, name: string, args: Record<string, unknown>, context: BoundToolContext): Promise<unknown> {
        const release = name === 'desktop_control' && args.action === 'release';
        const operationId = typeof args.operation_id === 'string' ? args.operation_id : undefined;
        const action = name === 'desktop_act_batch' || name === 'desktop_launch_app';
        if (action && !operationId?.trim()) throw new AgentFault('INVALID_PARAMS', '桌面动作需要非空 operation_id。');
        if (action && operationId) {
            if (this.submitted.has(operationId)) {
                throw new AgentFault('TOOL_DUPLICATE_OPERATION', '没有重复提交，请用 desktop_status 查原 operation_id。', { operation_id: operationId });
            }
            this.submitted.add(operationId);
        }
        const receipt = { toolId: 'aero-desk.' + name, ...(operationId ? { operation_id: operationId } : {}) };
        let result: unknown;
        try {
            result = await port.invoke(name, args, context);
        } catch (error) {
            if (error instanceof AgentFault && !error.mayHaveStarted) {
                if (action && operationId) this.submitted.delete(operationId);
                throw error;
            }
            this.stopped = true;
            const cause = error instanceof AgentFault ? error.details : undefined;
            throw new AgentFault('TOOL_RESULT_UNKNOWN', '桌面调用中断，可能已执行，请先核对原操作，不要重发。',
                { ...receipt, ...(cause?.reason ? { reason: cause.reason } : {}) }, true);
        }
        const reply = object(result);
        const state = object(reply?.structuredContent);
        if (!reply || reply.isError === true || !state) {
            this.stopped = true;
            if (reply) throw new UnknownDesktopReceipt(receipt, reply);
            throw new AgentFault('TOOL_RESULT_UNKNOWN', '缺少桌面操作回执，请按原操作号核对，不要重发。', receipt, true);
        }
        if (isDesktopDeclined(reply)) {
            this.stopped = true;
            return { ...reply, content: [...(Array.isArray(reply.content) ? reply.content : []), { type: 'text', text: desktopStoppedHint }] };
        }
        if (state.code === 'user_control' || state.phase === 'user_control'
            || name === 'desktop_control' && args.action === 'stop' && state.ok === true) this.stopped = true;
        if (release && state.ok === true) this.released = true;
        if (state.phase === 'unknown' || state.code === 'outcome_unknown') {
            const text = '操作效果尚未确认，不要重发原动作，也不要换号重试。先看回执附图、用 desktop_status 查原 operation_id 或用 desktop_observe 核实目标。若仍无法确认，请说明未知并用 desktop_control(action="release") 交还桌面。';
            return { ...reply, content: [...(Array.isArray(reply.content) ? reply.content : []), { type: 'text', text }] };
        }
        return result;
    }
}
