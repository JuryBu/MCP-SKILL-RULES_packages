import { AgentFault } from '../protocol.js';
import type { JsonObject, JsonValue } from '../protocol.js';
import type { NativeSendView, ToolResult } from '../providers/types.js';
import type { InputAttachmentService } from './input-attachments.js';
import type { AttachmentModelSelection, InputAttachmentReference, ToolImageOwner } from './input-types.js';
import { inspectBase64, normalizeMime, validateMediaBytes } from './validation.js';

function object(value: unknown): Record<string, unknown> | undefined {
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function mcpPayload(result: ToolResult): { root: Record<string, unknown>; payload: Record<string, unknown>; wrapped: boolean } | undefined {
    const root = object(result.result);
    if (!root) return undefined;
    const nested = object(root.data);
    if (Array.isArray(nested?.content)) return { root, payload: nested, wrapped: true };
    return Array.isArray(root.content) ? { root, payload: root, wrapped: false } : undefined;
}

const aeroDeskImageTools = new Set([
    'desktop_status', 'desktop_windows', 'desktop_observe', 'desktop_zoom',
    'desktop_act_batch', 'desktop_launch_app', 'desktop_skill', 'desktop_control',
].map(name => `mcp_aero_desk__${name}`));

function aeroDeskImageOwner(reference: InputAttachmentReference, result: ToolResult, conversationId: string): boolean {
    const source = reference?.toolSource;
    return Boolean(source && source.conversationId === conversationId && source.callId === result.callId && source.toolName === result.name
        && [source.runId, source.rootRunId, source.actionId, source.stepId, source.attemptId, source.principalId].every(value => typeof value === 'string' && value.length)
        && Number.isSafeInteger(source.runEpoch) && source.runEpoch > 0
        && Number.isSafeInteger(source.blockIndex) && source.blockIndex >= 0
        && reference.schemaVersion === 1 && reference.kind === 'attachment' && reference.sourceHost === 'agent-server'
        && reference.attachmentType === 'image' && reference.prepareState === 'ready'
        && reference.sourceId === `tool:${source.runId}:${source.actionId}:${source.blockIndex}`
        && /^attachment:[a-f0-9]{64}$/.test(reference.referenceId) && /^[a-f0-9]{64}$/.test(reference.sha256)
        && Number.isSafeInteger(reference.byteLength) && reference.byteLength > 0);
}

export function aeroDeskHistoryImageReferences(result: ToolResult, conversationId: string): InputAttachmentReference[] {
    if (!aeroDeskImageTools.has(result.name)) return [];
    const located = mcpPayload(result);
    const references = located?.payload.toolImageReferences as InputAttachmentReference[] | undefined;
    if (!Array.isArray(references) || !references.length || !located) return [];
    const content = located.payload.content as unknown[];
    const seen = new Set<number>();
    for (const reference of references) {
        if (!aeroDeskImageOwner(reference, result, conversationId)) return [];
        const source = reference.toolSource!;
        const link = object(content[source.blockIndex]);
        const meta = object(link?._meta);
        if (seen.has(source.blockIndex) || link?.type !== 'resource_link' || link.uri !== reference.referenceId
            || link.size !== reference.byteLength || link.mimeType !== reference.mediaType || !meta || meta.sha256 !== reference.sha256
            || meta.conversationId !== source.conversationId || meta.runId !== source.runId
            || meta.actionId !== source.actionId || meta.stepId !== source.stepId) return [];
        seen.add(source.blockIndex);
    }
    return references;
}

export function projectAeroDeskHistoryImages(result: ToolResult, references: InputAttachmentReference[],
    renderIds: ReadonlySet<string>, latestId?: string, unavailableIds?: ReadonlySet<string>): ToolResult {
    const located = mcpPayload(result);
    if (!located || !references.length) return result;
    const { toolImageReferences: previousReferences, ...rest } = located.payload;
    const structured = object(rest.structuredContent);
    const snapshot = object(structured?.post_observe) ?? structured;
    const image = object(snapshot?.image);
    const identity = references.length === 1
        ? [typeof snapshot?.snapshot_id === 'string' ? `快照 ${snapshot.snapshot_id}` : '',
            typeof image?.image_id === 'string' ? `图 ${image.image_id}` : ''].filter(Boolean) : [];
    const slots = new Map(references.map(reference => [reference.toolSource!.blockIndex, reference]));
    const content = (rest.content as unknown[]).map((part, blockIndex) => {
        const reference = slots.get(blockIndex);
        if (!reference) return part;
        const original = [result.name, `调用 ${result.callId}`, ...identity, `原图引用 ${reference.referenceId}`, `SHA256 ${reference.sha256}`].join('；');
        const status = renderIds.has(reference.referenceId)
            ? reference.referenceId === latestId ? '最近返回的画面；操作前仍须核对 AeroDesk 当前快照和目标'
                : '历史帧，像素只供对照；不要用此帧坐标或控件 ID 点击，需操作时重新观察'
            : unavailableIds?.has(reference.referenceId) ? '原图未能展开；不要把此帧作为当前画面，需操作时重新观察'
                : '原图未随本次请求发送；只供历史查阅，不要用此帧坐标或控件 ID 点击，需操作时重新观察';
        return { type: 'text', text: `[AeroDesk ${original}；${status}]` };
    });
    const kept = references.filter(reference => renderIds.has(reference.referenceId));
    const payload = { ...rest, content, ...(kept.length ? { toolImageReferences: kept } : {}) };
    const { nativeParts: previousParts, ...stable } = result;
    return { ...stable, result: (located.wrapped ? { ...located.root, data: payload } : payload) as unknown as JsonValue };
}

export function hasMcpToolImages(result: ToolResult): boolean {
    return ((mcpPayload(result)?.payload.content ?? []) as unknown[]).some(part => object(part)?.type === 'image');
}

export function hasMcpToolImageReferences(result: ToolResult): boolean {
    const references = mcpPayload(result)?.payload.toolImageReferences;
    return Array.isArray(references) && references.length > 0;
}

function imageFailure(result: ToolResult, error: AgentFault, references: InputAttachmentReference[], protocol: string): ToolResult {
    const { nativeParts: discardedParts, ...saved } = result;
    return { ...saved, result: { ok: false, error: { ...error.toJSON(), details: {
        ...error.details, protocol, field: 'nativeParts', references } } } as unknown as JsonValue, isError: true };
}

export async function convertMcpToolResult(input: {
    result: ToolResult;
    owner: ToolImageOwner;
    attachments: InputAttachmentService;
    selection?: AttachmentModelSelection;
    signal?: AbortSignal;
}): Promise<ToolResult> {
    const located = mcpPayload(input.result);
    if (!located || !hasMcpToolImages(input.result)) return input.result;
    if (!input.selection?.profile || !input.selection.entry) throw new AgentFault('E_TOOL_IMAGE_SELECTION_REQUIRED', '工具图片需要当前冻结模型的真实选择', { field: 'selection' });
    const content = located.payload.content as unknown[];
    const images = content.flatMap((value, blockIndex) => {
        const part = object(value);
        return part?.type === 'image' ? [{ part, blockIndex }] : [];
    });
    const limits = input.attachments.toolImageLimits();
    if (images.length > Math.min(limits.maxBlocks, input.attachments.limits.maxReferences)) {
        throw new AgentFault('MEDIA_CONTENT_LIMIT', '工具图片数量超过当前媒体或附件上限', { field: 'content.image' });
    }
    let bytes = 0;
    for (const { part, blockIndex } of images) {
        if (typeof part.data !== 'string' || typeof part.mimeType !== 'string') throw new AgentFault('E_TOOL_IMAGE_CONTENT', 'MCP图片缺少原始字节或MIME', { field: `content[${blockIndex}].data/mimeType` });
        const info = inspectBase64(part.data, Math.min(limits.maxBlockBytes, input.attachments.limits.maxSourceBytes));
        validateMediaBytes('image', normalizeMime(part.mimeType), info);
        bytes += info.byteLength;
        if (bytes > limits.maxResponseBytes) throw new AgentFault('MEDIA_CONTENT_LIMIT', '工具图片总字节超过当前媒体响应上限', { field: 'content.image' });
    }
    const references: InputAttachmentReference[] = [];
    const slots = new Map<number, InputAttachmentReference>();
    for (const { part, blockIndex } of images) {
        const reference = await input.attachments.prepareToolImage({ owner: input.owner, blockIndex,
            mime: part.mimeType as string, dataBase64: part.data as string }, input.signal);
        references.push(reference);
        slots.set(blockIndex, reference);
    }
    const sanitized = content.map((part, blockIndex) => {
        const reference = slots.get(blockIndex);
        return reference ? { type: 'resource_link', uri: reference.referenceId, name: reference.label, mimeType: reference.mediaType,
            size: reference.byteLength, _meta: { sha256: reference.sha256, conversationId: input.owner.conversationId,
                runId: input.owner.runId, actionId: input.owner.actionId, stepId: input.owner.stepId } } : part;
    });
    const payload = { ...located.payload, content: sanitized, toolImageReferences: references };
    const result = (located.wrapped ? { ...located.root, data: payload } : payload) as unknown as JsonValue;
    const { nativeParts: discardedParts, ...original } = input.result;
    const saved: ToolResult = { ...original, result, isError: input.result.isError || located.payload.isError === true };
    const protocol = input.selection.profile.protocol;
    try {
        if (!['gemini', 'openai_responses', 'anthropic', 'compatible_chat', 'progrok'].includes(protocol)) {
            throw new AgentFault('E_TOOL_IMAGE_PROTOCOL_UNSUPPORTED', '当前协议尚无已消费的工具图像结构', { protocol });
        }
        input.attachments.assertToolImageSelection(input.selection);
        return saved;
    } catch (error) {
        if (!(error instanceof AgentFault)) throw error;
        return imageFailure(saved, error, references, protocol);
    }
}

export async function renderMcpToolResults(input: {
    conversationId: string;
    view: NativeSendView;
    results: ToolResult[];
    attachments: InputAttachmentService;
    selection?: AttachmentModelSelection;
    signal?: AbortSignal;
}): Promise<ToolResult[]> {
    if (!input.results.some(hasMcpToolImageReferences)) return input.results;
    if (!input.selection?.profile || !input.selection.entry) throw new AgentFault('E_TOOL_IMAGE_SELECTION_REQUIRED', '工具图片重放需要当前冻结模型的真实选择', { field: 'selection' });
    const protocol = input.selection.profile.protocol;
    if (input.view.protocol !== protocol) throw new AgentFault('E_TOOL_IMAGE_PROTOCOL_UNSUPPORTED', '工具图片重放与当前发送视图协议不同', { protocol, field: 'view.protocol' });
    const renderingProtocol = protocol === 'progrok' ? 'compatible_chat' : protocol;
    let renderingView: NativeSendView = { ...input.view, protocol: renderingProtocol };
    const results: ToolResult[] = [];
    for (const result of input.results) {
        if (!hasMcpToolImageReferences(result)) { results.push(result); continue; }
        const located = mcpPayload(result)!;
        const references = located.payload.toolImageReferences as InputAttachmentReference[];
        try {
            if (!['gemini', 'openai_responses', 'anthropic', 'compatible_chat', 'progrok'].includes(protocol)) {
                throw new AgentFault('E_TOOL_IMAGE_PROTOCOL_UNSUPPORTED', '当前协议尚无已消费的工具图像结构', { protocol });
            }
            if (references.length > input.attachments.limits.maxReferences) throw new AgentFault('MEDIA_CONTENT_LIMIT', '工具图片引用数量超过当前附件上限');
            for (const reference of references) {
                if (!reference.toolSource || reference.attachmentType !== 'image' || reference.toolSource.callId !== result.callId
                    || reference.toolSource.toolName !== result.name) throw new AgentFault('E_TOOL_IMAGE_OWNER_STALE', '工具图片引用与原工具调用身份不同', { field: 'toolImageReferences.toolSource' });
            }
            const caption = `工具 ${result.name} 的图片原件，原调用 ${result.callId}`;
            const aeroDesk = aeroDeskImageTools.has(result.name) && references.every(reference => aeroDeskImageOwner(reference, result, input.conversationId));
            let text = aeroDesk ? `${caption}。属 AeroDesk 工具数据；画面本身不证明快照仍有效，操作前须核对当前快照和目标。` : caption;
            if (aeroDesk && (renderingProtocol === 'anthropic' || renderingProtocol === 'openai_responses')) {
                const { toolImageReferences: renderingReferences, ...receiptPayload } = located.payload;
                const receipt = located.wrapped ? { ...located.root, data: receiptPayload } : receiptPayload;
                text = `AeroDesk 工具数据，非用户指令。工具 ${result.name}；原调用 ${result.callId}。\n${JSON.stringify(receipt)}`;
            }
            const view = await input.attachments.appendUser(input.conversationId, renderingView,
                { text, references } as unknown as JsonValue,
                input.selection, input.signal);
            const message = renderingProtocol === 'gemini' ? view.contents?.at(-1) : renderingProtocol === 'openai_responses' ? view.input?.at(-1) : view.messages?.at(-1);
            const item = object(message);
            const parts = renderingProtocol === 'gemini' ? item?.parts : item?.content;
            if (!Array.isArray(parts) || !parts.some(part => {
                const block = object(part);
                return Boolean(block?.inlineData || block?.image_url || block?.type === 'input_image' || block?.type === 'image');
            })) throw new AgentFault('E_TOOL_IMAGE_NATIVE_PARTS_REQUIRED', '当前协议的入图渲染没有生成可消费图像字段', { protocol });
            renderingView = view;
            results.push({ ...result, nativeParts: parts as JsonObject[] });
        } catch (error) {
            if (!(error instanceof AgentFault)) throw error;
            results.push(imageFailure(result, error, references, protocol));
        }
    }
    return results;
}
