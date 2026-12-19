import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const brokerRepoRoot = path.resolve(__dirname, "..");

const exePath = process.env.RUST_BROKER_EXE
  || path.join(os.tmpdir(), "rust-broker-target", "release", "codex-mcp-broker.exe");

function reservePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

function httpReq(port, method, pathname, { headers = {}, body = undefined } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : Buffer.from(typeof body === "string" ? body : JSON.stringify(body));
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path: pathname,
        method,
        headers: {
          ...(payload ? { "content-type": "application/json", "content-length": payload.length } : {}),
          ...headers,
        },
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let json = null;
          try {
            json = text ? JSON.parse(text) : null;
          } catch {}
          resolve({ status: res.statusCode, headers: res.headers, text, json });
        });
      },
    );
    req.setTimeout(15000, () => req.destroy(new Error(`HTTP ${method} ${pathname} timed out`)));
    req.once("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function waitForHealth(port, child, getStderr) {
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`codex-mcp-broker exited early (${child.exitCode}): ${getStderr()}`);
    }
    try {
      const r = await httpReq(port, "GET", "/health");
      if (r.status === 200 && r.json?.ok === true) return r.json;
    } catch {}
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new Error(`Timed out waiting for broker /health: ${getStderr()}`);
}

async function mcpSession(port, endpointPath) {
  const init = await httpReq(port, "POST", endpointPath, {
    body: {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "rust-contract-test", version: "1.0.0" },
      },
    },
  });
  assert.equal(init.status, 200, `initialize failed: ${init.text}`);
  const sid = init.headers["mcp-session-id"];
  assert.ok(sid, "missing mcp-session-id header");
  assert.equal(init.json?.result?.protocolVersion, "2024-11-05");

  const notif = await httpReq(port, "POST", endpointPath, {
    headers: { "mcp-session-id": sid },
    body: { jsonrpc: "2.0", method: "notifications/initialized" },
  });
  assert.equal(notif.status, 202);
  assert.ok(String(notif.headers["content-type"]).includes("application/json"));
  assert.deepEqual(notif.json, { ok: true });

  return {
    sid,
    call: (method, params = {}, id = 2) =>
      httpReq(port, "POST", endpointPath, {
        headers: { "mcp-session-id": sid },
        body: { jsonrpc: "2.0", id, method, params },
      }),
    close: () => httpReq(port, "DELETE", endpointPath, { headers: { "mcp-session-id": sid } }),
  };
}

function writeStubMcpScript(filePath, tag) {
  const code = `
import readline from "node:readline";
const cancelledIds = [];
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.method === "notifications/cancelled") {
    if (msg.params && msg.params.requestId !== undefined) cancelledIds.push(msg.params.requestId);
    return;
  }
  if (msg.id === undefined || msg.id === null) return;
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0", id: msg.id,
      result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "stub-${tag}", version: "1.0.0" } }
    }) + "\\n");
    return;
  }
  if (msg.method === "tools/list") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0", id: msg.id,
      result: { tools: [{ name: "echo_tag", description: "stub ${tag}", inputSchema: { type: "object", properties: {} } }] }
    }) + "\\n");
    return;
  }
  if (msg.method === "tools/call") {
    const args = msg.params?.arguments || {};
    if (args.rpcErr) {
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0", id: msg.id,
        error: { code: -32050, message: String(args.rpcErr) }
      }) + "\\n");
      return;
    }
    if (args.getCancelled) {
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0", id: msg.id,
        result: { content: [{ type: "text", text: JSON.stringify({ tag: "${tag}", pid: process.pid, cancelledCount: cancelledIds.length }) }] }
      }) + "\\n");
      return;
    }
    if (args.sleepMs) {
      setTimeout(() => {
        process.stdout.write(JSON.stringify({
          jsonrpc: "2.0", id: msg.id,
          result: { content: [{ type: "text", text: "slept:${tag}" }] }
        }) + "\\n");
      }, Number(args.sleepMs));
      return;
    }
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0", id: msg.id,
      result: {
        content: [{
          type: "text",
          text: JSON.stringify({
            tag: "${tag}",
            pid: process.pid,
            wrapper: process.env.CODEX_MCP_WRAPPER,
            broker: process.env.CODEX_MCP_BROKER,
            custom: process.env.CUSTOM_FLAG || null,
            meta: msg.params?._meta || null,
          })
        }]
      }
    }) + "\\n");
    return;
  }
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "method not found" } }) + "\\n");
});
`;
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, code, "utf8");
}

function writeCmdShim(cmdPath, scriptPath) {
  fs.mkdirSync(path.dirname(cmdPath), { recursive: true });
  fs.writeFileSync(cmdPath, `@echo off\r\n"${process.execPath}" "${scriptPath}"\r\n`, "utf8");
}

