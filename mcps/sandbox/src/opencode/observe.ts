import { setTimeout as pause } from "node:timers/promises";
import { createHash } from "node:crypto";
import { array, count, record, string, type Entry, type Request } from "./api.js";
import { OpenCodeFault } from "./contract.js";
import { readRound, sameModel } from "./session.js";
import type { OpenCodeTask } from "./receipts.js";

export type Observer = (task: Readonly<OpenCodeTask>, rows: Entry[], api: Request) => void | Promise<void>;
export type OnChange = (phase: string, commit?: boolean) => void;

function safeName(value: unknown): string {
    const name = string(value);
    return /^[\w.-]{1,80}$/u.test(name) ? name : "工具";
}

function assistantText(message: Entry): string {
    return array(message.content).filter(item => item.type === "text").map(item => string(item.text)).join("");
}

function modelProblem(failure: Entry, task: OpenCodeTask, reportedAt?: number): OpenCodeFault {
    const status = count(failure.status);
    if (status) task.stats.providerStatus = status;
    const label = status ? "（OpenCode HTTP " + status + "）" : "";
    const cause = (code: string, message: string, hint: string) => new OpenCodeFault(code, message + label, hint);
    switch (failure.category) {
        case "compaction-empty": return cause("OPENCODE_COMPACTION", "OpenCode 没有可压缩的历史，本轮已停止",
            "先核对原会话实际完成的部分。仅续做未完成项，若配置了过早触发压缩的阈值，请先检查该设置。");
        case "compaction": return cause("OPENCODE_COMPACTION", "OpenCode 暂时无法压缩对话",
            "请核对原会话实际完成的部分和上下文设置，只续做未完成项。");
        case "package": return cause("OPENCODE_MODEL", "OpenCode 无法为这个模型加载适配包",
            "请核对提供方配置中的 package 是否填写且受本机版本支持，再检查模型名称。");
        case "route": return cause("OPENCODE_MODEL", "OpenCode 找不到这个模型的调用方式",
            "请核对提供方和模型标识；自定义服务还需检查适配包和地址。");
        case "go-access": return cause("OPENCODE_GO_ACCESS", "当前工作区无法使用 OpenCode Go 订阅",
            "请核对登录的工作区与订阅状态。不会自动改用余额或重复提交。");
        case "go-limit": {
            const window = string(failure.window);
            if (window) task.stats.providerLimitWindow = window;
            const period = window === "5h" ? "5 小时" : window === "week" ? "每周" : window === "month" ? "每月" : "本期";
            const wait = count(failure.retryAfterMs);
            let when = "请在订阅页查看恢复时间";
            if (wait) {
                task.stats.providerRetryAfterMs = wait;
                when = "服务建议从本次限额提示起等待 " + Math.ceil(wait / 1000) + " 秒";
                if (reportedAt && reportedAt >= task.createdAt && reportedAt <= Date.now() + 60_000) {
                    task.stats.providerRetryAt = reportedAt + wait;
                    const earliest = Math.ceil((reportedAt + wait) / 1_000) * 1_000;
                    when = "按服务回执，本机时间 " + new Date(earliest).toLocaleString("zh-CN", { hour12: false }) + " 后再试";
                }
            }
            return cause("OPENCODE_LIMIT", "OpenCode Go " + period + "用量已达上限", when + "。不会自动重发或启用额外付费。");
        }
        case "verification": return cause("OPENCODE_VERIFICATION", "Google 要求先完成账号验证",
            "请用当前 Google 账号打开 https://aistudio.google.com/verify-account 查看要求，完成后再继续。");
        case "subscription": return cause("OPENCODE_PLAN", "OpenCode 未确认 Google AI Ultra 订阅资格",
            "请核对订阅账号；已经登录时，检查 Google AI Studio 是否要求验证账号。此提示不能证明月额度用尽，不会自动换用付费 API。");
        case "allowance": return cause("OPENCODE_LIMIT", "模型服务报告本期可用额度已用完",
            "请查看当前订阅的额度恢复时间；本次没有切换账号或转为按量付费。");
        case "prepay": return cause("OPENCODE_BILLING", "模型服务报告预付余额已用完",
            "请核对这把 API Key 所属项目的预付余额。赠金和预付余额分开显示，不要重复提交。");
        case "busy": return cause("OPENCODE_PROVIDER_UNAVAILABLE", "模型服务繁忙",
            "本次尝试已结束。请先核对原会话做到了哪里，稍后只续做未完成部分。");
        case "billing": return cause("OPENCODE_BILLING", "模型服务拒绝了当前计费方式", "请核对当前订阅和用量；不会改用其它计费渠道。");
        case "quota": return cause("OPENCODE_LIMIT", "模型服务繁忙或额度受限", "请查看原会话和额度恢复时间；不会切换付费账号。");
        case "permission": return cause("OPENCODE_PERMISSION", "所选服务拒绝访问", "请核对账号可用范围和所选模型，不要反复提交。");
        case "login": return cause("OPENCODE_LOGIN", "模型服务要求重新确认登录", "请在本机 OpenCode 核对登录，不要在消息中粘贴令牌。");
        case "model": return cause("OPENCODE_MODEL", "此账号无法使用所选模型", "请核对本机模型目录中的名称及可用范围。");
        case "network": return cause("OPENCODE_PROVIDER_UNAVAILABLE", "上游连接或服务异常", "请核对原会话和已执行动作，网络恢复后只续做未完成部分。");
        default: return cause("OPENCODE_FAILED", "OpenCode 未能完成这次提问", "请按原会话检查已经做过的操作和失败原因，再决定从哪里继续。");
    }
}

