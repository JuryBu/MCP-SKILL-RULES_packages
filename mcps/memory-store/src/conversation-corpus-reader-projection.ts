import { createHash } from "node:crypto";
import { createCodexRoundCollector } from "./codex-client.js";
import { createConsecutiveHumanRoundMerger, getRoundToolAttachments, getRoundUserMessages, type ConversationRound, type SubagentSummary } from "./trajectory.js";
import type { CodexInteractionOrigin, CorpusMessage, CorpusMessageRole, CorpusSourcePosition } from "./conversation-corpus-types.js";
import type { CodexStreamingHistoryPosition } from "./codex-history-source.js";
import type { ConversationAttachment } from "./conversation-attachments.js";
import { UNKNOWN_CODEX_INTERACTION } from "./codex-interaction-origin.js";

export interface CodexCorpusThreadOrigin { sourceThreadId: string; isChildThread: boolean; parentConversationId?: string; agentNickname?: string; agentRole?: string }

interface CodexPositionMetadata {
    position: CorpusSourcePosition;
    timestamp?: string;
    interactionOrigin?: CodexInteractionOrigin;
    annotations?: CorpusMessage["annotations"];
    literalInput?: boolean;
}

export interface CodexCorpusInputProjection {
    interactionOrigin?: CodexInteractionOrigin;
    literalInput?: boolean;
    inputMirror?: boolean;
}

const codexLiteralPrefix = "[Codex literal input] ";
const codexLiteralSuffix = " [End Codex literal input]";

function restoreLiteralInputs(round: ConversationRound, positions: ReadonlyMap<number, CodexPositionMetadata>): ConversationRound {
    if (!round.userMessages?.some(message => positions.get(message.stepIndex ?? round.startStep)?.literalInput)) return round;
    const text = (value: string, step: number): string => positions.get(step)?.literalInput && value.startsWith(codexLiteralPrefix) && value.endsWith(codexLiteralSuffix)
        ? value.slice(codexLiteralPrefix.length, -codexLiteralSuffix.length) : value;
    const userMessages = round.userMessages.map(message => ({ ...message, text: text(message.text, message.stepIndex ?? round.startStep) }));
    return { ...round, userMessages, userMessage: userMessages.map(message => message.text).filter(Boolean).join("\n\n"),
        semanticEvents: round.semanticEvents?.map(event => event.semanticRole === "user" && event.text !== undefined
            ? { ...event, text: text(event.text, event.stepIndex ?? round.startStep) } : event) };
}

export function codexCorpusThreadOrigin(metadata: Record<string, unknown>, fallbackId: string): CodexCorpusThreadOrigin {
    let source: any = metadata.source;
    if (typeof source === "string") { try { source = JSON.parse(source); } catch {} }
    const spawn = source?.subagent?.thread_spawn;
    const parent = metadata.parent_thread_id || metadata.parent_conversation_id || spawn?.parent_thread_id;
    const nickname = metadata.agent_nickname || spawn?.agent_nickname;
    const role = metadata.agent_role || spawn?.agent_role;
    return { sourceThreadId: typeof metadata.id === "string" ? metadata.id : fallbackId, isChildThread: Boolean(source?.subagent || source === "subagent" || typeof parent === "string" && parent), parentConversationId: typeof parent === "string" ? parent : undefined, agentNickname: typeof nickname === "string" ? nickname : undefined, agentRole: typeof role === "string" ? role : undefined };
}

function attachmentReference(attachment: ConversationAttachment): Omit<ConversationAttachment, "dataUrl"> {
    const { dataUrl, ...reference } = attachment;
    let inlineData = dataUrl;
    for (const key of ["reference", "originalPath", "tempPath", "name"] as const) {
        if (/^data:[^;,]+;base64,/iu.test(reference[key] || "")) {
            inlineData ||= reference[key];
            delete reference[key];
        }
    }
    if (inlineData) {
        reference.sha256 ||= `sha256:${createHash("sha256").update(inlineData).digest("hex")}`;
        reference.warning = [reference.warning, "attachment_inline_data_omitted"].filter(Boolean).join("; ");
    }
    return reference;
}

export function codexCorpusAttachmentReferences(details: { attachments?: readonly ConversationAttachment[]; mediaAttachments?: readonly string[] }, stepIndex?: number): Pick<CorpusMessage, "attachments" | "mediaAttachments"> {
    const attachments = (details.attachments || []).map(attachmentReference);
    const mediaAttachments: string[] = [];
    for (const media of details.mediaAttachments || []) {
        if (/^data:/iu.test(media)) attachments.push(attachmentReference({ kind: "image", source: "codex-data-url", dataUrl: media, ...(stepIndex === undefined ? {} : { stepIndex }) }));
        else mediaAttachments.push(media);
    }
    return { ...(attachments.length ? { attachments } : {}), ...(mediaAttachments.length ? { mediaAttachments } : {}) };
}

