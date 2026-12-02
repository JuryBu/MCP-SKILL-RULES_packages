import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { spawn } from "node:child_process";
import test from "node:test";

const EXPECTED_HINT = "本机 QQ/OneBot 当前不可用；跨机协作请改用交流核心（communication_send_message / communication_board），默认走双云中转无需 QQ。";

async function findUnusedPort() {
  const srv = http.createServer();
  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const { port } = srv.address();
  await new Promise((resolve) => srv.close(resolve));
  return port;
}

function createBinding(rootDir) {
  const bindingPath = path.join(rootDir, "binding.json");
  fs.writeFileSync(bindingPath, `${JSON.stringify({
    schemaVersion: 2,
    bindingName: "cloud-relay-hint-test",
    expectedSelfId: "100001",
    expectedNickname: "DevBot",
    groupId: "900001",
    groupName: "ExampleGroup",
    expectedMemberCount: 3,
    allowedEvents: ["test"],
    minimumHeartbeatMinutes: 5,
    dedupeRetentionDays: 30,
    requireGroupIdentityCheckBeforeSend: true,
    requireMessageVerification: true,
    controlPlane: {
      enabled: true,
      machineIngressEnabled: true,
      localMachine: "development",
      trustedPeerQq: "200002",
      defaultTargetKey: "owner_group",
      targets: {
        owner_group: {
          type: "group",
          id: "800001",
          name: "TestOwnerGroup",
          expectedMemberCount: 3,
        },
        owner_private: {
          type: "private",
          id: "700001",
          name: "TestOwner",
        },
      },
    },
  }, null, 2)}\n`, "utf8");

  const relayConfigPath = path.join(rootDir, "relay-groups.json");
  fs.writeFileSync(relayConfigPath, `${JSON.stringify({
    schemaVersion: 1,
    local_machine_id: "development",
    expected_self_id: "100001",
    limits: {
      max_frame_chars: 1800,
      max_sends_per_minute_per_group: 20,
      max_recipients_per_frame: 16,
      max_history_pages_per_poll: 10,
    },
    peers: {
      training: { qq_id: "200002", enabled: true, display_name: "TrainingMachine" },
    },
    relays: {
      "qq-training-v2": {
        channel: "qq",
        group_id: "910002",
        expected_group_name: "RelayV2",
        generation: 2,
        enabled: true,
        role: "active_write",
        target_machine: "training",
      },
    },
  }, null, 2)}\n`, "utf8");

  return { bindingPath, relayConfigPath };
}

function startMcpWithEnv({ oneBotUrl, rootDir, extraEnv = {} }) {
  const { bindingPath, relayConfigPath } = createBinding(rootDir);
  const child = spawn(process.execPath, [path.resolve("src", "index.mjs")], {
    cwd: path.resolve("."),
    env: {
      ...process.env,
      NAPCAT_HTTP_URL: oneBotUrl,
      NAPCAT_ACCESS_TOKEN: "test-token-only",
      NAPCAT_HTTP_TIMEOUT_MS: "1200",
      NAPCAT_MCP_BINDING_PATH: bindingPath,
      NAPCAT_MCP_STATE_PATH: path.join(rootDir, "state.json"),
      NAPCAT_TASK_REGISTRY_PATH: path.join(rootDir, "task-registry.json"),
      NAPCAT_CONTROL_STATE_PATH: path.join(rootDir, "control-state.json"),
      NAPCAT_RELAY_CONFIG_PATH: relayConfigPath,
      NAPCAT_RELAY_STATE_PATH: path.join(rootDir, "comm-relay-state.json"),
      NAPCAT_TASK_ROUTER_AUTOSTART: "0",
      ...extraEnv,
    },
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });

  const pending = new Map();
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
  const rl = readline.createInterface({ input: child.stdout });
  rl.on("line", (line) => {
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    if (msg.id !== undefined && pending.has(String(msg.id))) {
      pending.get(String(msg.id))(msg);
      pending.delete(String(msg.id));
    }
  });

  let nextId = 1;
  function request(method, params, timeoutMs = 10000) {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(String(id));
        reject(new Error(`MCP timeout: ${method}\n${stderr}`));
      }, timeoutMs);
      pending.set(String(id), (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  }

  async function init() {
    await request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "cloud-relay-hint-test", version: "1.0.0" },
    });
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
  }

  async function close() {
    child.stdin.end();
    await new Promise((resolve) => {
      const timer = setTimeout(() => { child.kill(); resolve(); }, 3000);
      child.once("exit", () => { clearTimeout(timer); resolve(); });
    });
  }

  return { init, request, close };
}

