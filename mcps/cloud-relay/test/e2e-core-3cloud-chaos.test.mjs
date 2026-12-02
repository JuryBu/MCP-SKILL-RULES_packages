import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import { existsSync } from "node:fs";
import https from "node:https";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { Client } from "../../communication-core/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js";
import { StreamableHTTPClientTransport } from "../../communication-core/node_modules/@modelcontextprotocol/sdk/dist/esm/client/streamableHttp.js";
import { startLiveFromConfig } from "../../communication-core/src/live-runtime.mjs";
import { MockAdapter } from "../../communication-core/src/adapters/mock.mjs";

import {
  CloudRelayPool,
  CloudRelayTransport,
  DELIVERY_STAGES,
  NODE_STATES,
  ORIGIN_KINDS,
  computeHealthAuthToken,
  signClusterManifest,
} from "../src/index.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLOUD_RELAY_ROOT = path.resolve(__dirname, "..");

function resolveRelayServerBinary() {
  if (process.env.CAT_RELAY_SERVER_BIN && existsSync(process.env.CAT_RELAY_SERVER_BIN)) {
    return process.env.CAT_RELAY_SERVER_BIN;
  }
  const exe = process.platform === "win32" ? "cat-relay-server.exe" : "cat-relay-server";
  const candidates = [
    path.join(os.tmpdir(), "cloud-relay-cargo-target", "release", exe),
    path.join(os.tmpdir(), "cloud-relay-cargo-target", "debug", exe),
    path.join(CLOUD_RELAY_ROOT, "relay-server", "target", "release", exe),
    path.join(CLOUD_RELAY_ROOT, "relay-server", "target", "debug", exe),
    path.join(os.homedir(), ".gemini", "private", "cloud-relay", "bin", exe),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  throw new Error(
    `cat-relay-server binary not found in standard build locations (${candidates.join(", ")}). Build relay-server first.`,
  );
}

async function waitFor(predicate, { timeoutMs = 15_000, intervalMs = 40, label = "condition" } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await predicate();
    if (val) return val;
    await delay(intervalMs);
  }
  throw new Error(`Timed out waiting for ${label} after ${timeoutMs}ms`);
}

class RealRelayServerProcess {
  constructor({ binPath, nodeId, dataDir, clusterSecret, listenPort = 0, priority = 100, highBandwidth = true }) {
    this.binPath = binPath;
    this.nodeId = nodeId;
    this.dataDir = dataDir;
    this.clusterSecret = clusterSecret;
    this.listenPort = listenPort;
    this.priority = priority;
    this.highBandwidth = highBandwidth;
    this.proc = null;
    this.port = 0;
    this.certSha256 = null;
    this.stderrLines = [];
  }

  get descriptor() {
    return {
      node_id: this.nodeId,
      endpoints: [{ host: "127.0.0.1", port: this.port, high_bandwidth: this.highBandwidth }],
      cert_sha256: this.certSha256,
      state: NODE_STATES.ACTIVE,
      priority: this.priority,
    };
  }

  async start() {
    await fs.mkdir(this.dataDir, { recursive: true });
    const args = [
      "--node-id",
      this.nodeId,
      "--listen",
      `127.0.0.1:${this.listenPort}`,
      "--data-dir",
      this.dataDir,
      "--cluster-secret",
      this.clusterSecret,
      "--priority",
      String(this.priority),
      "--worker-threads",
      "2",
    ];
    if (this.listenPort > 0) {
      args.push("--public-endpoint", `127.0.0.1:${this.listenPort}${this.highBandwidth ? ":high" : ""}`);
    }

    const proc = spawn(this.binPath, args, {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    this.proc = proc;

    const rlErr = readline.createInterface({ input: proc.stderr });
    this.rlErr = rlErr;
    rlErr.on("line", (line) => {
      this.stderrLines.push(line);
    });

    const startupInfo = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`Timed out starting ${this.nodeId}. stderr=${this.stderrLines.join(" | ")}`));
      }, 10_000);

      const rlOut = readline.createInterface({ input: proc.stdout });
      rlOut.on("line", (line) => {
        try {
          const parsed = JSON.parse(line);
          if (parsed?.event === "listening") {
            clearTimeout(timer);
            rlOut.close();
            resolve(parsed);
          }
        } catch {
          // Ignore non-JSON log lines if any.
        }
      });

      proc.once("exit", (code, sig) => {
        clearTimeout(timer);
        rlOut.close();
        reject(new Error(`${this.nodeId} exited early (code=${code}, sig=${sig}): ${this.stderrLines.join(" | ")}`));
      });
    });

    const listenParts = String(startupInfo.listen).split(":");
    this.port = Number(listenParts[listenParts.length - 1]);
    this.listenPort = this.port;
    this.certSha256 = startupInfo.cert_sha256;
    return startupInfo;
  }

  async stop() {
    this.rlErr?.close();
    this.rlErr = null;
    const proc = this.proc;
    if (!proc) return;
    this.proc = null;
    if (proc.exitCode !== null || proc.signalCode !== null) return;

    await new Promise((resolve) => {
      const killTimer = setTimeout(() => {
        try {
          proc.kill("SIGKILL");
        } catch {}
        resolve();
      }, 3_000);
      proc.once("exit", () => {
        clearTimeout(killTimer);
        resolve();
      });
      try {
        proc.kill();
      } catch {
        clearTimeout(killTimer);
        resolve();
      }
    });
  }

  async fetchHealthz({ includeAuth = true } = {}) {
    const headers = includeAuth
      ? { "X-Relay-Auth": computeHealthAuthToken(this.clusterSecret) }
      : {};
    return await httpsRequestJson({
      host: "127.0.0.1",
      port: this.port,
      certSha256: this.certSha256,
      method: "GET",
      path: "/healthz",
      headers,
    });
  }
}

