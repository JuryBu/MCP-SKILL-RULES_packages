import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const NAPCAT_ROOT = path.resolve(__dirname, "..", "..");
const INDEX_MJS = path.join(NAPCAT_ROOT, "src", "index.mjs");
const RUST_EXE = process.env.NAPCAT_RUST_EXE
  || path.join(os.tmpdir(), "rust-broker-target", "release", "napcat-mcp.exe");
const NODE_EXE = process.execPath;
const MCP_SDK_ROOT = process.env.MCP_SDK_ROOT
  || path.join(os.homedir(), ".gemini", "antigravity", "mcp-memory-store", "node_modules", "@modelcontextprotocol", "sdk", "dist", "esm");

function listChildPids(parentPid) {
  if (!parentPid) return [];
  const out = execFileSync(
    "powershell.exe",
    [
      "-NoProfile",
      "-Command",
      `@(Get-CimInstance Win32_Process -Filter "ParentProcessId=${parentPid}" | Select-Object ProcessId,Name) | ConvertTo-Json -Compress`,
    ],
    { encoding: "utf8", timeout: 10000, windowsHide: true },
  ).trim();
  if (!out) return [];
  const parsed = JSON.parse(out);
  const arr = Array.isArray(parsed) ? parsed : [parsed];
  return arr.filter((p) => p && p.ProcessId).map((p) => ({ pid: Number(p.ProcessId), name: String(p.Name || "") }));
}

function getProcessPrivateMiB(pid) {
  try {
    const out = execFileSync(
      "powershell.exe",
      [
        "-NoProfile",
        "-Command",
        `$p = Get-Process -Id ${pid} -ErrorAction Stop; [math]::Round($p.PrivateMemorySize64 / 1MB, 2)`,
      ],
      { encoding: "utf8", timeout: 10000, windowsHide: true },
    ).trim();
    return Number(out);
  } catch {
    return NaN;
  }
}

function isPidAlive(pid) {
  if (!pid || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e?.code === "EPERM";
  }
}

