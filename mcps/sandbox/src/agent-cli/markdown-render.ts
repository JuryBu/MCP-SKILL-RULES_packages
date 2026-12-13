import { characterCellWidth, type TerminalTextWidth } from './terminal-text.js';
import { compatibleEmojiText } from './presentation.js';
import { cleanText, graphemes, terminalSafeText } from './renderer.js';

export type StyledTone = 'normal' | 'accent' | 'muted' | 'heading' | 'code' | 'thought' | 'speakerUser' | 'speakerAssistant' | 'border' | 'tableHeader';

export interface StyledSegment {
    text: string;
    tone: StyledTone;
    bold?: boolean;
    codeBg?: boolean;
}

export interface StyledLine {
    text: string;
    segments: StyledSegment[];
    kind?: 'normal' | 'heading' | 'code' | 'thought' | 'table' | 'rule';
}

export interface MarkdownRenderOptions {
    width: number;
    textMetrics?: TerminalTextWidth;
    emojiFallback?: boolean;
    ascii?: boolean;
    collapseThought?: boolean;
}

export const THOUGHT_BLOCK_START = '[[SANDBOX_THOUGHT_BEGIN]]';
export const THOUGHT_BLOCK_END = '[[SANDBOX_THOUGHT_END]]';
export const THOUGHT_STREAM_START = '[[SANDBOX_THOUGHT_STREAM_BEGIN]]';
export const THOUGHT_SUMMARY_PREFIX = '[[SANDBOX_THOUGHT_SUMMARY]]';

function measureWidth(text: string, metrics: TerminalTextWidth): number {
    let total = 0;
    for (const part of graphemes(cleanText(text))) total += characterCellWidth(part, metrics);
    return total;
}

function mergeSegments(segments: StyledSegment[]): StyledSegment[] {
    const merged: StyledSegment[] = [];
    for (const segment of segments) {
        if (!segment.text) continue;
        const previous = merged.at(-1);
        if (previous && previous.tone === segment.tone && Boolean(previous.bold) === Boolean(segment.bold) && Boolean(previous.codeBg) === Boolean(segment.codeBg)) {
            previous.text += segment.text;
        } else {
            merged.push({ ...segment });
        }
    }
    return merged;
}

function makeLine(segments: StyledSegment[], kind: StyledLine['kind'] = 'normal'): StyledLine {
    const merged = mergeSegments(segments);
    return { text: merged.map(item => item.text).join(''), segments: merged, kind };
}

function applyEmoji(text: string, emojiFallback: boolean): string {
    return emojiFallback ? compatibleEmojiText(text) : text;
}

function findInlineCloser(safe: string, marker: string, from: number, requireNonSpaceBefore = true): number {
    let cursor = from;
    while (cursor < safe.length) {
        if (safe[cursor] === '`') {
            let ticks = 1;
            while (cursor + ticks < safe.length && safe[cursor + ticks] === '`') ticks += 1;
            const codeClose = safe.indexOf('`'.repeat(ticks), cursor + ticks);
            if (codeClose > cursor + ticks) {
                cursor = codeClose + ticks;
                continue;
            }
        }
        if (safe.startsWith(marker, cursor)) {
            if (!requireNonSpaceBefore || (cursor > from && !/\s/.test(safe[cursor - 1]))) return cursor;
            cursor += marker.length;
            continue;
        }
        cursor += 1;
    }
    return -1;
}

