import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { existsSync, realpathSync, statSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { acquireResourceLease } from "../resource-admission-runtime.js";
import { createWindowsJobLaunch, readWindowsJobMetadata, removeWindowsJobMetadata } from "../windows-job-runner.js";
import { localApi, type Request, type Retry } from "./api.js";
import { localAbsolutePath, OpenCodeFault } from "./contract.js";

function npmExecutable(env: NodeJS.ProcessEnv): string | undefined {
    return env.APPDATA && path.join(env.APPDATA, "npm", "node_modules", "@opencode", "cli", "bin", "opencode.exe");
}

export function serviceReservationMB(executable: string, env = process.env, platform = process.platform): number {
    const installed = npmExecutable(env);
    return platform === "win32" && !env.SANDBOX_OPENCODE_PATH && installed && path.isAbsolute(installed)
        && installed.toLowerCase() === executable.toLowerCase() ? 832 : 1050;
}

export function resolveExecutable(env = process.env, home = homedir()): string {
    const candidates = env.SANDBOX_OPENCODE_PATH ? [env.SANDBOX_OPENCODE_PATH] : process.platform === "win32"
        ? [npmExecutable(env),
            env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, "opencode", "opencode-cli.exe"), path.join(home, ".opencode", "bin", "opencode.exe")]
        : [path.join(home, ".opencode", "bin", "opencode"), "/usr/local/bin/opencode", "/usr/bin/opencode"];
    for (const item of candidates) {
        if (!item || !localAbsolutePath(item) || !existsSync(item) || process.platform === "win32" && !/\.exe$/iu.test(item)) continue;
        try {
            const canonical = realpathSync.native(item);
            if (statSync(canonical).isFile()) return canonical;
        } catch {}
    }
    throw new OpenCodeFault("OPENCODE_NOT_INSTALLED", "本机没有找到 OpenCode 可执行程序。", "先安装支持 v2 的 OpenCode，或由维护者设置 SANDBOX_OPENCODE_PATH。其它 Sandbox 工具仍可用。");
}

export function childEnvironment(password: string, env = process.env): NodeJS.ProcessEnv {
    const keep = /^(?:USERPROFILE|USERNAME|APPDATA|LOCALAPPDATA|PROGRAMDATA|PROGRAMFILES(?:\(X86\))?|SYSTEMDRIVE|SYSTEMROOT|WINDIR|TEMP|TMP|COMSPEC|HOME|PATH|PATHEXT|HTTP_PROXY|HTTPS_PROXY|NO_PROXY|ALL_PROXY|LANG|TERM|HOMEDRIVE|HOMEPATH|PROCESSOR_ARCHITECTURE|SSL_CERT_FILE|NODE_EXTRA_CA_CERTS|XDG_CONFIG_HOME|XDG_CACHE_HOME|XDG_DATA_HOME|XDG_STATE_HOME)$/i;
    const pluginDirectory = realpathSync.native(fileURLToPath(new URL("./continuity/", import.meta.url)));
    const plugins = [pathToFileURL(pluginDirectory + path.sep).href];
    return { ...Object.fromEntries(Object.entries(env).filter(([name]) => keep.test(name))),
        OPENCODE_CONFIG_CONTENT: JSON.stringify({ plugins }), OPENCODE_PASSWORD: password, NO_COLOR: "1" };
}

async function ephemeralPort(): Promise<number> {
    const socket = createServer();
    await new Promise<void>((resolve, reject) => { socket.once("error", reject).listen(0, "127.0.0.1", resolve); });
    const address = socket.address();
    await new Promise<void>((resolve, reject) => socket.close(error => error ? reject(error) : resolve()));
    if (!address || typeof address === "string" || address.port === 28894) throw new OpenCodeFault("OPENCODE_PORT", "没有取得独立服务端口。", "服务尚未启动，请稍后再试。", true);
    return address.port;
}

export interface ProcessExit {
    peakBytes?: number;
    stopped: boolean;
    limited?: boolean;
    runnerExitCode?: number;
    processExitCode?: number;
    activeProcesses?: number;
}

export interface OpenCodeProcess {
    readonly api: Request;
    forCall?(onRetry: Retry): Request;
    readonly readyMs: number;
    readonly queuedMs: number;
    readonly alive: boolean;
    readonly closed: Promise<ProcessExit>;
    readonly exitReport?: ProcessExit;
    probeIdle?(): Promise<boolean>;
    stop(): Promise<void>;
}

export interface Boot {
    cwd: string;
    ownerId: string;
    signal: AbortSignal;
    retry: Retry;
    onPhase: (state: string) => void;
}

