import { ToolBusinessError, toolBusinessFailure } from "./tool-business-error.js";
import type { AntigravityLogWindow, CorpusProjection } from "./conversation-corpus-types.js";
import type { ProgressiveSource } from "./conversation-progressive-types.js";

function publicSourceRecord(text: string | undefined, stepIndex: number | undefined) {
    let meta: { step_index?: number; line?: number } | undefined;
    try { meta = JSON.parse(text ?? ""); } catch { return JSON.stringify({ step_index: stepIndex }); }
    return JSON.stringify({
        step_index: Number.isSafeInteger(meta?.step_index) ? meta?.step_index : stepIndex,
        ...(Number.isSafeInteger(meta?.line) ? { line: meta?.line } : {}),
    });
}

export function publicLogProjection(input: CorpusProjection): CorpusProjection & { pageBoundaryNote?: string } {
    if (!input.logWindow || input.conversation.source !== "antigravity") return input;
    const { earlierAnchor: _anchor, ...logWindow } = input.logWindow;
    const { rolloutPath: _logPath, ...conversation } = input.conversation;
    const messages = input.messages.map(message => {
        if (!message.position.path) return message;
        const { path: _path, ...position } = message.position;
        return { ...message, position };
    });
    const rounds = input.rounds?.map(round => !round.semanticEvents?.length ? round : {
        ...round, semanticEvents: round.semanticEvents.map(event => event.kind !== "source_record" ? event : {
            ...event, text: publicSourceRecord(event.text, event.stepIndex),
        }),
    });
    const note = pageBoundaryNote(logWindow);
    return { ...input, conversation, logWindow, messages, ...(rounds ? { rounds } : {}), ...(note ? { pageBoundaryNote: note } : {}) };
}

function pageBoundaryNote(log: AntigravityLogWindow) {
    switch (log.earlierUnavailableReason) {
        case "at_start": return "已到这份日志的开头。";
        case "missing_prefix": return `本页最早是步骤 ${log.startStep}，之前的部分没有覆盖。请在原宿主核对更早记录。`;
        case "step_conflict": return `本页之前的记录不连续或有冲突，不能跨过去拼接。最早核实到步骤 ${log.startStep}。`;
        case "window_budget": return "这页之前的位置无法在本次读取上限内核实，不能据此断定已到开头。";
        case "merged_full_snapshot": return "这次按合并后的完整来源定位，不使用日志相对轮号。";
    }
}

export function logWindowFields(source?: ProgressiveSource): { logWindow?: AntigravityLogWindow; pageBoundaryNote?: string } {
    const logWindow = source?.host === "antigravity"
        ? (source.snapshot as { source?: { logWindow?: AntigravityLogWindow } } | undefined)?.source?.logWindow : undefined;
    if (!logWindow) return {};
    const note = pageBoundaryNote(logWindow);
    return { logWindow, ...(note ? { pageBoundaryNote: note } : {}) };
}

export interface ReadLimit {
    code: string;
    stage: "source" | "tail" | "record" | "round" | "result";
    limitBytes?: number;
    observedBytes?: number;
    fewerRoundsHelp: boolean;
    nextStep: string;
}

export function readLimit(message?: string): ReadLimit | undefined {
    if (!message) return undefined;
    if (message.includes("ANTIGRAVITY_LOCAL_BYTE_BUDGET")) {
        const matched = /整组来源（不含数据库）(\d+) 字节，超过完整读取上限 (\d+) 字节/u.exec(message);
        return { code: "ANTIGRAVITY_LOCAL_BYTE_BUDGET", stage: "source", fewerRoundsHelp: false,
            ...(matched ? { observedBytes: Number(matched[1]), limitBytes: Number(matched[2]) } : {}),
            nextStep: message.includes("没有可局部读取") ? "当前没有可用于局部读取的日志，请查看已有固定引用或原宿主。"
                : "需要末几轮时改用 read_fast，指定 lastRounds 和 prepareCache=false。完整读取仍受整组上限限制。" };
    }
    if (message.includes("ANTIGRAVITY_WINDOW_BUDGET") || message.includes("ANTIGRAVITY_JSONL_LINE_BUDGET")) {
        const record = message.includes("ANTIGRAVITY_JSONL_LINE_BUDGET");
        const matched = /(\d+) 字节/u.exec(message);
        return { code: record ? "ANTIGRAVITY_JSONL_LINE_BUDGET" : "ANTIGRAVITY_WINDOW_BUDGET", stage: record ? "record" : "tail",
            ...(matched ? { limitBytes: Number(matched[1]) } : {}), fewerRoundsHelp: false,
            nextStep: "减少轮数无法拆分单条记录或单轮。可读已固定范围，未覆盖部分请从原宿主查看。" };
    }
    const oversized = /Single canonical round \d+ exceeds .*serialized row=(\d+) UTF-8 bytes.*row limit=(\d+)/u.exec(message);
    if (oversized) return { code: "PROGRESSIVE_ROUND_BUDGET", stage: "round", observedBytes: Number(oversized[1]), limitBytes: Number(oversized[2]),
        fewerRoundsHelp: false, nextStep: "先用 depth=normal 和 messageRoles=[\"user\",\"assistant\"] 只取正文；单轮仍过大时请从原宿主查看。" };
    const result = /PROGRESSIVE_RESULT_BUDGET: (\d+)\/(\d+); rows=(\d+)/u.exec(message);
    if (result) return { code: "PROGRESSIVE_RESULT_BUDGET", stage: "result", observedBytes: Number(result[1]), limitBytes: Number(result[2]),
        fewerRoundsHelp: Number(result[3]) > 0, nextStep: Number(result[3]) > 0
            ? "用原 taskId 读取更少的轮次，或用已给出的 rangeRef 读取一轮。无需重新准备。"
            : "单轮结果已超限；请仅准备所需角色和正文。" };
    return undefined;
}

