import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, rmdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { NapcatOwnerAdapter } from "../src/adapters/napcat-owner.mjs";
import { identityKey } from "../src/contracts.mjs";
import { CommunicationCore } from "../src/core.mjs";
import { createMcpHttpServer } from "../src/mcp-server.mjs";
import { MessageStore } from "../src/store.mjs";

const caller = { machine_id: "test-machine", host: "codex", surface: "desktop", conversation_id: "test-caller" };
const destination = { machine_id: "test-machine", host: "qq", surface: "private", conversation_id: "test-window", binding_id: "test-route-binding", binding_generation: 1 };
const target = { ...destination, adapter_id: "test-napcat-owner", capabilities: { next_model_boundary: true, when_idle: true }, evidence: "synthetic" };
const principal = { id: "test-principal", identity: caller, token: "synthetic-fixture-token", allowed_targets: [target.binding_id], origin_kinds: ["agent_message"] };
const privateProviderError = "do-not-return-provider-detail";

async function fixture(testContext, { status, sendOwnerAlert, onOfflineFailure, onOfflineRecovered, deliver } = {}) {
  const directory = mkdtempSync(join(tmpdir(), "qq-route-feedback-"));
  const databasePath = join(directory, "core.sqlite");
  const store = new MessageStore({ filePath: databasePath });
  const counts = { sends: 0 };
  const adapter = new NapcatOwnerAdapter({
    routeKey: "test-route",
    onOfflineFailure,
    onOfflineRecovered,
    transport: {
      status,
      async sendOwnerAlert(...args) {
        counts.sends += 1;
        return sendOwnerAlert(...args);
      },
      async close() {},
    },
  });
  if (deliver) adapter.deliver = deliver;
  const core = new CommunicationCore({ store, targets: [target], principals: [principal], adapters: { [target.adapter_id]: adapter } });
  const client = new Client({ name: "qq-route-test", version: "1" });
  let service;
  testContext.after(async () => {
    await client.close();
    await service?.close();
    await core.close();
    await adapter.close();
    store.close();
    for (const name of [databasePath, `${databasePath}-wal`, `${databasePath}-shm`]) rmSync(name, { force: true });
    rmdirSync(directory);
  });
  await core.start();
  service = await createMcpHttpServer({ core, principals: [principal] });
  await client.connect(new StreamableHTTPClientTransport(new URL(service.url), { requestInit: { headers: { Authorization: `Bearer ${principal.token}` } } }));
  async function tool(name, args) {
    const response = await client.callTool({ name, arguments: { caller, ...args } });
    assert.notEqual(response.isError, true, JSON.stringify(response.content));
    return response.structuredContent;
  }
  async function sendAndRead() {
    const receipt = await tool("communication_send_message", { target: destination, text: "隔离验证原消息", dedupe_key: "qq-route-feedback-fixture" });
    await core.dispatchPending();
    return tool("communication_get_message", { message_id: receipt.message.message_id });
  }
  return { counts, core, sendAndRead };
}

test("a verified local QQ outage keeps the same queued message and tells callers what the cloud can and cannot do", async testContext => {
  const failures = [];
  const instance = await fixture(testContext, {
    status: async () => ({ ok: true, ready: false, reachable: false, error: { code: "ONEBOT_NETWORK_ERROR", message: privateProviderError, outcomeUnknown: true } }),
    onOfflineFailure: async evidence => { failures.push(evidence); throw new Error("observer must not affect delivery"); },
    sendOwnerAlert: async () => assert.fail("offline preflight must prevent sending"),
  });
  const receipt = await instance.sendAndRead();
  assert.equal(receipt.delivery.status, "prepared");
  assert.equal(receipt.delivery.error.code, "unavailable");
  assert.equal(receipt.delivery.error.reason_code, "qq_onebot_not_ready");
  assert.match(receipt.delivery.error.message, /给 QQ 联系人.*需等本机 NapCat 恢复/);
  assert.match(receipt.delivery.error.message, /跨机直信.*默认走云/);
  assert.equal(receipt.delivery.evidence.evidence.request_sent, false);
  assert.equal(JSON.stringify(receipt).includes(privateProviderError), false);
  assert.equal(instance.counts.sends, 0);
  assert.equal(failures.length, 1);
  assert.deepEqual(failures[0], { target_key: identityKey(destination), reason: "napcat_not_ready", attempt_count: 1, observed_at: failures[0].observed_at });
  assert.ok(Number.isFinite(Date.parse(failures[0].observed_at)));
});

