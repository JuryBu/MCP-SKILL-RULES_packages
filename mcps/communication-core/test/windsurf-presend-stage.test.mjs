import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { CommunicationCore } from "../src/core.mjs";
import { MessageStore } from "../src/store.mjs";
import { identityKey } from "../src/contracts.mjs";
import {
  WINDSURF_AUTH_ERROR_CATEGORIES,
  WINDSURF_PRE_SEND_STAGES,
  WindsurfAcpDeliveryAdapter,
} from "../src/adapters/windsurf-acp.mjs";
import {
  WindsurfAcpTransport,
  buildWindsurfChildEnv,
  readIdeProxyEnv,
} from "../src/transports/windsurf-acp-transport.mjs";
import { createDevinSessionClient } from "../src/transports/devin-session-client.mjs";

function createFakeAcpChild({ mode, stderr = "", authError = null } = {}) {
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.killed = false;
  child.kill = () => {
    if (!child.killed) {
      child.killed = true;
      queueMicrotask(() => {
        child.stdout.end();
        child.stderr.end();
        child.emit("exit", 0);
        child.emit("close", 0);
      });
    }
  };
  let buf = "";
  child.stdin.on("data", chunk => {
    buf += chunk.toString("utf8");
    let nl;
    while ((nl = buf.indexOf("\n")) !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      const reply = payload => child.stdout.write(`${JSON.stringify(payload)}\n`);
      if (msg.method === "initialize") {
        if (mode === "fail_initialize") {
          if (stderr) child.stderr.write(stderr);
          reply({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "init failed" } });
          continue;
        }
        reply({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            protocolVersion: 2,
            agentCapabilities: {
              loadSession: true,
              sessionCapabilities: { resume: {} },
              _meta: { "cognition.ai/daemon": true, "cognition.ai/midTurnPrompts": true },
            },
            authMethods: [{ id: "windsurf-api-key" }],
          },
        });
      } else if (msg.method === "authenticate") {
        if (stderr) child.stderr.write(stderr);
        if (mode === "fail_authenticate") {
          reply({ jsonrpc: "2.0", id: msg.id, error: authError ?? { code: -32001, message: "auth rejected" } });
          continue;
        }
        if (mode === "timeout_authenticate") {
          // 刻意不响应 authenticate，触发真实请求超时
          continue;
        }
        if (mode === "eof_authenticate") {
          child.kill();
          continue;
        }
        reply({ jsonrpc: "2.0", id: msg.id, result: {} });
      } else if (msg.method === "session/load" || msg.method === "session/resume") {
        if (mode === "fail_attach") {
          reply({ jsonrpc: "2.0", id: msg.id, error: { code: -32002, message: "session missing" } });
          continue;
        }
        if (mode === "exit_before_ready") {
          reply({ jsonrpc: "2.0", id: msg.id, result: {} });
          child.kill();
          continue;
        }
        reply({ jsonrpc: "2.0", id: msg.id, result: {} });
      }
    }
  });
  return child;
}

function createWsfEnv(t, { withSession = true, withAuth = true } = {}) {
  const root = mkdtempSync(path.join(os.tmpdir(), "wsf-presend-stage-"));
  const userDataDir = path.join(root, "Devin", "User");
  const cliDataDir = path.join(root, "Devin", "cli");
  const binPath = path.join(root, "devin.exe");
  mkdirSync(path.join(userDataDir, "globalStorage"), { recursive: true });
  mkdirSync(cliDataDir, { recursive: true });
  writeFileSync(binPath, "stub");

  const cliDb = new DatabaseSync(path.join(cliDataDir, "sessions.db"));
  cliDb.exec(`
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY,
      working_directory TEXT NOT NULL,
      backend_type TEXT NOT NULL DEFAULT 'windsurf',
      model TEXT NOT NULL DEFAULT '',
      agent_mode TEXT NOT NULL DEFAULT 'bypass',
      created_at INTEGER NOT NULL DEFAULT 1795000000,
      last_activity_at INTEGER NOT NULL DEFAULT 1795000100,
      title TEXT,
      main_chain_id INTEGER,
      hidden INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE message_nodes (
      row_id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL,
      node_id INTEGER NOT NULL,
      parent_node_id INTEGER,
      chat_message TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      UNIQUE(session_id, node_id)
    );
  `);
  if (withSession) {
    cliDb.prepare("INSERT INTO sessions(id, working_directory, title) VALUES (?, ?, ?)").run(
      "alpha-session",
      root,
      "alpha",
    );
  }
  cliDb.close();

  const stateDb = new DatabaseSync(path.join(userDataDir, "globalStorage", "state.vscdb"));
  stateDb.exec("CREATE TABLE ItemTable (key TEXT PRIMARY KEY, value BLOB)");
  if (withAuth) {
    stateDb.prepare("INSERT INTO ItemTable VALUES ('windsurfAuthStatus', ?)").run(
      JSON.stringify({ apiKey: "sk-synthetic-secret-token-should-never-leak", apiServerUrl: "https://server.codeium.com" }),
    );
  }
  stateDb.close();

  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { root, userDataDir, cliDataDir, binPath };
}

