import { randomUUID, createHash } from "node:crypto";
import { closeSync, existsSync, fsyncSync, linkSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { homedir } from "node:os";
import { DATA_ROOT } from "../temp-store.js";
import { localAbsolutePath, OpenCodeFault, type RunInput } from "./contract.js";

export type TaskState = "starting" | "running" | "cancelling" | "succeeded" | "cancelled" | "failed" | "unknown";
export interface OpenCodeTask {
    workerPid: number;
    taskId: string;
    sessionId: string;
    messageId: string;
    requestId: string;
    signature: string;
    owner: string;
    cwd: string;
    model: string;
    mode: RunInput["mode"];
    standalone: boolean;
    state: TaskState;
    phase: string;
    phaseAt: number;
    createdAt: number;
    startedAt?: number;
    submittedAt?: number;
    acceptedAt?: number;
    cancelReason?: "user" | "shutdown" | "deadline";
    interruptSentAt?: number;
    finishedAt?: number;
    fault?: { code: string; message: string; hint: string; retryable: boolean };
    text?: string;
    stats: Record<string, number | string | boolean>;
}

export interface SessionReceipt {
    owner: string;
    cwd: string;
    model: string;
    mode: RunInput["mode"];
    sessionId: string;
    lastTask: string;
}

export const digest = (value: string): string => createHash("sha256").update(value).digest("hex");
export const terminal = (state: TaskState): boolean => ["succeeded", "failed", "cancelled", "unknown"].includes(state);
const uidPattern = /^oc-[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/u;
function taskKey(owner: string, request: string): string {
    const id = digest(JSON.stringify([owner, request]));
    return "oc-" + [id.slice(0, 8), id.slice(8, 12), id.slice(12, 16), id.slice(16, 20), id.slice(20, 32)].join("-");
}

function load<T>(file: string): T | undefined {
    try { return JSON.parse(readFileSync(file, "utf8")) as T; }
    catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
        throw new OpenCodeFault("OPENCODE_RECEIPT", "无法读取已有任务记录。", "请保留原记录，核对磁盘状态后再查，勿重发。");
    }
}

function publish(file: string, data: unknown, exclusive: boolean): boolean {
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const tmp = file + "." + randomUUID() + ".tmp";
    const descriptor = openSync(tmp, "wx", 0o600);
    try {
        try {
            writeFileSync(descriptor, JSON.stringify(data), "utf8");
            fsyncSync(descriptor);
        } finally { closeSync(descriptor); }
        if (!exclusive) renameSync(tmp, file);
        else {
            try { linkSync(tmp, file); }
            catch (error) {
                if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
                throw error;
            }
        }
        return true;
    } finally { if (existsSync(tmp)) try { unlinkSync(tmp); } catch {} }
}

function resolveDirectory(value: string): string {
    const protectedPath = () => new OpenCodeFault("OPENCODE_DIRECTORY", "不能选择主目录、磁盘根目录或受保护的内部目录。", "请选择可以交给所选模型的独立本地项目目录。");
    if (!localAbsolutePath(value)) {
        throw new OpenCodeFault("OPENCODE_DIRECTORY", "工作目录必须是本地绝对路径。", "请传本机项目目录的完整路径，不使用网络共享。");
    }
    try {
        const canonical = realpathSync.native(value);
        if (!statSync(canonical).isDirectory()) throw Error();
        if (path.parse(canonical).root === canonical || /^[/\\]{2}/u.test(canonical)
            || /(?:^|[/\\])\.(?:ssh|gnupg|aws|git|codex|opencode)(?:[/\\]|$)/iu.test(canonical)) throw protectedPath();
        const home = realpathSync.native(homedir());
        const relativeHome = path.relative(canonical, home);
        if (!path.isAbsolute(relativeHome) && relativeHome !== ".." && !relativeHome.startsWith(".." + path.sep)) throw protectedPath();
        const inHome = path.relative(home, canonical).replaceAll("\\", "/");
        const privateAppData = /^AppData(?:\/|$)/iu.test(inHome) && !/^AppData\/Local\/Temp\/.+/iu.test(inHome);
        if (privateAppData || /^(?:\.config\/opencode|\.local\/share\/(?:opencode|sandbox-agent)|\.gemini\/antigravity|\.codex-toolkit)(?:\/|$)/iu.test(inHome)
            || /^(?:\.gemini|\.config|\.local|\.local\/share)$/iu.test(inHome)) throw protectedPath();
        return canonical;
    } catch (error) {
        if (error instanceof OpenCodeFault) throw error;
        throw new OpenCodeFault("OPENCODE_DIRECTORY", "工作目录不存在、不可访问或实际是文件。", "核对 cwd 的路径和目录访问权限。尚未启动 OpenCode。");
    }
}

function noSession(): never {
    throw new OpenCodeFault("OPENCODE_SESSION", "未找到属于当前调用方和工作区的会话。", "请从原任务回执复制 sessionId，并使用相同工作目录和权限。不会另开会话。");
}

function exited(pid: number): boolean {
    if (!Number.isSafeInteger(pid) || pid <= 0 || pid === process.pid) return false;
    try { process.kill(pid, 0); return false; }
    catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH"; }
}

export class OpenCodeReceipts {
    constructor(readonly root = path.join(DATA_ROOT, "opencode")) {}
    private taskFile(id: string): string {
        if (!uidPattern.test(id)) throw new OpenCodeFault("OPENCODE_TASK", "任务编号无效。", "请复制原任务的 taskId。");
        return path.join(this.root, "tasks", id + ".json");
    }
    private sessionFile(id: string): string {
        if (!/^ses_[A-Za-z0-9_-]{1,196}$/u.test(id)) noSession();
        return path.join(this.root, "sessions", digest(id) + ".json");
    }
    readRequest(ownerId: string, requestId: string): OpenCodeTask {
        const task = this.read(ownerId, taskKey(digest(ownerId), requestId));
        if (task.requestId !== requestId) throw new OpenCodeFault("OPENCODE_RECEIPT", "任务记录与原请求编号不符。", "请核对原回执，不要重复提交。");
        return task;
    }
    read(ownerId: string, id: string): OpenCodeTask {
        const task = load<OpenCodeTask>(this.taskFile(id));
        if (!task || task.owner !== digest(ownerId) || task.taskId !== id) {
            throw new OpenCodeFault("OPENCODE_TASK", "当前调用方暂未查到这项任务。", "请核对原 ownerId 和 taskId 或 requestId。若刚断联，请稍后用 action=status 再查，不能用 run 查单。");
        }
        if (!task.submittedAt && (task.state === "starting" || task.state === "cancelling") && exited(task.workerPid)) {
            const current = load<OpenCodeTask>(this.taskFile(id));
            if (!current || current.taskId !== id || current.owner !== task.owner || current.workerPid !== task.workerPid) {
                throw new OpenCodeFault("OPENCODE_TASK", "核对时原任务回执已变化。", "请使用原 ownerId 和 taskId 重新查询，不要重发提问。");
            }
            if (current.submittedAt || current.state !== task.state) return current;
            current.phase = "发送前原进程已退出";
            this.finish(current, current.cancelReason ? "cancelled" : "failed", current.cancelReason ? undefined :
                new OpenCodeFault("OPENCODE_NOT_SENT", "原进程在提交前退出了。", "这条提问没有发给模型。可用新 requestId 再试。", true));
            return current;
        }
        return task;
    }
    reserve(input: RunInput): { task: OpenCodeTask; fresh: boolean } {
        const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");
        mkdirSync(this.root, { recursive: true, mode: 0o700 });
        const gate = new DatabaseSync(path.join(this.root, "reservation.sqlite"));
        try {
            try { gate.exec("PRAGMA busy_timeout = 250; BEGIN IMMEDIATE"); }
            catch {
                throw new OpenCodeFault("OPENCODE_RESERVATION", "暂时无法登记新提问。", "未启动任务，请检查本机存储状态后用原 requestId 重试。", true);
            }
            return this.reserveExclusive(input);
        } finally { gate.close(); }
    }
    private reserveExclusive(input: RunInput): { task: OpenCodeTask; fresh: boolean } {
        const owner = digest(input.ownerId);
        const requestId = input.requestId ?? randomUUID();
        const taskId = taskKey(owner, requestId);
        const filename = this.taskFile(taskId);
        const cwd = resolveDirectory(input.cwd);
        const signature = digest(JSON.stringify([cwd, input.model, input.sessionId, input.mode, input.standalone === true, input.prompt]));
        const existing = () => {
            const task = this.readRequest(input.ownerId, requestId);
            const legacy = task.signature !== signature && cwd === task.cwd &&
                task.signature === digest(JSON.stringify([input.cwd, input.model, input.sessionId, input.mode, input.standalone, input.prompt]));
            if (task.signature !== signature && !legacy) throw new OpenCodeFault("OPENCODE_REQUEST_CONFLICT", "这个 requestId 已用于另一条提问。", "查原任务请用 action=status 和原 requestId；新提问需新编号。");
            return { task, fresh: false };
        };
        if (existsSync(filename)) return existing();
        const sessionId = input.sessionId ?? "ses_" + randomUUID().replaceAll("-", "");
        const sessionPath = this.sessionFile(sessionId);
        const saved = load<SessionReceipt>(sessionPath);
        let canContinueSession = false;
        if (input.sessionId) {
            if (!saved || saved.owner !== owner || saved.sessionId !== sessionId) noSession();
            if (saved.cwd !== cwd) throw new OpenCodeFault("OPENCODE_SESSION", "续聊目录与原会话不同。", "用原 cwd 续聊。切换项目时请省略 sessionId 新开会话。");
            if (saved.mode !== input.mode) throw new OpenCodeFault("OPENCODE_SESSION", "续聊不能改变原会话的读写权限。", "请沿用 mode=" + saved.mode + "。确需改变权限时，确认授权后省略 sessionId 新开会话。");
            const previous = this.read(input.ownerId, saved.lastTask);
            canContinueSession = previous.sessionId === sessionId && (previous.acceptedAt !== undefined
                || previous.stats.recoveredByMessage === true || previous.stats.canContinueSession === true);
            if (!terminal(previous.state) || previous.state === "unknown") {
                throw new OpenCodeFault("OPENCODE_SESSION_BUSY", "原会话还有任务未确认结束。", "用原 ownerId 调 action=status、taskId=" + previous.taskId + "、waitSeconds=30，核实终态后再继续。");
            }
            if (!canContinueSession) throw new OpenCodeFault("OPENCODE_SESSION", "原提问未确认受理，不能用预留编号续聊。",
                "先查原任务。已确认启动前失败时，省略 sessionId 并使用新 requestId 另开会话。");
        }
        const model = input.model ?? saved?.model;
        if (!model) noSession();
        const now = Date.now();
        const task: OpenCodeTask = {
            taskId, owner, workerPid: process.pid, requestId, signature, cwd, sessionId, model, mode: input.mode, standalone: input.standalone === true,
            messageId: "msg_" + randomUUID().replaceAll("-", ""), createdAt: now, phaseAt: now, state: "starting", phase: "准备中",
            stats: canContinueSession ? { canContinueSession } : {},
        };
        if (!publish(filename, task, true)) return existing();
        try {
            const current = load<SessionReceipt>(sessionPath);
            if (current?.lastTask !== saved?.lastTask) throw new OpenCodeFault("OPENCODE_SESSION_CHANGED", "等待时原会话有新进展。", "请查看最新回执再继续。");
            publish(sessionPath, { sessionId, cwd, owner, model: saved?.model ?? model, mode: input.mode, lastTask: taskId }, false);
            return { task, fresh: true };
        } catch (error) {
            const fault = error instanceof OpenCodeFault ? error : new OpenCodeFault("OPENCODE_RECEIPT", "无法登记会话。", "检查工作目录和磁盘。");
            this.finish(task, "failed", fault);
            throw fault;
        }
    }
    update(task: OpenCodeTask): void { publish(this.taskFile(task.taskId), task, false); }
    isLatest(task: OpenCodeTask): boolean {
        const binding = load<SessionReceipt>(this.sessionFile(task.sessionId));
        return binding?.lastTask === task.taskId && binding.owner === task.owner && binding.cwd === task.cwd && binding.mode === task.mode;
    }
    bindModel(task: OpenCodeTask): void {
        const path = this.sessionFile(task.sessionId);
        const saved = load<SessionReceipt>(path);
        if (!saved || saved.lastTask !== task.taskId || saved.owner !== task.owner) noSession();
        publish(path, { ...saved, model: task.model }, false);
    }
    finish(task: OpenCodeTask, state: TaskState, fault?: OpenCodeFault): void {
        task.state = state;
        task.finishedAt = Date.now();
        delete task.fault;
        if (fault) task.fault = { code: fault.code, message: fault.message, hint: fault.hint, retryable: fault.retryable };
        this.update(task);
    }
}