function parseInlineSegments(text: string, baseTone: StyledTone, baseBold: boolean, emojiFallback: boolean): StyledSegment[] {
    const safe = applyEmoji(cleanText(text), emojiFallback);
    const segments: StyledSegment[] = [];
    let index = 0;
    let plain = '';
    const flushPlain = () => {
        if (plain) { segments.push({ text: plain, tone: baseTone, bold: baseBold }); plain = ''; }
    };
    while (index < safe.length) {
        if (safe[index] === '`') {
            let ticks = 1;
            while (index + ticks < safe.length && safe[index + ticks] === '`') ticks += 1;
            const closer = safe.indexOf('`'.repeat(ticks), index + ticks);
            if (closer > index + ticks) {
                flushPlain();
                const content = safe.slice(index + ticks, closer);
                segments.push({ text: content, tone: 'code', bold: false, codeBg: true });
                index = closer + ticks;
                continue;
            }
        }
        if (safe[index] === '!' || safe[index] === '[') {
            const link = /^(!?)\[([^\]\n]+)\]\(([^)\n]*)\)/.exec(safe.slice(index));
            if (link) {
                flushPlain();
                const isImage = Boolean(link[1]);
                const label = link[2];
                const target = link[3];
                const linkTone: StyledTone = baseTone === 'thought' ? 'thought' : 'accent';
                if (isImage) {
                    const rendered = `[图片：${label}]${target ? ' ' + target : ''}`;
                    segments.push({ text: rendered, tone: linkTone, bold: baseBold });
                } else {
                    segments.push(...parseInlineSegments(label, linkTone, baseBold, false));
                    if (target && target !== label) segments.push({ text: ` (${target})`, tone: 'muted', bold: false });
                }
                index += link[0].length;
                continue;
            }
        }
        if ((safe.startsWith('***', index) || safe.startsWith('___', index)) && index + 3 < safe.length && !/\s/.test(safe[index + 3])) {
            const marker = safe.slice(index, index + 3);
            const closer = findInlineCloser(safe, marker, index + 3, true);
            if (closer > index + 3) {
                flushPlain();
                segments.push(...parseInlineSegments(safe.slice(index + 3, closer), baseTone === 'normal' ? 'accent' : baseTone, true, false));
                index = closer + 3;
                continue;
            }
        }
        if ((safe.startsWith('**', index) || safe.startsWith('__', index)) && index + 2 < safe.length && !/\s/.test(safe[index + 2])) {
            const marker = safe.slice(index, index + 2);
            const closer = findInlineCloser(safe, marker, index + 2, true);
            if (closer > index + 2) {
                flushPlain();
                segments.push(...parseInlineSegments(safe.slice(index + 2, closer), baseTone === 'normal' ? 'accent' : baseTone, true, false));
                index = closer + 2;
                continue;
            }
        }
        if (safe.startsWith('~~', index) && index + 2 < safe.length && !/\s/.test(safe[index + 2])) {
            const closer = findInlineCloser(safe, '~~', index + 2, true);
            if (closer > index + 2) {
                flushPlain();
                segments.push({ text: safe.slice(index + 2, closer), tone: 'muted', bold: baseBold });
                index = closer + 2;
                continue;
            }
        }
        if ((safe[index] === '*' || safe[index] === '_') && index + 1 < safe.length && !/\s/.test(safe[index + 1])) {
            const marker = safe[index];
            const previousChar = index > 0 ? safe[index - 1] : '';
            const needsBoundary = marker === '_';
            if (!needsBoundary || !/[\p{L}\p{N}]/u.test(previousChar)) {
                const closer = findInlineCloser(safe, marker, index + 1, true);
                const nextChar = closer >= 0 && closer + 1 < safe.length ? safe[closer + 1] : '';
                if (closer > index + 1 && (!needsBoundary || !/[\p{L}\p{N}]/u.test(nextChar))) {
                    flushPlain();
                    segments.push(...parseInlineSegments(safe.slice(index + 1, closer), baseTone, baseBold, false));
                    index = closer + 1;
                    continue;
                }
            }
        }
        plain += safe[index];
        index += 1;
    }
    flushPlain();
    return mergeSegments(segments);
}

function wrapSegments(segments: StyledSegment[], width: number, metrics: TerminalTextWidth, continuationPrefix: StyledSegment[] = [], kind: StyledLine['kind'] = 'normal'): StyledLine[] {
    const safeWidth = Math.max(1, Math.floor(width));
    const prefixWidth = continuationPrefix.reduce((sum, seg) => sum + measureWidth(seg.text, metrics), 0);
    const lines: StyledLine[] = [];
    let current: StyledSegment[] = [];
    let used = 0;

    const pushLine = () => {
        lines.push(makeLine(current, kind));
        current = continuationPrefix.map(seg => ({ ...seg }));
        used = prefixWidth;
    };

    for (const seg of segments) {
        for (const part of graphemes(cleanText(seg.text))) {
            const size = characterCellWidth(part, metrics);
            if (used + size > safeWidth && current.length > (lines.length ? continuationPrefix.length : 0)) {
                pushLine();
            }
            const last = current.at(-1);
            if (last && last.tone === seg.tone && Boolean(last.bold) === Boolean(seg.bold) && Boolean(last.codeBg) === Boolean(seg.codeBg)) {
                last.text += part;
            } else {
                current.push({ text: part, tone: seg.tone, bold: seg.bold, codeBg: seg.codeBg });
            }
            used += size;
        }
    }
    if (!lines.length || current.length > (lines.length ? continuationPrefix.length : 0)) {
        lines.push(makeLine(current, kind));
    }
    return lines;
}

