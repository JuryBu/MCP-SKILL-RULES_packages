import fs from "node:fs";
import { createHash } from "node:crypto";
import { setImmediate } from "node:timers/promises";
import { streamCodexHistoryArchive, type CodexHistoryArchiveOptions } from "./codex-history-archive.js";
import { readCodexStreamingSessionMeta, resolveCodexStreamingHistorySource, type CodexStreamingHistorySource, type CodexStreamingHistorySegment, type CodexStreamingHistoryPosition } from "./codex-history-source.js";
import { createCodexHistoryWindowSourceGuard, type CodexWindowProofs } from "./codex-history-stream-proof.js";
import { pageActivity, personalPageBoundary, verifyPersonalPage, type CodexEarlierAnchor } from "./codex-personal-pages.js";
import { CODEX_JSONL_COMPACTION_RECORD_BYTES, codexJsonlRecordByteLimit } from "./codex-jsonl-record-limit.js";
import { CODEX_PERSONAL_COMPACTION_BYTES, CODEX_PERSONAL_COMPACTION_RECORD_BYTES } from "./codex-interaction-window.js";
import { createCodexCorpusCollector, codexCorpusThreadOrigin, type CodexCorpusInputProjection, type CodexCorpusThreadOrigin } from "./conversation-corpus-reader-projection.js";
import type { CodexInteractionView, CodexPersonalCoverage, CorpusMessage, CorpusMessageRole } from "./conversation-corpus-types.js";
import type { ConversationRound } from "./trajectory.js";
import { CODEX_PERSONAL_RECORD_BYTES, CODEX_PERSONAL_SCAN_BYTES, CODEX_PERSONAL_SCAN_RECORDS, containsRequestedCodexInteractions, selectCodexInteractionRows } from "./codex-interaction-window.js";
import { CODEX_NON_USER_CONTENT, classifyBoundCodexUserInput, consecutiveCodexInputRecords, hasCodexLiteralUserContent, isCodexStructuredNonUserContent,
    matchCodexUserInputPair, matchesCodexUserMessageMirror, readCodexComposerTurn, UNKNOWN_CODEX_INTERACTION,
    type CodexBoundUserInput, type CodexBridgeOriginLookup, type CodexComposerTurn } from "./codex-interaction-origin.js";

export type CodexHistoryWindowRound = ConversationRound;
export interface CodexHistoryWindowRow { round: number; canonical: ConversationRound; messages: CorpusMessage[] }
export interface CodexHistoryWindowProgress { phase: "reading" | "ready" | "complete"; bytesRead: number; recordsRead: number; segmentsRead: number; roundsReady: number }
export interface CodexHistoryWindowRange {
    childOrigin?: CodexCorpusThreadOrigin;
    source: { conversationId: string; host: "codex"; revision: string; snapshot: CodexStreamingHistorySource };
    rangeId: string;
    publication: "replace" | "append";
    deduplicateBy: "message.id";
    direction: "latest" | "oldest";
    rounds: CodexHistoryWindowRound[];
    rows: CodexHistoryWindowRow[];
    messages: CorpusMessage[];
    anchor: { first?: CodexStreamingHistoryPosition; last?: CodexStreamingHistoryPosition };
    coverage: { kind: "chunk-local"; startRound: number; endRound: number; requestedRounds: number; requestedRangeComplete: boolean; historyStartReached: boolean; snapshotEndReached: boolean; openAtSnapshot: boolean; absoluteEndRound?: number };
    interactionCoverage?: CodexPersonalCoverage;
    earlierAnchor?: CodexEarlierAnchor;
    canonicalSha256: string;
    progress: CodexHistoryWindowProgress;
}
export interface CodexHistoryWindowOptions {
    conversationId: string;
    sourcePath?: string;
    source?: CodexStreamingHistorySource;
    roots?: string[];
    pathsByRolloutId?: Map<string, string[]>;
    cwd?: string;
    direction?: "latest" | "oldest";
    maxRounds?: number;
    rangeRounds?: number;
    continueHistory?: boolean;
    fillRequestedRange?: boolean;
    messageRoles?: CorpusMessageRole[];
    directChild?: CodexCorpusThreadOrigin;
    interactionView?: CodexInteractionView;
    earlierAnchor?: CodexEarlierAnchor;
    headerRetry?: { used: boolean };
    interactionRecordBudget?: number;
    interactionBodyBudget?: number;
    interactionCompactionBudget?: number;
    bridgeOriginLookup?: CodexBridgeOriginLookup;
    archive?: CodexHistoryArchiveOptions;
    maxRecordBytes?: number;
    maxReadBytes?: number;
    isCancelled?: () => boolean;
    onRange?: (range: CodexHistoryWindowRange) => void | Promise<void>;
    onProgress?: (progress: CodexHistoryWindowProgress) => void | Promise<void>;
}

interface WindowEntry { event: any; position: CodexStreamingHistoryPosition }
interface RecordSlice { raw: Buffer; startByte: number; endByte: number; terminated: boolean }
const sha256 = (value: string | Buffer): string => createHash("sha256").update(value).digest("hex");
const utf8 = new TextDecoder("utf-8", { fatal: true });

class CodexPersonalScanLimit extends Error {
    constructor(readonly limit: NonNullable<CodexPersonalCoverage["limit"]>) { super(`Codex personal scan ${limit} limit`); }
}

function checkWindowLimit(options: CodexHistoryWindowOptions, limit: "bytes" | "record-size"): never {
    if (options.interactionView === "personal") throw new CodexPersonalScanLimit(limit);
    throw new Error(`Codex window ${limit === "bytes" ? "read" : "record"} byte limit`);
}