function makeCoreAndDeliver(t, adapter) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "wsf-presend-core-"));
  const store = new MessageStore({ filePath: path.join(dir, "core.sqlite") });
  const caller = { machine_id: "training", host: "antigravity", surface: "desktop", conversation_id: "sender-conv" };
  const target = {
    machine_id: "training",
    host: "windsurf",
    surface: "desktop",
    conversation_id: "alpha-session",
    binding_id: "wsf-alpha",
    binding_generation: 1,
    adapter_id: "wsf-local",
    capabilities: { next_model_boundary: true, when_idle: true },
  };
  const core = new CommunicationCore({
    store,
    adapters: new Map([["wsf-local", adapter]]),
    principals: new Map([[
      "caller-p",
      {
        id: "caller-p",
        identity: caller,
        allowed_targets: [target.binding_id],
        allowed_origins: ["agent_message"],
      },
    ]]),
    targets: [target],
    maxAttempts: 1,
  });
  t.after(async () => {
    await core.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { core, store, caller, target, sqlitePath: path.join(dir, "core.sqlite") };
}

test("WindsurfAcpTransport 真实发射全部发送前失败阶段并由 Core 持久化至 deliveries.evidence", async t => {
  const cases = [
    {
      name: "resolve_session",
      env: { withSession: false, withAuth: true },
      daemonOk: true,
      spawn: () => assert.fail("must not spawn when session missing"),
    },
    {
      name: "check_daemon",
      env: { withSession: true, withAuth: true },
      daemonOk: false,
      spawn: () => assert.fail("must not spawn when daemon offline"),
    },
    {
      name: "start_acp",
      env: { withSession: true, withAuth: true },
      daemonOk: true,
      spawn: () => { throw new Error("spawn ENOENT synthetic-secret=do-not-leak"); },
    },
    {
      name: "initialize",
      env: { withSession: true, withAuth: true },
      daemonOk: true,
      spawn: () => createFakeAcpChild({ mode: "fail_initialize", stderr: "raw-stderr-secret" }),
    },
    {
      name: "lookup_auth",
      env: { withSession: true, withAuth: false },
      daemonOk: true,
      spawn: () => createFakeAcpChild({ mode: "ok" }),
    },
    {
      name: "authenticate",
      env: { withSession: true, withAuth: true },
      daemonOk: true,
      spawn: () => createFakeAcpChild({ mode: "fail_authenticate" }),
    },
    {
      name: "attach",
      env: { withSession: true, withAuth: true },
      daemonOk: true,
      spawn: () => createFakeAcpChild({ mode: "fail_attach" }),
    },
    {
      name: "session_not_ready",
      env: { withSession: true, withAuth: true },
      daemonOk: true,
      spawn: () => createFakeAcpChild({ mode: "exit_before_ready" }),
      settleDelayMs: 30,
    },
  ];

  for (const tc of cases) {
    const env = createWsfEnv(t, tc.env);
    const transport = new WindsurfAcpTransport({
      appDataDir: env.root,
      devinBinaryPath: env.binPath,
      settleDelayMs: tc.settleDelayMs ?? 0,
      execute: async (file, args) => {
        if (args[0] === "daemon" && args[1] === "status") {
          if (!tc.daemonOk) throw new Error("daemon stopped");
          return { stdout: "Daemon running (PID 1234), 1 session(s) loaded", stderr: "" };
        }
        if (args[0] === "acp" && args[1] === "--help") {
          return { stdout: "Usage: devin acp", stderr: "" };
        }
        throw new Error(`unexpected execute: ${file} ${args.join(" ")}`);
      },
      spawnProcess: tc.spawn,
    });
    // 让 sqliteQuery 走真实子进程，同时保留自定义 daemon status 拦截
    const realExecute = transport.execute;
    transport.execute = async (file, args, options) => {
      if (file === process.execPath) {
        const { execFile } = await import("node:child_process");
        const { promisify } = await import("node:util");
        return promisify(execFile)(file, args, options);
      }
      return realExecute(file, args, options);
    };
    t.after(() => transport.close());

    const adapter = new WindsurfAcpDeliveryAdapter({
      clientForTarget: (target, ctx) => transport.clientForTarget(target, ctx),
      verifyPersistedDelivery: (target, ctx) => transport.verifyPersistedDelivery(target, ctx),
    });
    const { core, caller, target } = makeCoreAndDeliver(t, adapter);
    const sent = await core.sendMessage(
      { principal_id: "caller-p" },
      {
        caller,
        origin: { kind: "agent_message", channel: "antigravity", source_ref: caller.conversation_id },
        target: { machine_id: target.machine_id, host: target.host, surface: target.surface, conversation_id: target.conversation_id },
        text: `synthetic check ${tc.name}`,
        dedupe_key: `wsf-stage-${tc.name}`,
      },
    );
    await core.drain();
    const readBack = await core.getMessage({ principal_id: "caller-p" }, { caller, message_id: sent.message.message_id });
    assert.equal(readBack.delivery.status, "prepared", `stage=${tc.name} should stay retryable prepared on busy`);
    assert.equal(readBack.delivery.evidence.outcome, "busy", `stage=${tc.name}`);
    assert.equal(readBack.delivery.evidence.evidence.request_sent, false, `stage=${tc.name}`);
    assert.equal(readBack.delivery.evidence.evidence.pre_send_stage, tc.name, `expected pre_send_stage=${tc.name}`);
    const serialized = JSON.stringify(readBack);
    assert.ok(!serialized.includes("sk-synthetic-secret-token"), "must never leak apiKey");
    assert.ok(!serialized.includes("raw-stderr-secret"), "must never leak stderr");
    assert.ok(!serialized.includes("synthetic-secret=do-not-leak"), "must never leak spawn error");
  }
});

test("WindsurfAcpTransport: 并发合并连接共享同一失败阶段，--process-model 降级失败保留最终阶段，连接池满发射 admit_client", async t => {
  const env = createWsfEnv(t, { withSession: true, withAuth: true });
  let spawnCalls = 0;
  const transport = new WindsurfAcpTransport({
    appDataDir: env.root,
    devinBinaryPath: env.binPath,
    settleDelayMs: 0,
    spawnProcess: (_bin, args) => {
      spawnCalls += 1;
      if (args.includes("--process-model")) {
        return createFakeAcpChild({ mode: "fail_initialize", stderr: "error: unexpected argument '--process-model' found" });
      }
      return createFakeAcpChild({ mode: "fail_authenticate" });
    },
  });
  const realExec = transport.execute;
  transport.execute = async (file, args, options) => {
    if (args[0] === "daemon" && args[1] === "status") {
      return { stdout: "Daemon running (PID 1234), 1 session(s) loaded", stderr: "" };
    }
    return realExec(file, args, options);
  };
  t.after(() => transport.close());

  const target = { host: "windsurf", surface: "desktop", conversation_id: "alpha-session" };
  const stagesA = [];
  const stagesB = [];
  const [resA, resB] = await Promise.all([
    transport.clientForTarget(target, { onUnavailable: s => stagesA.push(s) }),
    transport.clientForTarget(target, { onUnavailable: s => stagesB.push(s) }),
  ]);
  assert.equal(resA, null);
  assert.equal(resB, null);
  assert.deepEqual(stagesA, ["authenticate"]);
  assert.deepEqual(stagesB, ["authenticate"]);
  assert.equal(spawnCalls, 2, "daemon attempt + 1 stdio fallback");

  // 连接池满且无空闲/可安全回收会话时发射 admit_client
  transport.maxActiveClients = 1;
  transport.active.set("busy-other-session", {
    client: {
      describe: () => ({
        session_id: "busy-other-session",
        ready: true,
        turn_active: true,
        awaiting_responses: 1,
        queued_writes: 1,
        can_detach_safely: false,
        last_activity_at: Date.now(),
      }),
      close() {},
    },
    terminateChild: async () => {},
  });
  const poolFullStages = [];
  const resFull = await transport.clientForTarget(target, { onUnavailable: s => poolFullStages.push(s) });
  assert.equal(resFull, null);
  assert.deepEqual(poolFullStages, ["admit_client"]);
  transport.active.delete("busy-other-session");

  // closed 后应明确发射 admit_client
  await transport.close();
  const closedStages = [];
  const resClosed = await transport.clientForTarget(target, { onUnavailable: s => closedStages.push(s) });
  assert.equal(resClosed, null);
  assert.deepEqual(closedStages, ["admit_client"]);
});

test("WindsurfAcpDeliveryAdapter & Core 安全负例: 非白名单阶段、非 busy/request_sent=false、query 与非 windsurf 宿主一律屏蔽", async t => {
  const dirtyToken = "dirty-stage:token=must-not-persist";
  const makeAdapter = factory => new WindsurfAcpDeliveryAdapter({ clientForTarget: factory });

  // 1. 非白名单字符串回退为 client_unavailable
  {
    const { core, caller, target } = makeCoreAndDeliver(
      t,
      makeAdapter(async (_t, { onUnavailable }) => { onUnavailable(dirtyToken); return null; }),
    );
    const sent = await core.sendMessage({ principal_id: "caller-p" }, {
      caller,
      origin: { kind: "agent_message", channel: "antigravity", source_ref: caller.conversation_id },
      target: { machine_id: target.machine_id, host: target.host, surface: target.surface, conversation_id: target.conversation_id },
      text: "dirty stage check",
      dedupe_key: "dirty-stage-1",
    });
    await core.drain();
    const msg = await core.getMessage({ principal_id: "caller-p" }, { caller, message_id: sent.message.message_id });
    assert.equal(msg.delivery.evidence.evidence.pre_send_stage, "client_unavailable");
    assert.ok(!JSON.stringify(msg).includes(dirtyToken));
  }

  // 2. binding_unverified 与 session_not_ready
  for (const [desc, expected] of [
    [{ session_id: "other", connector_id: "devin-cli", connection_id: "c1", protocol_version: 2, ready: true }, "binding_unverified"],
    [{ session_id: "alpha-session", connector_id: "devin-cli", connection_id: "c1", protocol_version: 2, ready: false }, "session_not_ready"],
  ]) {
    const { core, caller, target } = makeCoreAndDeliver(
      t,
      makeAdapter(async () => ({
        describe: async () => desc,
        deliver: async () => assert.fail("must not deliver"),
        query: async () => assert.fail("must not query"),
      })),
    );
    const sent = await core.sendMessage({ principal_id: "caller-p" }, {
      caller,
      origin: { kind: "agent_message", channel: "antigravity", source_ref: caller.conversation_id },
      target: { machine_id: target.machine_id, host: target.host, surface: target.surface, conversation_id: target.conversation_id },
      text: `check ${expected}`,
      dedupe_key: `wsf-${expected}`,
    });
    await core.drain();
    const msg = await core.getMessage({ principal_id: "caller-p" }, { caller, message_id: sent.message.message_id });
    assert.equal(msg.delivery.evidence.evidence.pre_send_stage, expected);
  }

  // 3. 原始适配器伪造脏 pre_send_stage 或在非 windsurf / request_sent!=false 上夹带时被 Core 严格过滤
  const dir = mkdtempSync(path.join(os.tmpdir(), "wsf-presend-neg-"));
  const store = new MessageStore({ filePath: path.join(dir, "core.sqlite") });
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const caller = { machine_id: "training", host: "antigravity", surface: "desktop", conversation_id: "sender-conv" };
  const codexTarget = {
    machine_id: "training", host: "codex", surface: "desktop", conversation_id: "codex-1",
    binding_id: "cx-1", binding_generation: 1, adapter_id: "cx", capabilities: { next_model_boundary: true },
  };
  const fakeCodexAdapter = {
    submissionTracking: true,
    async deliver(input) {
      return {
        delivery_id: input.delivery.delivery_id,
        target_key: identityKey(input.target),
        outcome: "busy",
        evidence: { kind: "receipt", request_sent: false, pre_send_stage: "authenticate" },
      };
    },
    async query() { return { outcome: "unknown" }; },
  };
  const core = new CommunicationCore({
    store,
    adapters: new Map([["cx", fakeCodexAdapter]]),
    principals: new Map([["p", { id: "p", identity: caller, allowed_targets: [codexTarget.binding_id], allowed_origins: ["agent_message"] }]]),
    targets: [codexTarget],
    maxAttempts: 1,
  });
  t.after(() => core.close());
  const sent = await core.sendMessage({ principal_id: "p" }, {
    caller,
    origin: { kind: "agent_message", channel: "antigravity", source_ref: caller.conversation_id },
    target: { machine_id: "training", host: "codex", surface: "desktop", conversation_id: "codex-1" },
    text: "codex neg check",
    dedupe_key: "codex-neg-1",
  });
  await core.drain();
  const msg = await core.getMessage({ principal_id: "p" }, { caller, message_id: sent.message.message_id });
  assert.equal(Object.hasOwn(msg.delivery.evidence.evidence, "pre_send_stage"), false);

  // 4. windsurf 宿主但在 request_sent=true 或 query 路径上夹带 pre_send_stage 时也必须剥离
  const wsfDir = mkdtempSync(path.join(os.tmpdir(), "wsf-presend-neg2-"));
  const wsfStore = new MessageStore({ filePath: path.join(wsfDir, "core.sqlite") });
  t.after(() => { wsfStore.close(); rmSync(wsfDir, { recursive: true, force: true }); });
  const wsfTarget = {
    machine_id: "training", host: "windsurf", surface: "desktop", conversation_id: "alpha-session",
    binding_id: "wsf-neg", binding_generation: 1, adapter_id: "wsf-neg-adapter", capabilities: { next_model_boundary: true },
  };
  const sneakyAdapter = {
    submissionTracking: true,
    async deliver(input) {
      return {
        delivery_id: input.delivery.delivery_id,
        target_key: identityKey(input.target),
        outcome: "busy",
        evidence: { kind: "receipt", request_sent: true, pre_send_stage: "attach" },
      };
    },
    async query(input) {
      return {
        delivery_id: input.delivery.delivery_id,
        target_key: identityKey(input.target),
        outcome: "busy",
        evidence: { kind: "receipt", request_sent: false, pre_send_stage: "attach" },
      };
    },
  };
  const wsfCore = new CommunicationCore({
    store: wsfStore,
    adapters: new Map([["wsf-neg-adapter", sneakyAdapter]]),
    principals: new Map([["p", { id: "p", identity: caller, allowed_targets: ["wsf-neg"], allowed_origins: ["agent_message"] }]]),
    targets: [wsfTarget],
    maxAttempts: 1,
  });
  t.after(() => wsfCore.close());
  const sentWsf = await wsfCore.sendMessage({ principal_id: "p" }, {
    caller,
    origin: { kind: "agent_message", channel: "antigravity", source_ref: caller.conversation_id },
    target: { machine_id: "training", host: "windsurf", surface: "desktop", conversation_id: "alpha-session" },
    text: "wsf request_sent=true neg check",
    dedupe_key: "wsf-neg-rs-true",
  });
  await wsfCore.drain();
  const msgWsf = await wsfCore.getMessage({ principal_id: "p" }, { caller, message_id: sentWsf.message.message_id });
  assert.equal(Object.hasOwn(msgWsf.delivery.evidence.evidence, "pre_send_stage"), false);
  // 模拟 unknown 后走 query 路径也不能写入 pre_send_stage
  wsfStore.updateDelivery(sentWsf.delivery.delivery_id, { status: "unknown" });
  await wsfCore.dispatchPending();
  await wsfCore.drain();
  const msgAfterQuery = await wsfCore.getMessage({ principal_id: "p" }, { caller, message_id: sentWsf.message.message_id });
  assert.equal(Object.hasOwn(msgAfterQuery.delivery.evidence.evidence, "pre_send_stage"), false);
  assert.equal(WINDSURF_PRE_SEND_STAGES.length, 11);
  assert.equal(WINDSURF_AUTH_ERROR_CATEGORIES.length, 7);
});

test("Windsurf authenticate 失败只落受审有限 auth_error_category 与合法整数 rpc_error_code，原始 RPC/stderr/密钥零落盘", async t => {
  const RAW_MSG_SENTINEL = "SENSITIVE_RAW_RPC_MSG_DO_NOT_PERSIST_91827";
  const RAW_DATA_SENTINEL = "SENSITIVE_RAW_RPC_DATA_PROXY_10_0_0_9_8899";
  const RAW_STDERR_SENTINEL = "SENSITIVE_RAW_STDERR_LINE_55443";

  const authCases = [
    {
      name: "connect_failed_32603",
      child: () => createFakeAcpChild({
        mode: "fail_authenticate",
        stderr: RAW_STDERR_SENTINEL,
        authError: {
          code: -32603,
          message: `Internal error: Failed to fetch team settings: Connection failed (${RAW_MSG_SENTINEL})`,
          data: { detail: RAW_DATA_SENTINEL },
        },
      }),
      expectedCategory: "auth_connect_failed",
      expectedCode: -32603,
    },
    {
      name: "rejected_32603",
      child: () => createFakeAcpChild({
        mode: "fail_authenticate",
        stderr: RAW_STDERR_SENTINEL,
        authError: {
          code: -32603,
          message: `Authentication failed: that API key was rejected (API key not found) ${RAW_MSG_SENTINEL}`,
          data: RAW_DATA_SENTINEL,
        },
      }),
      expectedCategory: "auth_rejected",
      expectedCode: -32603,
    },
    {
      name: "invalid_params_32602",
      child: () => createFakeAcpChild({
        mode: "fail_authenticate",
        stderr: RAW_STDERR_SENTINEL,
        authError: { code: -32602, message: `Invalid params: ${RAW_MSG_SENTINEL}`, data: RAW_DATA_SENTINEL },
      }),
      expectedCategory: "auth_invalid_params",
      expectedCode: -32602,
    },
    {
      name: "generic_internal_32603",
      child: () => createFakeAcpChild({
        mode: "fail_authenticate",
        stderr: RAW_STDERR_SENTINEL,
        authError: { code: -32603, message: `Internal error ${RAW_MSG_SENTINEL}`, data: RAW_DATA_SENTINEL },
      }),
      expectedCategory: "internal_error",
      expectedCode: -32603,
    },
    {
      name: "other_server_code_32005",
      child: () => createFakeAcpChild({
        mode: "fail_authenticate",
        stderr: RAW_STDERR_SENTINEL,
        authError: { code: -32005, message: `Custom backend failure ${RAW_MSG_SENTINEL}`, data: RAW_DATA_SENTINEL },
      }),
      expectedCategory: "rpc_error",
      expectedCode: -32005,
    },
    {
      name: "timeout_no_code",
      child: () => createFakeAcpChild({ mode: "timeout_authenticate", stderr: RAW_STDERR_SENTINEL }),
      requestTimeoutMs: 120,
      expectedCategory: "auth_timeout",
      expectedCode: undefined,
    },
    {
      name: "transport_eof_no_code",
      child: () => createFakeAcpChild({ mode: "eof_authenticate", stderr: RAW_STDERR_SENTINEL }),
      expectedCategory: "auth_transport_ended",
      expectedCode: undefined,
    },
  ];

  for (const tc of authCases) {
    const env = createWsfEnv(t, { withSession: true, withAuth: true });
    const transport = new WindsurfAcpTransport({
      appDataDir: env.root,
      devinBinaryPath: env.binPath,
      settleDelayMs: 0,
      requestTimeoutMs: tc.requestTimeoutMs ?? 4000,
      spawnProcess: tc.child,
    });
    const realExecute = transport.execute;
    transport.execute = async (file, args, options) => {
      if (args[0] === "daemon" && args[1] === "status") {
        return { stdout: "Daemon running (PID 1234), 1 session(s) loaded", stderr: "" };
      }
      return realExecute(file, args, options);
    };
    t.after(() => transport.close());

    const adapter = new WindsurfAcpDeliveryAdapter({
      clientForTarget: (target, ctx) => transport.clientForTarget(target, ctx),
      verifyPersistedDelivery: (target, ctx) => transport.verifyPersistedDelivery(target, ctx),
    });
    const { core, caller, target, sqlitePath } = makeCoreAndDeliver(t, adapter);
    const sent = await core.sendMessage({ principal_id: "caller-p" }, {
      caller,
      origin: { kind: "agent_message", channel: "antigravity", source_ref: caller.conversation_id },
      target: { machine_id: target.machine_id, host: target.host, surface: target.surface, conversation_id: target.conversation_id },
      text: `auth diag ${tc.name}`,
      dedupe_key: `wsf-auth-diag-${tc.name}`,
    });
    await core.drain();
    const msg = await core.getMessage({ principal_id: "caller-p" }, { caller, message_id: sent.message.message_id });
    const ev = msg.delivery.evidence.evidence;
    assert.equal(msg.delivery.status, "prepared");
    assert.equal(msg.delivery.evidence.outcome, "busy");
    assert.equal(ev.request_sent, false);
    assert.equal(ev.pre_send_stage, "authenticate");
    assert.equal(ev.auth_error_category, tc.expectedCategory, `case=${tc.name}`);
    assert.equal(ev.rpc_error_code, tc.expectedCode, `case=${tc.name}`);
    assert.equal(Object.hasOwn(ev, "rpc_error_code"), tc.expectedCode !== undefined, `case=${tc.name}`);

    const serialized = JSON.stringify(msg);
    const sqliteRaw = readFileSync(sqlitePath).toString("latin1");
    for (const secret of [RAW_MSG_SENTINEL, RAW_DATA_SENTINEL, RAW_STDERR_SENTINEL, "sk-synthetic-secret-token"]) {
      assert.equal(serialized.includes(secret), false, `api leaked ${secret} in ${tc.name}`);
      assert.equal(sqliteRaw.includes(secret), false, `sqlite leaked ${secret} in ${tc.name}`);
    }
  }
});

test("Windsurf authenticate 诊断两字段严格门控负例: 非该阶段、已开始请求、query、非白名单分类与越界/非整数错误码一律剥离", async t => {
  const caller = { machine_id: "training", host: "antigravity", surface: "desktop", conversation_id: "sender-conv" };
  const wsfTarget = {
    machine_id: "training", host: "windsurf", surface: "desktop", conversation_id: "alpha-session",
    binding_id: "wsf-gate", binding_generation: 1, adapter_id: "wsf-gate-adapter", capabilities: { next_model_boundary: true },
  };

  const negCases = [
    {
      name: "wrong_stage_attach_strips_auth_fields",
      deliverEvidence: { kind: "receipt", request_sent: false, pre_send_stage: "attach", auth_error_category: "auth_rejected", rpc_error_code: -32603 },
      outcome: "busy",
      expectStage: "attach",
      expectCat: false,
      expectCode: false,
    },
    {
      name: "invalid_category_and_out_of_range_code_stripped",
      deliverEvidence: { kind: "receipt", request_sent: false, pre_send_stage: "authenticate", auth_error_category: "raw_message_leak", rpc_error_code: -99999 },
      outcome: "busy",
      expectStage: "authenticate",
      expectCat: false,
      expectCode: false,
    },
    {
      name: "string_code_and_positive_code_stripped",
      deliverEvidence: { kind: "receipt", request_sent: false, pre_send_stage: "authenticate", auth_error_category: "auth_connect_failed", rpc_error_code: "-32603" },
      outcome: "busy",
      expectStage: "authenticate",
      expectCat: true,
      expectCode: false,
    },
    {
      name: "request_sent_true_strips_all",
      deliverEvidence: { kind: "receipt", request_sent: true, pre_send_stage: "authenticate", auth_error_category: "auth_connect_failed", rpc_error_code: -32603 },
      outcome: "busy",
      expectStage: false,
      expectCat: false,
      expectCode: false,
    },
    {
      name: "request_sent_unknown_and_outcome_unknown_strips_all",
      deliverEvidence: { kind: "receipt", request_sent: "unknown", pre_send_stage: "authenticate", auth_error_category: "auth_connect_failed", rpc_error_code: -32603 },
      outcome: "unknown",
      expectStage: false,
      expectCat: false,
      expectCode: false,
    },
    {
      name: "accepted_outcome_strips_all",
      deliverEvidence: { kind: "receipt", request_sent: false, pre_send_stage: "authenticate", auth_error_category: "auth_connect_failed", rpc_error_code: -32603 },
      outcome: "accepted",
      expectStage: false,
      expectCat: false,
      expectCode: false,
    },
  ];

  for (const tc of negCases) {
    const dir = mkdtempSync(path.join(os.tmpdir(), "wsf-auth-gate-neg-"));
    const store = new MessageStore({ filePath: path.join(dir, "core.sqlite") });
    const adapter = {
      submissionTracking: true,
      async deliver(input) {
        return {
          delivery_id: input.delivery.delivery_id,
          target_key: identityKey(input.target),
          outcome: tc.outcome,
          evidence: tc.deliverEvidence,
        };
      },
      async query(input) {
        return {
          delivery_id: input.delivery.delivery_id,
          target_key: identityKey(input.target),
          outcome: "busy",
          evidence: { kind: "receipt", request_sent: false, pre_send_stage: "authenticate", auth_error_category: "auth_rejected", rpc_error_code: -32603 },
        };
      },
    };
    const core = new CommunicationCore({
      store,
      adapters: new Map([["wsf-gate-adapter", adapter]]),
      principals: new Map([["p", { id: "p", identity: caller, allowed_targets: ["wsf-gate"], allowed_origins: ["agent_message"] }]]),
      targets: [wsfTarget],
      maxAttempts: 1,
    });
    t.after(async () => {
      await core.close();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    });

    const sent = await core.sendMessage({ principal_id: "p" }, {
      caller,
      origin: { kind: "agent_message", channel: "antigravity", source_ref: caller.conversation_id },
      target: { machine_id: "training", host: "windsurf", surface: "desktop", conversation_id: "alpha-session" },
      text: `neg ${tc.name}`,
      dedupe_key: `wsf-auth-neg-${tc.name}`,
    });
    await core.drain();
    const msg = await core.getMessage({ principal_id: "p" }, { caller, message_id: sent.message.message_id });
    const ev = msg.delivery.evidence.evidence;
    assert.equal(Object.hasOwn(ev, "pre_send_stage"), Boolean(tc.expectStage), `stage presence in ${tc.name}`);
    if (tc.expectStage) assert.equal(ev.pre_send_stage, tc.expectStage, tc.name);
    assert.equal(Object.hasOwn(ev, "auth_error_category"), tc.expectCat, `category presence in ${tc.name}`);
    assert.equal(Object.hasOwn(ev, "rpc_error_code"), tc.expectCode, `code presence in ${tc.name}`);

    // query 路径也绝不能写入两字段
    store.updateDelivery(sent.delivery.delivery_id, { status: "unknown" });
    await core.dispatchPending();
    await core.drain();
    const afterQ = await core.getMessage({ principal_id: "p" }, { caller, message_id: sent.message.message_id });
    assert.equal(Object.hasOwn(afterQ.delivery.evidence.evidence, "pre_send_stage"), false, `query stage in ${tc.name}`);
    assert.equal(Object.hasOwn(afterQ.delivery.evidence.evidence, "auth_error_category"), false, `query cat in ${tc.name}`);
    assert.equal(Object.hasOwn(afterQ.delivery.evidence.evidence, "rpc_error_code"), false, `query code in ${tc.name}`);
  }

  // 并发合并连接在 authenticate 失败时共享同一脱敏分类与错误码
  const env = createWsfEnv(t, { withSession: true, withAuth: true });
  const transport = new WindsurfAcpTransport({
    appDataDir: env.root,
    devinBinaryPath: env.binPath,
    settleDelayMs: 0,
    spawnProcess: () => createFakeAcpChild({
      mode: "fail_authenticate",
      authError: { code: -32603, message: "Connection failed: proxy unreachable secret-host-leak" },
    }),
  });
  const realExec = transport.execute;
  transport.execute = async (file, args, options) => {
    if (args[0] === "daemon" && args[1] === "status") {
      return { stdout: "Daemon running (PID 1234), 1 session(s) loaded", stderr: "" };
    }
    return realExec(file, args, options);
  };
  t.after(() => transport.close());
  const detailsA = [];
  const detailsB = [];
  await Promise.all([
    transport.clientForTarget({ host: "windsurf", surface: "desktop", conversation_id: "alpha-session" }, {
      onUnavailable: (stage, detail) => detailsA.push({ stage, detail }),
    }),
    transport.clientForTarget({ host: "windsurf", surface: "desktop", conversation_id: "alpha-session" }, {
      onUnavailable: (stage, detail) => detailsB.push({ stage, detail }),
    }),
  ]);
  assert.deepEqual(detailsA, [{ stage: "authenticate", detail: { auth_error_category: "auth_connect_failed", rpc_error_code: -32603 } }]);
  assert.deepEqual(detailsB, [{ stage: "authenticate", detail: { auth_error_category: "auth_connect_failed", rpc_error_code: -32603 } }]);
});

test("Core WSF deliver 捕获真实 onRequestStarted 后，矛盾返回 busy/failed_before_send/request_sent=false 一律拒收为 unknown、不回 prepared、不落三字段，正常已开始成功不变", async t => {
  const caller = { machine_id: "training", host: "antigravity", surface: "desktop", conversation_id: "sender-conv" };
  const wsfTarget = {
    machine_id: "training", host: "windsurf", surface: "desktop", conversation_id: "alpha-session",
    binding_id: "wsf-hook-gate", binding_generation: 1, adapter_id: "wsf-hook-adapter", capabilities: { next_model_boundary: true },
  };

  for (const contradictory of [
    {
      name: "started_then_busy_request_sent_false_with_auth_fields",
      reply: input => ({
        delivery_id: input.delivery.delivery_id,
        target_key: identityKey(input.target),
        outcome: "busy",
        evidence: {
          kind: "receipt",
          request_sent: false,
          pre_send_stage: "authenticate",
          auth_error_category: "auth_connect_failed",
          rpc_error_code: -32603,
        },
      }),
    },
    {
      name: "started_then_failed_before_send",
      reply: input => ({
        delivery_id: input.delivery.delivery_id,
        target_key: identityKey(input.target),
        outcome: "failed_before_send",
        evidence: {
          kind: "receipt",
          request_sent: false,
          pre_send_stage: "authenticate",
          auth_error_category: "auth_rejected",
          rpc_error_code: -32603,
        },
      }),
    },
    {
      name: "started_then_accepted_with_false_request_sent",
      reply: input => ({
        delivery_id: input.delivery.delivery_id,
        target_key: identityKey(input.target),
        outcome: "accepted",
        evidence: { kind: "receipt", request_sent: false },
      }),
    },
  ]) {
    const dir = mkdtempSync(path.join(os.tmpdir(), "wsf-hook-gate-"));
    const sqlitePath = path.join(dir, "core.sqlite");
    const store = new MessageStore({ filePath: sqlitePath });
    let deliverCalls = 0;
    let queryCalls = 0;
    const adapter = {
      submissionTracking: true,
      async deliver(input) {
        deliverCalls += 1;
        await input.onRequestStarted();
        return contradictory.reply(input);
      },
      async query(input) {
        queryCalls += 1;
        return {
          delivery_id: input.delivery.delivery_id,
          target_key: identityKey(input.target),
          outcome: "unknown",
        };
      },
    };
    const core = new CommunicationCore({
      store,
      adapters: new Map([["wsf-hook-adapter", adapter]]),
      principals: new Map([["p", { id: "p", identity: caller, allowed_targets: ["wsf-hook-gate"], allowed_origins: ["agent_message"] }]]),
      targets: [wsfTarget],
      maxAttempts: 3,
    });
    t.after(async () => {
      await core.close();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    });

    const sent = await core.sendMessage({ principal_id: "p" }, {
      caller,
      origin: { kind: "agent_message", channel: "antigravity", source_ref: caller.conversation_id },
      target: { machine_id: "training", host: "windsurf", surface: "desktop", conversation_id: "alpha-session" },
      text: `hook gate ${contradictory.name}`,
      dedupe_key: `wsf-hook-${contradictory.name}`,
    });
    await core.drain();
    const msg = await core.getMessage({ principal_id: "p" }, { caller, message_id: sent.message.message_id });
    assert.equal(msg.delivery.status, "unknown", `${contradictory.name} must become unknown, never prepared`);
    assert.equal(msg.delivery.error?.code, "invalid_adapter_result", contradictory.name);
    assert.equal(deliverCalls, 1, `${contradictory.name} must not retry deliver`);
    const ev = msg.delivery.evidence?.evidence ?? {};
    assert.equal(Object.hasOwn(ev, "request_sent"), false, `${contradictory.name} must not store request_sent`);
    assert.equal(Object.hasOwn(ev, "pre_send_stage"), false, `${contradictory.name} must not store pre_send_stage`);
    assert.equal(Object.hasOwn(ev, "auth_error_category"), false, `${contradictory.name} must not store auth_error_category`);
    assert.equal(Object.hasOwn(ev, "rpc_error_code"), false, `${contradictory.name} must not store rpc_error_code`);

    const sqliteRaw = readFileSync(sqlitePath).toString("latin1");
    for (const forbidden of ["pre_send_stage", "auth_error_category", "rpc_error_code", "auth_connect_failed", "auth_rejected", "-32603"]) {
      assert.equal(sqliteRaw.includes(forbidden), false, `sqlite must not persist ${forbidden} for ${contradictory.name}`);
    }

    // 再次 dispatchPending 只允许走 query，绝不再次调用 deliver
    await core.dispatchPending();
    await core.drain();
    assert.equal(deliverCalls, 1, `${contradictory.name} must never re-deliver after dispatchPending`);
    assert.ok(queryCalls >= 1, `${contradictory.name} should query unknown delivery`);
  }

  // 对照正例：真实调 onRequestStarted 后正常返回 accepted 照常成功落账
  {
    const dir = mkdtempSync(path.join(os.tmpdir(), "wsf-hook-ok-"));
    const store = new MessageStore({ filePath: path.join(dir, "core.sqlite") });
    let deliverCalls = 0;
    const adapter = {
      submissionTracking: true,
      async deliver(input) {
        deliverCalls += 1;
        await input.onRequestStarted();
        return {
          delivery_id: input.delivery.delivery_id,
          target_key: identityKey(input.target),
          outcome: "accepted",
          evidence: { kind: "receipt", connector_id: "devin-cli", connection_id: "conn-1", protocol_version: 2 },
        };
      },
      async query() { assert.fail("accepted delivery must not query"); },
    };
    const core = new CommunicationCore({
      store,
      adapters: new Map([["wsf-hook-adapter", adapter]]),
      principals: new Map([["p", { id: "p", identity: caller, allowed_targets: ["wsf-hook-gate"], allowed_origins: ["agent_message"] }]]),
      targets: [wsfTarget],
      maxAttempts: 2,
    });
    t.after(async () => {
      await core.close();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    });
    const sent = await core.sendMessage({ principal_id: "p" }, {
      caller,
      origin: { kind: "agent_message", channel: "antigravity", source_ref: caller.conversation_id },
      target: { machine_id: "training", host: "windsurf", surface: "desktop", conversation_id: "alpha-session" },
      text: "hook ok accepted",
      dedupe_key: "wsf-hook-ok-accepted",
    });
    await core.drain();
    const msg = await core.getMessage({ principal_id: "p" }, { caller, message_id: sent.message.message_id });
    assert.equal(msg.delivery.status, "accepted");
    assert.equal(deliverCalls, 1);
  }
});

test("WindsurfAcpTransport 注入同源只读 IDE 代理、WINDSURF_API_SERVER_URL 与 initialize clientEnvironment，父环境优先、畸形代理安全忽略且零泄漏", async t => {
  const SYNTH_PROXY = "http://127.0.0.1:47899";
  const SYNTH_WINDSURF_DOMAIN = "https://server.self-serve.windsurf.com";

  // 1. readIdeProxyEnv & buildWindsurfChildEnv 单元测试
  const env = createWsfEnv(t, { withSession: true, withAuth: true });
  writeFileSync(
    path.join(env.userDataDir, "settings.json"),
    `{\n  // synthetic IDE proxy\n  "http.proxy": "${SYNTH_PROXY}",\n  "http.noProxy": ["localhost", " 127.0.0.1 "],\n}\n`,
    "utf8",
  );
  const stateDb = new DatabaseSync(path.join(env.userDataDir, "globalStorage", "state.vscdb"));
  stateDb.prepare("UPDATE ItemTable SET value = ? WHERE key = 'windsurfAuthStatus'").run(
    JSON.stringify({ apiKey: "sk-synthetic-secret-token-should-never-leak", apiServerUrl: SYNTH_WINDSURF_DOMAIN }),
  );
  stateDb.close();

  const ideProxy = await readIdeProxyEnv(env.userDataDir, {});
  assert.deepEqual(ideProxy, {
    HTTP_PROXY: SYNTH_PROXY,
    HTTPS_PROXY: SYNTH_PROXY,
    NO_PROXY: "localhost,127.0.0.1",
  });
  const parentWins = await readIdeProxyEnv(env.userDataDir, {
    HTTPS_PROXY: "http://127.0.0.1:19999",
    NO_PROXY: "example.local",
  });
  assert.deepEqual(parentWins, {});

  const built = buildWindsurfChildEnv({
    parentEnv: { ACP_BACKEND: "windsurf", CUSTOM_KEEP: "1" },
    ideProxyEnv: ideProxy,
    apiServerUrl: SYNTH_WINDSURF_DOMAIN,
  });
  assert.equal(Object.hasOwn(built, "ACP_BACKEND"), false, "ACP_BACKEND must remain deleted");
  assert.equal(built.CUSTOM_KEEP, "1");
  assert.equal(built.HTTP_PROXY, SYNTH_PROXY);
  assert.equal(built.HTTPS_PROXY, SYNTH_PROXY);
  assert.equal(built.NO_PROXY, "localhost,127.0.0.1");
  assert.equal(built.WINDSURF_API_SERVER_URL, SYNTH_WINDSURF_DOMAIN);

  // 畸形代理 URL 安全忽略
  const badDir = mkdtempSync(path.join(os.tmpdir(), "wsf-bad-proxy-"));
  t.after(() => rmSync(badDir, { recursive: true, force: true }));
  writeFileSync(path.join(badDir, "settings.json"), JSON.stringify({ "http.proxy": "ftp://bad host:99999" }), "utf8");
  assert.deepEqual(await readIdeProxyEnv(badDir, {}), {});

  // 2. createDevinSessionClient.initialize 校验非法 clientEnvironment
  {
    const badClient = createDevinSessionClient({
      connectorId: "devin-cli",
      sessionId: "alpha-session",
      cwd: env.root,
      sendLine: async () => assert.fail("invalid clientEnvironment must fail before send"),
    });
    const badInit = await badClient.initialize({
      clientEnvironment: { acpBackend: "windsurf", apiKey: "bad\nkey", apiServerUrl: SYNTH_WINDSURF_DOMAIN },
    });
    assert.equal(badInit.outcome, "failed_before_send");
    assert.equal(badInit.reason, "invalid_client_environment");
    badClient.close();
  }

  // 3. 端到端验证：子进程收到 IDE 代理 + WINDSURF_API_SERVER_URL，initialize 收到 clientEnvironment，成功投递且零泄漏至 core.sqlite
  let capturedSpawnEnv = null;
  let capturedInitMeta = null;
  let capturedAuthMeta = null;
  const transport = new WindsurfAcpTransport({
    appDataDir: env.root,
    devinBinaryPath: env.binPath,
    settleDelayMs: 0,
    parentEnv: { PATH: process.env.PATH ?? "", ACP_BACKEND: "windsurf" },
    spawnProcess: (_bin, _args, opts) => {
      capturedSpawnEnv = { ...opts.env };
      const child = new EventEmitter();
      child.stdin = new PassThrough();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.killed = false;
      child.kill = () => {
        if (!child.killed) {
          child.killed = true;
          queueMicrotask(() => {
            child.stdout.end();
            child.stderr.end();
            child.emit("exit", 0);
            child.emit("close", 0);
          });
        }
      };
      let buf = "";
      child.stdin.on("data", chunk => {
        buf += chunk.toString("utf8");
        let nl;
        while ((nl = buf.indexOf("\n")) !== -1) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line) continue;
          const msg = JSON.parse(line);
          const reply = payload => child.stdout.write(`${JSON.stringify(payload)}\n`);
          if (msg.method === "initialize") {
            capturedInitMeta = msg.params?._meta ?? null;
            reply({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                protocolVersion: 1,
                agentCapabilities: { loadSession: true, _meta: { "cognition.ai/daemon": true, "cognition.ai/midTurnPrompts": true } },
                _meta: { "cognition.ai/daemon": { protocolVersion: 2, pid: 1234 } },
              },
            });
          } else if (msg.method === "authenticate") {
            capturedAuthMeta = msg.params?._meta ?? null;
            reply({ jsonrpc: "2.0", id: msg.id, result: {} });
          } else if (msg.method === "session/load") {
            reply({ jsonrpc: "2.0", id: msg.id, result: {} });
          } else if (msg.method === "session/prompt") {
            reply({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
          }
        }
      });
      return child;
    },
  });
  const realExec = transport.execute;
  transport.execute = async (file, args, options) => {
    if (args[0] === "daemon" && args[1] === "status") {
      return { stdout: "Daemon running (PID 1234), 1 session(s) loaded", stderr: "" };
    }
    return realExec(file, args, options);
  };
  t.after(() => transport.close());

  const adapter = new WindsurfAcpDeliveryAdapter({
    clientForTarget: (target, ctx) => transport.clientForTarget(target, ctx),
    verifyPersistedDelivery: (target, ctx) => transport.verifyPersistedDelivery(target, ctx),
  });
  const { core, caller, target, sqlitePath } = makeCoreAndDeliver(t, adapter);
  const sent = await core.sendMessage({ principal_id: "caller-p" }, {
    caller,
    origin: { kind: "agent_message", channel: "antigravity", source_ref: caller.conversation_id },
    target: { machine_id: target.machine_id, host: target.host, surface: target.surface, conversation_id: target.conversation_id },
    text: "proxy + domain + clientEnvironment e2e",
    dedupe_key: "wsf-proxy-domain-clientenv-1",
  });
  await core.drain();
  const readBack = await core.getMessage({ principal_id: "caller-p" }, { caller, message_id: sent.message.message_id });
  assert.equal(readBack.delivery.status, "accepted");
  assert.equal(capturedSpawnEnv.HTTP_PROXY, SYNTH_PROXY);
  assert.equal(capturedSpawnEnv.HTTPS_PROXY, SYNTH_PROXY);
  assert.equal(capturedSpawnEnv.NO_PROXY, "localhost,127.0.0.1");
  assert.equal(capturedSpawnEnv.WINDSURF_API_SERVER_URL, SYNTH_WINDSURF_DOMAIN);
  assert.equal(Object.hasOwn(capturedSpawnEnv, "ACP_BACKEND"), false);
  assert.deepEqual(capturedInitMeta, {
    "cognition.ai/clientEnvironment": {
      acpBackend: "windsurf",
      apiKey: "sk-synthetic-secret-token-should-never-leak",
      apiServerUrl: SYNTH_WINDSURF_DOMAIN,
    },
  });
  assert.deepEqual(capturedAuthMeta, {
    api_key: "sk-synthetic-secret-token-should-never-leak",
    api_server_url: SYNTH_WINDSURF_DOMAIN,
  });

  const sqliteRaw = readFileSync(sqlitePath).toString("latin1");
  const apiRaw = JSON.stringify(readBack);
  for (const secret of ["sk-synthetic-secret-token", "47899", SYNTH_PROXY, SYNTH_WINDSURF_DOMAIN]) {
    assert.equal(apiRaw.includes(secret), false, `api must not leak ${secret}`);
    assert.equal(sqliteRaw.includes(secret), false, `sqlite must not leak ${secret}`);
  }
});

