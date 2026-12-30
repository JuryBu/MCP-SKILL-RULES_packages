import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const sandboxRoot = path.resolve(__dirname, "..", "..");

const SERIAL_STAGE_KEYS = [
    "dispatchMs",
    "preflightMs",
    "admissionWaitMs",
    "prepareMs",
    "runnerSpawnMs",
    "processRunMs",
    "stopWaitMs",
    "outputCollectMs",
];

function resolveDistDir() {
    if (process.env.SANDBOX_EXEC_DIST) {
        return path.resolve(process.env.SANDBOX_EXEC_DIST);
    }
    if (process.env.SANDBOX_READ_DIST) {
        return path.resolve(process.env.SANDBOX_READ_DIST);
    }
    return path.join(sandboxRoot, "dist");
}

function resolveRustBin() {
    if (process.env.SANDBOX_MCP_BIN) {
        return path.resolve(process.env.SANDBOX_MCP_BIN);
    }
    const candidates = [
        path.join(sandboxRoot, "rust", "target", "release", "sandbox-mcp.exe"),
        path.join(sandboxRoot, "rust", "target", "debug", "sandbox-mcp.exe"),
    ].filter((p) => fs.existsSync(p));
    candidates.sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
    return candidates[0] || null;
}

function assertTimingShape(timing, { expectExecuted, expectRunnerDetail, forbiddenTokens = [] }) {
    assert.ok(timing && typeof timing === "object", "timing object missing");
    assert.match(timing.traceId, /^exec-[0-9a-f]{12}$/, `unexpected traceId: ${timing.traceId}`);
    assert.equal(timing.interpreterStartupSeparable, false);
    assert.equal(typeof timing.receivedAtMs, "number");
    assert.equal(typeof timing.readyAtMs, "number");
    assert.ok(timing.readyAtMs >= timing.receivedAtMs - 5, "readyAtMs should not precede receivedAtMs");
    assert.equal(typeof timing.totalMs, "number");
    assert.ok(timing.totalMs >= 0);

    const serialized = JSON.stringify(timing);
    for (const token of forbiddenTokens) {
        assert.ok(!serialized.includes(token), `timing leaked forbidden token "${token}": ${serialized}`);
    }

    if (expectExecuted) {
        assert.equal(typeof timing.runnerSpawnedAtMs, "number");
        let sum = 0;
        for (const key of SERIAL_STAGE_KEYS) {
            assert.equal(typeof timing[key], "number", `executed timing.${key} must be number`);
            assert.ok(timing[key] >= 0, `executed timing.${key} must be >= 0`);
            sum += timing[key];
        }
        // 8 个串联阶段互不重叠且全部包含在 totalMs 内（单调时钟毫秒截断误差极小）
        assert.ok(
            sum <= timing.totalMs + 5,
            `serial stage sum (${sum}ms) exceeded totalMs (${timing.totalMs}ms): ${serialized}`
        );
    } else {
        assert.equal(timing.runnerSpawnedAtMs, null);
        assert.equal(timing.processRunMs, null);
        assert.equal(timing.stopWaitMs, null);
        assert.equal(timing.outputCollectMs, null);
        assert.equal(timing.runnerDetail, null);
    }

    if (expectRunnerDetail === true) {
        assert.ok(timing.runnerDetail && typeof timing.runnerDetail === "object", "expected runnerDetail");
        assert.ok(
            Number.isInteger(timing.runnerDetail.childPid) && timing.runnerDetail.childPid > 0,
            `runnerDetail.childPid must be positive integer, got ${timing.runnerDetail.childPid}`
        );
        for (const k of ["enteredAtMs", "childResumedAtMs", "toChildResumeMs", "childRunMs", "cleanupMs"]) {
            assert.equal(typeof timing.runnerDetail[k], "number", `runnerDetail.${k} must be number`);
            assert.ok(timing.runnerDetail[k] >= 0);
        }
    } else if (expectRunnerDetail === false) {
        assert.equal(timing.runnerDetail, null);
    }
}

