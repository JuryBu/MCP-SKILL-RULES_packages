import { isDeepStrictEqual } from "node:util";
import type { AntigravityLocalEvent } from "./antigravity-local-projection.js";

export function transcriptConflict(): Error {
    return new Error("ANTIGRAVITY_WINDOW_CONFLICT: 两份日志的同一步骤不一致，或步骤重复、缺失。未拼接正文；请在原宿主核对，稳定后再读。");
}

export function clipped(event: AntigravityLocalEvent, field: string): boolean {
    const fields = event.raw.truncated_fields;
    return Array.isArray(fields) && fields.includes(field);
}

function object(value: unknown): Record<string, unknown> | undefined {
    return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function argumentsMatch(full: unknown, compact: unknown): boolean {
    if (isDeepStrictEqual(full, compact)) return true;
    const left = object(full);
    const right = object(compact);
    if (!left || !right || Object.keys(left).length !== Object.keys(right).length) return false;
    return Object.entries(left).every(([key, value]) => {
        const encoded = right[key];
        if (typeof encoded !== "string") return false;
        try { return isDeepStrictEqual(value, JSON.parse(encoded)); }
        catch { return false; }
    });
}

function callsMatch(full: unknown, compact: unknown): boolean {
    const primary = full ?? [];
    const mirror = compact ?? [];
    if (!Array.isArray(primary) || !Array.isArray(mirror) || primary.length !== mirror.length) return false;
    return primary.every((value, index) => {
        const call = object(value);
        const other = object(mirror[index]);
        if (!call || !other) return false;
        const inner = object(call.function);
        const compared = object(other.function);
        return (call.name ?? inner?.name) === (other.name ?? compared?.name)
            && argumentsMatch(call.args ?? call.arguments ?? call.arguments_json ?? inner?.arguments,
                other.args ?? other.arguments ?? other.arguments_json ?? compared?.arguments);
    });
}

export function verifyTranscriptEvent(full: AntigravityLocalEvent, compact: AntigravityLocalEvent): void {
    if (full.type !== compact.type || full.createdAt !== compact.createdAt) throw transcriptConflict();
    for (const field of ["content", "thinking", "source", "status", "error", "name", "tool_name", "subagent", "media", "attachments", "annotations"]) {
        if (!clipped(compact, field) && !clipped(full, field) && !isDeepStrictEqual(full.raw[field], compact.raw[field])) throw transcriptConflict();
    }
    if (!clipped(compact, "tool_calls") && !clipped(full, "tool_calls")
        && !callsMatch(full.raw.tool_calls, compact.raw.tool_calls)) throw transcriptConflict();
}

export function verifyTranscriptOverlap(full: AntigravityLocalEvent[], compact: AntigravityLocalEvent[]): void {
    const groups = new Map<number, AntigravityLocalEvent[]>();
    for (const event of full) {
        const group = groups.get(event.stepIndex);
        if (group) group.push(event);
        else groups.set(event.stepIndex, [event]);
    }
    const offsets = new Map<number, number>();
    for (const event of compact) {
        const group = groups.get(event.stepIndex);
        if (!group) continue;
        const offset = offsets.get(event.stepIndex) ?? 0;
        const counterpart = group[offset];
        if (!counterpart) throw transcriptConflict();
        verifyTranscriptEvent(counterpart, event);
        offsets.set(event.stepIndex, offset + 1);
    }
}