export function projectCodexCorpusRound(
    conversationId: string,
    round: ConversationRound,
    positions: Map<number, CodexPositionMetadata>,
    roles: readonly CorpusMessageRole[] = ["user", "assistant"],
    fallbackPath?: string,
    originsByPath?: ReadonlyMap<string, CodexCorpusThreadOrigin>,
    interactionOrigins = false,
): CorpusMessage[] {
    const messages: Array<CorpusMessage & { step: number; sequence: number; agentId?: string; agentNickname?: string; agentRole?: string; parentConversationId?: string }> = [];
    let sequence = 0;
    const append = (role: CorpusMessageRole, text: string, step: number, timestamp?: string, details: Pick<CorpusMessage, "attachments" | "mediaAttachments" | "annotations"> & { attachments?: ConversationAttachment[] } = {}, child?: SubagentSummary): void => {
        const metadata = positions.get(step);
        const position = metadata?.position || { path: fallbackPath, ordinal: step };
        const origin = position.path ? originsByPath?.get(position.path) : undefined;
        if (!interactionOrigins && origin?.isChildThread && (role === "user" || role === "assistant")) role = "subagent";
        if (!roles.includes(role)) return;
        const childId = typeof child?.threadId === "string" && child.threadId.trim() ? child.threadId : undefined;
        const agentNickname = child?.nickname && child.nickname !== "subagent" ? child.nickname : origin?.isChildThread ? origin.agentNickname : undefined;
        const agentRole = child?.role || (origin?.isChildThread ? origin.agentRole : undefined);
        const parentConversationId = childId ? origin?.sourceThreadId || conversationId : origin?.parentConversationId;
        const identity = JSON.stringify([conversationId, position.path, position.startByte ?? position.ordinal, position.messageId, role, sequence]);
        const annotations = details.annotations?.length ? details.annotations : role === "user" && interactionOrigins ? metadata?.annotations : undefined;
        messages.push({ id: createHash("sha256").update(identity).digest("hex"), round: round.roundIndex, role, authorKind: role, sourceThreadId: childId || origin?.sourceThreadId || conversationId, ...(childId ? { agentId: childId } : {}), ...(agentNickname ? { agentNickname } : {}), ...(agentRole ? { agentRole } : {}), ...(parentConversationId ? { parentConversationId } : {}), text, timestamp: metadata?.timestamp || timestamp, position: { ...position }, ...codexCorpusAttachmentReferences(details, step), ...(annotations?.length ? { annotations: annotations.map(annotation => ({ ...annotation })) } : {}), ...(interactionOrigins ? { interactionStep: step, ...(role === "user" ? { interactionOrigin: metadata?.interactionOrigin ?? UNKNOWN_CODEX_INTERACTION } : {}) } : {}), step, sequence: sequence++ });
    };
    for (const message of (interactionOrigins ? round.userMessages ?? getRoundUserMessages(round) : getRoundUserMessages(round))) append("user", message.text, message.stepIndex ?? round.startStep, message.createdAt, message);
    for (const response of round.aiResponses) {
        const attachments = (round.semanticEvents || []).filter(event => event.semanticRole === "model" && event.stepIndex === response.stepIndex).flatMap(event => event.attachments || []);
        if (response.response.trim() || attachments.length) append("assistant", response.response, response.stepIndex, undefined, { attachments });
    }
    for (const event of round.semanticEvents || []) {
        if (event.semanticRole === "subagent" && (event.text || event.attachments?.length)) append("subagent", event.text || "", event.stepIndex ?? round.endStep, event.createdAt, { attachments: event.attachments || event.subagent?.attachments }, event.subagent);
    }
    if (roles.includes("subagent") && !(round.semanticEvents || []).some(event => event.semanticRole === "subagent")) {
        for (const child of round.subagentSummaries) append("subagent", [child.nickname, child.summary || child.status || ""].filter(Boolean).join("\n"), round.endStep, undefined, { attachments: child.attachments }, child);
    }
    const toolAttachments = new Map<number | undefined, ConversationAttachment[]>();
    for (const attachment of getRoundToolAttachments(round)) toolAttachments.set(attachment.stepIndex,
        [...(toolAttachments.get(attachment.stepIndex) || []), attachment]);
    for (const tool of round.toolCalls) append("tool", [tool.name, tool.argsFull || tool.argsSummary, tool.resultFull || tool.resultSummary].filter(Boolean).join("\n"), tool.stepIndex,
        undefined, { attachments: toolAttachments.get(tool.stepIndex) || [] });
    return messages.sort((left, right) => left.step - right.step || left.sequence - right.sequence).map(({ step: _step, sequence: _sequence, ...message }) => message);
}