export function readBusinessFailure(error: unknown, params: {
    conversationId?: string; conversationIds?: string[]; taskId?: string; progressiveTaskId?: string; action: string;
    dataChain?: string; lastRounds?: number; rangeRef?: string;
}) {
    if (!(error instanceof Error)) return;
    if (params.action === "read_hit" && /^Codex (?:corpus revision changed|requested window snapshot is unavailable)/u.test(error.message)) {
        const missing = error.message.includes("snapshot is unavailable");
        return toolBusinessFailure(new ToolBusinessError(missing ? "CODEX_HIT_SNAPSHOT_UNAVAILABLE" : "CODEX_HIT_SOURCE_CHANGED",
            missing ? "这条命中的原版本记录不存在或来源路径已不匹配，无法按原轮次展开。" : "原版本的来源或内容未通过核验，无法按原轮次展开。",
            "要核对搜索结果，请用原条件重新 search_all，等完成后用新命中的 sourceRevision 和角色 read_hit。只需当前内容时可用 read_fast，它不代表原命中。", "not_ready"),
            { callerConversationId: params.conversationId, targetConversationIds: params.conversationIds });
    }
    if ("code" in error && error.code === "CODEX_PERSONAL_VIEW_ONLY" && params.action === "export") {
        return toolBusinessFailure(new ToolBusinessError("CODEX_PERSONAL_VIEW_ONLY", "本人交流任务不能直接导出未筛选的原始轮次。",
            "用 read_ready 阅读本人交流；需要原文时按固定 rangeRef 导出该轮，或使用原样任务。"),
            { callerConversationId: params.conversationId, taskId: params.progressiveTaskId });
    }
    const limit = readLimit(error.message);
    const issue = /^(?:ANTIGRAVITY_WINDOW_(?:CONFLICT|CHANGED|PENDING)|ANTIGRAVITY_ANCHOR_INVALID|CODEX_PAGE_CHANGED)(?=:)/u.exec(error.message)?.[0];
    if (!limit && !issue) return;
    const taskId = params.progressiveTaskId || params.taskId;
    const target = params.conversationIds?.[0] || params.conversationId;
    const next = limit?.stage === "source" && !error.message.includes("没有可局部读取") && params.conversationId && target
        ? { action: "read_fast", dataChain: "antigravity", conversationId: params.conversationId,
            conversationIds: [target], lastRounds: params.lastRounds ?? 3, prepareCache: false }
        : limit?.stage === "result" && limit.fewerRoundsHelp && params.action === "read_ready" && params.conversationId
            && params.dataChain && taskId && !params.rangeRef && (params.lastRounds ?? 2) > 1
            ? { action: "read_ready", taskId, conversationId: params.conversationId, dataChain: params.dataChain, lastRounds: 1 } : undefined;
    const message = limit?.stage === "result" ? "已准备好原文，但选取的结果至少有 " + limit.observedBytes
        + " 字节，超过单次结果上限 " + limit.limitBytes + " 字节。" : error.message;
    return toolBusinessFailure(new ToolBusinessError(limit?.code ?? issue!, message,
        limit?.nextStep ?? "未混合不同版本。请在原宿主核实该对话，写入稳定后再读。", "not_ready"),
        { callerConversationId: params.conversationId, targetConversationIds: params.conversationIds,
            ...(limit ? { readLimit: limit } : {}), ...(taskId ? { taskId } : {}), ...(next ? { next } : {}) },
        next ? ["可直接使用：" + JSON.stringify(next)] : []);
}
