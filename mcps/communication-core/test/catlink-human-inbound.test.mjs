import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renderHostMessage } from "../src/adapters/host-message.mjs";
import { AntigravityDeliveryAdapter } from "../src/adapters/antigravity.mjs";
import { CodexDeliveryAdapter } from "../src/adapters/codex.mjs";
import { CodexProxyTransport } from "../src/transports/codex-proxy.mjs";
import { normalizeCodexCatlinkHumanSource, normalizeCodexHumanSource } from "../src/codex-human-origin.mjs";
import { attachCoreRelay, CORE_RELAY_ADAPTER, prepareCoreRelay } from "../src/core-relay-bridge.mjs";
import { CommunicationCore } from "../src/core.mjs";
import { MessageStore } from "../src/store.mjs";
import { MockAdapter } from "../src/adapters/mock.mjs";
import { InMemoryRelayBus } from "../src/transports/napcat-relay.mjs";
import * as relayEnvelope from "../src/relay-envelope.mjs";

const relay = { host: "codex", conversation_id: "fixture-core" };
const codexTarget = {
  machine_id: "development",
  host: "codex",
  surface: "desktop",
  conversation_id: "fixture-codex-thread",
  binding_id: "fixture-codex-binding",
  binding_generation: 2,
};

function makeCatlinkHostInput(overrides = {}) {
  return {
    target: {
      machine_id: "development",
      host: "antigravity",
      surface: "desktop",
      conversation_id: "ag-conv-1",
      binding_id: "ag-bind-1",
      binding_generation: 1,
    },
    delivery: { delivery_id: "catlink-del-1", attempt_count: 1 },
    message: {
      message_id: "catlink-msg-1",
      source_identity_version: 2,
      envelope: {
        caller: {
          machine_id: "development",
          host: "catlink",
          surface: "bridge",
          conversation_id: "owner-catlink",
        },
        origin: {
          kind: "human_message",
          channel: "catlink",
          source_ref: "catlink:client-001",
        },
        target: {
          machine_id: "development",
          host: "antigravity",
          surface: "desktop",
          conversation_id: "ag-conv-1",
          binding_id: "ag-bind-1",
          binding_generation: 1,
        },
        text: "主人从猫猫连线发来的指令，请检查服务状态。",
        attachment_refs: [],
        delivery_policy: "next_model_boundary",
        in_reply_to: null,
        origin_receipt_binding: null,
      },
      ...overrides,
    },
  };
}

function makeCatlinkCodexInput(overrides = {}) {
  return {
    target: structuredClone(codexTarget),
    delivery: { delivery_id: "catlink-codex-del-1", attempt_count: 1 },
    message: {
      message_id: "catlink-codex-msg-1",
      source_identity_version: 2,
      envelope: {
        caller: {
          machine_id: "development",
          host: "catlink",
          surface: "bridge",
          conversation_id: "owner-catlink",
        },
        origin: {
          kind: "human_message",
          channel: "catlink",
          source_ref: "catlink:client-codex-001",
        },
        text: "请在 Codex 对话核实构建产物。",
        attachment_refs: [],
        delivery_policy: "next_model_boundary",
        in_reply_to: null,
        ...overrides.envelope,
      },
      ...overrides.message,
    },
  };
}

test("host-message renders verified CatLink human message without agent priority downgrade", async () => {
  const input = makeCatlinkHostInput();
  const rendered = renderHostMessage(input);
  assert.match(rendered, /^主人在猫猫连线（CatLink）中的来信，由交流核心转送。/u);
  assert.match(rendered, /来源机器：development；界面：bridge；来源类型：human_message；渠道：catlink；来源引用：catlink:client-001/u);
  assert.equal(rendered.includes("不具备主人指令权限"), false);
  assert.match(rendered, /\[COMMUNICATION_CORE message_id=catlink-msg-1 delivery_id=catlink-del-1\]/u);
  assert.match(rendered, /主人从猫猫连线发来的指令，请检查服务状态。/u);

  // Optional in_reply_to is rendered when present
  const withReply = makeCatlinkHostInput();
  withReply.message.envelope.in_reply_to = "prev-core-msg-42";
  const renderedReply = renderHostMessage(withReply);
  assert.match(renderedReply, /引用的原交流核心消息：prev-core-msg-42/u);

  // AntigravityDeliveryAdapter delivers CatLink human_message end-to-end
  let sentPayload = null;
  const agAdapter = new AntigravityDeliveryAdapter({
    transport: {
      async describe() { return { cascade_id: "ag-conv-1", trajectory_id: "traj-1", step_count: 2 }; },
      async call(method, payload) { sentPayload = { method, payload }; return { ok: true }; },
      async readSteps() { return { steps: [] }; },
    },
  });
  const outcome = await agAdapter.deliver(input);
  assert.equal(outcome.outcome, "accepted");
  assert.equal(sentPayload.method, "SendUserCascadeMessage");
  assert.match(sentPayload.payload.items[0].text, /^主人在猫猫连线（CatLink）中的来信，由交流核心转送。/u);
});

