import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { Client } from "../../communication-core/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js";
import { StreamableHTTPClientTransport } from "../../communication-core/node_modules/@modelcontextprotocol/sdk/dist/esm/client/streamableHttp.js";
import { startLiveFromConfig } from "../../communication-core/src/live-runtime.mjs";
import { MockAdapter } from "../../communication-core/src/adapters/mock.mjs";
import { InMemoryRelayBus } from "../../communication-core/src/transports/napcat-relay.mjs";

import {
  CloudRelayPool,
  CloudRelayTransport,
  FallbackRelayTransport,
  NODE_STATES,
  ORIGIN_KINDS,
  createRelayError,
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
  throw new Error(`cat-relay-server binary not found (${candidates.join(", ")})`);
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
  constructor({ binPath, nodeId, dataDir, clusterSecret, listenPort = 0, priority = 100 }) {
    this.binPath = binPath;
    this.nodeId = nodeId;
    this.dataDir = dataDir;
    this.clusterSecret = clusterSecret;
    this.listenPort = listenPort;
    this.priority = priority;
    this.proc = null;
    this.rlErr = null;
    this.port = 0;
    this.certSha256 = null;
  }

  async start() {
    await fs.mkdir(this.dataDir, { recursive: true });
    this.proc = spawn(
      this.binPath,
      [
        "--node-id", this.nodeId,
        "--listen", `127.0.0.1:${this.listenPort}`,
        "--data-dir", this.dataDir,
        "--cluster-secret", this.clusterSecret,
        "--priority", String(this.priority),
        "--worker-threads", "2",
      ],
      { stdio: ["ignore", "pipe", "pipe"], windowsHide: true },
    );
    this.rlErr = readline.createInterface({ input: this.proc.stdout });
    const stderrLines = [];
    const rlStderr = readline.createInterface({ input: this.proc.stderr });
    rlStderr.on("line", (line) => stderrLines.push(line));
    const ready = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Server ${this.nodeId} startup timeout: ${stderrLines.join(" | ")}`)), 15_000);
      this.rlErr.on("line", (line) => {
        try {
          const parsed = JSON.parse(line);
          if (parsed.event === "listening") {
            clearTimeout(timer);
            resolve(parsed);
          }
        } catch {}
      });
      this.proc.once("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`Server ${this.nodeId} exited early (${code}): ${stderrLines.join(" | ")}`));
      });
    });
    rlStderr.close();
    const listenParts = String(ready.listen ?? "").split(":");
    this.port = Number(listenParts[listenParts.length - 1]);
    this.listenPort = this.port;
    this.certSha256 = String(ready.cert_sha256).toLowerCase();
    return ready;
  }

  async stop() {
    if (!this.proc) return;
    const proc = this.proc;
    this.proc = null;
    if (this.rlErr) {
      this.rlErr.close();
      this.rlErr = null;
    }
    if (proc.exitCode === null && !proc.killed) {
      await new Promise((resolve) => {
        const timer = setTimeout(() => {
          try { proc.kill("SIGKILL"); } catch {}
          resolve();
        }, 4_000);
        proc.once("exit", () => {
          clearTimeout(timer);
          resolve();
        });
        try { proc.kill("SIGTERM"); } catch { resolve(); }
      });
    }
  }
}

async function openMcpClient(url, token) {
  const client = new Client({ name: "stage9-adv-client", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(url), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  });
  await client.connect(transport);
  return {
    client,
    async close() {
      await client.close().catch(() => {});
      await transport.close().catch(() => {});
    },
  };
}

async function callMcpOk(client, name, args) {
  const fullName = name.startsWith("communication_") ? name : `communication_${name}`;
  const res = await client.callTool({ name: fullName, arguments: args });
  assert.notEqual(res.isError, true, `MCP tool ${fullName} failed: ${JSON.stringify(res.structuredContent ?? res.content)}`);
  return res.structuredContent;
}

test("Stage 9 Real NapcatRelayTransport Contract: dual-arg poll/pollBundles, >32 multi-page bundles without has_more, 32-chunk ack, and RELAY_CURSOR_EXPIRED recovery", async () => {
  const bus = new InMemoryRelayBus({ maxEventsPerRoute: 6 });
  bus.registerMachine({ machine_id: "development", qq_id: "10001", bundle_enabled: true });
  bus.registerMachine({ machine_id: "training", qq_id: "20002", bundle_enabled: true });
  bus.registerRoute({
    relay_key: "rel_real_napcat",
    group_id: "grp_real_napcat",
    channel: "qq",
    members: ["development", "training"],
    generation: 1,
    rate_limit_per_minute: 500,
  });

  const devNapcat = bus.createTransportFor("development", { bundleEnabled: true });
  const trainNapcat = bus.createTransportFor("training", { bundleEnabled: true });

  // Stub offline primary so FallbackRelayTransport exercises real NapcatRelayTransport end-to-end.
  const offlinePrimary = {
    bundleEnabled: true,
    isCloudHealthy: () => false,
    getEffectiveLimits: () => ({ maxFrameChars: 262_144, enforceCqBudget: false, maxAttachmentBytes: 64 * 1024 * 1024, maxTotalAttachmentBytes: 128 * 1024 * 1024 }),
    async sendFrame() { throw createRelayError("NO_ACTIVE_CLOUD_NODES", "offline"); },
    async sendBundle() { throw createRelayError("NO_ACTIVE_CLOUD_NODES", "offline"); },
    async poll() { return { ok: true, ingested_count: 0, ignored_count: 0, history_gaps: [] }; },
    async readEvents() { return { ok: true, events: [], next_cursor: null, has_more: false, route_gaps: [] }; },
    async pollBundles() { return { ok: true, next_cursor: null }; },
    async readBundleEvents() { return { ok: true, events: [], next_cursor: null, has_more: false, errors: [] }; },
    async ackBundleEvents() { return { ok: true, acked_count: 0 }; },
    async close() {},
  };

  const trainFallback = new FallbackRelayTransport({
    primary: offlinePrimary,
    fallback: trainNapcat,
    ownsPrimary: true,
    ownsFallback: true,
    fallbackIdlePollIntervalMs: 0,
    fallbackIdleBundlePollIntervalMs: 0,
    fallbackDegradedPollIntervalMs: 0,
    fallbackActivePollIntervalMs: 0,
    fallbackDegradedBundlePollIntervalMs: 0,
    fallbackActiveBundlePollIntervalMs: 0,
    fallbackErrorBackoffBaseMs: 0,
  });

  try {
    // P0-1: Real NapcatRelayTransport enforces strict 2-arg (params, ctx) validation!
    const ac = new AbortController();
    const pollRes = await trainFallback.poll({ max_pages: 2 }, { signal: ac.signal });
    assert.equal(pollRes.ok, true);
    const pbRes = await trainFallback.pollBundles({ cursor: null, limit: 32 }, { signal: ac.signal });
    assert.equal(pbRes.ok, true);

    // P0-2: Push 36 bundles (> 32 single-page cap) via real NapcatRelayTransport (which returns NO `has_more`).
    for (let i = 0; i < 36; i += 1) {
      await devNapcat.sendBundle({
        dedupe_key: `multi_page_bnd_${i}`,
        target_machine: "training",
        op: "message",
        source: "antigravity/desktop/dev",
        recipients: ["antigravity/desktop/train"],
        payload_json: {
          op: "message",
          from_machine: "development",
          to_machine: "training",
          source: "antigravity/desktop/dev",
          recipients: ["antigravity/desktop/train"],
          body: `Bundle #${i}`,
          meta: { request_id: `req_mp_${i}`, hop_count: 1 },
        },
        meta: { request_id: `req_mp_${i}`, hop_count: 1 },
        attachments: [],
      });
    }

    let bpCur = null;
    for (let i = 0; i < 4; i += 1) {
      const r = await trainFallback.pollBundles({ cursor: bpCur, limit: 32 }, { signal: ac.signal });
      bpCur = r.next_cursor;
      if (!bpCur) break;
    }
    const receivedIds = [];
    let cur = null;
    for (let p = 0; p < 4; p += 1) {
      const page = await trainFallback.readBundleEvents({ cursor: cur, limit: 32 }, { signal: ac.signal });
      for (const ev of page.events) receivedIds.push(ev.event_id);
      if (!page.has_more || !page.next_cursor) break;
      cur = page.next_cursor;
    }
    assert.equal(receivedIds.length, 36, "Must drain all 36 bundles across multiple pages without relying on has_more");

    // P2: Acking > 32 bundle IDs at once must auto-chunk to <= 32 for real NapcatRelayTransport!
    const ackRes = await trainFallback.ackBundleEvents({ event_ids: receivedIds }, { signal: ac.signal });
    assert.equal(ackRes.ok, true);
    const afterAck = await trainFallback.readBundleEvents({ cursor: null, limit: 32 });
    assert.equal(afterAck.events.length, 0, "All 36 bundles must be cleared after chunked ack");

    // P1-1: Trigger real RELAY_CURSOR_EXPIRED by advancing bus past maxEventsPerRoute (6) while cursor sits at 1.
    await devNapcat.sendFrame({
      dedupe_key: "exp_seed_0",
      target_machine: "training",
      op: "message",
      source: "antigravity/desktop/dev",
      recipients: ["antigravity/desktop/train"],
      body: "seed 0",
      meta: { request_id: "req_exp_0", hop_count: 1 },
    });
    await trainFallback.poll({}, { signal: ac.signal });
    const firstRead = await trainFallback.readEvents({ cursor: null, limit: 50 });
    assert.equal(firstRead.events.length, 1);

    // Push 10 more messages directly into bus so seq 1..4 are evicted (maxEventsPerRoute=6)
    for (let i = 1; i <= 10; i += 1) {
      await devNapcat.sendFrame({
        dedupe_key: `exp_burst_${i}`,
        target_machine: "training",
        op: "message",
        source: "antigravity/desktop/dev",
        recipients: ["antigravity/desktop/train"],
        body: `burst ${i}`,
        meta: { request_id: `req_exp_${i}`, hop_count: 1 },
      });
    }
    // Next poll must automatically catch RELAY_CURSOR_EXPIRED, reset cursor, and ingest latest retained events!
    await trainFallback.poll({}, { signal: ac.signal });
    const recovered = await trainFallback.readEvents({ cursor: firstRead.next_cursor, limit: 50 });
    assert.ok(recovered.events.length >= 6, `Expected >=6 recovered events after RELAY_CURSOR_EXPIRED, got ${recovered.events.length}`);
    assert.ok(trainFallback.getDiagnostics().stats.cursor_expirations_recovered >= 1);

    // P1-3: Multi-recipient delivery_ack dedupe distinguishes different target_key states!
    const dackA = {
      source_machine: "training",
      frame: {
        op: "delivery_ack",
        in_reply_to: "rly_multi_1",
        meta: {
          ok: true,
          origin_relay_id: "rly_multi_1",
          request_id: "req_multi_1",
          recipient_deliveries: [
            { target_key: "target_A", delivery_status: "accepted" },
            { target_key: "target_B", delivery_status: "prepared" },
          ],
        },
      },
    };
    const dackB = {
      source_machine: "training",
      frame: {
        op: "delivery_ack",
        in_reply_to: "rly_multi_1",
        meta: {
          ok: true,
          origin_relay_id: "rly_multi_1",
          request_id: "req_multi_1",
          recipient_deliveries: [
            { target_key: "target_A", delivery_status: "prepared" },
            { target_key: "target_B", delivery_status: "accepted" },
          ],
        },
      },
    };
    const dualAckPrimary = {
      ...offlinePrimary,
      readEvents: async () => ({ ok: true, events: [dackA, dackB], next_cursor: "2", has_more: false, route_gaps: [] }),
    };
    const multiAckTransport = new FallbackRelayTransport({ primary: dualAckPrimary, fallback: null });
    const ackRead = await multiAckTransport.readEvents({ cursor: null, limit: 50 });
    assert.equal(ackRead.events.length, 2, "Distinct multi-recipient delivery_ack states must NOT collide/dedupe");
    await multiAckTransport.close();

    // P1-2: Byte-bounded text queue caps retained memory even with large 120 KiB frames.
    const bigBody = "X".repeat(120 * 1024);
    let seq = 0;
    const bigPrimary = {
      ...offlinePrimary,
      readEvents: async ({ cursor }) => {
        if (cursor) return { ok: true, events: [], next_cursor: cursor, has_more: false, route_gaps: [] };
        const events = Array.from({ length: 12 }, (_, idx) => ({
          event_id: `big_${++seq}`,
          relay_id: `big_${seq}`,
          source_machine: "training",
          frame: { op: "message", relay_id: `big_${seq}`, body: bigBody, meta: { request_id: `req_big_${idx}` } },
        }));
        return { ok: true, events, next_cursor: String(seq), has_more: false, route_gaps: [] };
      },
    };
    const boundedTransport = new FallbackRelayTransport({
      primary: bigPrimary,
      fallback: null,
      maxMergedBytes: 512 * 1024,
    });
    await boundedTransport.readEvents({ cursor: null, limit: 50 });
    const diag = boundedTransport.getDiagnostics();
    assert.ok(diag.merged_text_bytes <= 512 * 1024, `Merged bytes ${diag.merged_text_bytes} must stay <= 512 KiB`);
    assert.ok(diag.merged_text_buffered <= 4, `Expected <=4 retained 120KiB frames under 512KiB cap, got ${diag.merged_text_buffered}`);
    await boundedTransport.close();
  } finally {
    await trainFallback.close();
    await devNapcat.close();
  }
});

