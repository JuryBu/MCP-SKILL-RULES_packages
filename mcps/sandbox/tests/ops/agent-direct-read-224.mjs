import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const sandboxRoot = path.resolve(__dirname, "..", "..");

function resolveRustBin() {
    if (process.env.SANDBOX_MCP_BIN) {
        return path.resolve(process.env.SANDBOX_MCP_BIN);
    }
    const exeName = process.platform === "win32" ? "sandbox-mcp.exe" : "sandbox-mcp";
    const candidates = [
        path.join(sandboxRoot, "rust", "target", "release", exeName),
        path.join(sandboxRoot, "rust", "target", "debug", exeName),
    ].filter((p) => fs.existsSync(p));
    candidates.sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
    return candidates[0] || null;
}

function resolveDistDir() {
    for (const key of ["SANDBOX_AGENT_DIST", "SANDBOX_EXEC_DIST", "SANDBOX_READ_DIST"]) {
        if (process.env[key]) return path.resolve(process.env[key]);
    }
    return path.join(sandboxRoot, "dist");
}

function cleanEnv(extra = {}) {
    const env = { ...process.env, ...extra };
    delete env.SANDBOX_EPHEMERAL_JOB;
    return env;
}

function expectedEndpointForDataDir(dataDir) {
    const resolved = path.resolve(dataDir);
    const key = process.platform === "win32" ? resolved.toLowerCase() : resolved;
    const digest = crypto.createHash("sha256").update(key, "utf8").digest("hex").slice(0, 32);
    if (process.platform === "win32") {
        return `\\\\.\\pipe\\sandbox-agent-${digest}`;
    }
    return path.join(os.tmpdir(), `sandbox-agent-${digest}.sock`);
}

function shutdownIsolatedAgentServer(dataDir, distDir) {
    const cliEntry = path.join(distDir, "agent-cli", "main.js");
    const srvPath = path.join(dataDir, "runtime", "server.json");
    let pid = null;
    try {
        if (fs.existsSync(srvPath)) {
            pid = JSON.parse(fs.readFileSync(srvPath, "utf8")).pid ?? null;
        }
    } catch {
        // ignore
    }
    if (fs.existsSync(cliEntry)) {
        try {
            spawnSync(process.execPath, [cliEntry, "shutdown", "--mode", "cancel"], {
                env: cleanEnv({
                    SANDBOX_AGENT_HOME: dataDir,
                    SANDBOX_ALLOW_EPHEMERAL_AGENT_SERVER: "1",
                }),
                timeout: 8_000,
                windowsHide: true,
                stdio: "ignore",
            });
        } catch {
            // ignore
        }
    }
    if (pid && Number.isSafeInteger(pid) && pid > 0) {
        try {
            process.kill(pid, 0);
            if (process.platform === "win32") {
                spawnSync("taskkill", ["/F", "/PID", String(pid)], {
                    windowsHide: true,
                    stdio: "ignore",
                    timeout: 5_000,
                });
            } else {
                process.kill(pid, "SIGKILL");
            }
        } catch {
            // already exited
        }
    }
}

class McpSession {
    constructor(binPath, env) {
        this.child = spawn(binPath, [], {
            cwd: sandboxRoot,
            env,
            stdio: ["pipe", "pipe", "pipe"],
            windowsHide: true,
        });
        this.buffer = "";
        this.pending = new Map();
        this.nextId = 1;
        this.stderr = "";
        this.child.stdout.setEncoding("utf8");
        this.child.stderr.setEncoding("utf8");
        this.child.stderr.on("data", (chunk) => {
            this.stderr += chunk;
        });
        this.child.stdout.on("data", (chunk) => {
            this.buffer += chunk;
            let idx;
            while ((idx = this.buffer.indexOf("\n")) >= 0) {
                const line = this.buffer.slice(0, idx).trim();
                this.buffer = this.buffer.slice(idx + 1);
                if (!line) continue;
                let msg;
                try {
                    msg = JSON.parse(line);
                } catch {
                    continue;
                }
                if (msg.id !== undefined && this.pending.has(msg.id)) {
                    const entry = this.pending.get(msg.id);
                    this.pending.delete(msg.id);
                    clearTimeout(entry.timer);
                    entry.resolve(msg);
                }
            }
        });
        this.child.on("exit", (code) => {
            for (const entry of this.pending.values()) {
                clearTimeout(entry.timer);
                entry.reject(new Error(`sandbox-mcp exited early (${code}): ${this.stderr.slice(-400)}`));
            }
            this.pending.clear();
        });
    }

