import type { CodexStreamingHistoryPosition } from "./codex-history-source.js";
import type { CodexInteractionOrigin } from "./conversation-corpus-types.js";

export const UNKNOWN_CODEX_INTERACTION: CodexInteractionOrigin = { kind: "unknown", evidence: "missing" };
export const CODEX_NON_USER_CONTENT: CodexInteractionOrigin = { kind: "event", evidence: "native-non-user-content" };
const UNKNOWN_BRIDGE: CodexInteractionOrigin = { kind: "unknown", evidence: "bridge-origin-missing" };
const desktopV4ClientId = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const bridgeClientId = /^communication-[0-9a-f]{64}$/u;
const boundedIdentifier = /^[a-zA-Z0-9_.:-]{1,200}$/u;
const bridgeHosts = new Set(["codex", "antigravity", "windsurf"]);
const ownerEnvelopes = new Set(["【主人猫猫连线（CatLink）来信，经可信交流核心转交】", "【主人QQ回复，经可信交流核心转交】"]);

export interface CodexInteractionRecord {
    event: unknown;
    position: CodexStreamingHistoryPosition;
}

export interface CodexBoundUserInput {
    path: string;
    threadId: string;
    turnId: string;
    responseOrdinal: number;
    responseId: string;
    itemId: string;
    clientId: string;
    text: string;
}

export interface CodexComposerTurn {
    path: string;
    threadId: string;
    turnId: string;
    ordinal: number;
}

export interface CodexTransportEnvelope {
    kind: "personal" | "collaboration";
    messageId: string;
}

export type CodexBridgeOriginLookup = (input: Readonly<CodexBoundUserInput>, envelope: Readonly<CodexTransportEnvelope>) => CodexInteractionOrigin | undefined;