class McpClient {
  constructor(command, args, env, cwd = NAPCAT_ROOT) {
    this.proc = spawn(command, args, {
      cwd,
      env: { ...process.env, ...env },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    this.nextId = 1;
    this.pending = new Map();
    this.stderrLines = [];
    this.buf = "";
    this.proc.stdout.setEncoding("utf8");
    this.proc.stdout.on("data", (chunk) => {
      this.buf += chunk;
      let idx;
      while ((idx = this.buf.indexOf("\n")) >= 0) {
        const line = this.buf.slice(0, idx).trim();
        this.buf = this.buf.slice(idx + 1);
        if (!line) continue;
        try {
          const msg = JSON.parse(line);
          if (msg.id !== undefined && this.pending.has(msg.id)) {
            const { resolve, timer } = this.pending.get(msg.id);
            this.pending.delete(msg.id);
            clearTimeout(timer);
            resolve(msg);
          }
        } catch {}
      }
    });
    this.proc.stderr.setEncoding("utf8");
    this.proc.stderr.on("data", (d) => this.stderrLines.push(d));
    this.proc.on("exit", (code, sig) => {
      for (const [, { reject, timer }] of this.pending) {
        clearTimeout(timer);
        reject(new Error(`process exited early code=${code} sig=${sig} stderr=${this.stderrLines.join("")}`));
      }
      this.pending.clear();
    });
  }

  request(method, params = {}, timeoutMs = 15000) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`timeout waiting for ${method} (id=${id}); stderr=${this.stderrLines.join("")}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  }

  notify(method, params = {}) {
    this.proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
  }

  async init() {
    const res = await this.request("initialize", {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "contract-test", version: "1.0" },
    });
    this.notify("notifications/initialized");
    return res;
  }

  async callTool(name, args = {}, timeoutMs = 20000) {
    const res = await this.request("tools/call", { name, arguments: args }, timeoutMs);
    assert.ok(res.result, `expected result for ${name}, got: ${JSON.stringify(res)}`);
    const text = res.result.content?.[0]?.text;
    assert.equal(typeof text, "string", `expected text content for ${name}`);
    return {
      isError: Boolean(res.result.isError),
      payload: JSON.parse(text),
    };
  }

  async close() {
    if (this.proc.exitCode !== null) return;
    const t0 = Date.now();
    const waitExit = new Promise((resolve) => this.proc.once("exit", resolve));
    try { this.proc.stdin.end(); } catch {}
    await Promise.race([waitExit, new Promise((r) => setTimeout(r, 3000))]);
    if (this.proc.exitCode === null) {
      try { this.proc.kill("SIGKILL"); } catch {}
      await waitExit;
    }
    return Date.now() - t0;
  }
}

async function startMockOneBot(handler) {
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const action = req.url.replace(/^\/+/, "");
      let params = {};
      try { params = body ? JSON.parse(body) : {}; } catch {}
      const auth = req.headers.authorization || "";
      const out = handler(action, params, auth, req, res);
      if (out === undefined) return; // handler already wrote response
      res.writeHead(out.status ?? 200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(out.body));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address();
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise((r) => server.close(r)),
  };
}

function makeFixtureEnv(tmpDir, baseUrl, extra = {}) {
  const stateDir = path.join(tmpDir, "state");
  fs.mkdirSync(stateDir, { recursive: true });
  const bindingPath = path.join(tmpDir, "binding.json");
  const binding = {
    schemaVersion: 2,
    bindingName: "test-binding",
    expectedSelfId: "100000001",
    expectedNickname: "TestBot",
    groupId: "900000001",
    groupName: "TestGroup",
    expectedMemberCount: 4,
    controlPlane: {
      enabled: true,
      machineIngressEnabled: true,
      localMachine: "development",
      trustedPeerQq: "100000002",
      defaultTargetKey: "owner",
      targets: {
        owner: { type: "private", id: "700000001", name: "Owner" },
        members: { type: "group", id: "900000002", name: "Members", expectedMemberCount: 4 },
      },
    },
  };
  fs.writeFileSync(bindingPath, JSON.stringify(binding, null, 2));
  return {
    bindingPath,
    stateDir,
    env: {
      MCP_SDK_ROOT,
      NAPCAT_MCP_ROOT: NAPCAT_ROOT,
      CODEX_TOOLKIT_NAPCAT_DATA_ROOT: tmpDir,
      NAPCAT_MCP_BINDING_PATH: bindingPath,
      NAPCAT_MCP_STATE_PATH: path.join(stateDir, "dedupe.json"),
      NAPCAT_TASK_REGISTRY_PATH: path.join(stateDir, "task-registry.json"),
      NAPCAT_CONTROL_STATE_PATH: path.join(stateDir, "control-state.json"),
      NAPCAT_TASK_ROUTER_RUNTIME_PATH: path.join(stateDir, "task-router-runtime.json"),
      NAPCAT_TASK_ROUTER_LOCK_PATH: path.join(stateDir, "task-router.lock"),
      NAPCAT_TASK_ROUTER_STOP_PATH: path.join(stateDir, "task-router.stop"),
      NAPCAT_TASK_ROUTER_LOG_PATH: path.join(stateDir, "task-router.jsonl"),
      NAPCAT_TASK_ROUTER_AUTOSTART: "0",
      NAPCAT_HTTP_URL: baseUrl,
      NAPCAT_ACCESS_TOKEN: "test-secret-token",
      NAPCAT_RELAY_TRUSTED_CORE_ENTRYPOINT: "0",
      NAPCAT_MCP_NODE_EXE: NODE_EXE,
      NAPCAT_MCP_COLD_IDLE_MS: "800",
      ...extra,
    },
  };
}

test("T1: initialize, 37 tools exact parity with Node, 0 cold Node, Priv < 12 MiB", async () => {
  assert.ok(fs.existsSync(RUST_EXE), `missing Rust exe: ${RUST_EXE}`);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "napcat-mcp-t1-"));
  try {
    const { env } = makeFixtureEnv(tmpDir, "http://127.0.0.1:1");
    const nodeClient = new McpClient(NODE_EXE, [INDEX_MJS], env);
    const rustClient = new McpClient(RUST_EXE, [], env);
    try {
      const [nInit, rInit] = await Promise.all([nodeClient.init(), rustClient.init()]);
      assert.deepEqual(rInit.result, nInit.result);

      const [nTools, rTools] = await Promise.all([
        nodeClient.request("tools/list"),
        rustClient.request("tools/list"),
      ]);
      assert.equal(rTools.result.tools.length, 37);
      assert.deepEqual(rTools.result.tools, nTools.result.tools);

      const [nRes, rRes] = await Promise.all([
        nodeClient.request("resources/list"),
        rustClient.request("resources/list"),
      ]);
      assert.deepEqual(rRes.result, nRes.result);

      const [nTpl, rTpl] = await Promise.all([
        nodeClient.request("resources/templates/list"),
        rustClient.request("resources/templates/list"),
      ]);
      assert.deepEqual(rTpl.result, nTpl.result);

      const rRead = await rustClient.request("resources/read", { uri: "file:///x" });
      assert.ok(rRead.error, "resources/read must return JSON-RPC error");

      // Unknown tool returns UNKNOWN_TOOL natively without waking cold Node
      const [nUnk, rUnk] = await Promise.all([
        nodeClient.callTool("napcat_nonexistent_tool", {}),
        rustClient.callTool("napcat_nonexistent_tool", {}),
      ]);
      assert.deepEqual(rUnk, nUnk, "UNKNOWN_TOOL diff");

      // Zero child node spawned
      const children = listChildPids(rustClient.proc.pid).filter((c) => /node/i.test(c.name));
      assert.equal(children.length, 0, `expected 0 child node, got ${JSON.stringify(children)}`);

      const privMiB = getProcessPrivateMiB(rustClient.proc.pid);
      console.log(`[T1] Rust napcat-mcp.exe idle Priv = ${privMiB} MiB`);
      assert.ok(Number.isFinite(privMiB) && privMiB < 12, `expected Priv < 12 MiB, got ${privMiB}`);
    } finally {
      await Promise.all([nodeClient.close(), rustClient.close()]);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("T2 & T3: napcat_status (online/offline/manualLogin) and napcat_group_file_status parity + 0 Node", async () => {
  let mode = "online";
  const mock = await startMockOneBot((action, params, auth) => {
    if (auth !== "Bearer test-secret-token") {
      return { status: 401, body: { status: "failed", retcode: 1403 } };
    }
    if (action === "get_status") {
      if (mode === "offline") return { body: { status: "ok", retcode: 0, data: { online: false, good: false } } };
      return { body: { status: "ok", retcode: 0, data: { online: true, good: true } } };
    }
    if (action === "get_login_info") {
      return { body: { status: "ok", retcode: 0, data: { user_id: 100000001, nickname: "TestBot" } } };
    }
    if (action === "get_group_info") {
      if (String(params.group_id) === "900000002") {
        return { body: { status: "ok", retcode: 0, data: { group_id: 900000002, group_name: "Members", member_count: 4 } } };
      }
      return { body: { status: "ok", retcode: 0, data: { group_id: 900000001, group_name: "TestGroup", member_count: 4 } } };
    }
    if (action === "get_friend_list") {
      return { body: { status: "ok", retcode: 0, data: [{ user_id: 700000001, nickname: "Owner" }] } };
    }
    if (action === "get_group_file_system_info") {
      return { body: { status: "ok", retcode: 0, data: { file_count: 12, limit_count: 1500, used_space: 4096, total_space: 1048576 } } };
    }
    if (action === "get_group_root_files") {
      return {
        body: {
          status: "ok",
          retcode: 0,
          data: {
            files: [{ file_id: "/abc", file_name: "demo.txt", file_size: 123, busid: 102, upload_time: 1700000000, uploader: 700000001, uploader_name: "Owner" }],
            folders: [],
          },
        },
      };
    }
    return { status: 404, body: { status: "failed", retcode: 1404 } };
  });

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "napcat-mcp-t2-"));
  try {
    const { env, stateDir } = makeFixtureEnv(tmpDir, mock.baseUrl);
    const nodeClient = new McpClient(NODE_EXE, [INDEX_MJS], env);
    const rustClient = new McpClient(RUST_EXE, [], env);
    try {
      await Promise.all([nodeClient.init(), rustClient.init()]);

      // Online status parity (with and without group)
      for (const arg of [{}, { include_group: false }]) {
        const [n, r] = await Promise.all([
          nodeClient.callTool("napcat_status", arg),
          rustClient.callTool("napcat_status", arg),
        ]);
        assert.deepEqual(r, n, `napcat_status diff for ${JSON.stringify(arg)}`);
      }

      // Offline + fresh supervisor-runtime.json manualLoginRequired parity
      mode = "offline";
      fs.writeFileSync(
        path.join(stateDir, "supervisor-runtime.json"),
        JSON.stringify({
          state: "running",
          updatedAt: new Date().toISOString(),
          login: { blocked: true, blockedReason: { code: "NAPCAT_MANUAL_LOGIN_REQUIRED" } },
          autoOfflineRecovery: { needsManual: true, manualAfterVerifiedStopAt: Date.now() - 1000 },
        }),
      );
      {
        const [n, r] = await Promise.all([
          nodeClient.callTool("napcat_status", { include_group: false }),
          rustClient.callTool("napcat_status", { include_group: false }),
        ]);
        assert.deepEqual(r, n, "offline manualLogin status diff");
        assert.equal(r.payload.manualLoginRequired, true);
        assert.ok(r.payload.cloudRelayHint, "expected cloudRelayHint when offline");
      }

      // Group file status parity (fixed group, configured group, private error)
      mode = "online";
      for (const arg of [{}, { target_key: "members", file_count: 50 }, { target_key: "owner" }]) {
        const [n, r] = await Promise.all([
          nodeClient.callTool("napcat_group_file_status", arg),
          rustClient.callTool("napcat_group_file_status", arg),
        ]);
        assert.deepEqual(r, n, `napcat_group_file_status diff for ${JSON.stringify(arg)}`);
      }

      // Still 0 cold Node
      const children = listChildPids(rustClient.proc.pid).filter((c) => /node/i.test(c.name));
      assert.equal(children.length, 0);
    } finally {
      await Promise.all([nodeClient.close(), rustClient.close()]);
    }
  } finally {
    await mock.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("T4 & T5: owner_events, owner_window_events, delivery_status, task_list/status/router_status parity + 0 Node", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "napcat-mcp-t4-"));
  try {
    const { env, stateDir } = makeFixtureEnv(tmpDir, "http://127.0.0.1:1");
    const ev1 = "a".repeat(64);
    const ev2 = "b".repeat(64);
    const wev1 = "c".repeat(64);
    const wev2 = "d".repeat(64);
    const fp1 = "e".repeat(64);
    const winBinding = {
      generation: 1,
      owner_key: JSON.stringify(["development", "antigravity", "desktop", "conv-1"]),
      target: {
        machine_id: "development",
        host: "antigravity",
        surface: "desktop",
        conversation_id: "conv-1",
        binding_id: "bind-1",
        binding_generation: 1,
      },
    };
    const controlState = {
      schemaVersion: 6,
      businessReceiptBootstrapAt: "2026-12-08T00:00:00.000Z",
      deliveries: {
        "deliv-1": {
          deliveryId: "deliv-1",
          taskId: "t1",
          sourceMachine: "development",
          targetMachine: "training",
          messageSeq: 1,
          status: "pending",
          sentAt: "2026-12-08T00:00:00.000Z",
          machineReceivedAt: null,
          conversationReceivedAt: null,
          machineIncidentAlertedAt: null,
          machineIncidentResolvedAt: null,
          conversationIncidentAlertedAt: null,
          conversationIncidentResolvedAt: null,
        },
      },
      connectionRequests: {},
      ownerAlertMessages: {
        "90001": {
          messageId: "90001",
          routeKey: "route-quote",
          targetKey: "owner",
          conversationId: "conv-quote",
          sentAt: "2026-12-08T00:00:00.000Z",
          ownerEventGeneration: 2,
          ownerEventStartSequence: 0,
        },
      },
      ownerRoutes: {
        "route-quote": {
          routeKey: "route-quote",
          conversationId: "conv-quote",
          taskId: null,
          targetKey: "owner",
          status: "open",
          openedAt: "2026-12-08T00:00:00.000Z",
          closedAt: null,
          lastInboundMessageSeq: 10,
          baselineMessageKeys: [],
          baselineInitialized: true,
          bufferedOwnerMessages: [],
          ownerEventGeneration: 2,
          ownerReplyEventCounter: 2,
          ownerReplyEvictedThrough: 0,
          ownerReplyEvents: [
            { event_id: ev1, sequence: 1, quoted_message_id: "90001", message_id: "90002", message_seq: 11, sender_id: "700000001", text: "first reply" },
            { event_id: ev2, sequence: 2, quoted_message_id: "90001", message_id: "90003", message_seq: 12, sender_id: "700000001", text: "second reply" },
          ],
        },
        "route-win": {
          routeKey: "route-win",
          conversationId: "conv-1",
          taskId: null,
          targetKey: "owner",
          status: "open",
          openedAt: "2026-12-08T00:00:00.000Z",
          closedAt: null,
          lastInboundMessageSeq: 20,
          baselineMessageKeys: ["k0"],
          baselineInitialized: true,
          bufferedOwnerMessages: [],
          replyDelivery: "events_only",
          windowCapture: true,
          windowRouteGeneration: 3,
          windowBinding: winBinding,
          windowTarget: { type: "private", id: "700000001" },
          windowSelfId: "100000001",
          windowOwnerSenderAllowlist: ["700000001"],
          ownerWindowEventCounter: 2,
          ownerWindowEvictedThrough: 0,
          ownerWindowEvents: [
            {
              event_id: wev1, sequence: 1, route_key: "route-win", conversation_id: "conv-1", target_key: "owner",
              route_generation: 3, window_binding: winBinding,
              window: { channel: "qq", type: "private", id: "700000001", self_id: "100000001" },
              owner_sender_allowlist: ["700000001"], message_id: "80001", message_seq: 21, sender_id: "700000001", text: "hello win 1",
            },
            {
              event_id: wev2, sequence: 2, route_key: "route-win", conversation_id: "conv-1", target_key: "owner",
              route_generation: 3, window_binding: winBinding,
              window: { channel: "qq", type: "private", id: "700000001", self_id: "100000001" },
              owner_sender_allowlist: ["700000001"], message_id: "80002", message_seq: 22, sender_id: "700000001", text: "hello win 2",
            },
          ],
          windowSeenMessageKeys: ["seen1"],
          windowRegistrationReceipts: [
            { dedupe_key: "reg-1", fingerprint: fp1, expected_generation: 2, applied_generation: 3 },
          ],
        },
      },
      seenControlMessages: [],
    };
    fs.writeFileSync(path.join(stateDir, "control-state.json"), JSON.stringify(controlState, null, 2));

    const taskRegistry = {
      schemaVersion: 3,
      tasks: {
        "task-b": {
          taskId: "task-b", conversationId: "c-b", localRole: "development", sourceMachine: "development", targetMachine: "training",
          trustedPeerQq: "100000002", generation: 1, status: "open", lastSeenSeq: 5, lastAckedSeq: 3,
          lastSeenAt: "2026-12-08T01:00:00.000Z", lastAckedAt: "2026-12-08T00:30:00.000Z",
          wakeCooldownMs: 60000, wakePending: true, wakeSentAt: "2026-12-08T01:00:05.000Z",
          wakeMessageSeq: 5, wakeMessageAt: "2026-12-08T01:00:00.000Z", activeWakeId: "w-1",
          wakePromptSha256: "f".repeat(64), lastWakeAt: "2026-12-08T01:00:05.000Z", ledgerInitialized: true,
          messageLedger: [
            { messageSeq: 4, messageAt: "2026-12-08T00:50:00.000Z", status: "acked", lastRemindedAt: null, replyRequired: false, expectedReply: null, replyDeadlineAt: null, nextCheckAt: null },
            { messageSeq: 5, messageAt: "2026-12-08T01:00:00.000Z", status: "pending", lastRemindedAt: null, replyRequired: true, expectedReply: "DONE", replyDeadlineAt: "2026-12-08T02:00:00.000Z", nextCheckAt: null },
          ],
          wakeBatches: [
            {
              wakeId: "w-1",
              messageSeqs: [4, 5],
              messageTimes: ["2026-12-08T00:50:00.000Z", "2026-12-08T01:00:00.000Z"],
              boundaryMessageSeq: 5,
              boundaryMessageAt: "2026-12-08T01:00:00.000Z",
              leaseStartedAt: "2026-12-08T01:00:04.000Z",
              sentAt: "2026-12-08T01:00:05.000Z",
              promptSha256: "f".repeat(64),
              status: "sent",
              acknowledgedSeqs: [4],
              supersededMessageSeqs: [],
              legacy: false,
            },
          ],
          createdAt: "2026-12-08T00:00:00.000Z", updatedAt: "2026-12-08T01:00:05.000Z",
        },
        "task-a": {
          taskId: "task-a", conversationId: "c-a", localRole: "development", sourceMachine: "development", targetMachine: "training",
          trustedPeerQq: "100000002", generation: 2, status: "closed", lastSeenSeq: 2, lastAckedSeq: 2,
          lastSeenAt: null, lastAckedAt: null, wakeCooldownMs: 60000, wakePending: false, wakeSentAt: null,
          wakeMessageSeq: null, wakeMessageAt: null, activeWakeId: null, wakePromptSha256: null, lastWakeAt: null,
          ledgerInitialized: true, messageLedger: [], wakeBatches: [],
          createdAt: "2026-12-08T00:00:00.000Z", updatedAt: "2026-12-08T00:10:00.000Z",
        },
      },
    };
    fs.writeFileSync(path.join(stateDir, "task-registry.json"), JSON.stringify(taskRegistry, null, 2));

    // Write live task-router lock + runtime pointing to our own live PID
    const startedAt = "2026-12-08T01:00:00.000Z";
    fs.writeFileSync(path.join(stateDir, "task-router-runtime.json"), JSON.stringify({ pid: process.pid, startedAt, state: "running" }));
    fs.writeFileSync(path.join(stateDir, "task-router.lock"), JSON.stringify({ pid: process.pid, startedAt, token: "tok1" }));

    const nodeClient = new McpClient(NODE_EXE, [INDEX_MJS], env);
    const rustClient = new McpClient(RUST_EXE, [], env);
    try {
      await Promise.all([nodeClient.init(), rustClient.init()]);

      // Delivery status
      for (const arg of [{}, { delivery_id: "deliv-1" }, { delivery_id: "missing" }]) {
        const [n, r] = await Promise.all([
          nodeClient.callTool("napcat_delivery_status", arg),
          rustClient.callTool("napcat_delivery_status", arg),
        ]);
        assert.deepEqual(r, n, `delivery_status diff ${JSON.stringify(arg)}`);
      }

      // Owner reply events pagination + generation mismatch
      const [nEv1, rEv1] = await Promise.all([
        nodeClient.callTool("napcat_owner_events_read", {
          route_key: "route-quote", conversation_id: "conv-quote", original_qq_message_id: "90001", expected_route_generation: 2, limit: 1,
        }),
        rustClient.callTool("napcat_owner_events_read", {
          route_key: "route-quote", conversation_id: "conv-quote", original_qq_message_id: "90001", expected_route_generation: 2, limit: 1,
        }),
      ]);
      assert.deepEqual(rEv1, nEv1, "owner_events page 1 diff");
      assert.equal(rEv1.payload.partial, true);
      assert.ok(rEv1.payload.next_cursor);

      // Page 2 using Rust cursor against BOTH Node and Rust!
      const [nEv2, rEv2] = await Promise.all([
        nodeClient.callTool("napcat_owner_events_read", {
          route_key: "route-quote", conversation_id: "conv-quote", original_qq_message_id: "90001", expected_route_generation: 2, cursor: rEv1.payload.next_cursor, limit: 5,
        }),
        rustClient.callTool("napcat_owner_events_read", {
          route_key: "route-quote", conversation_id: "conv-quote", original_qq_message_id: "90001", expected_route_generation: 2, cursor: rEv1.payload.next_cursor, limit: 5,
        }),
      ]);
      assert.deepEqual(rEv2, nEv2, "owner_events page 2 diff");
      assert.equal(rEv2.payload.partial, false);

      // Generation mismatch error parity
      const [nGenErr, rGenErr] = await Promise.all([
        nodeClient.callTool("napcat_owner_events_read", {
          route_key: "route-quote", conversation_id: "conv-quote", original_qq_message_id: "90001", expected_route_generation: 99,
        }),
        rustClient.callTool("napcat_owner_events_read", {
          route_key: "route-quote", conversation_id: "conv-quote", original_qq_message_id: "90001", expected_route_generation: 99,
        }),
      ]);
      assert.deepEqual(rGenErr, nGenErr, "owner_events generation mismatch diff");

      // Owner window route get & events pagination
      for (const arg of [
        { route_key: "route-win", conversation_id: "conv-1" },
        { route_key: "route-win", conversation_id: "conv-1", dedupe_key: "reg-1" },
        { route_key: "route-win", conversation_id: "conv-1", dedupe_key: "none" },
      ]) {
        const [n, r] = await Promise.all([
          nodeClient.callTool("napcat_owner_window_route_get", arg),
          rustClient.callTool("napcat_owner_window_route_get", arg),
        ]);
        assert.deepEqual(r, n, `owner_window_route_get diff ${JSON.stringify(arg)}`);
      }

      const [nW1, rW1] = await Promise.all([
        nodeClient.callTool("napcat_owner_window_events_read", {
          route_key: "route-win", conversation_id: "conv-1", expected_route_generation: 3, limit: 1,
        }),
        rustClient.callTool("napcat_owner_window_events_read", {
          route_key: "route-win", conversation_id: "conv-1", expected_route_generation: 3, limit: 1,
        }),
      ]);
      assert.deepEqual(rW1, nW1, "owner_window_events page 1 diff");
      assert.equal(rW1.payload.partial, true);

      const [nW2, rW2] = await Promise.all([
        nodeClient.callTool("napcat_owner_window_events_read", {
          route_key: "route-win", conversation_id: "conv-1", expected_route_generation: 3, cursor: rW1.payload.next_cursor, limit: 10,
        }),
        rustClient.callTool("napcat_owner_window_events_read", {
          route_key: "route-win", conversation_id: "conv-1", expected_route_generation: 3, cursor: rW1.payload.next_cursor, limit: 10,
        }),
      ]);
      assert.deepEqual(rW2, nW2, "owner_window_events page 2 diff");
      assert.equal(rW2.payload.partial, false);

      // Empty page 3 preserves cursor
      const [nW3, rW3] = await Promise.all([
        nodeClient.callTool("napcat_owner_window_events_read", {
          route_key: "route-win", conversation_id: "conv-1", expected_route_generation: 3, cursor: rW2.payload.next_cursor, limit: 10,
        }),
        rustClient.callTool("napcat_owner_window_events_read", {
          route_key: "route-win", conversation_id: "conv-1", expected_route_generation: 3, cursor: rW2.payload.next_cursor, limit: 10,
        }),
      ]);
      assert.deepEqual(rW3, nW3, "owner_window_events page 3 diff");
      assert.equal(rW3.payload.next_cursor, rW2.payload.next_cursor);

      // Task list / status / router status parity
      for (const [tool, arg] of [
        ["napcat_task_list", {}],
        ["napcat_task_list", { status: "open" }],
        ["napcat_task_status", { task_id: "task-b" }],
        ["napcat_task_status", { task_id: "nonexistent" }],
        ["napcat_task_router_status", {}],
      ]) {
        const [n, r] = await Promise.all([
          nodeClient.callTool(tool, arg),
          rustClient.callTool(tool, arg),
        ]);
        assert.deepEqual(r, n, `${tool} diff ${JSON.stringify(arg)}`);
      }
      assert.equal((await rustClient.callTool("napcat_task_router_status", {})).payload.router.alive, true);

      // Still 0 cold Node!
      const children = listChildPids(rustClient.proc.pid).filter((c) => /node/i.test(c.name));
      assert.equal(children.length, 0, `unexpected cold node spawned; stderr=${rustClient.stderrLines.join("")}`);

      // T4b: malformed control-state.json falls back cleanly to exact INVALID_STATE parity
      fs.writeFileSync(
        path.join(stateDir, "control-state.json"),
        JSON.stringify({
          schemaVersion: 6,
          businessReceiptBootstrapAt: null,
          deliveries: { "bad-1": { deliveryId: "bad-1", taskId: "t1", status: "sent" } },
          connectionRequests: {},
          ownerRoutes: {},
          ownerAlertMessages: {},
          seenControlMessages: [],
        }),
      );
      const [nBad, rBad] = await Promise.all([
        nodeClient.callTool("napcat_delivery_status", {}),
        rustClient.callTool("napcat_delivery_status", {}),
      ]);
      assert.deepEqual(rBad, nBad, "malformed control-state INVALID_STATE diff");
    } finally {
      await Promise.all([nodeClient.close(), rustClient.close()]);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("T6 & T7: on-demand cold Node bridge launches for preview_text, idle-exits to 0 Node, and fallback handles legacy schemaVersion", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "napcat-mcp-t7-"));
  try {
    const { env, stateDir } = makeFixtureEnv(tmpDir, "http://127.0.0.1:1", {
      NAPCAT_MCP_COLD_IDLE_MS: "800",
    });
    // Write a legacy v2 task-registry.json to test auto-fallback to cold Node
    fs.writeFileSync(path.join(stateDir, "task-registry.json"), JSON.stringify({
      schemaVersion: 2,
      tasks: {},
    }));

    const rustClient = new McpClient(RUST_EXE, [], env);
    try {
      await rustClient.init();
      assert.equal(listChildPids(rustClient.proc.pid).filter((c) => /node/i.test(c.name)).length, 0);

      // Trigger cold bridge via napcat_preview_text
      const prev = await rustClient.callTool("napcat_preview_text", {
        text: "hello cold bridge",
        dedupe_key: "dk-1",
      });
      assert.equal(prev.isError, false);
      assert.equal(prev.payload.ok, true);
      assert.equal(prev.payload.dedupeKey, "dk-1");

      // Legacy v2 task-registry fallback succeeds via cold bridge
      const tList = await rustClient.callTool("napcat_task_list", {});
      assert.equal(tList.isError, false);
      assert.deepEqual(tList.payload.tasks, []);

      // Cold node should be alive right now
      const activeNodes = listChildPids(rustClient.proc.pid).filter((c) => /node/i.test(c.name));
      assert.equal(activeNodes.length, 1, "expected 1 active cold node right after cold call");

      // Wait for idle reaper (800ms idle + check interval) -> must drop back to 0 Node
      await new Promise((r) => setTimeout(r, 2200));
      const afterIdleNodes = listChildPids(rustClient.proc.pid).filter((c) => /node/i.test(c.name));
      assert.equal(afterIdleNodes.length, 0, `expected 0 node after idle, still found: ${JSON.stringify(afterIdleNodes)}`);
    } finally {
      await rustClient.close();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("T8, T9, T10: detached daemon survives cold exit & outer EOF; cold crash self-heals; EOF fast-exits with 0 orphans", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "napcat-mcp-t8-"));
  let detachedPid = 0;
  try {
    const stubIndex = path.join(tmpDir, "stub-cold-index.mjs");
    fs.writeFileSync(
      stubIndex,
      `
import readline from "node:readline";
import { spawn } from "node:child_process";

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0", id: msg.id,
      result: { protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "stub", version: "1" } }
    }) + "\\n");
    return;
  }
  if (msg.method === "tools/call") {
    const name = msg.params?.name;
    if (name === "napcat_discover_target") {
      // Spawn a detached long-lived process (simulating task-router-runner.mjs)
      const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], {
        detached: true, windowsHide: true, stdio: "ignore"
      });
      child.unref();
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0", id: msg.id,
        result: { content: [{ type: "text", text: JSON.stringify({ ok: true, spawnedDetachedPid: child.pid, coldPid: process.pid }) }] }
      }) + "\\n");
      return;
    }
    if (name === "napcat_preview_text") {
      // Simulate sudden crash
      process.exit(42);
    }
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0", id: msg.id,
      result: { content: [{ type: "text", text: JSON.stringify({ ok: true, coldPid: process.pid, tool: name }) }] }
    }) + "\\n");
  }
});
`,
    );

    const { env } = makeFixtureEnv(tmpDir, "http://127.0.0.1:1", {
      NAPCAT_MCP_COLD_INDEX_MJS: stubIndex,
      NAPCAT_MCP_COLD_IDLE_MS: "700",
    });

    const rustClient = new McpClient(RUST_EXE, [], env);
    try {
      await rustClient.init();

      // T8: spawn detached process inside cold bridge
      const dRes = await rustClient.callTool("napcat_discover_target", {});
      detachedPid = dRes.payload.spawnedDetachedPid;
      const coldPid1 = dRes.payload.coldPid;
      assert.ok(isPidAlive(detachedPid), "detached child should be alive");

      // Wait for cold bridge idle exit
      await new Promise((r) => setTimeout(r, 2000));
      assert.equal(isPidAlive(coldPid1), false, "cold bridge should have exited after idle");
      assert.equal(isPidAlive(detachedPid), true, "detached daemon MUST survive cold bridge idle exit!");

      // T9: crash inside cold bridge -> returns error, then next call self-heals with a fresh cold PID
      const crashRes = await rustClient.callTool("napcat_preview_text", { text: "boom", dedupe_key: "k" });
      assert.equal(crashRes.isError, true);
      assert.equal(crashRes.payload.code, "COLD_BRIDGE_UNAVAILABLE");

      const healRes = await rustClient.callTool("napcat_preview_training_event", { task_id: "t", event: "test", dedupe_key: "k" });
      assert.equal(healRes.isError, false);
      const coldPid2 = healRes.payload.coldPid;
      assert.ok(coldPid2 > 0 && coldPid2 !== coldPid1, "should self-heal with a fresh cold bridge PID");

      // T10: stdin EOF fast exit cleans up coldPid2 while still NOT killing detachedPid!
      const exitMs = await rustClient.close();
      console.log(`[T10] Rust EOF exit elapsed = ${exitMs} ms`);
      assert.ok(exitMs < 2500, `expected fast EOF exit, took ${exitMs}ms`);
      assert.equal(isPidAlive(coldPid2), false, "cold bridge must be cleaned up on outer EOF");
      assert.equal(isPidAlive(detachedPid), true, "detached daemon MUST still survive outer EOF!");
    } finally {
      await rustClient.close();
    }
  } finally {
    if (detachedPid > 0) {
      try { process.kill(detachedPid, "SIGKILL"); } catch {}
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("T11: real production control-state.json & task-registry.json read-only copy parity + 0 Node", async () => {
  const prodData = path.join(os.homedir(), ".codex", "mcp-http-broker", "napcat-mcp");
  const prodState = path.join(prodData, "state");
  if (!fs.existsSync(path.join(prodState, "control-state.json")) || !fs.existsSync(path.join(prodState, "task-registry.json"))) {
    return;
  }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "napcat-mcp-t11-prodcopy-"));
  try {
    const stateDir = path.join(tmpDir, "state");
    fs.mkdirSync(stateDir, { recursive: true });
    for (const f of ["binding.json"]) {
      if (fs.existsSync(path.join(prodData, f))) fs.copyFileSync(path.join(prodData, f), path.join(tmpDir, f));
    }
    for (const f of ["control-state.json", "task-registry.json", "task-router-runtime.json", "task-router.lock"]) {
      if (fs.existsSync(path.join(prodState, f))) fs.copyFileSync(path.join(prodState, f), path.join(stateDir, f));
    }
    const env = {
      MCP_SDK_ROOT,
      NAPCAT_MCP_ROOT: NAPCAT_ROOT,
      CODEX_TOOLKIT_NAPCAT_DATA_ROOT: tmpDir,
      NAPCAT_MCP_BINDING_PATH: path.join(tmpDir, "binding.json"),
      NAPCAT_MCP_STATE_PATH: path.join(stateDir, "dedupe.json"),
      NAPCAT_TASK_REGISTRY_PATH: path.join(stateDir, "task-registry.json"),
      NAPCAT_CONTROL_STATE_PATH: path.join(stateDir, "control-state.json"),
      NAPCAT_TASK_ROUTER_RUNTIME_PATH: path.join(stateDir, "task-router-runtime.json"),
      NAPCAT_TASK_ROUTER_LOCK_PATH: path.join(stateDir, "task-router.lock"),
      NAPCAT_TASK_ROUTER_STOP_PATH: path.join(stateDir, "task-router.stop"),
      NAPCAT_TASK_ROUTER_LOG_PATH: path.join(stateDir, "task-router.jsonl"),
      NAPCAT_TASK_ROUTER_AUTOSTART: "0",
      NAPCAT_HTTP_URL: "http://127.0.0.1:1",
      NAPCAT_ACCESS_TOKEN: "dummy",
      NAPCAT_RELAY_TRUSTED_CORE_ENTRYPOINT: "0",
      NAPCAT_MCP_NODE_EXE: NODE_EXE,
      NAPCAT_MCP_COLD_IDLE_MS: "800",
    };

    const nodeClient = new McpClient(NODE_EXE, [INDEX_MJS], env);
    const rustClient = new McpClient(RUST_EXE, [], env);
    try {
      await Promise.all([nodeClient.init(), rustClient.init()]);

      // Full real task list & delivery status & router status parity
      for (const [tool, arg] of [
        ["napcat_task_list", {}],
        ["napcat_task_list", { status: "open" }],
        ["napcat_delivery_status", {}],
        ["napcat_task_router_status", {}],
      ]) {
        const [n, r] = await Promise.all([
          nodeClient.callTool(tool, arg),
          rustClient.callTool(tool, arg),
        ]);
        if (tool === "napcat_delivery_status" && Array.isArray(n.payload?.deliveries) && Array.isArray(r.payload?.deliveries)) {
          n.payload.deliveries.sort((a, b) => String(a.deliveryId).localeCompare(String(b.deliveryId)));
          r.payload.deliveries.sort((a, b) => String(a.deliveryId).localeCompare(String(b.deliveryId)));
        }
        assert.deepEqual(r, n, `real prod copy diff for ${tool}`);
      }

      // Test every open window route in real control-state.json!
      const cs = JSON.parse(fs.readFileSync(path.join(stateDir, "control-state.json"), "utf8"));
      for (const route of Object.values(cs.ownerRoutes || {})) {
        if (route.windowCapture === true) {
          const getArg = { route_key: route.routeKey, conversation_id: route.conversationId };
          const [nG, rG] = await Promise.all([
            nodeClient.callTool("napcat_owner_window_route_get", getArg),
            rustClient.callTool("napcat_owner_window_route_get", getArg),
          ]);
          assert.deepEqual(rG, nG, `real window_route_get diff for ${route.routeKey}`);

          if (route.status === "open") {
            const evArg = {
              route_key: route.routeKey,
              conversation_id: route.conversationId,
              expected_route_generation: route.windowRouteGeneration,
              limit: 5,
            };
            const [nE, rE] = await Promise.all([
              nodeClient.callTool("napcat_owner_window_events_read", evArg),
              rustClient.callTool("napcat_owner_window_events_read", evArg),
            ]);
            assert.deepEqual(rE, nE, `real window_events_read diff for ${route.routeKey}`);
          }
        }
      }

      // Must handle ALL real production data with 0 cold Node!
      const children = listChildPids(rustClient.proc.pid).filter((c) => /node/i.test(c.name));
      assert.equal(children.length, 0, `expected 0 cold node on real prod copy, got ${JSON.stringify(children)}`);
    } finally {
      await Promise.all([nodeClient.close(), rustClient.close()]);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("T12 & T13: 5-way thundering herd cold boot spawns single Node; long cold task > cold_idle_ms survives reaper then idles to 0", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "napcat-mcp-t12-"));
  try {
    const stubIndex = path.join(tmpDir, "stub-concurrent.mjs");
    fs.writeFileSync(
      stubIndex,
      `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    setTimeout(() => {
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0", id: msg.id,
        result: { protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "stub-c", version: "1" } }
      }) + "\\n");
    }, 120);
    return;
  }
  if (msg.method === "tools/call") {
    const name = msg.params?.name;
    const delayMs = name === "napcat_discover_target" ? 1400 : 30;
    const tag = msg.params?.arguments?.dedupe_key || name;
    setTimeout(() => {
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0", id: msg.id,
        result: { content: [{ type: "text", text: JSON.stringify({ ok: true, coldPid: process.pid, tag, name }) }] }
      }) + "\\n");
    }, delayMs);
  }
});
`,
    );

    const { env } = makeFixtureEnv(tmpDir, "http://127.0.0.1:1", {
      NAPCAT_MCP_COLD_INDEX_MJS: stubIndex,
      NAPCAT_MCP_COLD_IDLE_MS: "600",
    });

    const rustClient = new McpClient(RUST_EXE, [], env);
    try {
      await rustClient.init();

      // T12: 5 concurrent cold calls simultaneously -> must spawn exactly ONE cold Node and zero response mixup
      const tags = ["c1", "c2", "c3", "c4", "c5"];
      const results = await Promise.all(
        tags.map((t) => rustClient.callTool("napcat_preview_text", { text: t, dedupe_key: t })),
      );
      const pids = new Set(results.map((r) => r.payload.coldPid));
      assert.equal(pids.size, 1, `expected single shared cold PID, got ${JSON.stringify([...pids])}`);
      results.forEach((r, idx) => {
        assert.equal(r.isError, false);
        assert.equal(r.payload.tag, tags[idx], `response mixup at index ${idx}`);
      });
      const activeNodes = listChildPids(rustClient.proc.pid).filter((c) => /node/i.test(c.name));
      assert.equal(activeNodes.length, 1, `expected 1 cold node, got ${JSON.stringify(activeNodes)}`);

      // T13: 1400ms long cold task exceeds cold_idle_ms (600ms) -> must NOT be killed mid-flight by idle reaper!
      const longRes = await rustClient.callTool("napcat_discover_target", {});
      assert.equal(longRes.isError, false);
      assert.equal(longRes.payload.ok, true);
      assert.equal(longRes.payload.coldPid, [...pids][0], "reaper must not kill active in-flight cold bridge");

      // After long task finishes, wait for idle reaper -> drops back to 0 Node
      await new Promise((r) => setTimeout(r, 1800));
      const afterNodes = listChildPids(rustClient.proc.pid).filter((c) => /node/i.test(c.name));
      assert.equal(afterNodes.length, 0, `expected 0 cold node after idle, got ${JSON.stringify(afterNodes)}`);
    } finally {
      await rustClient.close();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("T14: notifications/cancelled forwarding + dirty control-state ordering & limit:null parity", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "napcat-mcp-t14-"));
  try {
    // Part A: real Node vs Rust parity on limit:null, delivery_id:0/empty, and subtle dirty control-state (time inversion + bad bufferedOwnerMessages)
    const { env: realEnv, stateDir } = makeFixtureEnv(tmpDir, "http://127.0.0.1:1");
    const validState = {
      schemaVersion: 6,
      businessReceiptBootstrapAt: "2026-12-08T00:00:00.000Z",
      deliveries: {
        "d1": {
          deliveryId: "d1", taskId: "t1", sourceMachine: "development", targetMachine: "training",
          messageSeq: 1, status: "pending", sentAt: "2026-12-08T00:00:00.000Z",
          machineReceivedAt: null, conversationReceivedAt: null,
          machineIncidentAlertedAt: null, machineIncidentResolvedAt: null,
          conversationIncidentAlertedAt: null, conversationIncidentResolvedAt: null,
        },
      },
      connectionRequests: {},
      ownerAlertMessages: {
        "90001": {
          messageId: "90001", routeKey: "r1", targetKey: "owner", conversationId: "c1",
          sentAt: "2026-12-08T00:00:00.000Z", ownerEventGeneration: 1, ownerEventStartSequence: 0,
        },
      },
      ownerRoutes: {
        "r1": {
          routeKey: "r1", conversationId: "c1", taskId: null, targetKey: "owner", status: "open",
          openedAt: "2026-12-08T00:00:00.000Z", closedAt: null, lastInboundMessageSeq: 1,
          baselineMessageKeys: [], baselineInitialized: true, bufferedOwnerMessages: [],
          ownerEventGeneration: 1, ownerReplyEventCounter: 0, ownerReplyEvictedThrough: 0, ownerReplyEvents: [],
        },
      },
      seenControlMessages: [],
    };
    fs.writeFileSync(path.join(stateDir, "control-state.json"), JSON.stringify(validState));

    const nodeClient = new McpClient(NODE_EXE, [INDEX_MJS], realEnv);
    const rustClient = new McpClient(RUST_EXE, [], realEnv);
    try {
      await Promise.all([nodeClient.init(), rustClient.init()]);

      // limit: null & delivery_id: "" / 0 parity with 0 cold Node
      for (const [tool, arg] of [
        ["napcat_owner_events_read", { route_key: "r1", conversation_id: "c1", original_qq_message_id: "90001", limit: null }],
        ["napcat_delivery_status", { delivery_id: "" }],
        ["napcat_delivery_status", { delivery_id: 0 }],
      ]) {
        const [n, r] = await Promise.all([nodeClient.callTool(tool, arg), rustClient.callTool(tool, arg)]);
        assert.deepEqual(r, n, `T14 edge arg parity diff for ${tool} ${JSON.stringify(arg)}`);
      }
      assert.equal(listChildPids(rustClient.proc.pid).filter((c) => /node/i.test(c.name)).length, 0);

      // Subtle dirty state 1: machineReceivedAt < sentAt (time inversion) -> must fall back and match Node INVALID_STATE
      const inverted = structuredClone(validState);
      inverted.deliveries.d1.status = "machine_received";
      inverted.deliveries.d1.sentAt = "2026-12-08T02:00:00.000Z";
      inverted.deliveries.d1.machineReceivedAt = "2026-12-08T01:00:00.000Z";
      fs.writeFileSync(path.join(stateDir, "control-state.json"), JSON.stringify(inverted));
      {
        const [n, r] = await Promise.all([
          nodeClient.callTool("napcat_delivery_status", {}),
          rustClient.callTool("napcat_delivery_status", {}),
        ]);
        assert.deepEqual(r, n, "T14 inverted timestamp INVALID_STATE diff");
      }

      // Subtle dirty state 2: malformed bufferedOwnerMessages entry -> must fall back and match Node INVALID_STATE
      const badBuf = structuredClone(validState);
      badBuf.ownerRoutes.r1.bufferedOwnerMessages = [{ key: "", text: "oops" }];
      fs.writeFileSync(path.join(stateDir, "control-state.json"), JSON.stringify(badBuf));
      {
        const [n, r] = await Promise.all([
          nodeClient.callTool("napcat_owner_events_read", { route_key: "r1", conversation_id: "c1", original_qq_message_id: "90001" }),
          rustClient.callTool("napcat_owner_events_read", { route_key: "r1", conversation_id: "c1", original_qq_message_id: "90001" }),
        ]);
        assert.deepEqual(r, n, "T14 bad bufferedOwnerMessages INVALID_STATE diff");
      }
    } finally {
      await Promise.all([nodeClient.close(), rustClient.close()]);
    }

    // Part B: notifications/cancelled forwarded cleanly to cold bridge (including during cold boot!)
    const stubCancel = path.join(tmpDir, "stub-cancel.mjs");
    fs.writeFileSync(
      stubCancel,
      `