    request(method, params, timeoutMs = 20_000) {
        const id = this.nextId++;
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                this.pending.delete(id);
                reject(new Error(`MCP request timeout (${method} after ${timeoutMs}ms): ${this.stderr.slice(-400)}`));
            }, timeoutMs);
            this.pending.set(id, { resolve, reject, timer });
            this.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
        });
    }

    async init() {
        const resp = await this.request("initialize", {
            protocolVersion: "2025-11-25",
            capabilities: {},
            clientInfo: { name: "agent-direct-read-224", version: "1.0.0" },
        });
        assert.ok(resp.result, `initialize failed: ${JSON.stringify(resp)}`);
        this.child.stdin.write(
            JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} }) + "\n"
        );
    }

    callTool(name, args, timeoutMs = 25_000) {
        return this.request("tools/call", { name, arguments: args }, timeoutMs);
    }

    async close() {
        if (this.child.exitCode === null) {
            try {
                this.child.stdin.end();
            } catch {
                // ignore
            }
            await new Promise((resolve) => {
                const timer = setTimeout(() => {
                    try {
                        this.child.kill("SIGKILL");
                    } catch {
                        // ignore
                    }
                    resolve();
                }, 3_000);
                this.child.once("exit", () => {
                    clearTimeout(timer);
                    resolve();
                });
            });
        }
    }
}

async function startFakeDirectAgentServer(dataDir, responder) {
    const runtimeDir = path.join(dataDir, "runtime");
    fs.mkdirSync(runtimeDir, { recursive: true });
    const secret = crypto.randomBytes(32);
    const keyPath = path.join(runtimeDir, "control.key");
    fs.writeFileSync(keyPath, secret.toString("base64") + "\n", { encoding: "utf8", mode: 0o600 });

    const endpoint = expectedEndpointForDataDir(dataDir);
    if (process.platform !== "win32") {
        try {
            fs.unlinkSync(endpoint);
        } catch {
            // ignore
        }
    }

    const descriptor = {
        schemaVersion: 1,
        serverInstanceId: "fake-direct-224",
        pid: process.pid,
        endpoint,
        protocolVersion: 1,
        credentialRef: keyPath,
        principalId: "test-principal",
        dataDir: path.resolve(dataDir),
    };
    fs.writeFileSync(path.join(runtimeDir, "server.json"), JSON.stringify(descriptor), "utf8");

    const server = net.createServer((socket) => {
        socket.setEncoding("utf8");
        let buf = "";
        let clientId = "";
        let clientNonce = "";
        let serverNonce = "";
        let authenticated = false;

        socket.on("data", (chunk) => {
            buf += chunk;
            let idx;
            while ((idx = buf.indexOf("\n")) >= 0) {
                const line = buf.slice(0, idx).trim();
                buf = buf.slice(idx + 1);
                if (!line) continue;
                const req = JSON.parse(line);
                if (req.method === "server.hello") {
                    assert.match(req.params.clientVersion ?? "", /^rust-direct-/);
                    const expectedClientId = "mcp-" + crypto
                        .createHash("sha256")
                        .update(JSON.stringify(["antigravity", "large-payload-conv"]), "utf8")
                        .digest("hex");
                    assert.equal(req.params.clientId, expectedClientId, "clientId hash mismatch with Node AgentClient");
                    clientId = req.params.clientId;
                    clientNonce = req.params.clientNonce;
                    serverNonce = crypto.randomBytes(16).toString("hex");
                    socket.write(
                        JSON.stringify({
                            jsonrpc: "2.0",
                            id: req.id,
                            result: {
                                ok: true,
                                data: {
                                    protocolVersion: 1,
                                    serverInstanceId: descriptor.serverInstanceId,
                                    principalId: descriptor.principalId,
                                    serverNonce,
                                },
                            },
                        }) + "\n"
                    );
                } else if (req.method === "server.authenticate") {
                    const payload = JSON.stringify({
                        clientId,
                        clientNonce,
                        protocolVersion: 1,
                        serverNonce,
                    });
                    const expectedMac = crypto.createHmac("sha256", secret).update(payload, "utf8").digest("base64");
                    assert.equal(req.params.authProof, expectedMac, "HMAC-SHA256 authProof mismatch");
                    authenticated = true;
                    socket.write(
                        JSON.stringify({
                            jsonrpc: "2.0",
                            id: req.id,
                            result: {
                                ok: true,
                                data: {
                                    authenticated: true,
                                    clientId,
                                    principalId: descriptor.principalId,
                                },
                            },
                        }) + "\n"
                    );
                } else {
                    assert.equal(authenticated, true, "RPC before authentication");
                    const outcome = responder(req, socket);
                    if (outcome === "CLOSE_IMMEDIATELY") {
                        socket.destroy();
                        return;
                    }
                    socket.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: outcome }) + "\n");
                }
            }
        });
    });

    await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(endpoint, () => {
            server.off("error", reject);
            resolve();
        });
    });

    return {
        descriptor,
        async close() {
            await new Promise((resolve) => server.close(() => resolve()));
            if (process.platform !== "win32") {
                try {
                    fs.unlinkSync(endpoint);
                } catch {
                    // ignore
                }
            }
        },
    };
}

