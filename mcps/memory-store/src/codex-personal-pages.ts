import { createHash } from "node:crypto";
import type { CodexStreamingHistoryPosition, CodexStreamingHistorySource } from "./codex-history-source.js";
import type { CodexWindowWitness } from "./codex-history-stream-proof.js";
import type { CodexHistoryWindowRow } from "./codex-history-window.js";

interface Entry { event: any; position: CodexStreamingHistoryPosition }
type Position = [number, number, number, number, string?];

const reducedResponse = new Set(["reasoning", "function_call", "function_call_output", "custom_tool_call", "custom_tool_call_output"]);
const reducedEvent = new Set(["agent_reasoning", "exec_command_end", "mcp_tool_call_end", "token_count"]);

function reducedMarker(event: Entry["event"], keepTools: boolean): string {
    if (event.type === "compacted") return "compacted";
    if (keepTools) return "";
    const type = event.payload?.type;
    return event.type === "response_item" && reducedResponse.has(type) || event.type === "event_msg" && reducedEvent.has(type)
        ? event.type + ":" + type : "";
}

export function pageActivity(marker: string, ordinal: number) {
    if (marker === "compacted") return { ordinal, type: marker, payload: {} };
    const [type, activity] = marker.split(":");
    const event = { type, ordinal, payload: { type: activity } };
    if (reducedMarker(event, false) !== marker) throw new Error("CODEX_PAGE_CHANGED: 上一页的活动类型无法核实。");
    return event;
}

export interface CodexEarlierAnchor {
    version: 1;
    layout: string;
    deferred: boolean;
    segment: number;
    endByte: number;
    beforeOrdinal: number;
    witnesses: CodexWindowWitness[];
    carry: Position[];
}

function layout(source: CodexStreamingHistorySource) {
    return createHash("sha256").update(JSON.stringify([source.leafPath, source.unverifiedHistoryBase,
        source.segments.map(segment => [segment.path, segment.threadId, segment.rolloutId, segment.replicas,
            segment.headerSha256, segment.startOrdinal, segment.endByte, segment.endOrdinalExclusive, segment.ordinalMode,
            segment.physical.dev, segment.physical.ino, segment.physical.birthtimeMs,
            /\.zst$/iu.test(segment.path) ? segment.physical : null])])).digest("hex");
}

export function verifyPersonalPage(source: CodexStreamingHistorySource, page: CodexEarlierAnchor) {
    const segment = source.segments[page.segment];
    if (page.version !== 1 || !segment || !Number.isSafeInteger(page.segment) || layout(source) !== page.layout
        || segment.ordinalMode !== "explicit" || /\.zst$/iu.test(segment.path)
        || !Number.isSafeInteger(page.endByte) || page.endByte <= 0 || page.endByte > (segment.endByte ?? segment.physical.size)
        || !Number.isSafeInteger(page.beforeOrdinal) || page.beforeOrdinal <= segment.startOrdinal
        || !Array.isArray(page.carry) || page.carry.length > 8192
        || !Array.isArray(page.witnesses) || source.segments.some(item => !/\.zst$/iu.test(item.path)
            && !page.witnesses.some(proof => proof.rolloutId === item.rolloutId && /^[0-9a-f]{64}$/.test(proof.sha256)))) {
        throw new Error("CODEX_PAGE_CHANGED: 同一段历史的来源或顺序已变，不能沿上一页拼接。请按最新记录重新读取。");
    }
}

export function personalPageBoundary(input: {
    source: CodexStreamingHistorySource; witnesses: CodexWindowWitness[]; entries: Entry[];
    available: CodexHistoryWindowRow[]; selected: CodexHistoryWindowRow[]; requestedMet: boolean;
    historyStartReached: boolean; mirrors: Set<number>; keepTools: boolean; previous?: { path: string; endByte: number };
}): { earlier?: CodexEarlierAnchor; reason?: string } {
    const { source, entries, selected, available, requestedMet, historyStartReached, witnesses } = input;
    const first = requestedMet ? selected[0] : available.find(row => row.messages.some(message => message.role === "user"));
    if (historyStartReached && (!first || available[0]?.canonical === first.canonical)) return {};
    if (!entries.length) return { reason: "单条记录已超过本页预算，无法跳过它确认更早的交流。" };
    const position = first?.messages.find(message => message.role === "user")?.position;
    let cut = position ? entries.findIndex(entry => entry.position.path === position.path && entry.position.startByte === position.startByte) : 0;
    if (cut < 0 || first && !position) return { reason: "未找到可核实的整轮起点，未生成续页。" };
    if (cut > 0 && input.mirrors.has(cut - 1) && entries[cut - 1].event.payload?.type === "user_message") cut--;
    const inRemainder = input.previous && entries[cut].position.startByte >= input.previous.endByte
        && input.previous.path === entries[cut].position.path;
    const pending = !first ? entries : inRemainder && !historyStartReached ? entries.slice(0, cut) : [];
    const boundary = pending[0]?.position ?? entries[cut].position;
    const segment = source.segments.findIndex(item => item.path === boundary.path);
    const part = source.segments[segment];
    if (!part || part.ordinalMode !== "explicit" || /\.zst$/iu.test(part.path)) {
        return { reason: "该来源没有可反向定位的明文序号，无法按本人交流继续向前。" };
    }
    if (!boundary.startByte || input.previous && boundary.path === input.previous.path && boundary.startByte >= input.previous.endByte && !first) {
        return { reason: "本页未能核实更早的整轮边界，已停止向前翻页。" };
    }
    const carry: Position[] = [];
    if (pending.length) {
        let previousActivity = "";
        let bytes = 0;
        for (const entry of pending) {
            const { event, position: item } = entry;
            const activity = reducedMarker(event, input.keepTools);
            if (activity && activity === previousActivity) continue;
            previousActivity = activity;
            const index = source.segments.findIndex(value => value.path === item.path);
            if (!activity) bytes += item.endByte - item.startByte;
            if (index < segment || carry.length >= 8191 || bytes > 4 * 1024 * 1024) {
                return { reason: "尚未找到整轮边界，需衔接的单轮内容过大。可用原样视图按轮或在原宿主核对。" };
            }
            carry.push(activity ? [index, item.ordinal, item.startByte, item.endByte, activity] : [index, item.ordinal, item.startByte, item.endByte]);
        }
    }
    return { earlier: { version: 1, layout: layout(source), deferred: Boolean(source.unverifiedHistoryBase), segment,
        endByte: boundary.startByte, beforeOrdinal: boundary.ordinal, witnesses, carry } };
}