function httpsRequestJson({ host, port, certSha256 = null, method, path: reqPath, headers = {}, bodyBuffer = null }) {
  return new Promise((resolve, reject) => {
    const agent = new https.Agent({
      keepAlive: false,
      rejectUnauthorized: false,
      servername: "",
    });
    const req = https.request(
      {
        host,
        port,
        method,
        path: reqPath,
        agent,
        rejectUnauthorized: false,
        servername: "",
        headers: {
          Connection: "close",
          ...headers,
          ...(bodyBuffer ? { "Content-Length": String(bodyBuffer.length) } : {}),
        },
      },
      (res) => {
        if (certSha256) {
          const peerCert = res.socket.getPeerCertificate(false);
          const actualSha = crypto.createHash("sha256").update(peerCert.raw).digest("hex");
          if (actualSha !== certSha256.toLowerCase()) {
            res.destroy();
            reject(new Error(`TLS cert fingerprint mismatch: expected ${certSha256}, got ${actualSha}`));
            return;
          }
        }
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const raw = Buffer.concat(chunks).toString("utf8");
          let json = null;
          try {
            json = JSON.parse(raw);
          } catch {}
          resolve({ statusCode: res.statusCode, raw, json });
        });
      },
    );
    req.on("error", reject);
    if (bodyBuffer) req.write(bodyBuffer);
    req.end();
  });
}

function rawPlainHttpProbe({ host, port }) {
  return new Promise((resolve) => {
    const sock = net.connect({ host, port }, () => {
      sock.write("GET / HTTP/1.1\r\nHost: unfiled.example.com\r\nConnection: close\r\n\r\n");
    });
    const chunks = [];
    sock.on("data", (c) => chunks.push(c));
    sock.on("error", () => {});
    sock.on("close", () => {
      resolve(Buffer.concat(chunks));
    });
  });
}

async function callMcpOk(client, toolSuffix, args) {
  const res = await client.callTool({
    name: `communication_${toolSuffix}`,
    arguments: args,
  });
  assert.notEqual(res.isError, true, `MCP tool communication_${toolSuffix} failed: ${JSON.stringify(res.structuredContent ?? res)}`);
  return res.structuredContent;
}

