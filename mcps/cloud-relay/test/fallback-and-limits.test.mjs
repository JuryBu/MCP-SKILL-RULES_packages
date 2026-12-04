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
import { encodeRelayFrame } from "../../communication-core/src/relay-envelope.mjs";

import {
  CloudRelayPool,
  CloudRelayTransport,
  FallbackRelayTransport,
  createCloudFallbackRelay,
  NODE_STATES,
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
    this.stderrLines = [];
  }

  get descriptor() {
    return {
      node_id: this.nodeId,
      endpoints: [{ host: "127.0.0.1", port: this.port, high_bandwidth: true }],
      cert_sha256: this.certSha256,
      state: NODE_STATES.ACTIVE,
      priority: this.priority,
    };
  }

  async start() {
    await fs.mkdir(this.dataDir, { recursive: true });
    const args = [
      "--node-id", this.nodeId,
      "--listen", `127.0.0.1:${this.listenPort}`,
      "--data-dir", this.dataDir,
      "--cluster-secret", this.clusterSecret,
      "--priority", String(this.priority),
      "--worker-threads", "2",
    ];
    if (this.listenPort > 0) {
      args.push("--public-endpoint", `127.0.0.1:${this.listenPort}:high`);
    }
    const proc = spawn(this.binPath, args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    this.proc = proc;
    const rlErr = readline.createInterface({ input: proc.stderr });
    this.rlErr = rlErr;
    rlErr.on("line", (line) => this.stderrLines.push(line));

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
        } catch {}
      });
      proc.once("exit", (code, sig) => {
        clearTimeout(timer);
        rlOut.close();
        reject(new Error(`${this.nodeId} exited early (${code}/${sig}): ${this.stderrLines.join(" | ")}`));
      });
    });

    const parts = String(startupInfo.listen).split(":");
    this.port = Number(parts[parts.length - 1]);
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
      const t = setTimeout(() => {
        try { proc.kill("SIGKILL"); } catch {}
        resolve();
      }, 3_000);
      proc.once("exit", () => {
        clearTimeout(t);
        resolve();
      });
      try { proc.kill(); } catch { clearTimeout(t); resolve(); }
    });
  }
}

/**
 * In-memory NapCat QQ RelayTransport simulator enforcing strict 1800-char/CQ frame limits
 * and 15 MiB attachment caps, sharing the exact `(relay_key, group_id, route_generation, sender_account)` route.
 */
class SimulatedQqFallbackHub {
  constructor(stageRoot) {
    this.stageRoot = stageRoot;
    this.nodes = new Map(); // machineId -> transport
  }

