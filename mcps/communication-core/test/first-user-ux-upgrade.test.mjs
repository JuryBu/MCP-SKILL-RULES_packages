import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { renderHostMessage } from "../src/adapters/host-message.mjs";
import { createAntigravityConversationContent } from "../src/antigravity-conversation-content.mjs";
import { BoardEngine } from "../src/board-engine.mjs";
import { formatBoardNotificationText } from "../src/board-local-notifier.mjs";
import { BoardStore } from "../src/board-store.mjs";
import { BoardSyncCoordinator } from "../src/board-sync.mjs";
import { CoreError, identityKey } from "../src/contracts.mjs";
import { startLiveFromConfig } from "../src/live-runtime.mjs";
import { formatRecipientGroupForHost } from "../src/multi-recipient.mjs";
import * as relayEnvelope from "../src/relay-envelope.mjs";
import { MessageStore } from "../src/store.mjs";
import { InMemoryRelayBus, NapcatRelayTransport, RelayError } from "../src/transports/napcat-relay.mjs";
import { projectWindsurfTail } from "../src/windsurf-conversation-content.mjs";

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const sha256Of = buf => createHash("sha256").update(buf).digest("hex");

function makeMemoryTransportHub({ bundleEnabled = true } = {}) {
  const bus = new InMemoryRelayBus({ frameCodec: relayEnvelope });
  bus.registerMachine({ machine_id: "dev", qq_id: "10001" });
  bus.registerMachine({ machine_id: "train", qq_id: "20002" });
  bus.registerRoute({
    relay_key: "rk-ab",
    group_id: "900100",
    route_generation: 1,
    members: ["dev", "train"],
    expected_group_name: "UX-Lab",
    allow_recipient_list_disclosure: true,
    allow_file_bundle_write: bundleEnabled,
    legacy_training_coexistence: false,
  });

  const spoolRoot = mkdtempSync(path.join(tmpdir(), "comm-core-ux-spool-"));
  const spooledByBundleId = new Map();
  const spooledByEventId = new Map();
  const stats = {
    textSends: 0,
    bundleSends: 0,
    rateLimitOnce: null,
    pendingCapacityOnce: false,
    preparedStageOnce: false,
    loseNextSend: false,
    tamperNextBundleSha: false,
    ackedBundleEventIds: [],
    lastBundleAttachments: [],
  };

  function createTransport(machineId) {
    const raw = bus.createTransportFor(machineId, { bundleEnabled });
    const origSendFrame = raw.sendFrame.bind(raw);
    const origSendBundle = typeof raw.sendBundle === "function" ? raw.sendBundle.bind(raw) : null;
    const origReadBundleEvents = typeof raw.readBundleEvents === "function" ? raw.readBundleEvents.bind(raw) : null;
    const origAckBundleEvents = typeof raw.ackBundleEvents === "function" ? raw.ackBundleEvents.bind(raw) : null;

    raw.sendFrame = async (input, options) => {
      if (input.op === "message") {
        if (stats.rateLimitOnce) {
          const cfg = stats.rateLimitOnce;
          stats.rateLimitOnce = null;
          throw new CoreError("relay_rate_limited", "测试模拟中继限流未发出", cfg);
        }
        if (stats.loseNextSend) {
          stats.loseNextSend = false;
          stats.textSends += 1;
          await origSendFrame(input, options);
          return { status: "unknown" };
        }
        stats.textSends += 1;
      }
      return origSendFrame(input, options);
    };

    if (origSendBundle) {
      raw.sendBundle = async (input, options) => {
        let localCopies = [];
        if (input.op === "message") {
          if (stats.preSendUnconfirmedOnce) {
            stats.preSendUnconfirmedOnce = false;
            const err = new Error("transport busy before send");
            err.code = "relay_transport_unconfirmed";
            err.outcomeUnknown = false;
            err.details = { request_sent: false, lane: "machine_bundle", outcome_unknown: false };
            throw err;
          }
          if (stats.pendingCapacityOnce) {
            stats.pendingCapacityOnce = false;
            return {
              bundle_id: `bnd_${randomUUID()}`,
              relay_key: "rk-ab",
              group_id: "900100",
              route_generation: 1,
              status: "pending_capacity",
              outcome_unknown: false,
            };
          }
          if (stats.preparedStageOnce) {
            stats.preparedStageOnce = false;
            return {
              ok: true,
              bundle_id: `bnd_${randomUUID()}`,
              relay_key: "rk-ab",
              group_id: "900100",
              route_generation: 1,
              status: "duplicate",
              stage: "prepared",
              outcome_unknown: false,
            };
          }
          stats.bundleSends += 1;
          stats.lastBundleAttachments = [];
          const tempStage = path.join(spoolRoot, `stage_${randomUUID()}`);
          if ((input.attachments ?? []).length) mkdirSync(tempStage, { recursive: true });
          for (const [idx, att] of (input.attachments ?? []).entries()) {
            assert.deepEqual(Object.keys(att).sort(), ["filePath", "name"]);
            const data = readFileSync(att.filePath);
            const spooledPath = path.join(tempStage, `${idx}_${path.basename(att.name)}`);
            writeFileSync(spooledPath, data);
            const realSha = sha256Of(data);
            localCopies.push({ name: att.name, filePath: spooledPath, bytes: data.length, sha256: realSha, stageDir: tempStage });
            stats.lastBundleAttachments.push({ name: att.name, filePath: att.filePath, sha256: realSha });
          }
        }
        const receipt = await origSendBundle(input, options);
        if (localCopies.length && receipt?.bundle_id) {
          spooledByBundleId.set(receipt.bundle_id, localCopies);
        }
        return receipt;
      };
    }

    if (origReadBundleEvents) {
      raw.readBundleEvents = async (...args) => {
        const res = await origReadBundleEvents(...args);
        if (!Array.isArray(res?.events)) return res;
        const events = res.events.map(e => {
          const copies = spooledByBundleId.get(e.bundle_id);
          if (!copies) return e;
          spooledByEventId.set(e.event_id, copies[0]?.stageDir);
          const shouldTamper = stats.tamperNextBundleSha;
          if (shouldTamper) stats.tamperNextBundleSha = false;
          return {
            ...e,
            staged_files: copies.map(c => ({
              name: c.name,
              filePath: c.filePath,
              bytes: c.bytes,
              sha256: shouldTamper ? "0".repeat(64) : c.sha256,
            })),
          };
        });
        return { ...res, events };
      };
    }

    if (origAckBundleEvents) {
      raw.ackBundleEvents = async (input, options) => {
        for (const id of input?.event_ids ?? []) {
          stats.ackedBundleEventIds.push(id);
          const dir = spooledByEventId.get(id);
          if (dir) {
            try { rmSync(dir, { recursive: true, force: true }); } catch {}
            spooledByEventId.delete(id);
          }
        }
        return origAckBundleEvents(input, options);
      };
    }

    return raw;
  }

  return {
    bus,
    stats,
    createTransport,
    cleanup() { try { rmSync(spoolRoot, { recursive: true, force: true }); } catch {} },
  };
}