export function createCodexCorpusCollector(options: {
    conversationId: string;
    cwd?: string;
    roles?: CorpusMessageRole[];
    startRound?: number;
    originsByPath?: ReadonlyMap<string, CodexCorpusThreadOrigin>;
    retainPositions?: boolean;
    interactionOrigins?: boolean;
    onRound?: (round: number, messages: CorpusMessage[]) => void;
    onCanonicalRound?: (round: ConversationRound, messages: CorpusMessage[]) => void;
}): {
    addEvent(event: any, position: CodexStreamingHistoryPosition, input?: CodexCorpusInputProjection): void;
    finish(): { messages: CorpusMessage[]; lastRoundStart?: CodexStreamingHistoryPosition; roundCount: number };
} {
    const positions = new Map<number, CodexPositionMetadata>();
    const messages: CorpusMessage[] = [];
    const roles = options.roles || ["user", "assistant"];
    let step = 0;
    let roundCount = 0;
    let lastRoundStart: CodexStreamingHistoryPosition | undefined;
    const onRound = (original: ConversationRound): void => {
        const round = options.interactionOrigins ? restoreLiteralInputs(original, positions) : original;
        roundCount = round.roundIndex;
        const projected = projectCodexCorpusRound(options.conversationId, round, positions, roles, undefined, options.originsByPath, options.interactionOrigins);
        const first = (options.interactionOrigins ? round.userMessages ?? getRoundUserMessages(round) : getRoundUserMessages(round))[0];
        const anchor = first ? positions.get(first.stepIndex ?? round.startStep)?.position : undefined;
        if (anchor?.path && anchor.startByte !== undefined && anchor.endByte !== undefined && anchor.ordinal !== undefined) lastRoundStart = anchor as CodexStreamingHistoryPosition;
        if (options.onRound) options.onRound(round.roundIndex, projected);
        else if (!options.onCanonicalRound) messages.push(...projected);
        options.onCanonicalRound?.(round, projected);
        let lastStep = round.startStep;
        for (const message of getRoundUserMessages(round)) lastStep = Math.max(lastStep, message.stepIndex ?? round.startStep);
        for (const response of round.aiResponses) lastStep = Math.max(lastStep, response.stepIndex);
        for (const event of round.semanticEvents || []) lastStep = Math.max(lastStep, event.stepIndex ?? round.startStep);
        if (!options.retainPositions) for (const key of positions.keys()) if (key <= lastStep) positions.delete(key);
    };
    const merger = createConsecutiveHumanRoundMerger(onRound, options.startRound || 1);
    const collector = createCodexRoundCollector({ cwd: options.cwd, retainRounds: false, bodyOnly: !roles.includes("tool"),
        onRound: options.interactionOrigins ? onRound : merger.append });
    return {
        addEvent(event, position, input) {
            step += 1;
            const payload = event?.payload || {};
            const messageId = payload.message_id || payload.messageId || payload.item_id || payload.itemId || payload.id || event?.message_id || event?.id;
            const timestamp = typeof event?.timestamp === "string" ? event.timestamp : typeof payload.timestamp === "string" ? payload.timestamp : undefined;
            if (options.retainPositions || roles.includes("tool") || (event?.type === "response_item" && payload.type === "message") || (event?.type === "event_msg" && (payload.type === "user_message" || payload.type === "agent_message" || payload.type === "item_completed" || payload.type === "collab_waiting_end" || payload.type === "collab_agent_spawn_end"))) {
                const metadata: CodexPositionMetadata = { position: { ...position, ...(typeof messageId === "string" ? { messageId } : {}) }, timestamp };
                if (input) {
                    metadata.interactionOrigin = input.interactionOrigin;
                    metadata.literalInput = input.literalInput;
                    if (Array.isArray(payload.annotations)) metadata.annotations = payload.annotations.flatMap((annotation: any) =>
                        typeof annotation?.selectedText === "string" && typeof annotation?.comment === "string"
                            ? [{ selectedText: annotation.selectedText, comment: annotation.comment }] : []);
                }
                positions.set(step, metadata);
            }
            const projectedEvent = input?.inputMirror ? { ...event, payload: { type: "codex_interaction_input_mirror" } }
                : input?.literalInput ? { ...event, payload: { ...payload, content: [{ type: "input_text", text: codexLiteralPrefix }, ...payload.content,
                    { type: "input_text", text: codexLiteralSuffix }] } } : event;
            collector.addEvent(projectedEvent, position.startByte);
        },
        finish() {
            collector.finish();
            if (!options.interactionOrigins) merger.finish();
            return { messages, lastRoundStart, roundCount };
        },
    };
}