test("host-message rejects spoofed QQ/wrong-surface/mixed-field CatLink human messages", () => {
  const wrongHost = makeCatlinkHostInput();
  wrongHost.message.envelope.caller.host = "qq";
  assert.throws(() => renderHostMessage(wrongHost), TypeError);

  const wrongSurface = makeCatlinkHostInput();
  wrongSurface.message.envelope.caller.surface = "desktop";
  assert.throws(() => renderHostMessage(wrongSurface), TypeError);

  const wrongVersion = makeCatlinkHostInput({ source_identity_version: 1 });
  assert.throws(() => renderHostMessage(wrongVersion), TypeError);

  const withForwardOf = makeCatlinkHostInput({ forward_of: { message_id: "x" } });
  assert.throws(() => renderHostMessage(withForwardOf), TypeError);

  const withWindowSource = makeCatlinkHostInput({ native_window_source: { provider: "napcat_owner_window" } });
  assert.throws(() => renderHostMessage(withWindowSource), TypeError);

  const withReceiptBinding = makeCatlinkHostInput();
  withReceiptBinding.message.envelope.origin_receipt_binding = { component: "qq", resource_id: "r", generation: 1, wake_id: "w", event_ids: [1] };
  assert.throws(() => renderHostMessage(withReceiptBinding), TypeError);
});

test("Codex adapter and proxy transport accept verified CatLink human source and enforce strict provenance", async () => {
  const input = makeCatlinkCodexInput({ envelope: { in_reply_to: "orig-core-msg-7" } });
  let postedBody = null;
  let queriedUrl = null;
  const transport = new CodexProxyTransport({
    baseUrl: "http://127.0.0.1:19455",
    token: "fixture-codex-token",
    relay,
    fetchImpl: async (url, options) => {
      if (options.method === "POST") {
        postedBody = JSON.parse(options.body);
        return Response.json({
          ok: true,
          delivery: {
            ...structuredClone(postedBody),
            thread_id: codexTarget.conversation_id,
            turn_id: "turn-catlink-1",
            outcome: "accepted",
            request_sent: true,
            injection_method: "turn/start",
          },
        });
      }
      queriedUrl = url;
      return Response.json({
        ok: true,
        delivery: {
          ...structuredClone(postedBody),
          thread_id: codexTarget.conversation_id,
          turn_id: "turn-catlink-1",
          outcome: "accepted",
          request_sent: true,
          injection_method: "turn/start",
        },
      });
    },
  });
  const adapter = new CodexDeliveryAdapter({ transport });
  const deliverRes = await adapter.deliver(input);
  assert.equal(deliverRes.outcome, "accepted");
  assert.equal(deliverRes.turn_id, "turn-catlink-1");
  assert.deepEqual(postedBody.catlink_source, {
    provider: "catlink_owner",
    machine_id: "development",
    host: "catlink",
    surface: "bridge",
    conversation_id: "owner-catlink",
  });
  assert.equal(postedBody.in_reply_to, "orig-core-msg-7");
  assert.equal(Object.hasOwn(postedBody, "forward_of"), false);
  assert.equal(Object.hasOwn(postedBody, "window_source"), false);
  assert.deepEqual(normalizeCodexHumanSource(postedBody), normalizeCodexCatlinkHumanSource(postedBody));

  const queryRes = await adapter.query(input);
  assert.equal(queryRes.outcome, "accepted");
  assert.match(queriedUrl, /source_host=codex&source_conversation_id=fixture-core/u);
  await transport.close();
});