test("codex-mcp-broker.exe end-to-end contract suite", async (t) => {
  assert.ok(fs.existsSync(exePath), `Rust broker binary missing at ${exePath}`);

  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "rust-broker-e2e-"));
  const sandboxRoot = path.join(tempRoot, "sandbox");
  const memRoot = path.join(tempRoot, "memory-store");
  const dataRoot = path.join(tempRoot, "data");
  const brokerDir = path.join(tempRoot, "broker-home");
  fs.mkdirSync(brokerDir, { recursive: true });

  writeStubMcpScript(path.join(sandboxRoot, "dist", "index.js"), "default-node");
  writeStubMcpScript(path.join(sandboxRoot, "releases", "v2", "native.mjs"), "native-v2");
  writeCmdShim(
    path.join(sandboxRoot, "releases", "v2", "sandbox-native.cmd"),
    path.join(sandboxRoot, "releases", "v2", "native.mjs"),
  );
  writeStubMcpScript(path.join(memRoot, "dist", "index.js"), "mem-default");
  writeStubMcpScript(path.join(memRoot, "releases", "v2", "mem.mjs"), "mem-native-v2");
  writeCmdShim(
    path.join(memRoot, "releases", "v2", "mem-native.cmd"),
    path.join(memRoot, "releases", "v2", "mem.mjs"),
  );

  // Mock upstream Exa HTTP server
  const exaCalls = [];
  let exaMode = "quota-then-ok";
  const exaPort = await reservePort();
  const exaServer = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const apiKey = req.headers["x-api-key"] || "";
      exaCalls.push({ apiKey, body: Buffer.concat(chunks).toString("utf8") });
      if (exaMode === "quota-then-ok") {
        if (apiKey === "key-alpha-1111111111111111") {
          res.writeHead(402, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "NO_MORE_CREDITS" }));
          return;
        }
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(
          `event: message\ndata: ${JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            result: { content: [{ type: "text", text: `ok-from:${apiKey}` }] },
          })}\n\n`,
        );
        return;
      }
      if (exaMode === "all-403") {
        res.writeHead(403, { "content-type": "text/plain" });
        res.end("Forbidden");
        return;
      }
    });
  });
  await new Promise((r) => exaServer.listen(exaPort, "127.0.0.1", r));

  const brokerPort = await reservePort();
  const controlToken = "rust-test-control-token-98765";
  const spawnedStubPids = new Set();
  let stderr = "";

  const childEnv = { ...process.env };
  for (const key of [
    "CODEX_MCP_BROKER_STATE",
    "CODEX_MCP_BROKER_LOG",
    "EXA_MCP_POOL_STATE_PATH",
    "EXA_MCP_REMOTE_URL",
    "CODEX_TOOLKIT_EXA_MCP_REMOTE_URL",
    "MEMORY_STORE_MCP_COMMAND",
    "MEMORY_STORE_MCP_ARGS_JSON",
    "SANDBOX_MCP_COMMAND",
    "SANDBOX_MCP_ARGS_JSON",
    "CODEX_MCP_BROKER_CONFIG",
    "CODEX_MCP_BROKER_PRIVATE_ENV",
    "MEMORY_STORE_BROKER_CONTROL_TOKEN",
    "CODEX_MCP_BROKER_CONTROL_NONCE",
  ]) {
    delete childEnv[key];
  }

  const child = spawn(exePath, [], {
    cwd: brokerDir,
    env: {
      ...childEnv,
      CODEX_TOOLKIT_BROKER_ROOT: brokerDir,
      CODEX_TOOLKIT_DATA_ROOT: dataRoot,
      CODEX_MCP_BROKER_STATE: path.join(dataRoot, "broker", "broker-state.json"),
      CODEX_MCP_BROKER_LOG: path.join(dataRoot, "broker", "broker.log"),
      EXA_MCP_POOL_STATE_PATH: path.join(dataRoot, "broker", "exa-key-pool-state.json"),
      CODEX_TOOLKIT_NODE_EXE: process.execPath,
      CODEX_MCP_BROKER_HOST: "127.0.0.1",
      CODEX_MCP_BROKER_PORT: String(brokerPort),
      CODEX_MCP_BROKER_CONTROL_TOKEN: controlToken,
      CODEX_MCP_BROKER_REQUEST_TIMEOUT_MS: "1500",
      SANDBOX_MCP_ROOT: sandboxRoot,
      MEMORY_STORE_MCP_ROOT: memRoot,
      EXA_MCP_REMOTE_BASE_URL: `http://127.0.0.1:${exaPort}/mcp`,
      EXA_MCP_API_KEYS: "key-alpha-1111111111111111,key-beta-2222222222222222,key-gamma-3333333333333333",
      EXA_MCP_PUBLIC_FALLBACK_ENABLED: "1",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stderr.on("data", (d) => {
    stderr += d.toString("utf8");
  });

  t.after(async () => {
    if (child.exitCode === null) {
      child.kill();
      await Promise.race([
        new Promise((r) => child.once("exit", r)),
        new Promise((r) => setTimeout(r, 3000)),
      ]);
    }
    await new Promise((r) => exaServer.close(r));
    // Verify Windows Job Object reaped all tracked stub child processes
    const deadline = Date.now() + 2500;
    for (const pid of spawnedStubPids) {
      while (isPidAlive(pid) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 40));
      }
      assert.equal(isPidAlive(pid), false, `stub child PID ${pid} survived broker termination (Job Object leak!)`);
    }
    fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 80 });
  });

  const health = await waitForHealth(brokerPort, child, () => stderr);
  assert.equal(health.engine, "rust");
  assert.equal(health.pid, child.pid);
  assert.ok(health.endpoints.includes("sequential-thinking"));
  assert.ok(health.endpoints.includes("exa"));
  assert.ok(health.endpoints.includes("sandbox"));
  assert.ok(health.endpoints.includes("memory-store"));

  // 1. Built-in sequential-thinking (zero child process + schema + coercion + branching + negative validation)
  await t.test("built-in sequential-thinking contract", async () => {
    const sess = await mcpSession(brokerPort, "/sequential-thinking/mcp");
    const list = await sess.call("tools/list");
    assert.equal(list.status, 200);
    assert.equal(list.json.result.tools.length, 1);
    const tool = list.json.result.tools[0];
    assert.equal(tool.name, "sequentialthinking");
    assert.equal(tool.annotations.readOnlyHint, false);
    assert.ok(tool.outputSchema);

    const call1 = await sess.call("tools/call", {
      name: "sequentialthinking",
      arguments: {
        thought: "step 1",
        nextThoughtNeeded: "true",
        thoughtNumber: "2",
        totalThoughts: 1,
        branchFromThought: 1,
        branchId: "branch-a",
      },
    });
    assert.equal(call1.status, 200);
    assert.equal(call1.json.result.structuredContent.thoughtNumber, 2);
    assert.equal(call1.json.result.structuredContent.totalThoughts, 2); // auto-raised
    assert.equal(call1.json.result.structuredContent.nextThoughtNeeded, true);
    assert.deepEqual(call1.json.result.structuredContent.branches, ["branch-a"]);
    assert.equal(call1.json.result.structuredContent.thoughtHistoryLength, 1);

    // Negative check: invalid boolean string
    const bad = await sess.call("tools/call", {
      name: "sequentialthinking",
      arguments: {
        thought: "bad",
        nextThoughtNeeded: "maybe",
        thoughtNumber: 1,
        totalThoughts: 1,
      },
    });
    assert.equal(bad.json.result.isError, true);
    const del = await sess.close();
    assert.equal(del.status, 200);
  });

  // 2. Built-in Exa forwarding pool (402 failover + SSE parsing + 403 cap stopping before public fallback)
  await t.test("built-in exa pool failover and 403 cap", async () => {
    const sess = await mcpSession(brokerPort, "/exa/mcp");
    const list = await sess.call("tools/list");
    assert.deepEqual(
      list.json.result.tools.map((x) => x.name),
      ["web_search_exa", "web_fetch_exa"],
    );

    const callOk = await sess.call("tools/call", {
      name: "web_search_exa",
      arguments: { query: "rust mcp broker" },
    });
    assert.equal(callOk.status, 200);
    assert.equal(callOk.json.result.content[0].text, "ok-from:key-beta-2222222222222222");
    const poolStatePath = path.join(dataRoot, "broker", "exa-key-pool-state.json");
    assert.ok(fs.existsSync(poolStatePath), "exa-key-pool-state.json must be persisted");

    // 403 cap: must stop after 2 forbidden credentials and NOT hit public fallback
    exaCalls.length = 0;
    exaMode = "all-403";
    const call403 = await sess.call("tools/call", {
      name: "web_search_exa",
      arguments: { query: "forbidden test" },
    });
    assert.ok(call403.json.error, "403 cap should surface error");
    assert.equal(exaCalls.length, 2, "must stop after 2 forbidden keys and not call public fallback");
    assert.ok(exaCalls.every((c) => c.apiKey !== ""), "must not use public fallback after 403 cap");
    await sess.close();
  });

  // 3. Memory-store shared safety guard + dist/native-launcher.json compat
  await t.test("memory-store guard and native-launcher.json", async () => {
    const sess = await mcpSession(brokerPort, "/memory-store/mcp");
    const blocked = await sess.call("tools/call", {
      name: "conversation_read_original",
      arguments: { action: "read" },
    });
    assert.equal(blocked.json.result.isError, true);
    assert.match(blocked.json.result.content[0].text, /explicit conversationId/);

    const batchBlocked = await sess.call("tools/call", {
      name: "record_manage",
      arguments: { action: "batch_delete" },
    });
    assert.equal(batchBlocked.json.result.isError, true);

    // Switch via dist/native-launcher.json + reload
    fs.writeFileSync(
      path.join(memRoot, "dist", "native-launcher.json"),
      JSON.stringify({ enabled: true, command: "releases/v2/mem-native.cmd", args: [] }),
    );
    const rel = await httpReq(brokerPort, "POST", "/__control/reload-backend", {
      headers: { authorization: `Bearer ${controlToken}` },
      body: { endpoint: "memory-store", timeoutMs: 5000 },
    });
    assert.equal(rel.status, 200);
    assert.equal(rel.json.brokerPid, child.pid);

    const allowed = await sess.call("tools/call", {
      name: "conversation_read_original",
      arguments: { action: "list" },
    });
    const payload = JSON.parse(allowed.json.result.content[0].text);
    assert.equal(payload.tag, "mem-native-v2");
    await sess.close();
  });

  // 4. Sandbox native entry contract v1 (enabled/disabled/fail-closed) + reload + timeout + deep health
  await t.test("sandbox native entry v1, reload auth, timeout meta, and deep health", async () => {
    const unauth = await httpReq(brokerPort, "POST", "/__control/reload-backend", {
      headers: { authorization: "Bearer wrong-token" },
      body: { endpoint: "sandbox" },
    });
    assert.equal(unauth.status, 401);

    const sess = await mcpSession(brokerPort, "/sandbox/mcp");
    const r1 = await sess.call("tools/call", { name: "echo_tag", arguments: {} });
    const p1 = JSON.parse(r1.json.result.content[0].text);
    spawnedStubPids.add(p1.pid);
    assert.equal(p1.tag, "default-node");
    assert.equal(p1.wrapper, "1");
    assert.equal(p1.broker, "1");
    assert.ok(p1.meta?.["io.github.jurybu/broker"]?.deadlineAtMs);

    // Timeout returns structured broker_backend_timeout without killing backend
    const tOut = await sess.call("tools/call", {
      name: "echo_tag",
      arguments: { sleepMs: 3000 },
    });
    assert.equal(tOut.json.result.isError, true);
    assert.equal(tOut.json.result.structuredContent.errorType, "broker_backend_timeout");
    assert.equal(tOut.json.result.structuredContent.mayHaveStarted, true);

    // Switch to native binary via sandbox-entry.json + scoped reload
    const entryPath = path.join(sandboxRoot, "sandbox-entry.json");
    fs.writeFileSync(
      entryPath,
      JSON.stringify({
        enabled: true,
        command: "releases/v2/sandbox-native.cmd",
        args: [],
        env: { CUSTOM_FLAG: "hello-rust", CODEX_MCP_WRAPPER: "tampered" },
      }),
    );
    const rel1 = await httpReq(brokerPort, "POST", "/__control/reload-backend", {
      headers: { authorization: `Bearer ${controlToken}` },
      body: { endpoint: "sandbox", timeoutMs: 5000 },
    });
    assert.equal(rel1.status, 200);
    assert.equal(rel1.json.ok, true);
    assert.equal(rel1.json.brokerPid, child.pid);

    const r2 = await sess.call("tools/call", { name: "echo_tag", arguments: {} });
    const p2 = JSON.parse(r2.json.result.content[0].text);
    spawnedStubPids.add(p2.pid);
    assert.equal(p2.tag, "native-v2");
    assert.equal(p2.custom, "hello-rust");
    assert.equal(p2.wrapper, "1", "protected broker env must win over manifest");

    // Fail-closed check: broken manifest must error, NOT silently fall back!
    fs.writeFileSync(
      entryPath,
      JSON.stringify({ enabled: true, command: "releases/v99/missing.exe" }),
    );
    await httpReq(brokerPort, "POST", "/__control/reload-backend", {
      headers: { authorization: `Bearer ${controlToken}` },
      body: { endpoint: "sandbox", timeoutMs: 5000 },
    });
    const rFail = await sess.call("tools/call", { name: "echo_tag", arguments: {} });
    assert.ok(rFail.json.error, "missing command in enabled manifest must fail-closed");

    // Disable manifest => smooth rollback to default node
    fs.writeFileSync(entryPath, JSON.stringify({ enabled: false, command: "releases/v99/missing.exe" }));
    await httpReq(brokerPort, "POST", "/__control/reload-backend", {
      headers: { authorization: `Bearer ${controlToken}` },
      body: { endpoint: "sandbox", timeoutMs: 5000 },
    });
    const rBack = await sess.call("tools/call", { name: "echo_tag", arguments: {} });
    const pBack = JSON.parse(rBack.json.result.content[0].text);
    spawnedStubPids.add(pBack.pid);
    assert.equal(pBack.tag, "default-node");

    // Deep health probe
    const dh = await httpReq(brokerPort, "GET", "/health?endpoint=sandbox&deep=1");
    assert.equal(dh.status, 200);
    assert.equal(dh.json.ok, true);
    assert.equal(dh.json.healthy, true);
    assert.equal(dh.json.toolCount, 1);

    // Long-lived GET SSE subscription must NOT block scoped reload, and must close on DELETE
    const sseEnded = new Promise((resolve) => {
      const sseReq = http.request(
        {
          host: "127.0.0.1",
          port: brokerPort,
          path: "/sandbox/mcp",
          method: "GET",
          headers: { "mcp-session-id": sess.sid, accept: "text/event-stream" },
        },
        (res) => {
          assert.equal(res.statusCode, 200);
          assert.ok(String(res.headers["content-type"]).includes("text/event-stream"));
          res.once("data", () => {
            // While GET SSE is open, scoped reload must succeed immediately!
            httpReq(brokerPort, "POST", "/__control/reload-backend", {
              headers: { authorization: `Bearer ${controlToken}` },
              body: { endpoint: "sandbox", timeoutMs: 2000 },
            }).then((relWhileSse) => {
              assert.equal(relWhileSse.status, 200);
              assert.equal(relWhileSse.json.ok, true);
              return sess.close();
            }).then(() => {
              // Closing session should close the SSE stream promptly
            });
          });
          res.on("end", () => resolve("ended"));
          res.on("close", () => resolve("closed"));
        },
      );
      sseReq.end();
    });
    const sseOutcome = await Promise.race([
      sseEnded,
      new Promise((_, rej) => setTimeout(() => rej(new Error("GET SSE stream did not close on DELETE")), 4000)),
    ]);
    assert.ok(sseOutcome === "ended" || sseOutcome === "closed");
  });

  // 4b. Review-B P0-1 / P0-3 / P1-2 regression guards:
  // - Normal JSON-RPC error containing "typeof"/"valueOf"/"not connected"/"EOF" MUST NOT kill backend!
  // - Abrupt TCP disconnect MUST propagate notifications/cancelled AND decrement activeToolCalls to 0!
  // - POST initialize carrying a stale/unknown mcp-session-id MUST recreate a fresh session (200 OK)!
  await t.test("review-B P0/P1 guards: safe RPC errors, abrupt TCP cancel RAII, stale session initialize", async () => {
    const staleInit = await httpReq(brokerPort, "POST", "/sandbox/mcp", {
      headers: { "mcp-session-id": "expired-nonexistent-session-999" },
      body: {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2024-11-05",
          capabilities: {},
          clientInfo: { name: "stale-init-test", version: "1.0.0" },
        },
      },
    });
    assert.equal(staleInit.status, 200, `stale-session initialize must recreate session: ${staleInit.text}`);
    const sid = staleInit.headers["mcp-session-id"];
    assert.ok(sid && sid !== "expired-nonexistent-session-999");

    const rInit = await httpReq(brokerPort, "POST", "/sandbox/mcp", {
      headers: { "mcp-session-id": sid },
      body: { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "echo_tag", arguments: {} } },
    });
    const pidBefore = JSON.parse(rInit.json.result.content[0].text).pid;
    spawnedStubPids.add(pidBefore);

    // P0-1: Trigger RPC business errors with tricky substrings ("typeof", "valueOf", "not connected", "EOF")
    for (const errText of [
      "TypeError: typeof x failed on valueOf",
      "QQ upstream not connected right now",
      "Unexpected EOF while parsing user markdown",
    ]) {
      const rErr = await httpReq(brokerPort, "POST", "/sandbox/mcp", {
        headers: { "mcp-session-id": sid },
        body: {
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "echo_tag", arguments: { rpcErr: errText } },
        },
      });
      assert.equal(rErr.status, 200);
      assert.equal(rErr.json.error.code, -32050);
    }
    const rAfterErr = await httpReq(brokerPort, "POST", "/sandbox/mcp", {
      headers: { "mcp-session-id": sid },
      body: { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "echo_tag", arguments: {} } },
    });
    assert.equal(
      JSON.parse(rAfterErr.json.result.content[0].text).pid,
      pidBefore,
      "normal RPC error strings MUST NOT kill healthy stdio backend!",
    );

    // P0-3: Abruptly drop TCP socket mid-tools/call -> notifications/cancelled delivered & activeToolCalls returns to 0!
    await new Promise((resolve) => {
      const payload = Buffer.from(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 5,
          method: "tools/call",
          params: { name: "echo_tag", arguments: { sleepMs: 1200 } },
        }),
      );
      const rawReq = http.request({
        host: "127.0.0.1",
        port: brokerPort,
        path: "/sandbox/mcp",
        method: "POST",
        headers: {
          "mcp-session-id": sid,
          "content-type": "application/json",
          "content-length": payload.length,
        },
      });
      rawReq.on("error", () => {});
      rawReq.write(payload);
      rawReq.end();
      setTimeout(() => {
        rawReq.destroy();
        resolve();
      }, 120);
    });
    await new Promise((r) => setTimeout(r, 200));

    // Verify backend received notifications/cancelled and activeToolCalls is back to 0!
    const rCancelCheck = await httpReq(brokerPort, "POST", "/sandbox/mcp", {
      headers: { "mcp-session-id": sid },
      body: { jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "echo_tag", arguments: { getCancelled: true } } },
    });
    const cancelPayload = JSON.parse(rCancelCheck.json.result.content[0].text);
    assert.equal(cancelPayload.pid, pidBefore, "abrupt TCP cancel must not kill backend");
    assert.ok(cancelPayload.cancelledCount >= 1, `backend must receive notifications/cancelled on abrupt TCP drop, got ${cancelPayload.cancelledCount}`);

    await httpReq(brokerPort, "GET", "/health");
    const stateObj = JSON.parse(fs.readFileSync(path.join(dataRoot, "broker", "broker-state.json"), "utf8"));
    assert.equal(stateObj.endpoints.sandbox.activeToolCalls, 0, "activeToolCalls MUST NOT leak after abrupt TCP disconnect!");

    await httpReq(brokerPort, "DELETE", "/sandbox/mcp", { headers: { "mcp-session-id": sid } });
  });
});

