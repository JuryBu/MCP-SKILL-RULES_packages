import { canonicalJson } from './protocol.js';
import type { HistoryItem, HistoryPage } from './storage/port.js';
import type { StorePort } from './storage/port.js';
import { contextStateKey } from './storage/context-transactions.js';

export type ExportFormat = 'markdown' | 'jsonl';
export type ExportThoughtMode = 'fold' | 'full' | 'omit';
export type ExportToolOutputMode = 'fold' | 'full' | 'omit';

export interface RenderHistoryExportOptions {
    conversationId: string;
    snapshotCursor: string;
    observedAt: string;
    truncatedContentIds: string[];
    format?: ExportFormat;
    thoughtMode?: ExportThoughtMode;
    toolOutputMode?: ExportToolOutputMode;
    toolPreviewChars?: number;
    thoughtPreviewChars?: number;
    [key: string]: unknown;
}

export interface ExportToolCallSummary {
    callId: string | null;
    name: string;
    argumentsSummary: string;
}

export interface ExportToolResultSummary {
    toolName: string | null;
    callId: string | null;
    ok: boolean;
    errorCode: string | null;
    errorMessage: string | null;
    output: string | null;
    totalChars: number;
    omittedChars: number;
}

export interface ExportJsonlRecord {
    seq: number;
    roundId: string | null;
    role: HistoryItem['role'];
    kind: string;
    effective: boolean;
    stepId: string | null;
    contentId: string;
    modelId: string | null;
    thought: string | null;
    text: string;
    toolCalls: ExportToolCallSummary[] | null;
    toolResult: ExportToolResultSummary | null;
    truncated: boolean;
}

const DEFAULT_TOOL_PREVIEW_CHARS = 600;
const MIN_TOOL_PREVIEW_CHARS = 100;
const MAX_TOOL_PREVIEW_CHARS = 20_000;
const DEFAULT_THOUGHT_FOLD_CHARS = 4000;
const MAX_TOOL_ARGS_SUMMARY_CHARS = 240;