function canonicalJson(value: unknown): string {
    const order = (input: any): any => Array.isArray(input) ? input.map(order) : input && typeof input === "object" ? Object.fromEntries(Object.keys(input).sort().map(key => [key, order(input[key])])) : input;
    return JSON.stringify(order(JSON.parse(JSON.stringify(value))));
}

export function hashCodexHistoryWindowCanonical(messages: readonly CorpusMessage[]): string {
    return sha256(canonicalJson(messages));
}

function cancelled(options: CodexHistoryWindowOptions): void {
    if (options.isCancelled?.() || options.archive?.isCancelled?.()) throw new Error("Codex window read cancelled");
}

function parse(record: RecordSlice): any {
    let text: string;
    try { text = utf8.decode(record.raw).replace(/^\uFEFF/u, ""); }
    catch (error) { throw new Error(`Invalid Codex window UTF-8 at byte ${record.startByte}`, { cause: error }); }
    try { return JSON.parse(text); }
    catch (error) { throw new Error(`Invalid Codex window JSON at byte ${record.startByte}`, { cause: error }); }
}

async function headerMetadata(segment: CodexStreamingHistorySegment, options: CodexHistoryWindowOptions): Promise<Record<string, unknown>> {
    if (/\.zst$/iu.test(segment.path)) return readCodexStreamingSessionMeta(segment.path, options.archive);
    const descriptor = fs.openSync(segment.path, "r");
    const pieces: Buffer[] = [];
    let length = 0;
    try {
        while (length < Math.min(segment.physical.size, 4 * 1024 ** 2)) {
            cancelled(options);
            const block = Buffer.allocUnsafe(Math.min(65536, segment.physical.size - length));
            const count = fs.readSync(descriptor, block, 0, block.length, length);
            if (!count) break;
            const newline = block.subarray(0, count).indexOf(10);
            const piece = block.subarray(0, newline < 0 ? count : newline);
            pieces.push(piece); length += piece.length;
            if (newline >= 0) {
                const raw = Buffer.concat(pieces, length);
                const event = parse({ raw, startByte: 0, endByte: length + 1, terminated: true });
                if (event.type !== "session_meta" || event.payload?.id !== options.conversationId || sha256(raw) !== segment.headerSha256 || event.ordinal !== undefined && event.ordinal !== segment.startOrdinal) throw new Error("Codex window header mismatch");
                return event.payload;
            }
        }
        throw new Error("Codex window has no complete bounded header");
    } finally { fs.closeSync(descriptor); }
}

function slim(event: any, roles: readonly CorpusMessageRole[]): any {
    if (roles.includes("tool")) return event;
    const payload = event.payload || {};
    if (event.type === "compacted") return { ...event, payload: { ...payload, replacement_history: undefined } };
    const responseActivity = event.type === "response_item" && ["reasoning", "function_call", "custom_tool_call", "function_call_output", "custom_tool_call_output"].includes(payload.type);
    const eventActivity = event.type === "event_msg" && ["agent_reasoning", "mcp_tool_call_end", "exec_command_end", "patch_apply_end", "token_count"].includes(payload.type);
    if (responseActivity || eventActivity) return { ...event, payload: { type: payload.type, ...(payload.changes && Object.keys(payload.changes).length ? { changes: { activity: {} } } : {}) } };
    return event;
}

function* reverseRecords(segment: CodexStreamingHistorySegment, progress: CodexHistoryWindowProgress, options: CodexHistoryWindowOptions): Generator<RecordSlice> {
    const descriptor = fs.openSync(segment.path, "r");
    let cursor = segment.endByte ?? segment.physical.size;
    let endByte = cursor;
    let terminated = false;
    let parts: Buffer[] = [];
    let length = 0;
    try {
        while (cursor > 0) {
            cancelled(options);
            const remaining = (options.maxReadBytes ?? 8 * 1024 ** 3) - progress.bytesRead;
            if (options.interactionView === "personal" && remaining <= 0) checkWindowLimit(options, "bytes");
            const start = Math.max(0, cursor - Math.min(1024 * 1024, options.interactionView === "personal" ? remaining : Infinity));
            const block = Buffer.allocUnsafe(cursor - start);
            if (progress.bytesRead + block.length > (options.maxReadBytes ?? 8 * 1024 ** 3)) checkWindowLimit(options, "bytes");
            if (fs.readSync(descriptor, block, 0, block.length, start) !== block.length) throw new Error("Codex window short read");
            progress.bytesRead += block.length;
            let right = block.length;
            while (right > 0) {
                const index = block.lastIndexOf(10, right - 1);
                if (index < 0) break;
                const piece = block.subarray(index + 1, right);
                if (piece.length) { parts.push(Buffer.from(piece)); length += piece.length; }
                if (length > (options.maxRecordBytes ?? 256 * 1024 ** 2)) checkWindowLimit(options, "record-size");
                if (length) yield { raw: parts.length === 1 ? parts[0]! : Buffer.concat(parts.reverse(), length), startByte: start + index + 1, endByte, terminated };
                parts = []; length = 0;
                endByte = start + index + 1;
                terminated = true;
                right = index;
            }
            if (right > 0) { parts.push(Buffer.from(block.subarray(0, right))); length += right; }
            if (length > (options.maxRecordBytes ?? 256 * 1024 ** 2)) checkWindowLimit(options, "record-size");
            cursor = start;
        }
        if (length) yield { raw: Buffer.concat(parts.reverse(), length), startByte: 0, endByte, terminated };
    } finally { fs.closeSync(descriptor); }
}