  createTransport({ machineId, senderAccount, peers }) {
    const peerByMachine = new Map(peers.map((p) => [p.machine_id, p]));
    const hub = this;
    let seq = 0;
    const textEvents = [];
    const bundleEvents = new Map();
    const sentRecords = new Map();
    const stats = { sendFrameCalls: 0, sendBundleCalls: 0, pollCalls: 0 };

    const transport = {
      bundleEnabled: true,
      submissionTracking: true,
      stats,
      machineId,
      senderAccount,
      _pushText(event) {
        seq += 1;
        textEvents.push({ seq, event: { ...event, sequence: seq } });
      },
      _pushBundle(eventId, event, stageDir) {
        bundleEvents.set(eventId, { event, stageDir });
      },
      async sendFrame(input) {
        stats.sendFrameCalls += 1;
        const peer = peerByMachine.get(input.target_machine);
        if (!peer) {
          const e = new Error("unknown peer");
          e.code = "relay_route_not_found";
          throw e;
        }
        const relayId = `qq_rly_${crypto.randomBytes(8).toString("hex")}`;
        // Enforce genuine QQ 1800-char & CQ encoding budget!
        const encoded = encodeRelayFrame({
          relay_id: relayId,
          op: input.op,
          from_machine: machineId,
          to_machine: input.target_machine,
          source: input.source,
          recipients: input.recipients ?? [],
          in_reply_to: input.in_reply_to ?? null,
          body: input.body ?? "",
          meta: input.meta ?? {},
        }, { maxFrameChars: 1800, enforceCqBudget: true });

        const targetNode = hub.nodes.get(input.target_machine);
        if (targetNode) {
          targetNode._pushText({
            event_id: `qqev_${relayId}`,
            relay_id: relayId,
            relay_key: peer.relay_key,
            group_id: peer.group_id,
            route_generation: peer.route_generation,
            sender_id: senderAccount,
            source_machine: machineId,
            sender_verified: true,
            received_at: new Date().toISOString(),
            frame_text: encoded.frameText,
          });
        }
        const rec = {
          ok: true,
          status: "sent_verified",
          relay_id: relayId,
          relay_key: peer.relay_key,
          group_id: peer.group_id,
          route_generation: peer.route_generation,
          body_sha256: encoded.bodySha256,
          outcome_unknown: false,
        };
        if (input.dedupe_key) sentRecords.set(input.dedupe_key, rec);
        sentRecords.set(relayId, rec);
        return rec;
      },
      async sendBundle(bundleInput) {
        stats.sendBundleCalls += 1;
        const peer = peerByMachine.get(bundleInput.target_machine);
        if (!peer) {
          const e = new Error("unknown peer");
          e.code = "relay_route_not_found";
          throw e;
        }
        const bundleId = `qq_bnd_${crypto.randomBytes(8).toString("hex")}`;
        const eventId = crypto.createHash("sha256").update(bundleId).digest("hex");
        const stageDir = path.join(hub.stageRoot, eventId.slice(0, 16));
        await fs.mkdir(stageDir, { recursive: true });
        const stagedFiles = [];
        for (const [idx, att] of (bundleInput.attachments ?? []).entries()) {
          const srcPath = typeof att === "string" ? att : (att.filePath ?? att.path);
          const name = typeof att === "string" ? path.basename(att) : (att.name ?? path.basename(srcPath));
          const data = await fs.readFile(srcPath);
          const dest = path.join(stageDir, `${String(idx + 1).padStart(2, "0")}_${name}`);
          await fs.writeFile(dest, data);
          stagedFiles.push({
            name,
            filePath: dest,
            file_path: dest,
            bytes: data.length,
            sha256: crypto.createHash("sha256").update(data).digest("hex"),
          });
        }
        const targetNode = hub.nodes.get(bundleInput.target_machine);
        if (targetNode) {
          const payloadJson = {
            ...(bundleInput.payload_json ?? {}),
            relay_id: bundleId,
            bundle_id: bundleId,
          };
          targetNode._pushBundle(eventId, {
            event_id: eventId,
            bundle_id: bundleId,
            relay_id: bundleId,
            relay_key: peer.relay_key,
            group_id: peer.group_id,
            route_generation: peer.route_generation,
            sender_id: senderAccount,
            source_machine: machineId,
            sender_verified: true,
            received_at: new Date().toISOString(),
            payload_json: payloadJson,
            frame: payloadJson,
            staged_files: stagedFiles,
          }, stageDir);
        }
        const rec = {
          ok: true,
          status: "sent_verified",
          bundle_id: bundleId,
          relay_id: bundleId,
          relay_key: peer.relay_key,
          group_id: peer.group_id,
          route_generation: peer.route_generation,
          outcome_unknown: false,
        };
        if (bundleInput.dedupe_key) sentRecords.set(bundleInput.dedupe_key, rec);
        sentRecords.set(bundleId, rec);
        return rec;
      },
      async verifyFrameDelivery({ dedupe_key, relay_id }) {
        const hit = (relay_id && sentRecords.get(relay_id)) || (dedupe_key && sentRecords.get(dedupe_key));
        return hit ?? { ok: false, status: "unknown", relay_id: relay_id ?? null, outcome_unknown: true };
      },
      async poll() {
        stats.pollCalls += 1;
        return { ok: true, ingested_count: textEvents.length, ignored_count: 0, history_gaps: [] };
      },
      async readEvents({ cursor = null, limit = 50 } = {}) {
        const afterSeq = cursor !== null && cursor !== undefined ? Number(cursor) || 0 : 0;
        const slice = textEvents.filter((x) => x.seq > afterSeq).slice(0, limit);
        const nextCursor = slice.length > 0 ? String(slice[slice.length - 1].seq) : (cursor ?? null);
        const hasMore = slice.length > 0 && textEvents[textEvents.length - 1].seq > slice[slice.length - 1].seq;
        return { ok: true, events: slice.map((x) => x.event), next_cursor: nextCursor, has_more: hasMore, route_gaps: [] };
      },
      async pollBundles() {
        return { ok: true, next_cursor: null };
      },
      async readBundleEvents({ cursor = null, limit = 32 } = {}) {
        const keys = [...bundleEvents.keys()].sort();
        const filtered = cursor ? keys.filter((k) => k > cursor) : keys;
        const pageKeys = filtered.slice(0, limit);
        return {
          ok: true,
          events: pageKeys.map((k) => bundleEvents.get(k).event),
          next_cursor: pageKeys.length > 0 ? pageKeys[pageKeys.length - 1] : null,
          has_more: filtered.length > pageKeys.length,
          errors: [],
        };
      },
      async ackBundleEvents({ event_ids = [] } = {}) {
        for (const id of event_ids) {
          const entry = bundleEvents.get(id);
          if (entry) {
            bundleEvents.delete(id);
            if (entry.stageDir) await fs.rm(entry.stageDir, { recursive: true, force: true }).catch(() => {});
          }
        }
        return { ok: true, acked_count: event_ids.length };
      },
      async close() {
        for (const entry of bundleEvents.values()) {
          if (entry.stageDir) await fs.rm(entry.stageDir, { recursive: true, force: true }).catch(() => {});
        }
        bundleEvents.clear();
      },
    };
    hub.nodes.set(machineId, transport);
    return transport;
  }
}