test("agent_direct: 11-method yellow fast-path, red/side-effect gates, outer validation, cross-channel parity & fallbacks", { timeout: 120_000 }, async (t) => {
    const binPath = resolveRustBin();
    const distDir = resolveDistDir();
    const coldWorkerEntry = path.join(distDir, "cold-worker-entry.js");
    const cliEntry = path.join(distDir, "agent-cli", "main.js");
    if (!binPath || !fs.existsSync(coldWorkerEntry) || !fs.existsSync(cliEntry)) {
        t.skip(`Missing bin or dist: bin=${binPath} dist=${distDir}`);
        return;
    }

    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sb-agent-direct-224-"));
    const agentHome = path.join(tempRoot, "agent-home");
    const sandboxData = path.join(tempRoot, "sandbox-data");
    fs.mkdirSync(agentHome, { recursive: true });
    fs.mkdirSync(sandboxData, { recursive: true });
    const cjkConvId = "中文-会话_id:224/测试";

    try {
        // 1. Pre-start an isolated Agent Server via CLI (zero touch to production)
        const boot = spawnSync(process.execPath, [cliEntry, "info", "--json"], {
            env: cleanEnv({
                SANDBOX_AGENT_HOME: agentHome,
                SANDBOX_ALLOW_EPHEMERAL_AGENT_SERVER: "1",
            }),
            encoding: "utf8",
            timeout: 20_000,
            windowsHide: true,
        });
        assert.equal(boot.status, 0, `isolated agent-server failed to boot: ${boot.stderr || boot.stdout}`);
        const serverJsonPath = path.join(agentHome, "runtime", "server.json");
        assert.ok(fs.existsSync(serverJsonPath), "isolated runtime/server.json missing");
        const bootDesc = JSON.parse(fs.readFileSync(serverJsonPath, "utf8"));

        // 2. Start isolated Rust MCP under FORCED yellow watermark (both physical 16384MB & commit 32768MB upper bounds)
        const yellowEnv = cleanEnv({
            SANDBOX_AGENT_HOME: agentHome,
            SANDBOX_ALLOW_EPHEMERAL_AGENT_SERVER: "1",
            SANDBOX_DATA_ROOT: sandboxData,
            SANDBOX_COLD_WORKER_ENTRY: coldWorkerEntry,
            SANDBOX_ADMISSION_YELLOW_PHYSICAL_MB: "16384",
            SANDBOX_ADMISSION_COMMIT_HEADROOM_MB: "32768",
        });
        let directInfoData;
        let directBizErrCode;
        const mcpYellow = new McpSession(binPath, yellowEnv);
        try {
            await mcpYellow.init();

            // 2a. All 11 whitelisted read-only metadata methods must succeed/return structured business result rapidly without cold-worker
            const t0 = Date.now();
            const allEleven = await Promise.all([
                mcpYellow.callTool("sandbox_agent", {
                    action: "server.info",
                    callerHost: "antigravity",
                    callerConversationId: cjkConvId,
                    params: {},
                }),
                mcpYellow.callTool("sandbox_agent", {
                    action: "server.describeMethod",
                    callerHost: "antigravity",
                    callerConversationId: cjkConvId,
                    params: { method: "profiles.put" },
                }),
                mcpYellow.callTool("sandbox_agent", {
                    action: "server.tools.list",
                    callerHost: "antigravity",
                    callerConversationId: cjkConvId,
                    params: {},
                }),
                mcpYellow.callTool("sandbox_agent", {
                    action: "profiles.list",
                    callerHost: "antigravity",
                    callerConversationId: cjkConvId,
                    params: {},
                }),
                mcpYellow.callTool("sandbox_agent", {
                    action: "profiles.get",
                    callerHost: "antigravity",
                    callerConversationId: cjkConvId,
                    params: { profileId: "missing-profile-224" },
                }),
                mcpYellow.callTool("sandbox_agent", {
                    action: "profiles.validate",
                    callerHost: "antigravity",
                    callerConversationId: cjkConvId,
                    params: { profile: { profileId: "bad-224" } },
                }),
                mcpYellow.callTool("sandbox_agent", {
                    action: "models.list",
                    callerHost: "antigravity",
                    callerConversationId: cjkConvId,
                    params: { profileId: "missing-profile-224" },
                }),
                mcpYellow.callTool("sandbox_agent", {
                    action: "models.get",
                    callerHost: "antigravity",
                    callerConversationId: cjkConvId,
                    params: { profileId: "missing-profile-224", modelId: "missing-model" },
                }),
                mcpYellow.callTool("sandbox_agent", {
                    action: "budgets.listLimits",
                    callerHost: "antigravity",
                    callerConversationId: cjkConvId,
                    params: {},
                }),
                mcpYellow.callTool("sandbox_agent", {
                    action: "budgets.get",
                    callerHost: "antigravity",
                    callerConversationId: cjkConvId,
                    params: { rootBudgetId: "missing-limit-224" },
                }),
                mcpYellow.callTool("sandbox_agent", {
                    action: "conversations.list",
                    callerHost: "antigravity",
                    callerConversationId: cjkConvId,
                    params: {},
                }),
            ]);
            const elapsedMs = Date.now() - t0;
            assert.ok(elapsedMs < 6_000, `11 concurrent direct reads under yellow took too long: ${elapsedMs}ms`);
            for (const [idx, resp] of allEleven.entries()) {
                assert.equal(resp.result?.isError, undefined, `whitelist read #${idx} must not set protocol isError`);
                assert.equal(
                    typeof resp.result?.structuredContent?.ok,
                    "boolean",
                    `whitelist read #${idx} missing structuredContent.ok: ${JSON.stringify(resp)}`
                );
                assert.equal(
                    resp.result?.structuredContent?.text,
                    undefined,
                    `whitelist read #${idx} must not redundantly mirror text`
                );
            }
            // Positive assertions for guaranteed-ok queries
            for (const okIdx of [0, 1, 2, 3, 4, 8, 10]) {
                assert.equal(
                    allEleven[okIdx].result?.structuredContent?.ok,
                    true,
                    `whitelist read #${okIdx} expected ok=true: ${JSON.stringify(allEleven[okIdx])}`
                );
            }
            assert.equal(allEleven[4].result?.structuredContent?.data?.profile, null);
            // Lookup/validate missing-entity queries return real server responses (never admission_timeout / IPC_UNAVAILABLE)
            for (const lookupIdx of [5, 6, 7, 9]) {
                const sc = allEleven[lookupIdx].result?.structuredContent;
                if (sc.ok === false) {
                    assert.ok(typeof sc.error?.code === "string", `whitelist read #${lookupIdx} missing error.code`);
                    assert.notEqual(sc.error.code, "admission_timeout");
                    assert.notEqual(sc.error.code, "IPC_UNAVAILABLE");
                }
            }
            assert.equal(allEleven[9].result?.structuredContent?.ok, false);
            assert.equal(allEleven[9].result?.structuredContent?.error?.code, "BUDGET_REQUIRED");
            directInfoData = allEleven[0].result.structuredContent.data;
            assert.equal(directInfoData.pid, bootDesc.pid);
            assert.equal(allEleven[1].result.structuredContent.data.method, "profiles.put");

            // 2b. Verify server business error (ok=false) returns directly without protocol isError or waking cold-worker
            const bizErr = await mcpYellow.callTool("sandbox_agent", {
                action: "server.describeMethod",
                callerHost: "antigravity",
                callerConversationId: cjkConvId,
                params: { method: "no.such.method.224" },
            });
            assert.equal(bizErr.result?.isError, undefined, "business error must not set protocol isError");
            assert.equal(bizErr.result?.structuredContent?.ok, false);
            directBizErrCode = bizErr.result?.structuredContent?.error?.code;
            assert.equal(directBizErrCode, "METHOD_NOT_AVAILABLE");

            // 2c. Malformed outer params on whitelisted action return Chinese INVALID_PARAMS immediately without cold-worker
            const tBad = Date.now();
            const [badParamsArr, badExtraKey] = await Promise.all([
                mcpYellow.callTool("sandbox_agent", {
                    action: "server.info",
                    callerHost: "antigravity",
                    callerConversationId: cjkConvId,
                    params: [],
                }),
                mcpYellow.callTool("sandbox_agent", {
                    action: "server.info",
                    callerHost: "antigravity",
                    callerConversationId: cjkConvId,
                    params: {},
                    unexpectedTopField: true,
                }),
            ]);
            assert.ok(Date.now() - tBad < 3_000, "malformed outer params must fail fast");
            for (const badResp of [badParamsArr, badExtraKey]) {
                assert.equal(badResp.result?.isError, undefined);
                assert.equal(badResp.result?.structuredContent?.ok, false);
                assert.equal(badResp.result?.structuredContent?.error?.code, "INVALID_PARAMS");
                assert.match(badResp.result?.structuredContent?.error?.message ?? "", /sandbox_agent参数/);
            }

            // Verify cold-worker was NEVER started throughout 2a-2c
            const statusBefore = await mcpYellow.callTool("sandbox_status", { action: "overview" });
            assert.equal(statusBefore.result?.structuredContent?.coldBridge?.running, false);
            assert.equal(statusBefore.result?.structuredContent?.coldBridge?.pid, null);

            // 2d. Non-whitelisted actions (including removed `server.tools.describe` & `server.readBatch`) MUST hit 256MB admission gate under yellow!
            // Note: ColdBridge serializes worker startup lock, so allow >20s when asserting two concurrent cold-bridge requests.
            const [blockedDescribe, blockedBatch] = await Promise.all([
                mcpYellow.callTool(
                    "sandbox_agent",
                    {
                        action: "server.tools.describe",
                        callerHost: "antigravity",
                        callerConversationId: cjkConvId,
                        params: { toolId: "local.read_file" },
                    },
                    30_000
                ),
                mcpYellow.callTool(
                    "sandbox_agent",
                    {
                        action: "server.readBatch",
                        callerHost: "antigravity",
                        callerConversationId: cjkConvId,
                        params: { requests: [{ method: "server.info", params: {} }] },
                    },
                    30_000
                ),
            ]);
            for (const [label, blocked] of [
                ["server.tools.describe", blockedDescribe],
                ["server.readBatch", blockedBatch],
            ]) {
                assert.equal(blocked.result?.isError, undefined, `${label} must not set protocol isError`);
                assert.equal(blocked.result?.structuredContent?.ok, false, `${label} must be blocked under yellow`);
                assert.equal(blocked.result?.structuredContent?.error?.code, "admission_timeout", `${label} expected admission_timeout`);
                assert.equal(blocked.result?.structuredContent?.error?.admissionDecision?.reservedMB, 256, `${label} expected reservedMB=256`);
                const blockedBy = blocked.result?.structuredContent?.error?.admissionDecision?.blockedBy ?? [];
                assert.ok(
                    blockedBy.includes("physical_memory_yellow") || blockedBy.includes("commit_memory_yellow"),
                    `${label} expected yellow watermark in blockedBy: ${JSON.stringify(blocked.result?.structuredContent?.error)}`
                );
            }

            // cold-worker still NOT started because admission rejected both
            const statusAfterGate = await mcpYellow.callTool("sandbox_status", { action: "overview" });
            assert.equal(statusAfterGate.result?.structuredContent?.coldBridge?.running, false);
            t.diagnostic(`11 concurrent direct metadata reads under yellow (capped to 4 in-flight): ${elapsedMs}ms (coldBridge.running=false)`);
        } finally {
            await mcpYellow.close();
        }

        // 3. Red watermark MUST refuse direct fast-path and fall back to admission gate (never bypass red/low-memory protection)
        // Use AdmissionLimits max clamp bounds: system_headroom_mb=8192 & commit_critical_floor_mb=16384
        const redEnv = cleanEnv({
            SANDBOX_AGENT_HOME: agentHome,
            SANDBOX_ALLOW_EPHEMERAL_AGENT_SERVER: "1",
            SANDBOX_DATA_ROOT: sandboxData,
            SANDBOX_COLD_WORKER_ENTRY: coldWorkerEntry,
            SANDBOX_ADMISSION_SYSTEM_HEADROOM_MB: "8192",
            SANDBOX_ADMISSION_COMMIT_CRITICAL_FLOOR_MB: "16384",
            SANDBOX_ADMISSION_YELLOW_PHYSICAL_MB: "16384",
        });
        const mcpRed = new McpSession(binPath, redEnv);
        try {
            await mcpRed.init();
            const preRedStatus = await mcpRed.callTool("sandbox_status", { action: "overview" });
            const preRedLevel = preRedStatus.result?.structuredContent?.admission?.pressureLevel;
            if (preRedLevel === "red") {
                const redBlocked = await mcpRed.callTool(
                    "sandbox_agent",
                    {
                        action: "server.info",
                        callerHost: "antigravity",
                        callerConversationId: cjkConvId,
                        params: {},
                    },
                    20_000
                );
                assert.equal(redBlocked.result?.isError, undefined);
                assert.equal(redBlocked.result?.structuredContent?.ok, false);
                assert.equal(redBlocked.result?.structuredContent?.error?.code, "admission_timeout");
                const redReasons = redBlocked.result?.structuredContent?.error?.admissionDecision?.blockedBy ?? [];
                assert.ok(
                    redReasons.includes("physical_memory_critical")
                        || redReasons.includes("commit_memory_critical")
                        || redReasons.includes("windows_low_memory"),
                    `expected critical/red reason in blockedBy: ${JSON.stringify(redBlocked.result?.structuredContent?.error)}`
                );
                const stRed = await mcpRed.callTool("sandbox_status", { action: "overview" });
                assert.equal(stRed.result?.structuredContent?.coldBridge?.running, false);
            } else {
                t.diagnostic(`Host has >8192MB free RAM and >16384MB free commit (level=${preRedLevel}); red watermark clamp cannot force red on this host.`);
            }
        } finally {
            await mcpRed.close();
        }

        // 4. Explicit kill-switch SANDBOX_AGENT_DIRECT_READ=0 routes via cold-worker & matches direct response contract for CJK callerConversationId
        const disabledEnv = cleanEnv({
            SANDBOX_AGENT_HOME: agentHome,
            SANDBOX_ALLOW_EPHEMERAL_AGENT_SERVER: "1",
            SANDBOX_DATA_ROOT: sandboxData,
            SANDBOX_COLD_WORKER_ENTRY: coldWorkerEntry,
            SANDBOX_AGENT_DIRECT_READ: "0",
        });
        const mcpDisabled = new McpSession(binPath, disabledEnv);
        try {
            await mcpDisabled.init();
            const coldInfo = await mcpDisabled.callTool("sandbox_agent", {
                action: "server.info",
                callerHost: "antigravity",
                callerConversationId: cjkConvId,
                params: {},
            });
            assert.equal(coldInfo.result?.isError, undefined);
            assert.equal(coldInfo.result?.structuredContent?.ok, true);
            assert.equal(coldInfo.result?.structuredContent?.text, undefined);
            assert.equal(coldInfo.result?.structuredContent?.data?.pid, directInfoData.pid);
            assert.equal(coldInfo.result?.structuredContent?.data?.serverInstanceId, directInfoData.serverInstanceId);

            const coldBizErr = await mcpDisabled.callTool("sandbox_agent", {
                action: "server.describeMethod",
                callerHost: "antigravity",
                callerConversationId: cjkConvId,
                params: { method: "no.such.method.224" },
            });
            assert.equal(coldBizErr.result?.isError, undefined);
            assert.equal(coldBizErr.result?.structuredContent?.ok, false);
            assert.equal(coldBizErr.result?.structuredContent?.error?.code, directBizErrCode);

            const st = await mcpDisabled.callTool("sandbox_status", { action: "overview" });
            assert.equal(st.result?.structuredContent?.coldBridge?.running, true, "kill-switch must route via cold-worker");
        } finally {
            await mcpDisabled.close();
        }

        // 5. Stale server.json + dead server cold-start fallback:
        shutdownIsolatedAgentServer(agentHome, distDir);
        fs.writeFileSync(
            serverJsonPath,
            JSON.stringify({ ...bootDesc, pid: 999999, serverInstanceId: "stale-dead-instance" }),
            "utf8"
        );
        const normalEnv = cleanEnv({
            SANDBOX_AGENT_HOME: agentHome,
            SANDBOX_ALLOW_EPHEMERAL_AGENT_SERVER: "1",
            SANDBOX_DATA_ROOT: sandboxData,
            SANDBOX_COLD_WORKER_ENTRY: coldWorkerEntry,
        });
        const mcpColdStart = new McpSession(binPath, normalEnv);
        try {
            await mcpColdStart.init();
            const coldResp = await mcpColdStart.callTool(
                "sandbox_agent",
                {
                    action: "server.info",
                    callerHost: "antigravity",
                    callerConversationId: "cold-fallback-conv",
                    params: {},
                },
                30_000
            );
            assert.equal(coldResp.result?.structuredContent?.ok, true, `cold-start fallback failed: ${JSON.stringify(coldResp)}`);
            assert.notEqual(coldResp.result?.structuredContent?.data?.serverInstanceId, "stale-dead-instance");
            const st = await mcpColdStart.callTool("sandbox_status", { action: "overview" });
            assert.equal(st.result?.structuredContent?.coldBridge?.running, true, "cold-start fallback must boot via cold-worker");
        } finally {
            await mcpColdStart.close();
        }
    } finally {
        shutdownIsolatedAgentServer(agentHome, distDir);
        try {
            fs.rmSync(tempRoot, { recursive: true, force: true });
        } catch {
            // ignore
        }
    }
});

