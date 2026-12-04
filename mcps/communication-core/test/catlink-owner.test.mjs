import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { CatLinkOwnerAdapter, catLinkOwnerAdapterId, catLinkOwnerBridgePort } from "../src/adapters/catlink-owner.mjs";
import { digest, identityKey, normalizeIdentity } from "../src/contracts.mjs";
import { startLiveFromConfig } from "../src/live-runtime.mjs";

const bridgeToken = "isolated-catlink-bridge-fixture-token";
const principalToken = "isolated-test-agent-core-credential";
const caller = { machine_id: "fixture-dev", host: "antigravity", surface: "desktop", conversation_id: "source-conversation" };
const privateTarget = {
  machine_id: "fixture-dev", host: "qq", surface: "private", conversation_id: "test-owner", adapter_id: "qq-private",
  binding_id: "test-owner-binding", binding_generation: 1, capabilities: { next_model_boundary: true, when_idle: false },
};
const groupTarget = {
  ...privateTarget, surface: "group", conversation_id: "test-members", adapter_id: "qq-members", binding_id: "test-members-binding",
};
const storedAt = "2026-12-04T08:00:01.000Z";

function bridgeReceipt(messageId, deliveryId) {
  return { status: "accepted", message_id: messageId, delivery_id: deliveryId, receipt_id: "catlink-" + deliveryId, persisted_at: storedAt };
}

async function withBridge(context, handler) {
  const requests = [];
  const server = createServer((req, res) => {
    void (async () => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const raw = Buffer.concat(chunks).toString("utf8");
      const observed = { url: req.url, method: req.method, authorization: req.headers.authorization,
        body: raw ? JSON.parse(raw) : null };
      requests.push(observed);
      await handler(observed, res);
    })().catch(() => res.destroy());
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  context.after(() => new Promise(resolve => server.close(resolve)));
  return { url: "http://127.0.0.1:" + server.address().port, requests };
}

function jsonReply(response, status, value) {
  response.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(value));
}

async function waitFor(predicate) {
  const deadline = Date.now() + 4000;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await delay(10);
  }
  assert.ok(predicate());
}

function standaloneInput({ text = "isolated message", target = privateTarget, attachments = [] } = {}) {
  return {
    message: {
      message_id: "isolated-message-id", created_at: "2026-12-04T08:00:00.000Z",
      envelope: { caller, text, dedupe_key: "isolated-dedupe", expires_at: "2026-12-05T08:00:00.000Z", attachment_refs: attachments },
    },
    delivery: { delivery_id: "isolated-delivery-id", target_key: identityKey(target) },
    target,
  };
}

async function fixtureDirectory(context, beforeRemove) {
  const base = await realpath(tmpdir());
  const directory = await mkdtemp(join(base, "catlink-owner-fixture-"));
  context.after(async () => {
    await beforeRemove?.();
    const verified = await realpath(directory);
    assert.equal(dirname(verified), base);
    assert.match(basename(verified), /^catlink-owner-fixture-/u);
    await rm(verified, { recursive: true, force: true });
  });
  return directory;
}