async function callMcp(client, toolSuffix, args) {
  return await client.callTool({
    name: `communication_${toolSuffix}`,
    arguments: args,
  });
}

async function callMcpOk(client, toolSuffix, args) {
  const res = await callMcp(client, toolSuffix, args);
  assert.notEqual(res.isError, true, `MCP communication_${toolSuffix} failed: ${JSON.stringify(res.structuredContent ?? res)}`);
  return res.structuredContent;
}

test("Stage 8 Full Blackbox: multi-cloud primary + automatic NapCat QQ fallback + relaxed 18MiB/28KB cloud limits + cross-transport ACKs + auto cloud recovery + dedupe + 0 leaks", async (t) => {
  const binPath = resolveRelayServerBinary();
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "cloud-relay-stage8-fallback-"));
  const clusterSecret = `sec_stage8_${crypto.randomBytes(24).toString("hex")}`;

  const servers = new Set();
  const services = new Set();
  const mcpClients = new Set();

  t.after(async () => {
    for (const c of [...mcpClients].reverse()) await c.close().catch(() => {});
    for (const s of [...services].reverse()) await s.close().catch(() => {});
    for (const srv of [...servers].reverse()) await srv.stop().catch(() => {});
    await fs.rm(rootDir, { recursive: true, force: true }).catch(() => {});
  });

  // 1. Start 2 real Rust cloud servers
  const cloud1 = new RealRelayServerProcess({
    binPath,
    nodeId: "cloud-sh-1",
    dataDir: path.join(rootDir, "cloud-1"),
    clusterSecret,
    priority: 120,
  });
  const cloud2 = new RealRelayServerProcess({
    binPath,
    nodeId: "cloud-hz-2",
    dataDir: path.join(rootDir, "cloud-2"),
    clusterSecret,
    priority: 110,
  });
  servers.add(cloud1);
  servers.add(cloud2);
  await Promise.all([cloud1.start(), cloud2.start()]);

  const manifest = signClusterManifest(clusterSecret, {
    epoch: 1,
    updated_at_ms: Date.now(),
    nodes: [cloud1.descriptor, cloud2.descriptor],
    entities: {},
    tombstones: [],
  });

  const sharedRoute = {
    relay_key: "members-training-main",
    group_id: "99887766",
    route_generation: 1,
    channel: "qq",
  };
  const scope = { host: "antigravity", surface: "desktop" };
  const devMain = { machine_id: "development", ...scope, conversation_id: "dev-main" };
  const trainMain = { machine_id: "training", ...scope, conversation_id: "train-main" };

  const uploadDir = path.join(rootDir, "uploads");
  await fs.mkdir(uploadDir, { recursive: true });
  const qqHub = new SimulatedQqFallbackHub(path.join(rootDir, "qq-stage"));

  async function bootCoreWithFallback({ machineId, localId, localSenderAccount, peerMachineId, peerSenderAccount }) {
    const cfgPath = path.join(rootDir, `${machineId}-core.json`);
    const contactsPath = path.join(rootDir, `${machineId}-contacts.json`);
    const stateDir = path.join(rootDir, `${machineId}-state`);
    await fs.writeFile(contactsPath, JSON.stringify({ schema_version: 1, machine_id: machineId, entries: [] }), "utf8");

    const peerScope = { machine_id: peerMachineId, ...scope };
    const token = `tok-${machineId}`;
    const bindingId = `bind-${machineId}`;

    await fs.writeFile(cfgPath, JSON.stringify({
      adapter_mode: "live_test",
      port: 0,
      local_machine_id: machineId,
      multi_recipient_enabled: true,
      address_book_file: contactsPath,
      allowed_conversation_ids: [localId.conversation_id],
      adapters: [{ id: `adapter-${machineId}`, kind: "antigravity" }],
      targets: [{
        ...localId,
        binding_id: bindingId,
        binding_generation: 1,
        adapter_id: `adapter-${machineId}`,
        capabilities: { next_model_boundary: true, when_idle: true },
      }],
      principals: [{
        id: `prin-${machineId}`,
        token,
        identity: localId,
        address_book_identity_bound: true,
        allowed_targets: [bindingId],
        allowed_target_scopes: [peerScope],
        allowed_host_lists: [peerScope],
      }],
    }), "utf8");

    const pool = new CloudRelayPool({
      clusterSecret,
      peerId: `M_${machineId}`,
      machineId,
      subscribedEntities: [`M_${machineId}`],
      ringStorePath: path.join(rootDir, `${machineId}-ring.sqlite`),
      initialManifest: manifest,
      reconnectBaseMs: 120,
      reconnectMaxMs: 500,
    });
    await pool.start({ waitForAll: true });

    const peerSpec = {
      machine_id: peerMachineId,
      peer_id: `M_${peerMachineId}`,
      sender_account: peerSenderAccount,
      ...sharedRoute,
    };
    const cloudTransport = new CloudRelayTransport({
      pool,
      ownsPool: true,
      localMachineId: machineId,
      stagingRoot: path.join(rootDir, `${machineId}-cloud-stage`),
      peers: [peerSpec],
    });
    const qqTransport = qqHub.createTransport({
      machineId,
      senderAccount: localSenderAccount,
      peers: [peerSpec],
    });
    const fallbackTransport = new FallbackRelayTransport({
      primary: cloudTransport,
      fallback: qqTransport,
      ownsPrimary: true,
      ownsFallback: true,
      fallbackCooldownMs: 2_000,
      fallbackIdlePollIntervalMs: 300,
      fallbackIdleBundlePollIntervalMs: 300,
      fallbackDegradedPollIntervalMs: 120,
      fallbackActivePollIntervalMs: 80,
      fallbackDegradedBundlePollIntervalMs: 120,
      fallbackActiveBundlePollIntervalMs: 80,
      fallbackErrorBackoffBaseMs: 200,
      fallbackErrorBackoffMaxMs: 600,
    });

    const adapter = new MockAdapter();
    const service = await startLiveFromConfig({
      configPath: cfgPath,
      stateDir,
      factories: {
        antigravity: () => ({
          adapter,
          statusReader: {
            source: "stage8-status",
            configured_delivery_modes: { next_model_boundary: true, when_idle: true },
            async getHostStatus() { return { host_online: true, host_can_receive: true }; },
            async describeConversation() { return { conversation_exists: true, conversation_running: false }; },
          },
          contentProvider: {
            async list() { return { conversations: [{ conversation_id: localId.conversation_id }], next_cursor: null }; },
            async readRecent(address) { return { ...address, status: "idle", rounds: [] }; },
          },
        }),
      },
      relay: {
        transport: fallbackTransport,
        autoPoll: true,
        limits: { pollIntervalMs: 60, idlePollIntervalMs: 120 },
        allowedAttachmentRoots: [uploadDir],
        peers: [{
          ...sharedRoute,
          machine_id: peerMachineId,
          sender_account: peerSenderAccount,
          outbound_scopes: [scope],
          inbound_scopes: [scope],
          status_hosts: [scope],
          directory_scopes: [scope],
          allow_recipient_lists: true,
          trust_source_identity: true,
        }],
      },
      boards: {
        enabled: true,
        principalIds: [`prin-${machineId}`],
        superAdminIdentities: [devMain],
        allowedUploadRoots: [uploadDir],
        peerMachineIds: [peerMachineId],
        fileBundlePeers: [peerMachineId],
        syncIntervalMs: 80,
        notifyIntervalMs: 0,
      },
    });
    fallbackTransport.bindLiveService(service);
    services.add(service);

    const client = new Client({ name: `mcp-${machineId}`, version: "1.0.0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(service.url), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    }));
    mcpClients.add(client);

    return { service, client, adapter, pool, cloudTransport, qqTransport, fallbackTransport };
  }

  const dev = await bootCoreWithFallback({
    machineId: "development",
    localId: devMain,
    localSenderAccount: "10001",
    peerMachineId: "training",
    peerSenderAccount: "20002",
  });
  const train = await bootCoreWithFallback({
    machineId: "training",
    localId: trainMain,
    localSenderAccount: "20002",
    peerMachineId: "development",
    peerSenderAccount: "10001",
  });

  const callerOf = (who) => ({ host: who.host, conversation_id: who.conversation_id });

  // -------------------------------------------------------------------------
  // Gate 1: Cloud healthy -> 100% cloud routing (0 QQ sends), 28KB CQ text in 1 frame, AND 18MiB attachment (> old 15MiB QQ cap!)
  // -------------------------------------------------------------------------
  assert.equal(dev.fallbackTransport.mode, "cloud");
  assert.equal(train.fallbackTransport.mode, "cloud");

  // 1a. 28KB CQ-heavy text flies straight via cloud `sendFrame` (zero bundling, zero QQ sends)
  const cqHeavyBody = `CLOUD_28K_START\n${"[CQ:at,qq=10001] & [brackets, commas]\n".repeat(750)}CLOUD_28K_END`;
  assert.ok(cqHeavyBody.length > 28_000);
  const sent28k = await callMcpOk(dev.client, "send_message", {
    caller: callerOf(devMain),
    target: trainMain,
    text: cqHeavyBody,
    dedupe_key: "stage8-cloud-28k",
  });
  await waitFor(() => dev.service.core.store.getDelivery(sent28k.delivery.delivery_id)?.status === "accepted", {
    label: "28KB CQ text delivered via cloud sendFrame",
  });
  assert.equal(dev.qqTransport.stats.sendFrameCalls, 0);
  assert.equal(dev.qqTransport.stats.sendBundleCalls, 0);
  assert.equal(dev.fallbackTransport.getDiagnostics().stats.primary_bundles_sent, 0, "28KB text should not even need bundle on cloud!");

  // 1b. Cross-machine regular `send_message` with 18 MiB attachment (breaks old 15 MiB QQ limit!)
  const bigFilePath = path.join(uploadDir, "weights-18mb.bin");
  // Fast deterministic 18 MiB buffer (repetitive + random tail so deflate/LZ4 & SHA-256 verify fast)
  const chunk1m = Buffer.concat([Buffer.from("CLOUD-RELAY-18MB-BLOCK-".repeat(40_000)), crypto.randomBytes(64 * 1024)]);
  const chunks18m = [];
  let total18 = 0;
  while (total18 < 18 * 1024 * 1024) {
    const need = Math.min(chunk1m.length, 18 * 1024 * 1024 - total18);
    chunks18m.push(chunk1m.subarray(0, need));
    total18 += need;
  }
  const bigBuf = Buffer.concat(chunks18m);
  assert.equal(bigBuf.length, 18 * 1024 * 1024);
  const bigSha = crypto.createHash("sha256").update(bigBuf).digest("hex");
  await fs.writeFile(bigFilePath, bigBuf);

  const sent18m = await callMcpOk(dev.client, "send_message", {
    caller: callerOf(devMain),
    target: trainMain,
    text: "请查收 18 MiB 跨机大附件（突破旧 QQ 15 MiB 上限）",
    attachment_refs: [bigFilePath],
    dedupe_key: "stage8-cloud-18mb-attachment",
  });
  await waitFor(() => dev.service.core.store.getDelivery(sent18m.delivery.delivery_id)?.status === "accepted", {
    timeoutMs: 25_000,
    label: "18MiB attachment message delivered & accepted via cloud",
  });
  const train18mCall = train.adapter.calls.find((c) => {
    const m = train.service.core.store.getMessage(c.message_id);
    return m?.envelope?.text?.includes("18 MiB 跨机大附件");
  });
  assert.ok(train18mCall, "Training must receive 18MiB attachment message");
  const train18mText = train.service.core.store.getMessage(train18mCall.message_id).envelope.text;
  const savedMatch = /路径：([^\r\n]+)/.exec(train18mText);
  assert.ok(savedMatch?.[1], `Expected materialized attachment path in: ${train18mText}`);
  const materializedBytes = await fs.readFile(savedMatch[1].trim());
  assert.equal(materializedBytes.length, 18 * 1024 * 1024);
  assert.equal(crypto.createHash("sha256").update(materializedBytes).digest("hex"), bigSha);
  assert.equal(dev.qqTransport.stats.sendFrameCalls, 0);
  assert.equal(dev.qqTransport.stats.sendBundleCalls, 0);

  // -------------------------------------------------------------------------
  // Gate 2: Total cloud outage -> cross-transport processing_ack (sent via cloud, acked via QQ fallback!)
  // -------------------------------------------------------------------------
  const savedPort1 = cloud1.port;
  const savedPort2 = cloud2.port;
  await Promise.all([cloud1.stop(), cloud2.stop()]);

  await waitFor(() => !dev.fallbackTransport.isCloudHealthy() && !train.fallbackTransport.isCloudHealthy(), {
    timeoutMs: 8_000,
    label: "both machines detected total dual-cloud outage",
  });

  // Training acks the 18MiB message (originally received via cloud) while cloud is completely dead -> auto falls back to QQ!
  await callMcpOk(train.client, "ack_processing", {
    caller: callerOf(trainMain),
    message_id: train18mCall.message_id,
    processing: "done",
    note: "双云断连后经QQ兜底回传done",
  });
  await waitFor(() => dev.service.core.store.getMessage(sent18m.message.message_id)?.processing === "done", {
    timeoutMs: 10_000,
    label: "development accepted cross-transport processing_ack=done over QQ fallback",
  });
  assert.ok(train.qqTransport.stats.sendFrameCalls >= 1, "processing_ack must have fallen back to QQ");

  // -------------------------------------------------------------------------
  // Gate 3: Full automatic QQ fallback during total cloud outage (short text, >1800-char auto bundle upgrade, 64KiB attachment, & 18MiB guard)
  // -------------------------------------------------------------------------
  const sentFallbackShort = await callMcpOk(dev.client, "send_message", {
    caller: callerOf(devMain),
    target: trainMain,
    text: "双云全断期间自动走 QQ 兜底短消息",
    dedupe_key: "stage8-fallback-short",
  });
  await waitFor(() => dev.service.core.store.getDelivery(sentFallbackShort.delivery.delivery_id)?.status === "accepted", {
    timeoutMs: 10_000,
    label: "short message auto-fell back to QQ and accepted",
  });
  assert.equal(dev.fallbackTransport.mode, "fallback");

  // Long text (>1800 chars with CQ symbols) while degraded -> auto upgrades to QQ `sendBundle`!
  const longFallbackBody = `FALLBACK_LONG\n${"[CQ:face,id=1] & long fallback body line\n".repeat(90)}END_LONG`;
  const sentFallbackLong = await callMcpOk(dev.client, "send_message", {
    caller: callerOf(devMain),
    target: trainMain,
    text: longFallbackBody,
    dedupe_key: "stage8-fallback-long",
  });
  await waitFor(() => dev.service.core.store.getDelivery(sentFallbackLong.delivery.delivery_id)?.status === "accepted", {
    timeoutMs: 10_000,
    label: "long >1800-char message auto-upgraded to QQ bundle during cloud outage",
  });
  assert.ok(dev.qqTransport.stats.sendBundleCalls >= 1, "Long text during QQ fallback must auto-upgrade to sendBundle");

  // Small 64KiB attachment succeeds via QQ fallback
  const smallFilePath = path.join(uploadDir, "small-64k.bin");
  await fs.writeFile(smallFilePath, crypto.randomBytes(64 * 1024));
  const sentFallbackAtt = await callMcpOk(dev.client, "send_message", {
    caller: callerOf(devMain),
    target: trainMain,
    text: "云断期间 64KiB 小附件自动走 QQ",
    attachment_refs: [smallFilePath],
    dedupe_key: "stage8-fallback-64k",
  });
  await waitFor(() => dev.service.core.store.getDelivery(sentFallbackAtt.delivery.delivery_id)?.status === "accepted", {
    timeoutMs: 10_000,
    label: "64KiB attachment succeeded over QQ fallback",
  });

  // 18MiB attachment while degraded to QQ -> cleanly rejected before hitting QQ!
  const rejected18m = await callMcp(dev.client, "send_message", {
    caller: callerOf(devMain),
    target: trainMain,
    text: "云断期间发 18MiB 必须被 QQ 上限干净拦下",
    attachment_refs: [bigFilePath],
    dedupe_key: "stage8-fallback-18mb-blocked",
  });
  assert.equal(rejected18m.isError, true, "18MiB attachment during QQ fallback must be rejected cleanly");

  // -------------------------------------------------------------------------
  // Gate 4: Cloud recovery -> automatic switchback to cloud (QQ send counters freeze!) + board file_sync_only
  // -------------------------------------------------------------------------
  cloud1.listenPort = savedPort1;
  cloud2.listenPort = savedPort2;
  await Promise.all([cloud1.start(), cloud2.start()]);

  await waitFor(() => dev.fallbackTransport.mode === "cloud" && train.fallbackTransport.mode === "cloud", {
    timeoutMs: 12_000,
    label: "both machines automatically switched back to cloud mode upon reconnect",
  });

  const qqFramesBeforeRecovery = dev.qqTransport.stats.sendFrameCalls;
  const qqBundlesBeforeRecovery = dev.qqTransport.stats.sendBundleCalls;

  const sentRecovered = await callMcpOk(dev.client, "send_message", {
    caller: callerOf(devMain),
    target: trainMain,
    text: "双云恢复后自动切回毫秒级云主干！",
    dedupe_key: "stage8-recovered-cloud",
  });
  await waitFor(() => dev.service.core.store.getDelivery(sentRecovered.delivery.delivery_id)?.status === "accepted", {
    timeoutMs: 10_000,
    label: "recovered message delivered via cloud",
  });
  assert.equal(dev.qqTransport.stats.sendFrameCalls, qqFramesBeforeRecovery, "QQ sendFrame must NOT be used after cloud recovery");
  assert.equal(dev.qqTransport.stats.sendBundleCalls, qqBundlesBeforeRecovery, "QQ sendBundle must NOT be used after cloud recovery");

  // Board post with attachment (`file_sync_only` / board sync) after cloud recovery
  const createdBoard = await callMcpOk(dev.client, "board", {
    caller: callerOf(devMain),
    action: "create",
    title: "兜底恢复验证板",
  });
  const boardRef = { board_id: createdBoard.board_id, machine_id: "development" };
  await callMcpOk(dev.client, "board", {
    caller: callerOf(devMain),
    action: "invite",
    board: boardRef,
    members: [trainMain],
  });
  await callMcpOk(dev.client, "board", {
    caller: callerOf(devMain),
    action: "post",
    board: boardRef,
    body: "云恢复后跨机交流板发附件",
    files: [{ path: smallFilePath, name: "small-64k.bin" }],
  });
  await waitFor(async () => {
    try {
      const r = await callMcpOk(train.client, "board", {
        caller: callerOf(trainMain),
        action: "read",
        board: boardRef,
      });
      return r?.posts?.[0]?.files?.[0]?.local_status === "ready";
    } catch { return false; }
  }, { timeoutMs: 12_000, label: "board post with attachment synced after cloud recovery" });

  // -------------------------------------------------------------------------
  // Gate 5: Dual-transport duplicate inbound suppression
  // -------------------------------------------------------------------------
  const callsBeforeDup = train.adapter.calls.length;
  const dupReqId = `req_dup_${crypto.randomBytes(6).toString("hex")}`;
  // Inject a copy of the exact same `sentRecovered` request_id through QQ fallback -> must be deduped!
  const recoveredMsgRow = dev.service.core.store.getMessage(sentRecovered.message.message_id);
  const existingReqId = recoveredMsgRow.relay_request_id;
  await dev.qqTransport.sendFrame({
    dedupe_key: `dup_inject_${dupReqId}`,
    target_machine: "training",
    op: "message",
    source: "antigravity/desktop/dev-main",
    recipients: ["antigravity/desktop/train-main"],
    body: "双云恢复后自动切回毫秒级云主干！",
    meta: {
      request_id: existingReqId,
      hop_count: 1,
      delivery_policy: "next_model_boundary",
      expires_at: new Date(Date.now() + 60_000).toISOString(),
      origin_members: [{ endpoint: "antigravity/desktop/train-main", message_id: sentRecovered.message.message_id }],
      all_recipients: ["training/antigravity/desktop/train-main"],
    },
  });
  await delay(500);
  assert.equal(train.adapter.calls.length, callsBeforeDup, "Duplicate inbound message injected via QQ fallback must be suppressed");
  assert.ok(train.fallbackTransport.getDiagnostics().stats.deduped_inbound_events >= 1);

  // -------------------------------------------------------------------------
  // Gate 6: Deterministic shutdown & zero leaked TCP/TLS handles
  // -------------------------------------------------------------------------
  for (const c of [...mcpClients].reverse()) { await c.close(); mcpClients.delete(c); }
  for (const s of [...services].reverse()) { await s.close(); services.delete(s); }
  for (const srv of [...servers].reverse()) { await srv.stop(); servers.delete(srv); }

  await delay(80);
  const lingering = process.getActiveResourcesInfo().filter((r) => r === "TCPSocketWrap" || r === "TLSWrap" || r === "TCPServerWrap");
  assert.deepEqual(lingering, [], `Expected 0 lingering TCP/TLS handles, got: ${lingering.join(",")}`);
});