function isTableSeparator(line: string): boolean {
    return /^\s*\|?\s*:?-{1,}:?\s*(?:\|\s*:?-{1,}:?\s*)+\|?\s*$/.test(line);
}

function splitTableRow(line: string): string[] | null {
    const trimmed = line.trim();
    if (!trimmed.includes('|')) return null;
    const stripped = trimmed.replace(/^\|/, '').replace(/\|$/, '');
    const cells: string[] = [];
    let current = '';
    for (let index = 0; index < stripped.length; index += 1) {
        if (stripped[index] === '`') {
            let ticks = 1;
            while (index + ticks < stripped.length && stripped[index + ticks] === '`') ticks += 1;
            const closer = stripped.indexOf('`'.repeat(ticks), index + ticks);
            if (closer > index + ticks) {
                current += stripped.slice(index, closer + ticks);
                index = closer + ticks - 1;
                continue;
            }
        }
        if (stripped[index] === '\\' && stripped[index + 1] === '|') {
            current += '|';
            index += 1;
        } else if (stripped[index] === '|') {
            cells.push(current.trim());
            current = '';
        } else {
            current += stripped[index];
        }
    }
    cells.push(current.trim());
    return cells.length >= 2 ? cells : null;
}

function padSegments(segments: StyledSegment[], targetWidth: number, metrics: TerminalTextWidth): StyledSegment[] {
    const width = segments.reduce((sum, seg) => sum + measureWidth(seg.text, metrics), 0);
    if (width >= targetWidth) return segments;
    return mergeSegments([...segments, { text: ' '.repeat(targetWidth - width), tone: 'normal' }]);
}