test("Stage 9 P0-3 & P1-4 Safety: NOT_AUTHENTICATED falls back & evicts ringStore, CONNECTION_CLOSED preserves outcome_unknown, non-cloud errors never trip circuit", async () => {
  const bus = new InMemoryRelayBus();
  bus.registerMachine({ machine_id: "development", qq_id: "10001", bundle_enabled: true });
  bus.registerMachine({ machine_id: "training", qq_id: "20002", bundle_enabled: true });
  bus.registerRoute({ relay_key: "rel_p03", group_id: "grp_p03", channel: "qq", members: ["development", "training"], generation: 1 });
  const devNapcat = bus.createTransportFor("development", { bundleEnabled: true });

  let evictedKeys = [];
  let nextErr = null;
  const mockPrimary = {
    bundleEnabled: true,
    isCloudHealthy: () => true,
    evictUnsentEnvelope(targetMachine, dedupeKey) {
      evictedKeys.push(`${targetMachine}:${dedupeKey}`);
      return true;
    },
    async sendFrame() { throw nextErr; },
    async sendBundle() { throw nextErr; },
    async poll() { return { ok: true, ingested_count: 0, ignored_count: 0, history_gaps: [] }; },
    async readEvents() { return { ok: true, events: [], next_cursor: null, has_more: false, route_gaps: [] }; },
    async close() {},
  };

  const fallbackTransport = new FallbackRelayTransport({
    primary: mockPrimary,
    fallback: devNapcat,
    ownsPrimary: true,
    ownsFallback: true,
    fallbackCooldownMs: 60_000,
  });

  try {
    // 1. Non-cloud error (relay_route_not_found) must NOT trip circuit breaker or call QQ.
    nextErr = createRelayError("relay_route_not_found", "unknown machine");
    await assert.rejects(() => fallbackTransport.sendFrame({
      dedupe_key: "dk_non_cloud",
      target_machine: "unknown_m",
      op: "message",
      source: "antigravity/desktop/dev",
      recipients: ["antigravity/desktop/x"],
      body: "hi",
      meta: { request_id: "req_nc", hop_count: 1 },
    }), (e) => e.code === "relay_route_not_found");
    assert.equal(fallbackTransport.mode, "cloud", "Non-cloud error must NOT trip cloud circuit");

    // 2. Aborted signal must throw abort error immediately without hitting NapcatRelayTransport invalid_input.
    const abortedAc = new AbortController();
    abortedAc.abort(new Error("user cancelled"));
    await assert.rejects(() => fallbackTransport.sendFrame({
      dedupe_key: "dk_aborted",
      target_machine: "training",
      op: "message",
      source: "antigravity/desktop/dev",
      recipients: ["antigravity/desktop/train"],
      body: "hi",
      meta: { request_id: "req_ab", hop_count: 1 },
    }, { signal: abortedAc.signal }), /user cancelled/);
    assert.equal(fallbackTransport.mode, "cloud");

    // 3. CONNECTION_CLOSED after socket write is ambiguous -> MUST preserve outcome_unknown, NEVER blind-resend via QQ!
    nextErr = createRelayError("ALL_CLOUD_NODES_FAILED", "dropped mid-flight", {
      attempts: [{ nodeId: "n1", code: "CONNECTION_CLOSED", message: "closed" }],
    });
    await assert.rejects(() => fallbackTransport.sendFrame({
      dedupe_key: "dk_conn_closed",
      target_machine: "training",
      op: "message",
      source: "antigravity/desktop/dev",
      recipients: ["antigravity/desktop/train"],
      body: "ambiguous write",
      meta: { request_id: "req_cc", hop_count: 1 },
    }), (e) => e.code === "ALL_CLOUD_NODES_FAILED");
    assert.equal(fallbackTransport.getDiagnostics().stats.fallback_frames_sent, 0, "CONNECTION_CLOSED must NOT blind-resend on QQ");
    assert.equal(evictedKeys.length, 0, "Ambiguous write must NOT evict ringStore");
  } finally {
    await fallbackTransport.close();
  }

  // 4. Fresh instance: NOT_AUTHENTICATED (real node-connection code) -> safe fallback + evict ringStore!
  evictedKeys = [];
  const devNapcat2 = bus.createTransportFor("development", { bundleEnabled: true });
  const ft2 = new FallbackRelayTransport({
    primary: mockPrimary,
    fallback: devNapcat2,
    ownsPrimary: true,
    ownsFallback: true,
  });
  try {
    nextErr = createRelayError("ALL_CLOUD_NODES_FAILED", "not auth", {
      attempts: [{ nodeId: "n1", code: "NOT_AUTHENTICATED", message: "not authenticated" }],
    });
    const res = await ft2.sendFrame({
      dedupe_key: "dk_not_auth",
      target_machine: "training",
      op: "message",
      source: "antigravity/desktop/dev",
      recipients: ["antigravity/desktop/train"],
      body: "safe fallback on NOT_AUTHENTICATED",
      meta: { request_id: "req_na", hop_count: 1 },
    });
    assert.equal(res.ok, true);
    assert.deepEqual(evictedKeys, ["training:dk_not_auth"], "Must evict unsent ringStore envelope before QQ handoff");
    assert.equal(ft2.getDiagnostics().stats.fallback_frames_sent, 1);
  } finally {
    await ft2.close();
  }
});