async function withRustMcp(binPath, envExtra, fn) {
    const child = spawn(binPath, [], {
        cwd: sandboxRoot,
        env: { ...process.env, ...envExtra },
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
    });
    let buffer = "";
    const pending = new Map();
    let nextId = 1;
    let stderrText = "";

    child.stderr.on("data", (chunk) => {
        stderrText += chunk.toString("utf8");
    });
    child.stdout.on("data", (chunk) => {
        buffer += chunk.toString("utf8");
        let idx;
        while ((idx = buffer.indexOf("\n")) !== -1) {
            const line = buffer.slice(0, idx).trim();
            buffer = buffer.slice(idx + 1);
            if (!line) continue;
            let msg;
            try {
                msg = JSON.parse(line);
            } catch {
                continue;
            }
            if (msg.id !== undefined && pending.has(msg.id)) {
                const { resolve, reject } = pending.get(msg.id);
                pending.delete(msg.id);
                if (msg.error) reject(new Error(JSON.stringify(msg.error)));
                else resolve(msg.result);
            }
        }
    });
    const exited = new Promise((resolve) => child.once("close", resolve));
    const rpc = (method, params) => new Promise((resolve, reject) => {
        const id = nextId++;
        const timer = setTimeout(() => {
            pending.delete(id);
            reject(new Error(`RPC ${method} timeout; stderr=${stderrText.slice(-500)}`));
        }, 30_000);
        pending.set(id, {
            resolve: (v) => { clearTimeout(timer); resolve(v); },
            reject: (e) => { clearTimeout(timer); reject(e); },
        });
        child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
    try {
        await rpc("initialize", {
            protocolVersion: "2025-11-25",
            capabilities: {},
            clientInfo: { name: "exec-timing-222-test", version: "1" },
        });
        child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
        return await fn({ rpc });
    } finally {
        try { child.stdin.end(); } catch {}
        try { child.kill(); } catch {}
        await Promise.race([exited, new Promise((r) => setTimeout(r, 2000))]);
    }
}

test("node: execute() 参数错误返回诚实未到达 null 分段计时", async () => {
    const executorUrl = pathToFileURL(path.join(resolveDistDir(), "executor.js")).href;
    const { execute } = await import(executorUrl);
    const res = await execute({ code: "print(1)", command: "echo 1", ownerId: "secret-owner-node-1" });
    assert.equal(res.commandStarted, false);
    assert.equal(res.errorType, "parameter_validation");
    assertTimingShape(res.timing, {
        expectExecuted: false,
        expectRunnerDetail: false,
        forbiddenTokens: ["secret-owner-node-1", "print(1)", "echo 1"],
    });
    assert.equal(res.timing.admissionWaitMs, null);
    assert.equal(res.timing.prepareMs, null);
    assert.equal(res.timing.runnerSpawnMs, null);
});

test("node: execute() 正常执行与超时清晰区分 processRunMs / stopWaitMs / outputCollectMs", async () => {
    const executorUrl = pathToFileURL(path.join(resolveDistDir(), "executor.js")).href;
    const { execute } = await import(executorUrl);
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sb-exec-timing-node-"));
    try {
        const okRes = await execute({
            code: "console.log('NODE_TIMING_SECRET_TOKEN')",
            language: "node",
            cwd: tmpDir,
            ownerId: "secret-owner-node-2",
            maxMemoryMB: 256,
            memoryRequestMB: 64,
        });
        assert.equal(okRes.exitCode, 0);
        assert.equal(okRes.commandStarted, true);
        assert.match(okRes.stdout, /NODE_TIMING_SECRET_TOKEN/);
        assertTimingShape(okRes.timing, {
            expectExecuted: true,
            expectRunnerDetail: false,
            forbiddenTokens: ["secret-owner-node-2", "NODE_TIMING_SECRET_TOKEN", path.basename(tmpDir)],
        });
        assert.equal(okRes.timing.stopWaitMs, 0);

        const timeoutRes = await execute({
            code: "setTimeout(() => console.log('NEVER_REACHED'), 5000)",
            language: "node",
            cwd: tmpDir,
            ownerId: "secret-owner-node-3",
            timeout: 500,
            maxMemoryMB: 256,
            memoryRequestMB: 64,
        });
        assert.equal(timeoutRes.killed, true);
        assert.equal(timeoutRes.killReason, "timeout");
        assertTimingShape(timeoutRes.timing, {
            expectExecuted: true,
            expectRunnerDetail: false,
            forbiddenTokens: ["secret-owner-node-3", "NEVER_REACHED", path.basename(tmpDir)],
        });
        assert.ok(timeoutRes.timing.processRunMs >= 400, `expected processRunMs>=400, got ${timeoutRes.timing.processRunMs}`);
        assert.ok(timeoutRes.timing.stopWaitMs >= 0);
        assert.ok(timeoutRes.timing.outputCollectMs >= 0);
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test("rust: sandbox_exec 正常/参数错/超时全路径返回脱敏不重叠分段计时与嵌套 runnerDetail", async (t) => {
    const binPath = resolveRustBin();
    if (!binPath) {
        t.skip("sandbox-mcp.exe not built yet; set SANDBOX_MCP_BIN or run cargo build");
        return;
    }
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sb-exec-timing-rust-"));
    const dataDir = path.join(tmpDir, "data");
    const workDir = path.join(tmpDir, "work");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(workDir, { recursive: true });

    try {
        await withRustMcp(
            binPath,
            {
                SANDBOX_DATA_DIR: dataDir,
                SANDBOX_TEMP_DIR: path.join(tmpDir, "temp"),
                SANDBOX_ADMISSION_MODE: "fixed",
                SANDBOX_MAX_TOTAL_MEMORY_MB: "2048",
            },
            async ({ rpc }) => {
                // 0) MCP 标准 resources/templates/list 与 sandbox://guide v2.2.x 运行态契约
                const tmplRes = await rpc("resources/templates/list", {});
                assert.deepEqual(tmplRes, { resourceTemplates: [] });
                const guideRes = await rpc("resources/read", { uri: "sandbox://guide" });
                const guideText = guideRes?.contents?.[0]?.text || "";
                assert.match(guideText, /^# MCP Sandbox v2\.2\.\d+ 使用指南/);
                assert.match(guideText, /对外 12 工具协议/);
                assert.match(guideText, /### sandbox_read/);
                assert.match(guideText, /ifVersion/);
                assert.match(guideText, /structuredContent\.timing/);

                // 1) 参数错误：无协议层 isError，附诚实未到达 null timing
                const invalidRes = await rpc("tools/call", {
                    name: "sandbox_exec",
                    arguments: { code: "print(1)", command: "echo 1", ownerId: "secret-owner-rust-1" },
                });
                assert.equal(invalidRes.isError, undefined);
                assert.equal(invalidRes.structuredContent.ok, false);
                assertTimingShape(invalidRes.structuredContent.timing, {
                    expectExecuted: false,
                    expectRunnerDetail: false,
                    forbiddenTokens: ["secret-owner-rust-1", "print(1)", "echo 1"],
                });

                // 2) cwd 不存在：未启动，附诚实未到达 null timing
                const missingCwd = path.join(tmpDir, "does-not-exist-secret-dir");
                const missingRes = await rpc("tools/call", {
                    name: "sandbox_exec",
                    arguments: { command: "echo hi", cwd: missingCwd, ownerId: "secret-owner-rust-2" },
                });
                assert.equal(missingRes.isError, undefined);
                assert.equal(missingRes.structuredContent.ok, false);
                assert.equal(missingRes.structuredContent.errorType, "working_directory_missing");
                assertTimingShape(missingRes.structuredContent.timing, {
                    expectExecuted: false,
                    expectRunnerDetail: false,
                    forbiddenTokens: ["secret-owner-rust-2", "does-not-exist-secret-dir"],
                });

                // 3) 正常内联成功：普通首行保持简洁短行，structuredContent.timing 完整且含嵌套 runnerDetail
                const okRes = await rpc("tools/call", {
                    name: "sandbox_exec",
                    arguments: {
                        code: "console.log('RUST_TIMING_OK_SENTINEL')",
                        language: "node",
                        cwd: workDir,
                        ownerId: "secret-owner-rust-3",
                        maxMemoryMB: 256,
                        memoryRequestMB: 64,
                    },
                });
                assert.equal(okRes.isError, undefined);
                assert.equal(okRes.structuredContent.ok, true);
                assert.equal(okRes.structuredContent.exitCode, 0);
                const okText = okRes.content?.[0]?.text || "";
                assert.match(okText, /^✅ 成功 \| 执行 .+ \| 排队 \d+ms \| 内存峰值 /);
                assert.ok(!okText.includes("含停止等待"), `clean success should stay concise: ${okText}`);
                assert.ok(!okText.includes(okRes.structuredContent.timing.traceId), "traceId should stay in structured timing");
                assertTimingShape(okRes.structuredContent.timing, {
                    expectExecuted: true,
                    expectRunnerDetail: process.platform === "win32",
                    forbiddenTokens: ["secret-owner-rust-3", "RUST_TIMING_OK_SENTINEL", path.basename(tmpDir)],
                });
                assert.equal(okRes.structuredContent.timing.stopWaitMs, 0);

                // 4) 超时：不改超时语义，精确分离 processRunMs / stopWaitMs / outputCollectMs，且括号停止等待 <= durationMs
                const toRes = await rpc("tools/call", {
                    name: "sandbox_exec",
                    arguments: {
                        code: "setTimeout(() => console.log('RUST_TIMEOUT_NEVER'), 4000)",
                        language: "node",
                        cwd: workDir,
                        ownerId: "secret-owner-rust-4",
                        timeout: 600,
                        maxMemoryMB: 256,
                        memoryRequestMB: 64,
                    },
                });
                assert.equal(toRes.isError, undefined);
                assert.equal(toRes.structuredContent.ok, false);
                assert.equal(toRes.structuredContent.timedOut, true);
                assert.equal(toRes.structuredContent.errorType, "execution_timeout");
                assert.equal(toRes.structuredContent.commandStarted, true);
                const toTiming = toRes.structuredContent.timing;
                assertTimingShape(toTiming, {
                    expectExecuted: true,
                    expectRunnerDetail: process.platform === "win32",
                    forbiddenTokens: ["secret-owner-rust-4", "RUST_TIMEOUT_NEVER", path.basename(tmpDir)],
                });
                assert.ok(toTiming.processRunMs >= 500, `expected processRunMs>=500, got ${toTiming.processRunMs}`);
                assert.ok(
                    toTiming.stopWaitMs <= toRes.structuredContent.durationMs,
                    `stopWaitMs (${toTiming.stopWaitMs}) must be <= durationMs (${toRes.structuredContent.durationMs})`
                );
                const toText = toRes.content?.[0]?.text || "";
                if (toTiming.stopWaitMs > 0) {
                    assert.match(toText, /执行 .+（含停止等待 .+）/, `timeout headline should note stopWaitMs: ${toText}`);
                }

                // 5) outputMode=silent 与 deliveryMode=file 均完整携带 timing
                const silentRes = await rpc("tools/call", {
                    name: "sandbox_exec",
                    arguments: {
                        code: "console.log('SILENT_SECRET_TOKEN')",
                        language: "node",
                        cwd: workDir,
                        outputMode: "silent",
                        ownerId: "secret-owner-rust-5",
                        maxMemoryMB: 256,
                        memoryRequestMB: 64,
                    },
                });
                assert.equal(silentRes.structuredContent.ok, true);
                assertTimingShape(silentRes.structuredContent.timing, {
                    expectExecuted: true,
                    expectRunnerDetail: process.platform === "win32",
                    forbiddenTokens: ["secret-owner-rust-5", "SILENT_SECRET_TOKEN"],
                });

                const fileRes = await rpc("tools/call", {
                    name: "sandbox_exec",
                    arguments: {
                        code: "console.log('FILE_MODE_SECRET_TOKEN')",
                        language: "node",
                        cwd: workDir,
                        deliveryMode: "file",
                        ownerId: "secret-owner-rust-6",
                        maxMemoryMB: 256,
                        memoryRequestMB: 64,
                    },
                });
                assert.equal(fileRes.structuredContent.ok, true);
                assert.equal(fileRes.structuredContent.delivery.mode, "file");
                assertTimingShape(fileRes.structuredContent.timing, {
                    expectExecuted: true,
                    expectRunnerDetail: process.platform === "win32",
                    forbiddenTokens: ["secret-owner-rust-6", "FILE_MODE_SECRET_TOKEN"],
                });

                // 6) sandbox_batch 串行排队：第 2 项排队时间不得污染其 dispatchMs
                const batchRes = await rpc("tools/call", {
                    name: "sandbox_batch",
                    arguments: {
                        parallel: false,
                        ownerId: "secret-owner-batch",
                        tasks: [
                            { code: "setTimeout(() => console.log('b0'), 450)", language: "node", cwd: workDir, maxMemoryMB: 256, memoryRequestMB: 64 },
                            { code: "console.log('b1')", language: "node", cwd: workDir, maxMemoryMB: 256, memoryRequestMB: 64 },
                        ],
                    },
                });
                assert.equal(batchRes.structuredContent.ok, true);
                const t1Timing = batchRes.structuredContent.tasks[1].timing;
                assertTimingShape(t1Timing, {
                    expectExecuted: true,
                    expectRunnerDetail: process.platform === "win32",
                    forbiddenTokens: ["secret-owner-batch"],
                });
                assert.ok(
                    t1Timing.dispatchMs < 250,
                    `queued batch child dispatchMs must not absorb batch queue wait, got ${t1Timing.dispatchMs}ms`
                );
            }
        );
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});