function record(value: unknown): Record<string, unknown> | undefined {
    return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function validId(value: unknown): value is string {
    return typeof value === "string" && value === value.trim() && boundedIdentifier.test(value);
}

function userResponse(event: unknown) {
    const entry = record(event);
    const payload = record(entry?.payload);
    const metadata = record(payload?.internal_chat_message_metadata_passthrough);
    if (entry?.type !== "response_item" || payload?.type !== "message" || payload.role !== "user" || !metadata) return undefined;
    const { content } = payload;
    const { content_item_kinds: kinds, content_item_metadata: items } = metadata;
    if (!Array.isArray(content) || !content.length || !Array.isArray(kinds) || !Array.isArray(items)
        || kinds.length !== content.length || items.length !== content.length) return undefined;
    return { entry, payload, metadata, content, kinds, types: items.map(item => record(record(item)?.provenance)?.type) };
}

export function hasCodexLiteralUserContent(event: unknown): boolean {
    const source = userResponse(event);
    return Boolean(source && source.kinds.every(kind => kind === "user.text") && source.types.every(type => type === "user")
        && source.content.every(part => {
            const item = record(part);
            return item?.type === "input_text" && typeof item.text === "string";
        }) && source.content.some(part => Boolean(part.text.trim())));
}

export function isCodexStructuredNonUserContent(event: unknown): boolean {
    const source = userResponse(event);
    return Boolean(source && source.types.every(type => typeof type === "string" && type !== "user")
        && source.kinds.every(kind => typeof kind === "string" && (kind === "agents_md.instructions" || kind.startsWith("environments.")
            || kind === "multi_agent.subagent_notification")));
}

export function consecutiveCodexInputRecords(first: CodexInteractionRecord, second: CodexInteractionRecord): boolean {
    return first.position.path === second.position.path && first.position.endByte === second.position.startByte
        && first.position.ordinal + 1 === second.position.ordinal;
}

export function matchesCodexUserMessageMirror(response: CodexInteractionRecord, mirror: CodexInteractionRecord,
    segmentThreadId: string, binding?: CodexBoundUserInput, withinBoundTurn: boolean | "steered" = false): boolean {
    const entry = record(mirror.event);
    const payload = record(entry?.payload);
    if (entry?.type !== "event_msg" || payload?.type !== "user_message" || typeof payload.message !== "string") return false;
    const source = userResponse(response.event);
    if (!source || !hasCodexLiteralUserContent(response.event)
        || payload.message !== (binding?.text ?? source.content.map(part => part.text).join(""))
        || (payload.thread_id !== undefined && payload.thread_id !== segmentThreadId)
        || (payload.turn_id !== undefined && payload.turn_id !== source.metadata.turn_id)
        || ["images", "local_images", "attachments", "annotations", "text_elements", "content"].some(key =>
            payload[key] !== undefined && payload[key] !== null && (!Array.isArray(payload[key]) || payload[key].length !== 0))) return false;
    const identityFields = [
        [payload.message_id ?? payload.messageId ?? entry.message_id ?? entry.messageId,
            source.payload.message_id ?? source.payload.messageId ?? source.entry.message_id ?? source.entry.messageId ?? source.payload.id],
        [payload.item_id ?? payload.itemId ?? entry.item_id ?? entry.itemId, binding?.itemId ?? source.payload.item_id ?? source.payload.itemId],
        [payload.id ?? entry.id, source.payload.id ?? source.entry.id],
        [payload.client_id ?? payload.clientId, binding?.clientId],
    ];
    if (!identityFields.every(([actual, expected]) => actual === undefined || validId(actual) && actual === expected)) return false;
    if (identityFields.some(([actual, expected]) => validId(actual) && actual === expected)) return true;
    if (mirror.position.ordinal !== entry.ordinal) return false;
    if (withinBoundTurn !== "steered") return withinBoundTurn;
    if (!binding || !bridgeClientId.test(binding.clientId) || !classifyCodexTransportEnvelope(binding.text)
        || typeof entry.timestamp !== "string" || entry.timestamp !== source.entry.timestamp || !Number.isFinite(Date.parse(entry.timestamp))) return false;
    const emptyFields = ["images", "local_images", "text_elements"];
    return emptyFields.every(key => Array.isArray(payload[key]) && payload[key].length === 0)
        && Object.keys(payload).every(key => key === "type" || key === "message" || emptyFields.includes(key));
}

export function matchCodexUserInputPair(response: CodexInteractionRecord, mirror: CodexInteractionRecord, segmentThreadId: string,
    userMessage?: CodexInteractionRecord): CodexBoundUserInput | undefined {
    if (userMessage ? !consecutiveCodexInputRecords(response, userMessage) || !consecutiveCodexInputRecords(userMessage, mirror)
        : !consecutiveCodexInputRecords(response, mirror)) return undefined;
    const source = userResponse(response.event);
    const entry = record(mirror.event);
    const payload = record(entry?.payload);
    const item = record(payload?.item);
    if (!source || !hasCodexLiteralUserContent(response.event) || entry?.type !== "event_msg" || payload?.type !== "item_completed"
        || item?.type !== "UserMessage" || typeof source.entry.ordinal !== "number" || !Number.isSafeInteger(source.entry.ordinal)
        || source.entry.ordinal !== response.position.ordinal || entry.ordinal !== mirror.position.ordinal
        || payload.thread_id !== segmentThreadId || !validId(source.metadata.turn_id) || payload.turn_id !== source.metadata.turn_id
        || !validId(source.payload.id) || !validId(item.id) || !validId(item.client_id)
        || !Array.isArray(item.content) || item.content.length !== source.content.length) return undefined;
    if (!item.content.every((part, index) => {
        const completed = record(part);
        return completed?.type === "text" && completed.text === source.content[index].text && Array.isArray(completed.text_elements);
    })) return undefined;
    const binding = { path: response.position.path, threadId: segmentThreadId, turnId: source.metadata.turn_id,
        responseOrdinal: source.entry.ordinal, responseId: source.payload.id, itemId: item.id, clientId: item.client_id,
        text: source.content.map(part => part.text).join("") };
    if (userMessage && (userMessage.position.ordinal !== record(userMessage.event)?.ordinal
        || !matchesCodexUserMessageMirror(response, userMessage, segmentThreadId, binding, true))) return undefined;
    return binding;
}

export function readCodexComposerTurn(source: CodexInteractionRecord, segmentThreadId: string): CodexComposerTurn | undefined {
    const entry = record(source.event);
    const payload = record(entry?.payload);
    const attribution = record(payload?.turn_attribution);
    if (entry?.type !== "event_msg" || payload?.type !== "task_started" || attribution?.turn_trigger !== "composer"
        || typeof entry.ordinal !== "number" || !Number.isSafeInteger(entry.ordinal) || entry.ordinal !== source.position.ordinal
        || !validId(attribution.turn_id) || !validId(attribution.root_turn_id) || attribution.parent_turn_id !== null || attribution.initiating_agent_path !== null
        || (payload.turn_id !== undefined && payload.turn_id !== attribution.turn_id)
        || (payload.thread_id !== undefined && payload.thread_id !== segmentThreadId)) return undefined;
    return { path: source.position.path, threadId: segmentThreadId, turnId: attribution.turn_id, ordinal: entry.ordinal };
}

export function classifyCodexTransportEnvelope(text: string): CodexTransportEnvelope | undefined {
    const separator = "\n\n";
    const footer = `${separator}消息 ID：`;
    const first = text.indexOf(separator);
    const last = text.lastIndexOf(footer);
    if (first < 0 || last <= first + separator.length) return undefined;
    const messageId = text.slice(last + footer.length);
    if (!validId(messageId)) return undefined;
    const header = text.slice(0, first);
    if (ownerEnvelopes.has(header)) return { kind: "personal", messageId };
    const agentPrefix = "【外部代理协作，来源：";
    if (header.startsWith(agentPrefix) && header.endsWith("】") && bridgeHosts.has(header.slice(agentPrefix.length, -1))) {
        return { kind: "collaboration", messageId };
    }
    return undefined;
}

export function classifyBoundCodexUserInput(input: CodexBoundUserInput, composer?: CodexComposerTurn, lookup?: CodexBridgeOriginLookup): CodexInteractionOrigin {
    if (bridgeClientId.test(input.clientId)) {
        const envelope = classifyCodexTransportEnvelope(input.text);
        if (!envelope) return UNKNOWN_BRIDGE;
        return lookup ? lookup(input, envelope) ?? UNKNOWN_BRIDGE : { kind: envelope.kind, evidence: "transport-envelope" };
    }
    if (desktopV4ClientId.test(input.clientId) && composer?.path === input.path && composer.threadId === input.threadId
        && composer.turnId === input.turnId && composer.ordinal < input.responseOrdinal) {
        return { kind: "personal", evidence: "native-composer-pair" };
    }
    return UNKNOWN_CODEX_INTERACTION;
}