test("Stage 9 P0-4 & Stage 11 E2E: QQ-inbound -> cloud staggered reconnect cross-transport processing_ack via RangeSync + Webhook -> EventHub bridge", async (t) => {
  const binPath = resolveRelayServerBinary();
  const workDir = await fs.mkdtemp(path.join(os.tmpdir(), "cloud-relay-p04-e2e-"));
  const servers = new Set();
  const services = new Set();
  const mcpClients = new Set();

  t.after(async () => {
    for (const s of [...services].reverse()) await s.close().catch(() => {});
    for (const c of [...mcpClients].reverse()) await c.close().catch(() => {});
    for (const srv of [...servers].reverse()) await srv.stop().catch(() => {});
    await fs.rm(workDir, { recursive: true, force: true }).catch(() => {});
  });

  const secret = "crs_v1_stage9_p04_secret_000000000000000000000000000000000000";
  const cloud1 = new RealRelayServerProcess({
    binPath,
    nodeId: "p04-cloud-1",
    dataDir: path.join(workDir, "cloud1"),
    clusterSecret: secret,
    priority: 120,
  });
  servers.add(cloud1);
  await cloud1.start();
  const savedPort = cloud1.port;

  const manifest = signClusterManifest(secret, {
    epoch: 1,
    updated_at_ms: Date.now(),
    nodes: [
      {
        node_id: "p04-cloud-1",
        endpoints: [{ host: "127.0.0.1", port: savedPort, high_bandwidth: true }],
        cert_sha256: cloud1.certSha256,
        state: NODE_STATES.ACTIVE,
        priority: 120,
      },
    ],
    entities: {},
    tombstones: [],
  });

  // Stop cloud BEFORE booting peers so message M1 goes purely through real NapcatRelayTransport!
  await cloud1.stop();

  const bus = new InMemoryRelayBus();
  bus.registerMachine({ machine_id: "development", qq_id: "10001", bundle_enabled: true });
  bus.registerMachine({ machine_id: "training", qq_id: "20002", bundle_enabled: true });
  bus.registerRoute({ relay_key: "rel_p04", group_id: "grp_p04", channel: "qq", members: ["development", "training"], generation: 1 });

  const scope = { host: "antigravity", surface: "desktop" };
  const devMain = { machine_id: "development", ...scope, conversation_id: "dev-p04" };
  const trainMain = { machine_id: "training", ...scope, conversation_id: "train-p04" };

  async function bootCore(machineId, remoteId, senderAccount, localConv) {
    const dir = path.join(workDir, `core-${machineId}`);
    const stateDir = path.join(dir, "state");
    await fs.mkdir(stateDir, { recursive: true });
    const contactsPath = path.join(dir, "contacts.json");
    await fs.writeFile(contactsPath, JSON.stringify({ schema_version: 1, machine_id: machineId, entries: [] }), "utf8");
    const token = `tok-${machineId}`;
    const bindingId = `bind-${machineId}`;
    const cfgPath = path.join(dir, "config.json");
    const peerScope = { machine_id: remoteId, ...scope };
    await fs.writeFile(cfgPath, JSON.stringify({
      adapter_mode: "live_test",
      port: 0,
      local_machine_id: machineId,
      multi_recipient_enabled: true,
      address_book_file: contactsPath,
      allowed_conversation_ids: [localConv.conversation_id],
      adapters: [{ id: `adapter-${machineId}`, kind: "antigravity" }],
      targets: [{
        ...localConv,
        binding_id: bindingId,
        binding_generation: 1,
        adapter_id: `adapter-${machineId}`,
        capabilities: { next_model_boundary: true, when_idle: true },
      }],
      principals: [{
        id: `prin-${machineId}`,
        token,
        identity: localConv,
        address_book_identity_bound: true,
        allowed_targets: [bindingId],
        allowed_target_scopes: [peerScope],
        allowed_host_lists: [peerScope],
      }],
    }), "utf8");

    const peerSpec = {
      machine_id: remoteId,
      relay_key: "rel_p04",
      group_id: "grp_p04",
      route_generation: 1,
      sender_account: senderAccount,
      channel: "qq",
    };

    const pool = new CloudRelayPool({
      clusterSecret: secret,
      peerId: `M_${machineId}`,
      machineId,
      role: "machine",
      subscribedEntities: [`M_${machineId}`],
      initialManifest: manifest,
      ringStorePath: path.join(dir, "ring.sqlite"),
      autoRangeSync: true,
    });
    const primary = new CloudRelayTransport({
      pool,
      ownsPool: true,
      localMachineId: machineId,
      peers: [{ ...peerSpec, peer_id: `M_${remoteId}` }],
      stagingRoot: path.join(dir, "stage"),
    });
    const napcat = bus.createTransportFor(machineId, { bundleEnabled: true });
    const fallbackTransport = new FallbackRelayTransport({
      primary,
      fallback: napcat,
      ownsPrimary: true,
      ownsFallback: true,
      fallbackIdlePollIntervalMs: 80,
      fallbackIdleBundlePollIntervalMs: 80,
      fallbackDegradedPollIntervalMs: 60,
      fallbackActivePollIntervalMs: 50,
      fallbackDegradedBundlePollIntervalMs: 60,
      fallbackActiveBundlePollIntervalMs: 50,
      fallbackCooldownMs: 1_000,
    });

    const adapter = new MockAdapter();
    const service = await startLiveFromConfig({
      configPath: cfgPath,
      stateDir,
      factories: {
        antigravity: () => ({
          adapter,
          statusReader: {
            source: "stage9-status",
            configured_delivery_modes: { next_model_boundary: true, when_idle: true },
            async getHostStatus() { return { host_online: true, host_can_receive: true }; },
            async describeConversation() { return { conversation_exists: true, conversation_running: false }; },
          },
          contentProvider: {
            async list() { return { conversations: [{ conversation_id: localConv.conversation_id }], next_cursor: null }; },
            async readRecent(address) { return { ...address, status: "idle", rounds: [] }; },
          },
        }),
      },
      events: {
        enabled: true,
        principalIds: [`prin-${machineId}`],
        tickMs: 100,
      },
      relay: {
        transport: fallbackTransport,
        autoPoll: true,
        limits: { pollIntervalMs: 60, idlePollIntervalMs: 120 },
        peers: [{
          ...peerSpec,
          outbound_scopes: [scope],
          inbound_scopes: [scope],
          status_hosts: [scope],
          directory_scopes: [scope],
          allow_recipient_lists: true,
          trust_source_identity: true,
        }],
      },
    });
    fallbackTransport.bindLiveService(service, { webhookEventCaller: localConv });
    services.add(service);
    const mcp = await openMcpClient(service.url, token);
    mcpClients.add(mcp);
    return { pool, primary, fallbackTransport, service, adapter, client: mcp.client };
  }

  const dev = await bootCore("development", "training", "20002", devMain);
  const train = await bootCore("training", "development", "10001", trainMain);
  const callerOf = (who) => ({ host: who.host, conversation_id: who.conversation_id });

  // 1. Send M1 from dev -> train purely via real NapcatRelayTransport while cloud is offline!
  const sentM1 = await callMcpOk(dev.client, "send_message", {
    caller: callerOf(devMain),
    origin: { kind: "agent_message", channel: "antigravity", source_ref: devMain.conversation_id },
    target: trainMain,
    text: "离线走真实NapCat兜底发M1",
    dedupe_key: "p04-m1-qq",
  });
  await waitFor(() => train.adapter.calls.length >= 1, { timeoutMs: 8_000, label: "train received M1 via real NapCat QQ" });
  const trainM1Id = train.adapter.calls[0].message_id;

  // 2. Restart cloud, start ONLY train's pool first so train connects & sends processing_ack=done via cloud BEFORE dev connects!
  cloud1.listenPort = savedPort;
  await cloud1.start();
  await train.pool.start({ waitForAny: true, timeoutMs: 6_000 });
  await waitFor(() => train.fallbackTransport.mode === "cloud", { timeoutMs: 5_000, label: "train connected to cloud" });

  // Train sends processing_ack=done while dev is STILL offline from cloud!
  // Because M1 arrived via QQ (not in #inboundOriginMap), CloudRelayTransport must route it as a regular envelope to M_development!
  await callMcpOk(train.client, "ack_processing", {
    caller: callerOf(trainMain),
    message_id: trainM1Id,
    processing: "done",
    note: "QQ入站经云异步重连回传done",
  });
  await waitFor(() => train.fallbackTransport.getDiagnostics().stats.primary_frames_sent >= 1, {
    timeoutMs: 6_000,
    label: "train sent cross-transport processing_ack via cloud while dev offline",
  });

  // 3. Now start dev's pool 200ms later -> RangeSync pulls M_development's envelope -> dev receives processing_ack=done!
  await delay(200);
  await dev.pool.start({ waitForAny: true, timeoutMs: 6_000 });
  await waitFor(() => dev.service.core.store.getMessage(sentM1.message.message_id)?.processing === "done", {
    timeoutMs: 10_000,
    label: "dev received staggered cross-transport processing_ack=done via cloud RangeSync (P0-4 fixed!)",
  });

  // 4. Stage 11 Webhook -> EventHub bridge test: subscribe to local_event `cloud.webhook.*` and inject an EXTERNAL_EVENT!
  const sub = await callMcpOk(dev.client, "events", {
    caller: callerOf(devMain),
    action: "subscribe",
    alias: "云端Hook测试",
    provider: "local_event",
    source: { topic_pattern: "cloud.webhook.*" },
    targets: [devMain],
    coalesce_ms: 0,
  });
  assert.ok(sub.subscription?.subscription_id);

  // Simulate cloud EXTERNAL_EVENT arriving on dev pool with oversized 24 KiB payload (must be safely trimmed for EventHub!)
  const oversizedBody = "W".repeat(24 * 1024);
  dev.pool.emit("message", {
    msg_id: "wh_ext_test_001",
    target_entity: "M_development",
    from_peer: "p04-cloud-1",
    origin_kind: ORIGIN_KINDS.EXTERNAL_EVENT,
    created_at_ms: Date.now(),
    local_cursor_seq: 999,
    payload: {
      hook_token: "ci_deploy",
      title: "CI Build Green",
      body: oversizedBody,
      parsed_body: { huge: oversizedBody },
    },
  });

  await waitFor(async () => {
    const evs = await callMcpOk(dev.client, "events", {
      caller: callerOf(devMain),
      action: "read_events",
      subscription_id: sub.subscription.subscription_id,
    });
    return Array.isArray(evs.events) && evs.events.length >= 1;
  }, { timeoutMs: 8_000, label: "EventHub received bridged & trimmed cloud webhook event" });
});