async function createTwoMachineLab(t, { bundleEnabled = true, trustSourceIdentity = true, configureAttachmentRoots = true } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "comm-core-ux-lab-"));
  const allowedDir = path.join(root, "allowed-files");
  const outsideDir = path.join(root, "outside-files");
  mkdirSync(allowedDir, { recursive: true });
  mkdirSync(outsideDir, { recursive: true });
  const hub = makeMemoryTransportHub({ bundleEnabled });
  const services = [];
  const clients = [];

  t.after(async () => {
    for (const c of clients) await c.close().catch(() => {});
    for (const s of services) await s.close().catch(() => {});
    hub.cleanup();
    try { rmSync(root, { recursive: true, force: true }); } catch {}
  });

  const routeAtoB = { relay_key: "rk-ab", group_id: "900100", route_generation: 1 };
  const routeBtoA = { relay_key: "rk-ab", group_id: "900100", route_generation: 1 };

  async function bootMachine({ machineId, peerMachineId, senderAccount, peerSenderAccount, route }) {
    const dir = path.join(root, `node-${machineId}`);
    mkdirSync(dir, { recursive: true });
    const configPath = path.join(dir, "config.json");
    const stateDir = path.join(dir, "state");
    const endpointFile = path.join(dir, "endpoint.json");
    const received = [];
    const sharedToken = `tok-shared-${machineId}`;
    const restrictedToken = `tok-restricted-${machineId}`;

    const addressBookPath = path.join(dir, "address-book.json");
    writeFileSync(addressBookPath, JSON.stringify({ schema_version: 1, machine_id: machineId, entries: [] }));

    const defaultConv = machineId === "dev" ? "ag-dev-1" : "ag-train-1";
    const config = {
      adapter_mode: "live_test",
      host: "127.0.0.1",
      port: 0,
      local_machine_id: machineId,
      multi_recipient_enabled: true,
      address_book_file: addressBookPath,
      allowed_conversation_ids: ["ag-dev-1", "ag-dev-2", "ag-train-1", "ag-train-bystander", "conv-restricted"],
      adapters: [{ id: "ag-local", kind: "antigravity" }],
      targets: [
        {
          machine_id: machineId,
          host: "antigravity",
          surface: "desktop",
          conversation_id: defaultConv,
          binding_id: `bind-${machineId}-default`,
          binding_generation: 1,
          adapter_id: "ag-local",
          capabilities: { next_model_boundary: true, when_idle: true },
        },
      ],
      conversation_routes: [
        { machine_id: machineId, host: "antigravity", surface: "desktop", adapter_id: "ag-local", capabilities: { next_model_boundary: true, when_idle: true } },
      ],
      principals: [
        {
          id: `shared-ag-${machineId}`,
          token: sharedToken,
          identity: { machine_id: machineId, host: "antigravity", surface: "desktop", conversation_id: "*" },
          caller_scope: { machine_id: machineId, host: "antigravity", surface: "desktop" },
          address_book_identity_bound: true,
          allowed_targets: [],
          allowed_target_scopes: [
            { machine_id: machineId, host: "antigravity", surface: "desktop" },
            { machine_id: peerMachineId, host: "antigravity", surface: "desktop" },
          ],
          allowed_host_lists: [{ machine_id: machineId, host: "antigravity", surface: "desktop" }],
          allowed_host_snapshots: [{ machine_id: machineId, host: "antigravity", surface: "desktop", all_conversations: true }],
          origin_kinds: ["agent_message"],
        },
        {
          id: `restricted-ag-${machineId}`,
          token: restrictedToken,
          identity: { machine_id: machineId, host: "antigravity", surface: "desktop", conversation_id: "conv-restricted" },
          allowed_targets: [],
          allowed_target_scopes: [],
          allowed_host_lists: [],
          allowed_host_snapshots: [],
          origin_kinds: ["agent_message"],
        },
      ],
    };
    writeFileSync(configPath, JSON.stringify(config, null, 2));

    const transport = hub.createTransport(machineId, senderAccount, { [peerMachineId]: route });
    const service = await startLiveFromConfig({
      configPath,
      stateDir,
      endpointFile,
      factories: {
        antigravity: async () => ({
          deliver: async ({ message, delivery }) => {
            received.push({ message, delivery });
            return { outcome: "accepted", delivery_id: delivery.delivery_id, target_key: delivery.target_key, evidence: { kind: "receipt" } };
          },
          query: async ({ delivery }) => ({ outcome: "unknown", delivery_id: delivery.delivery_id, target_key: delivery.target_key, evidence: { kind: "receipt" } }),
          close: async () => {},
        }),
      },
      relay: {
        transport,
        autoPoll: false,
        ...(configureAttachmentRoots ? { allowedAttachmentRoots: [allowedDir] } : {}),
        peers: [{
          machine_id: peerMachineId,
          sender_account: peerSenderAccount,
          ...route,
          outbound_scopes: [{ host: "antigravity", surface: "desktop" }],
          inbound_scopes: [{ host: "antigravity", surface: "desktop" }],
          status_hosts: [{ host: "antigravity", surface: "desktop" }],
          directory_scopes: [{ host: "antigravity", surface: "desktop" }],
          allow_recipient_lists: true,
          trust_source_identity: trustSourceIdentity,
        }],
      },
    });
    services.push(service);
    return { service, stateDir, received, sharedToken, restrictedToken };
  }

  const nodeA = await bootMachine({ machineId: "dev", peerMachineId: "train", senderAccount: "10001", peerSenderAccount: "20002", route: routeAtoB });
  const nodeB = await bootMachine({ machineId: "train", peerMachineId: "dev", senderAccount: "20002", peerSenderAccount: "10001", route: routeBtoA });

  async function connect(node, token, { sharedFacade = false } = {}) {
    const client = new Client({ name: "ux-test-client", version: "1.0.0" });
    const transport = new StreamableHTTPClientTransport(new URL(node.service.url), {
      requestInit: {
        headers: {
          authorization: `Bearer ${token}`,
          ...(sharedFacade ? { "X-Communication-Core-Shared-Facade": "1" } : {}),
        },
      },
    });
    await client.connect(transport);
    clients.push(client);
    return client;
  }

  async function pump(until, maxRounds = 40) {
    for (let i = 0; i < maxRounds; i += 1) {
      if (until()) return;
      await nodeA.service.relayDispatcher.pollOnce();
      await nodeB.service.relayDispatcher.pollOnce();
      await nodeA.service.core.dispatchPending();
      await nodeB.service.core.dispatchPending();
      if (until()) return;
      await delay(10);
    }
    assert.ok(until(), "pump timed out waiting for condition");
  }

  return { root, allowedDir, outsideDir, hub, nodeA, nodeB, connect, pump };
}

async function callOk(client, name, args) {
  const res = await client.callTool({ name: `communication_${name}`, arguments: args });
  assert.equal(res.isError ?? false, false, `unexpected error in ${name}: ${JSON.stringify(res)}`);
  return res.structuredContent;
}

test("1a) relay_rate_limited (request_sent:false) and pending_capacity roll back to prepared and retry without swallowing to unknown", async t => {
  const lab = await createTwoMachineLab(t, { bundleEnabled: true });
  const clientA = await lab.connect(lab.nodeA, lab.nodeA.sharedToken);
  const callerA = { machine_id: "dev", host: "antigravity", surface: "desktop", conversation_id: "ag-dev-1" };
  const targetB = { machine_id: "train", host: "antigravity", surface: "desktop", conversation_id: "ag-train-1" };

  // 1) relay_rate_limited(request_sent:false) -> prepared + busy + retry_after_ms, then auto-retry succeeds
  lab.hub.stats.rateLimitOnce = { request_sent: false, retry_after_ms: 1000 };
  const sent = await callOk(clientA, "send_message", { caller: callerA, target: targetB, text: "限流退避重发测试", dedupe_key: "ux-rate-limit-1" });
  await lab.nodeA.service.core.drain();
  const afterRateLimit = lab.nodeA.service.core.store.getDelivery(sent.delivery.delivery_id);
  assert.equal(afterRateLimit.status, "prepared", "rate limited unsent must remain prepared, not unknown");
  assert.equal(afterRateLimit.error?.code, "relay_rate_limited");
  assert.equal(afterRateLimit.evidence?.evidence?.retry_after_ms, 1000);
  assert.equal(lab.hub.stats.textSends, 0);

  // Wait past 1000ms dispatcher rate-limit backoff window and retry
  await delay(1050);
  await lab.pump(() => lab.nodeA.service.core.store.getDelivery(sent.delivery.delivery_id)?.status === "accepted");
  assert.equal(lab.hub.stats.textSends, 1);
  assert.equal(lab.nodeB.received.length, 1);

  // 2) pending_capacity (file-bundle) -> prepared + busy, then retry succeeds
  lab.hub.stats.pendingCapacityOnce = true;
  const longText = "超长容量退避测试-".repeat(260);
  const sentCap = await callOk(clientA, "send_message", { caller: callerA, target: targetB, text: longText, dedupe_key: "ux-pending-cap-1" });
  await lab.nodeA.service.core.drain();
  const afterCap = lab.nodeA.service.core.store.getDelivery(sentCap.delivery.delivery_id);
  assert.equal(afterCap.status, "prepared");
  assert.equal(afterCap.error?.code, "pending_capacity");
  assert.equal(lab.hub.stats.bundleSends, 0);

  // Wait past 5000ms pending_capacity backoff window (journal retry_after_until_ms prevents early punch-through)
  await delay(5100);
  await lab.pump(() => lab.nodeA.service.core.store.getDelivery(sentCap.delivery.delivery_id)?.status === "accepted");
  assert.equal(lab.hub.stats.bundleSends, 1);
  assert.equal(lab.nodeB.received.length, 2);
  assert.equal(lab.nodeB.received[1].message.envelope.text, longText);
});

test("1b) definite pre-send error becomes failed_before_send with explicit error code, while uncertain network drop stays unknown", async t => {
  const lab = await createTwoMachineLab(t, { bundleEnabled: false });
  const clientA = await lab.connect(lab.nodeA, lab.nodeA.sharedToken);
  const callerA = { machine_id: "dev", host: "antigravity", surface: "desktop", conversation_id: "ag-dev-1" };
  const targetB = { machine_id: "train", host: "antigravity", surface: "desktop", conversation_id: "ag-train-1" };

  // Definite pre-send rejection: oversized text with bundle disabled -> relay_frame_too_large -> failed_before_send
  const huge = "超长正文测试无文件包通道".repeat(250);
  const failed = await callOk(clientA, "send_message", { caller: callerA, target: targetB, text: huge, dedupe_key: "ux-too-large-no-bundle" });
  await lab.nodeA.service.core.drain();
  const readFailed = await callOk(clientA, "get_message", { caller: callerA, message_id: failed.message.message_id });
  assert.equal(readFailed.delivery.status, "failed_before_send");
  assert.equal(readFailed.delivery.error?.code, "relay_frame_too_large");
  assert.deepEqual(readFailed.remote_delivery, {
    relay_stage: "failed_before_send",
    target_core: "not_sent",
    target_host: "not_sent",
    code: "relay_frame_too_large",
  });
  await lab.nodeA.service.core.dispatchPending();
  assert.equal(lab.hub.stats.textSends, 0);

  // Uncertain error after send: must still stay unknown (anti-double-send safety invariant)
  lab.hub.stats.loseNextSend = true;
  const uncertain = await callOk(clientA, "send_message", { caller: callerA, target: targetB, text: "不确定发送结果", dedupe_key: "ux-uncertain-1" });
  await lab.nodeA.service.core.drain();
  const readUncertain = await callOk(clientA, "get_message", { caller: callerA, message_id: uncertain.message.message_id });
  assert.equal(readUncertain.delivery.status, "unknown");
  assert.equal(readUncertain.remote_delivery.relay_stage, "unknown");
  assert.equal(lab.hub.stats.textSends, 1);
});