function writeGracefulMemoryStub(filePath, { tag, legacyNoProbe = false, eventsPath }) {
  const code = `
import fs from "node:fs";
import readline from "node:readline";

const TAG = ${JSON.stringify(tag)};
const LEGACY = ${JSON.stringify(legacyNoProbe)};
const EVENTS_PATH = ${JSON.stringify(eventsPath)};
const EXPECTED_TOKEN = process.env.CODEX_MCP_BROKER_CONTROL_NONCE || process.env.MEMORY_STORE_BROKER_CONTROL_TOKEN || "";
const HAS_MEM_TOKEN = Boolean(process.env.MEMORY_STORE_BROKER_CONTROL_TOKEN);

let bgBusy = false;
let bgPendingIds = [];
let bgBlockingReason = "backgroundSummaryWriteActive";
let probeDelayMs = 0;
let probeFailCode = null;
let exitDelayMs = 0;
let closeStdoutFirst = false;
let flushMarkerPath = "";
let shuttingDown = false;

function recordEvent(ev) {
  fs.appendFileSync(EVENTS_PATH, JSON.stringify({ tag: TAG, pid: process.pid, ts: Date.now(), ...ev }) + "\\n", "utf8");
}

recordEvent({ event: "start", hasToken: EXPECTED_TOKEN.length > 10 });

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.id === undefined || msg.id === null) return;

  const send = (obj) => {
    try { process.stdout.write(JSON.stringify(obj) + "\\n"); } catch {}
  };

  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0", id: msg.id,
      result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "mem-" + TAG, version: "1.0.0" } }
    });
    return;
  }
  if (msg.method === "tools/list") {
    send({
      jsonrpc: "2.0", id: msg.id,
      result: { tools: [{ name: "mem_op", description: "mem stub", inputSchema: { type: "object", properties: {} } }] }
    });
    return;
  }
  if (msg.method === "broker/canShutdown") {
    if (LEGACY || !EXPECTED_TOKEN || msg.params?.token !== EXPECTED_TOKEN) {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not found" } });
      return;
    }
    if (probeFailCode !== null) {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: probeFailCode, message: "Simulated drain probe internal failure" } });
      return;
    }
    recordEvent({ event: "canShutdown_probe", busy: bgBusy, delayMs: probeDelayMs });
    const replyProbe = () => send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        canShutdown: !bgBusy,
        activeNode: bgBusy,
        inFlight: bgBusy ? bgPendingIds.length : 0,
        ownerPid: process.pid,
        ownerGeneration: TAG,
        blockingReasons: bgBusy ? [bgBlockingReason] : [],
        pendingTaskIds: bgPendingIds,
      },
    });
    if (probeDelayMs > 0) {
      setTimeout(replyProbe, probeDelayMs);
    } else {
      replyProbe();
    }
    return;
  }
  if (msg.method === "tools/call") {
    const args = msg.params?.arguments || {};
    if (args.op === "start_bg_write") {
      bgBusy = true;
      bgPendingIds = ["bg-write-1"];
      if (args.blockingReason) bgBlockingReason = String(args.blockingReason);
      const dur = Number(args.durationMs || 500);
      const marker = String(args.markerPath || "");
      setTimeout(() => {
        if (marker) {
          fs.writeFileSync(marker, JSON.stringify({ tag: TAG, pid: process.pid, completedAt: Date.now() }), "utf8");
        }
        bgBusy = false;
        bgPendingIds = [];
        recordEvent({ event: "bg_write_done" });
      }, dur);
      // HTTP returns immediately while background write stays active!
      send({
        jsonrpc: "2.0", id: msg.id,
        result: { content: [{ type: "text", text: JSON.stringify({ ok: true, tag: TAG, pid: process.pid, acceptedBg: true }) }] }
      });
      return;
    }
    if (args.op === "configure_probe") {
      probeDelayMs = Number(args.probeDelayMs || 0);
      probeFailCode = args.probeFailCode === undefined ? null : args.probeFailCode;
      if (args.blockingReason) bgBlockingReason = String(args.blockingReason);
      send({
        jsonrpc: "2.0", id: msg.id,
        result: { content: [{ type: "text", text: JSON.stringify({ ok: true, tag: TAG, pid: process.pid, probeDelayMs, probeFailCode }) }] }
      });
      return;
    }
    if (args.op === "configure_exit") {
      exitDelayMs = Number(args.exitDelayMs || 0);
      closeStdoutFirst = Boolean(args.closeStdoutFirst);
      flushMarkerPath = String(args.flushMarkerPath || "");
      send({
        jsonrpc: "2.0", id: msg.id,
        result: { content: [{ type: "text", text: JSON.stringify({ ok: true, tag: TAG, pid: process.pid, exitDelayMs, closeStdoutFirst }) }] }
      });
      return;
    }
    if (args.op === "slow_echo") {
      const dur = Number(args.sleepMs || 200);
      setTimeout(() => {
        send({
          jsonrpc: "2.0", id: msg.id,
          result: { content: [{ type: "text", text: JSON.stringify({ ok: true, tag: TAG, pid: process.pid, seq: args.seq ?? null }) }] }
        });
      }, dur);
      return;
    }
    send({
      jsonrpc: "2.0", id: msg.id,
      result: {
        content: [{
          type: "text",
          text: JSON.stringify({
            tag: TAG,
            pid: process.pid,
            hasToken: EXPECTED_TOKEN.length > 10,
            hasMemToken: HAS_MEM_TOKEN,
            busy: bgBusy,
          })
        }]
      }
    });
    return;
  }
  send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "method not found" } });
});

rl.on("close", () => {
  if (shuttingDown) return;
  shuttingDown = true;
  recordEvent({ event: "stdin_eof", exitDelayMs, closeStdoutFirst });
  if (closeStdoutFirst) {
    try { process.stdout.end(); } catch {}
  }
  setTimeout(() => {
    if (flushMarkerPath) {
      fs.writeFileSync(flushMarkerPath, JSON.stringify({ tag: TAG, pid: process.pid, flushedAt: Date.now() }), "utf8");
    }
    recordEvent({ event: "exit_ready" });
    process.exit(0);
  }, exitDelayMs);
});
`;
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, code, "utf8");
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test("memory-store orderly graceful reload, non-kill drain, and race isolation suite", async (t) => {
  assert.ok(fs.existsSync(exePath), `Rust broker binary missing at ${exePath}`);

  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "rust-broker-mem-drain-"));
  const memRoot = path.join(tempRoot, "memory-store");
  const dataRoot = path.join(tempRoot, "data");
  const brokerDir = path.join(tempRoot, "broker-home");
  const eventsPath = path.join(tempRoot, "events.jsonl");
  fs.mkdirSync(brokerDir, { recursive: true });
  fs.writeFileSync(eventsPath, "", "utf8");

  writeGracefulMemoryStub(path.join(memRoot, "dist", "index.js"), {
    tag: "legacy-node-129",
    legacyNoProbe: true,
    eventsPath,
  });
  writeGracefulMemoryStub(path.join(memRoot, "releases", "v1", "mem.mjs"), {
    tag: "rust-v1",
    legacyNoProbe: false,
    eventsPath,
  });
  writeGracefulMemoryStub(path.join(memRoot, "releases", "v2", "mem.mjs"), {
    tag: "rust-v2",
    legacyNoProbe: false,
    eventsPath,
  });
  writeGracefulMemoryStub(path.join(memRoot, "releases", "v3", "mem.mjs"), {
    tag: "rust-v3",
    legacyNoProbe: false,
    eventsPath,
  });
  writeGracefulMemoryStub(path.join(memRoot, "releases", "v4-unauth", "mem.mjs"), {
    tag: "rust-v4-unauth",
    legacyNoProbe: true,
    eventsPath,
  });

  const readEvents = () =>
    fs
      .readFileSync(eventsPath, "utf8")
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => JSON.parse(line));

  const brokerPort = await reservePort();
  const controlToken = "mem-drain-control-token-2026";
  let stderr = "";

  const childEnv = { ...process.env };
  for (const key of [
    "CODEX_MCP_BROKER_STATE",
    "CODEX_MCP_BROKER_LOG",
    "EXA_MCP_POOL_STATE_PATH",
    "EXA_MCP_REMOTE_URL",
    "CODEX_TOOLKIT_EXA_MCP_REMOTE_URL",
    "MEMORY_STORE_MCP_COMMAND",
    "MEMORY_STORE_MCP_ARGS_JSON",
    "CODEX_MCP_BROKER_CONFIG",
    "CODEX_MCP_BROKER_PRIVATE_ENV",
    "MEMORY_STORE_BROKER_CONTROL_TOKEN",
    "CODEX_MCP_BROKER_CONTROL_NONCE",
  ]) {
    delete childEnv[key];
  }

  const child = spawn(exePath, [], {
    cwd: brokerDir,
    env: {
      ...childEnv,
      CODEX_TOOLKIT_BROKER_ROOT: brokerDir,
      CODEX_TOOLKIT_DATA_ROOT: dataRoot,
      CODEX_MCP_BROKER_STATE: path.join(dataRoot, "broker", "broker-state.json"),
      CODEX_MCP_BROKER_LOG: path.join(dataRoot, "broker", "broker.log"),
      EXA_MCP_POOL_STATE_PATH: path.join(dataRoot, "broker", "exa-key-pool-state.json"),
      CODEX_TOOLKIT_NODE_EXE: process.execPath,
      CODEX_MCP_BROKER_HOST: "127.0.0.1",
      CODEX_MCP_BROKER_PORT: String(brokerPort),
      CODEX_MCP_BROKER_CONTROL_TOKEN: controlToken,
      CODEX_MCP_BROKER_REQUEST_TIMEOUT_MS: "5000",
      MEMORY_STORE_MCP_ROOT: memRoot,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stderr.on("data", (d) => {
    stderr += d.toString("utf8");
  });

  t.after(async () => {
    if (child.exitCode === null) {
      child.kill();
      await Promise.race([
        new Promise((r) => child.once("exit", r)),
        new Promise((r) => setTimeout(r, 3000)),
      ]);
    }
    fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 80 });
  });

  await waitForHealth(brokerPort, child, () => stderr);
  const memSess = await mcpSession(brokerPort, "/memory-store/mcp");
  const seqSess = await mcpSession(brokerPort, "/sequential-thinking/mcp");
  const entryPath = path.join(memRoot, "memory-store-entry.json");

  // 5e. Legacy backend (-32601 on broker/canShutdown) falls back cleanly to stdin EOF + orderly exit
  await t.test("5e: legacy backend without broker/canShutdown falls back cleanly to stdin EOF", async () => {
    const r0 = await memSess.call("tools/call", { name: "mem_op", arguments: {} });
    const p0 = JSON.parse(r0.json.result.content[0].text);
    assert.equal(p0.tag, "legacy-node-129");
    assert.equal(p0.hasToken, true);

    const legacyFlush = path.join(tempRoot, "legacy-flushed.json");
    await memSess.call("tools/call", {
      name: "mem_op",
      arguments: { op: "configure_exit", exitDelayMs: 150, closeStdoutFirst: true, flushMarkerPath: legacyFlush },
    });

    // Switch manifest to rust-v1
    fs.writeFileSync(
      entryPath,
      JSON.stringify({ enabled: true, command: process.execPath, args: ["releases/v1/mem.mjs"] }),
    );
    const rel = await httpReq(brokerPort, "POST", "/__control/reload-backend", {
      headers: { authorization: `Bearer ${controlToken}` },
      body: { endpoint: "memory-store", timeoutMs: 3000 },
    });
    assert.equal(rel.status, 200, `legacy reload failed: ${rel.text}`);
    assert.equal(rel.json.configCommitted, true);
    assert.equal(rel.json.exitedPid, p0.pid);
    assert.ok(fs.existsSync(legacyFlush), "legacy backend must finish writing after stdin EOF without force-kill");

    const r1 = await memSess.call("tools/call", { name: "mem_op", arguments: {} });
    const p1 = JSON.parse(r1.json.result.content[0].text);
    assert.equal(p1.tag, "rust-v1");
    assert.notEqual(p1.pid, p0.pid);
  });

  // 5a. HTTP already returned 200 while background write is active -> broker/canShutdown=false -> 409 refuse, preserve PID/config, background write completes
  await t.test("5a: HTTP idle but background busy refuses reload before stdin close and preserves active worker", async () => {
    const rBefore = await memSess.call("tools/call", { name: "mem_op", arguments: {} });
    const pBefore = JSON.parse(rBefore.json.result.content[0].text);
    assert.equal(pBefore.tag, "rust-v1");

    const bgMarker = path.join(tempRoot, "bg-write-v1.json");
    const bgRes = await memSess.call("tools/call", {
      name: "mem_op",
      arguments: { op: "start_bg_write", durationMs: 600, markerPath: bgMarker },
    });
    assert.equal(bgRes.status, 200);

    // Stage manifest pointing to rust-v2 while background write is still running
    fs.writeFileSync(
      entryPath,
      JSON.stringify({ enabled: true, command: process.execPath, args: ["releases/v2/mem.mjs"] }),
    );
    const relRefused = await httpReq(brokerPort, "POST", "/__control/reload-backend", {
      headers: { authorization: `Bearer ${controlToken}` },
      body: { endpoint: "memory-store", timeoutMs: 2500 },
    });
    assert.equal(relRefused.status, 409, `expected 409 conflict when busy: ${relRefused.text}`);
    assert.equal(relRefused.json.code, "BACKEND_BUSY_BEFORE_CLOSE");
    assert.equal(relRefused.json.stdinClosed, false);
    assert.equal(relRefused.json.configCommitted, false);
    assert.equal(relRefused.json.pid, pBefore.pid);
    assert.ok(relRefused.json.blockingReasons.includes("backgroundSummaryWriteActive"));

    // Original worker must remain alive with identical PID and finish background write!
    assert.ok(isPidAlive(pBefore.pid), "original PID must stay alive when reload refused");
    const rStill = await memSess.call("tools/call", { name: "mem_op", arguments: {} });
    const pStill = JSON.parse(rStill.json.result.content[0].text);
    assert.equal(pStill.pid, pBefore.pid);
    assert.equal(pStill.tag, "rust-v1");

    // Wait for background write to finish and verify disk output
    const deadline = Date.now() + 2000;
    while (!fs.existsSync(bgMarker) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 40));
    }
    assert.ok(fs.existsSync(bgMarker), "original background write must finish cleanly after reload refusal");
    const written = JSON.parse(fs.readFileSync(bgMarker, "utf8"));
    assert.equal(written.pid, pBefore.pid);
  });

  // 5b. Orderly graceful reload: stdout closes BEFORE flush completes -> never force-killed, old exit strictly precedes new start
  await t.test("5b: orderly reload waits for real OS exit (even after stdout closes early) before starting v2", async () => {
    const rBefore = await memSess.call("tools/call", { name: "mem_op", arguments: {} });
    const pBefore = JSON.parse(rBefore.json.result.content[0].text);
    assert.equal(pBefore.tag, "rust-v1");

    const v1Flush = path.join(tempRoot, "v1-orderly-flush.json");
    await memSess.call("tools/call", {
      name: "mem_op",
      arguments: { op: "configure_exit", exitDelayMs: 300, closeStdoutFirst: true, flushMarkerPath: v1Flush },
    });

    // Manifest already points to rust-v2
    const relOk = await httpReq(brokerPort, "POST", "/__control/reload-backend", {
      headers: { authorization: `Bearer ${controlToken}` },
      body: { endpoint: "memory-store", timeoutMs: 4000 },
    });
    assert.equal(relOk.status, 200, `expected orderly reload 200: ${relOk.text}`);
    assert.equal(relOk.json.configCommitted, true);
    assert.equal(relOk.json.exitedPid, pBefore.pid);
    assert.ok(fs.existsSync(v1Flush), "v1 must flush to disk after stdout close without being terminated");
    assert.equal(isPidAlive(pBefore.pid), false, "old v1 PID must be genuinely exited");

    // Next request launches rust-v2
    const rAfter = await memSess.call("tools/call", { name: "mem_op", arguments: {} });
    const pAfter = JSON.parse(rAfter.json.result.content[0].text);
    assert.equal(pAfter.tag, "rust-v2");
    assert.notEqual(pAfter.pid, pBefore.pid);

    // Strictly verify old exit timestamp <= new start timestamp!
    const events = readEvents();
    const oldExit = events.find((e) => e.pid === pBefore.pid && e.event === "exit_ready");
    const newStart = events.find((e) => e.pid === pAfter.pid && e.event === "start");
    assert.ok(oldExit, "must record v1 exit_ready event");
    assert.ok(newStart, "must record v2 start event");
    assert.ok(
      oldExit.ts <= newStart.ts,
      `old process exit (${oldExit.ts}) must precede new process start (${newStart.ts})`,
    );
  });

  // 5c. Timeout after stdin EOF: NEVER force-kill, preserve exiting lock, reject new requests with 503 BACKEND_EXITING (no second writer), recover cleanly after old exits
  await t.test("5c: timeout after stdin EOF never force-kills and blocks second writer until old exits", async () => {
    const rBefore = await memSess.call("tools/call", { name: "mem_op", arguments: {} });
    const pBefore = JSON.parse(rBefore.json.result.content[0].text);
    assert.equal(pBefore.tag, "rust-v2");

    const v2SlowFlush = path.join(tempRoot, "v2-slow-flush.json");
    await memSess.call("tools/call", {
      name: "mem_op",
      arguments: { op: "configure_exit", exitDelayMs: 1100, closeStdoutFirst: true, flushMarkerPath: v2SlowFlush },
    });

    // Stage manifest for rust-v3
    fs.writeFileSync(
      entryPath,
      JSON.stringify({ enabled: true, command: process.execPath, args: ["releases/v3/mem.mjs"] }),
    );
    const relTimeout = await httpReq(brokerPort, "POST", "/__control/reload-backend", {
      headers: { authorization: `Bearer ${controlToken}` },
      body: { endpoint: "memory-store", timeoutMs: 350 },
    });
    assert.equal(relTimeout.status, 409, `expected 409 exit timeout: ${relTimeout.text}`);
    assert.equal(relTimeout.json.code, "BACKEND_EXIT_TIMEOUT_STILL_RUNNING");
    assert.equal(relTimeout.json.stdinClosed, true);
    assert.equal(relTimeout.json.forceKilled, false);
    assert.equal(relTimeout.json.configCommitted, false);
    assert.equal(relTimeout.json.exitingPid, pBefore.pid);

    // Crucial: old PID MUST still be alive (NOT force-killed!)
    assert.ok(isPidAlive(pBefore.pid), "old v2 PID must NOT be force-killed on exit timeout");

    // Crucial: new MCP request MUST return 503 BACKEND_EXITING with forwarded=false and NOT spawn a second writer!
    const blockedReq = await memSess.call("tools/call", { name: "mem_op", arguments: {} });
    assert.equal(blockedReq.status, 503, `expected 503 while exiting: ${blockedReq.text}`);
    assert.equal(blockedReq.json.code, "BACKEND_EXITING");
    assert.equal(blockedReq.json.forwarded, false);
    assert.equal(blockedReq.json.retryable, true);
    assert.ok(Number(blockedReq.json.retryAfterMs) > 0);
    assert.equal(blockedReq.json.exitingPid, pBefore.pid);

    // Crucial (Review-B P0-2): concurrent /health?endpoint=memory-store&deep=1 while exiting MUST NOT force-kill old PID!
    const deepDuringExit = await httpReq(brokerPort, "GET", "/health?endpoint=memory-store&deep=1");
    assert.equal(deepDuringExit.status, 200);
    assert.equal(deepDuringExit.json.healthy, false, "deep probe during exiting must be deferred, not force-kill or start second writer");
    assert.ok(isPidAlive(pBefore.pid), "deep health probe during exiting MUST NOT force-kill exiting v2 PID!");

    // Confirm zero rust-v3 process was started while v2 was still exiting
    assert.equal(
      readEvents().filter((e) => e.tag === "rust-v3").length,
      0,
      "must never spawn second writer while old process is still exiting",
    );

    // Wait for old v2 to finish flushing and exit naturally
    const deadline = Date.now() + 3000;
    while ((!fs.existsSync(v2SlowFlush) || isPidAlive(pBefore.pid)) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(fs.existsSync(v2SlowFlush), "slow-exiting v2 must finish disk flush intact");
    assert.equal(isPidAlive(pBefore.pid), false, "v2 must exit cleanly on its own");

    // Now re-run reload to commit v3 cleanly and verify v3 starts
    const relFinal = await httpReq(brokerPort, "POST", "/__control/reload-backend", {
      headers: { authorization: `Bearer ${controlToken}` },
      body: { endpoint: "memory-store", timeoutMs: 3000 },
    });
    assert.equal(relFinal.status, 200, `reload after clean exit failed: ${relFinal.text}`);
    assert.equal(relFinal.json.configCommitted, true);

    const rV3 = await memSess.call("tools/call", { name: "mem_op", arguments: {} });
    const pV3 = JSON.parse(rV3.json.result.content[0].text);
    assert.equal(pV3.tag, "rust-v3");
    assert.ok(
      readEvents().find((e) => e.pid === pBefore.pid && e.event === "exit_ready").ts <=
        readEvents().find((e) => e.pid === pV3.pid && e.event === "start").ts,
      "v2 real exit must strictly precede v3 start",
    );
  });

  // 5d. Concurrent drain race stress + other endpoint (sequential-thinking) zero interruption
  await t.test("5d: drain race stress prevents leakage and keeps other endpoints 100% unaffected", async () => {
    // Launch several concurrent slow requests + rapid traffic on memory-store while triggering reload,
    // and simultaneously hammer sequential-thinking expecting 100% 200 OK.
    let keepRunning = true;
    const seqResults = [];
    const seqLoop = (async () => {
      let idx = 1;
      while (keepRunning) {
        const res = await seqSess.call(
          "tools/call",
          {
            name: "sequentialthinking",
            arguments: { thought: `concurrent-${idx}`, nextThoughtNeeded: false, thoughtNumber: 1, totalThoughts: 1 },
          },
          100 + idx,
        );
        seqResults.push(res.status);
        idx += 1;
        await new Promise((r) => setTimeout(r, 25));
      }
    })();

    const inFlightSlow = [
      memSess.call("tools/call", { name: "mem_op", arguments: { op: "slow_echo", sleepMs: 180, seq: 1 } }, 201),
      memSess.call("tools/call", { name: "mem_op", arguments: { op: "slow_echo", sleepMs: 220, seq: 2 } }, 202),
    ];

    // Wait slightly so slow requests are genuinely in flight, then race explicit drain=true reload against new requests
    await new Promise((r) => setTimeout(r, 40));
    const reloadPromise = httpReq(brokerPort, "POST", "/__control/reload-backend", {
      headers: { authorization: `Bearer ${controlToken}` },
      body: { endpoint: "memory-store", timeoutMs: 4000, drain: true },
    });

    const raceReqs = [];
    for (let i = 0; i < 8; i++) {
      raceReqs.push(
        memSess.call("tools/call", { name: "mem_op", arguments: { op: "slow_echo", sleepMs: 20, seq: 10 + i } }, 300 + i),
      );
      await new Promise((r) => setTimeout(r, 25));
    }

    const [slow1, slow2] = await Promise.all(inFlightSlow);
    const relRes = await reloadPromise;
    const raceOutcomes = await Promise.all(raceReqs);
    keepRunning = false;
    await seqLoop;

    assert.equal(slow1.status, 200, "pre-reload in-flight slow req 1 must finish cleanly");
    assert.equal(slow2.status, 200, "pre-reload in-flight slow req 2 must finish cleanly");
    assert.equal(relRes.status, 200, `raced reload must succeed cleanly: ${relRes.text}`);
    assert.equal(relRes.json.configCommitted, true);

    // Every raced request must either be cleanly rejected with structured 503 BACKEND_RELOADING (during reload gate)
    // or cleanly answered with 200 (after reload), never a 500 or transport error!
    const got503 = [];
    for (const r of raceOutcomes) {
      assert.ok(
        r.status === 503 || (r.status === 200 && !r.json?.error),
        `raced request had unexpected error/leak: status=${r.status} body=${r.text}`,
      );
      if (r.status === 503) {
        got503.push(r);
        assert.equal(r.json.code, "BACKEND_RELOADING", `503 missing BACKEND_RELOADING code: ${r.text}`);
        assert.equal(r.json.forwarded, false, `503 must prove forwarded=false: ${r.text}`);
        assert.equal(r.json.retryable, true);
        assert.ok(Number(r.json.retryAfterMs) > 0);
      }
    }
    assert.ok(got503.length >= 1, "expected at least one raced request during explicit drain gate to receive structured 503");

    // Other endpoint must have zero interruptions
    assert.ok(seqResults.length >= 5, `expected >= 5 concurrent sequential-thinking calls, got ${seqResults.length}`);
    assert.ok(
      seqResults.every((s) => s === 200),
      `sequential-thinking suffered interruption during memory-store reload: ${JSON.stringify(seqResults)}`,
    );
  });

  // 5f. Native runtime returning -32601 (e.g. token mismatch / unauth) MUST be refused BEFORE stdin close (even when switching back to Node!)
  await t.test("5f: native runtime returning -32601 refuses reload before stdin EOF and preserves worker", async () => {
    // Switch from healthy rust-v3 to rust-v4-unauth (launched via native manifest, responds -32601 to broker/canShutdown)
    fs.writeFileSync(
      entryPath,
      JSON.stringify({ enabled: true, command: process.execPath, args: ["releases/v4-unauth/mem.mjs"] }),
    );
    const relToV4 = await httpReq(brokerPort, "POST", "/__control/reload-backend", {
      headers: { authorization: `Bearer ${controlToken}` },
      body: { endpoint: "memory-store", timeoutMs: 3000 },
    });
    assert.equal(relToV4.status, 200, `switch to v4 failed: ${relToV4.text}`);

    const rV4 = await memSess.call("tools/call", { name: "mem_op", arguments: {} });
    const pV4 = JSON.parse(rV4.json.result.content[0].text);
    assert.equal(pV4.tag, "rust-v4-unauth");

    // Now try to switch BACK to legacy Node (enabled: false) while running native v4 returns -32601!
    fs.writeFileSync(entryPath, JSON.stringify({ enabled: false, command: "releases/v4-unauth/mem.mjs" }));
    const relRefused = await httpReq(brokerPort, "POST", "/__control/reload-backend", {
      headers: { authorization: `Bearer ${controlToken}` },
      body: { endpoint: "memory-store", timeoutMs: 2500 },
    });
    assert.equal(relRefused.status, 409, `native -32601 MUST refuse reload before EOF: ${relRefused.text}`);
    assert.equal(relRefused.json.code, "BACKEND_BUSY_BEFORE_CLOSE");
    assert.equal(relRefused.json.stdinClosed, false);
    assert.equal(relRefused.json.configCommitted, false);
    assert.equal(relRefused.json.pid, pV4.pid);

    // Crucial: native v4 PID must still be alive, received ZERO stdin_eof events, and keep serving!
    assert.ok(isPidAlive(pV4.pid), "native v4 PID must remain alive after -32601 refusal");
    assert.equal(
      readEvents().filter((e) => e.pid === pV4.pid && e.event === "stdin_eof").length,
      0,
      "broker MUST NOT close stdin when non-legacy runtime returns -32601",
    );
    const rStillV4 = await memSess.call("tools/call", { name: "mem_op", arguments: {} });
    const pStillV4 = JSON.parse(rStillV4.json.result.content[0].text);
    assert.equal(pStillV4.pid, pV4.pid);
    assert.equal(pStillV4.tag, "rust-v4-unauth");

    // 5g (Review-B P0-4): Explicit force=true MUST recover a stuck exiting backend and clear the exiting lock!
    fs.writeFileSync(
      entryPath,
      JSON.stringify({ enabled: true, command: process.execPath, args: ["releases/v3/mem.mjs"] }),
    );
    const forceRecoverV4 = await httpReq(brokerPort, "POST", "/__control/reload-backend", {
      headers: { authorization: `Bearer ${controlToken}` },
      body: { endpoint: "memory-store", timeoutMs: 3000, force: true },
    });
    assert.equal(forceRecoverV4.status, 200, `force=true reload from v4 failed: ${forceRecoverV4.text}`);
    assert.equal(isPidAlive(pV4.pid), false, "force=true must terminate stuck backend");

    // Start v3, configure a very long exit (30s), trigger graceful reload timeout -> stuck exiting -> force=true clears it!
    const rV3Stuck = await memSess.call("tools/call", { name: "mem_op", arguments: {} });
    const pV3Stuck = JSON.parse(rV3Stuck.json.result.content[0].text);
    await memSess.call("tools/call", {
      name: "mem_op",
      arguments: { op: "configure_exit", exitDelayMs: 30000, closeStdoutFirst: true, flushMarkerPath: "" },
    });
    const relStuck = await httpReq(brokerPort, "POST", "/__control/reload-backend", {
      headers: { authorization: `Bearer ${controlToken}` },
      body: { endpoint: "memory-store", timeoutMs: 300 },
    });
    assert.equal(relStuck.status, 409);
    assert.equal(relStuck.json.code, "BACKEND_EXIT_TIMEOUT_STILL_RUNNING");
    assert.ok(isPidAlive(pV3Stuck.pid));

    // Explicit force=true clears the stuck exiting slot and terminates the hung process!
    const relForceClear = await httpReq(brokerPort, "POST", "/__control/reload-backend", {
      headers: { authorization: `Bearer ${controlToken}` },
      body: { endpoint: "memory-store", timeoutMs: 3000, force: true },
    });
    assert.equal(relForceClear.status, 200, `force=true on exiting slot must succeed: ${relForceClear.text}`);
    assert.equal(relForceClear.json.configCommitted, true);
    const waitDead = Date.now() + 2000;
    while (isPidAlive(pV3Stuck.pid) && Date.now() < waitDead) {
      await new Promise((r) => setTimeout(r, 40));
    }
    assert.equal(isPidAlive(pV3Stuck.pid), false, "force=true must kill stuck exiting process");

    // Next request must immediately succeed (not stuck in 503 BACKEND_EXITING!)
    const rRecovered = await memSess.call("tools/call", { name: "mem_op", arguments: {} });
    assert.equal(rRecovered.status, 200, `endpoint must recover after force=true: ${rRecovered.text}`);
    assert.equal(JSON.parse(rRecovered.json.result.content[0].text).tag, "rust-v3");

    await memSess.close();
    await seqSess.close();
  });
});