test("CatLink sends one loopback request after validating attachments and reads the same receipt by ID", async context => {
  const directory = await fixtureDirectory(context);
  const filename = join(directory, "notice.txt");
  const content = "fixture attachment\n";
  await writeFile(filename, content, "utf8");
  const bridge = await withBridge(context, (record, response) => {
    jsonReply(response, 200, bridgeReceipt("isolated-message-id", "isolated-delivery-id"));
  });
  const adapter = new CatLinkOwnerAdapter({
    baseUrl: bridge.url, bearerToken: bridgeToken, routeKey: "owner-private", target: privateTarget,
    allowedAttachmentRoots: [directory], readSourceTitle: async () => "Fixture thread",
  });
  context.after(() => adapter.close());
  let started = 0;
  const input = { ...standaloneInput({ attachments: [filename] }), onRequestStarted: () => { started += 1; } };
  const result = await adapter.deliver(input);
  assert.equal(started, 1);
  assert.equal(result.outcome, "accepted");
  assert.deepEqual(result.evidence.native_receipt,
    { provider: "catlink_owner", verified: true, state_persisted: true, message_id: "isolated-message-id", delivery_id: "isolated-delivery-id",
      receipt_id: "catlink-isolated-delivery-id", route_key: "owner-private", persisted_at: storedAt });
  assert.equal(bridge.requests[0].authorization, "Bearer " + bridgeToken);
  assert.deepEqual(bridge.requests[0].body, {
    version: 1, message_id: "isolated-message-id", delivery_id: "isolated-delivery-id", dedupe_key: "isolated-dedupe",
    route_key: "owner-private", target_surface: "private", source: { ...caller, title: "Fixture thread" },
    text: "isolated message", formatted_summary: "Fixture thread\nisolated message",
    created_at: "2026-12-04T08:00:00.000Z", expires_at: "2026-12-05T08:00:00.000Z",
    attachments: [{ ref: "attachment-1", name: "notice.txt", bytes: Buffer.byteLength(content), sha256: createHash("sha256").update(content).digest("hex"), staged_path: await realpath(filename) }],
  });
  assert.equal((await adapter.query(input)).outcome, "accepted");
  assert.equal(started, 1);
  assert.deepEqual(bridge.requests.map(record => [record.method, record.url]), [
    ["POST", "/internal/owner-outbound"], ["GET", "/internal/owner-outbound/isolated-delivery-id"],
  ]);
});

test("CatLink denies other bindings and files before sending; redirect, wrong proof and missing receipt never count as accepted", async context => {
  const directory = await fixtureDirectory(context);
  const sensitive = join(directory, ".env");
  await writeFile(sensitive, "not a credential", "utf8");
  let mode = "redirect";
  const bridge = await withBridge(context, (record, response) => {
    if (mode === "redirect") {
      response.writeHead(307, { Location: "/unexpected-redirect" }).end();
    } else if (mode === "missing") {
      jsonReply(response, 404, { status: "not_found", delivery_id: "isolated-delivery-id" });
    } else if (mode === "rejected") {
      jsonReply(response, 422, { status: "invalid_input" });
    } else {
      jsonReply(response, 200, bridgeReceipt("other-message-id", "isolated-delivery-id"));
    }
  });
  const adapter = new CatLinkOwnerAdapter({
    baseUrl: bridge.url, bearerToken: bridgeToken, routeKey: "owner-private", target: privateTarget, allowedAttachmentRoots: [directory],
  });
  context.after(() => adapter.close());
  assert.equal((await adapter.deliver(standaloneInput({ target: groupTarget }))).outcome, "failed_before_send");
  assert.equal((await adapter.deliver(standaloneInput({ attachments: [sensitive] }))).outcome, "failed_before_send");
  assert.equal(bridge.requests.length, 0);
  const original = standaloneInput();
  assert.equal((await adapter.deliver(original)).outcome, "unknown");
  mode = "mismatch";
  assert.equal((await adapter.deliver(original)).outcome, "unknown");
  mode = "missing";
  assert.equal((await adapter.query(original)).outcome, "unknown");
  assert.equal((await adapter.query(original)).outcome, "unknown");
  mode = "rejected";
  const rejected = await adapter.deliver(original);
  assert.equal(rejected.outcome, "failed_before_send");
  assert.equal(rejected.error.code, "catlink_bridge_rejected");
  assert.deepEqual(bridge.requests.map(record => record.url), [
    "/internal/owner-outbound", "/internal/owner-outbound", "/internal/owner-outbound/isolated-delivery-id", "/internal/owner-outbound",
  ]);
  for (const endpoint of ["http://localhost:19800", "https://127.0.0.1:19800", "http://127.0.0.1", "http://192.0.2.1:19800",
    "http://127.0.0.1:19800/?next=elsewhere", "http://127.0.0.1:99999"]) assert.throws(() => catLinkOwnerBridgePort(endpoint));
});