test("an unconfirmed QQ status probe does not announce a verified outage", async testContext => {
  const failures = [];
  const instance = await fixture(testContext, {
    status: async () => { throw new Error(privateProviderError); },
    onOfflineFailure: notice => failures.push(notice),
    sendOwnerAlert: async () => assert.fail("unconfirmed status must prevent sending"),
  });
  const { delivery } = await instance.sendAndRead();
  assert.equal(delivery.status, "prepared");
  assert.equal(delivery.error.reason_code, undefined);
  assert.equal(instance.counts.sends, 0);
  assert.deepEqual(failures, []);
});

test("an unknown QQ send is only checked, never offered another delivery route or resent", async testContext => {
  const recoveries = [];
  const instance = await fixture(testContext, {
    status: async () => ({ ok: true, ready: true }),
    onOfflineRecovered: notice => recoveries.push(notice),
    sendOwnerAlert: async (payload, { onRequestStarted }) => {
      await onRequestStarted();
      throw new Error(privateProviderError);
    },
  });
  const receipt = await instance.sendAndRead();
  assert.equal(receipt.delivery.status, "unknown");
  assert.equal(receipt.delivery.error.reason_code, undefined);
  assert.doesNotMatch(JSON.stringify(receipt.delivery.error), /默认走云|do-not-return-provider-detail/);
  await instance.core.dispatchPending();
  assert.equal(instance.counts.sends, 1);
  assert.deepEqual(recoveries, []);
});

test("a contradictory started report cannot advertise that no QQ send occurred", async testContext => {
  let attempts = 0;
  const instance = await fixture(testContext, {
    status: async () => ({ ready: true }),
    deliver: async input => {
      attempts += 1;
      await input.onRequestStarted();
      return {
        delivery_id: input.delivery.delivery_id,
        target_key: identityKey(input.target),
        outcome: "busy",
        error: { code: "unavailable", reason_code: "qq_onebot_not_ready" },
        evidence: { kind: "transport", request_sent: false },
      };
    },
  });
  const { delivery } = await instance.sendAndRead();
  assert.equal(delivery.status, "unknown");
  assert.equal(delivery.error.reason_code, undefined);
  assert.doesNotMatch(JSON.stringify(delivery.error), /默认走云/);
  await instance.core.dispatchPending();
  assert.equal(attempts, 1);
});

test("only a verified QQ delivery signals recovery, without depending on the monitor", async testContext => {
  const recoveries = [];
  const instance = await fixture(testContext, {
    status: async () => ({ ok: true, ready: true, reachable: true }),
    onOfflineRecovered: notice => { recoveries.push(notice); throw new Error("independent monitor failed"); },
    sendOwnerAlert: async () => ({
      ok: true, sent: true, verified: true, statePersisted: true, target: { targetKey: target.conversation_id }, messageId: "80001",
    }),
  });
  const { delivery } = await instance.sendAndRead();
  assert.equal(delivery.status, "accepted");
  assert.equal(delivery.error, null);
  assert.equal(instance.counts.sends, 1);
  assert.equal(recoveries.length, 1);
  assert.deepEqual(recoveries[0], { target_key: identityKey(destination), observed_at: recoveries[0].observed_at });
  assert.ok(Number.isFinite(Date.parse(recoveries[0].observed_at)));
});