async function* forwardRecords(segment: CodexStreamingHistorySegment, progress: CodexHistoryWindowProgress, options: CodexHistoryWindowOptions): AsyncGenerator<RecordSlice> {
    const compressed = /\.zst$/iu.test(segment.path);
    let archiveComplete = false;
    const end = segment.endByte ?? segment.physical.size;
    const input = compressed ? streamCodexHistoryArchive(segment.path, { ...options.archive, isCancelled: () => Boolean(options.isCancelled?.() || options.archive?.isCancelled?.()), onComplete: () => { archiveComplete = true; } }) : fs.createReadStream(segment.path, { start: 0, end: Math.max(0, end - 1), highWaterMark: 1024 * 1024 });
    let parts: Buffer[] = [];
    let length = 0;
    let byte = 0;
    let consumed = 0;
    try {
        for await (const value of input) {
            cancelled(options);
            const block = value as Buffer;
            if (progress.bytesRead + block.length > (options.maxReadBytes ?? 8 * 1024 ** 3)) checkWindowLimit(options, "bytes");
            progress.bytesRead += block.length;
            const selected = segment.endByte === undefined ? block : block.subarray(0, Math.max(0, segment.endByte - consumed));
            consumed += block.length;
            let cursor = 0;
            for (let index = 0; index < selected.length; index += 1) {
                if (selected[index] !== 10) continue;
                const piece = selected.subarray(cursor, index);
                const raw = length ? Buffer.concat([...parts, piece], length + piece.length) : piece;
                if (raw.length > (options.maxRecordBytes ?? 256 * 1024 ** 2)) checkWindowLimit(options, "record-size");
                if (raw.length) yield { raw, startByte: byte, endByte: byte + raw.length + 1, terminated: true };
                byte += raw.length + 1;
                parts = []; length = 0; cursor = index + 1;
            }
            if (cursor < selected.length) { const piece = Buffer.from(selected.subarray(cursor)); parts.push(piece); length += piece.length; }
            if (length > (options.maxRecordBytes ?? 256 * 1024 ** 2)) checkWindowLimit(options, "record-size");
        }
        if (length) yield { raw: Buffer.concat(parts, length), startByte: byte, endByte: byte + length, terminated: false };
        if (compressed && !archiveComplete) throw new Error("Codex window archive verification missing");
        if (segment.endByte !== undefined && byte + length !== segment.endByte) throw new Error("Codex window adopted byte boundary mismatch");
    } finally { if (!compressed) (input as fs.ReadStream).destroy(); }
}

function codexInputContext(start: WindowEntry | undefined, next: WindowEntry, binding?: CodexBoundUserInput): boolean | "steered" {
    if (!binding) return false;
    if (!start || start.event.type !== "event_msg" || start.event.payload?.type !== "task_started") return "steered";
    if (start.event.ordinal !== start.position.ordinal || !consecutiveCodexInputRecords(start, next)) return false;
    const payload = start.event.payload;
    const attributedTurn = payload.turn_attribution?.turn_id;
    return (payload.turn_id ?? attributedTurn) === binding.turnId && (attributedTurn === undefined || attributedTurn === binding.turnId)
        && (payload.thread_id === undefined || payload.thread_id === binding.threadId);
}

function identifyLiteralInputs(entries: WindowEntry[], origins: Map<string, CodexCorpusThreadOrigin>) {
    const inputs = new Map<number, CodexBoundUserInput | undefined>();
    const mirrors = new Set<number>();
    for (const [index, response] of entries.entries()) {
        if (!hasCodexLiteralUserContent(response.event)) continue;
        const threadId = origins.get(response.position.path)?.sourceThreadId;
        let binding: CodexBoundUserInput | undefined;
        if (threadId) {
            const next = entries[index + 1];
            const after = entries[index + 2];
            let completionIndex = index + 1;
            if (next) binding = matchCodexUserInputPair(response, next, threadId);
            if (!binding && next && after) {
                binding = matchCodexUserInputPair(response, after, threadId, next);
                if (binding) {
                    mirrors.add(index + 1);
                    completionIndex = index + 2;
                }
            }
            if (binding) mirrors.add(completionIndex);
            const previous = entries[index - 1];
            if (previous && consecutiveCodexInputRecords(previous, response) && matchesCodexUserMessageMirror(response, previous, threadId, binding,
                completionIndex === index + 1 && codexInputContext(entries[index - 2], previous, binding))) mirrors.add(index - 1);
            const end = binding ? entries[completionIndex]! : response;
            const trailingIndex = binding ? completionIndex + 1 : index + 1;
            const trailing = entries[trailingIndex];
            if (trailing && consecutiveCodexInputRecords(end, trailing) && matchesCodexUserMessageMirror(response, trailing, threadId, binding,
                completionIndex === index + 1 && codexInputContext(previous, response, binding))) mirrors.add(trailingIndex);
        }
        inputs.set(index, binding);
    }
    return { inputs, mirrors };
}