function payloadOf(resp) {
  assert.equal(resp.error, undefined);
  return JSON.parse(resp.result.content[0].text);
}

test("ordinary NapCat tools attach cloudRelayHint when OneBot is unreachable, while relay fallback tools NEVER attach it", async (t) => {
  const deadPort = await findUnusedPort();
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "napcat-cloud-hint-offline-"));
  const server = startMcpWithEnv({
    oneBotUrl: `http://127.0.0.1:${deadPort}`,
    rootDir,
    extraEnv: {
      NAPCAT_RELAY_TRUSTED_CORE_ENTRYPOINT: "1",
    },
  });
  t.after(async () => {
    await server.close();
    fs.rmSync(rootDir, { recursive: true, force: true });
  });
  await server.init();

  // 1. napcat_status -> ready:false + cloudRelayHint
  const statusRes = payloadOf(await server.request("tools/call", {
    name: "napcat_status",
    arguments: {},
  }));
  assert.equal(statusRes.ok, true);
  assert.equal(statusRes.ready, false);
  assert.equal(statusRes.cloudRelayHint, EXPECTED_HINT);

  // 2. napcat_read_recent -> ONEBOT_NETWORK_ERROR + cloudRelayHint in both field and message
  const readResp = await server.request("tools/call", {
    name: "napcat_read_recent",
    arguments: { count: 5 },
  });
  assert.equal(readResp.result.isError, true);
  const readPayload = payloadOf(readResp);
  assert.equal(readPayload.ok, false);
  assert.equal(readPayload.code, "ONEBOT_NETWORK_ERROR");
  assert.equal(readPayload.cloudRelayHint, EXPECTED_HINT);
  assert.ok(readPayload.message.includes("默认走双云中转无需 QQ"));

  // 3. napcat_send_text -> ONEBOT_NETWORK_ERROR + cloudRelayHint
  const sendResp = await server.request("tools/call", {
    name: "napcat_send_text",
    arguments: { text: "hello", dedupe_key: "hint-send-1" },
  });
  assert.equal(sendResp.result.isError, true);
  const sendPayload = payloadOf(sendResp);
  assert.equal(sendPayload.code, "ONEBOT_NETWORK_ERROR");
  assert.equal(sendPayload.cloudRelayHint, EXPECTED_HINT);

  // 4. napcat_read_configured_recent -> ONEBOT_NETWORK_ERROR + cloudRelayHint
  const cfgReadResp = await server.request("tools/call", {
    name: "napcat_read_configured_recent",
    arguments: { target_key: "owner_group", count: 5 },
  });
  assert.equal(cfgReadResp.result.isError, true);
  const cfgReadPayload = payloadOf(cfgReadResp);
  assert.equal(cfgReadPayload.code, "ONEBOT_NETWORK_ERROR");
  assert.equal(cfgReadPayload.cloudRelayHint, EXPECTED_HINT);
  assert.ok(cfgReadPayload.message.includes("默认走双云中转无需 QQ"));

  // 5. RED-TEAM ANTI-LOOP: napcat_relay_* (cloud fallback internal channel) MUST NEVER attach cloudRelayHint!
  const relaySendResp = await server.request("tools/call", {
    name: "napcat_relay_send",
    arguments: {
      dedupe_key: "relay-fallback-no-hint-1",
      target_machine: "training",
      op: "message",
      source: "antigravity/desktop/test-src",
      recipients: ["antigravity/desktop/test-dst"],
      body: "test body",
    },
  });
  assert.equal(relaySendResp.result.isError, true);
  const relaySendPayload = payloadOf(relaySendResp);
  assert.equal(relaySendPayload.cloudRelayHint, undefined);
  assert.equal(relaySendPayload.message.includes("默认走双云中转无需 QQ"), false);

  const relayPollResp = await server.request("tools/call", {
    name: "napcat_relay_poll",
    arguments: {},
  });
  const relayPollPayload = payloadOf(relayPollResp);
  assert.equal(relayPollPayload.cloudRelayHint, undefined);
  assert.equal(JSON.stringify(relayPollPayload).includes("默认走双云中转无需 QQ"), false);

  const relayStatusResp = await server.request("tools/call", {
    name: "napcat_relay_status",
    arguments: { include_live_check: true },
  });
  const relayStatusPayload = payloadOf(relayStatusResp);
  assert.equal(relayStatusPayload.cloudRelayHint, undefined);
  assert.equal(JSON.stringify(relayStatusPayload).includes("默认走双云中转无需 QQ"), false);
});

