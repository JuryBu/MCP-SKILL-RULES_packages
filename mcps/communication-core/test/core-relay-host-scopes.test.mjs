import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { startLiveFromConfig } from "../src/live-runtime.mjs";
import { MockAdapter } from "../src/adapters/mock.mjs";
import { InMemoryRelayBus } from "../src/transports/napcat-relay.mjs";
import * as relayEnvelope from "../src/relay-envelope.mjs";
import { prepareCoreRelay } from "../src/core-relay-bridge.mjs";

const machineA = "development";
const machineB = "training";
const agScope = { host: "antigravity", surface: "desktop" };
const wsfScope = { host: "windsurf", surface: "desktop" };
const webScope = { host: "antigravity", surface: "web" };
const route = { relay_key: "relay-host-scope", group_id: "relay-group-host-scope", route_generation: 1 };
const callAs = (host, conversation_id, surface = "desktop") => ({ host, surface, conversation_id });

async function ok(client, tool, args) {
  const result = await client.callTool({ name: `communication_${tool}`, arguments: args });
  assert.notEqual(result.isError, true, JSON.stringify(result.structuredContent));
  return result.structuredContent;
}

async function pump(source, target, condition) {
  for (let iteration = 0; iteration < 50; iteration++) {
    await target.relayDispatcher.pollOnce();
    await source.relayDispatcher.pollOnce();
    if (condition()) return;
    await delay(10);
  }
  assert.fail("隔离跨机原回执未到");
}