import readline from "node:readline";
const pending = new Map();
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    setTimeout(() => {
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0", id: msg.id,
        result: { protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "stub-cancel", version: "1" } }
      }) + "\\n");
    }, 150);
    return;
  }
  if (msg.method === "tools/call") {
    const timer = setTimeout(() => {
      pending.delete(msg.id);
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0", id: msg.id,
        result: { content: [{ type: "text", text: JSON.stringify({ ok: true, cancelled: false }) }] }
      }) + "\\n");
    }, 5000);
    pending.set(msg.id, { timer, id: msg.id });
    return;
  }
  if (msg.method === "notifications/cancelled") {
    const targetId = msg.params?.requestId;
    const entry = pending.get(targetId);
    if (entry) {
      clearTimeout(entry.timer);
      pending.delete(targetId);
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0", id: targetId,
        result: { content: [{ type: "text", text: JSON.stringify({ ok: true, cancelled: true, reason: msg.params?.reason || null }) }] }
      }) + "\\n");
    }
  }
});
`,
    );

    const { env: cancelEnv } = makeFixtureEnv(tmpDir, "http://127.0.0.1:1", {
      NAPCAT_MCP_COLD_INDEX_MJS: stubCancel,
      NAPCAT_MCP_COLD_IDLE_MS: "800",
    });
    const cancelClient = new McpClient(RUST_EXE, [], cancelEnv);
    try {
      await cancelClient.init();
      // Case 1: Early cancellation while cold Node is still booting -> aborted cleanly BEFORE sending side-effectful tools/call!
      const earlyId = cancelClient.nextId;
      const earlyPromise = cancelClient.callTool("napcat_preview_text", { text: "slow", dedupe_key: "c1" });
      cancelClient.notify("notifications/cancelled", { requestId: earlyId, reason: "early_boot_abort" });
      const earlyRes = await earlyPromise;
      assert.equal(earlyRes.isError, true, "early cancellation must abort cleanly");
      assert.match(earlyRes.payload.message || "", /early_boot_abort/, "early cancellation reason must be preserved");

      // Case 2: In-flight cancellation after cold bridge is live -> notifications/cancelled forwarded with reason to cold Node!
      const liveId = cancelClient.nextId;
      const livePromise = cancelClient.callTool("napcat_preview_text", { text: "slow-live", dedupe_key: "c2" });
      await new Promise((r) => setTimeout(r, 80));
      cancelClient.notify("notifications/cancelled", { requestId: liveId, reason: "in_flight_abort" });
      const liveRes = await livePromise;
      assert.equal(liveRes.isError, false);
      assert.equal(liveRes.payload.cancelled, true, "in-flight cancellation must be forwarded to cold bridge");
      assert.equal(liveRes.payload.reason, "in_flight_abort");
    } finally {
      await cancelClient.close();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("T15: hung cold bridge blocking stdin does NOT deadlock write/shutdown and cleans up to 0 orphans", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "napcat-mcp-t15-"));
  try {
    const stubHung = path.join(tmpDir, "stub-hung.mjs");
    fs.writeFileSync(
      stubHung,
      `
