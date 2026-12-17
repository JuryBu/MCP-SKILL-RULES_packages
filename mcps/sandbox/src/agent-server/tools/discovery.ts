import { AgentFault } from '../protocol.js';
import { ToolCatalogService } from './service.js';
import type { ToolRouter } from './router.js';
import type { BoundToolContext, ToolCatalogEntry } from './types.js';
import { searchToolCatalog } from './catalog-search.js';
import { sandboxStatusShortName, sandboxStatusToolId } from './adapters/sandbox.js';

export class ModelToolDiscovery {
    private readonly catalog: ToolCatalogService;
    constructor(readonly router: ToolRouter) { this.catalog = new ToolCatalogService(router); }

    handles(name: string): boolean { return ['tool_catalog', 'tool_describe', 'tool_load'].includes(name); }

    private visible(entry: ToolCatalogEntry, context: BoundToolContext): boolean {
        return entry.modelEffect !== 'unknown' && (entry.resourceKind !== 'internal_child'
            || context.runId === context.rootRunId && context.allowInternalDelegation === true)
            && entry.availability !== 'disabled';
    }

    private publicationReason(entry: ToolCatalogEntry, context: BoundToolContext): string | null {
        if (context.modelToolNames && !context.modelToolNames.some(name => name === entry.name || name === entry.toolId)) {
            return '本任务固定工具选择未包含此工具，请由主调用方调整选择后再加载';
        }
        return entry.serviceId === 'local' ? null : this.router.shared?.modelPublicationReason(entry.toolId, context) ?? null;
    }

    private entries(context: BoundToolContext): ToolCatalogEntry[] {
        const entries = this.router.list().filter(entry => this.visible(entry, context));
        let cursor: string | undefined;
        const seen = new Set<string>();
        do {
            const page = this.router.shared?.list({ cursor, limit: 100 });
            if (!page) break;
            entries.push(...page.entries.filter(entry => this.visible(entry, context)));
            cursor = page.nextCursor ?? undefined;
            if (cursor && (seen.has(cursor) || seen.size >= 64)) throw new AgentFault('TOOL_SERVICE_UNAVAILABLE', '共享工具目录分页未前进或超出读取预算');
            if (cursor) seen.add(cursor);
        } while (cursor);
        return entries;
    }

    async execute(name: string, args: Record<string, unknown>, context: BoundToolContext): Promise<unknown> {
        if (!this.handles(name)) throw new AgentFault('TOOL_NOT_ALLOWED', '该工具未在基础发现工具中启用');
        if (context.signal.aborted) throw new AgentFault('TOOL_CANCELLED', '工具发现已取消');
        await context.assertCurrent?.();
        const entries = this.entries(context);
        if (name === 'tool_catalog') {
            const page = searchToolCatalog(entries, args);
            return { ...page, entries: page.entries.map(entry => {
                const reason = this.publicationReason(entry, context);
                return { ...entry, publication: { allowed: reason === null, reason } };
            }) };
        }
        const find = (selectedName: string) => entries.find(candidate => candidate.toolId === selectedName || candidate.name === selectedName)
            ?? (selectedName === sandboxStatusShortName ? entries.find(candidate => candidate.toolId === sandboxStatusToolId) : undefined);
        if (name === 'tool_describe') {
            const selectedName = String(args.name);
            const entry = find(selectedName);
            if (!entry) throw new AgentFault('TOOL_NOT_ALLOWED', '该工具未在当前可信任务的目录中启用', { name: selectedName });
            const description = await this.catalog.describe({ name: entry.toolId }, context.signal);
            await context.assertCurrent?.();
            if (context.signal.aborted) throw new AgentFault('TOOL_CANCELLED', '工具说明读取已取消');
            const reason = this.publicationReason(entry, context);
            return { ...description, publication: { allowed: reason === null, reason } };
        }
        const selected = new Map<string, ToolCatalogEntry | undefined>();
        for (const selectedName of args.names as string[]) {
            const entry = find(selectedName);
            if (!selected.has(entry?.toolId ?? selectedName)) selected.set(entry?.toolId ?? selectedName, entry);
        }
        const mixed = selected.size > 1;
        const hashes = new Map<string, string>();
        const unavailable = new Map<string, string>();
        const sharedNames: string[] = [];
        for (const [toolId, entry] of selected) {
            await context.assertCurrent?.();
            if (context.signal.aborted) throw new AgentFault('TOOL_CANCELLED', '工具加载已取消');
            if (!entry) {
                const reason = '该工具未在当前可信任务的目录中启用';
                if (!mixed) throw new AgentFault('TOOL_NOT_ALLOWED', reason, { name: toolId });
                unavailable.set(toolId, reason);
                continue;
            }
            try {
                const refusal = this.publicationReason(entry, context);
                if (refusal) { unavailable.set(toolId, refusal); continue; }
                if (entry.serviceId !== 'local') { sharedNames.push(toolId); continue; }
                const description = await this.catalog.describe({ name: toolId }, context.signal);
                if (description.availability === 'available') hashes.set(entry.name, description.schemaHash);
                else unavailable.set(toolId, description.reason ?? '该工具当前不可用');
            } catch (error) {
                if (!mixed || context.signal.aborted || error instanceof AgentFault && ['TOOL_CANCELLED', 'POLICY_CHANGED'].includes(error.code)) throw error;
                unavailable.set(toolId, error instanceof AgentFault ? error.message : '暂时取不到该工具的参数定义');
            }
        }
        if (sharedNames.length && mixed) {
            const shared = await this.router.shared!.loadAvailable(sharedNames, context);
            for (const entry of shared.loaded) hashes.set(entry.function.name, entry.schemaHash);
            for (const [toolId, reason] of shared.unavailable) unavailable.set(toolId, reason);
        } else if (sharedNames.length) {
            for (const entry of await this.router.shared!.load(sharedNames, context)) hashes.set(entry.function.name, entry.schemaHash);
        } else {
            await context.assertCurrent?.();
            if (context.signal.aborted) throw new AgentFault('TOOL_CANCELLED', '工具加载已取消');
        }
        const loaded = [...selected.values()].flatMap(entry => entry && hashes.has(entry.name)
            ? [{ name: entry.name, schemaHash: hashes.get(entry.name)! }] : []);
        return { loaded,
            unavailable: [...selected.keys()].flatMap(toolId => unavailable.has(toolId) ? [{ toolId, reason: unavailable.get(toolId)! }] : []),
            effectiveFrom: loaded.length ? 'next_model_request' : null };
    }
}