test("WindsurfAcpTransport 在运行中 daemon 与 state.vscdb 域名漂移时自动双向对齐重连，拒绝畸形 daemon URL、不吞真实 auth_rejected 且零泄漏", async t => {
  const CODEIUM_URL = "https://server.codeium.com";
  const SELF_SERVE_URL = "https://server.self-serve.windsurf.com";
  const SECRET_KEY = "sk-synthetic-secret-token-should-never-leak";

  // 0. buildWindsurfChildEnv omit/override 大小写无关覆盖
  {
    const omitted = buildWindsurfChildEnv({
      parentEnv: { windsurf_api_server_url: SELF_SERVE_URL, KEEP: "yes" },
      apiServerUrl: SELF_SERVE_URL,
      omitApiServerUrl: true,
    });
    assert.equal(omitted.KEEP, "yes");
    assert.equal(Object.keys(omitted).some(k => k.toUpperCase() === "WINDSURF_API_SERVER_URL"), false);

    const overridden = buildWindsurfChildEnv({
      parentEnv: { windsurf_api_server_url: CODEIUM_URL },
      apiServerUrl: SELF_SERVE_URL,
      overrideApiServerUrl: true,
    });
    assert.equal(overridden.WINDSURF_API_SERVER_URL, SELF_SERVE_URL);
    assert.equal(Object.keys(overridden).filter(k => k.toUpperCase() === "WINDSURF_API_SERVER_URL").length, 1);
  }

  function makeDriftChild({ daemonUrl, advertisedDaemonUrl = daemonUrl, authError = null, spawnRecord }) {
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.killed = false;
    child.kill = () => {
      if (!child.killed) {
        child.killed = true;
        queueMicrotask(() => {
          child.stdout.end();
          child.stderr.end();
          child.emit("exit", 0);
          child.emit("close", 0);
        });
      }
    };
    const requestedUrl = spawnRecord.envUrl ?? CODEIUM_URL;
    const isMatched = requestedUrl === daemonUrl;
    let buf = "";
    child.stdin.on("data", chunk => {
      buf += chunk.toString("utf8");
      let nl;
      while ((nl = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        const reply = payload => child.stdout.write(`${JSON.stringify(payload)}\n`);
        if (msg.method === "initialize") {
          spawnRecord.initMeta = msg.params?._meta ?? null;
          if (!isMatched) {
            child.stderr.write("devin acp: the daemon does not serve this client's API server; serving in-process\n");
            reply({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                protocolVersion: 1,
                agentCapabilities: { loadSession: true },
              },
            });
            continue;
          }
          reply({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              protocolVersion: 1,
              agentCapabilities: { loadSession: true, _meta: { "cognition.ai/daemon": true, "cognition.ai/midTurnPrompts": true } },
              _meta: { "cognition.ai/daemon": { protocolVersion: 2, pid: 4820, apiServerUrl: advertisedDaemonUrl } },
            },
          });
        } else if (msg.method === "authenticate") {
          spawnRecord.authMeta = msg.params?._meta ?? null;
          if (authError) {
            reply({ jsonrpc: "2.0", id: msg.id, error: authError });
            continue;
          }
          if (msg.params?._meta?.api_server_url !== daemonUrl) {
            reply({
              jsonrpc: "2.0",
              id: msg.id,
              error: {
                code: -32603,
                message: `Authentication failed: this login is for ${msg.params?._meta?.api_server_url}, and this connection uses ${daemonUrl}`,
              },
            });
            continue;
          }
          reply({ jsonrpc: "2.0", id: msg.id, result: {} });
        } else if (msg.method === "session/load") {
          reply({ jsonrpc: "2.0", id: msg.id, result: {} });
        } else if (msg.method === "session/prompt") {
          reply({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
        }
      }
    });
    return child;
  }

  async function runDriftScenario({ label, stateUrl, daemonUrl, advertisedDaemonUrl = daemonUrl, authError = null, parentEnv = { PATH: process.env.PATH ?? "" } }) {
    const env = createWsfEnv(t, { withSession: true, withAuth: true });
    const stateDb = new DatabaseSync(path.join(env.userDataDir, "globalStorage", "state.vscdb"));
    stateDb.prepare("UPDATE ItemTable SET value = ? WHERE key = 'windsurfAuthStatus'").run(
      JSON.stringify({ apiKey: SECRET_KEY, apiServerUrl: stateUrl }),
    );
    stateDb.close();

    const spawns = [];
    const transport = new WindsurfAcpTransport({
      appDataDir: env.root,
      devinBinaryPath: env.binPath,
      settleDelayMs: 0,
      parentEnv,
      spawnProcess: (_bin, args, opts) => {
        const rec = { args: [...args], envUrl: opts.env.WINDSURF_API_SERVER_URL ?? null, initMeta: null, authMeta: null };
        spawns.push(rec);
        return makeDriftChild({ daemonUrl, advertisedDaemonUrl, authError, spawnRecord: rec });
      },
    });
    const realExec = transport.execute;
    transport.execute = async (file, args, options) => {
      if (args[0] === "daemon" && args[1] === "status") {
        return { stdout: "Daemon running (PID 4820), 2 session(s) loaded", stderr: "" };
      }
      return realExec(file, args, options);
    };
    t.after(() => transport.close());

    const adapter = new WindsurfAcpDeliveryAdapter({
      clientForTarget: (target, ctx) => transport.clientForTarget(target, ctx),
      verifyPersistedDelivery: (target, ctx) => transport.verifyPersistedDelivery(target, ctx),
    });
    const { core, caller, target, sqlitePath } = makeCoreAndDeliver(t, adapter);
    const sent = await core.sendMessage({ principal_id: "caller-p" }, {
      caller,
      origin: { kind: "agent_message", channel: "antigravity", source_ref: caller.conversation_id },
      target: { machine_id: target.machine_id, host: target.host, surface: target.surface, conversation_id: target.conversation_id },
      text: `drift scenario ${label}`,
      dedupe_key: `wsf-drift-${label}`,
    });
    await core.drain();
    const readBack = await core.getMessage({ principal_id: "caller-p" }, { caller, message_id: sent.message.message_id });
    return { readBack, spawns, sqlitePath };
  }

  // 1. 正例 A（今日开发机切号）：state.vscdb=self-serve, daemon=codeium.com -> 自动省略冲突 URL 与 clientEnvironment 重连并按 daemon 域名鉴权成功
  {
    const { readBack, spawns, sqlitePath } = await runDriftScenario({
      label: "forward",
      stateUrl: SELF_SERVE_URL,
      daemonUrl: CODEIUM_URL,
    });
    assert.equal(readBack.delivery.status, "accepted");
    assert.equal(spawns.length, 2, "initial mismatch + 1 daemon-aligned reconnect");
    assert.equal(spawns[0].envUrl, SELF_SERVE_URL);
    assert.equal(spawns[0].initMeta?.["cognition.ai/clientEnvironment"]?.apiServerUrl, SELF_SERVE_URL);
    assert.equal(spawns[1].envUrl, null, "reconnect must omit conflicting WINDSURF_API_SERVER_URL");
    assert.equal(spawns[1].initMeta, null, "reconnect must omit conflicting clientEnvironment");
    assert.deepEqual(spawns[1].authMeta, { api_key: SECRET_KEY, api_server_url: CODEIUM_URL });
    const apiRaw = JSON.stringify(readBack);
    const sqliteRaw = readFileSync(sqlitePath).toString("latin1");
    for (const secret of [SECRET_KEY, CODEIUM_URL, SELF_SERVE_URL]) {
      assert.equal(apiRaw.includes(secret), false, `api must not leak ${secret}`);
      assert.equal(sqliteRaw.includes(secret), false, `sqlite must not leak ${secret}`);
    }
  }

  // 2. 正例 B（反向切号）：state.vscdb=codeium.com, daemon=self-serve -> 自动切至 self-serve 域重连成功
  {
    const { readBack, spawns } = await runDriftScenario({
      label: "reverse",
      stateUrl: CODEIUM_URL,
      daemonUrl: SELF_SERVE_URL,
    });
    assert.equal(readBack.delivery.status, "accepted");
    assert.equal(spawns.length, 3, "initial + omit default + explicit self-serve");
    assert.equal(spawns[2].envUrl, SELF_SERVE_URL);
    assert.equal(spawns[2].initMeta, null);
    assert.deepEqual(spawns[2].authMeta, { api_key: SECRET_KEY, api_server_url: SELF_SERVE_URL });
  }

  // 3. 反例 C：daemon 声明畸形 apiServerUrl（file://）时被忽略，安全回落至 state.vscdb 合法 URL
  {
    const { readBack, spawns } = await runDriftScenario({
      label: "bad-daemon-url",
      stateUrl: SELF_SERVE_URL,
      daemonUrl: SELF_SERVE_URL,
      advertisedDaemonUrl: "file:///C:/secret/evil",
    });
    assert.equal(readBack.delivery.status, "accepted");
    assert.equal(spawns.length, 1);
    assert.equal(spawns[0].authMeta.api_server_url, SELF_SERVE_URL);
  }

  // 4. 反例 D：对齐连上 daemon 后 authenticate 返回真实 auth_rejected -> 立即停止不继续盲试并保留精确脱敏诊断
  {
    const { readBack, spawns, sqlitePath } = await runDriftScenario({
      label: "auth-rejected",
      stateUrl: SELF_SERVE_URL,
      daemonUrl: CODEIUM_URL,
      authError: { code: -32603, message: "Authentication failed: API key rejected (raw-secret-999)" },
    });
    assert.equal(readBack.delivery.status, "prepared");
    assert.equal(readBack.delivery.evidence.outcome, "busy");
    assert.equal(readBack.delivery.evidence.evidence.pre_send_stage, "authenticate");
    assert.equal(readBack.delivery.evidence.evidence.auth_error_category, "auth_rejected");
    assert.equal(readBack.delivery.evidence.evidence.rpc_error_code, -32603);
    assert.equal(spawns.length, 2, "must stop immediately after real authenticate rejection");
    const sqliteRaw = readFileSync(sqlitePath).toString("latin1");
    assert.equal(sqliteRaw.includes("raw-secret-999"), false);
    assert.equal(sqliteRaw.includes(SECRET_KEY), false);
  }
});
