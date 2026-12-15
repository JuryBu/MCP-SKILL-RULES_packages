import { graphemes, terminalSafeText } from './renderer.js';
import { THOUGHT_BLOCK_END, THOUGHT_BLOCK_START, THOUGHT_SUMMARY_PREFIX } from './markdown-render.js';
export { markdownDisplayLines, compatibleEmojiText, type TranscriptDisplayOptions } from './presentation.js';

export const MAX_TRANSCRIPT_CHARACTERS = 256 * 1024;
export const TRANSCRIPT_HISTORY_LIMITS = Object.freeze({ pages: 4, itemsPerPage: 100, pageBytes: 128 * 1024, artifactReads: 4, artifactBytes: 1024 * 1024, artifactItemBytes: 512 * 1024 });

export interface HistoryDisplayOptions {
    showThought?: boolean;
}

export function appendTranscriptLines(previous: readonly string[], text: string, replace = false): string[] {
    const lines = [...(replace ? [] : previous), ...(!replace && previous.length ? [''] : []), ...terminalSafeText(text).split('\n')];
    let characters = 0;
    let start = lines.length;
    while (start > 0 && lines.length - start < 2000) {
        const length = lines[start - 1].length + 1;
        if (characters + length > MAX_TRANSCRIPT_CHARACTERS) break;
        characters += length;
        start -= 1;
    }
    return start === lines.length ? [lines.at(-1)!.slice(-MAX_TRANSCRIPT_CHARACTERS)] : lines.slice(start);
}

function record(value: unknown): Record<string, unknown> {
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

export function historyMessage(item: Record<string, unknown>, options: HistoryDisplayOptions = {}): string | undefined {
    const value = record(item.value);
    if (item.role === 'user') {
        const text = typeof value.text === 'string' ? value.text : '';
        const references = Array.isArray(value.references) ? value.references.length : 0;
        return text || references ? terminalSafeText('你：' + text + (references ? `\n[引用材料 ${references}份]` : '')) : undefined;
    }
    if (item.role !== 'assistant') return undefined;
    const text = modelHistoryText(value, options);
    return text ? terminalSafeText('助手：' + text) : undefined;
}

export function formatThoughtBlock(thought: string, expanded: boolean): string {
    const clean = terminalSafeText(thought).trim();
    if (!clean) return '';
    if (expanded) return `${THOUGHT_BLOCK_START}\n${clean}\n${THOUGHT_BLOCK_END}`;
    const nonEmptyLines = clean.split('\n').map(item => item.trim()).filter(Boolean);
    const firstLine = nonEmptyLines[0] ?? '';
    const hasMoreLines = nonEmptyLines.length > 1;
    const previewParts = graphemes(firstLine.replace(/\s+/g, ' '));
    const truncated = previewParts.length > 42;
    const snippet = (truncated ? previewParts.slice(0, 42).join('') : previewParts.join('')) + (truncated || hasMoreLines ? '…' : '');
    return `${THOUGHT_SUMMARY_PREFIX}思考过程（${clean.length}字 · Alt+T展开）：${snippet}`;
}

export function extractModelThoughtText(value: Record<string, unknown>): string {
    const response = record(value.response);
    const blocks = Array.isArray(response.blocks) ? response.blocks.map(record) : [];
    const fromBlocks = blocks
        .filter(block => block.thought === true && typeof block.text === 'string')
        .map(block => String(block.text))
        .join('');
    if (fromBlocks.trim()) return terminalSafeText(fromBlocks).trim();
    const streamDisplayThought = record(record(response.raw).stream).displayThought;
    if (typeof streamDisplayThought === 'string' && streamDisplayThought.trim()) return terminalSafeText(streamDisplayThought).trim();
    const responseDisplayThought = response.displayThought;
    if (typeof responseDisplayThought === 'string' && responseDisplayThought.trim()) return terminalSafeText(responseDisplayThought).trim();
    return '';
}

export function modelAnswerText(value: Record<string, unknown>): string | undefined {
    const response = record(value.response);
    const blocks = Array.isArray(response.blocks) ? response.blocks.map(record) : [];
    const text = blocks.filter(block => !block.thought && ['text', 'refusal'].includes(String(block.type)) && typeof block.text === 'string').map(block => block.text).join('');
    const media = blocks.filter(block => !block.thought && ['image', 'audio', 'video', 'file'].includes(String(block.type)));
    const sections = [text, ...media.map(block => `[${String(block.mime ?? block.type)} · 可从产物与原件入口读取]`)].filter(Boolean);
    if (!sections.length && typeof value.text === 'string') sections.push(value.text);
    if (!sections.length) return undefined;
    return terminalSafeText(sections.join('\n') + (response.complete === false ? '\n[该次供应商回复未完整]' : ''));
}

export function modelHistoryText(value: Record<string, unknown>, options: HistoryDisplayOptions = {}): string | undefined {
    const response = record(value.response);
    const blocks = Array.isArray(response.blocks) ? response.blocks.map(record) : [];
    const thought = extractModelThoughtText(value);
    const text = blocks.filter(block => !block.thought && ['text', 'refusal'].includes(String(block.type)) && typeof block.text === 'string').map(block => block.text).join('');
    const media = blocks.filter(block => !block.thought && ['image', 'audio', 'video', 'file'].includes(String(block.type)));
    const thoughtSection = thought ? formatThoughtBlock(thought, options.showThought !== false) : '';
    const toolCalls = Array.isArray(response.toolCalls) ? response.toolCalls.map(record) : [];
    const toolCallNames = toolCalls.map(call => typeof call.name === 'string' && call.name ? call.name : '').filter(Boolean);
    const sections = [thoughtSection, text, ...media.map(block => `[${String(block.mime ?? block.type)} · 可从产物与原件入口读取]`)].filter(Boolean);
    if (!sections.length && typeof value.text === 'string') sections.push(value.text);
    if (!sections.length && toolCallNames.length) sections.push(`[调用工具：${toolCallNames.join('、')}]`);
    if (!sections.length) return undefined;
    return terminalSafeText(sections.join('\n') + (response.complete === false ? '\n[该次供应商回复未完整]' : ''));
}