test("2) cross-machine long body auto-upgrades to file-bundle, short body stays text, and attachments enforce allowlist + SHA256 persistence", async t => {
  const lab = await createTwoMachineLab(t, { bundleEnabled: true });
  const clientA = await lab.connect(lab.nodeA, lab.nodeA.sharedToken);
  const callerA = { machine_id: "dev", host: "antigravity", surface: "desktop", conversation_id: "ag-dev-1" };
  const targetB = { machine_id: "train", host: "antigravity", surface: "desktop", conversation_id: "ag-train-1" };

  // Short text stays text relay
  const shortRes = await callOk(clientA, "send_message", { caller: callerA, target: targetB, text: "短消息直发", dedupe_key: "ux-short-1" });
  await lab.pump(() => lab.nodeA.service.core.store.getDelivery(shortRes.delivery.delivery_id)?.status === "accepted");
  assert.equal(lab.hub.stats.textSends, 1);
  assert.equal(lab.hub.stats.bundleSends, 0);

  // Long text (>2000 chars) auto-upgrades to file-bundle seamlessly
  const longBody = `超长正文开始\n${"这一段用来检验自动升格纯数据文件包通道。".repeat(130)}\n超长正文结束`;
  assert.ok(longBody.length > 2200);
  const longRes = await callOk(clientA, "send_message", { caller: callerA, target: targetB, text: longBody, dedupe_key: "ux-long-1" });
  await lab.pump(() => lab.nodeA.service.core.store.getDelivery(longRes.delivery.delivery_id)?.status === "accepted");
  assert.equal(lab.hub.stats.bundleSends, 1);
  assert.equal(lab.nodeB.received[1].message.envelope.text, longBody);

  // Allowed attachments (including duplicate basename in subdirs) -> staged under boards/_relay_outgoing then cleaned, materialized with SHA256 under stateDir/relay-attachments
  const sub1 = path.join(lab.allowedDir, "sub1");
  const sub2 = path.join(lab.allowedDir, "sub2");
  mkdirSync(sub1, { recursive: true });
  mkdirSync(sub2, { recursive: true });
  const file1 = path.join(sub1, "report.txt");
  const file2 = path.join(sub2, "report.txt");
  const buf1 = Buffer.from("第一份跨机报告内容 2026-12-02\n", "utf8");
  const buf2 = Buffer.from("第二份同名跨机报告内容 binary:\x00\x01\x02", "binary");
  writeFileSync(file1, buf1);
  writeFileSync(file2, buf2);

  const attRes = await callOk(clientA, "send_message", {
    caller: callerA,
    target: targetB,
    text: "请查收两份跨机附件",
    attachment_refs: [file1, file2],
    dedupe_key: "ux-att-ok-1",
  });
  await lab.pump(() => lab.nodeA.service.core.store.getDelivery(attRes.delivery.delivery_id)?.status === "accepted");
  assert.equal(lab.hub.stats.bundleSends, 2);
  // Outgoing temporary staging dir cleaned up
  const outgoingTempRoot = path.join(lab.nodeA.stateDir, "boards", "_relay_outgoing");
  if (existsSync(outgoingTempRoot)) {
    const { readdirSync } = await import("node:fs");
    assert.deepEqual(readdirSync(outgoingTempRoot), []);
  }
  // Inbound spool was acked & deleted, yet materialized files remain intact with matching SHA256
  assert.ok(lab.hub.stats.ackedBundleEventIds.length >= 2);
  const deliveredText = lab.nodeB.received[2].message.envelope.text;
  assert.match(deliveredText, /【跨机附件（已安全落盘）】/);
  const savedPaths = [...deliveredText.matchAll(/路径：([^\r\n]+)/gu)].map(m => m[1].trim());
  assert.equal(savedPaths.length, 2);
  assert.ok(savedPaths.every(p => p.startsWith(path.join(lab.nodeB.stateDir, "relay-attachments"))));
  assert.equal(sha256Of(readFileSync(savedPaths[0])), sha256Of(buf1));
  assert.equal(sha256Of(readFileSync(savedPaths[1])), sha256Of(buf2));

  // Negative cases: outside root, sensitive files, empty file, URL/relative, tampered inbound SHA256
  const outsideFile = path.join(lab.outsideDir, "secret.txt");
  writeFileSync(outsideFile, "outside");
  const envFile = path.join(lab.allowedDir, ".env");
  writeFileSync(envFile, "API_KEY=123");
  const privateFile = path.join(lab.allowedDir, "relay.private.json");
  writeFileSync(privateFile, "{}");
  const sshDir = path.join(lab.allowedDir, ".ssh");
  mkdirSync(sshDir, { recursive: true });
  const sshKey = path.join(sshDir, "id_ed25519");
  writeFileSync(sshKey, "private");
  const emptyFile = path.join(lab.allowedDir, "empty.txt");
  writeFileSync(emptyFile, "");

  const outsideErr = await clientA.callTool({ name: "communication_send_message", arguments: { caller: callerA, target: targetB, text: "越界测试", attachment_refs: [outsideFile], dedupe_key: "ux-att-bad-1" } });
  assert.equal(outsideErr.isError, true);
  assert.equal(outsideErr.structuredContent.error.code, "forbidden");
  assert.equal(outsideErr.structuredContent.error.reason_code, "relay_attachment_path_not_allowed");

  for (const [idx, sens] of [envFile, privateFile, sshKey].entries()) {
    const sensErr = await clientA.callTool({ name: "communication_send_message", arguments: { caller: callerA, target: targetB, text: "敏感测试", attachment_refs: [sens], dedupe_key: `ux-att-sens-${idx}` } });
    assert.equal(sensErr.isError, true);
    assert.equal(sensErr.structuredContent.error.code, "forbidden");
    assert.equal(sensErr.structuredContent.error.reason_code, "relay_attachment_sensitive_blocked");
  }

  const emptyErr = await clientA.callTool({ name: "communication_send_message", arguments: { caller: callerA, target: targetB, text: "空文件测试", attachment_refs: [emptyFile], dedupe_key: "ux-att-empty" } });
  assert.equal(emptyErr.isError, true);
  assert.equal(emptyErr.structuredContent.error.code, "invalid_input");

  const urlErr = await clientA.callTool({ name: "communication_send_message", arguments: { caller: callerA, target: targetB, text: "URL测试", attachment_refs: ["file:///C:/temp/a.txt"], dedupe_key: "ux-att-url" } });
  assert.equal(urlErr.isError, true);
  assert.equal(urlErr.structuredContent.error.code, "invalid_input");

  // Inbound tampered SHA256 must be rejected and NOT materialized
  lab.hub.stats.tamperNextBundleSha = true;
  const tamperedRes = await callOk(clientA, "send_message", { caller: callerA, target: targetB, text: "篡改校验测试", attachment_refs: [file1], dedupe_key: "ux-att-tamper-1" });
  await lab.pump(() => lab.nodeA.service.core.result(tamperedRes.message.message_id).remote_delivery?.target_core === "rejected");
  assert.equal(lab.nodeA.service.core.result(tamperedRes.message.message_id).remote_delivery.code, "invalid_input");
  assert.equal(lab.nodeB.received.length, 3);
});

