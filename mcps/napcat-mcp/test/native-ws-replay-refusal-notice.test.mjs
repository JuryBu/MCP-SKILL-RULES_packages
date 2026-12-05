import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import { WebSocket, WebSocketServer } from "ws";
import { createCodexModelStreamProxy } from "../src/codex-model-stream-proxy.mjs";
import { createIncrementalResponsesTransport } from "../src/incremental-responses-transport.mjs";
import { createModelOperationLedger, PRESENTED_SAFETY_REPLAY } from "../src/model-operation-ledger.mjs";

const metadata = { thread_id: "refusal-notice-thread", turn_id: "refusal-notice-turn", request_kind: "turn" };
const metadataHeader = "x-codex-turn-metadata";
const createRequest = text => ({ type: "response.create", model: "fixture", input: [{ type: "message", role: "user",
  content: [{ type: "input_text", text }] }], client_metadata: { [metadataHeader]: JSON.stringify(metadata) } });
const payload = createRequest("local fixture only");
const send = (socket, value) => socket.send(JSON.stringify(value));
const policyNotice = "上游安全策略拒绝了本次请求，本轮已停止自动重试，已有信息已保留。";
const knownReplayNotice = "本机已拦住这次重复发送，已有记录已保留。";

async function until(predicate) {
  const expireAt = Date.now() + 3200;
  while (!predicate()) {
    assert.ok(Date.now() < expireAt, "fixture timed out waiting for a terminal frame");
    await new Promise(resolve => setTimeout(resolve, 4));
  }
}

async function fixture(context, operationState) {
  const upstream = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(upstream, "listening");
  const clients = [];
  const requests = [];
  const diagnostics = [];
  const snapshots = [];
  const transport = createIncrementalResponsesTransport({ responseTimeoutMs: 1500 });
  upstream.on("connection", socket => socket.on("message", raw => {
    const packet = JSON.parse(raw.toString());
    if (packet.type !== "response.create") return;
    requests.push(packet);
    const id = `fixture-refusal-${requests.length}`;
    send(socket, { type: "response.created", response: { id, status: "in_progress", output: [] } });
    send(socket, { type: "response.in_progress", response: { id, status: "in_progress", output: [
      { type: "code_interpreter_call", id: "synthetic-hosted-receipt", status: "in_progress" }] } });
    send(socket, { type: "error", code: "cyber_policy", message: "synthetic refusal, no real request" });
  }));
  const proxy = createCodexModelStreamProxy({ port: 0, upstreamOrigin: `http://127.0.0.1:${upstream.address().port}`,
    incrementalTransport: transport, incrementalUpstreamUrl: `ws://127.0.0.1:${upstream.address().port}/v1/responses`,
    nativeWebSocketEnabled: true, operationState, onOperationStateChange: state => snapshots.push(structuredClone(state)),
    onEvent: event => diagnostics.push(event) });
  context.after(async () => {
    for (const client of clients) client.terminate();
    await proxy.stop();
    for (const socket of upstream.clients) socket.terminate();
    await new Promise(resolve => upstream.close(resolve));
    assert.equal(transport.status().active, 0);
    assert.equal(proxy.status().requestBuffer.usedBytes, 0);
  });
  const { port } = await proxy.start();
  return { requests, diagnostics, snapshots, async connect() {
    const socket = new WebSocket(`ws://127.0.0.1:${port}/v1/responses`, { headers: { [metadataHeader]: JSON.stringify(metadata) } });
    clients.push(socket);
    const frames = [];
    socket.on("message", raw => frames.push(JSON.parse(raw.toString())));
    await once(socket, "open");
    return async request => {
      const start = frames.length;
      send(socket, request);
      await until(() => frames.slice(start).some(frame => frame.type === "response.completed"));
      return JSON.stringify(frames.slice(start));
    };
  } };
}

test("only an exact protected replay on the peer that got the safety notice omits the invitation to continue",
  { timeout: 10000 }, async context => {
    const state = await fixture(context);
    const request = await state.connect();
    const first = await request(payload);
    assert.ok(first.includes(policyNotice));
    const protectedState = state.snapshots.at(-1);
    assert.equal(protectedState.entries[0]?.[1].reason, "cyber_policy", JSON.stringify(state.diagnostics
      .filter(event => event.type === "native_ws_terminal_notice")
      .map(({ failureCategory, failureReasonCode, requiresReconciliation, requestTransmissionState }) =>
        ({ failureCategory, failureReasonCode, requiresReconciliation, requestTransmissionState }))));
    assert.equal(protectedState.entries[0]?.[1].phase, "unresolved");

    const replay = await request(payload);
    assert.ok(replay.includes(knownReplayNotice));
    assert.doesNotMatch(replay, /请继续|上游安全策略拒绝了本次请求/u);

    const changed = await request(createRequest("different local fixture input"));
    assert.doesNotMatch(changed, /本机已拦住这次重复发送/u);
    assert.match(changed, /请继续|仍待核实/u);

    const anotherPeer = await state.connect();
    assert.doesNotMatch(await anotherPeer(payload), /本机已拦住这次重复发送/u);
    assert.equal(state.requests.length, 1);
    assert.deepEqual(state.snapshots.at(-1), protectedState);
    assert.ok(state.diagnostics.some(event => event.rawCode === "MODEL_OPERATION_REPLAY_BLOCKED" || event.code === "MODEL_OPERATION_REPLAY_BLOCKED"));

    const restored = await fixture(context, protectedState);
    const restoredPeer = await restored.connect();
    const normalized = await restoredPeer(payload);
    assert.doesNotMatch(normalized, /本机已拦住这次重复发送/u);
    assert.match(normalized, /请继续|仍待核实/u);
    assert.equal(restored.requests.length, 0);
  });

test("a refused ledger entry without a delivered notice is not treated as already presented", () => {
  const ledger = createModelOperationLedger();
  const key = `${metadata.thread_id}\u0000${metadata.turn_id}\u0000turn`;
  const scope = "local-fixture-scope";
  const confirm = ledger.begin(key, payload, scope);
  ledger.settle(key, { kind: "failed", policy: { category: "safety", reasonCode: "cyber_policy", acceptance: "unknown", retryable: false } });
  const expected = ledger.get(key);
  const assertBlocked = presented => assert.throws(() => ledger.begin(key, payload, scope), error => {
    assert.equal(error.code, "MODEL_OPERATION_REPLAY_BLOCKED");
    assert.equal(error[PRESENTED_SAFETY_REPLAY] === true, presented);
    return true;
  });
  assertBlocked(false);
  confirm("unrelated_reason");
  assertBlocked(false);
  confirm("cyber_policy");
  assertBlocked(true);
  assert.deepEqual(ledger.get(key), expected);
});
