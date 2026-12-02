import assert from "node:assert/strict";
import { fork } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const isolatedWorkerPath = path.resolve(here, "../src/conversation-isolated-source-worker.ts");
const fetchWorkerPath = path.resolve(here, "../src/conversation-fetch-worker.ts");
const root = fs.mkdtempSync(path.join(os.tmpdir(), "memory-store-worker-natural-exit-1282-"));

interface WorkerRunOutcome {
    code: number | null;
    signal: NodeJS.Signals | null;
    elapsedMs: number;
    exitLagMs: number | null;
    messages: any[];
    stderr: string;
}

function spawnTsxWorker(workerFile: string, args: string[], env: NodeJS.ProcessEnv, drive: (child: ReturnType<typeof fork>, messages: any[]) => void): Promise<WorkerRunOutcome> {
    return new Promise((resolve, reject) => {
        const started = Date.now();
        let terminalMessageAt: number | null = null;
        const child = fork(workerFile, args, {
            cwd: path.dirname(workerFile),
            env,
            execArgv: ["--import", "tsx"],
            serialization: "advanced",
            stdio: ["ignore", "ignore", "pipe", "ipc"],
        });
        const messages: any[] = [];
        let stderr = "";
        child.stderr?.on("data", chunk => { stderr += String(chunk); });
        child.on("error", reject);
        child.on("message", msg => {
            messages.push(msg);
            if (msg && typeof msg === "object" && ((msg as any).type === "complete" || (msg as any).type === "result" || (msg as any).type === "error")) {
                terminalMessageAt = Date.now();
            }
        });
        let settled = false;
        let settleTimer: NodeJS.Timeout | undefined;
        const finish = (code: number | null, signal: NodeJS.Signals | null) => {
            if (settled) return;
            settled = true;
            if (settleTimer) clearTimeout(settleTimer);
            const now = Date.now();
            child.stderr?.destroy();
            resolve({
                code,
                signal,
                elapsedMs: now - started,
                exitLagMs: terminalMessageAt === null ? null : now - terminalMessageAt,
                messages,
                stderr,
            });
        };
        child.on("close", (code, signal) => finish(code, signal));
        child.on("exit", (code, signal) => {
            // tsx 的 esbuild 辅助进程可能短暂继承 stderr 管道，保持 ref 定时器 100ms 收口避免假挂起
            settleTimer = setTimeout(() => finish(code, signal), 100);
        });
        drive(child, messages);
    });
}