function project(entries: WindowEntry[], options: CodexHistoryWindowOptions, origins: Map<string, CodexCorpusThreadOrigin>): CodexHistoryWindowRow[] {
    const rounds: CodexHistoryWindowRow[] = [];
    const personal = options.interactionView === "personal";
    const roles = personal ? [...new Set<CorpusMessageRole>(["user", "assistant", ...(options.messageRoles || [])])] : options.messageRoles;
    const collector = createCodexCorpusCollector({ conversationId: options.conversationId, cwd: options.cwd, roles, originsByPath: origins,
        directChild: personal ? undefined : options.directChild, retainPositions: true, interactionOrigins: personal, onCanonicalRound: (canonical, messages) => { rounds.push({ round: canonical.roundIndex, canonical, messages }); } });
    let activePath: string | undefined;
    let composer: CodexComposerTurn | undefined;
    const literal = personal ? identifyLiteralInputs(entries, origins) : undefined;
    for (const [index, entry] of entries.entries()) {
        if (!personal) { collector.addEvent(entry.event, entry.position); continue; }
        const { event, position } = entry;
        if (position.path !== activePath) { activePath = position.path; composer = undefined; }
        const threadId = origins.get(position.path)?.sourceThreadId;
        if (event.type === "event_msg" && event.payload?.type === "task_started") composer = threadId ? readCodexComposerTurn(entry, threadId) : undefined;
        if (event.type === "event_msg" && ["task_complete", "turn_aborted"].includes(event.payload?.type)) composer = undefined;
        let input: CodexCorpusInputProjection | undefined;
        if (literal?.mirrors.has(index)) input = { inputMirror: true };
        else if (literal?.inputs.has(index)) {
            const binding = literal.inputs.get(index);
            input = { literalInput: true, interactionOrigin: binding
                ? classifyBoundCodexUserInput(binding, composer, options.bridgeOriginLookup) : UNKNOWN_CODEX_INTERACTION };
        } else if (isCodexStructuredNonUserContent(event)) input = { interactionOrigin: CODEX_NON_USER_CONTENT };
        collector.addEvent(event, position, input);
    }
    collector.finish();
    return rounds;
}

function restorePersonalRemainder(page: CodexEarlierAnchor, source: CodexStreamingHistorySource,
    options: CodexHistoryWindowOptions, progress: CodexHistoryWindowProgress): WindowEntry[] {
    let prior = page.beforeOrdinal - 1;
    let total = 0;
    const handles = new Map<string, number>();
    try {
        return page.carry.map(([index, ordinal, startByte, endByte, marker]) => {
            cancelled(options);
            const segment = source.segments[index];
            const size = endByte - startByte;
            if (!marker) total += size;
            if (!segment || segment.ordinalMode !== "explicit" || /\.zst$/iu.test(segment.path)
                || ![index, ordinal, startByte, endByte].every(Number.isSafeInteger) || ordinal <= prior
                || startByte < 0 || size < 1 || endByte > (segment.endByte ?? segment.physical.size)
                || total > Math.min(4 * 1024 ** 2, options.maxReadBytes ?? Infinity)) {
                throw new Error("CODEX_PAGE_CHANGED: 上一页未完成的轮次已无法核实。");
            }
            if (marker) {
                prior = ordinal;
                return { position: { path: segment.path, ordinal, startByte, endByte }, event: pageActivity(marker, ordinal) };
            }
            const descriptor = handles.get(segment.path) ?? fs.openSync(segment.path, "r");
            handles.set(segment.path, descriptor);
            const bytes = Buffer.allocUnsafe(size);
            if (fs.readSync(descriptor, bytes, 0, size, startByte) !== size) throw new Error("CODEX_PAGE_CHANGED: 历史来源变短。");
            progress.bytesRead += size;
            const raw = bytes.at(-1) === 10 ? bytes.subarray(0, -1) : bytes;
            const event = parse({ raw, startByte, endByte, terminated: raw !== bytes });
            if (event.ordinal !== ordinal) throw new Error("CODEX_PAGE_CHANGED: 历史序号发生变化。");
            prior = ordinal;
            return { position: { path: segment.path, ordinal, startByte, endByte },
                event: event.type === "compacted" ? { ...event, payload: {} } : slim(event, options.messageRoles ?? ["user", "assistant"]) };
        });
    } finally { for (const descriptor of handles.values()) fs.closeSync(descriptor); }
}

