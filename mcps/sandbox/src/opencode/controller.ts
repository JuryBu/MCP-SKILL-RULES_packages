import { statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { type Request, record } from "./api.js";
import { type OpenCodeCommand, OpenCodeFault, type RunInput, type TaskInput } from "./contract.js";
import { type Observer, observe, classifyRound } from "./observe.js";
import { OpenCodePool } from "./pool.js";
import type { ProcessExit } from "./native.js";
import { OpenCodeReceipts, type OpenCodeTask, digest, terminal } from "./receipts.js";
import { isSubmissionRejection, prepareSession, readRound, sessionPath, submitOnce, verifyBinding, verifyReceiptLocation } from "./session.js";
import { serializeResourceAdmissionError } from "../resource-admission-runtime.js";

type CancelReason = "user" | "shutdown" | "deadline";
type FinalCheck = "compaction" | "assistant" | "user" | void;
interface Current {
    task: OpenCodeTask;
    run: Promise<void>;
    cancel: AbortController;
    reason?: CancelReason;
}
export interface View {
    task: OpenCodeTask;
    replayed?: boolean;
}

function exitDetail(task: OpenCodeTask, report: ProcessExit) {
    task.stats.processExitConfirmed = report.stopped;
    if (report.peakBytes !== undefined) task.stats.processPeakBytes = report.peakBytes;
    if (report.limited !== undefined) task.stats.processMemoryLimitHit = report.limited;
    if (report.activeProcesses !== undefined) task.stats.processActiveAtRelease = report.activeProcesses;
    if (report.runnerExitCode !== undefined) task.stats.runnerExitCode = report.runnerExitCode;
    if (report.processExitCode !== undefined) task.stats.processExitCode = report.processExitCode;
    const reason = report.limited ? "本机 OpenCode 进程触发内存上限后退出" : "本机 OpenCode 服务进程已退出";
    return reason + (report.stopped ? "" : "，没有确认子进程是否已全部清理");
}

function translate(error: unknown, uncertain: boolean, task: OpenCodeTask, exitReport?: ProcessExit) {
    if (uncertain) {
        const reason = exitReport ? exitDetail(task, exitReport) : "连接中断";
        return new OpenCodeFault("OPENCODE_RESULT_UNKNOWN", reason + "，尚未确认原任务的结果。", "用原 ownerId 和 taskId 调 action=status、waitSeconds=30 核对原消息，不要重复发送。");
    }
    if (error instanceof OpenCodeFault) return error;
    const pressure = serializeResourceAdmissionError(error);
    if (pressure) {
        task.stats.admissionReason = pressure.type;
        task.stats.queueMs = pressure.queueWaitMs;
        const retryable = ["admission_timeout", "admission_queue_full"].includes(pressure.type);
        if (retryable && pressure.retryAfterMs > 0) task.stats.retryAfterMs = pressure.retryAfterMs;
        if (pressure.type === "admission_transport_failed") return new OpenCodeFault("OPENCODE_ADMISSION_TRANSPORT",
            "没有收到资源调度回复。", "模型未启动。先检查本机 Sandbox 连接和资源状态。");
        if (pressure.type === "admission_invalid_reply") return new OpenCodeFault("OPENCODE_ADMISSION_PROTOCOL",
            "资源许可回包格式不匹配，任务未启动。", "请先核对 Sandbox 与冷工作进程版本，不要反复重试。"
                + (task.stats.canContinueSession === true ? "版本一致后可沿原 sessionId 续聊。" : ""));
        if (pressure.type === "admission_aborted") return new OpenCodeFault("OPENCODE_ADMISSION_CANCELLED",
            "等待启动期间已取消。", "提问没有发给模型。");
        const retryContext = task.stats.canContinueSession
            ? "保留原 sessionId，换新 requestId 继续。"
            : "不填 sessionId，换新 requestId 提问。";
        return new OpenCodeFault("OPENCODE_ADMISSION", retryable ? "等待本机资源，未能启动。" : "启动内存需求超出本机配置上限。",
            retryable ? "原问题没有发送。待资源恢复后，" + retryContext : "等待不能解除限制。请先检查启动预算和本机限制。", retryable);
    }
    return new OpenCodeFault("OPENCODE_START", "未能启动本机 OpenCode。", "请核对安装和工作目录，原问题尚未提交。");
}

function projectPolicyVersion(directory: string) {
    const roots = new Set<string>();
    try {
        for (let current = directory; ; current = path.dirname(current)) {
            roots.add(current);
            roots.add(path.join(current, ".opencode"));
            if (path.dirname(current) === current) break;
        }
        for (const home of new Set([homedir(), process.env.HOME].filter((value): value is string => !!value && path.isAbsolute(value)))) {
            roots.add(path.join(home, ".opencode"));
            roots.add(path.join(home, ".config", "opencode"));
        }
        const xdg = process.env.XDG_CONFIG_HOME;
        if (xdg) roots.add(path.resolve(directory, xdg, "opencode"));
        const versions: string[] = [];
        for (const root of roots) {
            versions.push(root);
            for (const name of ["opencode.json", "opencode.jsonc"]) {
                const entry = statSync(path.join(root, name), { bigint: true, throwIfNoEntry: false });
                versions.push(entry ? [entry.dev, entry.ino, entry.size, entry.mtimeNs, entry.ctimeNs].join(":") : "");
            }
        }
        return JSON.stringify(versions);
    } catch { return null; }
}

function sharedKey(task: OpenCodeTask, policy = projectPolicyVersion(task.cwd)) {
    return task.standalone || policy === null ? task.taskId : digest(JSON.stringify([task.owner, task.cwd, task.mode, policy]));
}

export class OpenCodeController {
    private running = new Map<string, Current>();
    private resolving = new Map<string, Promise<FinalCheck>>();
    private missingFinal = new Set<string>();
    private stopping = false;

    constructor(readonly receipts = new OpenCodeReceipts(), readonly pool = new OpenCodePool(),
        private readonly observer?: Observer, private readonly deadlineMs = 45 * 60_000) {}

    get active() { return this.running.size + this.resolving.size; }

    async invoke(command: OpenCodeCommand, signal?: AbortSignal): Promise<View> {
        if (command.action !== "run") return this.lookup(command);
        if (this.stopping) throw new OpenCodeFault("OPENCODE_STOPPING", "服务正在关闭。", "请稍后再试。", true);
        signal?.throwIfAborted();
        const { task, fresh } = this.receipts.reserve(command);
        if (!fresh) return { ...(await this.lookup({ action: "status", taskId: task.taskId, ownerId: command.ownerId, waitSeconds: command.waitSeconds })), replayed: true };
        const entry: Current = { task, cancel: new AbortController(), run: Promise.resolve() };
        this.running.set(task.taskId, entry);
        const deadline = setTimeout(() => this.cancel(entry, "deadline"), this.deadlineMs).unref();
        entry.run = this.execute(entry, command).catch(() => {
            this.missingFinal.add(task.taskId);
            task.state = "unknown";
            task.phase = "未能保存最后一份回执";
            task.fault = { code: "OPENCODE_RECEIPT", message: task.phase, hint: "检查存储空间，再用原 ownerId 和 taskId 调 action=status 查回，不要重复提交。", retryable: false };
        }).finally(() => {
            clearTimeout(deadline);
            this.running.delete(task.taskId);
        });
        const abort = () => this.cancel(entry, "user");
        signal?.addEventListener("abort", abort, { once: true });
        try {
            await this.wait(entry, command.waitSeconds ?? (command.background === false ? 35 : 0));
            return { task };
        } finally {
            signal?.removeEventListener("abort", abort);
        }
    }

    private async wait(entry: Current, seconds: number) {
        if (!seconds || terminal(entry.task.state)) return;
        let timer: NodeJS.Timeout | undefined;
        try {
            await Promise.race([entry.run, new Promise<void>(done => { timer = setTimeout(done, seconds * 1000); })]);
        } finally { clearTimeout(timer); }
    }

    private cancel(entry: Current, reason: CancelReason) {
        if (terminal(entry.task.state) || entry.cancel.signal.aborted) return;
        entry.reason = reason;
        entry.task.cancelReason = reason;
        entry.task.state = "cancelling";
        entry.task.phase = "正在确认停止结果";
        try { this.receipts.update(entry.task); }
        catch { entry.task.phase = "停止请求未能保存，仍在核对执行状态"; }
        entry.cancel.abort();
    }

    private async lookup(command: TaskInput): Promise<View> {
        let saved = command.requestId !== undefined ? this.receipts.readRequest(command.ownerId, command.requestId)
            : this.receipts.read(command.ownerId, command.taskId);
        const active = this.running.get(saved.taskId);
        if (active) {
            if (command.action === "cancel") this.cancel(active, "user");
            await this.wait(active, command.waitSeconds ?? (command.action === "cancel" ? 3 : 0));
            return { task: active.task };
        }
        const waitSeconds = command.waitSeconds ?? 5;
        let lastReceipt: FinalCheck = undefined;
        if (command.action === "status" && saved.submittedAt && (!terminal(saved.state) || saved.state === "unknown")
            && waitSeconds > 0 && !this.stopping && this.receipts.isLatest(saved)) {
            let pending = this.resolving.get(saved.taskId);
            if (!pending) {
                pending = this.reconcile(saved, command.ownerId).catch(() => {}).finally(() => this.resolving.delete(saved.taskId));
                this.resolving.set(saved.taskId, pending);
            }
            let timer: NodeJS.Timeout | undefined;
            try {
                lastReceipt = await Promise.race([pending, new Promise<void>(done => { timer = setTimeout(done, waitSeconds * 1000); })]);
            } finally { clearTimeout(timer); }
            saved = this.receipts.read(command.ownerId, saved.taskId);
        }
        if (!terminal(saved.state)) {
            saved.state = "unknown";
            saved.phase = "原执行进程不在当前服务中";
            saved.fault = { code: "OPENCODE_RESULT_UNKNOWN", message: "尚未找到最终回执。", hint: "用原 ownerId 和 taskId 调 action=status、waitSeconds=30 核实，不要重复发送。", retryable: false };
        }
        if (lastReceipt && saved.state === "unknown") saved.stats.lastReceipt = lastReceipt;
        return { task: saved };
    }

    private async reconcile(task: OpenCodeTask, ownerId: string): Promise<FinalCheck> {
        if (task.state !== "unknown" && !this.missingFinal.has(task.taskId)) {
            try { process.kill(task.workerPid, 0); return; }
            catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") return; }
        }
        const signal = AbortSignal.timeout(35_000);
        const options = { ownerId, cwd: task.cwd, signal, retry: () => {}, onPhase: () => {} };
        return this.pool.use<FinalCheck>(sharedKey(task), task.standalone, options, async server => {
            const info = record((await server.api("GET", sessionPath(task), undefined, signal)).data);
            verifyReceiptLocation(task, info);
            const round = await readRound(server.api, task, signal);
            if (!round || !this.receipts.isLatest(task)) return;
            const latest = round.at(-1)?.type;
            if (latest === "compaction" || latest === "assistant") return latest;
            if (latest !== "idle") return "user";
            const persisted = this.receipts.read(ownerId, task.taskId);
            if (terminal(persisted.state) && persisted.state !== "unknown") return;
            const result = classifyRound(persisted, round);
            if (!result.outcome) return;
            persisted.stats.recoveredByMessage = true;
            persisted.phase = "从原会话核实：" + result.phase;
            this.receipts.finish(persisted, result.outcome, result.problem);
            this.missingFinal.delete(task.taskId);
        });
    }

    private async settleCancellation(task: OpenCodeTask, api: Request) {
        const signal = AbortSignal.timeout(8_000);
        let interruptUnknownUntil = Infinity;
        verifyBinding(task, record((await api("GET", sessionPath(task), undefined, signal)).data));
        while (!signal.aborted) {
            const rows = await readRound(api, task, signal);
            if (rows && task.acceptedAt === undefined) task.stats.recoveredByMessage = true;
            if (rows?.at(-1)?.type === "idle") return classifyRound(task, rows);
            if (Date.now() >= interruptUnknownUntil) return;
            if (rows && !task.interruptSentAt && this.receipts.isLatest(task)) {
                task.interruptSentAt = Date.now();
                this.receipts.update(task);
                try { await api("POST", sessionPath(task) + "/interrupt?resume=false", undefined, signal); }
                catch {
                    interruptUnknownUntil = Date.now() + 1_500;
                    task.phase = "停止回执未确认，正在查原任务";
                }
                continue;
            }
            await delay(220, undefined, { signal });
        }
    }

    private async execute(entry: Current, command: RunInput) {
        const { task, cancel } = entry;
        const { signal } = cancel;
        const progress = (phase: string, commit = false) => {
            if (signal.aborted) return;
            if (task.phase === phase && !commit) return;
            task.phase = phase;
            task.phaseAt = Date.now();
            if (commit) this.receipts.update(task);
        };
        const retry = (info: { reason: string; retryNumber: number; retryAfterMs: number }) => {
            if (signal.aborted || terminal(task.state)) return;
            task.stats.connectionRetries = Number(task.stats.connectionRetries ?? 0) + 1;
            task.stats.retryAfterMs = info.retryAfterMs;
            progress(info.reason + "（" + Math.ceil(info.retryAfterMs / 1000) + " 秒后）", true);
        };
        const boot = { ownerId: command.ownerId, cwd: task.cwd, signal, retry, onPhase: progress };
        let uncertain = false;
        let exitReport: ProcessExit | undefined;
        try {
            const policy = projectPolicyVersion(task.cwd);
            if (policy === null) throw new OpenCodeFault("OPENCODE_TOOL_POLICY", "无法核对项目设置，提问未发送。", "请检查项目设置文件是否可访问。");
            const result = await this.pool.use(sharedKey(task, policy), task.standalone, boot, async (server, reused) => {
                const api = server.forCall?.(retry) ?? server.api;
                task.stats.reused = reused;
                task.stats.startupMs = reused ? 0 : server.readyMs;
                task.stats.queueMs = reused ? 0 : server.queuedMs;
                task.startedAt = Date.now();
                progress(command.sessionId ? "核对原会话和工具权限" : "准备私有会话并核对工具权限", true);
                await prepareSession(api, task, Boolean(command.sessionId), signal);
                if (projectPolicyVersion(task.cwd) !== policy) {
                    throw new OpenCodeFault("OPENCODE_POLICY_CHANGED", "准备期间项目设置发生变化，提问未发送。",
                        "请确认最新的权限与目录，设置稳定后换一个 requestId 再试。", true);
                }
                this.receipts.bindModel(task);
                signal.throwIfAborted();
                task.state = "running";
                task.submittedAt = Date.now();
                progress("正在提交原提问", true);
                uncertain = true;
                try {
                    try { await submitOnce(api, task, command.prompt, signal); }
                    catch (error) {
                        if (isSubmissionRejection(error)) uncertain = false;
                        throw error;
                    }
                    task.acceptedAt = Date.now();
                    task.stats.acceptMs = task.acceptedAt - task.submittedAt;
                    progress("OpenCode 已受理，等待模型", true);
                    const terminal = await observe(api, task, signal, progress, this.observer);
                    uncertain = false;
                    return terminal;
                } catch (error) {
                    if (signal.aborted && uncertain) {
                        const stopped = await this.settleCancellation(task, api).catch(() => undefined);
                        if (stopped?.outcome) { uncertain = false; return stopped; }
                    }
                    exitReport = server.exitReport;
                    throw error;
                }
            });
            if (!result.outcome) throw new OpenCodeFault("OPENCODE_RESULT_UNKNOWN", "没有收到任务终态。", "请检查原会话。");
            task.phase = result.phase;
            if (result.outcome === "cancelled" && entry.reason === "deadline") task.phase = "等待超时，已停止";
            this.receipts.finish(task, result.outcome, result.problem);
        } catch (error) {
            if (terminal(task.state)) {
                this.receipts.update(task);
                return;
            }
            if (!uncertain && signal.aborted) {
                task.phase = entry.reason === "deadline" ? "等待超时，未发送" : "已取消，未发送";
                this.receipts.finish(task, "cancelled");
                return;
            }
            const fault = translate(error, uncertain, task, exitReport);
            task.phase = fault.message;
            this.receipts.finish(task, uncertain ? "unknown" : "failed", fault);
        }
    }

    async close() {
        this.stopping = true;
        for (const entry of this.running.values()) this.cancel(entry, "shutdown");
        await Promise.allSettled([...this.running.values()].map(entry => entry.run));
        await Promise.allSettled(this.resolving.values());
        await this.pool.close();
    }
}