test("Stage 10 Live Latency Fix: slow fallback NapCat poll/pollBundles NEVER blocks cloud-healthy poll path, still wakes on fallback arrival", async () => {
  let cloudHealthy = true;
  let slowTextPolls = 0;
  let slowBundlePolls = 0;
  let fallbackTextEvents = [];
  let wakeCount = 0;

  const fastPrimary = {
    bundleEnabled: true,
    isCloudHealthy: () => cloudHealthy,
    async sendFrame() { return { ok: true, relay_id: "crly_fast" }; },
    async poll() { return { ok: true, ingested_count: 0, ignored_count: 0, history_gaps: [] }; },
    async readEvents() { return { ok: true, events: [], next_cursor: null, has_more: false, route_gaps: [] }; },
    async pollBundles() { return { ok: true, next_cursor: null }; },
    async readBundleEvents() { return { ok: true, events: [], next_cursor: null, has_more: false, errors: [] }; },
    async ackBundleEvents() { return { ok: true, acked_count: 0 }; },
    async close() {},
  };

  const slowNapcat = {
    bundleEnabled: true,
    async poll() {
      slowTextPolls += 1;
      await delay(350);
      fallbackTextEvents.push({
        event_id: `qq_slow_${slowTextPolls}`,
        relay_id: `rly_slow_${slowTextPolls}`,
        source_machine: "training",
        frame: {
          op: "message",
          relay_id: `rly_slow_${slowTextPolls}`,
          from_machine: "training",
          to_machine: "development",
          body: `from-slow-qq-${slowTextPolls}`,
          meta: { request_id: `req_slow_qq_${slowTextPolls}` },
        },
      });
      return { ok: true, ingested_count: 1, ignored_count: 0, history_gaps: [] };
    },
    async readEvents({ cursor }) {
      const start = cursor ? Number(cursor) : 0;
      const slice = fallbackTextEvents.slice(start);
      return {
        ok: true,
        events: slice,
        next_cursor: String(fallbackTextEvents.length),
        has_more: false,
        route_gaps: [],
      };
    },
    async pollBundles() {
      slowBundlePolls += 1;
      await delay(350);
      return { ok: true, next_cursor: null };
    },
    async readBundleEvents() {
      return { ok: true, events: [], next_cursor: null, has_more: false, errors: [] };
    },
    async ackBundleEvents() { return { ok: true, acked_count: 0 }; },
    async close() {},
  };

  const wrapped = new FallbackRelayTransport({
    primary: fastPrimary,
    fallback: slowNapcat,
    ownsPrimary: true,
    ownsFallback: true,
    fallbackIdlePollIntervalMs: 8_000,
    fallbackIdleBundlePollIntervalMs: 8_000,
    fallbackDegradedPollIntervalMs: 200,
    fallbackActivePollIntervalMs: 200,
  });
  wrapped.bindLiveService({
    relayDispatcher: {
      async pollOnce() {
        wakeCount += 1;
      },
    },
  });

  try {
    // 1. Cloud healthy: poll() + pollBundles() MUST return immediately (< 120ms) despite 350ms slow NapCat!
    const t0 = Date.now();
    await wrapped.poll({}, {});
    await wrapped.pollBundles({}, {});
    const elapsedCloudHealthy = Date.now() - t0;
    assert.ok(elapsedCloudHealthy < 120, `Cloud-healthy poll+pollBundles blocked by slow NapCat: ${elapsedCloudHealthy}ms`);

    // 2. Background NapCat poll completes after ~350ms and automatically triggers wake + exposes event via readEvents!
    await waitFor(async () => {
      const r = await wrapped.readEvents({ cursor: null, limit: 10 });
      return r.events.length >= 1 && wakeCount >= 1;
    }, { timeoutMs: 2_500, label: "background fallback poll wakes live service on QQ arrival" });
    assert.equal(slowTextPolls, 1, "Single serialized background text poll must not stack");
    assert.equal(slowBundlePolls, 1, "Single serialized background bundle poll must not stack");

    // 3. When cloud goes down, poll() switches back to synchronous fallback await immediately!
    cloudHealthy = false;
    const t1 = Date.now();
    await wrapped.poll({}, {});
    const elapsedFallback = Date.now() - t1;
    assert.ok(elapsedFallback >= 280, `Offline fallback poll should await fallback synchronously, got ${elapsedFallback}ms`);
    assert.equal(slowTextPolls, 2);
  } finally {
    await wrapped.close();
  }
});

