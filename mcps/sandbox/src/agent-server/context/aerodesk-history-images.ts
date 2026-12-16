import { DEFAULT_INPUT_ATTACHMENT_LIMITS } from '../media/input-types.js';
import type { InputAttachmentReference } from '../media/input-types.js';
import { measureCanonicalJsonBytes } from '../media/temporary-budget.js';
import { aeroDeskHistoryImageReferences, projectAeroDeskHistoryImages } from '../media/tool-results.js';
import { AgentFault } from '../protocol.js';
import { convertHistoryExchange } from '../providers/history-transfer.js';
import type { HistoryExchange } from '../providers/history-transfer.js';
import type { NativeSendView, ToolResult } from '../providers/types.js';
import { checkAbort } from './errors.js';
import { countNativeViewMedia } from './multimodal-estimate.js';
import { appendNativeHistoryView } from './native-view-build.js';
import type { NativeHistoryAdapter } from './native-view-build.js';

const maxFrames = 4;
const maxRecentFrameBytes = 8 * 1024 * 1024;
const frameWireOverhead = 4096;
const noFrames = new Set<string>();

interface AeroDeskFrames {
    original: ToolResult;
    references: InputAttachmentReference[];
}

interface ImageGroup {
    start: number;
    end: number;
    exchange: HistoryExchange;
    frames: Map<string, AeroDeskFrames>;
}

interface ReplayOptions {
    adapter: NativeHistoryAdapter;
    modelId: string;
    targetEndpoint?: string;
    maxViewBytes: number;
    nonImageReferences: number;
    signal: AbortSignal;
    render: (view: NativeSendView, results: ToolResult[]) => Promise<ToolResult[]>;
}

function historyField(view: NativeSendView): 'contents' | 'input' | 'messages' {
    return view.protocol === 'gemini' ? 'contents' : view.protocol === 'openai_responses' ? 'input' : 'messages';
}

export class AeroDeskHistoryImages {
    private readonly groups: ImageGroup[] = [];

    constructor(private readonly conversationId: string) {}

    defer(results: ToolResult[]): { results: ToolResult[]; frames: Map<string, AeroDeskFrames> } {
        const frames = new Map<string, AeroDeskFrames>();
        const projected = results.map(result => {
            const references = aeroDeskHistoryImageReferences(result, this.conversationId);
            if (!references.length) return result;
            frames.set(result.callId, { original: result, references });
            return projectAeroDeskHistoryImages(result, references, noFrames);
        });
        return { results: projected, frames };
    }

    record(start: number, after: NativeSendView, exchange: HistoryExchange, frames?: Map<string, AeroDeskFrames>): void {
        if (frames?.size) this.groups.push({ start, end: this.size(after), exchange, frames });
    }

    size(view: NativeSendView): number { return view[historyField(view)]?.length ?? 0; }

    private choose(remainingBytes: number, remainingReferences: number): { chosen: Map<ImageGroup, Set<string>>; latestId?: string } {
        const chosen = new Map<ImageGroup, Set<string>>();
        const room = Math.min(maxFrames, remainingReferences);
        let latestId: string | undefined;
        let picked = 0;
        let bytes = 0;
        for (let groupIndex = this.groups.length - 1; groupIndex >= 0; groupIndex--) {
            const group = this.groups[groupIndex];
            for (const call of [...group.exchange.response.toolCalls].reverse()) {
                const frames = group.frames.get(call.callId);
                if (!frames) continue;
                for (const reference of [...frames.references].sort((left, right) => right.toolSource!.blockIndex - left.toolSource!.blockIndex)) {
                    const cost = Math.ceil(reference.byteLength / 3) * 4 + frameWireOverhead;
                    if (picked >= room || bytes + cost > remainingBytes || (picked > 0 && bytes + cost > maxRecentFrameBytes)) {
                        return { chosen, latestId };
                    }
                    latestId ??= reference.referenceId;
                    let ids = chosen.get(group);
                    if (!ids) { ids = new Set(); chosen.set(group, ids); }
                    ids.add(reference.referenceId);
                    picked++;
                    bytes += cost;
                }
            }
        }
        return { chosen, latestId };
    }

    async render(view: NativeSendView, options: ReplayOptions): Promise<NativeSendView> {
        if (!this.groups.length) return view;
        const maxBytes = Math.min(options.maxViewBytes, DEFAULT_INPUT_ATTACHMENT_LIMITS.maxViewBytes);
        const maxReferences = DEFAULT_INPUT_ATTACHMENT_LIMITS.maxReferences - options.nonImageReferences;
        let bytes: number;
        try { bytes = measureCanonicalJsonBytes(view, { maxBytes }); }
        catch (error) {
            if (error instanceof AgentFault && error.code === 'TEMPORARY_CONTENT_LIMIT') return view;
            throw error;
        }
        let referenceCount = countNativeViewMedia(view, DEFAULT_INPUT_ATTACHMENT_LIMITS.maxReferences);
        const { chosen, latestId } = this.choose(maxBytes - bytes, maxReferences - referenceCount);
        if (!chosen.size) return view;
        const field = historyField(view);
        const history = [...(view[field] ?? [])];
        const empty: NativeSendView = { protocol: view.protocol };
        const target = { protocol: view.protocol, modelId: options.modelId, ...(options.targetEndpoint ? { endpoint: options.targetEndpoint } : {}) };
        for (const [group, ids] of chosen) {
            checkAbort(options.signal);
            const selected = [...group.frames.values()].filter(frame => frame.references.some(reference => ids.has(reference.referenceId)));
            const images = await options.render(empty, selected.map(({ original, references }) =>
                projectAeroDeskHistoryImages(original, references, ids, latestId)));
            const byCall = new Map(images.map(result => [result.callId, result]));
            const converted = convertHistoryExchange(group.exchange, target);
            const results = converted.results.map(result => {
                const image = byCall.get(result.callId);
                if (!image) return result;
                if (image.nativeParts?.length) return image;
                const frame = group.frames.get(result.callId)!;
                return projectAeroDeskHistoryImages(frame.original, frame.references, noFrames, latestId, ids);
            });
            const suffix = appendNativeHistoryView(options.adapter, empty, converted.response, results)[field];
            if (!suffix?.length) continue;
            const previous = history.slice(group.start, group.end);
            const addedBytes = measureCanonicalJsonBytes(suffix) - measureCanonicalJsonBytes(previous);
            const addedReferences = countNativeViewMedia({ protocol: view.protocol, [field]: suffix }, DEFAULT_INPUT_ATTACHMENT_LIMITS.maxReferences)
                - countNativeViewMedia({ protocol: view.protocol, [field]: previous }, DEFAULT_INPUT_ATTACHMENT_LIMITS.maxReferences);
            if (bytes + addedBytes > maxBytes || referenceCount + addedReferences > maxReferences) continue;
            history.splice(group.start, previous.length, ...suffix);
            bytes += addedBytes;
            referenceCount += addedReferences;
        }
        return { ...view, [field]: history };
    }
}
