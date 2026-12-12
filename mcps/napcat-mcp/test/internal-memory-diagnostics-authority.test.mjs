import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { createInternalMemoryRequestAuthority, internalMemoryPayloadSha256 } from "../src/internal-memory-request-authority.mjs";
import { attachInnerRunnerHandoffControl, HANDOFF_CHANNEL } from "../src/inner-runner-handoff-control.mjs";

const fixtureNow = 1800000000000;
const secret = "PRIVATE_DIAGNOSTIC_FIXTURE_ONLY";
const metadata = { request_kind: "memory", turn_id: "fixture-turn", thread_source: "memory_consolidation", turn_trigger: "memory_consolidation" };
const grant = () => ({ operationId: "fixture-operation", nativeGeneration: "fixture-native-generation", nativePid: 12345,
  connectionToken: "a".repeat(64), sequence: 1, kind: "extract", nativeTurnId: metadata.turn_id, nativeThreadId: null,
  expiresAt: fixtureNow + 120000, payloadSha256: null, requestPath: "/v1/responses", metadata,
  diagnostics: { constructedAt: fixtureNow - 10, socketHash: "b".repeat(16), workerPid: 23456, workerInstanceHash: "c".repeat(16), token: secret } });
const cases = [
  ["grant", null, "null", "object"], ["grant", [], "array", "object"],
  ["operationId", "", "string", "text"], ["nativeGeneration", 1, "number", "text"],
  ["nativePid", 0, "number", "positive_safe_integer"], ["nativePid", 1.5, "number", "positive_safe_integer"],
  ["connectionToken", "invalid", "string", "digest"], ["sequence", 0, "number", "positive_safe_integer"],
  ["kind", "unknown", "string", "kind"], ["nativeTurnId", undefined, "undefined", "text"],
  ["nativeThreadId", [], "array", "nullable_text"], ["expiresAt", "future", "string", "safe_integer"],
  ["expiresAt", fixtureNow, "number", "expired"], ["expiresAt", fixtureNow - 7, "number", "expired"],
  ["expiresAt", fixtureNow + 120001, "number", "ttl_exceeded"], ["payloadSha256", false, "boolean", "nullable_digest"],
];

for (const [field, value, type, reason] of cases) {
  test(`grant diagnostics identify first ${field}/${reason}/${String(value)}`, () => {
    const authority = createInternalMemoryRequestAuthority({ now: () => fixtureNow });
    const input = field === "grant" ? value : { ...grant(), [field]: value };
    assert.throws(() => authority.authorize(input), error => {
      assert.equal(error.code, "INTERNAL_MEMORY_GRANT_INVALID");
      assert.equal(error.statusCode, 403);
      assert.equal(error.diagnostics?.failedField, field);
      assert.equal(error.diagnostics?.fieldType, type);
      assert.equal(error.diagnostics?.reason, reason);
      assert.equal(error.diagnostics?.validatedAt, fixtureNow);
      assert.ok(!JSON.stringify(error.diagnostics).includes(secret));
      if (field === "expiresAt" && typeof value === "number") {
        assert.equal(error.diagnostics.remainingMs, value - fixtureNow);
        assert.equal(error.diagnostics.expiryOverrunMs, Math.max(0, fixtureNow - value));
      }
      return true;
    });
    assert.equal(authority.status().steps, 0);
  });
}

function controlFixture(context, authorize) {
  const events = [];
  const replies = [];
  const ipc = Object.assign(new EventEmitter(), { connected: true,
    send(message, callback) { replies.push(JSON.parse(JSON.stringify(message))); callback?.(); },
    disconnect() { this.connected = false; } });
  const config = { ownerId: "fixture-owner", capability: "d".repeat(64) };
  const control = attachInnerRunnerHandoffControl({ config, instanceToken: "fixture-instance",
    runnerPath: new URL("../src/codex-model-stream-proxy-runner.mjs", import.meta.url),
    proxy: { status: () => ({ running: true }), authorizeInternalMemoryRequest: authorize },
    onEvent: event => events.push(JSON.parse(JSON.stringify(event))), shutdown() {}, isStopping: () => false, ipc });
  context.after(() => control.close());
  const send = (input, sequence = 1) => ipc.emit("message", { channel: HANDOFF_CHANNEL, ownerId: config.ownerId,
    capability: config.capability, instanceToken: "fixture-instance", requestId: `coordinator-${sequence}`,
    method: "authorizeInternalMemory", grant: input });
  return { events, replies, send };
}

test("diagnostics survive real handoff serialization and event logging without credential or body fields", context => {
  const authority = createInternalMemoryRequestAuthority({ now: () => fixtureNow });
  const state = controlFixture(context, input => authority.authorize(input));
  const input = { ...grant(), expiresAt: fixtureNow - 9, body: secret };
  state.send(input);
  const response = state.replies.at(-1);
  const event = state.events.at(-1);
  assert.equal(response.ok, false);
  assert.equal(response.error.code, "INTERNAL_MEMORY_GRANT_INVALID");
  assert.equal(response.error.diagnostics?.failedField, "expiresAt");
  assert.deepEqual(event.diagnostics, response.error.diagnostics);
  assert.equal(event.diagnostics.constructedAt, fixtureNow - 10);
  assert.equal(event.diagnostics.expiryOverrunMs, 9);
  const encoded = JSON.stringify({ response, event });
  for (const privateValue of [secret, input.connectionToken, input.nativeGeneration, input.operationId, metadata.turn_id]) {
    assert.ok(!encoded.includes(privateValue));
  }
});