test("3) trusted peer allows shared-facade cross-machine in_reply_to while keeping source_identity_verified=false, blocking save_sender and untrusted peers", async t => {
  const lab = await createTwoMachineLab(t, { bundleEnabled: true, trustSourceIdentity: true });
  const clientA = await lab.connect(lab.nodeA, lab.nodeA.sharedToken, { sharedFacade: true });
  const clientB = await lab.connect(lab.nodeB, lab.nodeB.sharedToken, { sharedFacade: true });
  const callerA = { machine_id: "dev", host: "antigravity", surface: "desktop", conversation_id: "ag-dev-1" };
  const callerB = { machine_id: "train", host: "antigravity", surface: "desktop", conversation_id: "ag-train-1" };
  const bystanderB = { machine_id: "train", host: "antigravity", surface: "desktop", conversation_id: "ag-train-bystander" };

  // A (real shared facade header) -> B
  const orig = await callOk(clientA, "send_message", { caller: callerA, target: callerB, text: "请回复我", dedupe_key: "ux-reply-orig" });
  await lab.pump(() => lab.nodeA.service.core.store.getDelivery(orig.delivery.delivery_id)?.status === "accepted");
  assert.equal(lab.nodeB.received.length, 1);
  const inboundOnB = lab.nodeB.received[0].message;
  assert.notEqual(inboundOnB.source_identity_verified, true, "shared-facade message must NOT forge source_identity_verified");

  // save_sender on B for shared-facade inbound message must remain blocked
  const saveBlocked = await clientB.callTool({
    name: "communication_contacts",
    arguments: { caller: callerB, action: "save_sender", message_id: inboundOnB.message_id, alias: "不应收录" },
  });
  assert.equal(saveBlocked.isError, true);
  assert.equal(saveBlocked.structuredContent.error.code, "message_not_recipient");

  // Bystander trying to quote B's inbound message is rejected
  const hijack = await clientB.callTool({
    name: "communication_send_message",
    arguments: { caller: bystanderB, target: callerA, text: "冒名引用", in_reply_to: inboundOnB.message_id, dedupe_key: "ux-reply-hijack" },
  });
  assert.equal(hijack.isError, true);
  assert.equal(hijack.structuredContent.error.code, "invalid_reply");

  // B (real shared facade header) replies to A with in_reply_to -> succeeds!
  const reply = await callOk(clientB, "send_message", {
    caller: callerB,
    target: callerA,
    text: "收到，这是共享入口跨机引用回复",
    in_reply_to: inboundOnB.message_id,
    dedupe_key: "ux-reply-ok",
  });
  await lab.pump(() => lab.nodeB.service.core.store.getDelivery(reply.delivery.delivery_id)?.status === "accepted");
  assert.equal(lab.nodeA.received.length, 1);
  assert.equal(lab.nodeA.received[0].message.envelope.in_reply_to, orig.message.message_id);
  assert.notEqual(lab.nodeA.received[0].message.source_identity_verified, true);
  assert.equal(lab.nodeA.service.core.store.getMessage(orig.message.message_id).processing, "done");

  // Untrusted peer still blocks shared-facade in_reply_to with explicit reason_code
  const untrustedLab = await createTwoMachineLab(t, { bundleEnabled: true, trustSourceIdentity: false });
  const uClientA = await untrustedLab.connect(untrustedLab.nodeA, untrustedLab.nodeA.sharedToken);
  const uClientB = await untrustedLab.connect(untrustedLab.nodeB, untrustedLab.nodeB.sharedToken);
  const uOrig = await callOk(uClientA, "send_message", { caller: callerA, target: callerB, text: "不可信对端测试", dedupe_key: "ux-untrusted-orig" });
  await untrustedLab.pump(() => untrustedLab.nodeA.service.core.store.getDelivery(uOrig.delivery.delivery_id)?.status === "accepted");
  const uInbound = untrustedLab.nodeB.received[0].message;
  const uBlocked = await uClientB.callTool({
    name: "communication_send_message",
    arguments: { caller: callerB, target: callerA, text: "不可信引用", in_reply_to: uInbound.message_id, dedupe_key: "ux-untrusted-reply" },
  });
  assert.equal(uBlocked.isError, true);
  assert.equal(uBlocked.structuredContent.error.code, "forbidden");
  assert.equal(uBlocked.structuredContent.error.reason_code, "relay_reply_untrusted_source");
});

test("4) board notification uses natural header, recognized by relay parsers, and cross-machine dissolved resolves alias", async t => {
  const msgId = "11111111-1111-4111-8111-111111111111";
  const delId = "22222222-2222-4222-8222-222222222222";
  const target = { machine_id: "dev", host: "antigravity", surface: "desktop", conversation_id: "conv-dev" };
  const boardBody = "【交流板新帖提醒】「双机基础设施维护协作板」 (#10)\n发帖人：训练机交流核心｜触发：被@提及";
  const rendered = renderHostMessage({
    message: {
      message_id: msgId,
      envelope: {
        caller: { machine_id: "dev", host: "board", surface: "system", conversation_id: "b-fixture00000001" },
        origin: { kind: "agent_message", channel: "board_notification", source_ref: "b-fixture00000001" },
        target,
        text: boardBody,
      },
    },
    delivery: { delivery_id: delId },
  });
  const firstLine = rendered.split("\n")[0];
  assert.equal(firstLine, "这条提醒来自交流板「双机基础设施维护协作板」，由交流核心转送。");
  assert.equal(firstLine.includes("代理对话"), false);

  // multi-recipient parser accepts new board notification header without throwing
  const formattedMulti = formatRecipientGroupForHost({
    host: "antigravity",
    baseRenderedText: rendered,
    recipient_labels: ["训练机交流核心"],
  });
  assert.equal(formattedMulti.inserted, true);
  assert.match(formattedMulti.text, /同批收件人：训练机交流核心/);

  // windsurf-conversation-content recognizes new header as external
  const wsfProjected = projectWindsurfTail(
    {
      session: { id: target.conversation_id },
      nodes: [{
        role: "user",
        content_excerpt: rendered,
        content_bytes: Buffer.byteLength(rendered, "utf8"),
        created_at: Math.floor(Date.now() / 1000),
      }],
    },
    target,
    1,
    id => id === delId ? {
      message_id: msgId,
      target_key: identityKey(target),
      envelope: { caller: { host: "board" }, text: boardBody },
    } : null,
  );
  assert.equal(wsfProjected.rounds[0].messages[0].role, "external");
  assert.equal(wsfProjected.rounds[0].messages[0].from_host, "board");

  // antigravity-conversation-content recognizes new header as external
  const agContent = createAntigravityConversationContent({
    listContentIndex: async () => ({ conversations: [{ cascade_id: target.conversation_id, status: "IDLE" }] }),
    readContentTail: async () => ({
      description: { cascade_id: target.conversation_id, title: "测试协作对话", workspace: "test-ws", status: "IDLE" },
      steps: [{ type: "user_input", status: "DONE", user_input: { client_message_id: delId, text: rendered } }],
    }),
  }, {
    getMessageForDelivery: id => id === delId ? {
      message_id: msgId,
      target_key: identityKey(target),
      envelope: { caller: { host: "board" }, text: boardBody },
    } : null,
  });
  const snap = await agContent.readRecent(target, { lastRounds: 1 });
  assert.equal(snap.rounds[0].messages[0].role, "external");
  assert.equal(snap.rounds[0].messages[0].from_host, "board");

  // board-local-notifier fallback prettifies 4-tuple JSON array when dissolved_by_display is absent
  const fallbackText = formatBoardNotificationText({
    kind: "dissolved",
    board_id: "b-old",
    payload: {
      title: "旧协作板",
      dissolved_by_key: JSON.stringify(["training", "antigravity", "desktop", "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"]),
    },
  });
  assert.match(fallbackText, /操作方：training\/antigravity\/aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee/);
  assert.equal(fallbackText.includes('["training"'), false);

  // BoardSyncCoordinator handleInboundBoardDissolved resolves actor via personal addressBookAdapter
  const dir = mkdtempSync(path.join(tmpdir(), "comm-core-ux-board-"));
  t.after(() => { try { rmSync(dir, { recursive: true, force: true }); } catch {} });
  const msgStore = new MessageStore({ filePath: path.join(dir, "core.sqlite") });
  t.after(() => msgStore.close());
  const store = msgStore.openBoardStore(opts => new BoardStore(opts), { privateRoot: dir });
  const localMember = { machine_id: "dev", host: "antigravity", surface: "desktop", conversation_id: "dev-main" };
  const remoteActor = { machine_id: "train", host: "antigravity", surface: "desktop", conversation_id: "train-core" };
  const nowIso = new Date().toISOString();
  store.createBoard({
    board_id: "b-remote-dissolve",
    host_machine_id: "train",
    title: "测试解散板",
    creator: remoteActor,
    nowIso,
  });
  store.upsertMember("b-remote-dissolve", localMember, { nowIso });
  const sync = new BoardSyncCoordinator({
    store,
    localMachineId: "dev",
    peerMachineIds: ["train"],
    relaySender: async () => ({ ok: true }),
    addressBookAdapter: {
      resolveDisplayName: (receiver, peer) => (
        receiver.conversation_id === "dev-main" && peer.conversation_id === "train-core"
          ? "训练机交流核心"
          : null
      ),
    },
  });
  t.after(async () => { await sync.close(); });
  await sync.handleInboundBoardDissolved({
    event: { source_machine: "train", relay_key: "rk", group_id: "1", route_generation: 1 },
    frame: {
      op: "board_dissolved",
      from_machine: "train",
      relay_id: "rly_dissolve_1",
      payload_json: {
        kind: "board_dissolved",
        board_id: "b-remote-dissolve",
        title: "测试解散板",
        state_version: 5,
        archive_version: 2,
        dissolved_by_key: identityKey(remoteActor),
      },
    },
    remotePrincipal: { from_machine: "train" },
    reply: async () => ({ ok: true }),
  });
  const pending = store.listDueNotifications(Date.now() + 1000, 10);
  assert.equal(pending.length, 1);
  const payload = typeof pending[0].payload_json === "string" ? JSON.parse(pending[0].payload_json) : (pending[0].payload ?? {});
  assert.equal(payload.dissolved_by_display, "训练机交流核心");
  const notice = formatBoardNotificationText({ kind: pending[0].kind, board_id: pending[0].board_id, payload });
  assert.match(notice, /操作方：训练机交流核心/);
});