async function hostScopeLab(context, {
  peerAOverride = {},
  peerBOverride = {},
  extraOutboundOnA = [],
  extraLocalRoutesOnB = [],
} = {}) {
  const directory = await mkdtemp(join(tmpdir(), "core-relay-host-scopes-"));
  const resources = new Set();
  context.after(async () => {
    const cleanup = await Promise.allSettled([...resources].reverse().map(async resource => resource.close()));
    if (cleanup.some(result => result.status === "rejected")) throw new Error("隔离服务未结束");
    assert.equal(dirname(resolve(directory)), resolve(tmpdir()));
    await rm(directory, { recursive: true, force: true });
  });

  const bus = new InMemoryRelayBus({ frameCodec: relayEnvelope });
  bus.registerMachine({ machine_id: machineA, qq_id: "acct-dev" });
  bus.registerMachine({ machine_id: machineB, qq_id: "acct-train" });
  bus.registerRoute({
    ...route,
    members: [machineA, machineB],
    expected_group_name: "HostScopeFixture",
    allow_recipient_list_disclosure: false,
    allow_file_bundle_write: false,
    legacy_training_coexistence: true,
  });

  const tamper = { senderId: null, groupId: null, routeGeneration: null, sourceMachine: null };

  async function startNode(machineId, peerConfig, { extraOutbound = [], extraLocalRoutes = [] } = {}) {
    const name = machineId === machineA ? "dev" : "train";
    const remoteMachine = peerConfig.machine_id;
    const configPath = join(directory, `${name}.json`);
    const addressBook = join(directory, `${name}-contacts.json`);
    await writeFile(addressBook, JSON.stringify({ schema_version: 1, machine_id: machineId, entries: [] }), "utf8");

    const localRoutes = [
      { machine_id: machineId, ...agScope, adapter_id: "local-ag", capabilities: { next_model_boundary: true, when_idle: true } },
      ...extraLocalRoutes.map(scope => ({
        machine_id: machineId,
        ...scope,
        adapter_id: scope.host === "windsurf" ? "local-wsf" : "local-ag",
        capabilities: { next_model_boundary: true, when_idle: true },
      })),
    ];
    const adapters = [{ id: "local-ag", kind: "antigravity" }];
    if (extraLocalRoutes.some(scope => scope.host === "windsurf")) {
      adapters.push({ id: "local-wsf", kind: "windsurf_acp" });
    }

    const remoteScopes = [
      { machine_id: remoteMachine, ...agScope },
      ...extraOutbound.map(scope => ({ machine_id: remoteMachine, ...scope })),
    ];
    const anchorCid = `anchor-${name}`;

    await writeFile(configPath, JSON.stringify({
      adapter_mode: "live_test",
      port: 0,
      local_machine_id: machineId,
      multi_recipient_enabled: false,
      address_book_file: addressBook,
      allowed_conversation_ids: [anchorCid],
      adapters,
      targets: [{
        machine_id: machineId,
        ...agScope,
        conversation_id: anchorCid,
        binding_id: `binding-${anchorCid}`,
        binding_generation: 1,
        adapter_id: "local-ag",
        capabilities: { next_model_boundary: true, when_idle: true },
      }],
      conversation_routes: localRoutes,
      principals: [{
        id: `shared-${name}-ag`,
        token: `token-${name}-ag`,
        identity: { machine_id: machineId, ...agScope, conversation_id: "*" },
        caller_scope: { machine_id: machineId, ...agScope },
        allowed_targets: [],
        allowed_target_scopes: [{ machine_id: machineId, ...agScope }, ...remoteScopes],
        origin_kinds: ["agent_message"],
      }],
    }), "utf8");

    const transport = bus.createTransportFor(machineId, { bundleEnabled: false });
    const rawReadEvents = transport.readEvents.bind(transport);
    transport.readEvents = async (...args) => {
      const page = await rawReadEvents(...args);
      if (machineId !== machineB || (!tamper.senderId && !tamper.groupId && !tamper.routeGeneration && !tamper.sourceMachine)) {
        return page;
      }
      return {
        ...page,
        events: page.events.map(event => ({
          ...event,
          ...(tamper.senderId ? { sender_id: tamper.senderId } : {}),
          ...(tamper.groupId ? { group_id: tamper.groupId } : {}),
          ...(tamper.routeGeneration ? { route_generation: tamper.routeGeneration } : {}),
          ...(tamper.sourceMachine ? { source_machine: tamper.sourceMachine } : {}),
        })),
      };
    };

    const agAdapter = new MockAdapter();
    const wsfAdapter = new MockAdapter();
    const stateDir = join(directory, `${name}-state`);
    const service = await startLiveFromConfig({
      configPath,
      stateDir,
      factories: {
        antigravity: () => ({
          adapter: agAdapter,
          statusReader: {
            source: "fixture-ag-status",
            configured_delivery_modes: { next_model_boundary: true, when_idle: true },
            async getHostStatus() { return { host_online: true, host_can_receive: true, transport_ready: true }; },
            async describeConversation(address) {
              return { conversation_exists: true, conversation_running: false, can_deliver: true, raw_status: `live:${address.conversation_id}` };
            },
          },
        }),
        windsurf_acp: () => ({
          adapter: wsfAdapter,
          statusReader: {
            source: "fixture-wsf-status",
            configured_delivery_modes: { next_model_boundary: true, when_idle: true },
            async getHostStatus() { return { host_online: true, host_can_receive: true, transport_ready: true }; },
            async describeConversation() { return { conversation_exists: true, conversation_running: false, can_deliver: true }; },
          },
        }),
      },
      relay: { transport, peers: [peerConfig], autoPoll: false },
    });
    resources.add(service);
    return {
      ...service,
      agAdapter,
      wsfAdapter,
      async connectShared() {
        const client = new Client({ name: `client-${name}`, version: "1.0.0" });
        resources.add(client);
        await client.connect(new StreamableHTTPClientTransport(new URL(service.url), {
          requestInit: { headers: { Authorization: `Bearer token-${name}-ag`, "X-Communication-Core-Shared-Facade": "1" } },
        }));
        return client;
      },
    };
  }

  const peerA = {
    ...route,
    machine_id: machineB,
    sender_account: "acct-train",
    outbound_scopes: [agScope, ...extraOutboundOnA],
    inbound_targets: [],
    inbound_scopes: [agScope],
    status_targets: [],
    status_hosts: [agScope],
    allow_recipient_lists: false,
    trust_source_identity: false,
    ...peerAOverride,
  };
  const peerB = {
    ...route,
    machine_id: machineA,
    sender_account: "acct-dev",
    outbound_scopes: [agScope],
    inbound_targets: [],
    inbound_scopes: [agScope],
    status_targets: [],
    status_hosts: [agScope],
    allow_recipient_lists: false,
    trust_source_identity: false,
    ...peerBOverride,
  };

  const dev = await startNode(machineA, peerA, { extraOutbound: extraOutboundOnA });
  const train = await startNode(machineB, peerB, { extraLocalRoutes: extraLocalRoutesOnB });
  return { dev, train, tamper };
}

