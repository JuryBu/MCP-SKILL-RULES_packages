import type { CodexPersonalCoverage, CorpusMessage } from "./conversation-corpus-types.js";
import type { CodexHistoryWindowRow } from "./codex-history-window.js";
import type { ProgressiveRow, ProgressiveSource } from "./conversation-progressive-types.js";

export const CODEX_PERSONAL_SCAN_BYTES = 16 * 1024 * 1024;
export const CODEX_PERSONAL_COMPACTION_BYTES = 32 * 1024 * 1024;
export const CODEX_PERSONAL_COMPACTION_RECORD_BYTES = 16 * 1024 * 1024;
export const CODEX_PERSONAL_SCAN_RECORDS = 8192;
export const CODEX_PERSONAL_RECORD_BYTES = 4 * 1024 * 1024;

export function codexInteractionRowKinds(messages: readonly CorpusMessage[]) {
    return {
        personal: messages.some(message => message.role === "user" && message.interactionOrigin?.kind === "personal"),
        unknown: messages.some(message => message.role === "user" && (!message.interactionOrigin || message.interactionOrigin.kind === "unknown")),
    };
}

export function containsRequestedCodexInteractions(rows: readonly CodexHistoryWindowRow[], requested: number): boolean {
    let found = 0;
    for (let index = rows.length - 1; index >= 0; index--) {
        if (rows[index].messages.some(message => message.role === "user" && message.interactionOrigin?.kind === "personal")
            && ++found >= requested) return true;
    }
    return false;
}

function replyContext(messages: readonly CorpusMessage[]): CorpusMessage[] {
    const inputKinds = new Set<string>();
    return messages.map(message => {
        if (message.role === "user") inputKinds.add(message.interactionOrigin?.kind ?? "unknown");
        if (message.role === "user") return message;
        const interactionContext = inputKinds.size > 1 ? "mixed" : inputKinds.has("personal") ? "personal"
            : !inputKinds.size || inputKinds.has("unknown") ? "unknown" : "non-personal";
        return { ...message, interactionContext };
    });
}

export function selectCodexInteractionRows(rows: readonly CodexHistoryWindowRow[], requested: number) {
    const selected: Array<{ row: CodexHistoryWindowRow; personal: boolean; unknown: boolean }> = [];
    let matched = 0;
    for (let index = rows.length - 1; index >= 0 && matched < requested; index--) {
        const row = rows[index];
        const kinds = codexInteractionRowKinds(row.messages);
        if (kinds.personal || kinds.unknown) selected.push({ row, ...kinds });
        if (kinds.personal) matched++;
    }
    selected.reverse();
    return {
        matched,
        personalRows: selected.flatMap((entry, index) => entry.personal ? [index + 1] : []),
        unknownRows: selected.flatMap((entry, index) => entry.unknown ? [index + 1] : []),
        rows: selected.map(({ row }) => ({ ...row, messages: replyContext(row.messages) })),
    };
}

export function codexPersonalCoverage(source?: ProgressiveSource): CodexPersonalCoverage | undefined {
    if (source?.host !== "codex") return undefined;
    const coverage = (source.snapshot as { interactionCoverage?: CodexPersonalCoverage } | undefined)?.interactionCoverage;
    return coverage && Array.isArray(coverage.personalRows) && Array.isArray(coverage.unknownRows) ? coverage : undefined;
}

export function projectCodexPersonalRow(row: ProgressiveRow): ProgressiveRow {
    const keep = (message: CorpusMessage): boolean => message.role === "user"
        ? message.interactionOrigin?.kind !== "collaboration" && message.interactionOrigin?.kind !== "event"
        : message.role === "assistant" ? message.interactionContext !== "non-personal" : message.interactionContext === "personal";
    const messages = row.messages.filter(keep);
    const userSteps = new Set(messages.filter(message => message.role === "user").map(message => message.interactionStep));
    const replySteps = new Set(messages.filter(message => message.role === "assistant").map(message => message.interactionStep));
    const toolSteps = new Set(messages.filter(message => message.role === "tool").map(message => message.interactionStep));
    const userMessages = (row.round.userMessages || []).filter(message => userSteps.has(message.stepIndex));
    const attachments = messages.filter(message => message.role === "user").flatMap(message => message.attachments || []);
    const mediaAttachments = messages.filter(message => message.role === "user").flatMap(message => message.mediaAttachments || []);
    return { ...row, messages, round: { ...row.round,
        userMessage: userMessages.map(message => message.text).filter(Boolean).join("\n\n"),
        userMessages, attachments, mediaAttachments,
        aiResponses: row.round.aiResponses.filter(response => replySteps.has(response.stepIndex)).map(response => ({ ...response, toolCalls: [] })),
        semanticEvents: row.round.semanticEvents?.filter(event => event.semanticRole === "user" && userSteps.has(event.stepIndex)
            || event.semanticRole === "model" && replySteps.has(event.stepIndex)
            || event.semanticRole === "tool" && toolSteps.has(event.stepIndex)),
        toolCalls: row.round.toolCalls.filter(tool => toolSteps.has(tool.stepIndex)), toolSummary: undefined,
        codeActions: [], fileViews: undefined, taskBoundaries: [], subagentSummaries: [], compactionSummaries: undefined,
    } };
}