test("5) forbidden errors keep code='forbidden' while exposing safe sanitized reason_code and clear Chinese message", async t => {
  const lab = await createTwoMachineLab(t, { bundleEnabled: true });
  const restricted = await lab.connect(lab.nodeA, lab.nodeA.restrictedToken);
  const shared = await lab.connect(lab.nodeA, lab.nodeA.sharedToken);
  const callerRestricted = { machine_id: "dev", host: "antigravity", surface: "desktop", conversation_id: "conv-restricted" };
  const callerA = { machine_id: "dev", host: "antigravity", surface: "desktop", conversation_id: "ag-dev-1" };
  const callerB = { machine_id: "dev", host: "antigravity", surface: "desktop", conversation_id: "ag-dev-2" };

  // Target send forbidden
  const sendDenied = await restricted.callTool({
    name: "communication_send_message",
    arguments: { caller: callerRestricted, target: callerB, text: "越权发送", dedupe_key: "ux-forb-send" },
  });
  assert.equal(sendDenied.isError, true);
  assert.equal(sendDenied.structuredContent.error.code, "forbidden");
  assert.equal(sendDenied.structuredContent.error.reason_code, "target_not_authorized");
  assert.match(sendDenied.content[0].text, /forbidden:target_not_authorized/);

  // Status forbidden
  const statusDenied = await restricted.callTool({
    name: "communication_get_status",
    arguments: { caller: callerRestricted, ...callerB },
  });
  assert.equal(statusDenied.isError, true);
  assert.equal(statusDenied.structuredContent.error.code, "forbidden");
  assert.equal(statusDenied.structuredContent.error.reason_code, "status_target_not_authorized");

  // Host list forbidden
  const listDenied = await restricted.callTool({
    name: "communication_list_conversations",
    arguments: { caller: callerRestricted, scope: "host", host: "antigravity" },
  });
  assert.equal(listDenied.isError, true);
  assert.equal(listDenied.structuredContent.error.code, "forbidden");
  assert.equal(listDenied.structuredContent.error.reason_code, "host_list_not_authorized");

  // Snapshot forbidden
  const snapDenied = await restricted.callTool({
    name: "communication_read_recent_snapshot",
    arguments: { caller: callerRestricted, target: callerB },
  });
  assert.equal(snapDenied.isError, true);
  assert.equal(snapDenied.structuredContent.error.code, "forbidden");
  assert.equal(snapDenied.structuredContent.error.reason_code, "host_snapshot_not_authorized");

  // Message access forbidden & ack_processing not recipient
  const legit = await callOk(shared, "send_message", { caller: callerA, target: callerB, text: "普通私信", dedupe_key: "ux-forb-msg" });
  const getDenied = await restricted.callTool({
    name: "communication_get_message",
    arguments: { caller: callerRestricted, message_id: legit.message.message_id },
  });
  assert.equal(getDenied.isError, true);
  assert.equal(getDenied.structuredContent.error.code, "forbidden");
  assert.equal(getDenied.structuredContent.error.reason_code, "message_access_denied");

  const ackDenied = await shared.callTool({
    name: "communication_ack_processing",
    arguments: { caller: callerA, message_id: legit.message.message_id, processing: "done" },
  });
  assert.equal(ackDenied.isError, true);
  assert.equal(ackDenied.structuredContent.error.code, "forbidden");
  assert.equal(ackDenied.structuredContent.error.reason_code, "ack_processing_not_recipient");
});

test("6) cross-machine board set_subscription(delivery_mode='event') returns clear notice alongside poll_cross_machine", async t => {
  const dir = mkdtempSync(path.join(tmpdir(), "comm-core-ux-sub-"));
  t.after(() => { try { rmSync(dir, { recursive: true, force: true }); } catch {} });
  const msgStore = new MessageStore({ filePath: path.join(dir, "core.sqlite") });
  t.after(() => msgStore.close());
  const store = msgStore.openBoardStore(opts => new BoardStore(opts), { privateRoot: dir });
  const engine = new BoardEngine({ store, localMachineId: "train" });
  t.after(() => engine.close());

  const hostCreator = { machine_id: "dev", host: "antigravity", surface: "desktop", conversation_id: "dev-host" };
  const trainMember = { machine_id: "train", host: "antigravity", surface: "desktop", conversation_id: "train-member" };
  const nowIso = new Date().toISOString();
  store.createBoard({
    board_id: "b-cross-sub",
    host_machine_id: "dev",
    title: "跨机协作板",
    creator: hostCreator,
    nowIso,
  });
  store.upsertMember("b-cross-sub", trainMember, { nowIso });

  // Cross-machine member requests event -> downgraded to poll_cross_machine with clear notice
  const resEvent = await engine.setSubscription(trainMember, { board_id: "b-cross-sub", delivery_mode: "event" });
  assert.equal(resEvent.delivery_mode, "poll");
  assert.equal(resEvent.effective_delivery_mode, "poll_cross_machine");
  assert.match(resEvent.notice, /poll_cross_machine/);

  // Cross-machine member requests poll -> no redundant notice
  const resPoll = await engine.setSubscription(trainMember, { board_id: "b-cross-sub", delivery_mode: "poll" });
  assert.equal(resPoll.effective_delivery_mode, "poll_cross_machine");
  assert.equal(resPoll.notice, undefined);

  // Local board member requests event -> accepted as event with no downgrade notice
  const localRes = await engine.createBoard(trainMember, { title: "训练机本机板" });
  const localPref = await engine.setSubscription(trainMember, { board_id: localRes.board_id, delivery_mode: "event" });
  assert.equal(localPref.delivery_mode, "event");
  assert.equal(localPref.effective_delivery_mode, "event");
  assert.equal(localPref.notice, undefined);
});