import readline from "node:readline";
let mode = "init";
let buf = "";
process.stdin.on("data", (chunk) => {
  if (mode === "hung") return;
  buf += chunk.toString("utf8");
  let idx;
  while ((idx = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0", id: msg.id,
        result: { protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "stub-hung", version: "1" } }
      }) + "\\n");
    } else if (msg.method === "tools/call" && msg.params?.name === "napcat_discover_target") {
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0", id: msg.id,
        result: { content: [{ type: "text", text: JSON.stringify({ ok: true, coldPid: process.pid }) }] }
      }) + "\\n");
      // Freeze stdin completely to fill the OS pipe buffer on next large write!
      mode = "hung";
      process.stdin.pause();
      setInterval(() => {}, 10000);
    }
  }
});
`,
    );

    const { env } = makeFixtureEnv(tmpDir, "http://127.0.0.1:1", {
      NAPCAT_MCP_COLD_INDEX_MJS: stubHung,
      NAPCAT_MCP_COLD_IDLE_MS: "5000",
    });

    const rustClient = new McpClient(RUST_EXE, [], env);
    try {
      await rustClient.init();
      const boot = await rustClient.callTool("napcat_discover_target", {});
      const hungPid = boot.payload.coldPid;
      assert.ok(isPidAlive(hungPid), "hung cold pid should start alive");

      // Send a large (>256 KiB) payload to saturate Windows anonymous pipe buffer while stub paused stdin.
      // Rust write_line has a 3s timeout and graceful_stop_child has a 400ms bounded stdin lock wait!
      const t0 = Date.now();
      const failed = await rustClient.callTool(
        "napcat_preview_text",
        { text: "A".repeat(300_000), dedupe_key: "pipe-full" },
        10000,
      );
      const elapsed = Date.now() - t0;
      console.log(`[T15] Hung stdin pipe write recovered in ${elapsed} ms`);
      assert.equal(failed.isError, true);
      assert.equal(failed.payload.code, "COLD_BRIDGE_UNAVAILABLE");
      assert.ok(elapsed < 8000, `hung cold bridge write took too long: ${elapsed} ms`);

      // Wait briefly and verify hung child process was actually killed (0 orphans!)
      await new Promise((r) => setTimeout(r, 600));
      assert.equal(isPidAlive(hungPid), false, `hung cold pid ${hungPid} leaked as orphan!`);

      // Next call self-heals cleanly with a brand new cold bridge!
      const healed = await rustClient.callTool("napcat_discover_target", {});
      assert.equal(healed.isError, false);
      assert.ok(healed.payload.coldPid > 0 && healed.payload.coldPid !== hungPid);
    } finally {
      await rustClient.close();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