test("inbound_scopes and status_hosts allow two fresh unconfigured Antigravity CIDs bidirectionally with dynamic local routes", async context => {
  const { dev, train } = await hostScopeLab(context);
  const devClient = await dev.connectShared();
  const trainClient = await train.connectShared();

  const devCid1 = "11111111-2222-4333-8444-555555555551";
  const devCid2 = "11111111-2222-4333-8444-555555555552";
  const trainCid1 = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeee1";
  const trainCid2 = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeee2";

  // 1. Development sends to two brand-new Antigravity CIDs on training (inbound_targets is empty)
  const sent1 = await ok(devClient, "send_message", {
    caller: callAs("antigravity", devCid1),
    target: { machine_id: machineB, host: "antigravity", surface: "desktop", conversation_id: trainCid1 },
    text: "给训练机新反重力对话1的跨机消息",
    dedupe_key: "host-scope-dev-to-train-1",
  });
  const sent2 = await ok(devClient, "send_message", {
    caller: callAs("antigravity", devCid2),
    target: { machine_id: machineB, host: "antigravity", surface: "desktop", conversation_id: trainCid2 },
    text: "给训练机新反重力对话2的跨机消息",
    dedupe_key: "host-scope-dev-to-train-2",
  });

  await pump(dev, train, () =>
    dev.core.store.getDelivery(sent1.delivery.delivery_id)?.status === "accepted" &&
    dev.core.store.getDelivery(sent2.delivery.delivery_id)?.status === "accepted"
  );
  assert.equal(train.agAdapter.calls.length, 2);

  // Verify dynamic local routing created concrete local bindings and each recipient can ack done
  const receivedMsgs = train.agAdapter.calls.map(call => train.core.store.getMessage(call.message_id));
  const msg1 = receivedMsgs.find(m => m.envelope.target.conversation_id === trainCid1);
  const msg2 = receivedMsgs.find(m => m.envelope.target.conversation_id === trainCid2);
  assert.ok(msg1 && msg2);
  assert.equal(msg1.envelope.caller.conversation_id, devCid1);
  assert.equal(msg2.envelope.caller.conversation_id, devCid2);

  await ok(trainClient, "ack_processing", { caller: callAs("antigravity", trainCid1), message_id: msg1.message_id, processing: "done" });
  await ok(trainClient, "ack_processing", { caller: callAs("antigravity", trainCid2), message_id: msg2.message_id, processing: "done" });
  await pump(dev, train, () =>
    dev.core.store.getMessage(sent1.message.message_id)?.processing === "done" &&
    dev.core.store.getMessage(sent2.message.message_id)?.processing === "done"
  );

  // 2. Training replies back from fresh CIDs to two fresh development Antigravity CIDs
  const back1 = await ok(trainClient, "send_message", {
    caller: callAs("antigravity", trainCid1),
    target: { machine_id: machineA, host: "antigravity", surface: "desktop", conversation_id: devCid1 },
    text: "训练机新对话1回发开发机",
    dedupe_key: "host-scope-train-to-dev-1",
  });
  const back2 = await ok(trainClient, "send_message", {
    caller: callAs("antigravity", trainCid2),
    target: { machine_id: machineA, host: "antigravity", surface: "desktop", conversation_id: devCid2 },
    text: "训练机新对话2回发开发机",
    dedupe_key: "host-scope-train-to-dev-2",
  });
  await pump(train, dev, () =>
    train.core.store.getDelivery(back1.delivery.delivery_id)?.status === "accepted" &&
    train.core.store.getDelivery(back2.delivery.delivery_id)?.status === "accepted"
  );
  assert.equal(dev.agAdapter.calls.length, 2);

  // 3. Cross-machine status queries work for both fresh CIDs and host scope via status_hosts
  const remoteCall = async (src, dst, fn) => {
    let done = false;
    const req = fn().finally(() => { done = true; });
    req.catch(() => {});
    await pump(src, dst, () => done);
    return req;
  };
  const st1 = await remoteCall(dev, train, () => ok(devClient, "get_status", {
    caller: callAs("antigravity", devCid1),
    machine_id: machineB, host: "antigravity", surface: "desktop", conversation_id: trainCid1,
  }));
  const st2 = await remoteCall(dev, train, () => ok(devClient, "get_status", {
    caller: callAs("antigravity", devCid1),
    machine_id: machineB, host: "antigravity", surface: "desktop", conversation_id: trainCid2,
  }));
  const stHost = await remoteCall(dev, train, () => ok(devClient, "get_status", {
    caller: callAs("antigravity", devCid1),
    machine_id: machineB, host: "antigravity", surface: "desktop",
  }));
  assert.equal(st1.source, "remote_core_relay");
  assert.equal(st1.host_online, true);
  assert.equal(st1.conversation_exists, true);
  assert.equal(st1.can_deliver, true);
  assert.equal(st2.conversation_exists, true);
  assert.equal(stHost.host_online, true);

  // 4. Directory, snapshot, and cross-machine attachments remain closed
  const dirDenied = await devClient.callTool({
    name: "communication_list_conversations",
    arguments: { caller: callAs("antigravity", devCid1), machine_id: machineB, host: "antigravity", surface: "desktop", scope: "host" },
  });
  assert.equal(dirDenied.isError, true);
  const snapDenied = await devClient.callTool({
    name: "communication_read_recent_snapshot",
    arguments: { caller: callAs("antigravity", devCid1), target: { machine_id: machineB, host: "antigravity", surface: "desktop", conversation_id: trainCid1 } },
  });
  assert.equal(snapDenied.isError, true);
});