export async function startServer(options: Boot): Promise<OpenCodeProcess> {
    const exe = resolveExecutable();
    const { cwd, ownerId, signal } = options;
    options.onPhase("等待本机内存");
    const lease = await acquireResourceLease({ ownerId, reservationMB: serviceReservationMB(exe), signal });
    let childCreated = false;
    let terminate: (() => Promise<void>) | undefined;
    let exitReport: ProcessExit | undefined;
    try {
        signal.throwIfAborted();
        const start = performance.now();
        const port = await ephemeralPort();
        const auth = randomBytes(32).toString("hex");
        const args = ["serve", "--hostname", "127.0.0.1", "--port", String(port)];
        const job = createWindowsJobLaunch(exe, args, cwd, 2304);
        signal.throwIfAborted();
        options.onPhase("启动独立 OpenCode");
        const child = spawn(job?.command ?? exe, job?.args ?? args, { cwd: job?.spawnCwd ?? cwd,
            windowsHide: true, shell: false, stdio: ["ignore", "pipe", "pipe"], env: childEnvironment(auth) });
        childCreated = true;
        let closed = false;
        let spawned = false;
        let sawAddress = false;
        const watch = () => {
            let tail = "";
            return (data: Buffer) => {
                if (sawAddress) return;
                const msg = tail + data.toString("utf8");
                const url = "http://127.0.0.1:" + port;
                sawAddress = msg.replace(/\x1b\[[0-9;]*m/gu, "").includes(url);
                tail = msg.slice(-128);
            };
        };
        child.stdout.on("data", watch());
        child.stderr.on("data", watch());
        child.once("spawn", () => {
            if (closed) return;
            spawned = true;
            lease.markStarted();
        });
        let peakBytes = 0;
        const observePeak = (bytes: number | undefined) => {
            if (!bytes || bytes <= peakBytes) return;
            peakBytes = bytes;
            lease.updateObservedMemoryMB(bytes / (1024 * 1024));
        };
        const sampling = job ? setInterval(() => observePeak(readWindowsJobMetadata(job.metadataPath)?.peakMemoryBytes), 1_000).unref() : undefined;
        const final = new Promise<ProcessExit>(resolve => {
            const finish = (exitCode: number | null, failedToSpawn = false) => {
                if (closed) return;
                closed = true;
                clearInterval(sampling);
                const result = job ? readWindowsJobMetadata(job.metadataPath) : undefined;
                const stopped = failedToSpawn || !job || result?.terminalConfirmed === true;
                observePeak(result?.peakMemoryBytes);
                if (stopped) {
                    if (job) removeWindowsJobMetadata(job.metadataPath);
                    lease.release();
                }
                exitReport = {
                    peakBytes: peakBytes || result?.peakMemoryBytes, stopped, limited: result?.memoryLimitHit,
                    runnerExitCode: job ? exitCode ?? undefined : undefined,
                    processExitCode: (job ? result?.childExitCode : exitCode) ?? undefined,
                    activeProcesses: result?.activeProcessesAtRelease ?? undefined,
                };
                resolve(exitReport);
            };
            child.on("error", () => {
                if (!spawned && child.pid === undefined) finish(null, true);
            });
            child.once("close", exitCode => finish(exitCode));
        });
        let stopping: Promise<void> | undefined;
        terminate = () => stopping ??= (async () => {
            if (!closed) {
                if (job) await writeFile(job.controlFilePath, "cancel", { flag: "wx" }).catch(() => {});
                else child.kill("SIGTERM");
                const timeout = setTimeout(() => { if (!closed) child.kill("SIGKILL"); }, 5_000).unref();
                try { await final; } finally { clearTimeout(timeout); }
            }
        })();
        const local = localApi(port, auth, options.retry);
        const address = "http://127.0.0.1:" + port;
        while (!sawAddress && !closed && performance.now() - start < 45_000) await sleep(80, undefined, { signal });
        signal.throwIfAborted();
        if (closed || !sawAddress) {
            throw new OpenCodeFault("OPENCODE_START_FAILED", "未能确认独立 OpenCode 启动。", "核对可执行文件、版本与可用内存，尚未发送提问。", true);
        }
        const check = await fetch(address + "/api/info", { redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(4_000)]) });
        await check.body?.cancel().catch(() => {});
        if (check.status !== 401 || closed) throw new OpenCodeFault("OPENCODE_AUTH_BOUNDARY", "未确认私有服务的访问边界。", "没有发送提问，请核对本机服务版本。");
        await local("GET", "/api/info", undefined, signal, 5_000);
        if (closed) throw new OpenCodeFault("OPENCODE_START_FAILED", "OpenCode 刚启动就退出。", "应用尚未接受本次任务。", true);
        const forCall = (onRetry: Retry): Request => {
            const api = localApi(port, auth, onRetry);
            return async (...params) => {
                if (closed) throw new OpenCodeFault("OPENCODE_OFFLINE", "本次 OpenCode 服务已退出。", "请按原任务编号查回记录。");
                return api(...params);
            };
        };
        return { api: forCall(() => {}), forCall, readyMs: Math.round(performance.now() - start), queuedMs: lease.queueWaitMs,
            get exitReport() { return exitReport; },
            get alive() { return !closed && !stopping; }, closed: final, stop: terminate, probeIdle: lease.probeIdle };
    } catch (error) {
        if (terminate) await terminate();
        else if (!childCreated) lease.release();
        if (exitReport?.stopped === false) {
            throw new OpenCodeFault("OPENCODE_START_FAILED", "未能确认独立 OpenCode 进程树已经退出。", "保留原资源许可，待核对本机进程。尚未发送提问。");
        }
        throw error;
    }
}