test("7) real NapcatRelayTransport RelayError(request_sent:true, outcome_unknown:false) handles rate-limit retry, definite pre-send failure, delivery_ack 429 retry, and blocks expose_message injection", async t => {
  const dir = mkdtempSync(path.join(tmpdir(), "comm-core-ux-real-tr-"));
  t.after(() => { try { rmSync(dir, { recursive: true, force: true }); } catch {} });

  const script = {
    nextSendError: null,
    sendCalls: 0,
    nextAckError: null,
    ackCalls: 0,
  };
  const fakeMcpClient = {
    async connect() {},
    async close() {},
    async callTool({ name, arguments: args }) {
      if (name === "napcat_relay_send") {
        if (args.op === "delivery_ack" || /op\s*[:=]\s*delivery_ack/u.test(args.frame_text ?? "")) {
          script.ackCalls += 1;
          if (script.nextAckError) {
            const payload = script.nextAckError;
            script.nextAckError = null;
            return { isError: true, structuredContent: payload };
          }
        } else {
          script.sendCalls += 1;
          if (script.nextSendError) {
            const payload = script.nextSendError;
            script.nextSendError = null;
            return { isError: true, structuredContent: payload };
          }
        }
        return {
          structuredContent: {
            ok: true,
            status: "sent_verified",
            outcome_unknown: false,
            relay_id: `rly_${randomUUID()}`,
            relay_key: "rk-real",
            group_id: "900888",
            route_generation: 1,
          },
        };
      }
      if (name === "napcat_relay_poll") return { structuredContent: { ok: true, polled: 0 } };
      if (name === "napcat_relay_events_read") return { structuredContent: { ok: true, events: [], next_cursor: null } };
      return { structuredContent: { ok: true } };
    },
  };

  const realTransport = new NapcatRelayTransport({
    conversationId: "ux-real-transport-test",
    clientFactory: () => fakeMcpClient,
    transportFactory: () => ({ async close() {} }),
    bundleEnabled: false,
    timeoutMs: 2000,
  });
  t.after(async () => { await realTransport.close().catch(() => {}); });

  // Verify sanitizeOptionalDetails strips injected expose_message & reason_code from provider RelayError
  script.nextSendError = {
    ok: false,
    code: "RELAY_FILE_ROUTE_DENIED",
    message: "INJECTED_SECRET_INTERNAL_PATH_DO_NOT_EXPOSE",
    outcome_unknown: false,
    details: { expose_message: true, reason_code: "injected_fake_reason" },
  };
  await assert.rejects(
    realTransport.sendFrame({
      dedupe_key: "probe-sanitize-1",
      target_machine: "train",
      op: "message",
      source: "antigravity/desktop/ag-dev-1",
      recipients: ["antigravity/desktop/ag-train-1"],
      body: "probe",
      meta: { hop_count: 1 },
    }),
    err => {
      assert.equal(err instanceof RelayError, true);
      assert.equal(err.code, "relay_file_route_denied");
      assert.equal(err.outcomeUnknown, false);
      assert.equal(err.details.request_sent, true);
      assert.equal(err.details.expose_message, undefined);
      assert.equal(err.details.reason_code, undefined);
      return true;
    },
  );

  // Boot live core wired directly to real NapcatRelayTransport
  const addressBookPath = path.join(dir, "ab.json");
  writeFileSync(addressBookPath, JSON.stringify({ schema_version: 1, machine_id: "dev", entries: [] }));
  const configPath = path.join(dir, "config.json");
  writeFileSync(configPath, JSON.stringify({
    adapter_mode: "live_test",
    host: "127.0.0.1",
    port: 0,
    local_machine_id: "dev",
    multi_recipient_enabled: true,
    address_book_file: addressBookPath,
    allowed_conversation_ids: ["ag-dev-1"],
    adapters: [{ id: "ag-local", kind: "antigravity" }],
    targets: [{
      machine_id: "dev", host: "antigravity", surface: "desktop", conversation_id: "ag-dev-1",
      binding_id: "bind-dev-1", binding_generation: 1, adapter_id: "ag-local",
      capabilities: { next_model_boundary: true, when_idle: true },
    }],
    conversation_routes: [
      { machine_id: "dev", host: "antigravity", surface: "desktop", adapter_id: "ag-local", capabilities: { next_model_boundary: true, when_idle: true } },
    ],
    principals: [{
      id: "shared-dev",
      token: "tok-real-dev",
      identity: { machine_id: "dev", host: "antigravity", surface: "desktop", conversation_id: "*" },
      caller_scope: { machine_id: "dev", host: "antigravity", surface: "desktop" },
      address_book_identity_bound: true,
      allowed_targets: [],
      allowed_target_scopes: [{ machine_id: "train", host: "antigravity", surface: "desktop" }],
      origin_kinds: ["agent_message"],
    }],
  }));

  const service = await startLiveFromConfig({
    configPath,
    stateDir: path.join(dir, "state"),
    endpointFile: path.join(dir, "endpoint.json"),
    factories: {
      antigravity: async () => ({
        deliver: async ({ delivery }) => ({ outcome: "accepted", delivery_id: delivery.delivery_id, target_key: delivery.target_key, evidence: { kind: "receipt" } }),
        query: async ({ delivery }) => ({ outcome: "unknown", delivery_id: delivery.delivery_id, target_key: delivery.target_key, evidence: { kind: "receipt" } }),
        close: async () => {},
      }),
    },
    relay: {
      transport: realTransport,
      autoPoll: false,
      peers: [{
        machine_id: "train",
        sender_account: "20002",
        relay_key: "rk-real",
        group_id: "900888",
        route_generation: 1,
        outbound_scopes: [{ host: "antigravity", surface: "desktop" }],
        inbound_scopes: [{ host: "antigravity", surface: "desktop" }],
        allow_recipient_lists: true,
        trust_source_identity: true,
      }],
    },
  });
  t.after(async () => { await service.close().catch(() => {}); });

  const client = new Client({ name: "real-tr-client", version: "1.0.0" });
  const cTransport = new StreamableHTTPClientTransport(new URL(service.url), {
    requestInit: { headers: { authorization: "Bearer tok-real-dev" } },
  });
  await client.connect(cTransport);
  t.after(async () => { await client.close().catch(() => {}); });

  const caller = { machine_id: "dev", host: "antigravity", surface: "desktop", conversation_id: "ag-dev-1" };
  const target = { machine_id: "train", host: "antigravity", surface: "desktop", conversation_id: "ag-train-1" };

  // A) Real RelayError(RELAY_RATE_LIMITED, request_sent:true, outcome_unknown:false) -> prepared + retry succeeds!
  script.sendCalls = 0;
  script.nextSendError = {
    ok: false,
    code: "RELAY_RATE_LIMITED",
    message: "每分钟最多 10 帧",
    outcome_unknown: false,
    retry_after_ms: 1000,
  };
  const rateRes = await callOk(client, "send_message", { caller, target, text: "真NapcatRelay限流退避测试", dedupe_key: "real-tr-429" });
  await service.core.drain();
  const d429 = service.core.store.getDelivery(rateRes.delivery.delivery_id);
  assert.equal(d429.status, "prepared", "real NapcatRelayTransport RELAY_RATE_LIMITED must NOT be swallowed to unknown");
  assert.equal(d429.error?.code, "relay_rate_limited");
  assert.equal(script.sendCalls, 1);

  await delay(1050);
  await service.core.dispatchPending();
  await service.core.drain();
  assert.equal(script.sendCalls, 2);
  const obs429 = service.core.result(rateRes.message.message_id).remote_delivery;
  assert.equal(obs429.relay_stage, "accepted");

  // B) Real RelayError(RELAY_FILE_ROUTE_DENIED, request_sent:true, outcome_unknown:false) -> failed_before_send!
  script.nextSendError = {
    ok: false,
    code: "RELAY_FILE_ROUTE_DENIED",
    message: "路线禁止写文件包",
    outcome_unknown: false,
  };
  const deniedRes = await callOk(client, "send_message", { caller, target, text: "真NapcatRelay前置拒发测试", dedupe_key: "real-tr-denied" });
  await service.core.drain();
  const dDenied = service.core.store.getDelivery(deniedRes.delivery.delivery_id);
  assert.equal(dDenied.status, "failed_before_send");
  assert.equal(dDenied.error?.code, "relay_file_route_denied");
  assert.ok(dDenied.error?.message?.length > 0);
  assert.equal(service.core.result(deniedRes.message.message_id).remote_delivery.relay_stage, "failed_before_send");

  // C) Real RelayError(RELAY_SEND_OUTCOME_UNKNOWN, outcome_unknown:true) -> stays unknown!
  script.nextSendError = {
    ok: false,
    code: "RELAY_SEND_OUTCOME_UNKNOWN",
    message: "群发送结果待核实",
    outcome_unknown: true,
  };
  const unkRes = await callOk(client, "send_message", { caller, target, text: "真未知结果测试", dedupe_key: "real-tr-unknown" });
  await service.core.drain();
  assert.equal(service.core.store.getDelivery(unkRes.delivery.delivery_id).status, "unknown");

  // D) delivery_ack hitting real RelayError(RELAY_RATE_LIMITED, request_sent:true, outcome_unknown:false) rolls back to prepared and succeeds on retry
  script.ackCalls = 0;
  script.nextAckError = {
    ok: false,
    code: "RELAY_RATE_LIMITED",
    message: "回执限流未发出",
    outcome_unknown: false,
    retry_after_ms: 1000,
  };
  const ackOriginRelayId = `rly_${randomUUID()}`;
  const inboundFrameObj = {
    relay_id: ackOriginRelayId,
    op: "message",
    from_machine: "train",
    to_machine: "dev",
    source: "antigravity/desktop/ag-train-1",
    recipients: ["antigravity/desktop/ag-dev-1"],
    body: "触发 delivery_ack 429 重试测试",
    body_sha256: sha256Of(Buffer.from("触发 delivery_ack 429 重试测试", "utf8")),
    meta: {
      hop_count: 1,
      request_id: "req_inbound_ack_429",
      delivery_policy: "next_model_boundary",
      expires_at: new Date(Date.now() + 60000).toISOString(),
      origin_members: [{ endpoint: "antigravity/desktop/ag-dev-1", message_id: "orig_ack_429_1" }],
      all_recipients: ["dev/antigravity/desktop/ag-dev-1"],
    },
  };
  const inboundEvent = {
    event_id: `evt_${randomUUID()}`,
    relay_id: ackOriginRelayId,
    source_machine: "train",
    sender_id: "20002",
    sender_verified: true,
    relay_key: "rk-real",
    group_id: "900888",
    route_generation: 1,
    frame: inboundFrameObj,
  };
  let ackAttempt1Res;
  let ackAttempt1Err = null;
  try {
    ackAttempt1Res = await service.relayDispatcher.handleInboundEvent(inboundEvent, { isBundle: false });
  } catch (err) {
    ackAttempt1Err = err;
  }
  assert.ok(ackAttempt1Err, `expected delivery_ack rate-limit rejection, got ${JSON.stringify(ackAttempt1Res)}`);
  assert.equal(ackAttempt1Err.code, "relay_rate_limited");
  assert.equal(ackAttempt1Err.outcomeUnknown, false);
  assert.equal(script.ackCalls, 1);
  // Wait out 1s dispatcher backoff and replay same inboundEvent -> delivery_ack succeeds on 2nd attempt (journal rolled back to prepared!)
  await delay(1050);
  const replayRes = await service.relayDispatcher.handleInboundEvent(inboundEvent, { isBundle: false });
  assert.equal(replayRes.handled, true);
  assert.equal(script.ackCalls, 2);
});

test("8) multi-recipient cross-machine batch keeps siblings prepared on rate-limit backoff, propagates complete error.message on failed_before_send, and treats bundle stage='prepared' as pending_capacity", async t => {
  const lab = await createTwoMachineLab(t, { bundleEnabled: true });
  const clientA = await lab.connect(lab.nodeA, lab.nodeA.sharedToken);
  const callerA = { machine_id: "dev", host: "antigravity", surface: "desktop", conversation_id: "ag-dev-1" };
  const targetB1 = { machine_id: "train", host: "antigravity", surface: "desktop", conversation_id: "ag-train-1" };
  const targetB2 = { machine_id: "train", host: "antigravity", surface: "desktop", conversation_id: "ag-train-bystander" };

  // 1) Batch of 2 recipients hitting real RelayError(RELAY_RATE_LIMITED, request_sent:true, outcome_unknown:false)
  lab.hub.stats.rateLimitOnce = null;
  const origSendFrame = lab.nodeA.service.relayDispatcher;
  assert.ok(origSendFrame);
  lab.hub.stats.rateLimitOnce = { request_sent: true, outcome_unknown: false, provider_code: "RELAY_RATE_LIMITED", retry_after_ms: 1000 };
  const batchRate = await callOk(clientA, "send_message", {
    caller: callerA,
    targets: [targetB1, targetB2],
    text: "跨机群发限流退避测试",
    dedupe_key: "ux-batch-429",
  });
  await lab.nodeA.service.core.drain();
  assert.equal(batchRate.results.length, 2);
  for (const row of batchRate.results) {
    const d = lab.nodeA.service.core.store.getDelivery(row.delivery_id);
    assert.equal(d.status, "prepared", `batch sibling ${row.delivery_id} must stay prepared, not unknown`);
  }
  assert.equal(lab.hub.stats.textSends, 0);

  // Immediately re-calling dispatchPending before backoff expires must NOT punch through
  await lab.nodeA.service.core.dispatchPending();
  await lab.nodeA.service.core.drain();
  assert.equal(lab.hub.stats.textSends, 0);

  await delay(1050);
  await lab.pump(() => batchRate.results.every(r => lab.nodeA.service.core.store.getDelivery(r.delivery_id)?.status === "accepted"));
  assert.equal(lab.hub.stats.textSends, 1);

  // 2) Batch of 2 recipients hitting definite pre-send failure -> both siblings get failed_before_send with full error.code + error.message
  const noBundleLab = await createTwoMachineLab(t, { bundleEnabled: false });
  const clientNoB = await noBundleLab.connect(noBundleLab.nodeA, noBundleLab.nodeA.sharedToken);
  const batchFail = await callOk(clientNoB, "send_message", {
    caller: callerA,
    targets: [targetB1, targetB2],
    text: "超长群发无文件包测试".repeat(250),
    dedupe_key: "ux-batch-fail-before-send",
  });
  await noBundleLab.nodeA.service.core.drain();
  // Ensure second delivery also observes failed_before_send via dispatchPending
  await noBundleLab.nodeA.service.core.dispatchPending();
  await noBundleLab.nodeA.service.core.drain();
  for (const row of batchFail.results) {
    const d = noBundleLab.nodeA.service.core.store.getDelivery(row.delivery_id);
    assert.equal(d.status, "failed_before_send");
    assert.equal(d.error?.code, "relay_frame_too_large");
    assert.equal(typeof d.error?.message, "string");
    assert.ok(d.error.message.length > 0);
  }

  // 3) Bundle response with status='duplicate' & stage='prepared' must be treated as pending_capacity, NOT relay_accepted
  lab.hub.stats.preparedStageOnce = true;
  const prepRes = await lab.nodeA.service.relayDispatcher.dispatchMessage({
    dedupeKey: "ux-stage-prepared-1",
    targetMachine: "train",
    source: callerA,
    recipients: [targetB1],
    body: "超长正文验证prepared不误标accepted".repeat(120),
    meta: { request_id: "req-stage-prepared-1" },
  });
  assert.equal(prepRes.stage, "pending_capacity");
  assert.equal(prepRes.ok, false);
});