test("napcat_status omits cloudRelayHint when OneBot is online and ready", async (t) => {
  const mockOneBot = http.createServer((req, res) => {
    const action = req.url?.replace(/^\/+/, "") || "";
    res.setHeader("content-type", "application/json");
    if (action === "get_status") {
      res.end(JSON.stringify({ status: "ok", retcode: 0, data: { online: true, good: true } }));
      return;
    }
    if (action === "get_login_info") {
      res.end(JSON.stringify({ status: "ok", retcode: 0, data: { user_id: 100001, nickname: "DevBot" } }));
      return;
    }
    if (action === "get_group_info") {
      res.end(JSON.stringify({
        status: "ok",
        retcode: 0,
        data: { group_id: 900001, group_name: "ExampleGroup", member_count: 3 },
      }));
      return;
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ status: "failed", retcode: 1404 }));
  });
  await new Promise((resolve) => mockOneBot.listen(0, "127.0.0.1", resolve));
  const { port } = mockOneBot.address();

  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "napcat-cloud-hint-online-"));
  const server = startMcpWithEnv({
    oneBotUrl: `http://127.0.0.1:${port}`,
    rootDir,
  });
  t.after(async () => {
    await server.close();
    await new Promise((resolve) => mockOneBot.close(resolve));
    fs.rmSync(rootDir, { recursive: true, force: true });
  });
  await server.init();

  const statusRes = payloadOf(await server.request("tools/call", {
    name: "napcat_status",
    arguments: {},
  }));
  assert.equal(statusRes.ok, true);
  assert.equal(statusRes.ready, true);
  assert.equal(statusRes.cloudRelayHint, undefined);
});

test("ordinary tools attach cloudRelayHint on NAPCAT_NOT_READY when OneBot HTTP is up but QQ is offline", async (t) => {
  const mockOneBot = http.createServer((req, res) => {
    const action = req.url?.replace(/^\/+/, "") || "";
    res.setHeader("content-type", "application/json");
    if (action === "get_status") {
      res.end(JSON.stringify({ status: "ok", retcode: 0, data: { online: false, good: false } }));
      return;
    }
    res.end(JSON.stringify({ status: "failed", retcode: 1404, message: "offline" }));
  });
  await new Promise((resolve) => mockOneBot.listen(0, "127.0.0.1", resolve));
  const { port } = mockOneBot.address();

  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "napcat-cloud-hint-notready-"));
  const server = startMcpWithEnv({
    oneBotUrl: `http://127.0.0.1:${port}`,
    rootDir,
  });
  t.after(async () => {
    await server.close();
    await new Promise((resolve) => mockOneBot.close(resolve));
    fs.rmSync(rootDir, { recursive: true, force: true });
  });
  await server.init();

  const statusRes = payloadOf(await server.request("tools/call", {
    name: "napcat_status",
    arguments: {},
  }));
  assert.equal(statusRes.ready, false);
  assert.equal(statusRes.cloudRelayHint, EXPECTED_HINT);

  const sendResp = await server.request("tools/call", {
    name: "napcat_send_text",
    arguments: { text: "hello offline", dedupe_key: "hint-notready-1" },
  });
  assert.equal(sendResp.result.isError, true);
  const sendPayload = payloadOf(sendResp);
  assert.equal(sendPayload.code, "NAPCAT_NOT_READY");
  assert.equal(sendPayload.cloudRelayHint, EXPECTED_HINT);
  assert.ok(sendPayload.message.includes("默认走双云中转无需 QQ"));
});