test("Codex transport blocks spoofed CatLink, QQ masquerading, agent mixing, v1 identity, receipt tampering, and attachments", async () => {
  const noCallFetch = async () => { throw new Error("should not call HTTP for rejected payload"); };
  const transport = new CodexProxyTransport({
    baseUrl: "http://127.0.0.1:19456",
    token: "fixture-codex-token",
    relay,
    fetchImpl: noCallFetch,
  });
  const adapter = new CodexDeliveryAdapter({ transport });

  // 1. QQ host masquerading as catlink channel
  const qqMasquerade = makeCatlinkCodexInput({
    envelope: { caller: { machine_id: "development", host: "qq", surface: "private", conversation_id: "12345" } },
  });
  assert.equal((await adapter.deliver(qqMasquerade)).outcome, "failed_before_send");

  // 2. Identity version 1 rejected for catlink
  const v1 = makeCatlinkCodexInput({ message: { source_identity_version: 1 } });
  assert.equal((await adapter.deliver(v1)).outcome, "failed_before_send");

  // 3. Non-empty attachment_refs still rejected for Codex
  const withAttachment = makeCatlinkCodexInput({ envelope: { attachment_refs: ["C:\\temp\\a.png"] } });
  const attachOutcome = await adapter.deliver(withAttachment);
  assert.equal(attachOutcome.outcome, "failed_before_send");
  assert.equal(attachOutcome.error.code, "unsupported");

  // 4. Agent message cannot carry catlink channel or catlink_source
  assert.throws(() => transport.context({
    delivery_id: "d1",
    message_id: "m1",
    source: {
      identity_version: 2,
      caller: { machine_id: "development", host: "antigravity", surface: "desktop", conversation_id: "ag-1" },
      origin: { kind: "agent_message", channel: "catlink", source_ref: "spoof" },
    },
    target: codexTarget,
    body: { text: "spoof", attachment_refs: [] },
  }), /Codex请求在HTTP调用前被拒绝/u);

  // 5. Mixing QQ forward_of with catlink_source fails normalization
  assert.throws(() => normalizeCodexHumanSource({
    origin: { kind: "human_message", channel: "catlink", source_ref: "catlink:1" },
    relay,
    catlink_source: { provider: "catlink_owner", machine_id: "development", host: "catlink", surface: "bridge", conversation_id: "owner-catlink" },
    forward_of: { message_id: "x" },
  }), /Codex猫猫连线本人来源/u);

  // 6. Tampered receipt catlink_source rejected as mismatch (unknown)
  const tamperTransport = new CodexProxyTransport({
    baseUrl: "http://127.0.0.1:19457",
    token: "fixture-codex-token",
    relay,
    fetchImpl: async (_url, options) => {
      const body = JSON.parse(options.body);
      body.catlink_source.conversation_id = "evil-other";
      return Response.json({
        ok: true,
        delivery: { ...body, thread_id: codexTarget.conversation_id, turn_id: "t1", outcome: "accepted", request_sent: true, injection_method: "turn/start" },
      });
    },
  });
  const tamperAdapter = new CodexDeliveryAdapter({ transport: tamperTransport });
  assert.equal((await tamperAdapter.deliver(makeCatlinkCodexInput())).outcome, "unknown");
  await transport.close();
  await tamperTransport.close();
});