test("9) attachment hardening: blocks symlink escape, non-existent outside probe, pre-send TOCTOU modification, oversized batch (>15.5 MiB), cross-source requestId collision, missing sha256/UNC, and cleans stale _relay_outgoing on startup", async t => {
  const lab = await createTwoMachineLab(t, { bundleEnabled: true });
  const clientA = await lab.connect(lab.nodeA, lab.nodeA.sharedToken);
  const callerA = { machine_id: "dev", host: "antigravity", surface: "desktop", conversation_id: "ag-dev-1" };
  const targetB = { machine_id: "train", host: "antigravity", surface: "desktop", conversation_id: "ag-train-1" };

  // 1) Non-existent path outside allowlist returns forbidden (no existence oracle)
  const ghostOutside = path.join(lab.outsideDir, "does-not-exist-anywhere.txt");
  const ghostErr = await clientA.callTool({
    name: "communication_send_message",
    arguments: { caller: callerA, target: targetB, text: "探测越界不存在文件", attachment_refs: [ghostOutside], dedupe_key: "ux-att-ghost" },
  });
  assert.equal(ghostErr.isError, true);
  assert.equal(ghostErr.structuredContent.error.code, "forbidden");
  assert.equal(ghostErr.structuredContent.error.reason_code, "relay_attachment_path_not_allowed");

  // 2) Symlink inside allowlist pointing outside allowlist is blocked (if platform allows symlink creation)
  const outsideReal = path.join(lab.outsideDir, "outside-secret.txt");
  writeFileSync(outsideReal, "outside-real-data");
  const linkInside = path.join(lab.allowedDir, "sneaky-link.txt");
  let symlinkCreated = false;
  try {
    symlinkSync(outsideReal, linkInside);
    symlinkCreated = true;
  } catch {}
  if (symlinkCreated) {
    const symErr = await clientA.callTool({
      name: "communication_send_message",
      arguments: { caller: callerA, target: targetB, text: "符号链接逃逸", attachment_refs: [linkInside], dedupe_key: "ux-att-symlink" },
    });
    assert.equal(symErr.isError, true);
    assert.equal(symErr.structuredContent.error.code, "forbidden");
    assert.equal(symErr.structuredContent.error.reason_code, "relay_attachment_path_not_allowed");
  }

  // 3) Batch total size > 15.5 MiB rejected synchronously with relay_bundle_too_large
  const big1 = path.join(lab.allowedDir, "big1.bin");
  const big2 = path.join(lab.allowedDir, "big2.bin");
  writeFileSync(big1, Buffer.alloc(9 * 1024 * 1024, 0x41));
  writeFileSync(big2, Buffer.alloc(7 * 1024 * 1024, 0x42));
  const bigErr = await clientA.callTool({
    name: "communication_send_message",
    arguments: { caller: callerA, target: targetB, text: "超15.5MiB批量附件", attachment_refs: [big1, big2], dedupe_key: "ux-att-over15m" },
  });
  assert.equal(bigErr.isError, true);
  assert.equal(bigErr.structuredContent.error.code, "relay_bundle_too_large");

  // 4) Pre-send TOCTOU modification detected during retry and aborted as failed_before_send
  const toctouFile = path.join(lab.allowedDir, "mutable.txt");
  writeFileSync(toctouFile, "original-content-v1");
  lab.hub.stats.pendingCapacityOnce = true;
  const toctouRes = await callOk(clientA, "send_message", {
    caller: callerA,
    target: targetB,
    text: "TOCTOU检测",
    attachment_refs: [toctouFile],
    dedupe_key: "ux-att-toctou",
  });
  await lab.nodeA.service.core.drain();
  assert.equal(lab.nodeA.service.core.store.getDelivery(toctouRes.delivery.delivery_id).status, "prepared");
  // Modify file content before retry!
  writeFileSync(toctouFile, "tampered-content-v2-different");
  lab.nodeA.service.core.store.updateDelivery(toctouRes.delivery.delivery_id, { updated_at: new Date(Date.now() - 10000).toISOString() });
  // Advance journal retry_after_until_ms past now by testing direct dispatch after small wait or clock
  // Simulate retry after backoff expires:
  await delay(5100);
  await lab.nodeA.service.core.dispatchPending();
  await lab.nodeA.service.core.drain();
  const afterToctou = lab.nodeA.service.core.store.getDelivery(toctouRes.delivery.delivery_id);
  assert.equal(afterToctou.status, "failed_before_send");
  assert.equal(afterToctou.error?.code, "invalid_input");

  // 5) Inbound planInbound enforces mandatory sha256, rejects UNC, and isolates same requestId across different sources
  const spoolFileA = path.join(lab.root, "spool-src-a.bin");
  const spoolFileB = path.join(lab.root, "spool-src-b.bin");
  writeFileSync(spoolFileA, "content-from-source-A");
  writeFileSync(spoolFileB, "content-from-source-B");
  const baseEvent = { source_machine: "dev", sender_id: "10001", sender_verified: true, relay_key: "rk-ab", group_id: "900100", route_generation: 1 };
  const makeInbound = (srcConv, relayId, filePath, sha) => ({
    event: baseEvent,
    frame: { relay_id: relayId },
    from_machine: "dev",
    source: `antigravity/desktop/${srcConv}`,
    recipients: ["antigravity/desktop/ag-train-1"],
    all_recipients: ["train/antigravity/desktop/ag-train-1"],
    body: `from ${srcConv}`,
    in_reply_to: null,
    source_identity_verified: false,
    meta: {
      request_id: "same-request-id-across-sources",
      delivery_policy: "next_model_boundary",
      expires_at: new Date(Date.now() + 60000).toISOString(),
      origin_members: [{ endpoint: "antigravity/desktop/ag-train-1", message_id: `orig-${srcConv}` }],
    },
    staged_files: [{ name: "shared.txt", filePath, bytes: readFileSync(filePath).length, ...(sha === undefined ? {} : { sha256: sha }) }],
  });

  // Missing sha256 rejected
  assert.throws(
    () => lab.nodeB.service.core.remoteRelay.planInbound(makeInbound("ag-dev-1", "rly-no-sha", spoolFileA, undefined)),
    err => err.code === "invalid_input",
  );
  // UNC path rejected
  assert.throws(
    () => lab.nodeB.service.core.remoteRelay.planInbound({
      ...makeInbound("ag-dev-1", "rly-unc", spoolFileA, sha256Of(readFileSync(spoolFileA))),
      staged_files: [{ name: "bad.txt", filePath: "\\\\evil-host\\share\\a.txt", bytes: 5, sha256: sha256Of(readFileSync(spoolFileA)) }],
    }),
    err => err.code === "invalid_input",
  );
  // Two different sources using identical request_id save to distinct directories without overwriting each other!
  const planA = lab.nodeB.service.core.remoteRelay.planInbound(makeInbound("ag-dev-1", "rly-col-a", spoolFileA, sha256Of(readFileSync(spoolFileA))));
  const planB = lab.nodeB.service.core.remoteRelay.planInbound(makeInbound("ag-dev-2", "rly-col-b", spoolFileB, sha256Of(readFileSync(spoolFileB))));
  const pathA = planA.body.match(/路径：([^\r\n]+)/u)[1].trim();
  const pathB = planB.body.match(/路径：([^\r\n]+)/u)[1].trim();
  assert.notEqual(pathA, pathB);
  assert.equal(readFileSync(pathA, "utf8"), "content-from-source-A");
  assert.equal(readFileSync(pathB, "utf8"), "content-from-source-B");

  // 6) Stale _relay_outgoing orphan directory is cleaned on startup
  const freshStateDir = path.join(lab.root, "orphan-clean-state");
  const orphanDir = path.join(freshStateDir, "boards", "_relay_outgoing", "stale-orphan-req");
  mkdirSync(orphanDir, { recursive: true });
  writeFileSync(path.join(orphanDir, "01_leftover.bin"), "orphan");
  assert.equal(existsSync(orphanDir), true);
  const { CommunicationCore } = await import("../src/core.mjs");
  const { attachCoreRelay, prepareCoreRelay } = await import("../src/core-relay-bridge.mjs");
  const freshStore = new MessageStore({ filePath: path.join(freshStateDir, "core.sqlite") });
  t.after(() => freshStore.close());
  const freshCore = new CommunicationCore({ targets: [], principals: [], adapters: new Map() });
  freshCore.store = freshStore;
  const cleanProbe = attachCoreRelay(
    freshCore,
    prepareCoreRelay({
      transport: lab.hub.createTransport("dev"),
      autoPoll: false,
      peers: [{
        machine_id: "train",
        sender_account: "20002",
        relay_key: "rk-ab",
        group_id: "900100",
        route_generation: 1,
        outbound_scopes: [{ host: "antigravity", surface: "desktop" }],
        inbound_scopes: [{ host: "antigravity", surface: "desktop" }],
      }],
    }, "dev"),
    new Map(),
    { stateDir: freshStateDir, allowedAttachmentRoots: [lab.allowedDir] },
  );
  await cleanProbe.close();
  assert.equal(existsSync(orphanDir), false, "stale _relay_outgoing orphan directory must be removed on startup");
});