function renderTableBlock(rawRows: string[][], hasHeader: boolean, options: MarkdownRenderOptions): StyledLine[] {
    const metrics = options.textMetrics ?? 'narrow';
    const emojiFallback = Boolean(options.emojiFallback);
    const ascii = Boolean(options.ascii);
    const maxWidth = Math.max(8, Math.floor(options.width));
    const columns = Math.max(...rawRows.map(row => row.length));
    const normalized = rawRows.map(row => Array.from({ length: columns }, (_, index) => row[index] ?? ''));
    const parsedRows = normalized.map((row, rowIndex) => row.map(cell =>
        parseInlineSegments(cell, hasHeader && rowIndex === 0 ? 'tableHeader' : 'normal', hasHeader && rowIndex === 0, emojiFallback)));

    const chromeWidth = columns * 3 + 1;
    // If too many columns cannot fit within viewport width even at 2 chars per cell, render compact row cards cleanly without overflowing
    if (chromeWidth + columns * 2 > maxWidth) {
        const headerNames = hasHeader ? parsedRows[0].map(segs => segs.map(s => s.text).join('')) : [];
        const bodyRows = hasHeader ? parsedRows.slice(1) : parsedRows;
        const output: StyledLine[] = [];
        bodyRows.forEach((row, rowIndex) => {
            const rowSegs: StyledSegment[] = [{ text: ascii ? `- #${rowIndex + 1} ` : `• #${rowIndex + 1} `, tone: 'accent', bold: true }];
            row.forEach((cellSegs, col) => {
                if (col > 0) rowSegs.push({ text: ' · ', tone: 'border' });
                if (headerNames[col]) rowSegs.push({ text: headerNames[col] + '：', tone: 'tableHeader', bold: true });
                rowSegs.push(...cellSegs);
            });
            output.push(...wrapSegments(rowSegs, maxWidth, metrics, [{ text: '  ', tone: 'normal' }], 'table'));
        });
        return output;
    }

    const naturalWidths = Array.from({ length: columns }, (_, col) =>
        Math.max(2, ...parsedRows.map(row => row[col].reduce((sum, seg) => sum + measureWidth(seg.text, metrics), 0))));
    const available = maxWidth - chromeWidth;
    const totalNatural = naturalWidths.reduce((sum, value) => sum + value, 0);
    const widths = [...naturalWidths];
    if (totalNatural > available) {
        const minCol = Math.max(2, Math.min(6, Math.floor(available / columns)));
        let remaining = available;
        for (let col = 0; col < columns; col += 1) {
            widths[col] = Math.max(minCol, Math.floor(naturalWidths[col] * available / totalNatural));
            remaining -= widths[col];
        }
        while (remaining < 0) {
            let widest = 0;
            for (let col = 1; col < columns; col += 1) if (widths[col] > widths[widest]) widest = col;
            if (widths[widest] <= 2) break;
            widths[widest] -= 1;
            remaining += 1;
        }
        for (let col = 0; remaining > 0; col = (col + 1) % columns) {
            if (widths[col] < naturalWidths[col]) { widths[col] += 1; remaining -= 1; }
            else if (widths.every((value, idx) => value >= naturalWidths[idx])) break;
        }
    }

    const box = ascii
        ? { tl: '+', tm: '+', tr: '+', ml: '+', mm: '+', mr: '+', bl: '+', bm: '+', br: '+', h: '-', v: '|' }
        : { tl: '┌', tm: '┬', tr: '┐', ml: '├', mm: '┼', mr: '┤', bl: '└', bm: '┴', br: '┘', h: '─', v: '│' };
    const borderLine = (left: string, mid: string, right: string): StyledLine =>
        makeLine([{ text: left + widths.map(w => box.h.repeat(w + 2)).join(mid) + right, tone: 'border' }], 'table');

    const output: StyledLine[] = [borderLine(box.tl, box.tm, box.tr)];
    parsedRows.forEach((row, rowIndex) => {
        const wrappedCells = row.map((cellSegments, col) => wrapSegments(cellSegments, widths[col], metrics, [], 'table'));
        const rowHeight = Math.max(1, ...wrappedCells.map(lines => lines.length));
        for (let sub = 0; sub < rowHeight; sub += 1) {
            const segments: StyledSegment[] = [{ text: box.v, tone: 'border' }];
            for (let col = 0; col < columns; col += 1) {
                const cellLine = wrappedCells[col][sub]?.segments ?? [];
                segments.push({ text: ' ', tone: 'normal' }, ...padSegments(cellLine, widths[col], metrics), { text: ' ', tone: 'normal' }, { text: box.v, tone: 'border' });
            }
            output.push(makeLine(segments, 'table'));
        }
        if (hasHeader && rowIndex === 0 && parsedRows.length > 1) {
            output.push(borderLine(box.ml, box.mm, box.mr));
        }
    });
    output.push(borderLine(box.bl, box.bm, box.br));
    return output;
}