test("agent_direct: E2E 64KiB large ok/error payload trimming and post-auth disconnect IPC_UNAVAILABLE without fallback", { timeout: 60_000 }, async (t) => {
    const binPath = resolveRustBin();
    const distDir = resolveDistDir();
    const coldWorkerEntry = path.join(distDir, "cold-worker-entry.js");
    if (!binPath || !fs.existsSync(coldWorkerEntry)) {
        t.skip(`Missing bin or dist: bin=${binPath} dist=${distDir}`);
        return;
    }

    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sb-agent-direct-fake-224-"));
    const agentHome = path.join(tempRoot, "agent-home");
    const sandboxData = path.join(tempRoot, "sandbox-data");
    fs.mkdirSync(agentHome, { recursive: true });
    fs.mkdirSync(sandboxData, { recursive: true });

    const largeOkPayload = "A".repeat(42_000);
    const largeErrDetail = "E".repeat(45_000);
    const fakeServer = await startFakeDirectAgentServer(agentHome, (req) => {
        if (req.method === "server.info") {
            return {
                ok: true,
                data: {
                    serverInstanceId: "fake-direct-224",
                    blob: largeOkPayload,
                },
            };
        }
        if (req.method === "profiles.validate") {
            return {
                ok: false,
                error: {
                    code: "VALIDATION_FAILED",
                    message: "配置字段校验失败",
                    retryable: false,
                    details: { huge: largeErrDetail },
                },
                presentation: {
                    text: "### 配置校验失败\n\n" + "P".repeat(25_000),
                },
            };
        }
        if (req.method === "models.list") {
            return "CLOSE_IMMEDIATELY";
        }
        return { ok: true, data: {} };
    });

    const env = cleanEnv({
        SANDBOX_AGENT_HOME: agentHome,
        SANDBOX_ALLOW_EPHEMERAL_AGENT_SERVER: "1",
        SANDBOX_DATA_ROOT: sandboxData,
        SANDBOX_COLD_WORKER_ENTRY: coldWorkerEntry,
        SANDBOX_OUTPUT_HARD_RESPONSE_BYTES: "65536",
        SANDBOX_ADMISSION_YELLOW_PHYSICAL_MB: "16384",
        SANDBOX_ADMISSION_COMMIT_HEADROOM_MB: "32768",
    });
    const mcp = new McpSession(binPath, env);
    try {
        await mcp.init();

        // 1. Large ok=true (> half of 64KiB): content[0].text switches to short transfer notice, structuredContent preserves full 42KB blob
        const okResp = await mcp.callTool("sandbox_agent", {
            action: "server.info",
            callerHost: "antigravity",
            callerConversationId: "large-payload-conv",
            params: {},
        });
        assert.equal(okResp.result?.isError, undefined);
        assert.equal(okResp.result?.structuredContent?.ok, true);
        assert.equal(okResp.result?.structuredContent?.data?.blob?.length, 42_000);
        const okText = okResp.result?.content?.[0]?.text ?? "";
        assert.match(okText, /structuredContent/);
        assert.ok(Buffer.byteLength(JSON.stringify(okResp.result), "utf8") < 65_536, "ok response must stay under 64KiB hard limit");

        // 2. Large ok=false (45KB details + 25KB presentation > 64KiB): omits redundant presentation, compacts text, preserves full 45KB details within 64KiB
        const errResp = await mcp.callTool("sandbox_agent", {
            action: "profiles.validate",
            callerHost: "antigravity",
            callerConversationId: "large-payload-conv",
            params: {},
        });
        assert.equal(errResp.result?.isError, undefined);
        assert.equal(errResp.result?.structuredContent?.ok, false);
        assert.equal(errResp.result?.structuredContent?.presentationOmitted, true);
        assert.equal(errResp.result?.structuredContent?.error?.code, "VALIDATION_FAILED");
        assert.equal(errResp.result?.structuredContent?.error?.details?.huge?.length, 45_000);
        assert.equal(errResp.result?.structuredContent?.text, undefined, "must not duplicate text into structuredContent");
        const errText = errResp.result?.content?.[0]?.text ?? "";
        assert.match(errText, /VALIDATION_FAILED/);
        assert.ok(Buffer.byteLength(JSON.stringify(errResp.result), "utf8") < 65_536, "error response must stay under 64KiB hard limit");

        // 3. Post-auth disconnect during business RPC must return IPC_UNAVAILABLE directly (NO fallback to cold-worker / 10s yellow admission_timeout)
        const tDisc = Date.now();
        const discResp = await mcp.callTool("sandbox_agent", {
            action: "models.list",
            callerHost: "antigravity",
            callerConversationId: "large-payload-conv",
            params: {},
        });
        const discMs = Date.now() - tDisc;
        assert.ok(discMs < 3_000, `post-auth disconnect must fail fast without yellow admission wait (took ${discMs}ms)`);
        assert.equal(discResp.result?.isError, undefined);
        assert.equal(discResp.result?.structuredContent?.ok, false);
        assert.equal(discResp.result?.structuredContent?.error?.code, "IPC_UNAVAILABLE");

        const st = await mcp.callTool("sandbox_status", { action: "overview" });
        assert.equal(st.result?.structuredContent?.coldBridge?.running, false, "post-auth disconnect must never wake cold-worker");
    } finally {
        await mcp.close();
        await fakeServer.close();
        try {
            fs.rmSync(tempRoot, { recursive: true, force: true });
        } catch {
            // ignore
        }
    }
});