function object(value: unknown): Record<string, unknown> {
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function safeJson(value: unknown): string {
    try { return canonicalJson(value); }
    catch {
        try { return JSON.stringify(value) ?? String(value); }
        catch { return String(value); }
    }
}

function fence(text: string): string {
    const lengths = [...text.matchAll(/`+/g)].map(match => match[0].length);
    const marker = '`'.repeat(Math.max(3, ...lengths.map(length => length + 1)));
    return `${marker}\n${text}\n${marker}`;
}

function clampToolPreviewChars(value: unknown): number {
    if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULT_TOOL_PREVIEW_CHARS;
    return Math.min(MAX_TOOL_PREVIEW_CHARS, Math.max(MIN_TOOL_PREVIEW_CHARS, Math.floor(value)));
}

function clampThoughtPreviewChars(value: unknown): number {
    if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULT_THOUGHT_FOLD_CHARS;
    return Math.min(64_000, Math.max(200, Math.floor(value)));
}

function extractModelThought(value: Record<string, unknown>): string {
    const response = object(value.response);
    if (typeof response.displayThought === 'string' && response.displayThought.trim()) {
        return response.displayThought.trim();
    }
    const blocks = Array.isArray(response.blocks) ? response.blocks.map(object) : [];
    const fromBlocks = blocks
        .filter(block => block.thought === true && typeof block.text === 'string')
        .map(block => String(block.text))
        .join('')
        .trim();
    if (fromBlocks) return fromBlocks;
    const raw = object(response.raw);
    const stream = object(raw.stream);
    if (typeof stream.displayThought === 'string' && stream.displayThought.trim()) {
        return stream.displayThought.trim();
    }
    return '';
}

function extractModelId(value: Record<string, unknown>): string | null {
    const response = object(value.response);
    if (typeof response.modelId === 'string' && response.modelId.trim()) return response.modelId.trim();
    if (typeof response.requestModelId === 'string' && response.requestModelId.trim()) return response.requestModelId.trim();
    return null;
}

function extractAssistantText(value: Record<string, unknown>): string {
    const response = object(value.response);
    const blocks = Array.isArray(response.blocks) ? response.blocks.map(object) : [];
    const textParts: string[] = [];
    for (const block of blocks) {
        if (block.thought === true) continue;
        if ((block.type === 'text' || block.type === 'refusal') && typeof block.text === 'string' && block.text) {
            textParts.push(block.text);
        } else if (['image', 'audio', 'video', 'file'].includes(String(block.type))) {
            const label = typeof block.mime === 'string' && block.mime ? block.mime : String(block.type);
            textParts.push(`[媒体产物：${label}]`);
        }
    }
    if (textParts.length) return textParts.join('');
    if (typeof value.text === 'string' && value.text) return value.text;
    return '';
}

function summarizeToolArgs(args: unknown): string {
    if (args === undefined || args === null) return '{}';
    const serialized = typeof args === 'string' ? args : safeJson(args);
    if (serialized.length <= MAX_TOOL_ARGS_SUMMARY_CHARS) return serialized;
    return serialized.slice(0, MAX_TOOL_ARGS_SUMMARY_CHARS) + `…（共 ${serialized.length} 字符）`;
}

function extractToolCalls(value: Record<string, unknown>): ExportToolCallSummary[] {
    const response = object(value.response);
    const calls = Array.isArray(response.toolCalls) ? response.toolCalls.map(object) : [];
    return calls.map(call => ({
        callId: typeof call.callId === 'string' && call.callId
            ? call.callId
            : typeof call.providerCallId === 'string' && call.providerCallId
                ? call.providerCallId
                : null,
        name: typeof call.name === 'string' && call.name ? call.name : 'unknown_tool',
        argumentsSummary: summarizeToolArgs(call.arguments),
    }));
}

function foldMiddle(text: string, limitChars: number, contentId: string): { preview: string; omittedChars: number } {
    if (text.length <= limitChars) return { preview: text, omittedChars: 0 };
    const headChars = Math.max(1, Math.floor(limitChars * 0.6));
    const tailChars = Math.max(1, limitChars - headChars);
    const omittedChars = Math.max(1, text.length - headChars - tailChars);
    const preview = `${text.slice(0, headChars)}\n...（已折叠中间 ${omittedChars} 字符，完整原件见 contentId=${contentId}）...\n${text.slice(text.length - tailChars)}`;
    return { preview, omittedChars };
}

function extractToolStep(item: HistoryItem, mode: ExportToolOutputMode, previewChars: number): {
    summary: ExportToolResultSummary;
    markdown: string;
} {
    const value = object(item.value);
    const resultEnvelope = object(value.result);
    const looksLikeToolResult = (typeof resultEnvelope.name === 'string' || typeof resultEnvelope.callId === 'string')
        && Object.hasOwn(resultEnvelope, 'result');
    const toolName = (typeof resultEnvelope.name === 'string' && resultEnvelope.name)
        || (typeof value.name === 'string' && value.name)
        || (typeof value.toolName === 'string' && value.toolName)
        || null;
    const callId = (typeof resultEnvelope.callId === 'string' && resultEnvelope.callId)
        || (typeof value.callId === 'string' && value.callId)
        || (typeof item.callId === 'string' && item.callId)
        || null;

    const rawPayload = looksLikeToolResult ? resultEnvelope.result : (value.result !== undefined ? value.result : item.value);
    const payloadObj = object(rawPayload);
    const errObj = object(payloadObj.error ?? resultEnvelope.error ?? value.error);
    const isError = resultEnvelope.isError === true
        || value.isError === true
        || payloadObj.ok === false
        || resultEnvelope.ok === false;
    const errorCode = typeof errObj.code === 'string' && errObj.code
        ? errObj.code
        : typeof payloadObj.errorCode === 'string' && payloadObj.errorCode
            ? payloadObj.errorCode
            : null;
    const errorMessage = typeof errObj.message === 'string' && errObj.message
        ? errObj.message
        : typeof payloadObj.error === 'string' && payloadObj.error
            ? payloadObj.error
            : typeof value.error === 'string' && value.error
                ? value.error
                : null;

    const rawOutputText = typeof rawPayload === 'string'
        ? rawPayload
        : rawPayload === undefined
            ? ''
            : safeJson(rawPayload);
    const totalChars = rawOutputText.length;

    const statusDetail = isError
        ? `失败${errorCode || errorMessage ? `（${[errorCode, errorMessage].filter(Boolean).join('：')}）` : ''}`
        : '成功';
    const headerParts = [
        '工具记录',
        toolName ?? undefined,
        callId ? `callId=${callId}` : undefined,
        statusDetail,
        `序号 ${item.seq}`,
    ].filter(Boolean);
    const summaryLabel = headerParts.join(' · ');

    if (mode === 'omit') {
        const summary: ExportToolResultSummary = {
            toolName,
            callId,
            ok: !isError,
            errorCode,
            errorMessage,
            output: null,
            totalChars,
            omittedChars: totalChars,
        };
        const lines = [
            `状态：${statusDetail}（原始输出约 ${totalChars} 字符，已按 toolOutputMode=omit 省略，完整原件见 \`${item.contentId}\`）`,
        ];
        return {
            summary,
            markdown: `<details>\n<summary>${summaryLabel}</summary>\n\n${lines.join('\n')}\n\n`,
        };
    }

    if (mode === 'full') {
        const summary: ExportToolResultSummary = {
            toolName,
            callId,
            ok: !isError,
            errorCode,
            errorMessage,
            output: rawOutputText,
            totalChars,
            omittedChars: 0,
        };
        return {
            summary,
            markdown: `<details open>\n<summary>${summaryLabel}</summary>\n\n${fence(rawOutputText || '{}')}\n\n`,
        };
    }

    const folded = foldMiddle(rawOutputText, previewChars, item.contentId);
    const summary: ExportToolResultSummary = {
        toolName,
        callId,
        ok: !isError,
        errorCode,
        errorMessage,
        output: folded.preview,
        totalChars,
        omittedChars: folded.omittedChars,
    };
    return {
        summary,
        markdown: `<details>\n<summary>${summaryLabel}</summary>\n\n${fence(folded.preview || '{}')}\n\n`,
    };
}

function extractGenericText(item: HistoryItem): string {
    if (typeof item.value === 'string') return item.value;
    const value = object(item.value);
    const nested = object(value.value ?? value.summary ?? value.content);
    const found = [value.text, value.body, nested.text, nested.body].find(text => typeof text === 'string');
    return typeof found === 'string' ? found : '';
}

function renderThoughtMarkdown(
    thought: string,
    mode: ExportThoughtMode,
    contentId: string,
    maxFoldChars: number,
): { markdown: string; jsonlThought: string | null } {
    if (!thought) return { markdown: '', jsonlThought: null };
    if (mode === 'omit') {
        return {
            markdown: `> 已省略思考过程（约 ${thought.length} 字，传 \`thoughtMode="fold"\` 折叠查看或 \`thoughtMode="full"\` 展开查看，原件 \`${contentId}\`）`,
            jsonlThought: null,
        };
    }
    if (mode === 'full') {
        return {
            markdown: `#### 思考过程（约 ${thought.length} 字）\n\n${thought}`,
            jsonlThought: thought,
        };
    }
    const truncated = thought.length > maxFoldChars;
    const folded = truncated
        ? `${thought.slice(0, maxFoldChars)}\n...（思考过程共 ${thought.length} 字，已折叠截断，完整原件见 \`${contentId}\`）`
        : thought;
    return {
        markdown: `<details>\n<summary>思考过程（约 ${thought.length} 字）</summary>\n\n${folded}\n\n</details>`,
        jsonlThought: folded,
    };
}

function renderToolCallsMarkdown(toolCalls: ExportToolCallSummary[]): string {
    if (!toolCalls.length) return '';
    const lines = [`**工具调用（${toolCalls.length} 项）**`];
    for (const call of toolCalls) {
        const idTag = call.callId ? ` (\`${call.callId}\`)` : '';
        lines.push(`- \`${call.name}\`${idTag}：\`${call.argumentsSummary.replace(/`/g, '\'')}\``);
    }
    return lines.join('\n');
}

export function renderHistoryExport(page: HistoryPage, input: RenderHistoryExportOptions) {
    const format: ExportFormat = input.format === 'jsonl' ? 'jsonl' : 'markdown';
    const thoughtMode: ExportThoughtMode = input.thoughtMode === 'fold' || input.thoughtMode === 'full' ? input.thoughtMode : 'omit';
    const toolOutputMode: ExportToolOutputMode = input.toolOutputMode === 'full' || input.toolOutputMode === 'omit' ? input.toolOutputMode : 'fold';
    const toolPreviewChars = clampToolPreviewChars(input.toolPreviewChars);
    const thoughtPreviewChars = clampThoughtPreviewChars(input.thoughtPreviewChars);
    const truncated = new Set(input.truncatedContentIds);

    const sections: string[] = [];
    const jsonlLines: string[] = [];

    for (const item of page.items) {
        const isTruncated = truncated.has(item.contentId);
        const title = item.view === 'summary' ? '压缩摘要'
            : item.role === 'user' ? '用户'
                : item.role === 'assistant' ? '助手'
                    : item.role === 'tool' ? '工具'
                        : '系统';
        const reference = `来源：${item.view === 'summary' ? '压缩记录' : '原文'}，${item.effective ? '当前有效' : '历史保留'}，序号 ${item.seq}，原件 \`${item.contentId}\``;

        if (isTruncated) {
            const placeholder = '本页仅保留原件引用，正文可按原contentId分片读取。';
            if (format === 'jsonl') {
                const rec: ExportJsonlRecord = {
                    seq: item.seq,
                    roundId: item.roundId ?? null,
                    role: item.role,
                    kind: item.kind,
                    effective: item.effective,
                    stepId: item.stepId ?? null,
                    contentId: item.contentId,
                    modelId: null,
                    thought: null,
                    text: '',
                    toolCalls: null,
                    toolResult: null,
                    truncated: true,
                };
                jsonlLines.push(JSON.stringify(rec));
            } else if (item.role === 'tool') {
                sections.push(`<details>\n<summary>工具记录 · 序号 ${item.seq}</summary>\n\n${placeholder}\n\n${reference}\n\n</details>`);
            } else {
                sections.push(`### ${title}\n\n${placeholder}\n\n${reference}`);
            }
            continue;
        }

        if (item.role === 'tool') {
            const extracted = extractToolStep(item, toolOutputMode, toolPreviewChars);
            if (format === 'jsonl') {
                const rec: ExportJsonlRecord = {
                    seq: item.seq,
                    roundId: item.roundId ?? null,
                    role: item.role,
                    kind: item.kind,
                    effective: item.effective,
                    stepId: item.stepId ?? null,
                    contentId: item.contentId,
                    modelId: null,
                    thought: null,
                    text: '',
                    toolCalls: null,
                    toolResult: extracted.summary,
                    truncated: false,
                };
                jsonlLines.push(JSON.stringify(rec));
            } else {
                sections.push(`${extracted.markdown}${reference}\n\n</details>`);
            }
            continue;
        }

        if (item.role === 'assistant') {
            const value = object(item.value);
            const modelId = extractModelId(value);
            const thought = extractModelThought(value);
            const text = extractAssistantText(value);
            const toolCalls = extractToolCalls(value);
            const renderedThought = renderThoughtMarkdown(thought, thoughtMode, item.contentId, thoughtPreviewChars);
            const renderedTools = renderToolCallsMarkdown(toolCalls);

            if (format === 'jsonl') {
                const rec: ExportJsonlRecord = {
                    seq: item.seq,
                    roundId: item.roundId ?? null,
                    role: item.role,
                    kind: item.kind,
                    effective: item.effective,
                    stepId: item.stepId ?? null,
                    contentId: item.contentId,
                    modelId,
                    thought: renderedThought.jsonlThought,
                    text,
                    toolCalls: toolCalls.length ? toolCalls : null,
                    toolResult: null,
                    truncated: false,
                };
                jsonlLines.push(JSON.stringify(rec));
            } else {
                const parts = [renderedThought.markdown, text, renderedTools].filter(part => part && part.trim().length > 0);
                const contentBlock = parts.length ? parts.join('\n\n') : '该条目保留原生结构，正文请查看原件。';
                const heading = modelId ? `### ${title}（${modelId}）` : `### ${title}`;
                sections.push(`${heading}\n\n${contentBlock}\n\n${reference}`);
            }
            continue;
        }

        const genericText = extractGenericText(item);
        if (format === 'jsonl') {
            const rec: ExportJsonlRecord = {
                seq: item.seq,
                roundId: item.roundId ?? null,
                role: item.role,
                kind: item.kind,
                effective: item.effective,
                stepId: item.stepId ?? null,
                contentId: item.contentId,
                modelId: null,
                thought: null,
                text: genericText,
                toolCalls: null,
                toolResult: null,
                truncated: false,
            };
            jsonlLines.push(JSON.stringify(rec));
        } else {
            sections.push(`### ${title}\n\n${genericText || '该条目保留原生结构，正文请查看原件。'}\n\n${reference}`);
        }
    }

    const base = {
        format,
        markdown: format === 'markdown' ? sections.join('\n\n') : '',
        ...(format === 'jsonl' ? { jsonl: jsonlLines.join('\n') } : {}),
        source: 'original_history' as const,
        conversationId: input.conversationId,
        historyEpoch: page.historyEpoch,
        appendSeq: page.appendSeq,
        viewRevision: page.viewRevision,
        snapshotCursor: input.snapshotCursor,
        observedAt: input.observedAt,
        items: page.items.map(({ value: _value, ...reference }) => reference),
        nextCursor: page.nextCursor,
        hasMore: page.hasMore,
        partial: page.hasMore || truncated.size > 0,
        truncatedContentIds: input.truncatedContentIds,
    };
    return base;
}

export async function readCompressionExport(store: Pick<StorePort, 'getRecord' | 'readArtifact'>,
    input: { conversationId: string; viewRevision: number; maxBytes: number }) {
    const state = await store.getRecord(contextStateKey(input.conversationId));
    const contentId = state?.value.viewContentId;
    if (typeof contentId !== 'string') return null;
    const chunk = await store.readArtifact({ conversationId: input.conversationId, artifactId: contentId, offset: 0, maxBytes: input.maxBytes });
    const reference = { method: 'conversations.readArtifact', conversationId: input.conversationId,
        artifactId: contentId, sha256: chunk.sha256, totalBytes: chunk.totalBytes };
    if (!chunk.complete) return { source: 'published_context_view', reference, partial: true,
        markdown: '### 压缩视图\n\n本页保留已发布压缩视图的原件引用，完整摘要可按原件分片读取。' };
    const view = object(JSON.parse(Buffer.from(chunk.dataBase64, 'base64').toString('utf8')));
    if (view.revision !== input.viewRevision) return { source: 'published_context_view', reference, partial: true,
        markdown: '### 压缩视图\n\n读取期间压缩视图版本已变化，请重新导出以读取同一版本。' };
    const nodes = (Array.isArray(view.nodes) ? view.nodes : []).map(object);
    return { source: 'published_context_view', reference, viewRevision: view.revision, partial: false,
        markdown: nodes.map(node => `### 压缩摘要${typeof node.title === 'string' ? `：${node.title}` : ''}\n\n`
            + `${typeof node.body === 'string' ? node.body : ''}\n\n来源：已发布${node.kind === 'fold' ? '折叠' : '批次'}原件，原文序号 ${String(node.firstSeq)}—${String(node.lastSeq)}`).join('\n\n') };
}