export function renderStyledMarkdownLines(source: readonly string[] | string, options: MarkdownRenderOptions): StyledLine[] {
    const metrics = options.textMetrics ?? 'narrow';
    const emojiFallback = Boolean(options.emojiFallback);
    const ascii = Boolean(options.ascii);
    const width = Math.max(8, Math.floor(options.width));
    const rawLines = terminalSafeText(typeof source === 'string' ? source : source.join('\n')).split('\n');
    const output: StyledLine[] = [];
    let fence: { marker: string; length: number } | undefined;
    let inThought = false;
    const bar = ascii ? '| ' : '│ ';

    let index = 0;
    while (index < rawLines.length) {
        let line = rawLines[index];
        // Detach leading speaker prefix when a message begins directly with a block construct (thought, fence, table)
        if (!fence && !inThought) {
            const leadSpeaker = /^(你：|助手：)(.+)$/.exec(line);
            if (leadSpeaker) {
                const rest = leadSpeaker[2];
                const restIsThought = rest === THOUGHT_BLOCK_START || rest === THOUGHT_STREAM_START || rest.startsWith(THOUGHT_SUMMARY_PREFIX);
                const restIsFence = /^ {0,3}(`{3,}|~{3,})/.test(rest);
                const restIsTable = Boolean(splitTableRow(rest) && index + 1 < rawLines.length && isTableSeparator(rawLines[index + 1]));
                if (restIsThought || restIsFence || restIsTable) {
                    const speakerTone: StyledTone = leadSpeaker[1] === '你：' ? 'speakerUser' : 'speakerAssistant';
                    output.push(makeLine([{ text: leadSpeaker[1], tone: speakerTone, bold: true }], 'normal'));
                    line = rest;
                }
            }
        }
        const thoughtStartMatch = !fence ? /^(\[\[SANDBOX_THOUGHT_BEGIN\]\]|\[\[SANDBOX_THOUGHT_STREAM_BEGIN\]\])$/.exec(line) : null;
        if (thoughtStartMatch) {
            const marker = thoughtStartMatch[1];
            const streamingThought = marker === THOUGHT_STREAM_START;
            const thoughtLines: string[] = [];
            let scan = index + 1;
            let closed = false;
            while (scan < rawLines.length) {
                if (rawLines[scan] === THOUGHT_BLOCK_END) { closed = true; break; }
                if (/^(你：|助手：)/.test(rawLines[scan])) break;
                thoughtLines.push(rawLines[scan]);
                scan += 1;
            }
            if (!streamingThought && options.collapseThought === true && closed) {
                const joined = thoughtLines.join('\n').trim();
                const nonEmptyLines = thoughtLines.map(item => item.trim()).filter(Boolean);
                const firstLine = nonEmptyLines[0] ?? '';
                const hasMoreLines = nonEmptyLines.length > 1;
                const previewParts = graphemes(applyEmoji(cleanText(firstLine.replace(/\s+/g, ' ')), emojiFallback));
                const truncated = previewParts.length > 42;
                const snippet = (truncated ? previewParts.slice(0, 42).join('') : previewParts.join('')) + (truncated || hasMoreLines ? '…' : '');
                const summary = `思考过程（${joined.length}字 · Alt+T展开）${snippet ? '：' + snippet : ''}`;
                output.push(...wrapSegments([{ text: (ascii ? '> ' : '▸ ') + summary, tone: 'thought' }], width, metrics, [{ text: '  ', tone: 'thought' }], 'thought'));
                index = scan + 1;
                continue;
            }
            inThought = true;
            const title = streamingThought ? (ascii ? '-- 正在思考 --' : '╭─ 正在思考') : (ascii ? '-- 思考过程 (Alt+T收起) --' : '╭─ 思考过程 · Alt+T收起');
            output.push(makeLine([{ text: title, tone: 'thought', bold: true }], 'thought'));
            index += 1;
            continue;
        }
        if (!fence && line === THOUGHT_BLOCK_END) {
            if (inThought) {
                inThought = false;
                output.push(makeLine([{ text: ascii ? '--------------' : '╰──────────', tone: 'thought' }], 'thought'));
            }
            index += 1;
            continue;
        }
        if (!fence && line.startsWith(THOUGHT_SUMMARY_PREFIX)) {
            const summary = applyEmoji(cleanText(line.slice(THOUGHT_SUMMARY_PREFIX.length)), emojiFallback);
            output.push(...wrapSegments([{ text: (ascii ? '> ' : '▸ ') + summary, tone: 'thought' }], width, metrics, [{ text: '  ', tone: 'thought' }], 'thought'));
            index += 1;
            continue;
        }
        if (inThought) {
            if (/^(你：|助手：)/.test(line)) {
                inThought = false;
                output.push(makeLine([{ text: ascii ? '--------------' : '╰──────────', tone: 'thought' }], 'thought'));
                continue;
            }
            const safeThought = applyEmoji(cleanText(line), emojiFallback);
            const prefix: StyledSegment[] = [{ text: bar, tone: 'thought' }];
            if (!safeThought) output.push(makeLine(prefix, 'thought'));
            else output.push(...wrapSegments([...prefix, { text: safeThought, tone: 'thought' }], width, metrics, prefix, 'thought'));
            index += 1;
            continue;
        }

        const delimiter = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
        if (delimiter && (!fence || delimiter[1][0] === fence.marker && delimiter[1].length >= fence.length && !delimiter[2].trim())) {
            if (fence) {
                fence = undefined;
                output.push(makeLine([{ text: ascii ? '+--- 代码结束 ---' : '╰─── 代码结束', tone: 'border' }], 'code'));
            } else {
                fence = { marker: delimiter[1][0], length: delimiter[1].length };
                const language = delimiter[2].trim();
                output.push(makeLine([{ text: (ascii ? '+--- 代码' : '╭─── 代码') + (language ? ' ' + language : ''), tone: 'muted' }], 'code'));
            }
            index += 1;
            continue;
        }
        if (fence) {
            const codeLine = applyEmoji(line.replace(/\t/g, '    '), emojiFallback);
            const prefix: StyledSegment[] = [{ text: bar, tone: 'border' }];
            const body: StyledSegment[] = [{ text: codeLine || ' ', tone: 'code', codeBg: true }];
            output.push(...wrapSegments([...prefix, ...body], width, metrics, prefix, 'code'));
            index += 1;
            continue;
        }

        // Detect Markdown table block: header row + separator row (+ optional body rows)
        const maybeHeader = splitTableRow(line);
        if (maybeHeader && index + 1 < rawLines.length && isTableSeparator(rawLines[index + 1])) {
            const rows: string[][] = [maybeHeader];
            index += 2;
            while (index < rawLines.length) {
                if (isTableSeparator(rawLines[index])) { index += 1; continue; }
                const parsedRow = splitTableRow(rawLines[index]);
                if (!parsedRow) break;
                rows.push(parsedRow);
                index += 1;
            }
            output.push(...renderTableBlock(rows, true, { width, textMetrics: metrics, emojiFallback, ascii }));
            continue;
        }

        // Horizontal rule
        if (/^\s*(?:---+|\*\*\*+|___+)\s*$/.test(line)) {
            const ruleChar = ascii ? '-' : '─';
            output.push(makeLine([{ text: ruleChar.repeat(Math.min(width, 36)), tone: 'border' }], 'rule'));
            index += 1;
            continue;
        }

        // Speaker + optional heading
        const speakerMatch = /^(你：|助手：)(.*)$/.exec(line);
        if (speakerMatch) {
            const speaker = speakerMatch[1];
            const rest = speakerMatch[2];
            const speakerTone: StyledTone = speaker === '你：' ? 'speakerUser' : 'speakerAssistant';
            const headingInSpeaker = /^\s*#{1,6}\s+(.*?)(?:\s+#+\s*)?$/.exec(rest);
            if (headingInSpeaker) {
                const segs: StyledSegment[] = [{ text: speaker, tone: speakerTone, bold: true }, ...parseInlineSegments(headingInSpeaker[1], 'heading', true, emojiFallback)];
                output.push(...wrapSegments(segs, width, metrics, [], 'heading'));
            } else {
                const segs: StyledSegment[] = [{ text: speaker, tone: speakerTone, bold: true }, ...parseInlineSegments(rest, 'normal', false, emojiFallback)];
                output.push(...wrapSegments(segs, width, metrics, [], 'normal'));
            }
            index += 1;
            continue;
        }

        // Standalone Markdown heading
        const headingMatch = /^ {0,3}(#{1,6})\s+(.*?)(?:\s+#+\s*)?$/.exec(line);
        if (headingMatch) {
            const segs = parseInlineSegments(headingMatch[2], 'heading', true, emojiFallback);
            output.push(...wrapSegments(segs, width, metrics, [], 'heading'));
            index += 1;
            continue;
        }

        // Blockquote
        const quoteMatch = /^ {0,3}>\s?(.*)$/.exec(line);
        if (quoteMatch) {
            const prefix: StyledSegment[] = [{ text: bar, tone: 'muted' }];
            output.push(...wrapSegments([...prefix, ...parseInlineSegments(quoteMatch[1], 'muted', false, emojiFallback)], width, metrics, prefix, 'normal'));
            index += 1;
            continue;
        }

        // Bullet or numbered list
        const listMatch = /^( {0,6})([-*+]|\d+\.)\s+(.*)$/.exec(line);
        if (listMatch) {
            const indent = listMatch[1];
            const bullet = /^\d+\.$/.test(listMatch[2]) ? listMatch[2] + ' ' : (ascii ? '- ' : '• ');
            const prefixText = indent + bullet;
            const contText = ' '.repeat(measureWidth(prefixText, metrics));
            const segs: StyledSegment[] = [{ text: prefixText, tone: 'accent', bold: true }, ...parseInlineSegments(listMatch[3], 'normal', false, emojiFallback)];
            output.push(...wrapSegments(segs, width, metrics, [{ text: contText, tone: 'normal' }], 'normal'));
            index += 1;
            continue;
        }

        // Plain paragraph (join accidental single-line bold/inline spans if unbroken on this line)
        if (!line.trim()) {
            output.push(makeLine([], 'normal'));
            index += 1;
            continue;
        }
        output.push(...wrapSegments(parseInlineSegments(line, 'normal', false, emojiFallback), width, metrics, [], 'normal'));
        index += 1;
    }

    return output;
}