test("control boundary only serializes whitelisted bounded diagnostic fields", context => {
  const state = controlFixture(context, () => { throw Object.assign(new Error(secret), {
    code: "INTERNAL_MEMORY_GRANT_INVALID", diagnostics: { schemaVersion: 1, failedField: "expiresAt", fieldType: "number",
      reason: "expired", validatedAt: fixtureNow, expiresAt: fixtureNow - 1, remainingMs: -1, expiryOverrunMs: 1,
      socketHash: secret, workerPid: secret, operationHash: "e".repeat(16), connectionToken: secret, body: secret,
      constructedAt: Infinity, maxTtlMs: "120000", extra: { token: secret } } }); });
  state.send(grant());
  const diagnostic = state.replies.at(-1).error.diagnostics;
  assert.deepEqual(diagnostic, { schemaVersion: 1, failedField: "expiresAt", fieldType: "number", reason: "expired",
    validatedAt: fixtureNow, expiresAt: fixtureNow - 1, remainingMs: -1, expiryOverrunMs: 1, operationHash: "e".repeat(16) });
  assert.ok(!JSON.stringify(state.events).includes(secret));
});

test("first rejection follows original field order and TTL boundary remains unchanged", () => {
  const authority = createInternalMemoryRequestAuthority({ now: () => fixtureNow });
  assert.throws(() => authority.authorize({ ...grant(), operationId: "", nativePid: 0, expiresAt: fixtureNow }),
    error => error.diagnostics?.failedField === "operationId");
  assert.equal(authority.authorize(grant()).authorized, true);
  assert.throws(() => authority.authorize(grant()), error => error.code === "INTERNAL_MEMORY_SEQUENCE_MISMATCH");
});

test("legacy grants still authorize and UNKNOWN still blocks reauthorization", () => {
  const authority = createInternalMemoryRequestAuthority({ now: () => fixtureNow });
  const input = grant();
  delete input.diagnostics;
  const payload = { input: [{ role: "user", content: secret }], client_metadata: { "x-codex-turn-metadata": JSON.stringify(metadata) } };
  input.payloadSha256 = internalMemoryPayloadSha256(payload);
  authority.authorize(input);
  const claim = authority.claim({ connectionToken: input.connectionToken, socketId: "fixture-socket", requestPath: input.requestPath, payload, headers: {} });
  assert.equal(authority.settle(claim, { kind: "failed", requestStarted: true, progressObserved: true, policy: { acceptance: "unknown" } }).state, "UNKNOWN");
  assert.throws(() => authority.authorize({ ...input, sequence: 2 }), error => error.code === "INTERNAL_MEMORY_OPERATION_UNRESOLVED");
  assert.equal(authority.status().unknown, 1);
});

for (const [change, code, field] of [
  [{ requestPath: "/wrong" }, "INTERNAL_MEMORY_PATH_MISMATCH", "requestPath"],
  [{ metadata: "{" }, "INTERNAL_MEMORY_METADATA_INVALID", "metadata"],
  [{ metadata: { ...metadata, turn_trigger: "wrong" } }, "INTERNAL_MEMORY_DESCRIPTOR_INVALID", "metadata"],
  [{ metadata: { ...metadata, turn_id: "different-turn" } }, "INTERNAL_MEMORY_GRANT_MISMATCH", "metadata"],
  [{ sequence: 2 }, "INTERNAL_MEMORY_SEQUENCE_MISMATCH", "sequence"],
]) {
  test(`post-shape rejection ${code} retains its code and diagnostic field`, () => {
    const authority = createInternalMemoryRequestAuthority({ now: () => fixtureNow });
    assert.throws(() => authority.authorize({ ...grant(), ...change }), error => {
      assert.equal(error.code, code);
      assert.equal(error.diagnostics.failedField, field);
      assert.equal(error.diagnostics.reason, "validation_refused");
      return true;
    });
  });
}

test("diagnostic context remains optional and untrusted context cannot change a valid permit", () => {
  const authority = createInternalMemoryRequestAuthority({ now: () => fixtureNow });
  assert.equal(authority.authorize({ ...grant(), diagnostics: { constructedAt: secret, socketHash: secret, arbitrary: secret } }).authorized, true);
  assert.equal(authority.status().pendingPermits, 1);
});

test("expiration and TTL checks share one consistent clock sample while preserving the 120000ms hard cap", () => {
  const samples = [fixtureNow, fixtureNow - 1, fixtureNow];
  const authority = createInternalMemoryRequestAuthority({ now: () => samples.shift() });
  assert.equal(authority.authorize(grant()).authorized, true);
  assert.equal(samples.length, 1);

  const capAuthority = createInternalMemoryRequestAuthority({ now: () => fixtureNow });
  assert.throws(() => capAuthority.authorize({ ...grant(), expiresAt: fixtureNow + 120001 }), error => {
    assert.equal(error.code, "INTERNAL_MEMORY_GRANT_INVALID");
    assert.equal(error.diagnostics.reason, "ttl_exceeded");
    assert.equal(error.diagnostics.validatedAt, fixtureNow);
    assert.equal(error.diagnostics.ttlCheckedAt, fixtureNow);
    return true;
  });
});