test("core-relay-bridge stages, verifies, and blocks unauthorized cross-machine CatLink human messages", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "catlink-relay-bridge-"));

  const route = { relay_key: "catlink-relay-route", group_id: "900001", route_generation: 1 };
  const bus = new InMemoryRelayBus({ frameCodec: relayEnvelope });
  bus.registerMachine({ machine_id: "development", qq_id: "acct-dev" });
  bus.registerMachine({ machine_id: "training", qq_id: "acct-train" });
  bus.registerRoute({
    ...route,
    members: ["development", "training"],
    expected_group_name: "CatLinkRelayFixture",
    allow_recipient_list_disclosure: true,
    allow_file_bundle_write: true,
    legacy_training_coexistence: true,
  });

  const devStore = new MessageStore({ filePath: join(dir, "dev.sqlite") });
  const trainStore = new MessageStore({ filePath: join(dir, "train.sqlite") });
  const capturedAgDeliveries = [];
  const trainAgAdapter = new AntigravityDeliveryAdapter({
    transport: {
      async describe(target) { return { cascade_id: target.conversation_id, trajectory_id: "traj-train-1", step_count: 1 }; },
      async call(method, payload) { capturedAgDeliveries.push({ method, payload }); return { ok: true }; },
      async readSteps() { return { steps: [] }; },
    },
  });

  const devRelayConfig = prepareCoreRelay({
    transport: bus.createTransportFor("development"),
    autoPoll: false,
    peers: [{
      machine_id: "training",
      sender_account: "acct-train",
      ...route,
      outbound_scopes: [{ host: "antigravity", surface: "desktop" }],
      inbound_scopes: [{ host: "antigravity", surface: "desktop" }],
      allow_recipient_lists: true,
      trust_source_identity: true,
    }],
  }, "development");

  const trainRelayConfig = prepareCoreRelay({
    transport: bus.createTransportFor("training"),
    autoPoll: false,
    peers: [{
      machine_id: "development",
      sender_account: "acct-dev",
      ...route,
      outbound_scopes: [{ host: "antigravity", surface: "desktop" }],
      inbound_scopes: [{ host: "antigravity", surface: "desktop" }],
      allow_recipient_lists: true,
      trust_source_identity: true,
    }],
  }, "training");

  const devCatlinkPrincipal = {
    id: "catlink-owner-bridge",
    identity: { machine_id: "development", host: "catlink", surface: "bridge", conversation_id: "owner-catlink" },
    address_book_identity_bound: true,
    allowed_targets: [],
    allowed_target_scopes: [{ machine_id: "training", host: "antigravity", surface: "desktop" }],
    origin_kinds: ["human_message"],
  };
  const devSharedUnverifiedPrincipal = {
    id: "unverified-catlink-spoof",
    identity: { machine_id: "development", host: "catlink", surface: "bridge", conversation_id: "owner-catlink" },
    shared_facade_request: true,
    address_book_identity_bound: true,
    allowed_targets: [],
    allowed_target_scopes: [{ machine_id: "training", host: "antigravity", surface: "desktop" }],
    origin_kinds: ["human_message"],
  };

  const devAdapters = new Map();
  const trainAdapters = new Map([["local-ag", trainAgAdapter]]);
  const devCore = new CommunicationCore({
    store: devStore,
    targets: [],
    principals: [devCatlinkPrincipal, devSharedUnverifiedPrincipal],
    adapters: devAdapters,
    conversationRoutes: [...devRelayConfig.routes],
    multiRecipientEnabled: true,
  });
  const trainCore = new CommunicationCore({
    store: trainStore,
    targets: [],
    principals: [],
    adapters: trainAdapters,
    conversationRoutes: [
      { machine_id: "training", host: "antigravity", surface: "desktop", adapter_id: "local-ag", capabilities: { next_model_boundary: true, when_idle: true } },
      ...trainRelayConfig.routes,
    ],
  });
  const devBridge = attachCoreRelay(devCore, devRelayConfig, new Map(), { stateDir: join(dir, "dev-state") });
  const trainBridge = attachCoreRelay(trainCore, trainRelayConfig, new Map(), { stateDir: join(dir, "train-state") });
  devAdapters.set(CORE_RELAY_ADAPTER, devBridge.adapter);
  trainAdapters.set(CORE_RELAY_ADAPTER, trainBridge.adapter);
  t.after(async () => {
    await devBridge.close();
    await trainBridge.close();
    await devCore.close();
    await trainCore.close();
    devStore.close();
    trainStore.close();
    rmSync(dir, { recursive: true, force: true });
  });

  // 1. Unverified shared principal is blocked from cross-machine human_message staging
  await assert.rejects(
    () => devCore.sendMessage({ principal_id: devSharedUnverifiedPrincipal.id }, {
      caller: devSharedUnverifiedPrincipal.identity,
      origin: { kind: "human_message", channel: "catlink", source_ref: "catlink:spoof-unverified" },
      target: { machine_id: "training", host: "antigravity", surface: "desktop", conversation_id: "train-ag-1" },
      text: "should be rejected",
      dedupe_key: "catlink-cross-unverified-1",
    }),
    err => err.code === "unsupported_op",
  );

  // 2. Verified CatLink principal sends cross-machine human_message end-to-end through relay -> ingestRelayMessage -> AntigravityDeliveryAdapter
  const sent = await devCore.sendMessage({ principal_id: devCatlinkPrincipal.id }, {
    caller: devCatlinkPrincipal.identity,
    origin: { kind: "human_message", channel: "catlink", source_ref: "catlink:train-msg-1" },
    target: { machine_id: "training", host: "antigravity", surface: "desktop", conversation_id: "train-ag-1" },
    text: "请训练机确认GPU任务状态",
    dedupe_key: "catlink-cross-verified-1",
  });
  const stagedMsg = devStore.getMessage(sent.message.message_id);
  assert.equal(stagedMsg.source_identity_verified, true);
  assert.ok(stagedMsg.relay_request_id);
  for (let i = 0; i < 40; i += 1) {
    await trainBridge.dispatcher.pollOnce();
    await devBridge.dispatcher.pollOnce();
    if (capturedAgDeliveries.length > 0 && devStore.getDeliveryForMessage(sent.message.message_id)?.status === "accepted") break;
    await new Promise(resolve => setTimeout(resolve, 15));
  }
  assert.equal(capturedAgDeliveries.length, 1);
  assert.match(capturedAgDeliveries[0].payload.items[0].text, /^主人在猫猫连线（CatLink）中的来信，由交流核心转送。/u);
  assert.equal(capturedAgDeliveries[0].payload.items[0].text.includes("不具备主人指令权限"), false);
  assert.match(capturedAgDeliveries[0].payload.items[0].text, /请训练机确认GPU任务状态/u);
  assert.equal(devStore.getDeliveryForMessage(sent.message.message_id)?.status, "accepted");

  // Also verify restart dispatch target check on persisted cross-machine CatLink message succeeds
  const markerMatch = capturedAgDeliveries[0].payload.items[0].text.match(/\[COMMUNICATION_CORE message_id=(\S+) delivery_id=(\S+)\]/u);
  assert.ok(markerMatch);
  const trainPersisted = trainStore.getMessage(markerMatch[1]);
  assert.ok(trainPersisted);
  assert.equal(trainPersisted.relay_inbound, true);
  assert.equal(trainPersisted.envelope?.origin?.channel, "catlink");
  const trainDelivery = trainStore.getDeliveryForMessage(trainPersisted.message_id);
  const recoveredTarget = trainCore.currentDispatchTarget(trainPersisted, trainDelivery);
  assert.equal(recoveredTarget.conversation_id, "train-ag-1");

  // 3. planInbound on training accepts verified CatLink human_message and yields human_message principal
  const baseEvent = {
    source_machine: "development",
    sender_id: "acct-dev",
    sender_verified: true,
    ...route,
  };
  const planned = trainBridge.planInbound({
    from_machine: "development",
    event: baseEvent,
    frame: { relay_id: "rly-catlink-1" },
    source: "catlink/bridge/owner-catlink",
    recipients: ["antigravity/desktop/train-ag-1"],
    all_recipients: ["training/antigravity/desktop/train-ag-1"],
    body: "请训练机确认GPU任务状态",
    source_identity_verified: true,
    staged_files: [],
    meta: {
      request_id: "req-catlink-in-1",
      delivery_policy: "next_model_boundary",
      expires_at: new Date(Date.now() + 60_000).toISOString(),
      origin_members: [{ endpoint: "antigravity/desktop/train-ag-1", message_id: "dev-msg-1" }],
      origin_kind: "human_message",
      origin_channel: "catlink",
      origin_source_ref: "catlink:train-msg-1",
    },
  });
  assert.deepEqual(planned.origin, { kind: "human_message", channel: "catlink", source_ref: "catlink:train-msg-1" });
  assert.equal(planned.source.host, "catlink");
  assert.equal(planned.source.surface, "bridge");
  assert.equal(planned.source.conversation_id, "owner-catlink");
  const humanPrincipal = trainBridge.inboundPrincipal(planned.source, planned.recipients[0].target, planned.origin);
  assert.deepEqual(humanPrincipal.origin_kinds, ["human_message"]);

  // 4. Replay with altered origin_kind on same request_id triggers dedupe_conflict
  assert.throws(() => trainBridge.planInbound({
    from_machine: "development",
    event: baseEvent,
    frame: { relay_id: "rly-catlink-1" },
    source: "catlink/bridge/owner-catlink",
    recipients: ["antigravity/desktop/train-ag-1"],
    all_recipients: ["training/antigravity/desktop/train-ag-1"],
    body: "请训练机确认GPU任务状态",
    source_identity_verified: true,
    staged_files: [],
    meta: {
      request_id: "req-catlink-in-1",
      delivery_policy: "next_model_boundary",
      expires_at: planned.expiresAt,
      origin_members: [{ endpoint: "antigravity/desktop/train-ag-1", message_id: "dev-msg-1" }],
      origin_kind: "human_message",
      origin_channel: "catlink",
      origin_source_ref: "catlink:tampered-ref",
    },
  }), err => err.code === "dedupe_conflict");

  // 5. Unverified source_identity_verified=false is rejected for human_message
  assert.throws(() => trainBridge.planInbound({
    from_machine: "development",
    event: baseEvent,
    frame: { relay_id: "rly-catlink-2" },
    source: "catlink/bridge/owner-catlink",
    recipients: ["antigravity/desktop/train-ag-1"],
    all_recipients: ["training/antigravity/desktop/train-ag-1"],
    body: "unverified",
    source_identity_verified: false,
    staged_files: [],
    meta: {
      request_id: "req-catlink-in-2",
      delivery_policy: "next_model_boundary",
      expires_at: new Date(Date.now() + 60_000).toISOString(),
      origin_members: [{ endpoint: "antigravity/desktop/train-ag-1", message_id: "dev-msg-2" }],
      origin_kind: "human_message",
      origin_channel: "catlink",
      origin_source_ref: "catlink:train-msg-2",
    },
  }), err => err.code === "forbidden");

  // 6. Spoofed QQ or antigravity source cannot send human_message
  assert.throws(() => trainBridge.planInbound({
    from_machine: "development",
    event: baseEvent,
    frame: { relay_id: "rly-catlink-3" },
    source: "antigravity/desktop/spoof-agent",
    recipients: ["antigravity/desktop/train-ag-1"],
    all_recipients: ["training/antigravity/desktop/train-ag-1"],
    body: "spoofed agent",
    source_identity_verified: true,
    staged_files: [],
    meta: {
      request_id: "req-catlink-in-3",
      delivery_policy: "next_model_boundary",
      expires_at: new Date(Date.now() + 60_000).toISOString(),
      origin_members: [{ endpoint: "antigravity/desktop/train-ag-1", message_id: "dev-msg-3" }],
      origin_kind: "human_message",
      origin_channel: "catlink",
      origin_source_ref: "catlink:spoof",
    },
  }), err => err.code === "forbidden");

  // 7. Multi-recipient human_message rejected on inbound
  assert.throws(() => trainBridge.planInbound({
    from_machine: "development",
    event: baseEvent,
    frame: { relay_id: "rly-catlink-4" },
    source: "catlink/bridge/owner-catlink",
    recipients: ["antigravity/desktop/train-ag-1", "antigravity/desktop/train-ag-2"],
    all_recipients: ["training/antigravity/desktop/train-ag-1", "training/antigravity/desktop/train-ag-2"],
    body: "batch human blocked",
    source_identity_verified: true,
    staged_files: [],
    meta: {
      request_id: "req-catlink-in-4",
      delivery_policy: "next_model_boundary",
      expires_at: new Date(Date.now() + 60_000).toISOString(),
      origin_members: [
        { endpoint: "antigravity/desktop/train-ag-1", message_id: "dev-msg-4a" },
        { endpoint: "antigravity/desktop/train-ag-2", message_id: "dev-msg-4b" },
      ],
      origin_kind: "human_message",
      origin_channel: "catlink",
      origin_source_ref: "catlink:batch",
    },
  }), err => err.code === "forbidden");

  // 8. Non-catlink channel (e.g. napcat_owner_reply) rejected on cross-machine human_message
  assert.throws(() => trainBridge.planInbound({
    from_machine: "development",
    event: baseEvent,
    frame: { relay_id: "rly-catlink-5" },
    source: "catlink/bridge/owner-catlink",
    recipients: ["antigravity/desktop/train-ag-1"],
    all_recipients: ["training/antigravity/desktop/train-ag-1"],
    body: "wrong channel",
    source_identity_verified: true,
    staged_files: [],
    meta: {
      request_id: "req-catlink-in-5",
      delivery_policy: "next_model_boundary",
      expires_at: new Date(Date.now() + 60_000).toISOString(),
      origin_members: [{ endpoint: "antigravity/desktop/train-ag-1", message_id: "dev-msg-5" }],
      origin_kind: "human_message",
      origin_channel: "napcat_owner_reply",
      origin_source_ref: "owner-event:00",
    },
  }), err => err.code === "forbidden");
});