try {
    const emptyDevinDir = path.join(root, "devin");
    const emptyAgyDir = path.join(root, "agy");
    const emptyAgyCliDir = path.join(root, "agy-cli");
    const fakeHome = path.join(root, "home");
    const emptyCodexDir = path.join(fakeHome, ".codex");
    const emptyClaudeDir = path.join(root, "claude");
    const dataRoot = path.join(root, "data");
    for (const dir of [emptyDevinDir, emptyAgyDir, emptyAgyCliDir, fakeHome, emptyCodexDir, emptyClaudeDir, dataRoot]) {
        fs.mkdirSync(dir, { recursive: true });
    }
    const baseEnv: NodeJS.ProcessEnv = {
        ...process.env,
        USERPROFILE: fakeHome,
        HOME: fakeHome,
        MEMORY_STORE_DATA_ROOT: dataRoot,
        MEMORY_STORE_DEVIN_CLI_DB: path.join(emptyDevinDir, "absent-sessions.db"),
        MEMORY_STORE_DEVIN_DESKTOP_DIR: path.join(emptyDevinDir, "absent-acp"),
        MEMORY_STORE_ANTIGRAVITY_ROOT: emptyAgyDir,
        MEMORY_STORE_ANTIGRAVITY_CLI_ROOT: emptyAgyCliDir,
        CODEX_HOME: emptyCodexDir,
        CLAUDE_CONFIG_DIR: emptyClaudeDir,
        MEMORY_STORE_AUTO_RECORD: "0",
        MEMORY_STORE_LIFECYCLE_ENABLED: "false",
        // 用大一点的兜底时间以便断言正常路径绝未触发 forced exit fallback
        MEMORY_STORE_WORKER_EXIT_FALLBACK_MS: "4000",
    };

    // 准备一个轻量隔离 Antigravity 样本供真实 isolated worker 执行 candidates / host-list，避免触碰本机真实大库
    const sampleId = "33333333-4444-4555-8666-777777777771";
    const sampleLogs = path.join(emptyAgyDir, "brain", sampleId, ".system_generated", "logs");
    fs.mkdirSync(sampleLogs, { recursive: true });
    fs.writeFileSync(
        path.join(sampleLogs, "transcript_full.jsonl"),
        JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "isolated worker test" }) + "\n" +
        JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", content: "ok" }) + "\n",
        "utf8",
    );

    // ===== 正例 1：真实 conversation-isolated-source-worker 连续 4 次正常完成自然退出（零 UV_HANDLE_CLOSING、零 fallback） =====
    for (let i = 0; i < 4; i += 1) {
        const out = await spawnTsxWorker(isolatedWorkerPath, ["--memory-store-isolated-source"], baseEnv, child => {
            child.send({
                type: "run",
                operation: "host-list",
                payload: {
                    source: "antigravity",
                    options: {},
                    request: { conversationIds: [sampleId], limit: 5 },
                },
                deadlineAt: Date.now() + 15_000,
            });
        });
        assert.equal(out.code, 0, `isolated worker run #${i + 1} failed: code=${out.code} messages=${JSON.stringify(out.messages)} stderr=${out.stderr}`);
        assert.equal(out.signal, null);
        assert.ok(out.messages.some(m => m?.type === "complete"), "must emit complete before disconnect");
        assert.doesNotMatch(out.stderr, /UV_HANDLE_CLOSING|forced exit fallback/u);
        assert.ok(out.exitLagMs !== null && out.exitLagMs < 1500, `worker must exit naturally well before 4000ms fallback (exitLagMs=${out.exitLagMs})`);
    }

    // ===== 正例 2：真实 conversation-isolated-source-worker candidates 路径正常完成自然退出（含 abort + globalAgent 清理） =====
    {
        const out = await spawnTsxWorker(isolatedWorkerPath, ["--memory-store-isolated-source"], baseEnv, child => {
            child.send({
                type: "run",
                operation: "candidates",
                payload: {
                    dataChain: "antigravity",
                    limit: 5,
                    conversationIds: [sampleId],
                    source: "local",
                },
                deadlineAt: Date.now() + 15_000,
            });
        });
        assert.equal(out.code, 0, `isolated candidates run failed: code=${out.code} messages=${JSON.stringify(out.messages)} stderr=${out.stderr}`);
        assert.ok(out.messages.some(m => m?.type === "complete"));
        assert.doesNotMatch(out.stderr, /UV_HANDLE_CLOSING|forced exit fallback/u);
        assert.ok(out.exitLagMs !== null && out.exitLagMs < 1500, `candidates worker must exit naturally after complete (exitLagMs=${out.exitLagMs}, total=${out.elapsedMs}ms)`);
    }

    // ===== 正例 3：真实 conversation-fetch-worker 正常完成 Codex JSONL fetch 后自然退出（code=0、零 fallback） =====
    {
        const codexId = "00000000-0000-0000-0000-000000000088";
        const sessionsDir = path.join(emptyCodexDir, "sessions", "2026", "12", "02");
        fs.mkdirSync(sessionsDir, { recursive: true });
        const rolloutPath = path.join(sessionsDir, `rollout-2026-12-02T00-00-00-${codexId}.jsonl`);
        const lines = [
            JSON.stringify({ timestamp: "2026-12-02T00:00:00.000Z", type: "session_meta", payload: { id: codexId, cwd: root, timestamp: "2026-12-02T00:00:00.000Z" } }),
            JSON.stringify({ timestamp: "2026-12-02T00:00:01.000Z", type: "event_msg", payload: { type: "user_message", message: "hello natural exit" } }),
            JSON.stringify({ timestamp: "2026-12-02T00:00:02.000Z", type: "event_msg", payload: { type: "agent_message", message: "world natural exit" } }),
        ];
        fs.writeFileSync(rolloutPath, lines.join("\n") + "\n", "utf8");
        const { captureCodexSourceVersion } = await import("../src/codex-client.ts");
        const sourceVersion = captureCodexSourceVersion(rolloutPath);
        const out = await spawnTsxWorker(fetchWorkerPath, [], baseEnv, child => {
            child.send({
                type: "run",
                payload: {
                    version: 2,
                    verificationDeferred: true,
                    conversationId: codexId,
                    link: "summary",
                    source: "local",
                    sourcePath: sourceVersion.sourcePath,
                    sourceSize: sourceVersion.sourceSize,
                    sourceMtimeMs: sourceVersion.sourceMtimeMs,
                    anchorStartByte: sourceVersion.anchorStartByte,
                    anchorSha256: sourceVersion.anchorSha256,
                    artifactBucket: 1,
                    modelChain: "codex",
                },
            });
        });
        assert.equal(out.code, 0, `fetch worker normal run failed: code=${out.code} messages=${JSON.stringify(out.messages)} stderr=${out.stderr}`);
        assert.equal(out.signal, null);
        assert.ok(out.messages.some(m => m?.type === "result"), "fetch worker must emit result before natural exit");
        assert.doesNotMatch(out.stderr, /UV_HANDLE_CLOSING|forced exit fallback/u);
        assert.ok(out.exitLagMs !== null && out.exitLagMs < 1500, `fetch worker normal run must exit naturally (exitLagMs=${out.exitLagMs}, total=${out.elapsedMs}ms)`);
    }

    // ===== 反例 1：conversation-isolated-source-worker 未收到 run 即父进程 disconnect -> 必须返回非零码 1 =====
    {
        const out = await spawnTsxWorker(isolatedWorkerPath, ["--memory-store-isolated-source"], baseEnv, child => {
            // 等待 worker 模块加载完毕再断开 IPC（同时验证 disconnect 监听设 exitCode=1 且自然退出）
            const timer = setTimeout(() => { if (child.connected) child.disconnect(); }, 600);
            child.once("close", () => clearTimeout(timer));
        });
        assert.equal(out.code, 1, `disconnect-before-run must exit 1, got ${out.code} stderr=${out.stderr}`);
        assert.doesNotMatch(out.stderr, /UV_HANDLE_CLOSING|forced exit fallback/u);
    }

    // ===== 反例 2：conversation-fetch-worker 收到非法 payload 异常 -> 收到 error 消息且自然以 exitCode=1 退出 =====
    {
        const out = await spawnTsxWorker(fetchWorkerPath, [], baseEnv, child => {
            child.send({ type: "run", payload: { invalid: true } });
        });
        assert.equal(out.code, 1, `fetch worker invalid payload must exit 1, got ${out.code} stderr=${out.stderr}`);
        assert.ok(out.messages.some(m => m?.type === "error" && /payload is invalid/u.test(m.message || "")), "must send IPC error before natural exit");
        assert.doesNotMatch(out.stderr, /UV_HANDLE_CLOSING|forced exit fallback/u);
        assert.ok(out.exitLagMs !== null && out.exitLagMs < 1500, `error exit must be natural, exitLagMs=${out.exitLagMs}`);
    }

    // ===== 反例 3：conversation-fetch-worker 未发 run 即收到 cancel -> 协作自然秒退，不拖满 5000ms cancelGraceMs =====
    {
        const out = await spawnTsxWorker(fetchWorkerPath, [], baseEnv, child => {
            child.send({ type: "cancel" });
        });
        assert.equal(out.code, 1, `fetch worker cancel-before-run must exit 1, got ${out.code} stderr=${out.stderr}`);
        assert.doesNotMatch(out.stderr, /UV_HANDLE_CLOSING|forced exit fallback/u);
        assert.ok(out.elapsedMs < 2000, `cancel-before-run must exit quickly without hanging, took ${out.elapsedMs}ms`);
    }

    // ===== 反例 4：conversation-fetch-worker 执行中途父进程强断 IPC -> 协作感知退出且返回非零码 1 =====
    {
        const bigJsonl = path.join(root, "big-codex.jsonl");
        fs.writeFileSync(bigJsonl, "{\"type\":\"event_msg\"}\n".repeat(150_000), "utf8");
        const out = await spawnTsxWorker(fetchWorkerPath, [], baseEnv, child => {
            child.send({
                type: "run",
                payload: {
                    version: 2,
                    verificationDeferred: true,
                    conversationId: "00000000-0000-0000-0000-000000000099",
                    link: "summary",
                    source: "local",
                    sourcePath: bigJsonl,
                    sourceSize: fs.statSync(bigJsonl).size,
                    sourceMtimeMs: Math.trunc(fs.statSync(bigJsonl).mtimeMs),
                    anchorStartByte: 0,
                    anchorSha256: "0".repeat(64),
                    artifactBucket: 1,
                    modelChain: "codex",
                },
            });
            setTimeout(() => { if (child.connected) child.disconnect(); }, 250);
        });
        assert.equal(out.code, 1, `disconnect-while-running must exit 1, got ${out.code} stderr=${out.stderr}`);
        assert.doesNotMatch(out.stderr, /UV_HANDLE_CLOSING/u);
    }

    console.log("PASS worker-natural-exit-uv-1282: real isolated-source & fetch workers exit naturally with 0 on success, 1 on error/cancel/disconnect, zero UV_HANDLE_CLOSING");
} finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}
