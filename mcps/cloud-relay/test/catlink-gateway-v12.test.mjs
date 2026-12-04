import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import {
  CATLINK_OP_PROFILE_SYNC,
  CATLINK_OWNER_ENTITY,
  CATLINK_RPC_ENTITY,
  CatLinkRpcClient,
  CatLinkRpcResponder,
  CloudRelayPool,
  CommunicationCoreBridge,
  LocalAppGateway,
  MemoryStoreMetadataBridge,
  NODE_STATES,
  ORIGIN_KINDS,
  RelayRingStore,
  computeSyncProof,
  computeSyncProofV2,
  decodeWsFrames,
  extractWorkspaceLabel,
  parseConversationListMarkdown,
  signClusterManifest,
  splitWorkspaceLabels,
} from "../src/index.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLOUD_RELAY_ROOT = path.resolve(__dirname, "..");

function findRelayServerBinary() {
  const exe = process.platform === "win32" ? "cat-relay-server.exe" : "cat-relay-server";
  const candidates = [
    process.env.CAT_RELAY_SERVER_BIN,
    path.join(os.tmpdir(), "cloud-relay-cargo-target", "release", exe),
    path.join(os.tmpdir(), "cloud-relay-cargo-target", "debug", exe),
    path.join(CLOUD_RELAY_ROOT, "relay-server", "target", "release", exe),
    path.join(CLOUD_RELAY_ROOT, "relay-server", "target", "debug", exe),
  ].filter(Boolean);
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return null;
}

