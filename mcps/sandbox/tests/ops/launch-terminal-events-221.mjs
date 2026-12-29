import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const sandboxRoot = path.resolve(__dirname, "..", "..");

function resolveRustBinary() {
    if (process.env.SANDBOX_MCP_BIN) {
        const p = path.resolve(process.env.SANDBOX_MCP_BIN);
        if (!fs.existsSync(p)) {
            throw new Error(`SANDBOX_MCP_BIN points to missing binary: ${p}`);
        }
        return p;
    }
    const candidates = [
        path.join(sandboxRoot, "rust", "target", "release", "sandbox-mcp.exe"),
        path.join(sandboxRoot, "rust", "target", "debug", "sandbox-mcp.exe"),
    ].filter((p) => fs.existsSync(p));
    if (candidates.length === 0) return null;
    candidates.sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
    return candidates[0];
}

async function withRustMcpClient(binPath, envExtra, fn) {
    const child = spawn(binPath, [], {
        cwd: path.dirname(binPath),
        env: { ...process.env, ...envExtra },
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
    });
    const exited = new Promise((resolve) => child.once("exit", resolve));
    const pending = new Map();
    let buf = "";
    let stderr = "";
    child.stderr.on("data", (d) => { stderr += d.toString("utf8"); });
    child.stdout.on("data", (d) => {
        buf += d.toString("utf8");
        for (;;) {
            const nl = buf.indexOf("\n");
            if (nl < 0) break;
            const line = buf.slice(0, nl).trim();
            buf = buf.slice(nl + 1);
            if (!line) continue;
            let msg;
            try { msg = JSON.parse(line); } catch { continue; }
            if (msg.id !== undefined && pending.has(msg.id)) {
                const { resolve, reject } = pending.get(msg.id);
                pending.delete(msg.id);
                if (msg.error) reject(new Error(JSON.stringify(msg.error)));
                else resolve(msg.result);
            }
        }
    });
    let nextId = 1;
    const rpc = (method, params = {}) => new Promise((resolve, reject) => {
        const id = nextId++;
        const timer = setTimeout(() => {
            pending.delete(id);
            reject(new Error(`RPC timeout for ${method}; stderr=${stderr.slice(-500)}`));
        }, 25_000);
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
            clientInfo: { name: "launch-events-221-test", version: "1" },
        });
        child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
        return await fn({ rpc });
    } finally {
        try { child.stdin.end(); } catch {}
        try { child.kill(); } catch {}
        await Promise.race([exited, new Promise((r) => setTimeout(r, 2000))]);
    }
}

test("schema-snapshot.json 包含 sandbox_launch.onTerminalEvent、maxProperties=16 与完整可复制指南", () => {
    const snapPath = path.join(sandboxRoot, "rust", "assets", "schema-snapshot.json");
    const snap = JSON.parse(fs.readFileSync(snapPath, "utf8"));
    assert.equal(snap.tools.length, 12);
    const launch = snap.tools.find((t) => t.name === "sandbox_launch");
    assert.ok(launch, "sandbox_launch must exist");

    // 核对原有 10 个扁平 nullable 字段未被破坏
    for (const k of ["command", "cwd", "logDir", "action", "taskId", "tailLines", "waitSeconds", "ownerId", "maxMemoryMB", "memoryRequestMB"]) {
        const p = launch.inputSchema?.properties?.[k];
        assert.ok(p && Array.isArray(p.type) && p.type.includes("null"), `legacy nullable prop ${k} damaged`);
    }

    const onEv = launch.inputSchema?.properties?.onTerminalEvent;
    assert.ok(onEv, "onTerminalEvent property missing");
    const variants = Array.isArray(onEv.anyOf) ? onEv.anyOf : [onEv];
    const objSchema = variants.find((v) => v && v.type === "object");
    assert.ok(objSchema, "onTerminalEvent object schema missing");
    assert.deepEqual(objSchema.required, ["enabled"]);
    assert.equal(objSchema.additionalProperties, false);
    const metaProp = objSchema.properties?.metadata;
    const metaVariants = Array.isArray(metaProp?.anyOf) ? metaProp.anyOf : [metaProp];
    const metaObj = metaVariants.find((v) => v && v.type === "object");
    assert.equal(metaObj?.maxProperties, 16, "metadata must declare maxProperties=16");

    assert.match(launch.description, /communication_events/);
    assert.match(launch.description, /antigravity:sandbox-launch/);
    assert.match(launch.description, /callerConversationId/);
    assert.match(launch.description, /next_model_boundary/);
    assert.match(launch.description, /when_idle/);
    assert.doesNotMatch(launch.description, /毫秒级唤醒/);

    const guide = snap.guide?.contents?.[0]?.text || "";
    assert.match(guide, /v2\.2\.1/);
    assert.match(guide, /allowed_emitters:\s*\["antigravity:sandbox-launch"\]/);
    assert.match(guide, /callerConversationId/);
    assert.match(guide, /delivery_policy="next_model_boundary"/);
    assert.match(guide, /when_idle/);
    assert.match(guide, /ownerId="<本对话ID>", taskId="<taskId>"/);
    assert.doesNotMatch(guide, /毫秒级唤醒/);
});