export function classifyRound(task: OpenCodeTask, rows: Entry[]): { phase: string; outcome?: "succeeded" | "failed" | "cancelled"; problem?: OpenCodeFault } {
    const assistants = rows.filter(row => row.type === "assistant");
    const compactions = rows.filter(row => row.type === "compaction");
    const latest = rows.at(-1);
    const last = assistants.at(-1);
    const tools = assistants.flatMap(row => array(row.content).filter(part => part.type === "tool"));
    const changedModel = assistants.some(row => !sameModel(record(row.model), task.model));
    if (changedModel) throw new OpenCodeFault("OPENCODE_MODEL_CHANGED", "回执使用的模型与请求不同。", "请核对会话，不会把其他模型的结果当成所选模型。");
    const stats = task.stats;
    stats.modelSteps = assistants.length;
    stats.toolCalls = tools.length;
    const edits = tools.filter(part => ["write", "edit", "patch", "apply_patch"].includes(string(part.name)));
    stats.completedEdits = edits.filter(part => record(part.state).status === "completed").length;
    stats.failedEdits = edits.filter(part => record(part.state).status === "error").length;
    stats.failedTools = tools.filter(part => record(part.state).status === "error").length;
    stats.policyBlocks = tools.filter(part => part.policyBlocked === true).length;
    stats.compactionsCompleted = compactions.filter(row => row.status === "completed").length;
    stats.compactionsFailed = compactions.filter(row => row.status === "failed").length;
    const earlyCut = rows.find(row => row.type === "assistant" || row.type === "compaction" && row.status === "completed");
    if (earlyCut?.type === "compaction" && !earlyCut.retainedTail) stats.inputRetentionUnconfirmed = true;
    else delete stats.inputRetentionUnconfirmed;
    const reads = new Map<string, number>();
    let cut = 0;
    let completedReads = 0;
    let repeats = 0;
    let afterCut = 0;
    for (const row of rows) {
        if (row.type === "compaction" && row.status === "completed") cut++;
        for (const part of array(row.content)) {
            const key = string(part.readKey);
            if (!key) continue;
            completedReads++;
            const firstSeenAtCut = reads.get(key);
            if (firstSeenAtCut !== undefined) {
                repeats++;
                if (firstSeenAtCut < cut) afterCut++;
            } else reads.set(key, cut);
        }
    }
    stats.completedReads = completedReads;
    stats.repeatedReads = repeats;
    stats.repeatedAfterCompaction = afterCut;
    const steps = rows.filter(row => row.type === "assistant" || row.type === "compaction" && row.status === "completed");
    for (const [name, select] of [
        ["inputTokens", (row: Entry) => count(record(row.tokens).input)],
        ["outputTokens", (row: Entry) => count(record(row.tokens).output)],
        ["cacheRead", (row: Entry) => count(record(record(row.tokens).cache).read)],
    ] as const) {
        const values = steps.map(select).filter(value => value !== undefined);
        if (values.length && values.length === steps.length) stats[name] = values.reduce((sum, next) => sum + next, 0);
        else delete stats[name];
    }
    const firstToken = assistants.map(item => count(record(item.time).firstToken)).find(value => value !== undefined);
    if (firstToken !== undefined && firstToken >= task.createdAt) stats.firstTokenMs = firstToken - task.createdAt;
    const response = last ? assistantText(last) : "";
    if (assistants.some(item => item !== last && item.finish === "error" && assistantText(item))) {
        stats.discardedPartial = true;
    }
    if (response) {
        stats.firstVisibleMs ??= Date.now() - task.createdAt;
        task.text = response;
    } else delete task.text;
    if (!latest) return { phase: "已受理，等模型开始" };
    if (latest.type === "idle") {
        if (latest.outcome === "interrupted") return { phase: "已停止", outcome: "cancelled" };
        if (latest.outcome === "succeeded" && last?.finish === "stop") return { phase: "已收到回复", outcome: "succeeded" };
        if (last?.finish === "length") return { phase: "输出达到上限", outcome: "failed",
            problem: new OpenCodeFault("OPENCODE_LENGTH", "回复达到模型输出上限。", "已保留可见内容，可沿原会话继续。") };
        if (latest.outcome === "failed" || last?.finish === "error") {
            const previous = rows.at(-2);
            const failure = latest.error
                ?? (previous?.type === "compaction" && previous.status === "failed" ? previous.error : undefined)
                ?? last?.error;
            const problem = modelProblem(record(failure), task, count(record(latest.time).created));
            return { phase: problem.message, outcome: "failed", problem };
        }
        throw new OpenCodeFault("OPENCODE_RESULT_UNKNOWN", "原会话已停止，但没有完整的模型终态。", "请核对原回复和工具结果，不要重复提交。");
    }
    const retry = record(latest.retry);
    if (count(retry.attempt)) {
        stats.nativeRetry = Number(retry.attempt);
        const at = count(retry.at);
        const remaining = at && at > Date.now() ? Math.ceil((at - Date.now()) / 1000) : undefined;
        const failure = record(retry.error);
        const status = count(failure.status);
        const reason = failure.category === "busy" ? "模型服务繁忙" : status === 429 ? "模型服务限流"
            : status && status >= 200 && status < 300 ? "本次响应未完成" : "等待重试";
        if (status) stats.nativeRetryStatus = status;
        else delete stats.nativeRetryStatus;
        if (at) stats.nativeRetryAt = at;
        else delete stats.nativeRetryAt;
        const prefix = status ? "HTTP " + status + " " : "";
        return { phase: "OpenCode " + prefix + reason + "，" + (remaining ? "约 " + remaining + " 秒后进行" : "正在进行") + "第 " + retry.attempt + " 次尝试" };
    }
    if (latest.type === "compaction") {
        if (latest.status === "failed") return { phase: "摘要生成失败，正在检查原会话" };
        return { phase: latest.status === "completed" ? "摘要已生成，等待下一步" : "正在整理对话" };
    }
    const tool = array(latest.content).filter(part => part.type === "tool").at(-1);
    if (tool) {
        const state = record(tool.state);
        const phase = state.status === "completed" ? "已调用 " : state.status === "error" ? "工具返回错误 " : "正在调用 ";
        return { phase: phase + safeName(tool.name) + "（第 " + tools.length + " 次）" };
    }
    return { phase: response ? "正在回复" : "模型正在处理第 " + assistants.length + " 步" };
}