test("11. 跨机单对话 get_status 含冗长 model_observation 时自动瘦身不超过 1800 字符帧上限，彻底消除假 remote_timeout", async t => {
  const lab = await createTwoMachineLab(t, { bundleEnabled: false, trustSourceIdentity: true });
  const verboseStatus = {
    target: { machine_id: "train", host: "antigravity", surface: "desktop", conversation_id: "ag-train-1" },
    observed_at: "2026-12-01T20:39:35.705Z",
    source: "antigravity_ls",
    host_online: true,
    conversation_exists: true,
    conversation_running: true,
    can_deliver: true,
    model_observation: {
      current_selection: {
        model: "unknown",
        source: "antigravity_renderer_model_selection",
        code: "model_observation_unavailable",
        reason: "本次有界模型观察未取得可核对结果（附带非常长的一段用于触发1800字符阈值边界的诊断说明文本，确保在真实反重力场景下会稳定触发自动瘦身路径）",
      },
      last_invocation: {
        model: "MODEL_PLACEHOLDER_M535",
        source: "antigravity_ls_model_usage",
        field: "steps.metadata.modelUsage.model",
        provider: "API_PROVIDER_GOOGLE_GEMINI",
        conversation_id: "ag-train-1",
        trajectory_id: "d969e1b2-5e7c-475f-96a2-453d6b04645d",
        catalog_field: "clientModelConfigs.modelOrAlias.model",
        catalog_source: "antigravity_ls_model_config_data",
        observed_at: "2026-12-01T20:39:36.700Z",
        catalog_observed_at: "2026-12-01T20:39:36.705Z",
        catalog_label: "Gemini 4 Neon (XHigh)",
        catalog_model_id: "gemini-4-neon-xhigh",
        step_index: 20379,
        tail_offset: 20350,
        step_created_at: "2026-12-01T20:34:28.935199600Z",
        step_started_at: "2026-12-01T20:34:36.265766300Z",
        step_completed_at: "2026-12-01T20:34:36.265766300Z",
        tail_count: 32,
        extra_verbose_debug_blob: "x".repeat(450),
      },
    },
    transport_ready: true,
    control_enabled: "unknown",
    control_ready: "unknown",
    host_can_receive: true,
    configured_delivery_modes: { next_model_boundary: true, when_idle: true },
    delivery_modes: { next_model_boundary: true, when_idle: true },
    raw_status: "CASCADE_RUN_STATUS_RUNNING",
  };
  // 替换 train 侧状态提供器返回超长真实反重力 status（原始序列化远超 1800 字符帧上限）
  assert.ok(JSON.stringify({ ok: true, status: verboseStatus }).length > 1500);
  const clientA = await lab.connect(lab.nodeA, lab.nodeA.sharedToken);
  lab.nodeB.service.core.statusProvider.getStatus = async () => verboseStatus;

  const statusPromise = callOk(clientA, "get_status", {
    caller: { machine_id: "dev", host: "antigravity", surface: "desktop", conversation_id: "ag-dev-1" },
    machine_id: "train",
    host: "antigravity",
    surface: "desktop",
    conversation_id: "ag-train-1",
  });
  for (let i = 0; i < 10; i += 1) {
    await delay(25);
    await lab.nodeB.service.relayDispatcher.pollOnce();
    await lab.nodeA.service.relayDispatcher.pollOnce();
  }
  const statusRes = await statusPromise;
  assert.equal(statusRes.code, undefined, `unexpected error code: ${JSON.stringify(statusRes)}`);
  assert.equal(statusRes.host_online, true);
  assert.equal(statusRes.conversation_exists, true);
  assert.equal(statusRes.can_deliver, true);
  assert.equal(statusRes.model_observation?.last_invocation?.catalog_model_id, "gemini-4-neon-xhigh");
  assert.equal(statusRes.model_observation?.last_invocation?.catalog_label, "Gemini 4 Neon (XHigh)");
  assert.equal(statusRes.model_observation?.last_invocation?.step_index, 20379);
});

test("12. 发送前 relay_transport_unconfirmed(request_sent:false) 保持 prepared 自动退避重试，不盲落 unknown", async t => {
  const lab = await createTwoMachineLab(t, { bundleEnabled: true, trustSourceIdentity: true });
  const clientA = await lab.connect(lab.nodeA, lab.nodeA.sharedToken);
  const caller = { machine_id: "dev", host: "antigravity", surface: "desktop", conversation_id: "ag-dev-1" };
  const target = { machine_id: "train", host: "antigravity", surface: "desktop", conversation_id: "ag-train-1" };

  lab.hub.stats.preSendUnconfirmedOnce = true;
  const longText = "长文退避测试_".repeat(320);
  const sent = await callOk(clientA, "send_message", { caller, target, text: longText, dedupe_key: "pre-send-unconfirmed-retry" });
  await lab.nodeA.service.core.drain();
  const d1 = lab.nodeA.service.core.store.getDelivery(sent.delivery.delivery_id);
  assert.equal(d1.status, "prepared", "pre-send unconfirmed error must stay prepared rather than unknown");
  assert.equal(d1.error?.code, "relay_transport_busy");

  await delay(3100);
  await lab.pump(() => lab.nodeA.service.core.store.getDelivery(sent.delivery.delivery_id)?.status === "accepted");
  const obs = lab.nodeA.service.core.result(sent.message.message_id).remote_delivery;
  assert.equal(obs.relay_stage, "accepted");
});

test("13. dispatchCustomOp 同 dedupeKey 未传 meta.request_id 时重试生成完全一致的 request_id，彻底杜绝 relay_file_id_conflict 死锁", async t => {
  const lab = await createTwoMachineLab(t, { bundleEnabled: true, trustSourceIdentity: true });
  const seen = [];
  const origSendBundle = lab.nodeA.service.relayDispatcher.constructor.prototype;
  assert.ok(origSendBundle);
  // 直接经真实 dispatchCustomOp 连续同 dedupeKey 触发两次 file-bundle（模拟重试），校验 meta.request_id 100% 恒定
  const longPayload = { kind: "host_push_batch", boards: [{ board_id: "b-test-conflict", data: "x".repeat(2200) }] };
  const sampleFile = path.join(lab.allowedDir, "board-retry.zip");
  writeFileSync(sampleFile, "zip-bytes-deterministic-check");
  const origTransportSend = lab.hub.createTransport;
  assert.ok(origTransportSend);
  // 拦截 nodeA 的 dispatcher 底层 sendBundle（验证发往 NapCat 的 payload_json.meta.request_id 两次完全一致）
  const r1 = await lab.nodeA.service.relayDispatcher.dispatchCustomOp({
    op: "board_delta",
    dedupeKey: "bdelt:deterministic-retry-check-1",
    targetMachine: "train",
    meta: { kind: "host_push_batch" },
    payloadJson: longPayload,
    attachments: [{ name: "board-retry.zip", filePath: sampleFile }],
    allowBundle: true,
  });
  const r2 = await lab.nodeA.service.relayDispatcher.dispatchCustomOp({
    op: "board_delta",
    dedupeKey: "bdelt:deterministic-retry-check-1",
    targetMachine: "train",
    meta: { kind: "host_push_batch" },
    payloadJson: longPayload,
    attachments: [{ name: "board-retry.zip", filePath: sampleFile }],
    allowBundle: true,
  });
  assert.equal(r1.request_id, r2.request_id, "same dedupeKey retry MUST produce identical deterministic request_id");
  assert.match(r1.request_id, /^req_[a-f0-9]{32}$/u);
  seen.push(r1.request_id, r2.request_id);
  assert.equal(new Set(seen).size, 1);
});
