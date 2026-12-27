import { realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { createHash } from "node:crypto";
import { localAbsolutePath, OpenCodeFault } from "./contract.js";
import { ApiFault, array, count, record, string, type Entry, type Request } from "./api.js";
import type { OpenCodeTask } from "./receipts.js";
import managedPlugin from "./continuity/index.js";

export function permissionRules(writable: boolean): Entry[] {
    const deny = (action: string, resource = "*") => ({ action, resource, effect: "deny" });
    const privateFiles = [".env", ".env.*", "opencode.json", "opencode.jsonc", "auth.json", "*.pem", "*.key"];
    const privateFolders = [".git", ".ssh", ".codex", ".opencode", ".gnupg", ".aws", ".gemini"];
    const blocked = [...privateFiles, ...privateFolders.flatMap(name => [name, name + "/**"])]
        .flatMap(pattern => [pattern, "**/" + pattern]);
    return [...(writable ? [] : [deny("edit")]),
        ...blocked.flatMap(resource => [deny("read", resource), ...(writable ? [deny("edit", resource)] : [])]),
        ...["grep", "external_directory", "shell", "execute", "subagent", "skill", "question", "websearch", "webfetch", "generate_image"].map(action => deny(action))];
}

export function splitModel(model: string): Entry {
    const slash = model.indexOf("/");
    const [id, variant] = model.slice(slash + 1).split("#");
    return { providerID: model.slice(0, slash), id, ...(variant ? { variant } : {}) };
}

export function sameModel(model: Entry, expected: string): boolean {
    const selected = splitModel(expected);
    return model.id === selected.id && model.providerID === selected.providerID
        && (selected.variant ?? "default") === (model.variant ?? "default");
}

export const sessionPath = (task: OpenCodeTask) => {
    if (!/^ses_[A-Za-z0-9_-]{1,196}$/u.test(task.sessionId)) throw new OpenCodeFault("OPENCODE_SESSION", "会话编号无效。", "请核对原任务回执。");
    return "/api/session/" + task.sessionId;
};

function sameDirectory(value: unknown, canonical: string): boolean {
    if (typeof value !== "string" || !localAbsolutePath(value)) return false;
    try { return path.relative(canonical, realpathSync.native(value)) === ""; }
    catch { return false; }
}

export function verifyReceiptLocation(task: OpenCodeTask, info: Entry): void {
    const directory = string(record(info.location).directory);
    if (info.id !== task.sessionId || !sameDirectory(directory, task.cwd)) {
        throw new OpenCodeFault("OPENCODE_SESSION_MISMATCH", "原会话编号或目录不符。", "核对原会话与工作目录，不要重发原任务。");
    }
}

export function verifyBinding(task: OpenCodeTask, info: Entry): void {
    verifyReceiptLocation(task, info);
    const actual = array(info.permissions);
    const expected = permissionRules(task.mode === "workspace");
    if (actual.length !== expected.length || expected.some((rule, index) => Object.entries(rule).some(([key, value]) => actual[index][key] !== value))) {
        throw new OpenCodeFault("OPENCODE_SESSION_MISMATCH", "原会话的目录或权限已变化。", "没有发送新消息。确认工作目录和读写范围后再开独立任务。");
    }
}

async function requireManagedTools(api: Request, directory: string, signal: AbortSignal): Promise<void> {
    const timeout = AbortSignal.any([signal, AbortSignal.timeout(15_000)]);
    try {
        const expected = realpathSync.native(fileURLToPath(new URL("./continuity/", import.meta.url)));
        const route = "/api/plugin?location[directory]=" + encodeURIComponent(directory);
        let waitMs = 120;
        while (!timeout.aborted) {
            const result = await api("GET", route, undefined, timeout, 15_000);
            if (!sameDirectory(record(result.location).directory, directory) || !Array.isArray(result.data)) break;
            const matches = array(result.data).filter(item => item.id === managedPlugin.id);
            if (matches.length) {
                const plugin = matches[0];
                const source = record(plugin.source);
                const status = record(plugin.state).status;
                if (matches.length !== 1 || source.type !== "local" || !sameDirectory(source.path, expected) || status === "failed") break;
                if (status === "active") {
                    if (record(plugin.features).server === true) return;
                    break;
                }
            }
            await delay(waitMs, undefined, { signal: timeout });
            waitMs = Math.min(waitMs * 2, 1_000);
        }
    } catch { signal.throwIfAborted(); }
    signal.throwIfAborted();
    throw new OpenCodeFault("OPENCODE_TOOL_POLICY", "未确认当前目录的受管工具限制，提问未发送。",
        "请核对 OpenCode 版本、本机插件加载状态和项目策略。仍可用原任务编号查询已有结果。");
}

export async function prepareSession(api: Request, task: OpenCodeTask, continuing: boolean, signal: AbortSignal): Promise<void> {
    const uri = sessionPath(task);
    await requireManagedTools(api, task.cwd, signal);
    const model = splitModel(task.model);
    let info: Entry;
    if (continuing) {
        info = record((await api("GET", uri, undefined, signal)).data);
        verifyBinding(task, info);
        const times = record(info.time);
        if ((count(times.busy) ?? 0) > (count(times.idle) ?? 0)) {
            throw new OpenCodeFault("OPENCODE_SESSION_BUSY", "原会话仍在处理任务。", "查看原来的进度，结束后再用这个 sessionId 接续。");
        }
        if (!sameModel(record(info.model), task.model)) {
            await api("POST", uri + "/model", { model }, signal);
            info = record((await api("GET", uri, undefined, signal)).data);
        }
    } else {
        const input = { id: task.sessionId, model, title: "Sandbox " + task.taskId.slice(3, 11),
            location: { directory: task.cwd }, permissions: permissionRules(task.mode === "workspace") };
        try {
            info = record((await api("POST", "/api/session", input, signal, 35_000)).data);
        } catch (error) {
            if (error instanceof ApiFault && error.status < 500) throw error;
            signal.throwIfAborted();
            info = record((await api("GET", uri, undefined, signal)).data);
        }
        verifyBinding(task, info);
        await api("PATCH", uri, { archived: true }, signal);
    }
    verifyBinding(task, info);
    if (!sameModel(record(info.model), task.model)) {
        throw new OpenCodeFault("OPENCODE_MODEL", "没有确认使用所选的 OpenCode 模型和档位。", "请检查模型名和当前账号的可用目录，不会切换到其它供应商。");
    }
}

function projectFailure(value: unknown): Entry | undefined {
    const error = record(value);
    const label = [error.type, error.name, error.code].map(string).join(" ");
    const message = string(error.message);
    const raw = error.status ?? error.statusCode;
    const status = /^[1-5][0-9]{2}$/u.test(String(raw)) ? Number(raw) : undefined;
    if (error.type === "compaction.unavailable") {
        return { category: /nothing to compact yet/i.test(message) ? "compaction-empty" : "compaction", status };
    }
    if (error.type === "provider.no-route") return { category: /unsupported package/iu.test(message) ? "package" : "route", status };
    if (status === 403 && error.type === "provider.go-access") return { category: "go-access", status };
    if (status === 429 && error.type === "provider.go-limit") {
        const window = /\b5[ -]hours?\b/iu.test(message) ? "5h" : /\bweekly\b/iu.test(message) ? "week"
            : /\bmonthly\b/iu.test(message) ? "month" : undefined;
        const delay = error.retryAfterMs;
        const wait = count(typeof delay === "string" && /^\d{1,11}$/u.test(delay) ? Number(delay) : delay);
        return { category: "go-limit", status, window, retryAfterMs: wait && wait <= 366 * 86400000 ? wait : undefined };
    }
    let category: string | undefined;
    if (/account must be verified.*gemini api|https:\/\/aistudio\.google\.com\/verify-account\b/iu.test(message)) category = "verification";
    else if (status === 402 && /prepayment credits are depleted/iu.test(message)) category = "prepay";
    else if (status === 429) category = "quota";
    else if (status === 529) category = "busy";
    else if ((status === 503 || status === 200 && error.type === "provider.internal")
        && /experiencing high demand|at capacity|overloaded/iu.test(message)) category = "busy";
    else if (/eligible google ai ultra plan/iu.test(message)) category = "subscription";
    else if (/monthly.*allowance/iu.test(message)) category = "allowance";
    else if (/model.*(?:not found|not supported|isn't (?:available|included))/iu.test(message)
        || /(?:model|provider).*not.*found/iu.test(label)) category = "model";
    else if (status === 401 || /auth|credential|login/iu.test(label)) category = "login";
    else if (status === 403 || /forbidden|access.denied/iu.test(label)) category = "permission";
    else if (/(?:^|[^a-z0-9])(?:quota|capacity|limit|rate(?:[._ -]?limit(?:ed|ing)?)?)(?:$|[^a-z0-9])/iu.test(label)) category = "quota";
    else if (status === 408 || (status && status >= 500) || /network|timeout|socket|unavailable/iu.test(label)) category = "network";
    else if (status === 402) category = "billing";
    return category || status ? { category, status } : undefined;
}

const permissionActions = new Set(["read", "glob", "grep", "edit", "write", "patch", "apply_patch", "external_directory",
    "shell", "execute", "subagent", "skill", "question", "websearch", "webfetch", "generate_image"]);

function projectMessage(row: Entry): Entry {
    const { id, type, status, time, model, finish, tokens, outcome, retry } = row;
    const result: Entry = { id, type, status, time, model, finish, tokens, outcome };
    if (type === "compaction") result.retainedTail = Boolean(string(record(row.metadata).keepID) || string(row.keepID));
    if (row.error) result.error = projectFailure(row.error);
    if (retry) {
        const next = record(retry);
        result.retry = { attempt: count(next.attempt), at: count(next.at), error: projectFailure(next.error) };
    }
    if (type === "assistant") result.content = array(row.content)
        .filter(part => part.type === "text" || part.type === "tool")
        .map(part => {
            if (part.type === "text") return { type: "text", text: string(part.text) };
            const state = record(part.state);
            const readKey = part.name === "read" && state.status === "completed"
                && state.input != null && state.content != null
                ? createHash("sha256").update(JSON.stringify([state.input, state.content])).digest("hex") : undefined;
            const error = record(state.error);
            const denial = typeof state.error === "string" ? state.error : error.type === "permission.rejected" ? string(error.message) : "";
            const action = /^Permission denied: ([\w./:-]{1,256})$/u.exec(denial)?.[1];
            const policyBlocked = state.status === "error" && (denial === "Blocked by configuration policy"
                || Boolean(action && (permissionActions.has(action) || action === part.name)));
            return { id: part.id, type: "tool", name: part.name, state: { status: state.status }, readKey, policyBlocked };
        });
    return result;
}

function stableMessage(row: Entry): boolean {
    if (row.type === "compaction") return row.status === "completed";
    return row.type === "assistant" && Boolean(row.finish) && count(record(row.time).completed) !== undefined
        && array(row.content).every(part => part.type !== "tool" || ["completed", "error"].includes(string(record(part.state).status)));
}

export async function readRound(api: Request, task: OpenCodeTask, signal: AbortSignal, previous: Entry[] = []): Promise<Entry[] | undefined> {
    const uri = sessionPath(task) + "/message?";
    let cursor = "";
    const messages: Entry[] = [];
    const cursors = new Set<string>();
    const stable = new Map<string, number>();
    for (const [index, row] of previous.entries()) {
        if (!row.id || !stableMessage(row)) break;
        stable.set(string(row.id), index);
    }
    let limit = stable.size ? 3 : 16;
    const recheckSummaries = previous.some(entry => entry.type === "compaction");
    for (let page = 0; page < 1024; page++) {
        const query = cursor ? "cursor=" + encodeURIComponent(cursor) : "order=desc&limit=" + limit;
        let result: Entry;
        try { result = await api("GET", uri + query, undefined, signal); }
        catch (error) {
            if (!(error instanceof OpenCodeFault) || error.code !== "OPENCODE_FRAME" || limit === 1) throw error;
            limit = Math.max(1, Math.floor(limit / 2));
            cursor = "";
            cursors.clear();
            messages.length = 0;
            continue;
        }
        if (!Array.isArray(result.data)) throw new OpenCodeFault("OPENCODE_REPLY", "消息列表不完整。", "核对原会话，不重新发送。");
        for (const row of array(result.data)) {
            if (row.type === "user") {
                if (row.id === task.messageId) return messages.reverse();
                if (row.id && task.acceptedAt && task.submittedAt && (count(record(row.time).created) ?? 0) >= task.submittedAt) {
                    throw new OpenCodeFault("OPENCODE_SESSION_CHANGED", "等待期间，会话中出现另一条提问。", "请按原消息编号核对，避免引用其它回答。");
                }
                return;
            }
            if (row.type === "assistant" || row.type === "compaction" || row.type === "idle") {
                const index = stable.get(string(row.id));
                if (index !== undefined && row.type === previous[index].type && stableMessage(row)
                    && !(messages[0]?.type === "idle" && recheckSummaries)) {
                    return [...previous.slice(0, index), projectMessage(row), ...messages.reverse()];
                }
                messages.push(projectMessage(row));
            }
        }
        cursor = string(record(result.cursor).next);
        if (!cursor) return;
        if (cursors.has(cursor)) throw new OpenCodeFault("OPENCODE_HISTORY", "读取原始记录时分页位置重复。", "保留原任务编号，稍后再查。");
        cursors.add(cursor);
    }
    throw new OpenCodeFault("OPENCODE_HISTORY", "未在近期记录中定位到这条提问。", "原会话未清空，请按消息编号核查。");
}

export function isSubmissionRejection(error: unknown): error is ApiFault {
    return error instanceof ApiFault && [400, 401, 403, 404, 409].includes(error.status);
}

export async function submitOnce(api: Request, task: OpenCodeTask, prompt: string, signal: AbortSignal): Promise<void> {
    const uri = sessionPath(task);
    const id = task.messageId;
    try {
        const metadata = task.mode === "workspace" ? { sandboxReceipt: id } : undefined;
        const ack = record((await api("POST", uri + "/prompt", { id, text: prompt, ...(metadata ? { metadata } : {}) }, signal, 30_000)).data);
        if (ack.id === id && ack.sessionID === task.sessionId && ack.type === "user" && record(ack.payload).text === prompt) return;
    } catch (error) {
        if (isSubmissionRejection(error)) throw error;
        signal.throwIfAborted();
    }
    for (const wait of [0, 300, 850]) {
        if (wait) await delay(wait, undefined, { signal });
        try {
            const existing = record((await api("GET", uri + "/message/" + encodeURIComponent(id), undefined, signal)).data);
            if (existing.type === "user" && existing.id === id && existing.text === prompt) return;
            if (existing.id) break;
        } catch (error) {
            signal.throwIfAborted();
            if (!(error instanceof ApiFault && error.status === 404)) break;
        }
    }
    throw new OpenCodeFault("OPENCODE_RESULT_UNKNOWN", "没有收到与原提问匹配的回执。", "保留原任务编号查询；未再次发送。");
}