async function startRealRelayNode({ binPath, nodeId, dataDir, clusterSecret }) {
  await fs.mkdir(dataDir, { recursive: true });
  const proc = spawn(
    binPath,
    [
      "--node-id",
      nodeId,
      "--listen",
      "127.0.0.1:0",
      "--data-dir",
      dataDir,
      "--cluster-secret",
      clusterSecret,
      "--priority",
      "100",
      "--worker-threads",
      "2",
    ],
    { stdio: ["ignore", "pipe", "pipe"], windowsHide: true }
  );

  const stderrLines = [];
  const rlErr = readline.createInterface({ input: proc.stderr });
  rlErr.on("line", (l) => stderrLines.push(l));

  const info = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timeout starting ${nodeId}: ${stderrLines.join(" | ")}`)), 10_000);
    const rlOut = readline.createInterface({ input: proc.stdout });
    rlOut.on("line", (line) => {
      try {
        const parsed = JSON.parse(line);
        if (parsed?.event === "listening") {
          clearTimeout(timer);
          rlOut.close();
          resolve(parsed);
        }
      } catch {}
    });
    proc.once("exit", (code) => {
      clearTimeout(timer);
      rlOut.close();
      reject(new Error(`${nodeId} exited (${code}): ${stderrLines.join(" | ")}`));
    });
  });

  const parts = String(info.listen).split(":");
  const port = Number(parts[parts.length - 1]);
  return {
    nodeId,
    port,
    certSha256: info.cert_sha256,
    descriptor: {
      node_id: nodeId,
      endpoints: [{ host: "127.0.0.1", port, high_bandwidth: true }],
      cert_sha256: info.cert_sha256,
      state: NODE_STATES.ACTIVE,
      priority: 100,
    },
    async stop() {
      rlErr.close();
      if (proc.exitCode === null) {
        proc.kill();
        await new Promise((r) => {
          const t = setTimeout(r, 2000);
          proc.once("exit", () => {
            clearTimeout(t);
            r();
          });
        });
      }
    },
  };
}

async function waitFor(fn, timeoutMs = 8000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const val = await fn();
    if (val) return val;
    await delay(30);
  }
  throw new Error("waitFor timeout");
}

async function openTestWsClient(port, authToken) {
  return await new Promise((resolve, reject) => {
    const sock = net.createConnection({ host: "127.0.0.1", port });
    const events = [];
    const decState = { buffer: Buffer.alloc(0) };
    let upgraded = false;
    let headerBuf = Buffer.alloc(0);
    const key = crypto.randomBytes(16).toString("base64");

    sock.once("error", reject);
    sock.once("connect", () => {
      sock.write(
        `GET /api/v1/ws?token=${encodeURIComponent(authToken)} HTTP/1.1\r\n` +
          `Host: 127.0.0.1:${port}\r\n` +
          `Upgrade: websocket\r\n` +
          `Connection: Upgrade\r\n` +
          `Sec-WebSocket-Key: ${key}\r\n` +
          `Sec-WebSocket-Version: 13\r\n\r\n`
      );
    });

    sock.on("data", (chunk) => {
      if (!upgraded) {
        headerBuf = Buffer.concat([headerBuf, chunk]);
        const idx = headerBuf.indexOf("\r\n\r\n");
        if (idx === -1) return;
        const head = headerBuf.subarray(0, idx).toString("utf8");
        if (!head.startsWith("HTTP/1.1 101")) {
          reject(new Error(`WS handshake failed: ${head}`));
          return;
        }
        upgraded = true;
        const rest = headerBuf.subarray(idx + 4);
        if (rest.length > 0) {
          for (const f of decodeWsFrames(decState, rest)) {
            if (f.opcode === 0x1) events.push(JSON.parse(f.payload.toString("utf8")));
          }
        }
        resolve({
          events,
          close() {
            sock.destroy();
          },
        });
        return;
      }
      for (const f of decodeWsFrames(decState, chunk)) {
        if (f.opcode === 0x1) {
          try {
            events.push(JSON.parse(f.payload.toString("utf8")));
          } catch {}
        }
      }
    });
  });
}

test("CatLink v1.2 MetadataBridge + Directory + Search: zero bare UUIDs, board stats merge, real async search_all, host/group/multi-term search & inbox dedupe", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "catlink-v12-dir-"));
  let currentSession = "sess-v1";
  let sessionExpiredOnce = false;
  let searchAllStarted = 0;
  let searchAllPolled = 0;

  const sampleMd = [
    "共找到 3 条对话：",
    "1. [antigravity] 自建多云常驻信道开发 … [titleTruncated]",
    "   ID: 11111111-2222-3333-4444-555555555555",
    "   更新时间: 2026-12-05T00:30:00+08:00 | 轮次: 120",
    "   工作区: C:\\demo-user\\projects\\cloud-relay-workspace",
    "2. [codex] 夜间模型训练脚本排查",
    "   ID: 22222222-3333-4444-5555-666666666666",
    "   更新时间: 2026-12-04T23:50:00+08:00 | 轮次: 18",
    "   工作区: C:\\demo-user\\projects\\training-kit",
    "3. [windsurf] 前端动效打磨新对话",
    "   ID: 33333333-4444-5555-6666-777777777777",
    "   更新时间: 2026-12-05T00:40:00+08:00 | 轮次: 5",
    "   关联工作区: C:\\demo-user\\projects\\catlink-ui",
  ].join("\n");

  const parsedQuick = parseConversationListMarkdown(sampleMd, "development");
  assert.equal(parsedQuick.length, 3);
  assert.equal(parsedQuick[0].workspace_label, "cloud-relay-workspace");
  assert.equal(extractWorkspaceLabel("\\\\?\\C:\\demo\\my-app\\"), "my-app");
  assert.deepEqual(splitWorkspaceLabels("C:\\demo\\repoA、C:\\demo\\repoB、repoC"), ["repoA", "repoB", "repoC"]);

  // Mock memory-store Streamable HTTP MCP server matching REAL async `search_all` -> `search_all_status` contract!
  const metaServer = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const rpc = JSON.parse(Buffer.concat(chunks).toString("utf8"));

    if (rpc.method === "initialize") {
      currentSession = `sess-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`;
      res.writeHead(200, { "Content-Type": "application/json", "mcp-session-id": currentSession });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { protocolVersion: "2024-11-05" } }));
      return;
    }
    if (rpc.method === "notifications/initialized") {
      res.writeHead(202, { "Content-Type": "application/json", "mcp-session-id": currentSession });
      res.end("{}");
      return;
    }

    const sid = req.headers["mcp-session-id"];
    if (!sid || sid !== currentSession) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Missing or invalid mcp-session-id" }));
      return;
    }

    if (!sessionExpiredOnce && rpc.params?.arguments?.action === "list") {
      sessionExpiredOnce = true;
      currentSession = "expired-force-reinit";
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Session expired" }));
      return;
    }

    if (rpc.params?.arguments?.action === "list") {
      res.writeHead(200, { "Content-Type": "application/json", "mcp-session-id": currentSession });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { content: [{ type: "text", text: sampleMd }] } }));
      return;
    }

    if (rpc.params?.arguments?.action === "search_all") {
      searchAllStarted += 1;
      // Real memory-store immediately returns { taskId, status: "running", results: [] }!
      res.writeHead(200, { "Content-Type": "application/json", "mcp-session-id": currentSession });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: rpc.id,
          result: {
            structuredContent: {
              taskId: "corpus-task-demo-01",
              status: "running",
              phase: "listing",
              results: [],
            },
          },
        })
      );
      return;
    }

    if (rpc.params?.arguments?.action === "search_all_status") {
      searchAllPolled += 1;
      assert.equal(rpc.params.arguments.taskId, "corpus-task-demo-01");
      res.writeHead(200, { "Content-Type": "application/json", "mcp-session-id": currentSession });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: rpc.id,
          result: {
            structuredContent: {
              taskId: "corpus-task-demo-01",
              status: "completed",
              results: [
                {
                  conversation: {
                    id: "99999999-aaaa-bbbb-cccc-dddddddddddd",
                    source: "cc",
                    title: "远古历史归档对话",
                    workspace: "C:\\demo-user\\projects\\legacy-archive",
                    updatedAt: "2026-10-01T10:00:00Z",
                  },
                  snippets: [{ text: "这里藏着老归档关键词：量子橘猫", round: 4 }],
                  latestMatchAt: "2026-10-01T10:00:00Z",
                },
              ],
            },
          },
        })
      );
      return;
    }

    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: {} }));
  });

  // Mock communication-core: shared contact includes a board (must NOT zero authoritative board stats!)
  const coreServer = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const rpc = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    const { name, arguments: args } = rpc.params;
    let structured = {};
    if (name === "communication_contacts") {
      structured = {
        contacts: [
          {
            entry_kind: "board",
            alias: "共享板别名",
            target: { machine_id: "development", board_id: "b-main-01" },
          },
          {
            entry_kind: "contact",
            alias: "云中转主线",
            note: "多云信道",
            group: "基础设施维护组",
            target: {
              machine_id: "development",
              host: "antigravity",
              surface: "desktop",
              conversation_id: "11111111-2222-3333-4444-555555555555",
            },
          },
        ],
      };
    } else if (name === "communication_list_conversations" && args.scope === "bindings") {
      structured = {
        targets: [
          {
            machine_id: "development",
            host: "codex",
            surface: "desktop",
            conversation_id: "22222222-3333-4444-5555-666666666666",
          },
          // Training machine has SAME ID as local dev conv 2222 -> MUST NOT cross-match local memory-store title!
          {
            machine_id: "training",
            host: "codex",
            surface: "cli",
            conversation_id: "22222222-3333-4444-5555-666666666666",
          },
          {
            machine_id: "training",
            host: "codex",
            surface: "cli",
            conversation_id: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
          },
        ],
      };
    } else if (name === "communication_list_conversations" && args.scope === "host") {
      if (args.host === "codex" && (!args.machine_id || args.machine_id === "development")) {
        structured = {
          conversations: [
            {
              machine_id: "development",
              host: "codex",
              surface: "desktop",
              conversation_id: "22222222-3333-4444-5555-666666666666",
              status: "running",
              updated_at: "2026-12-05T00:35:00Z",
            },
          ],
        };
      } else {
        structured = { conversations: [] };
      }
    } else if (name === "communication_board") {
      structured = {
        boards: [
          {
            board_id: "b-main-01",
            host_machine_id: "development",
            title: "双机基础设施协作板",
            board_seq: 42,
            member_count: 9,
            unread_count: 3,
            delivery_mode: "event",
          },
        ],
      };
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { structuredContent: structured } }));
  });

  await Promise.all([
    new Promise((r) => metaServer.listen(0, "127.0.0.1", r)),
    new Promise((r) => coreServer.listen(0, "127.0.0.1", r)),
  ]);

  const ring = new RelayRingStore({ dbPath: path.join(tmpDir, "ring.sqlite") });
  const pool = new CloudRelayPool({
    peerId: "P_dev_bridge",
    machineId: "development",
    clusterSecret: "demo-v12-secret-0000000000000000",
    ringStore: ring,
  });

  // Seed a LEGACY pre-v1.2 owner_outbound message with logical_entity='' to verify startup backfill!
  pool.storeLocalMessage({
    targetEntity: CATLINK_OWNER_ENTITY,
    logicalEntity: "",
    payload: {
      op: "owner_outbound",
      body: "旧库里未回填的私聊消息",
      meta: { conversation_entity: "conv:development:antigravity:11111111-2222-3333-4444-555555555555" },
      sender_display: { title: "云中转主线", host: "antigravity", machine_id: "development" },
    },
    originKind: ORIGIN_KINDS.AGENT_PEER,
  });
  // Seed a genuine system inbox message (no conversation_entity)
  pool.storeLocalMessage({
    targetEntity: CATLINK_OWNER_ENTITY,
    logicalEntity: "owner:inbox",
    payload: {
      op: "owner_outbound",
      body: "纯系统巡查告警",
      meta: { conversation_entity: "owner:inbox" },
      sender_display: { title: "系统巡查", host: "system", machine_id: "development" },
    },
    originKind: ORIGIN_KINDS.AGENT_PEER,
  });

  const coreBridge = new CommunicationCoreBridge({
    endpointUrl: `http://127.0.0.1:${coreServer.address().port}/mcp`,
    localMachineId: "development",
    directoryCacheMs: 0,
  });
  const metadataBridge = new MemoryStoreMetadataBridge({
    endpointUrl: `http://127.0.0.1:${metaServer.address().port}/mcp`,
    localMachineId: "development",
    cacheTtlMs: 60_000,
  });
  const authToken = "demo-v12-auth-token-000000";
  const internalToken = "demo-v12-dir-internal-token-000000";
  const gateway = new LocalAppGateway({
    pool,
    authToken,
    internalToken,
    host: "127.0.0.1",
    port: 0,
    bundleWorkDir: tmpDir,
    coreBridge,
    metadataBridge,
    ownerSyncEntity: CATLINK_OWNER_ENTITY,
  });

  let wsClient = null;
  try {
    await gateway.start();
    const base = gateway.baseUrl;
    const headers = { Authorization: `Bearer ${authToken}` };
    wsClient = await openTestWsClient(gateway.address.port, authToken);

    // Store one local message for multi-word body search testing
    pool.storeLocalMessage({
      targetEntity: "conv:development:codex:22222222-3333-4444-5555-666666666666",
      payload: {
        op: "message",
        body: "本地环形库多词测试：海棠花 夜间 未眠",
        sender_display: { title: "夜间模型训练脚本排查", host: "codex", machine_id: "development" },
      },
      originKind: ORIGIN_KINDS.AGENT_PEER,
    });

    const dirRes = await (await fetch(`${base}/api/v1/directory?refresh=1`, { headers })).json();
    assert.equal(dirRes.ok, true);
    const convs = dirRes.data.sections.conversations;

    // 1. Legacy backfill worked: owner:inbox only counts the 1 true system alert, NOT the legacy conv:... reply; and NO duplicate P_owner in ring_summaries!
    assert.equal(dirRes.data.sections.inbox[0].unread_count, 1);
    assert.equal(
      dirRes.data.ring_summaries.some((s) => s.entity_id === CATLINK_OWNER_ENTITY),
      false,
      "ring_summaries must NEVER emit duplicate P_owner alongside owner:inbox"
    );

    // 2. Authoritative board stats NOT zeroed by shared contact entry!
    assert.equal(dirRes.data.sections.boards.length, 1);
    assert.equal(dirRes.data.sections.boards[0].latest_floor, 42);
    assert.equal(dirRes.data.sections.boards[0].member_count, 9);
    assert.equal(dirRes.data.sections.boards[0].unread_count, 3);
    assert.equal(dirRes.data.sections.boards[0].alias, "共享板别名");

    // 3. Bare UUIDs eliminated, no host path leaked, training machine NOT cross-matched with local memory-store!
    assert.equal(JSON.stringify(dirRes).includes("demo-user"), false, "Must never leak host user absolute path in workspace");
    for (const c of convs) {
      assert.equal(
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(c.title),
        false,
        `Conversation ${c.entity_id} must NOT have bare UUID title (got ${c.title})`
      );
    }

    const trainSameId = convs.find(
      (c) => c.machine_id === "training" && c.conversation_id === "22222222-3333-4444-5555-666666666666"
    );
    assert.match(trainSameId.title, /^Codex 会话 \(22222222\)$/, "Training conv must NOT be wrongly titled from local memory-store");

    const devCodex = convs.find(
      (c) => c.machine_id === "development" && c.conversation_id === "22222222-3333-4444-5555-666666666666"
    );
    assert.equal(devCodex.title, "夜间模型训练脚本排查");
    assert.equal(devCodex.running, true);

    // 4. Event-source owner-outbound routes to owner:inbox (NOT fake conv:...:event:...) & broadcasts ONLY 1 WS event!
    const eventsBefore = wsClient.events.length;
    const evOut = await (
      await fetch(`${base}/internal/owner-outbound`, {
        method: "POST",
        headers: { Authorization: `Bearer ${internalToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          version: 1,
          message_id: "core-ev-1",
          delivery_id: "del-ev-1",
          route_key: "owner-private",
          target_surface: "private",
          source: { machine_id: "development", host: "event", surface: "system", conversation_id: "evt-sub-1", title: "定时巡查" },
          text: "定时巡查通过",
          created_at: new Date().toISOString(),
        }),
      })
    ).json();
    assert.equal(evOut.status, "accepted");
    await delay(80);
    const newWsEvents = wsClient.events.slice(eventsBefore).filter((e) => e.data?.body === "定时巡查通过");
    assert.equal(newWsEvents.length, 1, "owner:inbox notification must emit exactly ONE WS event (no double unread/popup)");
    assert.equal(newWsEvents[0].type, "owner_notification");

    // 5. Search: host alias normalization (AG / WSF), group/workspace filter, multi-word AND, and REAL async search_all!
    const byHostAliasAg = await (await fetch(`${base}/api/v1/conversations/search?host=AG`, { headers })).json();
    assert.equal(byHostAliasAg.ok, true);
    assert.ok(byHostAliasAg.data.hits.some((h) => h.host === "antigravity" && h.title === "云中转主线"));

    const byHostAliasWsf = await (await fetch(`${base}/api/v1/conversations/search?host=WSF`, { headers })).json();
    assert.ok(byHostAliasWsf.data.hits.some((h) => h.host === "windsurf" && h.title === "前端动效打磨新对话"));

    const byGroup = await (
      await fetch(`${base}/api/v1/conversations/search?workspace=${encodeURIComponent("基础设施维护组")}`, { headers })
    ).json();
    assert.equal(byGroup.data.hits.length, 1);
    assert.equal(byGroup.data.hits[0].title, "云中转主线");

    const byMultiWord = await (
      await fetch(`${base}/api/v1/conversations/search?q=${encodeURIComponent("海棠花 未眠")}`, { headers })
    ).json();
    assert.ok(byMultiWord.data.hits.some((h) => h.conversation_id === "22222222-3333-4444-5555-666666666666"));
    // Default search without search_body=1 MUST NOT trigger slow search_all!
    assert.equal(searchAllStarted, 0, "Normal search without search_body=1 must stay instant without calling search_all");

    const byArchiveBody = await (
      await fetch(`${base}/api/v1/conversations/search?q=${encodeURIComponent("量子橘猫")}&search_body=1`, { headers })
    ).json();
    assert.equal(byArchiveBody.ok, true);
    assert.equal(searchAllStarted, 1);
    assert.equal(searchAllPolled, 1, "Must poll search_all_status on async running taskId");
    assert.ok(
      byArchiveBody.data.hits.some(
        (h) => h.title === "远古历史归档对话" && h.host === "claude-code" && h.workspace === "legacy-archive" && h.snippet?.includes("量子橘猫")
      )
    );
    assert.equal(JSON.stringify(byArchiveBody).includes("demo-user"), false, "Search response must NEVER leak absolute local path");
  } finally {
    wsClient?.close();
    metadataBridge.close();
    await gateway.close();
    await pool.close();
    ring.close();
    await new Promise((r) => metaServer.close(r));
    await new Promise((r) => coreServer.close(r));
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
});

test("CatLink v1.2 Progress Rail, Failed-Before-Send, Done-No-Reply Survival, Burst FIFO, Audio MIME & Reply Quote Chain", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "catlink-v12-rail-"));
  const sendOrder = [];
  const waitCalls = [];
  let convRunning = false;
  let scenario = "full_progress";

  const coreServer = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const rpc = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    const { name, arguments: args } = rpc.params;
    let structured = {};

    if (name === "communication_send_message") {
      if (args.text === "burst-1") await delay(80);
      else if (args.text === "burst-2") await delay(25);
      sendOrder.push(args.text);
      const mid = `core-m-${sendOrder.length}`;
      const statusByScenario =
        scenario === "failed_before_send"
          ? "failed_before_send"
          : scenario === "unsupported"
            ? "unsupported"
            : scenario === "full_progress"
              ? "prepared"
              : "accepted";
      structured = {
        message: { message_id: mid, delivery_status: statusByScenario },
        delivery: { status: statusByScenario },
        next_cursor: "c0",
      };
    } else if (name === "communication_wait") {
      waitCalls.push(args);
      if (scenario === "full_progress") {
        const count = waitCalls.filter((w) => w.message_id === args.message_id).length;
        if (count === 1) {
          structured = {
            message_id: args.message_id,
            matched: true,
            events: [{ cursor: "c1", kind: "delivery", data: { status: "accepted" } }],
            next_cursor: "c1",
            timed_out: false,
          };
        } else if (count === 2) {
          structured = {
            message_id: args.message_id,
            matched: true,
            events: [{ cursor: "c2", kind: "processing", data: { processing: "processing", note: "正在检索源码..." } }],
            next_cursor: "c2",
            timed_out: false,
          };
        } else if (count === 3) {
          structured = {
            message_id: args.message_id,
            matched: true,
            events: [{ cursor: "c3", kind: "processing", data: { processing: "processing", note: "正在整理回复..." } }],
            next_cursor: "c3",
            timed_out: false,
          };
        } else {
          structured = {
            message_id: args.message_id,
            matched: true,
            events: [{ cursor: "c4", kind: "processing", data: { processing: "done", note: "全部办妥" } }],
            next_cursor: "c4",
            timed_out: false,
          };
        }
      } else {
        await delay(50);
        structured = { message_id: args.message_id, matched: false, events: [], next_cursor: args.after_cursor ?? "c0", timed_out: true };
      }
    } else if (name === "communication_get_status") {
      structured = { host_online: true, conversation_exists: true, conversation_running: convRunning };
    } else if (name === "communication_get_message") {
      // Real communication-core schema: NO `replies` field!
      structured = { message: { message_id: args.message_id, delivery_status: "accepted", processing: "pending" }, delivery: { status: "accepted" } };
    }

    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { structuredContent: structured } }));
  });

  await new Promise((r) => coreServer.listen(0, "127.0.0.1", r));

  const ring = new RelayRingStore({ dbPath: path.join(tmpDir, "ring.sqlite") });
  const pool = new CloudRelayPool({
    peerId: "P_dev_bridge",
    machineId: "development",
    clusterSecret: "demo-v12-rail-secret-00000000000",
    ringStore: ring,
  });
  const coreBridge = new CommunicationCoreBridge({
    endpointUrl: `http://127.0.0.1:${coreServer.address().port}/mcp`,
    localMachineId: "development",
  });
  const authToken = "demo-v12-rail-token-000000";
  const internalToken = "demo-v12-internal-token-0000000000";
  const gateway = new LocalAppGateway({
    pool,
    authToken,
    internalToken,
    host: "127.0.0.1",
    port: 0,
    bundleWorkDir: tmpDir,
    coreBridge,
    deliveryTrackerTimeoutMs: 5_000,
    deliveryTrackerPollMs: 250,
  });

  let wsClient = null;
  try {
    await gateway.start();
    const base = gateway.baseUrl;
    const headers = { Authorization: `Bearer ${authToken}` };
    wsClient = await openTestWsClient(gateway.address.port, authToken);

    // 1. Full 5-stage progress rail using REAL communication_wait events[] & until="any"
    const r1 = await (
      await fetch(`${base}/api/v1/messages`, {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ target_entity: "conv:development:antigravity:rail-1", body: "测五段勾真实事件流" }),
      })
    ).json();
    assert.equal(r1.ok, true);

    await waitFor(() => {
      const st = ring.getStatesForMessage(r1.data.message.msg_id);
      return st.some((s) => s.stage === 5 && s.result === "done" && s.note === "全部办妥");
    });

    assert.ok(waitCalls.every((w) => w.until === "any"), "waitForMessageStatus MUST explicitly pass until='any'");
    const presencePhases = wsClient.events
      .filter((e) => e.type === "presence_update" && e.data?.entity_id === "conv:development:antigravity:rail-1")
      .map((e) => ({ phase: e.data.phase, text: e.data.text }));
    assert.ok(presencePhases.some((p) => p.phase === "thinking"));
    assert.ok(presencePhases.some((p) => p.phase === "typing" && p.text.includes("正在检索源码")));
    assert.ok(presencePhases.some((p) => p.phase === "typing" && p.text.includes("正在整理回复")));
    // Processing done without outbound reply emits done_no_reply badge (does NOT wipe with blank idle!)
    assert.ok(presencePhases.some((p) => p.phase === "done_no_reply" && p.text.includes("全部办妥")));

    // 2. Immediate dead delivery (`failed_before_send` & `unsupported`) MUST immediately record Stage 5 failed (NOT stuck on Stage 3!)
    scenario = "failed_before_send";
    const rFail = await (
      await fetch(`${base}/api/v1/messages`, {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ target_entity: "conv:development:antigravity:rail-fail", body: "离线死信测试" }),
      })
    ).json();
    const stFail = ring.getStatesForMessage(rFail.data.message.msg_id);
    assert.ok(stFail.some((s) => s.stage === 5 && s.result === "failed"), "failed_before_send must mark Stage 5 failed immediately");

    scenario = "unsupported";
    const rUnsup = await (
      await fetch(`${base}/api/v1/messages`, {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ target_entity: "conv:development:antigravity:rail-unsup", body: "不支持策略测试" }),
      })
    ).json();
    assert.ok(ring.getStatesForMessage(rUnsup.data.message.msg_id).some((s) => s.stage === 5 && s.result === "failed"));

    // 3. Idle read-no-reply emits done_no_reply WITHOUT killing tracker -> delayed outbound reply STILL auto-completes Stage 5!
    scenario = "idle_then_delayed_reply";
    convRunning = false;
    const rDelayed = await (
      await fetch(`${base}/api/v1/messages`, {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ target_entity: "conv:development:antigravity:rail-idle", body: "测已阅后延迟回复" }),
      })
    ).json();
    await waitFor(() =>
      wsClient.events.some(
        (e) =>
          e.type === "presence_update" &&
          e.data?.entity_id === "conv:development:antigravity:rail-idle" &&
          e.data?.phase === "done_no_reply"
      )
    );
    // Now delayed reply arrives -> tracker is still registered & advances message to Stage 5 done!
    await fetch(`${base}/internal/owner-outbound`, {
      method: "POST",
      headers: { Authorization: `Bearer ${internalToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        version: 1,
        message_id: "core-out-delayed",
        delivery_id: "del-out-delayed",
        route_key: "owner-private",
        target_surface: "private",
        source: { machine_id: "development", host: "antigravity", surface: "desktop", conversation_id: "rail-idle", title: "延迟搭档" },
        text: "刚才在忙，现在回复你啦！",
        created_at: new Date().toISOString(),
      }),
    });
    const stDelayed = await waitFor(() => {
      const list = ring.getStatesForMessage(rDelayed.data.message.msg_id);
      return list.some((s) => s.stage === 5 && s.result === "done") ? list : null;
    });
    assert.ok(stDelayed.some((s) => s.stage === 5 && s.result === "done"));

    // 4. Reply quote chain
    const replyRes = await (
      await fetch(`${base}/api/v1/messages`, {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({
          target_entity: "conv:development:antigravity:rail-idle",
          in_reply_to: rDelayed.data.message.msg_id,
          body: "顺着刚才那条接着说",
        }),
      })
    ).json();
    assert.equal(replyRes.ok, true);
    assert.equal(replyRes.data.message.meta.reply_preview.msg_id, rDelayed.data.message.msg_id);
    assert.match(sendOrder[sendOrder.length - 1], /^> 引用 .*测已阅后延迟回复\n\n顺着刚才那条接着说$/);

    // 5. Burst FIFO serialization per target conversation
    const burstBefore = sendOrder.length;
    await Promise.all([
      coreBridge.sendToConversation({
        target: { machine_id: "development", host: "antigravity", surface: "desktop", conversation_id: "fifo-conv" },
        text: "burst-1",
      }),
      coreBridge.sendToConversation({
        target: { machine_id: "development", host: "antigravity", surface: "desktop", conversation_id: "fifo-conv" },
        text: "burst-2",
      }),
      coreBridge.sendToConversation({
        target: { machine_id: "development", host: "antigravity", surface: "desktop", conversation_id: "fifo-conv" },
        text: "burst-3",
      }),
    ]);
    assert.deepEqual(sendOrder.slice(burstBefore), ["burst-1", "burst-2", "burst-3"]);

    // 6. Voice audio MIME preservation + .svg/.bin spoofing strictly blocked!
    const audioUp = await (
      await fetch(`${base}/api/v1/files/upload?filename=voice-note.webm`, {
        method: "POST",
        headers: { ...headers, "Content-Type": "audio/webm;codecs=opus" },
        body: Buffer.from("OggS-fake-voice-bytes", "utf8"),
      })
    ).json();
    assert.equal(audioUp.ok, true);
    assert.equal(audioUp.data.mime_type, "audio/webm");
    const audioGet = await fetch(`${base}${audioUp.data.preview_url}?token=${authToken}`);
    assert.equal(audioGet.headers.get("content-type"), "audio/webm");
    assert.match(audioGet.headers.get("content-disposition"), /^inline;/i);

    // Bad cases: spoofing audio/webm on .svg OR .bin must NOT bypass attachment download!
    const spoofSvg = await (
      await fetch(`${base}/api/v1/files/upload?filename=xss.svg`, {
        method: "POST",
        headers: { ...headers, "Content-Type": "audio/webm" },
        body: Buffer.from("<svg><script>alert(1)</script></svg>", "utf8"),
      })
    ).json();
    assert.equal(spoofSvg.data.mime_type, "text/plain; charset=utf-8");

    const spoofBin = await (
      await fetch(`${base}/api/v1/files/upload?filename=unknown.bin`, {
        method: "POST",
        headers: { ...headers, "Content-Type": "audio/webm" },
        body: Buffer.from("MZ-fake-executable-bytes", "utf8"),
      })
    ).json();
    assert.equal(spoofBin.data.mime_type, "application/octet-stream", ".bin must NOT be elevated to inline audio/*");
    const binGet = await fetch(`${base}${spoofBin.data.preview_url}?token=${authToken}`);
    assert.match(binGet.headers.get("content-disposition"), /^attachment;/i);
  } finally {
    wsClient?.close();
    await gateway.close();
    await pool.close();
    ring.close();
    await new Promise((r) => coreServer.close(r));
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
});

test("CatLink v1.2 Local Profile Sync: CORS PUT, 256KiB/32KiB/wallpaper/merged-cap/prototype guards, future-clock clamp & dual WS shape", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "catlink-v12-prof-local-"));
  const ring = new RelayRingStore({ dbPath: path.join(tmpDir, "ring.sqlite") });
  const pool = new CloudRelayPool({
    peerId: "P_dev_bridge",
    machineId: "development",
    clusterSecret: "demo-v12-local-prof-secret-00000",
    ringStore: ring,
  });
  const authToken = "demo-v12-local-prof-token-0000";
  const gateway = new LocalAppGateway({
    pool,
    authToken,
    host: "127.0.0.1",
    port: 0,
    bundleWorkDir: tmpDir,
    ownerSyncEntity: CATLINK_OWNER_ENTITY,
  });

  let wsClient = null;
  try {
    await gateway.start();
    const base = gateway.baseUrl;
    const headers = { Authorization: `Bearer ${authToken}`, "Content-Type": "application/json" };
    wsClient = await openTestWsClient(gateway.address.port, authToken);

    // 1. CORS preflight must include PUT
    const optRes = await fetch(`${base}/api/v1/profile/sync`, {
      method: "OPTIONS",
      headers: { Origin: "http://localhost:1420" },
    });
    assert.equal(optRes.status, 204);
    assert.match(optRes.headers.get("access-control-allow-methods") ?? "", /\bPUT\b/);

    // 2. Empty initial GET returns profile: null
    const initGet = await (await fetch(`${base}/api/v1/profile/sync`, { headers })).json();
    assert.equal(initGet.ok, true);
    assert.equal(initGet.data.profile, null);

    // 3. Bad cases: raw wallpaper, >32KiB avatar, >256KiB total, prototype pollution keys
    assert.equal(
      (
        await fetch(`${base}/api/v1/profile/sync`, {
          method: "PUT",
          headers,
          body: JSON.stringify({ version: 2, updated_at_ms: 1000, custom_wallpaper_data_url: "data:image/jpeg;base64," + "A".repeat(8192) }),
        })
      ).status,
      413
    );
    assert.equal(
      (
        await fetch(`${base}/api/v1/profile/sync`, {
          method: "PUT",
          headers,
          body: JSON.stringify({ version: 2, updated_at_ms: 1000, owner_avatar_data_url: "data:image/webp;base64," + "B".repeat(40_000) }),
        })
      ).status,
      413
    );
    assert.equal(
      (
        await fetch(`${base}/api/v1/profile/sync`, {
          method: "PUT",
          headers,
          body: JSON.stringify({ version: 2, updated_at_ms: 1000, entity_aliases: { big: "X".repeat(270_000) } }),
        })
      ).status,
      413
    );
    assert.equal(
      (
        await fetch(`${base}/api/v1/profile/sync`, {
          method: "PUT",
          headers,
          body: '{"version":2,"updated_at_ms":1000,"__proto__":{"polluted":true}}',
        })
      ).status,
      400
    );

    // 4. Merged-size guard on incremental patch (`replace: false`): 180KB + 180KB = 360KB MUST fail 413 without corrupting store!
    const p1 = await fetch(`${base}/api/v1/profile/sync`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ updated_at_ms: 1000, replace: false, profile: { partA: "A".repeat(180_000) } }),
    });
    assert.equal(p1.status, 200);
    const p2Overflow = await fetch(`${base}/api/v1/profile/sync`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ updated_at_ms: 1100, replace: false, profile: { partB: "B".repeat(180_000) } }),
    });
    assert.equal(p2Overflow.status, 413, "Incremental merge exceeding 256KiB MUST reject 413");

    // 5. Valid PUT emits dual-compatible WS `profile_sync` (BOTH top-level flat fields AND `data.profile`!)
    const nowTs = Date.now();
    const profV1 = {
      version: 2,
      updated_at_ms: nowTs - 10_000,
      owner_display_name: "主人喵",
      owner_avatar_data_url: "data:image/webp;base64,UklGRh4AAABXRUJQ",
      entity_aliases: { "conv:dev:ag:1": "主力猫娘" },
      theme_mode: "auto",
    };
    const put1 = await (await fetch(`${base}/api/v1/profile/sync`, { method: "PUT", headers, body: JSON.stringify(profV1) })).json();
    assert.equal(put1.ok, true);
    assert.equal(put1.data.applied, true);

    const wsProfEv = await waitFor(() =>
      wsClient.events.find((e) => e.type === "profile_sync" && e.data?.owner_display_name === "主人喵")
    );
    assert.equal(wsProfEv.data.owner_display_name, "主人喵", "WS profile_sync must include flat fields for UI App.tsx");
    assert.equal(wsProfEv.data.profile.owner_display_name, "主人喵", "WS profile_sync must also include nested profile");

    // 6. Future clock skew clamp: malicious +10 year timestamp gets clamped instead of permanently locking out sync!
    const farFuture = Date.now() + 10 * 365 * 24 * 3600 * 1000;
    const putFuture = await (
      await fetch(`${base}/api/v1/profile/sync`, {
        method: "PUT",
        headers,
        body: JSON.stringify({ ...profV1, updated_at_ms: farFuture, owner_display_name: "未来时间写入" }),
      })
    ).json();
    assert.equal(putFuture.ok, true);
    assert.ok(
      putFuture.data.updated_at_ms <= Date.now() + 5 * 60 * 1000 + 5000,
      "Future timestamp MUST be clamped to <= now + 5min"
    );
  } finally {
    wsClient?.close();
    await gateway.close();
    await pool.close();
    ring.close();
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
});

test("CatLink v1.2 5G Cloud E2E: Remote RPC search/profile 413 mapping & payload-bound V2 profile_sync verification", async (t) => {
  const binPath = findRelayServerBinary();
  if (!binPath) {
    t.skip("cat-relay-server binary not present on this machine");
    return;
  }

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "catlink-v12-5g-"));
  const clusterSecret = "demo-v12-profile-cluster-secret-0000";
  const authToken = "demo-v12-profile-auth-token-0000";
  const node = await startRealRelayNode({
    binPath,
    nodeId: "cloud-prof-1",
    dataDir: path.join(tmpDir, "cloud-data"),
    clusterSecret,
  });

  const manifest = signClusterManifest(clusterSecret, {
    cluster_id: "catlink-v12-profile-test",
    epoch: 1,
    updated_at_ms: Date.now(),
    nodes: [node.descriptor],
    entities: {},
    tombstones: [],
  });

  const devRing = new RelayRingStore({ dbPath: path.join(tmpDir, "dev-ring.sqlite") });
  const mobileRing = new RelayRingStore({ dbPath: path.join(tmpDir, "mobile-ring.sqlite") });

  const devPool = new CloudRelayPool({
    peerId: "P_dev_bridge",
    machineId: "development",
    clusterSecret,
    ringStore: devRing,
    initialManifest: manifest,
    subscribedEntities: [CATLINK_OWNER_ENTITY, CATLINK_RPC_ENTITY],
  });
  const mobilePool = new CloudRelayPool({
    peerId: "P_owner_mobile",
    machineId: "android_5g",
    clusterSecret,
    ringStore: mobileRing,
    initialManifest: manifest,
    subscribedEntities: [CATLINK_OWNER_ENTITY],
  });

  const gateway = new LocalAppGateway({
    pool: devPool,
    authToken,
    host: "127.0.0.1",
    port: 0,
    bundleWorkDir: path.join(tmpDir, "gw-work"),
    ownerSyncEntity: CATLINK_OWNER_ENTITY,
  });
  const responder = new CatLinkRpcResponder({ pool: devPool, gateway, authToken });
  const mobileRpc = new CatLinkRpcClient({ pool: mobilePool, authToken });

  try {
    await devPool.start({ waitForAny: true, timeoutMs: 8000 });
    await mobilePool.start({ waitForAny: true, timeoutMs: 8000 });
    await gateway.start();
    responder.start();
    mobileRpc.start();

    // Seed real conversation message on devPool so 5G RPC search verifies NON-EMPTY real hit!
    devPool.storeLocalMessage({
      targetEntity: "conv:development:antigravity:5g-hit-1",
      payload: {
        op: "message",
        body: "5G远端检索命中词：橘猫星云",
        sender_display: { title: "星云测试线", host: "antigravity", machine_id: "development" },
      },
      originKind: ORIGIN_KINDS.AGENT_PEER,
    });

    // 1. 5G RPC error status mapping: oversized wallpaper MUST return HTTP 413 (NOT 500!)
    const rpc413 = await mobileRpc.request({
      method: "PUT",
      path: "/api/v1/profile/sync",
      body: { version: 2, updated_at_ms: 2000, custom_wallpaper_data_url: "data:image/jpeg;base64," + "Z".repeat(8192) },
    });
    assert.equal(rpc413.status, 413, "5G RPC must preserve 413 PROFILE_TOO_LARGE instead of turning into 500");

    // 2. 5G RPC valid PUT & GET + non-empty search hit
    const prof = { version: 2, updated_at_ms: 3000, owner_display_name: "手机端主人", theme_mode: "auto" };
    const rpcPut = await mobileRpc.request({ method: "PUT", path: "/api/v1/profile/sync", body: prof });
    assert.equal(rpcPut.status, 200);
    assert.equal(rpcPut.body.data.applied, true);

    const rpcGet = await mobileRpc.request({ method: "GET", path: "/api/v1/profile/sync" });
    assert.equal(rpcGet.status, 200);
    assert.equal(rpcGet.body.data.profile.owner_display_name, "手机端主人");

    const rpcSearch = await mobileRpc.request({
      method: "GET",
      path: "/api/v1/conversations/search",
      query: { q: "橘猫星云", host: "AG", limit: 10 },
    });
    assert.equal(rpcSearch.status, 200);
    assert.equal(rpcSearch.body.data.hits.length, 1, "5G RPC search must return real matching hit");
    assert.equal(rpcSearch.body.data.hits[0].title, "星云测试线");

    // 3. Cross-device P_owner catlink_profile_sync security:
    // (a) Legacy V1 proof (not payload-bound) MUST be rejected
    const weakV1Proof = computeSyncProof(authToken, CATLINK_OP_PROFILE_SYNC, "profile", "4000");
    await mobilePool.sendMessage({
      targetEntity: CATLINK_OWNER_ENTITY,
      originKind: ORIGIN_KINDS.SYSTEM_CONTROL,
      payload: {
        op: CATLINK_OP_PROFILE_SYNC,
        source: "P_owner_mobile",
        recipients: [CATLINK_OWNER_ENTITY],
        body: JSON.stringify({ ...prof, updated_at_ms: 4000, owner_display_name: "弱V1被拒" }),
        meta: { updated_at_ms: 4000, replace: true, sync_proof: weakV1Proof },
      },
    });
    await delay(120);
    assert.equal(devPool.getOwnerProfileSync().profile.owner_display_name, "手机端主人", "Weak non-payload-bound proof must be rejected");

    // (b) Reusing valid V2 proof with TAMPERED profile body at SAME timestamp MUST be rejected
    const legitProfile = { ...prof, updated_at_ms: 5000, owner_display_name: "合法云同步名" };
    const legitProofV2 = computeSyncProofV2(authToken, CATLINK_OP_PROFILE_SYNC, "profile", "5000", {
      profile: legitProfile,
      replace: true,
    });
    await mobilePool.sendMessage({
      targetEntity: CATLINK_OWNER_ENTITY,
      originKind: ORIGIN_KINDS.SYSTEM_CONTROL,
      payload: {
        op: CATLINK_OP_PROFILE_SYNC,
        source: "P_owner_mobile",
        recipients: [CATLINK_OWNER_ENTITY],
        body: JSON.stringify({ ...prof, updated_at_ms: 5000, owner_display_name: "被篡改的名字" }),
        meta: { updated_at_ms: 5000, replace: true, sync_proof_v2: legitProofV2 },
      },
    });
    await delay(120);
    assert.equal(devPool.getOwnerProfileSync().profile.owner_display_name, "手机端主人", "Tampered body reusing V2 proof must be rejected");

    // (c) Valid payload-bound V2 proof accepted!
    await mobilePool.sendMessage({
      targetEntity: CATLINK_OWNER_ENTITY,
      originKind: ORIGIN_KINDS.SYSTEM_CONTROL,
      payload: {
        op: CATLINK_OP_PROFILE_SYNC,
        source: "P_owner_mobile",
        recipients: [CATLINK_OWNER_ENTITY],
        body: JSON.stringify(legitProfile),
        meta: { updated_at_ms: 5000, replace: true, sync_proof_v2: legitProofV2 },
      },
    });
    await waitFor(() => devPool.getOwnerProfileSync().profile.owner_display_name === "合法云同步名");

    // (d) Malicious blank entity_id on read_sync must NOT crash responder with UnhandledPromiseRejection
    await mobilePool.sendMessage({
      targetEntity: CATLINK_OWNER_ENTITY,
      originKind: ORIGIN_KINDS.SYSTEM_CONTROL,
      payload: {
        op: "catlink_read_sync",
        source: "P_owner_mobile",
        recipients: [CATLINK_OWNER_ENTITY],
        body: "",
        meta: { entity_id: "   ", read_cursor_seq: 1, sync_proof: "0".repeat(64) },
      },
    });
    await delay(80);

    assert.equal(devRing.listEnvelopes({ targetEntity: CATLINK_OWNER_ENTITY, excludeSystemControl: true }).length, 0);
  } finally {
    mobileRpc.stop();
    responder.stop();
    await gateway.close();
    await mobilePool.close();
    await devPool.close();
    mobileRing.close();
    devRing.close();
    await node.stop();
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
});