export async function readCodexHistoryWindow(options: CodexHistoryWindowOptions): Promise<CodexHistoryWindowRange> {
    const maximum = options.maxRounds ?? 100;
    const batch = options.rangeRounds ?? 25;
    const direction = options.direction ?? "latest";
    if (!Number.isSafeInteger(maximum) || maximum < 1 || !Number.isSafeInteger(batch) || batch < 1) throw new Error("Invalid Codex window round count");
    const personal = options.interactionView === "personal";
    const page = options.earlierAnchor;
    if (page && !personal) throw new Error("CODEX_PAGE_CHANGED: 续页只适用于本人交流。");
    const recordBudget = Math.min(options.interactionRecordBudget ?? CODEX_PERSONAL_SCAN_RECORDS,
        CODEX_PERSONAL_SCAN_RECORDS - (page?.carry.length ?? 0));
    let bodyBudget = Math.min(options.interactionBodyBudget ?? CODEX_PERSONAL_SCAN_BYTES, CODEX_PERSONAL_SCAN_BYTES);
    let compactionBudget = Math.min(options.interactionCompactionBudget ?? CODEX_PERSONAL_COMPACTION_BYTES, CODEX_PERSONAL_COMPACTION_BYTES);
    if (personal) {
        if (direction !== "latest" || options.continueHistory) throw new Error("Personal view requires a bounded latest Codex window");
        options = { ...options, maxReadBytes: Math.min(options.maxReadBytes ?? Infinity, bodyBudget + compactionBudget),
            maxRecordBytes: Math.min(options.maxRecordBytes ?? Infinity, CODEX_PERSONAL_COMPACTION_RECORD_BYTES) };
    }
    cancelled(options);
    let sourcePath = options.sourcePath;
    if (!options.source && !sourcePath) sourcePath = (await (await import("./codex-client.js")).getCodexThreadAsync(options.conversationId))?.rolloutPath;
    if (!options.source && !sourcePath) throw new Error("Codex window source not found");
    const captureSnapshot = (snapshot: CodexStreamingHistorySource): CodexStreamingHistorySource => {
        if (!snapshot.segments.length || snapshot.segments.some(segment => segment.threadId !== options.conversationId)) throw new Error("Codex window source conversation mismatch");
        if (snapshot.segments.some(segment => segment.replicas.length)) throw new Error("Codex window replica verification required; use full canonical reader");
        if (snapshot.unverifiedHistoryBase) {
            if (direction !== "latest" || options.continueHistory || snapshot.segments.length !== 1 || snapshot.segments[0]!.path !== snapshot.leafPath || snapshot.sourceRangeVerified !== false) throw new Error("Codex window deferred ancestry requires a partial latest leaf");
            Object.freeze(snapshot.unverifiedHistoryBase);
        }
        for (const segment of snapshot.segments) { Object.freeze(segment.physical); Object.freeze(segment.replicas); Object.freeze(segment); }
        Object.freeze(snapshot.segments);
        return Object.freeze(snapshot);
    };
    const cancelledSource = () => Boolean(options.isCancelled?.() || options.archive?.isCancelled?.());
    const resolveSource = (leaf: string, deferAncestors: boolean) => resolveCodexStreamingHistorySource(leaf, {
        roots: options.roots, pathsByRolloutId: options.pathsByRolloutId, archive: options.archive, isCancelled: options.isCancelled, deferAncestors,
        ...(deferAncestors && !page && options.headerRetry ? { headerRetry: options.headerRetry } : {}),
    });
    let snapshot = captureSnapshot(structuredClone(options.source ?? await resolveSource(sourcePath!, page?.deferred ?? (direction === "latest" && !options.continueHistory))));
    if (page) verifyPersonalPage(snapshot, page);
    const resumeSegment = page ? snapshot.segments[page.segment]! : undefined;
    const previousBoundary = page && resumeSegment ? { path: resumeSegment.path, endByte: page.endByte } : undefined;
    const proofs: CodexWindowProofs | undefined = personal ? { previous: page?.witnesses, captured: [], verificationBytes: 0 } : undefined;
    let assertSource = await createCodexHistoryWindowSourceGuard(snapshot, cancelledSource, proofs);
    await assertSource();
    const describeSource = () => ({ conversationId: options.conversationId, host: "codex" as const, revision: sha256(canonicalJson(snapshot)), snapshot });
    let source = describeSource();
    const progress: CodexHistoryWindowProgress = { phase: "reading", bytesRead: 0, recordsRead: 0, segmentsRead: 0, roundsReady: 0 };
    const origins = new Map<string, CodexCorpusThreadOrigin>();
    let entries: WindowEntry[] = page ? restorePersonalRemainder(page, snapshot, options, progress) : [];
    if (page) bodyBudget -= progress.bytesRead;
    let historyStartReached = false;
    let snapshotEndReached = direction === "latest";
    let interactionLimit: CodexPersonalCoverage["limit"];
    let published = 0;
    let result: CodexHistoryWindowRange | undefined;
    let priorityResult: CodexHistoryWindowRange | undefined;
    let priorityRounds: CodexHistoryWindowRow[] = [];
    const publishedIds = new Set<string>();
    let retainedAfterEmit: WindowEntry[] | undefined;
    let totalPublished = 0;
    const emit = async (final: boolean, activeEntries = entries): Promise<boolean> => {
        const all = project(activeEntries, options, origins);
        const eligible = direction === "latest" && !historyStartReached ? all.slice(1) : direction === "oldest" && !snapshotEndReached ? all.slice(0, -1) : all;
        const available = options.continueHistory ? eligible.filter(round => round.messages.some(message => !publishedIds.has(message.id))) : eligible;
        if (personal && !final) return containsRequestedCodexInteractions(available, maximum);
        const personalSelection = personal ? selectCodexInteractionRows(available, maximum) : undefined;
        const selected = personalSelection?.rows ?? (direction === "latest" ? available.slice(-maximum) : available.slice(0, maximum));
        const count = selected.length;
        progress.roundsReady = options.continueHistory ? totalPublished + count : count;
        if (!personal && options.continueHistory && !count && (!final || result)) return false;
        if (!personal && !final && count < Math.min(maximum, options.continueHistory ? batch : published + batch)) return count >= maximum;
        const terminal = [...activeEntries].reverse().find(entry => entry.event.type === "event_msg" && ["task_complete", "turn_aborted"].includes(entry.event.payload?.type));
        const human = [...activeEntries].reverse().find(entry => entry.event.type === "response_item" && entry.event.payload?.role === "user" || entry.event.type === "event_msg" && entry.event.payload?.type === "user_message");
        const openAtEnd = snapshotEndReached && Boolean(human && (!terminal || activeEntries.indexOf(terminal) < activeEntries.indexOf(human)));
        const boundary = personalSelection && proofs ? personalPageBoundary({ source: snapshot, witnesses: proofs.captured,
            entries: activeEntries, available, selected, requestedMet: personalSelection.matched >= maximum,
            historyStartReached, mirrors: identifyLiteralInputs(activeEntries, origins).mirrors,
            keepTools: Boolean(options.messageRoles?.includes("tool")), previous: previousBoundary }) : undefined;
        const interactionCoverage: CodexPersonalCoverage | undefined = personalSelection && {
            ...(page ? { earlierPage: true } : {}),
            verificationBytes: proofs?.verificationBytes,
            ...(boundary?.reason ? { earlierStopReason: boundary.reason } : {}),
            requested: maximum, matched: personalSelection.matched, coveredUnknownRounds: personalSelection.unknownRows.length,
            personalRows: personalSelection.personalRows, unknownRows: personalSelection.unknownRows,
            inspectedRounds: eligible.length, inspectedRecords: progress.recordsRead, readBytes: progress.bytesRead,
            firstObservedOrdinal: activeEntries[0]?.position.ordinal, lastObservedOrdinal: activeEntries.at(-1)?.position.ordinal,
            historyStartReached, snapshotEndReached, openAtSnapshot: openAtEnd,
            stopReason: interactionLimit ? "scan-limit" : personalSelection.matched >= maximum ? "requested"
                : historyStartReached ? "history-start" : "ancestry-unverified",
            ...(interactionLimit ? { limit: interactionLimit } : {}),
        };
        const rows = selected.map((row, index) => ({ round: index + 1, canonical: { ...row.canonical, roundIndex: index + 1 }, messages: row.messages.map(message => ({ ...message, round: index + 1 })) }));
        const rounds = rows.map(row => row.canonical);
        const messages = rows.flatMap(row => row.messages);
        const rangeStartsHistory = historyStartReached && selected[0] === all[0] && (!options.continueHistory || direction === "latest" || totalPublished === 0);
        const rangeEndsSnapshot = snapshotEndReached && selected.at(-1) === all.at(-1) && (!options.continueHistory || direction === "oldest" || totalPublished === 0);
        const openAtSnapshot = rangeEndsSnapshot && (!terminal || Boolean(human && activeEntries.indexOf(terminal) < activeEntries.indexOf(human)));
        const anchor = (message?: CorpusMessage): CodexStreamingHistoryPosition | undefined => message?.position.path && message.position.startByte !== undefined && message.position.endByte !== undefined && message.position.ordinal !== undefined ? message.position as CodexStreamingHistoryPosition : undefined;
        await assertSource();
        cancelled(options);
        const requestedRangeComplete = interactionCoverage ? interactionCoverage.matched >= maximum && !interactionCoverage.coveredUnknownRounds && snapshotEndReached : count >= maximum;
        result = { source, rangeId: sha256(`${source.revision}:${direction}:${personal ? `personal:${maximum}` : options.continueHistory ? canonicalJson([messages[0]?.position, messages.at(-1)?.position]) : "cumulative"}`), publication: options.continueHistory ? "append" : "replace", deduplicateBy: "message.id", direction, rounds, rows, messages, anchor: { first: anchor(messages[0]), last: anchor(messages.at(-1)) }, coverage: { kind: "chunk-local", startRound: count ? 1 : 0, endRound: count, requestedRounds: maximum, requestedRangeComplete, historyStartReached: rangeStartsHistory, snapshotEndReached: rangeEndsSnapshot, openAtSnapshot, ...(!personal && !options.continueHistory && direction === "latest" && historyStartReached && snapshotEndReached ? { absoluteEndRound: all.length } : {}) }, ...(interactionCoverage ? { interactionCoverage } : {}), canonicalSha256: hashCodexHistoryWindowCanonical(messages), progress: { ...progress, phase: "ready" } };
        if (boundary?.earlier) result.earlierAnchor = boundary.earlier;
        const childOrigin = [...origins.values()].find(origin => origin.isChildThread && origin.sourceThreadId === options.conversationId);
        if (childOrigin) result.childOrigin = childOrigin;
        if (options.continueHistory && count > 0 || !options.continueHistory && (count > published || final && !published)) {
            await options.onRange?.(result); await assertSource(); published = count;
            if (options.continueHistory) {
                for (const message of messages) publishedIds.add(message.id);
                totalPublished += count;
                priorityRounds = (direction === "latest" ? selected.concat(priorityRounds) : priorityRounds.concat(selected));
                priorityRounds = direction === "latest" ? priorityRounds.slice(-maximum) : priorityRounds.slice(0, maximum);
                const retainedRounds = priorityRounds.map((row, index) => ({ round: index + 1, canonical: { ...row.canonical, roundIndex: index + 1 }, messages: row.messages.map(message => ({ ...message, round: index + 1 })) }));
                const retainedMessages = retainedRounds.flatMap(round => round.messages);
                priorityResult = { ...result, rangeId: sha256(`${source.revision}:${direction}:priority`), publication: "replace", rounds: retainedRounds.map(row => row.canonical), rows: retainedRounds, messages: retainedMessages, anchor: { first: anchor(retainedMessages[0]), last: anchor(retainedMessages.at(-1)) }, canonicalSha256: hashCodexHistoryWindowCanonical(retainedMessages), coverage: { ...result.coverage, endRound: retainedRounds.length, requestedRangeComplete: retainedRounds.length >= maximum, historyStartReached: direction === "oldest" || totalPublished <= maximum && historyStartReached, snapshotEndReached: direction === "latest" || totalPublished <= maximum && snapshotEndReached, openAtSnapshot: direction === "latest" ? priorityResult?.coverage.openAtSnapshot ?? result.coverage.openAtSnapshot : result.coverage.openAtSnapshot && totalPublished <= maximum } };
                const boundaryRound = direction === "latest" ? selected[0] : all[all.indexOf(selected.at(-1)!) + 1];
                const boundary = boundaryRound?.messages.find(message => message.role === "user")?.position ?? boundaryRound?.messages[0]?.position;
                const boundaryIndex = boundary ? activeEntries.findIndex(entry => entry.position.path === boundary.path && entry.position.startByte === boundary.startByte) : -1;
                retainedAfterEmit = direction === "latest" ? boundaryIndex >= 0 ? activeEntries.slice(0, boundaryIndex) : [] : boundaryIndex >= 0 ? activeEntries.slice(boundaryIndex) : [];
            }
        }
        await options.onProgress?.({ ...progress });
        await assertSource();
        cancelled(options);
        return count >= maximum;
    };
    const publishAvailable = async (final: boolean, activeEntries: WindowEntry[]): Promise<{ remaining: WindowEntry[]; complete: boolean }> => {
        let remaining = activeEntries;
        for (;;) {
            retainedAfterEmit = undefined;
            const complete = await emit(final, remaining);
            if (!options.continueHistory || !retainedAfterEmit) return { remaining, complete };
            remaining = retainedAfterEmit;
        }
    };
    const ordered = direction === "latest" ? [...snapshot.segments].reverse() : snapshot.segments;
    for (const segment of ordered) {
        cancelled(options);
        const metadata = await headerMetadata(segment, options);
        const segmentIndex = snapshot.segments.indexOf(segment);
        const base = metadata.history_base as { thread_id?: string; end_byte_offset?: number; end_ordinal_exclusive?: number } | undefined;
        if (segmentIndex > 0) {
            const parent = snapshot.segments[segmentIndex - 1]!;
            if (!base || base.thread_id !== parent.rolloutId || base.end_byte_offset !== parent.endByte || base.end_ordinal_exclusive !== parent.endOrdinalExclusive || base.end_ordinal_exclusive !== segment.startOrdinal) throw new Error("Codex window adopted declaration mismatch");
        } else if (base && base.end_byte_offset !== 0) {
            const pending = snapshot.unverifiedHistoryBase;
            if (!pending || base.thread_id !== pending.rolloutId || base.end_byte_offset !== pending.endByte || base.end_ordinal_exclusive !== pending.endOrdinalExclusive || base.end_ordinal_exclusive !== segment.startOrdinal) throw new Error("Codex window adopted prefix missing");
        } else if (snapshot.unverifiedHistoryBase) throw new Error("Codex window deferred ancestry declaration mismatch");
        origins.set(segment.path, codexCorpusThreadOrigin(metadata, options.conversationId));
        options = { ...options, cwd: options.cwd ?? metadata.cwd as string | undefined };
        if (resumeSegment && segmentIndex > snapshot.segments.indexOf(resumeSegment)) continue;
        const resumeHere = page && segment === resumeSegment;
        const reverse = direction === "latest" && !/\.zst$/iu.test(segment.path) && segment.ordinalMode === "explicit";
        const compressed = /\.zst$/iu.test(segment.path);
        const records = reverse ? reverseRecords(resumeHere ? { ...segment, endByte: page.endByte } : segment, progress, options)
            : forwardRecords(segment, progress, options);
        const segmentEntries: WindowEntry[] = [];
        let previousOrdinal = resumeHere ? page.beforeOrdinal : undefined;
        let forwardOrdinal = segment.startOrdinal;
        let boundaryChecked = false;
        let reachedStart = false;
        let users = 0;
        let nextProjection = 10;
        let stoppedEarly = false;
        try { for await (const record of records) {
            if (personal && progress.recordsRead >= recordBudget) throw new CodexPersonalScanLimit("records");
            const large = personal && record.raw.length > CODEX_PERSONAL_RECORD_BYTES;
            if (large && codexJsonlRecordByteLimit(record.raw) !== CODEX_JSONL_COMPACTION_RECORD_BYTES) checkWindowLimit(options, "record-size");
            const event = parse(record);
            let retained = slim(event, options.messageRoles ?? ["user", "assistant"]);
            if (personal) {
                if (event.type === "compacted") {
                    compactionBudget -= record.raw.length;
                    if (compactionBudget < 0) checkWindowLimit(options, "bytes");
                    retained = { type: event.type, ordinal: event.ordinal, timestamp: event.timestamp, payload: {} };
                } else {
                    if (large) checkWindowLimit(options, "record-size");
                    const reduced = retained !== event && options.interactionBodyBudget === undefined;
                    bodyBudget -= reduced ? Math.min(record.raw.length, Buffer.byteLength(JSON.stringify(retained))) : record.raw.length;
                    if (bodyBudget < 0) checkWindowLimit(options, "bytes");
                }
            }
            const ordinal = event.ordinal ?? forwardOrdinal;
            if (segment.ordinalMode === "explicit" && event.ordinal === undefined || !Number.isSafeInteger(ordinal) || ordinal < 0 || ordinal < segment.startOrdinal || !Number.isSafeInteger(ordinal + 1) || previousOrdinal !== undefined && (reverse ? ordinal >= previousOrdinal : ordinal <= previousOrdinal)) throw new Error("Codex window ordinal ordering mismatch");
            if (!resumeHere && !boundaryChecked && reverse && segment.endOrdinalExclusive !== undefined && ordinal !== segment.endOrdinalExclusive - 1) throw new Error("Codex window adopted ordinal boundary mismatch");
            previousOrdinal = ordinal; forwardOrdinal = ordinal + 1; boundaryChecked = true;
            if (record.startByte === 0) {
                reachedStart = true;
                if (event.type !== "session_meta" || event.payload?.id !== options.conversationId || sha256(record.raw) !== segment.headerSha256) throw new Error("Codex window header mismatch");
                origins.set(segment.path, codexCorpusThreadOrigin(event.payload, options.conversationId));
                options = { ...options, cwd: options.cwd ?? event.payload.cwd };
            }
            segmentEntries.push({ event: retained, position: { path: segment.path, startByte: record.startByte, endByte: record.endByte, ordinal } });
            progress.recordsRead += 1;
            if (event.type === "response_item" && event.payload?.role === "user" || event.type === "event_msg" && event.payload?.type === "user_message") users += 1;
            if (!compressed && (reverse || direction === "oldest") && users >= nextProjection) {
                nextProjection = personal ? nextProjection * 2 : nextProjection + 10;
                const candidate = reverse ? [...segmentEntries].reverse().concat(entries) : entries.concat(segmentEntries);
                const projected = project(candidate, options, origins);
                if (personal) {
                    if (containsRequestedCodexInteractions(projected.slice(1), maximum)) { stoppedEarly = true; break; }
                } else {
                    const count = projected.length;
                    if (direction === "oldest") { historyStartReached = true; snapshotEndReached = false; }
                    if (count >= Math.min(maximum, options.continueHistory ? batch : published + batch) + 2) {
                        const publication = await publishAvailable(false, candidate);
                        if (options.continueHistory) {
                            segmentEntries.length = 0;
                            const retained = reverse ? [...publication.remaining].reverse() : publication.remaining;
                            for (const entry of retained) segmentEntries.push(entry);
                            entries = [];
                        }
                    }
                    if (!options.continueHistory && count >= maximum + 2) { stoppedEarly = true; break; }
                }
            }
            if (progress.recordsRead % 1024 === 0) { await options.onProgress?.({ ...progress }); await setImmediate(); cancelled(options); }
        } } catch (error) {
            if (!personal || !(error instanceof CodexPersonalScanLimit)) throw error;
            interactionLimit = error.limit;
            stoppedEarly = true;
            if (!reverse) {
                segmentEntries.length = 0;
                reachedStart = false;
                if (segment === snapshot.segments.at(-1)) snapshotEndReached = false;
            } else if (!boundaryChecked && segment === snapshot.segments.at(-1)) snapshotEndReached = false;
        }
        if (!reverse && !stoppedEarly && segment.endOrdinalExclusive !== undefined && forwardOrdinal !== segment.endOrdinalExclusive) throw new Error("Codex window adopted ordinal boundary mismatch");
        const chronological = reverse ? segmentEntries.reverse() : segmentEntries;
        entries = direction === "latest" ? chronological.concat(entries) : entries.concat(chronological);
        historyStartReached = !snapshot.unverifiedHistoryBase && (direction === "oldest" || reachedStart && segment === snapshot.segments[0]);
        if (direction === "oldest") snapshotEndReached = !stoppedEarly && segment === snapshot.segments.at(-1);
        progress.segmentsRead += 1;
        if (interactionLimit) break;
        const publication = await publishAvailable(false, entries);
        if (publication.complete && !options.continueHistory) break;
        if (options.continueHistory) entries = publication.remaining;
        if (personal && !options.source && reachedStart && snapshot.unverifiedHistoryBase && options.fillRequestedRange !== false) {
            if (progress.recordsRead >= recordBudget || progress.bytesRead >= (options.maxReadBytes ?? Infinity)) {
                interactionLimit = progress.recordsRead >= recordBudget ? "records" : "bytes";
                break;
            }
            await publishAvailable(true, entries);
            const complete = await resolveSource(snapshot.leafPath, false);
            const resolvedLeaf = complete.segments.at(-1);
            if (complete.unverifiedHistoryBase || complete.sourceRangeVerified === false || complete.segments.length < 2
                || complete.leafPath !== snapshot.leafPath || !resolvedLeaf
                || canonicalJson({ ...resolvedLeaf, physical: segment.physical }) !== canonicalJson(segment)) {
                throw new Error("Codex window leaf changed while resolving adopted ancestry");
            }
            const ancestors = complete.segments.slice(0, -1);
            const expanded = captureSnapshot({ ...complete, segments: [...ancestors, segment] });
            const verifyLeaf = assertSource;
            const verifyAncestors = await createCodexHistoryWindowSourceGuard({ ...expanded, segments: ancestors }, cancelledSource, proofs);
            await verifyLeaf();
            await verifyAncestors();
            assertSource = async () => { await verifyLeaf(); await verifyAncestors(); };
            snapshot = expanded;
            source = describeSource();
            ordered.push(...[...ancestors].reverse());
            published = 0;
        }
    }
    await publishAvailable(true, entries);
    const selected = priorityResult ?? result!;
    if (!personal && !options.source && direction === "latest" && !options.continueHistory && options.fillRequestedRange !== false
        && snapshot.unverifiedHistoryBase && !selected.coverage.requestedRangeComplete
        && !selected.coverage.historyStartReached) {
        await assertSource();
        cancelled(options);
        const remainingBytes = (options.maxReadBytes ?? 8 * 1024 ** 3) - progress.bytesRead;
        if (remainingBytes <= 0) throw new Error("Codex window read byte limit");
        const completeSource = await resolveSource(snapshot.leafPath, false);
        cancelled(options);
        const cumulative = (next: CodexHistoryWindowProgress): CodexHistoryWindowProgress => ({ ...next,
            bytesRead: progress.bytesRead + next.bytesRead, recordsRead: progress.recordsRead + next.recordsRead,
            segmentsRead: progress.segmentsRead + next.segmentsRead,
        });
        const cumulativeRange = (range: CodexHistoryWindowRange): CodexHistoryWindowRange => ({ ...range, progress: cumulative(range.progress) });
        const completed = await readCodexHistoryWindow({ ...options, source: completeSource, maxReadBytes: remainingBytes,
            onRange: range => options.onRange?.(cumulativeRange(range)),
            onProgress: next => options.onProgress?.(cumulative(next)),
        });
        return cumulativeRange(completed);
    }
    await options.onProgress?.({ ...progress, phase: "complete", roundsReady: options.continueHistory ? totalPublished : result?.rounds.length ?? 0 });
    await assertSource();
    cancelled(options);
    return selected;
}