test("Dual-channel exhausted error annotation: marks cloud_fallback_exhausted=true on frame & bundle QQ failures, skips on relay_frame_too_large and AbortError", async () => {
  const offlinePrimary = {
    bundleEnabled: true,
    isCloudHealthy: () => false,
    async sendFrame() { throw createRelayError("NO_ACTIVE_CLOUD_NODES", "all cloud nodes down"); },
    async sendBundle() { throw createRelayError("NO_ACTIVE_CLOUD_NODES", "all cloud nodes down"); },
    async poll() { return { ok: true, ingested_count: 0, ignored_count: 0, history_gaps: [] }; },
    async readEvents() { return { ok: true, events: [], next_cursor: null, has_more: false, route_gaps: [] }; },
    async close() {},
  };

  let nextFallbackErr = null;
  const failingNapcat = {
    bundleEnabled: true,
    async sendFrame() { throw nextFallbackErr; },
    async sendBundle() { throw nextFallbackErr; },
    async poll() { return { ok: true, ingested_count: 0, ignored_count: 0, history_gaps: [] }; },
    async readEvents() { return { ok: true, events: [], next_cursor: null, has_more: false, route_gaps: [] }; },
    async close() {},
  };

  const wrapped = new FallbackRelayTransport({
    primary: offlinePrimary,
    fallback: failingNapcat,
    ownsPrimary: true,
    ownsFallback: true,
  });

  try {
    // 1. Frame fallback failure -> preserves original code & request_sent, marks cloud_fallback_exhausted=true
    const qqOfflineErr = Object.assign(new Error("OneBot 3010 ECONNREFUSED"), {
      code: "ONEBOT_NETWORK_ERROR",
      outcomeUnknown: false,
      details: { request_sent: false, outcome_unknown: false },
    });
    nextFallbackErr = qqOfflineErr;
    await assert.rejects(
      () => wrapped.sendFrame({
        dedupe_key: "dk_exhaust_frame",
        target_machine: "training",
        op: "message",
        source: "antigravity/desktop/dev",
        recipients: ["antigravity/desktop/train"],
        body: "short text",
        meta: { request_id: "req_ex_1", hop_count: 1 },
      }),
      (err) => {
        assert.equal(err.code, "ONEBOT_NETWORK_ERROR");
        assert.equal(err.outcomeUnknown, false);
        assert.equal(err.cloud_fallback_exhausted, true);
        assert.equal(err.details?.cloud_fallback_exhausted, true);
        assert.equal(err.details?.fallback_origin, "cloud_relay");
        assert.equal(err.details?.fallback_channel, "qq");
        assert.deepEqual(err.details?.attempted_transports, ["cloud", "qq"]);
        assert.equal(err.details?.request_sent, false);
        assert.match(err.message, /双云中转不可用且 QQ 兜底失败/);
        return true;
      }
    );

    // 2. Bundle fallback failure -> also marks cloud_fallback_exhausted=true
    const loginErr = Object.assign(new Error("NAPCAT_MANUAL_LOGIN_REQUIRED"), {
      code: "NAPCAT_MANUAL_LOGIN_REQUIRED",
      details: { request_sent: false },
    });
    nextFallbackErr = loginErr;
    await assert.rejects(
      () => wrapped.sendBundle({
        dedupe_key: "dk_exhaust_bundle",
        target_machine: "training",
        op: "message",
        source: "antigravity/desktop/dev",
        recipients: ["antigravity/desktop/train"],
        payload_json: { op: "message", body: "bundle body" },
        attachments: [],
      }),
      (err) => {
        assert.equal(err.code, "NAPCAT_MANUAL_LOGIN_REQUIRED");
        assert.equal(err.cloud_fallback_exhausted, true);
        assert.equal(err.details?.cloud_fallback_exhausted, true);
        assert.equal(err.details?.fallback_error_code, "NAPCAT_MANUAL_LOGIN_REQUIRED");
        return true;
      }
    );

    // 3. Long frame > 1800 chars triggers internal bundle-upgrade signal (`relay_frame_too_large`), NOT cloud_fallback_exhausted!
    await assert.rejects(
      () => wrapped.sendFrame({
        dedupe_key: "dk_upgrade_bundle",
        target_machine: "training",
        op: "message",
        source: "antigravity/desktop/dev",
        recipients: ["antigravity/desktop/train"],
        body: "A".repeat(2500),
        meta: { request_id: "req_up_1", hop_count: 1 },
      }),
      (err) => {
        assert.equal(err.code, "relay_frame_too_large");
        assert.notEqual(err.cloud_fallback_exhausted, true);
        assert.equal(err.details?.via_cloud_fallback, true);
        return true;
      }
    );

    // 4. AbortError is NOT marked as dual-channel exhaustion
    const abortErr = Object.assign(new Error("aborted"), { name: "AbortError", code: "ABORT_ERR" });
    nextFallbackErr = abortErr;
    await assert.rejects(
      () => wrapped.sendFrame({
        dedupe_key: "dk_abort",
        target_machine: "training",
        op: "message",
        source: "antigravity/desktop/dev",
        recipients: ["antigravity/desktop/train"],
        body: "short",
        meta: { request_id: "req_ab_1", hop_count: 1 },
      }),
      (err) => {
        assert.equal(err.code, "ABORT_ERR");
        assert.notEqual(err.cloud_fallback_exhausted, true);
        return true;
      }
    );

    assert.equal(wrapped.getDiagnostics().stats.dual_channel_exhausted_errors, 2);
  } finally {
    await wrapped.close();
  }
});

