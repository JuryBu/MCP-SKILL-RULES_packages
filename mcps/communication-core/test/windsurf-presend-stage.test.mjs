import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { CommunicationCore } from "../src/core.mjs";
import { MessageStore } from "../src/store.mjs";
import { identityKey } from "../src/contracts.mjs";
import { WINDSURF_PRE_SEND_STAGES, WindsurfAcpDeliveryAdapter } from "../src/adapters/windsurf-acp.mjs";
import { WindsurfAcpTransport } from "../src/transports/windsurf-acp-transport.mjs";

function createFakeAcpChild({ mode, stderr = "" } = {}) {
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
        if (mode === "fail_authenticate") {
          reply({ jsonrpc: "2.0", id: msg.id, error: { code: -32001, message: "auth rejected" } });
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
  return { core, store, caller, target };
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
});