export async function observe(api: Request, task: OpenCodeTask, signal: AbortSignal, progress: OnChange, hook?: Observer) {
    let signature = "";
    let unchangedSince = Date.now();
    let observed = "";
    let previous: Entry[] = [];
    let persistedAt = 0;
    let persistedKey = "";
    for (;;) {
        signal.throwIfAborted();
        const rows = await readRound(api, task, signal, previous);
        if (rows) {
            previous = rows;
            const result = classifyRound(task, rows);
            const latest = rows.at(-1);
            const key = [latest?.id, latest?.status, latest?.finish, latest?.outcome,
                task.stats.toolCalls, task.stats.compactionsCompleted, task.stats.completedReads, task.stats.nativeRetry].join("|");
            if (hook && key !== observed) {
                observed = key;
                await hook(task, rows, api);
            }
            const nextSignature = key + result.phase + createHash("sha256").update(task.text ?? "").digest("hex");
            if (nextSignature !== signature) {
                unchangedSince = Date.now();
                signature = nextSignature;
                const persist = Boolean(result.outcome) || key !== persistedKey || Date.now() - persistedAt >= 2_000;
                if (persist) { persistedAt = Date.now(); persistedKey = key; }
                progress(result.phase, persist);
            } else if (Date.now() - unchangedSince > 30_000) {
                progress(result.phase + "，已等待 " + Math.floor((Date.now() - unchangedSince) / 1000) + " 秒，仍可查询或取消");
            }
            if (result.outcome) return result;
        }
        await pause(Date.now() - unchangedSince > 12_000 ? 1_500 : 550, undefined, { signal });
    }
}