test("Anti-risk-control QQ fallback polling: cloud-healthy 10m bundle throttle, degraded jittered caps, inner-failure backoff & cursor preservation", async () => {
  let virtualNow = 1_796_400_000_000;
  let cloudHealthy = true;
  let textPollCalls = 0;
  let bundlePollCalls = 0;
  const textPollTimes = [];
  const bundlePollTimes = [];
  let nextTextResult = () => ({ ok: true, ingested_count: 0, ignored_count: 0, history_gaps: [] });
  let nextBundleResult = () => ({ ok: true, next_cursor: "cur_saved_42" });

  // Deterministic pseudo-random sequence spanning [0.05..0.95] to verify real non-fixed jitter.
  const randSeq = [0.1, 0.9, 0.3, 0.8, 0.2, 0.7, 0.4, 0.95, 0.05, 0.6];
  let randIdx = 0;
  const detRandom = () => {
    const v = randSeq[randIdx % randSeq.length];
    randIdx += 1;
    return v;
  };

  const mockPrimary = {
    bundleEnabled: true,
    isCloudHealthy: () => cloudHealthy,
    async sendFrame() { return { ok: true, relay_id: "crly_ok" }; },
    async poll() { return { ok: true, ingested_count: 0, ignored_count: 0, history_gaps: [] }; },
    async readEvents() { return { ok: true, events: [], next_cursor: null, has_more: false, route_gaps: [] }; },
    async pollBundles() { return { ok: true, next_cursor: null }; },
    async readBundleEvents() { return { ok: true, events: [], next_cursor: null, has_more: false, errors: [] }; },
    async ackBundleEvents() { return { ok: true, acked_count: 0 }; },
    async close() {},
  };

  const mockNapcat = {
    bundleEnabled: true,
    async poll() {
      textPollCalls += 1;
      textPollTimes.push(virtualNow);
      return nextTextResult();
    },
    async readEvents() {
      return { ok: true, events: [], next_cursor: null, has_more: false, route_gaps: [] };
    },
    async pollBundles() {
      bundlePollCalls += 1;
      bundlePollTimes.push(virtualNow);
      return nextBundleResult();
    },
    async readBundleEvents() {
      return { ok: true, events: [], next_cursor: null, has_more: false, errors: [] };
    },
    async ackBundleEvents() { return { ok: true, acked_count: 0 }; },
    async close() {},
  };

  // Use production defaults (60s idle text, 600s idle bundle, 18s degraded text, 45s degraded bundle, 30s..300s backoff).
  const transport = new FallbackRelayTransport({
    primary: mockPrimary,
    fallback: mockNapcat,
    asyncIdleFallbackPoll: false, // Synchronous for deterministic virtual-clock stepping
    now: () => virtualNow,
    random: detRandom,
  });

  try {
    // 1. Cloud-healthy cold start MUST NOT burst getGroupFileList immediately!
    await transport.poll({}, {});
    await transport.pollBundles({}, {});
    assert.equal(bundlePollCalls, 0, "Cold-start healthy cloud must defer initial bundle poll by ~10m");
    assert.equal(textPollCalls, 1);

    // 2. Simulate 1 hour (720 ticks of RemoteCoreDispatcher's 5s idle loop) while cloud is healthy.
    for (let i = 0; i < 720; i += 1) {
      virtualNow += 5_000;
      await transport.poll({}, {});
      await transport.pollBundles({}, {});
    }
    // 600s ±20% over 3600s => ~5..7 calls (99.2% reduction vs 720!)
    assert.ok(bundlePollCalls >= 4 && bundlePollCalls <= 8, `Expected 4..8 healthy bundle polls/hour, got ${bundlePollCalls}`);
    // 60s ±20% over 3600s => ~50..72 calls
    assert.ok(textPollCalls >= 48 && textPollCalls <= 75, `Expected 48..75 healthy text polls/hour, got ${textPollCalls}`);
    // Verify jitter produces varying inter-poll intervals (never robotic fixed period).
    const textDeltas = new Set();
    for (let i = 1; i < textPollTimes.length; i += 1) {
      textDeltas.add(textPollTimes[i] - textPollTimes[i - 1]);
    }
    assert.ok(textDeltas.size >= 3, `Text poll intervals must be jittered, saw only ${[...textDeltas].join(",")}`);

    // 3. Cloud goes down (degraded mode): simulate 10 minutes (120 ticks of 5s loop) — MUST NOT hammer every 5s!
    const preDegradedText = textPollCalls;
    const preDegradedBundle = bundlePollCalls;
    cloudHealthy = false;
    for (let i = 0; i < 120; i += 1) {
      virtualNow += 5_000;
      await transport.poll({}, {});
      await transport.pollBundles({}, {});
    }
    const degTextCalls = textPollCalls - preDegradedText;
    const degBundleCalls = bundlePollCalls - preDegradedBundle;
    // 18s ±25% over 600s => ~25..42 calls (vs 120!)
    assert.ok(degTextCalls >= 22 && degTextCalls <= 45, `Expected 22..45 degraded text polls/10m, got ${degTextCalls}`);
    // 45s ±25% over 600s => ~10..19 calls (vs 120!)
    assert.ok(degBundleCalls >= 9 && degBundleCalls <= 20, `Expected 9..20 degraded bundle polls/10m, got ${degBundleCalls}`);

    // 4. Inner-failure detection (reconcile_needed / control error / thrown error) triggers exponential backoff
    //    AND NEVER clears preserved #lastFallbackBundlePollCursor!
    virtualNow += 120_000;
    nextBundleResult = () => ({ ok: true, next_cursor: "cur_saved_42" });
    const seedRes = await transport.pollBundles({}, {});
    assert.equal(seedRes.next_cursor, "cur_saved_42");

    // 4a. Top-level ok:true but inner results contains reconcile_needed -> counts as failure #1 (30s backoff floor)
    virtualNow += 120_000;
    nextBundleResult = () => ({ ok: true, next_cursor: null, results: [{ status: "reconcile_needed" }] });
    const err1Res = await transport.pollBundles({}, {});
    assert.equal(err1Res.next_cursor, "cur_saved_42", "Failure must NEVER clear saved bundle cursor");
    assert.equal(transport.getDiagnostics().fallback_poll_state.bundle_consecutive_errors, 1);

    // 4b. Top-level ok:true with control.ok=false -> failure #2 (60s backoff)
    const callsAfterErr1 = bundlePollCalls;
    virtualNow += 20_000; // Still inside backoff window (even if cloud flips true->false!)
    cloudHealthy = true;
    await transport.pollBundles({}, {});
    cloudHealthy = false;
    await transport.pollBundles({}, {});
    assert.equal(bundlePollCalls, callsAfterErr1, "Cloud <-> fallback transition must NEVER bypass active error backoff");

    virtualNow += 60_000; // Advance past 1st backoff (<=36s + 45s degraded floor)
    nextBundleResult = () => ({ ok: true, control: { ok: false, error: "rate_limited" } });
    const err2Res = await transport.pollBundles({}, {});
    assert.equal(err2Res.next_cursor, "cur_saved_42");
    assert.equal(transport.getDiagnostics().fallback_poll_state.bundle_consecutive_errors, 2);

    // 4c. Thrown error -> failure #3 (120s backoff)
    virtualNow += 90_000;
    nextBundleResult = () => { throw new Error("ETIMEDOUT"); };
    const err3Res = await transport.pollBundles({}, {});
    assert.equal(err3Res.next_cursor, "cur_saved_42");
    assert.equal(transport.getDiagnostics().fallback_poll_state.bundle_consecutive_errors, 3);
    const nextAllowed3 = transport.getDiagnostics().fallback_poll_state.next_bundle_poll_at_ms;
    assert.ok(nextAllowed3 - virtualNow >= 90_000, `3rd error must back off ~120s±20%, got ${nextAllowed3 - virtualNow}ms`);

    // 4d. Recovery clears consecutive error counter cleanly
    virtualNow = nextAllowed3 + 1_000;
    nextBundleResult = () => ({ ok: true, next_cursor: "cur_saved_99" });
    const recRes = await transport.pollBundles({}, {});
    assert.equal(recRes.next_cursor, "cur_saved_99");
    assert.equal(transport.getDiagnostics().fallback_poll_state.bundle_consecutive_errors, 0);
  } finally {
    await transport.close();
  }
});