function writeLiveFixture(directory, url, routes, configToken = bridgeToken) {
  const configPath = join(directory, "core.config.json");
  return writeFile(configPath, JSON.stringify({
    adapter_mode: "live_test", host: "127.0.0.1", port: 0, local_machine_id: "fixture-dev",
    allowed_conversation_ids: [caller.conversation_id, privateTarget.conversation_id, groupTarget.conversation_id],
    adapters: [privateTarget, groupTarget].map(target => ({
      id: target.adapter_id, kind: "napcat_owner", base_url: "http://127.0.0.1:1/unused",
      route_key: target.surface === "private" ? "owner-private" : "members", conversation_id: caller.conversation_id,
      allowed_attachment_roots: [directory],
    })),
    targets: [privateTarget, groupTarget],
    principals: [{ id: "fixture-agent", token: principalToken, identity: caller,
      allowed_targets: [privateTarget.binding_id, groupTarget.binding_id], origin_kinds: ["agent_message"] }],
    ...(routes === undefined ? {} : { catlink_outbound: { base_url: url, bearer_token: configToken, routes } }),
  }), "utf8").then(() => ({ configPath, stateDir: join(directory, "core-state"), endpointFile: join(directory, "endpoint.json") }));
}

test("live route opt-in keeps old QQ lookup on its original adapter and persists only the verified CatLink receipt", async context => {
  let runtime;
  const directory = await fixtureDirectory(context, () => runtime?.close());
  const file = join(directory, "group-note.txt");
  await writeFile(file, "bridge fixture", "utf8");
  const bridgeReceipts = new Map();
  const holdLookup = new Set();
  const bridge = await withBridge(context, (record, response) => {
    if (record.method === "POST") {
      const body = record.body;
      const stored = bridgeReceipt(body.message_id, body.delivery_id);
      bridgeReceipts.set(body.delivery_id, stored);
      if (body.text === "lost reply") {
        holdLookup.add(body.delivery_id);
        return response.destroy();
      }
      return jsonReply(response, 200, { ...stored, arbitrary_backend_field: "do not retain" });
    }
    const deliveryId = record.url.split("/").at(-1);
    const stored = holdLookup.has(deliveryId) ? null : bridgeReceipts.get(deliveryId);
    jsonReply(response, stored ? 200 : 404, stored ?? { status: "not_found", delivery_id: deliveryId });
  });
  const legacy = { delivered: [], queried: [] };
  const outcome = (input, value) => ({ outcome: value, delivery_id: input.delivery.delivery_id,
    target_key: input.delivery.target_key, evidence: { kind: "query" } });
  const factories = {
    napcat_owner: () => ({
      async deliver(input) {
        legacy.delivered.push(input.delivery.delivery_id);
        return outcome(input, "unknown");
      },
      async query(input) {
        legacy.queried.push(input.delivery.delivery_id);
        return outcome(input, "unknown");
      },
    }),
  };
  const send = (target, text, extra = {}) => runtime.core.sendMessage({ principal_id: "fixture-agent" }, {
    caller, target: { machine_id: target.machine_id, host: target.host, surface: target.surface, conversation_id: target.conversation_id,
      binding_id: target.binding_id, binding_generation: target.binding_generation },
    text, dedupe_key: text, expires_at: new Date(Date.now() + 60000).toISOString(), ...extra,
  });
  const inspect = message => runtime.core.store.getDelivery(message.delivery.delivery_id);
  runtime = await startLiveFromConfig({ ...await writeLiveFixture(directory, bridge.url), factories });
  const old = await send(privateTarget, "old qq");
  await waitFor(() => inspect(old).status === "unknown");
  assert.equal(bridge.requests.length, 0);
  await runtime.close();
  const routes = [privateTarget, groupTarget].map(target => ({ binding_id: target.binding_id, mode: "catlink_primary" }));
  const fixture = await writeLiveFixture(directory, bridge.url, routes);
  runtime = await startLiveFromConfig({ ...fixture, factories });
  await runtime.core.processDelivery(old.delivery.delivery_id);
  await waitFor(() => legacy.queried.includes(old.delivery.delivery_id));
  assert.equal(bridge.requests.length, 0);

  const nativeMessageId = "fixture-native-qq-inbound";
  const nativeEnvelope = {
    caller: normalizeIdentity(privateTarget), target: caller, text: "synthetic QQ inbound", dedupe_key: "fixture-native-envelope",
    origin: { kind: "human_message", channel: "napcat_owner_window", source_ref: "fixture-native-event" },
    expires_at: new Date(Date.now() + 60000).toISOString(),
  };
  runtime.core.store.insertMessage({
    message_id: nativeMessageId, source_key: identityKey(privateTarget), target_key: identityKey(caller),
    dedupe_key: nativeEnvelope.dedupe_key, payload_hash: digest(nativeEnvelope), principal_id: "fixture-native-qq",
    source_identity_version: 2, envelope: nativeEnvelope, created_at: new Date().toISOString(),
    delivery_status: "accepted", processing: "done", model_observed: "unknown", ui_observed: "unknown",
  });
  const originalChannelReply = await send(privateTarget, "reply to arrived QQ message", { in_reply_to: nativeMessageId });
  await waitFor(() => inspect(originalChannelReply).status === "unknown");
  assert.equal(inspect(originalChannelReply).target_snapshot.adapter_id, privateTarget.adapter_id);
  assert.equal(bridge.requests.length, 0);

  const fresh = await send(groupTarget, "group notice", { attachment_refs: [file] });
  await waitFor(() => inspect(fresh).status === "accepted");
  assert.equal(inspect(fresh).target_snapshot.adapter_id, catLinkOwnerAdapterId(groupTarget.binding_id));
  assert.equal(inspect(fresh).evidence.evidence.native_receipt.provider, "catlink_owner");
  assert.equal(inspect(fresh).evidence.evidence.native_receipt.route_key, "members");
  assert.equal(bridge.requests[0].body.attachments[0].staged_path, await realpath(file));
  assert.equal(Object.hasOwn(inspect(fresh).evidence.evidence.native_receipt, "arbitrary_backend_field"), false);

  const interrupted = await send(privateTarget, "lost reply");
  await waitFor(() => inspect(interrupted).status === "unknown");
  await runtime.close();
  holdLookup.delete(interrupted.delivery.delivery_id);
  runtime = await startLiveFromConfig({ ...fixture, factories });
  await runtime.core.processDelivery(interrupted.delivery.delivery_id);
  await waitFor(() => inspect(interrupted).status === "accepted");
  assert.equal(inspect(interrupted).evidence.evidence.native_receipt.route_key, "owner-private");
  assert.equal(inspect(fresh).status, "accepted");
  assert.deepEqual(legacy.delivered, [old.delivery.delivery_id, originalChannelReply.delivery.delivery_id]);
  const traced = bridge.requests.filter(record => record.body?.delivery_id === interrupted.delivery.delivery_id
    || record.url.endsWith("/" + interrupted.delivery.delivery_id));
  assert.equal(traced.filter(record => record.method === "POST").length, 1);
  assert.equal(traced.at(-1).method, "GET");
});

test("live CatLink configuration rejects unregistered routings and a reused Core bearer", async context => {
  const directory = await fixtureDirectory(context);
  const url = "http://127.0.0.1:19800";
  const unregistered = await writeLiveFixture(directory, url, [{ binding_id: "not-a-bound-target", mode: "catlink_primary" }]);
  await assert.rejects(startLiveFromConfig(unregistered), { code: "invalid_config" });
  const duplicateToken = await writeLiveFixture(directory, url,
    [{ binding_id: privateTarget.binding_id, mode: "catlink_primary" }], principalToken);
  await assert.rejects(startLiveFromConfig(duplicateToken), { code: "invalid_config" });
});