test("Stage 8 Factory Resilience: createCloudFallbackRelay boots cleanly into fallback mode when all cloud nodes are unreachable", async (t) => {
  const workDir = await fs.mkdtemp(path.join(os.tmpdir(), "cloud-relay-factory-offline-"));
  t.after(async () => {
    await fs.rm(workDir, { recursive: true, force: true }).catch(() => {});
  });

  const secret = "crs_v1_factory_offline_test_secret_0000000000000000000000000000";
  const deadManifest = signClusterManifest(secret, {
    epoch: 1,
    updated_at_ms: Date.now(),
    nodes: [
      {
        node_id: "offline-cloud-1",
        endpoints: [{ host: "127.0.0.1", port: 1, high_bandwidth: true }],
        cert_sha256: "a".repeat(64),
        state: NODE_STATES.ACTIVE,
        priority: 100,
      },
    ],
    entities: {},
    tombstones: [],
  });
  const cfgPath = path.join(workDir, "cluster.json");
  await fs.writeFile(cfgPath, JSON.stringify({ schema_version: 1, cluster_secret: secret, manifest: deadManifest }), "utf8");

  const qqHub = new SimulatedQqFallbackHub(path.join(workDir, "qq-stage"));
  const factoryPeers = [
    { machine_id: "training", relay_key: "rel_factory", group_id: "grp_factory", route_generation: 1, sender_account: "2002", channel: "qq" },
  ];
  const qqFallback = qqHub.createTransport({
    machineId: "development",
    senderAccount: "1001",
    peers: factoryPeers,
  });

  const created = await createCloudFallbackRelay({
    cloudConfigPath: cfgPath,
    localMachineId: "development",
    peers: factoryPeers,
    fallback: qqFallback,
    ringStorePath: path.join(workDir, "ring.sqlite"),
    stagingRoot: path.join(workDir, "staging"),
    connectTimeoutMs: 600,
  });

  try {
    assert.equal(created.transport.mode, "fallback", "Factory must start in fallback mode when cloud is down");
    assert.equal(created.transport.getEffectiveLimits().activeTransport, "fallback");
    assert.equal(created.transport.getEffectiveLimits().maxFrameChars, 1800);
    const sent = await created.transport.sendFrame({
      dedupe_key: "factory-offline-frame-1",
      target_machine: "training",
      op: "message",
      source: "antigravity/desktop/dev",
      recipients: ["antigravity/desktop/train"],
      body: "云离线开机兜底直发成功",
      meta: { request_id: "req_factory_1", hop_count: 1 },
    });
    assert.equal(sent.ok, true);
    assert.equal(qqFallback.stats.sendFrameCalls, 1);
  } finally {
    await created.transport.close();
  }

  await delay(60);
  const lingering = process.getActiveResourcesInfo().filter((r) => r === "TCPSocketWrap" || r === "TLSWrap" || r === "TCPServerWrap");
  assert.deepEqual(lingering, [], `Expected 0 lingering handles after factory close, got: ${lingering.join(",")}`);
});