test("纯 Node validateNodeTerminalEventConfig 严格校验与防敏感键/未知键", async () => {
    const mod = await import("../../dist/tools/launch.js");
    assert.equal(mod.validateNodeTerminalEventConfig(undefined).config, null);
    assert.equal(mod.validateNodeTerminalEventConfig({ enabled: false }).config, null);
    assert.ok(mod.validateNodeTerminalEventConfig({ enabled: false, bogus: 1 }).error, "unknown key must fail even when enabled=false");
    assert.ok(mod.validateNodeTerminalEventConfig({ topic: null }).error, "missing enabled must fail");
    assert.ok(mod.validateNodeTerminalEventConfig({ enabled: true, metadata: { apiKey: "abc" } }).error);
    assert.ok(mod.validateNodeTerminalEventConfig({ enabled: true, traceId: "has space" }).error);
    const ok = mod.validateNodeTerminalEventConfig({
        enabled: true,
        topic: "sandbox.launch.node-check",
        events: ["done", "failed"],
        callerHost: "antigravity",
        callerConversationId: "conv-123",
        metadata: { stage: "build", attempt: 1, ok: true },
    });
    assert.equal(ok.error, undefined);
    assert.equal(ok.config?.topic, "sandbox.launch.node-check");
});

test("Rust 2.2.1 真实二进制 sandbox_launch 终态事件：校验、worker 隔离发射、opt-in/过滤、脱敏回执与清理", async (t) => {
    if (process.platform !== "win32") {
        t.skip("Windows-only native launch test");
        return;
    }
    const binPath = resolveRustBinary();
    if (!binPath) {
        t.skip("No built sandbox-mcp.exe found (set SANDBOX_MCP_BIN or run cargo build)");
        return;
    }

    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sandbox-221-launch-evt-"));
    const fakeHome = path.join(tmpRoot, "isolated-home");
    const dataRoot = path.join(tmpRoot, "data");
    const launchesDir = path.join(dataRoot, "launches");
    const projectDir = path.join(tmpRoot, "secret-project-xyz");
    const hookDir = path.join(tmpRoot, "hooks");
    fs.mkdirSync(fakeHome, { recursive: true });
    fs.mkdirSync(launchesDir, { recursive: true });
    fs.mkdirSync(projectDir, { recursive: true });
    fs.mkdirSync(hookDir, { recursive: true });

    const captureFile = path.join(hookDir, "captured-events.jsonl");
    const mockHookScript = path.join(hookDir, "mock-hook.ps1");
    fs.writeFileSync(
        mockHookScript,
        [
            "param($eid, $topic, $summary, $payload)",
            `$line = (@{ eventId=$eid; topic=$topic; summary=$summary; payload=$payload } | ConvertTo-Json -Compress) + "\`n"`,
            `[System.IO.File]::AppendAllText('${captureFile.replace(/'/g, "''")}', $line, [System.Text.UTF8Encoding]::new($false))`,
            `Write-Output ('{"event_id":"' + $eid + '","evaluated_subscriptions":1,"matched_subscriptions":1,"queued_deliveries":1,"skipped_backpressure":0}')`,
        ].join("\n"),
        "utf8"
    );
    const psExe = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    const hookCfgPath = path.join(hookDir, "event-hooks.json");
    fs.writeFileSync(hookCfgPath, JSON.stringify({
        sinks: {
            mock_hook: {
                type: "command",
                command: psExe,
                args: [
                    "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", mockHookScript,
                    "{eventId}", "{topic}", "{summary}", "{payloadJson}",
                ],
                timeoutMs: 5000,
            },
        },
    }, null, 2), "utf8");

    try {
        await withRustMcpClient(binPath, {
            USERPROFILE: fakeHome,
            HOME: fakeHome,
            SANDBOX_DATA_ROOT: dataRoot,
            SANDBOX_LAUNCH_DIR: launchesDir,
            SANDBOX_LAUNCH_EVENT_HOOK_CONFIG: hookCfgPath,
            SANDBOX_LAUNCH_COMM_CORE_BIN: "",
        }, async ({ rpc }) => {
            const tools = await rpc("tools/list", {});
            const launchTool = tools.tools.find((x) => x.name === "sandbox_launch");
            assert.ok(launchTool?.inputSchema?.properties?.onTerminalEvent);

            const overview = await rpc("tools/call", { name: "sandbox_status", arguments: { action: "overview" } });
            assert.equal(overview.isError, undefined);
            assert.ok(overview.structuredContent?.launch?.terminalEvents);
            assert.ok(overview.structuredContent.launch.terminalEvents.registeredSinks.includes("mock_hook"));

            // 1) 缺 enabled 必须拒收
            const badCfg = await rpc("tools/call", {
                name: "sandbox_launch",
                arguments: {
                    action: "start",
                    ownerId: "test-221",
                    cwd: projectDir,
                    command: "echo should-not-run",
                    onTerminalEvent: { topic: null },
                },
            });
            assert.equal(badCfg.isError, undefined);
            assert.equal(badCfg.structuredContent?.ok, false);
            assert.equal(badCfg.structuredContent?.error?.code, "invalid_launch_arguments");

            // 2) 敏感 metadata 必须拒收
            const badMeta = await rpc("tools/call", {
                name: "sandbox_launch",
                arguments: {
                    action: "start",
                    ownerId: "test-221",
                    cwd: projectDir,
                    command: "echo should-not-run",
                    onTerminalEvent: { enabled: true, metadata: { secretToken: "abc" } },
                },
            });
            assert.equal(badMeta.structuredContent?.ok, false);
            assert.equal(badMeta.structuredContent?.error?.code, "invalid_launch_arguments");

            // 3) 显式未知 sink 必须拒收不降级
            const badSink = await rpc("tools/call", {
                name: "sandbox_launch",
                arguments: {
                    action: "start",
                    ownerId: "test-221",
                    cwd: projectDir,
                    command: "echo should-not-run",
                    onTerminalEvent: { enabled: true, sink: "missing_sink_999" },
                },
            });
            assert.equal(badSink.isError, undefined);
            assert.equal(badSink.structuredContent?.ok, false);
            assert.equal(badSink.structuredContent?.error?.code, "invalid_launch_event_sink");

            // 4) events=["failed"] 对正常退出应标记 skipped 且 0 发射
            const filteredStart = await rpc("tools/call", {
                name: "sandbox_launch",
                arguments: {
                    action: "start",
                    ownerId: "test-221",
                    cwd: projectDir,
                    command: "echo filtered-ok",
                    maxMemoryMB: 128,
                    memoryRequestMB: 32,
                    onTerminalEvent: {
                        enabled: true,
                        topic: "sandbox.launch.filtered-221",
                        sink: "mock_hook",
                        events: ["failed"],
                    },
                },
            });
            const filteredId = filteredStart.structuredContent.taskId;
            let filteredStatus = null;
            for (let i = 0; i < 20; i++) {
                filteredStatus = await rpc("tools/call", {
                    name: "sandbox_launch",
                    arguments: { action: "status", ownerId: "test-221", taskId: filteredId, waitSeconds: 1 },
                });
                if (filteredStatus.structuredContent?.status !== "running" && filteredStatus.structuredContent?.terminalEventDelivery?.state === "skipped") {
                    break;
                }
                await new Promise((r) => setTimeout(r, 200));
            }
            assert.equal(filteredStatus?.structuredContent?.terminalEventDelivery?.state, "skipped");
            assert.equal(fs.existsSync(captureFile), false, "filtered event must not invoke hook");

            // 5) 真实启动短命令 + 隔离 mock_hook 端到端验证 worker 原生发射
            const started = await rpc("tools/call", {
                name: "sandbox_launch",
                arguments: {
                    action: "start",
                    ownerId: "test-221",
                    cwd: projectDir,
                    command: "echo TOP_SECRET_CMD_VALUE_98765",
                    maxMemoryMB: 128,
                    memoryRequestMB: 32,
                    onTerminalEvent: {
                        enabled: true,
                        topic: "sandbox.launch.e2e-221",
                        sink: "mock_hook",
                        traceId: "trace-e2e-221",
                        callerHost: "antigravity",
                        callerConversationId: "conv-e2e-221",
                        metadata: { phase: "verify", step: 1 },
                    },
                },
            });
            assert.equal(started.isError, undefined);
            assert.equal(started.structuredContent?.ok, true);
            const taskId = started.structuredContent.taskId;
            assert.ok(taskId);
            assert.equal(started.structuredContent.terminalEventEmitterConfigured, true);

            let finalStatus = null;
            for (let i = 0; i < 30; i++) {
                const st = await rpc("tools/call", {
                    name: "sandbox_launch",
                    arguments: { action: "status", ownerId: "test-221", taskId, waitSeconds: 1, tailLines: 5 },
                });
                finalStatus = st;
                const dState = st.structuredContent?.terminalEventDelivery?.state;
                if (st.structuredContent?.status !== "running" && dState && dState !== "pending") {
                    break;
                }
                await new Promise((r) => setTimeout(r, 250));
            }
            assert.equal(finalStatus?.structuredContent?.status, "done");
            assert.equal(finalStatus?.structuredContent?.exitCode, 0);
            assert.equal(finalStatus?.structuredContent?.terminalEventDelivery?.state, "accepted");
            assert.equal(finalStatus?.structuredContent?.terminalEventDelivery?.attempts, 1);
            assert.equal(finalStatus?.structuredContent?.terminalEventDelivery?.eventId, `sandbox-launch:${taskId}`);

            // 核对捕获文件：恰好 1 条、含完整 taskId、summary 与 payload 均 0 泄密
            const lines = fs.readFileSync(captureFile, "utf8").trim().split(/\r?\n/).filter(Boolean);
            assert.equal(lines.length, 1, `expected exactly 1 emitted event, got ${lines.length}`);
            const captured = JSON.parse(lines[0]);
            assert.equal(captured.eventId, `sandbox-launch:${taskId}`);
            assert.equal(captured.topic, "sandbox.launch.e2e-221");
            assert.ok(captured.summary.includes(`taskId=${taskId}`), `summary must include full taskId: ${captured.summary}`);
            assert.ok(!captured.summary.includes("secret-project-xyz"), "cwd must not leak into summary");
            assert.ok(!captured.summary.includes("TOP_SECRET_CMD_VALUE_98765"), "command must not leak into summary");
            assert.ok(!captured.payload.includes("secret-project-xyz"), "cwd must not leak into payload");
            assert.ok(!captured.payload.includes("TOP_SECRET_CMD_VALUE_98765"), "command must not leak into payload");
            const payloadObj = JSON.parse(captured.payload);
            assert.equal(payloadObj.taskId, taskId);
            assert.equal(payloadObj.traceId, "trace-e2e-221");
            assert.equal(payloadObj.terminalState, "done");
            assert.equal(payloadObj.terminalConfirmed, true);
            assert.equal(payloadObj.exitCode, 0);
            assert.equal(payloadObj.callerHost, "antigravity");
            assert.equal(payloadObj.callerConversationId, "conv-e2e-221");
            assert.deepEqual(payloadObj.metadata, { phase: "verify", step: 1 });

            // 结案后 clean 成功且同步清掉服务端 events/<id>.event.json
            const receiptFile = path.join(launchesDir, "events", `${taskId}.event.json`);
            assert.ok(fs.existsSync(receiptFile), "server-side event receipt should exist before clean");
            const cleaned = await rpc("tools/call", {
                name: "sandbox_launch",
                arguments: { action: "clean", ownerId: "test-221", taskId },
            });
            assert.equal(cleaned.structuredContent?.cleaned, 1);
            assert.equal(cleaned.structuredContent?.deferredPendingEvents, 0);
            assert.ok(!fs.existsSync(receiptFile), "server-side event receipt must be removed by clean");
        });
    } finally {
        for (let i = 0; i < 5; i++) {
            try { fs.rmSync(tmpRoot, { recursive: true, force: true }); break; } catch { await new Promise((r) => setTimeout(r, 150)); }
        }
    }
});