test("denies unauthorized host, wrong surface, wrong machine/account/group/generation, and wildcard CID while keeping authorized scope working", async context => {
  const { dev, train, tamper } = await hostScopeLab(context, {
    extraOutboundOnA: [wsfScope, webScope],
    extraLocalRoutesOnB: [wsfScope, webScope],
  });
  const devClient = await dev.connectShared();
  const devCid = "11111111-2222-4333-8444-555555555559";

  // 1. Unauthorized host (windsurf/desktop) rejected for message and status
  const deniedHost = await ok(devClient, "send_message", {
    caller: callAs("antigravity", devCid),
    target: { machine_id: machineB, host: "windsurf", surface: "desktop", conversation_id: "stranger-wsf-1" },
    text: "未授权宿主消息",
    dedupe_key: "deny-host-wsf",
  });
  await pump(dev, train, () => dev.core.result(deniedHost.message.message_id).remote_delivery.target_core === "rejected");
  assert.equal(dev.core.result(deniedHost.message.message_id).remote_delivery.code, "forbidden");
  assert.equal(train.wsfAdapter.calls.length, 0);

  // 2. Wrong surface (antigravity/web) rejected for message and status
  const deniedSurface = await ok(devClient, "send_message", {
    caller: callAs("antigravity", devCid),
    target: { machine_id: machineB, host: "antigravity", surface: "web", conversation_id: "stranger-web-1" },
    text: "未授权界面消息",
    dedupe_key: "deny-surface-web",
  });
  await pump(dev, train, () => dev.core.result(deniedSurface.message.message_id).remote_delivery.target_core === "rejected");
  assert.equal(dev.core.result(deniedSurface.message.message_id).remote_delivery.code, "forbidden");
  assert.equal(train.agAdapter.calls.length, 0);

  const remoteCall = async fn => {
    let done = false;
    const req = fn().finally(() => { done = true; });
    req.catch(() => {});
    await pump(dev, train, () => done);
    return req;
  };
  const statusDeniedHost = await remoteCall(() => ok(devClient, "get_status", {
    caller: callAs("antigravity", devCid),
    machine_id: machineB, host: "windsurf", surface: "desktop", conversation_id: "stranger-wsf-1",
  }));
  assert.equal(statusDeniedHost.code, "forbidden");
  const statusDeniedSurface = await remoteCall(() => ok(devClient, "get_status", {
    caller: callAs("antigravity", devCid),
    machine_id: machineB, host: "antigravity", surface: "web", conversation_id: "stranger-web-1",
  }));
  assert.equal(statusDeniedSurface.code, "forbidden");

  // 3. Wildcard CID rejected
  const wildcard = await devClient.callTool({
    name: "communication_send_message",
    arguments: {
      caller: callAs("antigravity", devCid),
      target: { machine_id: machineB, host: "antigravity", surface: "desktop", conversation_id: "*" },
      text: "通配符禁止",
      dedupe_key: "deny-wildcard",
    },
  });
  assert.equal(wildcard.isError, true);

  // 4. Tampered sender account, group, generation, and source machine are dropped at verifiedEvent
  for (const [label, patch] of [
    ["wrong-account", { senderId: "rogue-acct" }],
    ["wrong-group", { groupId: "rogue-group" }],
    ["wrong-gen", { routeGeneration: 99 }],
    ["wrong-machine", { sourceMachine: "rogue-machine" }],
  ]) {
    Object.assign(tamper, { senderId: null, groupId: null, routeGeneration: null, sourceMachine: null }, patch);
    const bad = await ok(devClient, "send_message", {
      caller: callAs("antigravity", devCid),
      target: { machine_id: machineB, host: "antigravity", surface: "desktop", conversation_id: `dropped-${label}` },
      text: `应被丢弃:${label}`,
      dedupe_key: `tamper-${label}`,
    });
    await train.relayDispatcher.pollOnce();
    await dev.relayDispatcher.pollOnce();
    assert.equal(train.agAdapter.calls.length, 0);
    assert.notEqual(dev.core.store.getDelivery(bad.delivery.delivery_id)?.status, "accepted");
  }

  // 5. Restored authentic account/group/generation immediately delivers to a fresh Antigravity CID
  Object.assign(tamper, { senderId: null, groupId: null, routeGeneration: null, sourceMachine: null });
  const good = await ok(devClient, "send_message", {
    caller: callAs("antigravity", devCid),
    target: { machine_id: machineB, host: "antigravity", surface: "desktop", conversation_id: "fresh-ok-after-tamper" },
    text: "恢复可信路线后正常送达",
    dedupe_key: "authentic-after-tamper",
  });
  await pump(dev, train, () => dev.core.store.getDelivery(good.delivery.delivery_id)?.status === "accepted");
  assert.equal(train.agAdapter.calls.length, 1);
});

