import fs from "node:fs/promises";
import path from "node:path";

export const thread = "10000000-0000-4000-8000-000000001350";
const client = "20000000-0000-4000-8000-000000001350";
export const caller = "30000000-0000-4000-8000-000000001350";
export const agentHeader = "【外部代理协作，来源：codex】";
export const quote = agentHeader + "\n我在讨论引用的标签";
export const unknown = (message: string) => ({ type: "event_msg", payload: { type: "user_message", message } });
export const answer = (text: string) => ({ type: "response_item", payload: { type: "message", role: "assistant",
    content: [{ type: "output_text", text }] } });
export const activity = (body = "trace") => ({ type: "response_item", payload: { type: "function_call_output", output: body } });
export function turn(text: string, id: string, bridge = false, mirror = false) {
    const start = { type: "event_msg", payload: { type: "task_started", turn_id: id,
        turn_attribution: { turn_id: id, turn_trigger: bridge ? null : "composer", root_turn_id: id, parent_turn_id: null, initiating_agent_path: null } } };
    const input = { type: "response_item", metadata: { client_authored: false }, payload: { type: "message", role: "user", id: "raw-" + id,
        content: [{ type: "input_text", text }], internal_chat_message_metadata_passthrough: { turn_id: id,
            content_item_kinds: ["user.text"], content_item_metadata: [{ provenance: { type: "user" } }] } } };
    const proof = { type: "event_msg", payload: { type: "item_completed", thread_id: thread, turn_id: id,
        item: { type: "UserMessage", id: "event-" + id, client_id: bridge ? "communication-" + "a".repeat(64) : client,
            content: [{ type: "text", text, text_elements: [] }] } } };
    return [start, ...(mirror ? [unknown(text)] : []), input, proof, answer("answer/" + id),
        { type: "event_msg", payload: { type: "task_complete" } }];
}

export function serialize(events: readonly object[], offset = 0) {
    return events.map((event, index) => JSON.stringify({ timestamp: "2026-12-29T00:00:00.000Z", ordinal: index + offset, ...event }) + "\n").join("");
}

export async function rollout(directory: string, events: readonly object[]) {
    await fs.mkdir(directory, { recursive: true });
    const file = path.join(directory, "rollout-2026-12-29T00-00-00-" + thread + ".jsonl");
    const data = serialize([{ type: "session_meta", payload: { id: thread, source: "vscode", cwd: directory } }, ...events]);
    await fs.writeFile(file, data, "utf8");
    return { file, data, options: { conversationId: thread, sourcePath: file, roots: [directory], maxRounds: 2,
        interactionView: "personal" as const } };
}