test("Stage 4 Full Chaos Blackbox: 3 real cat-relay-server processes + dual communication-core (1v1, 16-recipient fanout, >150ms slow-host heal, 28KB CQ-heavy body, cross-machine board + 256KiB bundle + tombstone, live replace drain->IDLE + kill, wiped-cloud RangeSync backfill, signed webhook, 0 handle leaks)", async (t) => {
  const binPath = resolveRelayServerBinary();
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "cloud-relay-stage4-chaos-"));
  const clusterSecret = `sec_stage4_${crypto.randomBytes(24).toString("hex")}`;

  const servers = new Set();
  const pools = new Set();
  const services = new Set();
  const mcpClients = new Set();

  t.after(async () => {
    for (const client of [...mcpClients].reverse()) {
      await client.close().catch(() => {});
    }
    for (const svc of [...services].reverse()) {
      await svc.close().catch(() => {});
    }
    for (const pool of [...pools].reverse()) {
      await pool.close().catch(() => {});
    }
    for (const srv of [...servers].reverse()) {
      await srv.stop().catch(() => {});
    }
    await fs.rm(rootDir, { recursive: true, force: true }).catch(() => {});
  });

  // 1. Boot 3 real Rust `cat-relay-server` processes in %TEMP%
  const cloud1 = new RealRelayServerProcess({
    binPath,
    nodeId: "cloud-sh-1",
    dataDir: path.join(rootDir, "cloud-1-data"),
    clusterSecret,
    priority: 120,
    highBandwidth: true,
  });
  const cloud2 = new RealRelayServerProcess({
    binPath,
    nodeId: "cloud-hz-2",
    dataDir: path.join(rootDir, "cloud-2-data"),
    clusterSecret,
    priority: 100,
    highBandwidth: false,
  });
  const cloud3 = new RealRelayServerProcess({
    binPath,
    nodeId: "cloud-spare-3",
    dataDir: path.join(rootDir, "cloud-3-data"),
    clusterSecret,
    priority: 110,
    highBandwidth: true,
  });

  servers.add(cloud1);
  servers.add(cloud2);
  servers.add(cloud3);

  await Promise.all([cloud1.start(), cloud2.start(), cloud3.start()]);

  // Verify plaintext HTTP probe never receives any plaintext HTTP response (Aliyun port-80 ICP safety)
  const plainProbeBytes = await rawPlainHttpProbe({ host: "127.0.0.1", port: cloud1.port });
  assert.ok(!plainProbeBytes.toString("latin1").includes("HTTP/1."), "Plaintext HTTP on TLS port must never emit HTTP headers");

  const h1 = await cloud1.fetchHealthz();
  assert.equal(h1.statusCode, 200);
  assert.equal(h1.json.state, "ACTIVE");

  // Initial epoch=1 manifest with cloud-1, then dynamically add cloud-2 -> epoch=2
  const bootstrapManifest = signClusterManifest(clusterSecret, {
    epoch: 1,
    updated_at_ms: Date.now(),
    nodes: [cloud1.descriptor],
    entities: {},
    tombstones: [],
  });

  const devRingPath = path.join(rootDir, "dev-ring.sqlite");
  const trainRingPath = path.join(rootDir, "train-ring.sqlite");

  let devPool = new CloudRelayPool({
    clusterSecret,
    peerId: "M_development",
    machineId: "development",
    subscribedEntities: ["M_development"],
    ringStorePath: devRingPath,
    initialManifest: bootstrapManifest,
  });
  pools.add(devPool);
  await devPool.start();

  const addRes = await devPool.addNode(cloud2.descriptor, { targetNodeId: "cloud-sh-1" });
  assert.equal(addRes.ok, true);
  await waitFor(() => devPool.getAuthenticatedNodeIds().includes("cloud-hz-2"), {
    label: "devPool connected to both cloud-sh-1 and cloud-hz-2",
  });
  assert.ok(devPool.epoch >= 2);

  let trainPool = new CloudRelayPool({
    clusterSecret,
    peerId: "M_training",
    machineId: "training",
    subscribedEntities: ["M_training"],
    ringStorePath: trainRingPath,
    initialManifest: devPool.manifest,
  });
  pools.add(trainPool);
  await trainPool.start();
  await waitFor(
    () =>
      trainPool.getAuthenticatedNodeIds().includes("cloud-sh-1") &&
      trainPool.getAuthenticatedNodeIds().includes("cloud-hz-2"),
    { label: "trainPool connected to dual cloud array" },
  );

  // 2. Boot 2 real `communication-core` HTTP MCP services (`development` & `training` with 16 conversations + boards)
  const scope = { host: "antigravity", surface: "desktop" };
  const devMain = { machine_id: "development", ...scope, conversation_id: "dev-main" };
  const trainRecipients = Array.from({ length: 16 }, (_, idx) => ({
    machine_id: "training",
    ...scope,
    conversation_id: `train-${String(idx + 1).padStart(2, "0")}`,
  }));
  const trainPrimary = trainRecipients[0];

  const relayRoute = {
    relay_key: "cloud-array-v1",
    group_id: "L_pair_development_training",
    route_generation: 1,
  };

  const uploadSharedDir = path.join(rootDir, "uploads");
  await fs.mkdir(uploadSharedDir, { recursive: true });

  async function bootMachineCore({
    machineId,
    localIdentities,
    peerMachineId,
    peerSenderAccount,
    inboundTargets,
    pool,
    artificialAdapterDelayMs = 0,
  }) {
    const cfgPath = path.join(rootDir, `${machineId}-core.json`);
    const contactsPath = path.join(rootDir, `${machineId}-contacts.json`);
    const stateDir = path.join(rootDir, `${machineId}-state`);
    await fs.writeFile(
      contactsPath,
      JSON.stringify({ schema_version: 1, machine_id: machineId, entries: [] }),
      "utf8",
    );

    const peerScope = { machine_id: peerMachineId, ...scope };
    const tokenOf = (id) => `tok-${machineId}-${id.conversation_id}`;
    const bindingOf = (id) => `bind-${machineId}-${id.conversation_id}`;

    await fs.writeFile(
      cfgPath,
      JSON.stringify({
        adapter_mode: "live_test",
        port: 0,
        local_machine_id: machineId,
        multi_recipient_enabled: true,
        address_book_file: contactsPath,
        allowed_conversation_ids: localIdentities.map((x) => x.conversation_id),
        adapters: [{ id: `adapter-${machineId}`, kind: "antigravity" }],
        targets: localIdentities.map((who) => ({
          ...who,
          binding_id: bindingOf(who),
          binding_generation: 1,
          adapter_id: `adapter-${machineId}`,
          capabilities: { next_model_boundary: true, when_idle: true },
        })),
        principals: localIdentities.map((who) => ({
          id: `prin-${who.conversation_id}`,
          token: tokenOf(who),
          identity: who,
          address_book_identity_bound: true,
          allowed_targets: localIdentities.map(bindingOf),
          allowed_target_scopes: [peerScope],
          allowed_host_lists: [peerScope],
        })),
      }),
      "utf8",
    );

    const transport = new CloudRelayTransport({
      pool,
      ownsPool: false,
      localMachineId: machineId,
      stagingRoot: path.join(rootDir, `${machineId}-bundle-stage`),
      peers: [
        {
          machine_id: peerMachineId,
          peer_id: `M_${peerMachineId}`,
          sender_account: peerSenderAccount,
          ...relayRoute,
        },
      ],
    });

    const baseAdapter = new MockAdapter();
    let slowDelayMs = artificialAdapterDelayMs;
    const adapter = {
      calls: baseAdapter.calls,
      async deliver(input) {
        if (slowDelayMs > 0) {
          await delay(slowDelayMs);
        }
        return baseAdapter.deliver(input);
      },
      query(input) {
        return baseAdapter.query(input);
      },
      setDelayMs(ms) {
        slowDelayMs = ms;
      },
    };

    const relayErrors = [];
    const service = await startLiveFromConfig({
      configPath: cfgPath,
      stateDir,
      factories: {
        antigravity: () => ({
          adapter,
          statusReader: {
            source: "stage4-status-reader",
            configured_delivery_modes: { next_model_boundary: true, when_idle: true },
            async getHostStatus() {
              return { host_online: true, host_can_receive: true };
            },
            async describeConversation() {
              return { conversation_exists: true, conversation_running: false };
            },
          },
          contentProvider: {
            async list() {
              return { conversations: localIdentities.map((x) => ({ conversation_id: x.conversation_id })), next_cursor: null };
            },
            async readRecent(address) {
              return { ...address, status: "idle", rounds: [] };
            },
          },
        }),
      },
      relay: {
        transport,
        autoPoll: true,
        onError: (err) => relayErrors.push(err?.code ?? String(err)),
        peers: [
          {
            ...relayRoute,
            machine_id: peerMachineId,
            sender_account: peerSenderAccount,
            channel: "cloud-relay",
            outbound_scopes: [scope],
            inbound_targets: inboundTargets,
            status_targets: inboundTargets,
            status_hosts: [scope],
            directory_scopes: [scope],
            allow_recipient_lists: true,
            trust_source_identity: true,
          },
        ],
      },
      boards: {
        enabled: true,
        principalIds: localIdentities.map((who) => `prin-${who.conversation_id}`),
        superAdminIdentities: [devMain],
        allowedUploadRoots: [uploadSharedDir],
        peerMachineIds: [peerMachineId],
        fileBundlePeers: [peerMachineId],
        syncIntervalMs: 80,
        notifyIntervalMs: 0,
      },
    });

    transport.bindLiveService(service);
    services.add(service);

    async function connectClient(who) {
      const client = new Client({ name: `mcp-${who.conversation_id}`, version: "1.0.0" });
      await client.connect(
        new StreamableHTTPClientTransport(new URL(service.url), {
          requestInit: { headers: { Authorization: `Bearer ${tokenOf(who)}` } },
        }),
      );
      mcpClients.add(client);
      return client;
    }

    return { service, transport, adapter, relayErrors, connectClient };
  }

  let devStack = await bootMachineCore({
    machineId: "development",
    localIdentities: [devMain],
    peerMachineId: "training",
    peerSenderAccount: "M_training",
    inboundTargets: [devMain],
    pool: devPool,
    artificialAdapterDelayMs: 0,
  });

  // Start training with 240ms host injection delay to strictly exceed core.mjs 150ms race window!
  let trainStack = await bootMachineCore({
    machineId: "training",
    localIdentities: trainRecipients,
    peerMachineId: "development",
    peerSenderAccount: "M_development",
    inboundTargets: trainRecipients,
    pool: trainPool,
    artificialAdapterDelayMs: 240,
  });

  let devClient = await devStack.connectClient(devMain);
  let trainClient01 = await trainStack.connectClient(trainPrimary);

  const callerOf = (who) => ({ host: who.host, conversation_id: who.conversation_id });

  // -------------------------------------------------------------------------
  // Gate 1: 1v1 pure text + >150ms slow-host race healing + 5-stage native ACK (0 fake receipt messages)
  // -------------------------------------------------------------------------
  const msg1Body = "你好训练机拍档喵～\r\n这是第 1 条纯净无识别头消息（带 CRLF 换行校验）！";
  const sent1 = await callMcpOk(devClient, "send_message", {
    caller: callerOf(devMain),
    target: trainPrimary,
    text: msg1Body,
    dedupe_key: "stage4-1v1-slow-heal",
  });
  const msg1Id = sent1.message.message_id;
  const deliv1Id = sent1.delivery.delivery_id;

  // Wait for stage 4 (HOST_DELIVERED) async healing even though training adapter slept 240ms (>150ms)
  await waitFor(
    () => devStack.service.core.store.getDelivery(deliv1Id)?.status === "accepted",
    { timeoutMs: 8_000, label: "1v1 slow-host (>150ms) delivery healed to accepted" },
  );
  assert.equal(trainStack.adapter.calls.length, 1);
  const trainLocalMsg1Id = trainStack.adapter.calls[0].message_id;
  const trainStoredMsg1 = trainStack.service.core.store.getMessage(trainLocalMsg1Id);
  assert.equal(trainStoredMsg1.envelope.text, msg1Body);
  assert.ok(!trainStoredMsg1.envelope.text.includes("[COMM_RELAY_V1]"), "Zero legacy envelope markers in delivered text");

  // Send processing -> done via native 0x12 STATE_TRACK_UPDATE
  await callMcpOk(trainClient01, "ack_processing", {
    caller: callerOf(trainPrimary),
    message_id: trainLocalMsg1Id,
    processing: "processing",
    note: "正在加载权重",
  });
  await waitFor(
    () => devStack.service.core.store.getMessage(msg1Id)?.processing === "processing",
    { label: "processing stage propagated to development" },
  );

  await callMcpOk(trainClient01, "ack_processing", {
    caller: callerOf(trainPrimary),
    message_id: trainLocalMsg1Id,
    processing: "done",
    note: "训练任务已接手",
  });
  await waitFor(
    () => devStack.service.core.store.getMessage(msg1Id)?.processing === "done",
    { label: "done stage propagated to development" },
  );

  // Verify zero fake receipt chat messages in devPool ringStore (only the 1 real outbound message exists)
  const devEnvelopesAfter1v1 = devPool.queryMessages({ limit: 50 });
  assert.equal(devEnvelopesAfter1v1.length, 1, "Zero receipt chat messages stored in ring buffer");
  const msg1RelayStates = devEnvelopesAfter1v1[0].states.map((s) => s.stage);
  assert.ok(msg1RelayStates.includes(DELIVERY_STAGES.CLOUD_STORED));
  assert.ok(msg1RelayStates.includes(DELIVERY_STAGES.HOST_DELIVERED));
  assert.ok(msg1RelayStates.includes(DELIVERY_STAGES.PROCESSED));

  // Turn off artificial delay for fast fanout tests
  trainStack.adapter.setDelayMs(0);

  // -------------------------------------------------------------------------
  // Gate 2: Full 16-recipient cross-machine fanout + independent per-recipient processing ACKs
  // -------------------------------------------------------------------------
  const fanoutRes = await callMcpOk(devClient, "send_message", {
    caller: callerOf(devMain),
    targets: trainRecipients,
    text: "全员广播：16 路跨机并发收件测试",
    dedupe_key: "stage4-fanout-16",
  });
  assert.equal(fanoutRes.results.length, 16);

  await waitFor(
    () =>
      fanoutRes.results.every(
        (r) => devStack.service.core.store.getDelivery(r.delivery_id)?.status === "accepted",
      ),
    { timeoutMs: 10_000, label: "all 16 recipients accepted" },
  );

  const trainClient02 = await trainStack.connectClient(trainRecipients[1]);
  const trainClient03 = await trainStack.connectClient(trainRecipients[2]);

  const findTrainLocalMsg = (convId, textSnippet) => {
    for (const c of trainStack.adapter.calls) {
      const m = trainStack.service.core.store.getMessage(c.message_id);
      if (m?.envelope?.target?.conversation_id === convId && m.envelope.text.includes(textSnippet)) {
        return m.message_id;
      }
    }
    return null;
  };

  await callMcpOk(trainClient01, "ack_processing", {
    caller: callerOf(trainRecipients[0]),
    message_id: findTrainLocalMsg("train-01", "16 路跨机"),
    processing: "done",
  });
  await callMcpOk(trainClient02, "ack_processing", {
    caller: callerOf(trainRecipients[1]),
    message_id: findTrainLocalMsg("train-02", "16 路跨机"),
    processing: "processing",
  });
  await callMcpOk(trainClient03, "ack_processing", {
    caller: callerOf(trainRecipients[2]),
    message_id: findTrainLocalMsg("train-03", "16 路跨机"),
    processing: "failed",
    note: "GPU 显存忙",
  });

  await waitFor(() => {
    const s0 = devStack.service.core.store.getMessage(fanoutRes.results[0].message_id)?.processing;
    const s1 = devStack.service.core.store.getMessage(fanoutRes.results[1].message_id)?.processing;
    const s2 = devStack.service.core.store.getMessage(fanoutRes.results[2].message_id)?.processing;
    return s0 === "done" && s1 === "processing" && s2 === "failed";
  }, { label: "independent 16-recipient processing states converged" });
  assert.equal(devStack.service.core.store.getMessage(fanoutRes.results[15].message_id)?.processing, "pending");

  // -------------------------------------------------------------------------
  // Gate 3: 28KB large message with heavy CQ-like & envelope-like substrings (no 1800-char limit!)
  // -------------------------------------------------------------------------
  const nastyUnit = "[CQ:at,qq=10001] [COMM_RELAY_V1] &amp; [brackets, commas & symbols]\n";
  const hugeBody = `HEAD_MARKER\n${nastyUnit.repeat(420)}TAIL_MARKER`;
  assert.ok(hugeBody.length > 28_000);

  const sentHuge = await callMcpOk(devClient, "send_message", {
    caller: callerOf(devMain),
    target: trainPrimary,
    text: hugeBody,
    dedupe_key: "stage4-huge-28kb-body",
  });
  await waitFor(
    () => devStack.service.core.store.getDelivery(sentHuge.delivery.delivery_id)?.status === "accepted",
    { timeoutMs: 10_000, label: "28KB CQ-heavy message accepted" },
  );
  const deliveredHugeId = findTrainLocalMsg("train-01", "HEAD_MARKER");
  assert.ok(deliveredHugeId);
  assert.equal(trainStack.service.core.store.getMessage(deliveredHugeId).envelope.text, hugeBody);

  // -------------------------------------------------------------------------
  // Gate 4: Cross-machine `communication_board` + 256KiB binary PURE-DATA-V2 bundle + tombstone anti-resurrection
  // -------------------------------------------------------------------------
  const binPayload = crypto.randomBytes(256 * 1024);
  const binSha256 = crypto.createHash("sha256").update(binPayload).digest("hex");
  const sampleUploadFile = path.join(uploadSharedDir, "checkpoint-256k.bin");
  await fs.writeFile(sampleUploadFile, binPayload);

  const createdBoard = await callMcpOk(devClient, "board", {
    caller: callerOf(devMain),
    action: "create",
    title: "多云跨机联调看板",
  });
  const syncBoardRef = {
    board_id: createdBoard.board_id,
    machine_id: "development",
  };

  await callMcpOk(devClient, "board", {
    caller: callerOf(devMain),
    action: "invite",
    board: syncBoardRef,
    members: [trainPrimary],
  });

  await callMcpOk(devClient, "board", {
    caller: callerOf(devMain),
    action: "post",
    board: syncBoardRef,
    body: "附上 256KiB 权重切片供训练机核验",
    files: [{ path: sampleUploadFile, name: "checkpoint-256k.bin" }],
  });

  // Wait for training machine board to receive both the post and the 256KiB binary attachment
  const trainBoardView = await waitFor(async () => {
    try {
      const readRes = await callMcpOk(trainClient01, "board", {
        caller: callerOf(trainPrimary),
        action: "read",
        board: syncBoardRef,
      });
      const post = readRes?.posts?.[0];
      const fileEntry = post?.files?.[0];
      const materializedPath = fileEntry?.local_path;
      if (post && fileEntry?.local_status === "ready" && materializedPath && existsSync(materializedPath)) {
        return { post, materializedPath };
      }
    } catch {}
    return null;
  }, { timeoutMs: 15_000, intervalMs: 80, label: "cross-machine board post + 256KiB attachment synced" });

  const syncedBytes = await fs.readFile(trainBoardView.materializedPath);
  assert.equal(syncedBytes.length, 256 * 1024);
  assert.equal(crypto.createHash("sha256").update(syncedBytes).digest("hex"), binSha256);

  // Verify spool released on cloud nodes after ackBundleEvents
  await delay(150);
  const h1AfterBundle = await cloud1.fetchHealthz();
  const h2AfterBundle = await cloud2.fetchHealthz();
  assert.equal((h1AfterBundle.json.stored_bundles ?? 0) + (h2AfterBundle.json.stored_bundles ?? 0), 0, "Cloud bundle spool deterministically released after receiver ACK");

  // Board archive + delete tombstone anti-resurrection check
  const createdEphBoard = await callMcpOk(devClient, "board", {
    caller: callerOf(devMain),
    action: "create",
    title: "待销毁看板",
  });
  const ephBoardRef = {
    board_id: createdEphBoard.board_id,
    machine_id: "development",
  };
  await callMcpOk(devClient, "board", {
    caller: callerOf(devMain),
    action: "invite",
    board: ephBoardRef,
    members: [trainPrimary],
  });
  await waitFor(async () => {
    try {
      const r = await callMcpOk(trainClient01, "board", {
        caller: callerOf(trainPrimary),
        action: "read",
        board: ephBoardRef,
      });
      return r?.board_id === ephBoardRef.board_id;
    } catch {
      return false;
    }
  }, { label: "ephemeral-board synced before dissolve" });

  const dissolvedEph = await callMcpOk(devClient, "board", {
    caller: callerOf(devMain),
    action: "dissolve",
    board: ephBoardRef,
  });
  await callMcpOk(devClient, "board", {
    caller: callerOf(devMain),
    action: "delete_archived",
    board: ephBoardRef,
    expected_archive_version: dissolvedEph.archive_version,
  });
  await waitFor(async () => {
    const listRes = await callMcpOk(trainClient01, "board", {
      caller: callerOf(trainPrimary),
      action: "list",
    });
    return !(listRes.boards ?? []).some((b) => b.board_id === ephBoardRef.board_id);
  }, { timeoutMs: 10_000, label: "ephemeral-board tombstone propagated to training" });

  // -------------------------------------------------------------------------
  // Gate 5: Offline unread accumulation + live `replaceNode(cloud-1 -> cloud-3)` automatic DRAINING -> IDLE + kill cloud-1
  // -------------------------------------------------------------------------
  // Take training offline temporarily
  await mcpClients.delete(trainClient01);
  await trainClient01.close().catch(() => {});
  await trainClient02.close().catch(() => {});
  await trainClient03.close().catch(() => {});
  await services.delete(trainStack.service);
  await trainStack.service.close();
  await pools.delete(trainPool);
  await trainPool.close();

  // Send 2 messages while training is offline (cloud-sh-1 has higher priority=120 so it holds them)
  const offlineSent1 = await callMcpOk(devClient, "send_message", {
    caller: callerOf(devMain),
    target: trainPrimary,
    text: "训练机离线期间积压消息 #1（准备随热插拔迁移）",
    dedupe_key: "stage4-offline-drain-1",
  });
  const offlineSent2 = await callMcpOk(devClient, "send_message", {
    caller: callerOf(devMain),
    target: trainPrimary,
    text: "训练机离线期间积压消息 #2（旧云退场前自动移交新云）",
    dedupe_key: "stage4-offline-drain-2",
  });
  await devStack.service.core.dispatchPending();
  await delay(150);

  // Trigger zero-downtime hot-swap: replace cloud-sh-1 with cloud-spare-3!
  const replaceRes = await devPool.replaceNode({
    oldNodeId: "cloud-sh-1",
    newNode: cloud3.descriptor,
    targetNodeId: "cloud-sh-1",
  });
  assert.equal(replaceRes.ok, true);

  // Wait for cloud-sh-1 to hand off all stored envelopes to cloud-spare-3 and reach `IDLE`!
  const drainedHealth = await waitFor(async () => {
    const h = await cloud1.fetchHealthz();
    return h.json?.state === "IDLE" ? h.json : null;
  }, { timeoutMs: 15_000, intervalMs: 80, label: "cloud-sh-1 automatically drained and transitioned to IDLE" });
  assert.equal(drainedHealth.state, "IDLE");

  await waitFor(() => devPool.getAuthenticatedNodeIds().includes("cloud-spare-3"), {
    label: "devPool automatically connected to replacement node cloud-spare-3",
  });

  // Physically terminate old cloud-sh-1 process!
  await cloud1.stop();
  servers.delete(cloud1);

  // Bring training back online — bootstrap from cloud-hz-2 (still alive from training's old persisted manifest!)
  trainPool = new CloudRelayPool({
    clusterSecret,
    peerId: "M_training",
    machineId: "training",
    subscribedEntities: ["M_training"],
    ringStorePath: trainRingPath,
  });
  pools.add(trainPool);
  await trainPool.start();

  // Training automatically learns the new epoch manifest from cloud-hz-2 and connects to cloud-spare-3!
  await waitFor(
    () =>
      trainPool.getAuthenticatedNodeIds().includes("cloud-hz-2") &&
      trainPool.getAuthenticatedNodeIds().includes("cloud-spare-3"),
    { timeoutMs: 10_000, label: "reconnected training pool auto-discovered cloud-spare-3 via manifest gossip" },
  );

  trainStack = await bootMachineCore({
    machineId: "training",
    localIdentities: trainRecipients,
    peerMachineId: "development",
    peerSenderAccount: "M_development",
    inboundTargets: trainRecipients,
    pool: trainPool,
    artificialAdapterDelayMs: 0,
  });
  trainClient01 = await trainStack.connectClient(trainPrimary);

  // Verify both offline messages arrived intact at training despite cloud-sh-1 being dead!
  await waitFor(
    () =>
      devStack.service.core.store.getDelivery(offlineSent1.delivery.delivery_id)?.status === "accepted" &&
      devStack.service.core.store.getDelivery(offlineSent2.delivery.delivery_id)?.status === "accepted",
    { timeoutMs: 12_000, label: "offline messages handed off from killed cloud-sh-1 delivered & accepted on training" },
  );

  // Offline-sender `state_xor_hex` reconciliation check:
  // Shut down development completely while training calls `ack_processing(done)`,
  // then reboot development — envelopes are already in_sync, so `state_xor_hex` heals `done`!
  const trainOfflineMsg1Id = findTrainLocalMsg("train-01", "积压消息 #1");
  assert.ok(trainOfflineMsg1Id);

  mcpClients.delete(devClient);
  await devClient.close().catch(() => {});
  services.delete(devStack.service);
  await devStack.service.close();
  pools.delete(devPool);
  await devPool.close();

  await callMcpOk(trainClient01, "ack_processing", {
    caller: callerOf(trainPrimary),
    message_id: trainOfflineMsg1Id,
    processing: "done",
    note: "开发机合盖离线期间完成的训练任务",
  });
  await delay(150);

  devPool = new CloudRelayPool({
    clusterSecret,
    peerId: "M_development",
    machineId: "development",
    subscribedEntities: ["M_development"],
    ringStorePath: devRingPath,
  });
  pools.add(devPool);
  devStack = await bootMachineCore({
    machineId: "development",
    localIdentities: [devMain],
    peerMachineId: "training",
    peerSenderAccount: "M_training",
    inboundTargets: [devMain],
    pool: devPool,
    artificialAdapterDelayMs: 0,
  });
  await devPool.start();
  devClient = await devStack.connectClient(devMain);

  await waitFor(
    () => devStack.service.core.store.getMessage(offlineSent1.message.message_id)?.processing === "done",
    { timeoutMs: 10_000, label: "offline sender converged to processing=done via state_xor_hex RangeSync" },
  );

  // -------------------------------------------------------------------------
  // Gate 6: Catastrophic cloud disk wipe -> zero-arg automatic outbound RangeSync backfill + tombstone anti-resurrection
  // -------------------------------------------------------------------------
  // Send a sacrificial raw message & tombstone it before wiping cloud-hz-2
  const deadMsg = await devPool.sendMessage({
    targetEntity: "M_training",
    msgId: "msg_tombstoned_dead_01",
    dedupeKey: "dedupe_tombstoned_dead_01",
    payload: { op: "ephemeral_note", body: "这条已删除消息绝不能在云重装后复活" },
  });
  assert.ok(deadMsg.msg_id);
  await devPool.addTombstone({ kind: "message", targetId: "msg_tombstoned_dead_01" });
  await trainPool.triggerRangeSyncAll();

  // Take training offline so ONLY `devPool` (subscribed ONLY to `["M_development"]`, NOT `"M_training"`!) is online when cloud-hz-2 is wiped!
  mcpClients.delete(trainClient01);
  await trainClient01.close().catch(() => {});
  services.delete(trainStack.service);
  await trainStack.service.close();
  pools.delete(trainPool);
  await trainPool.close();

  const savedCloud2Port = cloud2.port;
  await cloud2.stop();
  const entriesInCloud2 = await fs.readdir(cloud2.dataDir);
  for (const name of entriesInCloud2) {
    if (name.endsWith(".redb") || name.endsWith(".lock") || name === "bundles") {
      await fs.rm(path.join(cloud2.dataDir, name), { recursive: true, force: true });
    }
  }

  cloud2.listenPort = savedCloud2Port;
  await cloud2.start();
  const h2Wiped = await cloud2.fetchHealthz();
  assert.equal(h2Wiped.json.stored_messages, 0, "cloud-hz-2 redb wiped clean to 0 messages");

  // Re-add wiped cloud-hz-2: `devPool` must automatically push higher-epoch manifest (with tombstones)
  // AND automatically backfill outbound messages addressed to offline `M_training` with ZERO manual triggerRangeSyncAll!
  await devPool.addNode(cloud2.descriptor, { targetNodeId: "cloud-spare-3" });
  await waitFor(() => devPool.getAuthenticatedNodeIds().includes("cloud-hz-2"), {
    timeoutMs: 10_000,
    label: "devPool re-authenticated to wiped cloud-hz-2",
  });

  const h2Healed = await waitFor(async () => {
    const h = await cloud2.fetchHealthz();
    return (h.json?.stored_messages ?? 0) >= 3 ? h.json : null;
  }, { timeoutMs: 10_000, label: "wiped cloud-hz-2 auto-healed outbound M_training messages from devPool with zero manual args" });
  assert.ok(h2Healed.stored_messages >= 3);
  assert.equal(devPool.ringStore.isTombstoned("msg_tombstoned_dead_01", "M_training"), true, "Tombstone preserved; dead message did not resurrect");

  // Bring training back online
  trainPool = new CloudRelayPool({
    clusterSecret,
    peerId: "M_training",
    machineId: "training",
    subscribedEntities: ["M_training"],
    ringStorePath: trainRingPath,
  });
  pools.add(trainPool);
  await trainPool.start();
  trainStack = await bootMachineCore({
    machineId: "training",
    localIdentities: trainRecipients,
    peerMachineId: "development",
    peerSenderAccount: "M_development",
    inboundTargets: trainRecipients,
    pool: trainPool,
    artificialAdapterDelayMs: 0,
  });
  trainClient01 = await trainStack.connectClient(trainPrimary);

  // -------------------------------------------------------------------------
  // Gate 7: Public `/hook/<token>` signed external event ingress
  // -------------------------------------------------------------------------
  const ghSecret = "whsec_stage4_test_secret";
  await devPool.registerWebhook({
    hookToken: "gh_ci_stage4",
    targetEntity: "M_development",
    githubSecret: ghSecret,
    targetNodeId: "cloud-spare-3",
  });

  const webhookPayload = Buffer.from(
    JSON.stringify({ action: "completed", workflow: "ci", conclusion: "success" }),
    "utf8",
  );
  // Unauthorized signature -> 401
  const badHook = await httpsRequestJson({
    host: "127.0.0.1",
    port: cloud3.port,
    certSha256: cloud3.certSha256,
    method: "POST",
    path: "/hook/gh_ci_stage4",
    headers: {
      "Content-Type": "application/json",
      "X-Hub-Signature-256": "sha256=0000000000000000000000000000000000000000000000000000000000000000",
    },
    bodyBuffer: webhookPayload,
  });
  assert.equal(badHook.statusCode, 401);

  // Valid HMAC-SHA256 signature -> 202 + encrypted push into devTransport externalEvents
  const goodSig = `sha256=${crypto.createHmac("sha256", ghSecret).update(webhookPayload).digest("hex")}`;
  const goodHook = await httpsRequestJson({
    host: "127.0.0.1",
    port: cloud3.port,
    certSha256: cloud3.certSha256,
    method: "POST",
    path: "/hook/gh_ci_stage4",
    headers: {
      "Content-Type": "application/json",
      "X-GitHub-Event": "workflow_run",
      "X-GitHub-Delivery": "deliv-stage4-001",
      "X-Hub-Signature-256": goodSig,
    },
    bodyBuffer: webhookPayload,
  });
  assert.equal(goodHook.statusCode, 202);

  const extEvent = await waitFor(() => devStack.transport.readExternalEvents()[0] ?? null, {
    timeoutMs: 8_000,
    label: "encrypted external_event pushed to M_development",
  });
  assert.equal(extEvent.origin_kind, ORIGIN_KINDS.EXTERNAL_EVENT);
  assert.equal(extEvent.payload.op, "external_event");
  assert.ok(String(extEvent.payload.body).includes('"conclusion":"success"'));

  // Standalone scale-down `drainNode` check (retiring cloud-hz-2 to IDLE without needing a new replacement server)
  const drainOnlyRes = await devPool.drainNode({ oldNodeId: "cloud-hz-2", targetNodeId: "cloud-hz-2" });
  assert.equal(drainOnlyRes.ok, true);
  const h2DrainedIdle = await waitFor(async () => {
    const h = await cloud2.fetchHealthz();
    return h.json?.state === "IDLE" ? h.json : null;
  }, { timeoutMs: 12_000, intervalMs: 80, label: "standalone drainNode transitioned cloud-hz-2 to IDLE" });
  assert.equal(h2DrainedIdle.state, "IDLE");

  // -------------------------------------------------------------------------
  // Gate 8: Deterministic shutdown & zero leaked active resources
  // -------------------------------------------------------------------------
  for (const client of [...mcpClients].reverse()) {
    await client.close();
    mcpClients.delete(client);
  }
  for (const svc of [...services].reverse()) {
    await svc.close();
    services.delete(svc);
  }
  for (const pool of [...pools].reverse()) {
    await pool.close();
    pools.delete(pool);
  }
  for (const srv of [...servers].reverse()) {
    await srv.stop();
    servers.delete(srv);
  }

  await delay(80);
  const lingeringSockets = process
    .getActiveResourcesInfo()
    .filter((r) => r === "TCPSocketWrap" || r === "TLSWrap" || r === "TCPServerWrap");
  assert.deepEqual(lingeringSockets, [], `Expected 0 lingering TCP/TLS handles after close, got: ${lingeringSockets.join(",")}`);
  assert.deepEqual(devStack.relayErrors, []);
  assert.deepEqual(trainStack.relayErrors, []);
});
