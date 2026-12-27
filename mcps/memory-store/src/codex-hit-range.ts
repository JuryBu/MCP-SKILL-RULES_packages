import { createHash } from "node:crypto";
import { readVerifiedCodexPlainSlice, type CodexStreamingHistorySource, type CodexStreamingHistoryVerification } from "./codex-history-source.js";
import { CodexHistorySourceMismatchError, throwIfCodexReadCancelled } from "./codex-history-integrity.js";
import { createCodexCorpusCollector, type CodexCorpusThreadOrigin } from "./conversation-corpus-reader-projection.js";
import type { CorpusConversation, CorpusMessage, CorpusMessageRole, CorpusSourcePosition } from "./conversation-corpus-types.js";

export interface CodexHitIndex {
    roles: CorpusMessageRole[];
    rounds: Array<[startByte: number, ordinal: number, projectionHash: string]>;
}

const projectionHash = (messages: CorpusMessage[]): string => createHash("sha256").update(JSON.stringify(messages)).digest("hex");
const maxIndexedRounds = 4096;

const invalidIndex = () => new CodexHistorySourceMismatchError("Codex hit index does not match the verified history");

function validateIndex(index: CodexHitIndex, verification: CodexStreamingHistoryVerification): void {
    const segment = verification.segments[0];
    if (!segment || verification.segments.length !== 1 || segment.replicas.length || /\.zst$/iu.test(segment.path)
        || !Array.isArray(index.roles) || !index.roles.includes("tool")
        || !index.roles.every(role => ["tool", "assistant", "subagent", "user"].includes(role))
        || !Array.isArray(index.rounds) || !index.rounds.length || index.rounds.length > maxIndexedRounds) throw invalidIndex();
    let offset = 0;
    let ordinal = -1;
    for (const entry of index.rounds) {
        if (!Array.isArray(entry) || entry.length !== 3 || !Number.isSafeInteger(entry[0]) || !Number.isSafeInteger(entry[1])
            || entry[0] <= offset || entry[0] >= segment.endByte || entry[1] <= ordinal || entry[1] >= segment.nextOrdinal
            || typeof entry[2] !== "string" || !/^[a-f0-9]{64}$/u.test(entry[2])) throw invalidIndex();
        [offset, ordinal] = entry;
    }
}

export function createHitIndexer(source: CodexStreamingHistorySource, roles: CorpusMessageRole[]) {
    const segment = source.segments[0];
    if (!segment || source.segments.length !== 1 || segment.replicas.length || /\.zst$/iu.test(segment.path)
        || segment.physical.size < 8 * 1024 * 1024) return;
    let index: CodexHitIndex | undefined = { roles: [...roles], rounds: [] };
    return {
        append(round: number, messages: CorpusMessage[], anchor?: CorpusSourcePosition) {
            if (!index) return;
            if (round !== index.rounds.length + 1 || round > maxIndexedRounds || anchor?.path !== segment.path
                || messages.reduce((length, message) => length + message.text.length, 0) > 16 * 1024 * 1024
                || anchor.startByte === undefined || anchor.ordinal === undefined) {
                index = undefined;
                return;
            }
            index.rounds.push([anchor.startByte, anchor.ordinal, projectionHash(messages)]);
        },
        finish: () => index,
    };
}

export async function readIndexedHit(index: CodexHitIndex, verification: CodexStreamingHistoryVerification,
    conversation: CorpusConversation, roles: CorpusMessageRole[], start: number, end: number,
    originsByPath: ReadonlyMap<string, CodexCorpusThreadOrigin>, isCancelled?: () => boolean): Promise<CorpusMessage[] | undefined> {
    validateIndex(index, verification);
    if (!index.rounds[start - 1] || end > index.rounds.length) throw invalidIndex();
    const segment = verification.segments[0]!;
    const [offset, firstOrdinal] = index.rounds[start - 1]!;
    const until = end === index.rounds.length ? segment.endByte : index.rounds[end]![0];
    const bytes = await readVerifiedCodexPlainSlice(verification, conversation.id, offset, until, isCancelled);
    if (!bytes) return;
    const selected: CorpusMessage[] = [];
    const separateView = roles.some(role => !index.roles.includes(role))
        ? createCodexCorpusCollector({ conversationId: conversation.id, cwd: conversation.workspace, roles, originsByPath,
            startRound: start, onRound(round, messages) {
                if (round < start || round > end) throw invalidIndex();
                selected.push(...messages);
            } })
        : undefined;
    let nextRound = start;
    const collector = createCodexCorpusCollector({ conversationId: conversation.id, cwd: conversation.workspace, roles: index.roles,
        originsByPath, startRound: start, onRound(round, messages, anchor) {
            const expected = index.rounds[round - 1];
            if (!expected || round !== nextRound || expected[0] !== anchor?.startByte || expected[1] !== anchor.ordinal
                || expected[2] !== projectionHash(messages)) throw invalidIndex();
            nextRound++;
            if (!separateView) selected.push(...messages.filter(message => roles.includes(message.role)));
        } });
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let ordinal = firstOrdinal;
    for (let cursor = 0; cursor < bytes.length;) {
        throwIfCodexReadCancelled(isCancelled);
        const newline = bytes.indexOf(0x0a, cursor);
        const next = newline < 0 ? bytes.length : newline + 1;
        let event;
        try { event = JSON.parse(decoder.decode(bytes.subarray(cursor, newline < 0 ? bytes.length : newline))); }
        catch { throw invalidIndex(); }
        if (!event || typeof event !== "object" || Array.isArray(event)) throw invalidIndex();
        const position = { path: segment.path, startByte: offset + cursor, endByte: offset + next,
            ordinal: typeof event.ordinal === "number" ? event.ordinal : ordinal };
        collector.addEvent(event, position);
        separateView?.addEvent(event, position);
        cursor = next;
        ordinal++;
    }
    collector.finish();
    if (separateView && separateView.finish().roundCount !== end) throw invalidIndex();
    throwIfCodexReadCancelled(isCancelled);
    if (nextRound !== end + 1) throw invalidIndex();
    return selected;
}