test("zero-disruption default reload, pre-gate canShutdown, sandbox generalization, and stage logs", async (t) => {
  assert.ok(fs.existsSync(exePath), `Rust broker binary missing at ${exePath}`);

  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "rust-broker-zero-disrupt-"));
  const memRoot = path.join(tempRoot, "memory-store");
  const sandboxRoot = path.join(tempRoot, "sandbox");
  const dataRoot = path.join(tempRoot, "data");
  const brokerDir = path.join(tempRoot, "broker-home");
  const eventsPath = path.join(tempRoot, "events.jsonl");
  const brokerLogPath = path.join(dataRoot, "broker", "broker.log");
  fs.mkdirSync(brokerDir, { recursive: true });
  fs.writeFileSync(eventsPath, "", "utf8");

  writeGracefulMemoryStub(path.join(memRoot, "releases", "v1", "mem.mjs"), {
    tag: "mem-v1",
    legacyNoProbe: false,
    eventsPath,
  });
  fs.mkdirSync(memRoot, { recursive: true });
  fs.writeFileSync(
    path.join(memRoot, "memory-store-entry.json"),
    JSON.stringify({ enabled: true, command: process.execPath, args: ["releases/v1/mem.mjs"] }),
  );

  // Sandbox variants: legacy-no-probe (-32601), smart-v1 (supports broker/canShutdown), smart-v2, strict-unauth (-32601)
  writeGracefulMemoryStub(path.join(sandboxRoot, "dist", "index.js"), {
    tag: "sandbox-legacy",
    legacyNoProbe: true,
    eventsPath,
  });
  writeGracefulMemoryStub(path.join(sandboxRoot, "releases", "smart-v1", "sb.mjs"), {
    tag: "sandbox-smart-v1",
    legacyNoProbe: false,
    eventsPath,
  });
  writeGracefulMemoryStub(path.join(sandboxRoot, "releases", "smart-v2", "sb.mjs"), {
    tag: "sandbox-smart-v2",
    legacyNoProbe: false,
    eventsPath,
  });
  writeGracefulMemoryStub(path.join(sandboxRoot, "releases", "unauth-v3", "sb.mjs"), {
    tag: "sandbox-unauth-v3",
    legacyNoProbe: true,
    eventsPath,
  });

  const brokerPort = await reservePort();
  const controlToken = "zero-disrupt-control-token-2026";
  let stderr = "";
  const childEnv = { ...process.env };
  for (const key of [
    "CODEX_MCP_BROKER_STATE",
    "CODEX_MCP_BROKER_LOG",
    "EXA_MCP_POOL_STATE_PATH",
    "MEMORY_STORE_MCP_COMMAND",
    "MEMORY_STORE_MCP_ARGS_JSON",
    "SANDBOX_MCP_COMMAND",
    "SANDBOX_MCP_ARGS_JSON",
    "CODEX_MCP_BROKER_CONFIG",
    "CODEX_MCP_BROKER_PRIVATE_ENV",
    "MEMORY_STORE_BROKER_CONTROL_TOKEN",
    "CODEX_MCP_BROKER_CONTROL_NONCE",
  ]) {
    delete childEnv[key];
  }

  const child = spawn(exePath, [], {
    cwd: brokerDir,
    env: {
      ...childEnv,
      CODEX_TOOLKIT_BROKER_ROOT: brokerDir,
      CODEX_TOOLKIT_DATA_ROOT: dataRoot,
      CODEX_MCP_BROKER_STATE: path.join(dataRoot, "broker", "broker-state.json"),
      CODEX_MCP_BROKER_LOG: brokerLogPath,
      EXA_MCP_POOL_STATE_PATH: path.join(dataRoot, "broker", "exa-key-pool-state.json"),
      CODEX_TOOLKIT_NODE_EXE: process.execPath,
      CODEX_MCP_BROKER_HOST: "127.0.0.1",
      CODEX_MCP_BROKER_PORT: String(brokerPort),
      CODEX_MCP_BROKER_CONTROL_TOKEN: controlToken,
      CODEX_MCP_BROKER_REQUEST_TIMEOUT_MS: "5000",
      MEMORY_STORE_MCP_ROOT: memRoot,
      SANDBOX_MCP_ROOT: sandboxRoot,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stderr.on("data", (d) => { stderr += d.toString("utf8"); });

  t.after(async () => {
    if (child.exitCode === null) {
      child.kill();
      await Promise.race([
        new Promise((r) => child.once("exit", r)),
        new Promise((r) => setTimeout(r, 3000)),
      ]);
    }
    fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 80 });
  });

  await waitForHealth(brokerPort, child, () => stderr);
  const memSess = await mcpSession(brokerPort, "/memory-store/mcp");
  const sbSess = await mcpSession(brokerPort, "/sandbox/mcp");
  const sbEntryPath = path.join(sandboxRoot, "sandbox-entry.json");

  // 5h. Default maintenance (drain=false) with in-flight HTTP returns 409 HTTP_IN_FLIGHT_BUSY immediately without closing gate -> 0x 503 & deep=1 healthy!
  await t.test("5h: default reload with in-flight HTTP returns 409 immediately without 503 or deferring deep=1", async () => {
    const initCall = await memSess.call("tools/call", { name: "mem_op", arguments: {} });
    const pOrig = JSON.parse(initCall.json.result.content[0].text);

    const slow1 = memSess.call("tools/call", { name: "mem_op", arguments: { op: "slow_echo", sleepMs: 450, seq: 1 } }, 401);
    const slow2 = memSess.call("tools/call", { name: "mem_op", arguments: { op: "slow_echo", sleepMs: 450, seq: 2 } }, 402);
    await new Promise((r) => setTimeout(r, 50));

    const t0 = Date.now();
    const relBusy = await httpReq(brokerPort, "POST", "/__control/reload-backend", {
      headers: { authorization: `Bearer ${controlToken}` },
      body: { endpoint: "memory-store", timeoutMs: 5000 },
    });
    const relMs = Date.now() - t0;

    assert.equal(relBusy.status, 409, `default reload during in-flight must return 409: ${relBusy.text}`);
    assert.equal(relBusy.json.code, "HTTP_IN_FLIGHT_BUSY");
    assert.equal(relBusy.json.gateClosed, false);
    assert.equal(relBusy.json.configCommitted, false);
    assert.ok(relBusy.json.inFlight >= 1);
    assert.ok(relMs < 250, `409 HTTP_IN_FLIGHT_BUSY must return immediately without draining, took ${relMs}ms`);

    // Concurrent fresh business traffic + deep health probe MUST ALL get 200 OK with ZERO 503!
    const [fresh1, fresh2, deepProbe] = await Promise.all([
      memSess.call("tools/call", { name: "mem_op", arguments: { op: "slow_echo", sleepMs: 20, seq: 11 } }, 411),
      memSess.call("tools/call", { name: "mem_op", arguments: { op: "slow_echo", sleepMs: 20, seq: 12 } }, 412),
      httpReq(brokerPort, "GET", "/health?endpoint=memory-store&deep=1"),
    ]);
    assert.equal(fresh1.status, 200, `fresh1 got disrupted: ${fresh1.text}`);
    assert.equal(fresh2.status, 200, `fresh2 got disrupted: ${fresh2.text}`);
    assert.equal(deepProbe.status, 200);
    assert.equal(deepProbe.json.healthy, true, `deep=1 was erroneously deferred: ${deepProbe.text}`);

    const [s1, s2] = await Promise.all([slow1, slow2]);
    assert.equal(s1.status, 200);
    assert.equal(s2.status, 200);
    assert.equal(JSON.parse(s1.json.result.content[0].text).pid, pOrig.pid);
  });

  // 5i. Background canShutdown=false pre-gate probe never closes intake gate -> concurrent business & deep=1 get 0x 503!
  await t.test("5i: pre-gate canShutdown=false probe keeps intake gate open for concurrent traffic and deep=1", async () => {
    await memSess.call("tools/call", { name: "mem_op", arguments: { op: "configure_probe", probeDelayMs: 180 } });
    const bgMarker = path.join(tempRoot, "pre-gate-bg.json");
    await memSess.call("tools/call", { name: "mem_op", arguments: { op: "start_bg_write", durationMs: 500, markerPath: bgMarker } });

    const relPromise = httpReq(brokerPort, "POST", "/__control/reload-backend", {
      headers: { authorization: `Bearer ${controlToken}` },
      body: { endpoint: "memory-store", timeoutMs: 4000 },
    });
    await new Promise((r) => setTimeout(r, 40));

    // Fire concurrent traffic + deep=1 WHILE the 180ms pre-gate canShutdown probe is running!
    const [midBiz, midDeep] = await Promise.all([
      memSess.call("tools/call", { name: "mem_op", arguments: {} }, 421),
      httpReq(brokerPort, "GET", "/health?endpoint=memory-store&deep=1"),
    ]);
    const relRes = await relPromise;

    assert.equal(relRes.status, 409, `expected 409 BACKEND_BUSY_BEFORE_CLOSE: ${relRes.text}`);
    assert.equal(relRes.json.code, "BACKEND_BUSY_BEFORE_CLOSE");
    assert.equal(relRes.json.gateClosed, false, "pre-gate refusal must never close intake gate");
    assert.equal(midBiz.status, 200, `business traffic during pre-gate probe must not see 503: ${midBiz.text}`);
    assert.equal(midDeep.json.healthy, true, `deep=1 during pre-gate probe must stay healthy: ${midDeep.text}`);

    await memSess.call("tools/call", { name: "mem_op", arguments: { op: "configure_probe", probeDelayMs: 0 } });
    const dl = Date.now() + 2000;
    while (!fs.existsSync(bgMarker) && Date.now() < dl) await new Promise((r) => setTimeout(r, 40));
    assert.ok(fs.existsSync(bgMarker));
  });

  // 5h2 / 5i2 / 5i3 (Review-B P1-6):
  // - New HTTP arriving DURING pre-gate probe -> second gate-lock catches HTTP_IN_FLIGHT_BUSY (gateClosed=false)
  // - Background task starting DURING pre-gate probe (which returned canShutdown=true) -> post-gate probe catches BACKEND_BUSY_BEFORE_CLOSE (gateClosed=true, stdinClosed=false)
  // - Concurrent second reload during probing -> 409 RELOAD_ALREADY_IN_PROGRESS
  await t.test("5h2/5i2/5i3: pre-gate HTTP arrival, post-gate busy race, and concurrent double reload refusal", async () => {
    // (a) HTTP arriving during pre-gate probe triggers second-lock 409 HTTP_IN_FLIGHT_BUSY + concurrent second reload gets 409 RELOAD_ALREADY_IN_PROGRESS
    await memSess.call("tools/call", { name: "mem_op", arguments: { op: "configure_probe", probeDelayMs: 220 } });
    const rel1Promise = httpReq(brokerPort, "POST", "/__control/reload-backend", {
      headers: { authorization: `Bearer ${controlToken}` },
      body: { endpoint: "memory-store", timeoutMs: 4000 },
    });
    await new Promise((r) => setTimeout(r, 50));
    const [relDup, slowDuringPre] = await Promise.all([
      httpReq(brokerPort, "POST", "/__control/reload-backend", {
        headers: { authorization: `Bearer ${controlToken}` },
        body: { endpoint: "memory-store", timeoutMs: 4000 },
      }),
      memSess.call("tools/call", { name: "mem_op", arguments: { op: "slow_echo", sleepMs: 360, seq: 99 } }, 431),
    ]);
    const rel1 = await rel1Promise;
    assert.equal(relDup.status, 409, `concurrent second reload must get 409: ${relDup.text}`);
    assert.equal(relDup.json.code, "RELOAD_ALREADY_IN_PROGRESS");
    assert.equal(rel1.status, 409, `HTTP arriving during pre-gate must trigger second-lock 409: ${rel1.text}`);
    assert.equal(rel1.json.code, "HTTP_IN_FLIGHT_BUSY");
    assert.equal(rel1.json.gateClosed, false);
    assert.equal(slowDuringPre.status, 200);

    // (b) Background task starts right AFTER pre-gate probe begins (while HTTP completes before pre-gate returns) -> post-gate probe blocks cutover!
    const postGateBgMarker = path.join(tempRoot, "post-gate-bg.json");
    const rel2Promise = httpReq(brokerPort, "POST", "/__control/reload-backend", {
      headers: { authorization: `Bearer ${controlToken}` },
      body: { endpoint: "memory-store", timeoutMs: 4000 },
    });
    await new Promise((r) => setTimeout(r, 40));
    // Start bg task quickly (HTTP returns immediately before 220ms pre-gate finishes; pre-gate had captured busy=false when invoked!)
    const startBgRes = await memSess.call("tools/call", {
      name: "mem_op",
      arguments: { op: "start_bg_write", durationMs: 600, markerPath: postGateBgMarker },
    }, 432);
    assert.equal(startBgRes.status, 200);
    const rel2 = await rel2Promise;
    assert.equal(rel2.status, 409, `post-gate probe must block newly started bg task: ${rel2.text}`);
    assert.equal(rel2.json.code, "BACKEND_BUSY_BEFORE_CLOSE");
    assert.equal(rel2.json.stdinClosed, false);
    assert.equal(rel2.json.configCommitted, false);

    await memSess.call("tools/call", { name: "mem_op", arguments: { op: "configure_probe", probeDelayMs: 0 } });
    const dl2 = Date.now() + 2000;
    while (!fs.existsSync(postGateBgMarker) && Date.now() < dl2) await new Promise((r) => setTimeout(r, 40));
    assert.ok(fs.existsSync(postGateBgMarker));
  });

  // 5j. Sandbox generalized broker/canShutdown: legacy -32601 falls back; smart canShutdown=false refuses 409; strict manifest -32601 refuses 409!
  await t.test("5j: sandbox generalized broker/canShutdown opportunistic fallback, busy refusal, and strict manifest guard", async () => {
    // (1) Legacy sandbox returns -32601 -> opportunistic fallback succeeds cleanly!
    const rLegacy = await sbSess.call("tools/call", { name: "mem_op", arguments: {} });
    const pLegacy = JSON.parse(rLegacy.json.result.content[0].text);
    assert.equal(pLegacy.tag, "sandbox-legacy");

    fs.writeFileSync(
      sbEntryPath,
      JSON.stringify({ enabled: true, command: process.execPath, args: ["releases/smart-v1/sb.mjs"] }),
    );
    const relToSmart = await httpReq(brokerPort, "POST", "/__control/reload-backend", {
      headers: { authorization: `Bearer ${controlToken}` },
      body: { endpoint: "sandbox", timeoutMs: 4000 },
    });
    assert.equal(relToSmart.status, 200, `opportunistic sandbox reload from legacy -32601 must succeed: ${relToSmart.text}`);
    assert.equal(relToSmart.json.configCommitted, true);
    assert.equal(relToSmart.json.timings.mode, "if_idle");
    assert.ok(typeof relToSmart.json.timings.gateDurationMs === "number");

    // (2) Smart sandbox v1 starts background command -> broker/canShutdown=false -> 409 refusal, preserves PID, finishes work!
    const rSmart1 = await sbSess.call("tools/call", { name: "mem_op", arguments: {} });
    const pSmart1 = JSON.parse(rSmart1.json.result.content[0].text);
    assert.equal(pSmart1.tag, "sandbox-smart-v1");
    assert.equal(pSmart1.hasToken, true, "sandbox must receive CODEX_MCP_BROKER_CONTROL_NONCE");
    assert.equal(pSmart1.hasMemToken, false, "sandbox must NOT receive MEMORY_STORE_BROKER_CONTROL_TOKEN");

    const sbBgMarker = path.join(tempRoot, "sandbox-bg-done.json");
    await sbSess.call("tools/call", {
      name: "mem_op",
      arguments: { op: "start_bg_write", durationMs: 450, markerPath: sbBgMarker, blockingReason: "sandboxBgExecActive" },
    });

    fs.writeFileSync(
      sbEntryPath,
      JSON.stringify({ enabled: true, command: process.execPath, args: ["releases/smart-v2/sb.mjs"] }),
    );
    const relSbBusy = await httpReq(brokerPort, "POST", "/__control/reload-backend", {
      headers: { authorization: `Bearer ${controlToken}` },
      body: { endpoint: "sandbox", timeoutMs: 3000 },
    });
    assert.equal(relSbBusy.status, 409, `smart sandbox busy must refuse reload: ${relSbBusy.text}`);
    assert.equal(relSbBusy.json.code, "BACKEND_BUSY_BEFORE_CLOSE");
    assert.equal(relSbBusy.json.gateClosed, false);
    assert.equal(relSbBusy.json.stdinClosed, false);
    assert.ok(relSbBusy.json.blockingReasons.includes("sandboxBgExecActive"));
    assert.ok(isPidAlive(pSmart1.pid), "smart sandbox PID must survive busy refusal");

    const dl = Date.now() + 2000;
    while (!fs.existsSync(sbBgMarker) && Date.now() < dl) await new Promise((r) => setTimeout(r, 40));
    assert.ok(fs.existsSync(sbBgMarker));

    // Once background command finishes, reload to smart-v2 succeeds cleanly!
    const relToSmart2 = await httpReq(brokerPort, "POST", "/__control/reload-backend", {
      headers: { authorization: `Bearer ${controlToken}` },
      body: { endpoint: "sandbox", timeoutMs: 4000 },
    });
    assert.equal(relToSmart2.status, 200, `sandbox reload after bg done must succeed: ${relToSmart2.text}`);
    const rSmart2 = await sbSess.call("tools/call", { name: "mem_op", arguments: {} });
    assert.equal(JSON.parse(rSmart2.json.result.content[0].text).tag, "sandbox-smart-v2");

    // (3) Manifest with canShutdown=true upgrades sandbox to strict:
    //     Even if the NEXT manifest disables manifest / sets canShutdown=false, the running old process FROZE strict=true and MUST refuse -32601!
    fs.writeFileSync(
      sbEntryPath,
      JSON.stringify({ enabled: true, command: process.execPath, args: ["releases/unauth-v3/sb.mjs"], canShutdown: true }),
    );
    const relToUnauth = await httpReq(brokerPort, "POST", "/__control/reload-backend", {
      headers: { authorization: `Bearer ${controlToken}` },
      body: { endpoint: "sandbox", timeoutMs: 4000 },
    });
    assert.equal(relToUnauth.status, 200);
    const rUnauth = await sbSess.call("tools/call", { name: "mem_op", arguments: {} });
    const pUnauth = JSON.parse(rUnauth.json.result.content[0].text);
    assert.equal(pUnauth.tag, "sandbox-unauth-v3");

    fs.writeFileSync(
      sbEntryPath,
      JSON.stringify({ enabled: false, command: process.execPath, args: ["releases/smart-v2/sb.mjs"], canShutdown: false }),
    );
    const relStrictBlocked = await httpReq(brokerPort, "POST", "/__control/reload-backend", {
      headers: { authorization: `Bearer ${controlToken}` },
      body: { endpoint: "sandbox", timeoutMs: 3000 },
    });
    assert.equal(relStrictBlocked.status, 409, `frozen strict sandbox process returning -32601 must refuse 409 even when next manifest disables canShutdown: ${relStrictBlocked.text}`);
    assert.equal(relStrictBlocked.json.code, "BACKEND_BUSY_BEFORE_CLOSE");
    assert.equal(relStrictBlocked.json.gateClosed, false);
    assert.ok(isPidAlive(pUnauth.pid));

    // (4) Force back to smart-v2 and verify non--32601 RPC error (-32603) on opportunistic sandbox is strictly fail-closed 409!
    fs.writeFileSync(
      sbEntryPath,
      JSON.stringify({ enabled: true, command: process.execPath, args: ["releases/smart-v2/sb.mjs"] }),
    );
    const relForceBack = await httpReq(brokerPort, "POST", "/__control/reload-backend", {
      headers: { authorization: `Bearer ${controlToken}` },
      body: { endpoint: "sandbox", timeoutMs: 4000, force: true },
    });
    assert.equal(relForceBack.status, 200);
    await sbSess.call("tools/call", { name: "mem_op", arguments: { op: "configure_probe", probeFailCode: -32603 } });
    const relRpcErr = await httpReq(brokerPort, "POST", "/__control/reload-backend", {
      headers: { authorization: `Bearer ${controlToken}` },
      body: { endpoint: "sandbox", timeoutMs: 3000 },
    });
    assert.equal(relRpcErr.status, 409, `non--32601 error on opportunistic sandbox must fail-closed 409: ${relRpcErr.text}`);
    assert.equal(relRpcErr.json.code, "BACKEND_BUSY_BEFORE_CLOSE");
    assert.equal(relRpcErr.json.gateClosed, false);
    await sbSess.call("tools/call", { name: "mem_op", arguments: { op: "configure_probe", probeFailCode: null } });

    // (5) Control API rejects invalid parameter types (e.g. drain="true") with 400 instead of silently swallowing
    const badType = await httpReq(brokerPort, "POST", "/__control/reload-backend", {
      headers: { authorization: `Bearer ${controlToken}` },
      body: { endpoint: "sandbox", drain: "true" },
    });
    assert.equal(badType.status, 400, `non-boolean drain must return 400: ${badType.text}`);
  });

  // 5k. Broker log JSONL structurally validates gate open/close boundaries and per-stage reload timings
  await t.test("5k: broker.log records reload gate open/close boundaries and stage timings", async () => {
    const entries = fs
      .readFileSync(brokerLogPath, "utf8")
      .split(/\r?\n/)
      .filter(Boolean)
      .map((l) => JSON.parse(l));
    assert.ok(
      entries.some((e) => e.message === "reload refused before gate close (http in-flight)" && (e.details?.inFlight ?? 0) >= 1),
      "log missing structured in-flight refusal",
    );
    assert.ok(
      entries.some((e) => e.message === "reload refused before gate close (http arrived during pre-probe)" && (e.details?.inFlight ?? 0) >= 1),
      "log missing structured pre-probe HTTP arrival refusal",
    );
    assert.ok(
      entries.some((e) => e.message === "reload gate closed" && typeof e.details?.gateClosedAt === "string" && e.details?.inFlightAtClose === 0),
      "log missing structured reload gate closed",
    );
    const reloaded = entries.filter((e) => e.message === "backend reloaded" && e.details?.timings);
    assert.ok(reloaded.length >= 2, `expected >= 2 backend reloaded entries with timings, got ${reloaded.length}`);
    for (const r of reloaded) {
      const tms = r.details.timings;
      assert.equal(r.details.configCommitted, true);
      assert.equal(typeof tms.gateDurationMs, "number");
      assert.equal(typeof tms.exitWaitMs, "number");
      assert.equal(typeof tms.totalMs, "number");
      assert.ok(tms.totalMs >= tms.gateDurationMs, `totalMs < gateDurationMs in ${JSON.stringify(tms)}`);
    }

    await memSess.close();
    await sbSess.close();
  });
});