test("remains backward-compatible with exact inbound_targets and status_targets when inbound_scopes and status_hosts are empty", async context => {
  const allowedTarget = { machine_id: machineB, host: "antigravity", surface: "desktop", conversation_id: "exact-only-cid" };
  const blockedTarget = { machine_id: machineB, host: "antigravity", surface: "desktop", conversation_id: "not-in-exact-list" };
  const { dev, train } = await hostScopeLab(context, {
    peerBOverride: {
      inbound_targets: [allowedTarget],
      inbound_scopes: [],
      status_targets: [allowedTarget],
      status_hosts: [],
    },
  });
  const devClient = await dev.connectShared();
  const caller = callAs("antigravity", "dev-exact-compat-caller");

  const denied = await ok(devClient, "send_message", { caller, target: blockedTarget, text: "精确名单外应拒", dedupe_key: "compat-deny" });
  await pump(dev, train, () => dev.core.result(denied.message.message_id).remote_delivery.target_core === "rejected");
  assert.equal(dev.core.result(denied.message.message_id).remote_delivery.code, "forbidden");

  const allowed = await ok(devClient, "send_message", { caller, target: allowedTarget, text: "精确名单内放行", dedupe_key: "compat-allow" });
  await pump(dev, train, () => dev.core.store.getDelivery(allowed.delivery.delivery_id)?.status === "accepted");
  assert.equal(train.agAdapter.calls.length, 1);

  const remoteCall = async fn => {
    let done = false;
    const req = fn().finally(() => { done = true; });
    req.catch(() => {});
    await pump(dev, train, () => done);
    return req;
  };
  const stAllowed = await remoteCall(() => ok(devClient, "get_status", { caller, ...allowedTarget }));
  const stBlocked = await remoteCall(() => ok(devClient, "get_status", { caller, ...blockedTarget }));
  assert.equal(stAllowed.conversation_exists, true);
  assert.equal(stBlocked.code, "forbidden");
});

test("prepareCoreRelay validates inbound_scopes duplicates, unsupported hosts, and extra keys", () => {
  const dummyTransport = { sendFrame() {}, poll() {}, readEvents() {} };
  const basePeer = {
    ...route,
    machine_id: machineB,
    sender_account: "acct-train",
    outbound_scopes: [agScope],
    inbound_targets: [],
  };

  assert.throws(
    () => prepareCoreRelay({ transport: dummyTransport, peers: [{ ...basePeer, inbound_scopes: [agScope, agScope] }] }, machineA),
    /重复/,
  );
  assert.throws(
    () => prepareCoreRelay({ transport: dummyTransport, peers: [{ ...basePeer, inbound_scopes: [{ host: "qq", surface: "group" }] }] }, machineA),
    /仅能接入本阶段支持的跨机宿主/,
  );
  assert.throws(
    () => prepareCoreRelay({ transport: dummyTransport, peers: [{ ...basePeer, inbound_scopes: [{ host: "antigravity", surface: "desktop", machine_id: machineA }] }] }, machineA),
    /未支持的字段/,
  );
});
