type SystemBlock = { type: string; text?: string };
type VisibleMessage = {
    role?: string;
    id?: string;
    metadata?: { sandboxReceipt?: string };
    content?: { type?: string }[];
};
type Checkpoint = { system: SystemBlock[]; messages?: VisibleMessage[] };
type ToolEditor = { list(): readonly { id: string }[]; remove(id: string): void };
type Permission = { action: string; effect: string; message?: string };
type PluginContext = {
    session: { hook(name: "compaction" | "context", fn: (event: Checkpoint) => void): Promise<unknown> };
    tool: { transform(fn: (editor: ToolEditor) => void): Promise<unknown> };
    permission: { hook(name: "evaluate", fn: (event: Permission) => void): Promise<unknown> };
};
const fileTools = new Set(["glob", "read", "edit", "write", "patch", "apply_patch"]);
const fileActions = new Set(["glob", "read", "edit"]);

const boundary = "Checkpoint continuity: a request, a plan, and a claim are not receipts. "
    + "If this history slice has no matching result, keep work pending, not merely awaiting a report. "
    + "Newer messages may be outside the slice; check retained turns before acting. "
    + "A confirmed write is not validation. Do not repeat confirmed work or start reserved future tasks without permission. "
    + "Preserve exact active constraints, corrections, identifiers, paths and unresolved outcomes.";

const missingReceipt = "Sandbox receipts: the reply between the last two submitted requests in this slice shows no tool calls. "
    + "Do not mark its proposed edits as written. Preserve the missing confirmation; check the original record before acting.";

function appendInstruction(event: Checkpoint, text: string): void {
    if (Array.isArray(event.system) && !event.system.some(block => block?.type === "text" && block.text === text)) {
        event.system.push({ type: "text", text });
    }
}

function summarize(event: Checkpoint): void {
    appendInstruction(event, boundary);
    const messages = event.messages;
    if (!Array.isArray(messages)) return;
    let current = messages.length - 1;
    while (current >= 0 && messages[current]?.role !== "user") current--;
    if (current < 2) return;
    const last = messages[current];
    if (!last.id || last.metadata?.sandboxReceipt !== last.id) return;
    let sawReply = false;
    for (let index = current - 1; index >= 0; index--) {
        const message = messages[index];
        if (message?.role === "user") {
            if (sawReply && message.id && message.id !== last.id && message.metadata?.sandboxReceipt === message.id) {
                appendInstruction(event, missingReceipt);
            }
            return;
        }
        if (message?.role !== "assistant" || !Array.isArray(message.content)) return;
        for (const part of message.content) {
            if (part?.type === "text") sawReply = true;
            else if (part?.type !== "reasoning") return;
        }
    }
}

export default {
    id: "sandbox-mcp.opencode.continuity",
    async setup(context: PluginContext) {
        await context.tool.transform(editor => {
            for (const tool of [...editor.list()]) if (!fileTools.has(tool.id)) editor.remove(tool.id);
        });
        await context.permission.hook("evaluate", event => {
            if (event.effect === "deny" || event.effect === "allow" && fileActions.has(event.action)) return;
            event.effect = "deny";
            event.message = "Blocked by configuration policy";
        });
        await context.session.hook("context", event => appendInstruction(event, boundary));
        await context.session.hook("compaction", summarize);
    },
};
