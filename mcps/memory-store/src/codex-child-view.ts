import type { CorpusMessage, CorpusMessageRole } from "./conversation-corpus-types.js";

export function isExplicitSubagent(metadata: Record<string, unknown>): boolean {
    let source = metadata.source;
    if (typeof source === "string") {
        if (source === "subagent") return true;
        try { source = JSON.parse(source); } catch { return false; }
    }
    if (source === "subagent") return true;
    if (!source || typeof source !== "object" || Array.isArray(source) || !Object.hasOwn(source, "subagent")) return false;
    const subagent = (source as Record<string, unknown>).subagent;
    return subagent === true || (typeof subagent === "string" && subagent.length > 0)
        || (!!subagent && typeof subagent === "object" && !Array.isArray(subagent));
}

export interface CodexCorpusThreadOrigin { sourceThreadId: string; isChildThread: boolean; parentConversationId?: string; agentNickname?: string; agentRole?: string }

export function codexCorpusThreadOrigin(metadata: Record<string, unknown>, fallbackId: string): CodexCorpusThreadOrigin {
    let source: any = metadata.source;
    if (typeof source === "string") { try { source = JSON.parse(source); } catch {} }
    const spawn = source?.subagent?.thread_spawn;
    const parent = metadata.parent_thread_id || metadata.parent_conversation_id || spawn?.parent_thread_id;
    const nickname = metadata.agent_nickname || spawn?.agent_nickname;
    const role = metadata.agent_role || spawn?.agent_role;
    const inherited = typeof parent === "string" && parent.length > 0;
    const explicitFork = source === "cli" && Boolean(metadata.history_base);
    return { sourceThreadId: typeof metadata.id === "string" ? metadata.id.toLowerCase() : fallbackId,
        isChildThread: isExplicitSubagent(metadata) || (inherited && !explicitFork),
        parentConversationId: inherited ? parent : undefined, agentNickname: typeof nickname === "string" ? nickname : undefined,
        agentRole: typeof role === "string" ? role : undefined };
}

export function directReplyView(message: CorpusMessage, roles?: readonly CorpusMessageRole[]): CorpusMessage {
    return message.role === "subagent" && message.childRole === "assistant" && roles?.includes("assistant") && !roles.includes("subagent")
        ? { ...message, role: "assistant" } : message;
}
