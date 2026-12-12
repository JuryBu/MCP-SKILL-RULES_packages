import assert from "node:assert/strict";
import { once } from "node:events";
import http from "node:http";
import test from "node:test";
import { setTimeout as pause } from "node:timers/promises";
import { WebSocket, WebSocketServer } from "ws";
import { createCodexModelStreamProxy } from "../src/codex-model-stream-proxy.mjs";
import { createIncrementalResponsesTransport } from "../src/incremental-responses-transport.mjs";
import { requestUploadAllowanceMs } from "../src/request-wait-budget.mjs";
import { createRecoveryNotificationRouter, signRecoveryEnvelope, validateRecoveryEnvelope } from "../src/model-recovery-notifications.mjs";

function fixture() {
  const capability = "ab".repeat(32);
  const identity = { ownerId: "fixture-owner", nativeSourceId: "fixture-native", producerId: "fixture-worker",
    producerPid: 123, connectionGeneration: "fixture-generation",
    sourceHashes: { core: "fixture-core", helper: "fixture-helper", runner: "fixture-runner", control: "fixture-control" } };
  const client = { metadataUpstreamGeneration: identity.connectionGeneration, closed: false };
  const messages = [];
  let current;
  let sequence = 0;
  const router = createRecoveryNotificationRouter({ ...identity, includeStructuredDiagnostics: true,
    bindingFor(threadId, turnId, requestId) {
      const expected = { ...identity, threadId, turnId, requestId };
      return validateRecoveryEnvelope(current, expected, capability) ? { ...expected, current } : undefined;
    },
    sendNotification(target, notification) {
      assert.equal(target, client);
      messages.push(notification);
      return true;
    } });
  router.expectTurn(client, "fixture-thread", "fixture-start", identity.connectionGeneration);
  assert.equal(router.observeNative(client, { method: "turn/started",
    params: { threadId: "fixture-thread", turn: { id: "fixture-turn" } } }, identity.connectionGeneration), true);
  const push = fields => {
    current = signRecoveryEnvelope(identity, { type: "model_recovery_state", requestKind: "turn",
      threadId: "fixture-thread", turnId: "fixture-turn", requestId: "fixture-operation", operationId: "fixture-operation",
      sequence: ++sequence, phase: "waiting", reason: "WS_CONNECTION_ERROR", category: "temporary", transport: "ws",
      retryAction: "reconnect", startedAt: 1_000, retryNumber: 1, recoveryCycleId: "fixture-cycle", acceptance: "rejected",
      willRetry: true, canContinueHttp: false, attemptStarted: false, ...fields }, capability);
    return router.accept(current);
  };
  return { router, messages, push };
}

test("clean WS reconnect tells the desktop the actual wait and still merges the matching retry", () => {
  const state = fixture();
  assert.deepEqual(state.push({ retryAfterMs: 5_000 }), { accepted: true, notified: true });
  assert.equal(state.messages[0].params.error.message, "模型连接中断，约 5 秒后进行第1次 WebSocket 重连，可取消当前回合");
  assert.equal(JSON.parse(state.messages[0].params.error.additionalDetails).modelRecovery.retryAfterMs, 5_000);
  assert.deepEqual(state.push({ phase: "retrying" }), { accepted: true, notified: false });
  assert.deepEqual(state.push({ retryNumber: 5, startedAt: 2_000, recoveryCycleId: "fixture-later-cycle", retryAfterMs: 60_000 }),
    { accepted: true, notified: true });
  assert.match(state.messages.at(-1).params.error.message, /约 60 秒后进行第5次 WebSocket 重连，可取消/u);
});

test("unknown acceptance, unrelated failures, and absent wait do not get a clean-connection promise", () => {
  for (const fields of [{ acceptance: "unknown", retryAfterMs: 5_000 }, { reason: "WS_SEND_ERROR", retryAfterMs: 5_000 },
    {}, { retryAfterMs: 0 }, { retryAfterMs: 5_000, canContinueHttp: true }]) {
    const state = fixture();
    assert.equal(state.push(fields).accepted, true);
    assert.doesNotMatch(state.messages[0]?.params.error.message ?? "", /模型连接中断|秒后进行/u);
    assert.equal(state.router.status()[0].phase, "waiting");
  }
});

async function loopback(context, fault) {
  const state = fixture();
  const upstream = http.createServer();
  const sockets = new WebSocketServer({ noServer: true });
  const transport = createIncrementalResponsesTransport({ maxMessageBytes: 16_384,
    ...(fault === "timeout" ? { responseTimeoutMs: 250 } : {}) });
  const recoveries = [];
  const events = [];
  const failures = [];
  const sentPackets = [];
  let upgrades = 0;
  let requests = 0;
  let proxy;
  let peer;
  upstream.on("upgrade", (request, socket, head) => {
    upgrades++;
    if (fault !== "timeout" && upgrades <= (fault === "repeated" ? 2 : 1)) { socket.destroy(); return; }
    sockets.handleUpgrade(request, socket, head, ws => {
      ws.on("message", () => {
        requests++;
        if (fault === "timeout" && requests === 1) return;
        const response = { id: "fixture-recovered", output: [] };
        ws.send(JSON.stringify({ type: "response.created", response: { ...response, status: "in_progress" } }));
        ws.send(JSON.stringify({ type: "response.completed", response: { ...response, status: "completed" } }));
      });
    });
  });
  context.after(async () => {
    context.diagnostic(JSON.stringify({ upgrades, requests, recoveries: recoveries.map(event => [event.phase, event.reason]), events: events.slice(-12) }));
    peer?.terminate();
    await proxy?.stop();
    transport.close();
    for (const socket of sockets.clients) socket.terminate();
    await new Promise(resolve => sockets.close(resolve));
    if (upstream.listening) await new Promise(resolve => upstream.close(resolve));
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  const port = upstream.address().port;
  proxy = createCodexModelStreamProxy({ port: 0, upstreamOrigin: `http://127.0.0.1:${port}`,
    incrementalUpstreamUrl: `ws://127.0.0.1:${port}/v1/responses`, incrementalTransport: transport, internalMemoryStatePath: null,
    nativeWebSocketEnabled: true, managedRecovery: true, managedRetryBaseMs: 125,
    onEvent(event) {
      events.push([event.type, event.code, event.reason]);
      if (event.type === "native_ws_failure_diagnostic") failures.push(event);
      if (event.type === "native_ws_packet_sending") sentPackets.push(event);
    },
    onRecoveryState(event) {
      recoveries.push(event);
      state.push(event);
      if (event.phase === "waiting" && fault === "cancel") queueMicrotask(() => proxy.cancelNativeTurn(event));
    } });
  const address = await proxy.start();
  peer = new WebSocket(`ws://127.0.0.1:${address.port}/v1/responses`, { headers: {
    authorization: "Bearer fixture-local-only", "chatgpt-account-id": "fixture-local-account" } });
  await once(peer, "open");
  const completed = new Promise((resolve, reject) => {
    peer.once("error", reject);
    peer.once("close", code => fault === "cancel" ? resolve(null) : reject(new Error(`Fixture socket closed: ${code}`)));
    peer.on("message", raw => {
      const event = JSON.parse(raw.toString());
      if (event.type === "response.completed") resolve(event);
      if (event.type === "error" || event.type === "response.failed") reject(new Error(JSON.stringify(event)));
    });
  });
  peer.send(JSON.stringify({ type: "response.create", model: "fixture", stream: true,
    input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "loopback fixture" }] }],
    client_metadata: { "x-codex-turn-metadata": JSON.stringify({ thread_id: "fixture-thread", turn_id: "fixture-turn", request_kind: "turn" }) } }));
  const result = await completed;
  if (fault === "cancel") {
    assert.equal(result, null);
    await pause(200);
  } else assert.equal(result.response.id, "fixture-recovered");
  return { state, upgrades, requests, recoveries, failures, sentPackets };
}

test("a real loopback handshake reset keeps the timer and recovers the same operation quietly", { timeout: 5_000 }, async context => {
  const { state, upgrades, requests, recoveries } = await loopback(context, "reset");
  const waiting = recoveries.find(event => event.phase === "waiting");
  assert.equal(waiting.reason, "WS_CONNECTION_ERROR");
  assert.equal(waiting.retryAfterMs, 125);
  assert.equal(waiting.zeroDeliveryNetworkRetry, true);
  assert.equal(recoveries.find(event => event.phase === "retrying").zeroDeliveryNetworkRetry, true);
  assert.equal(recoveries.find(event => event.phase === "retrying").retryAfterMs, undefined);
  assert.ok(recoveries.some(event => event.phase === "completed" && event.operationId === waiting.operationId));
  assert.equal(state.messages.length, 0);
  assert.equal(state.router.status()[0].phase, "completed");
  assert.equal(upgrades, 2);
  assert.equal(requests, 1);
});

test("cancelling the first silent wait reaches the bridge before another handshake", { timeout: 5_000 }, async context => {
  const { state, upgrades, requests, recoveries } = await loopback(context, "cancel");
  assert.deepEqual(recoveries.map(event => event.phase), ["waiting", "stopped"]);
  assert.equal(recoveries[0].zeroDeliveryNetworkRetry, true);
  assert.equal(state.router.status()[0].phase, "stopped");
  assert.equal(state.messages.length, 0);
  assert.equal(upgrades, 1);
  assert.equal(requests, 0);
});

test("repeated handshake failure shows the next wait without duplicating the request", { timeout: 5_000 }, async context => {
  const { state, upgrades, requests, recoveries } = await loopback(context, "repeated");
  assert.equal(recoveries.filter(event => event.phase === "waiting").length, 2);
  assert.equal(state.messages.length, 1);
  assert.match(state.messages[0].params.error.message, /第2次 WebSocket 重连/u);
  assert.equal(upgrades, 3);
  assert.equal(requests, 1);
});

test("a real generation timeout remains visible and forwards only timing to the failure diagnostic", { timeout: 5_000 }, async context => {
  const { state, requests, recoveries, failures, sentPackets } = await loopback(context, "timeout");
  const waiting = recoveries.find(event => event.phase === "waiting");
  assert.equal(waiting.reason, "WS_TERMINAL_TIMEOUT");
  assert.equal(waiting.zeroDeliveryNetworkRetry, undefined);
  assert.equal(state.messages.length, 1);
  assert.equal(state.messages[0].params.willRetry, true);
  assert.equal(requests, 2);
  assert.equal(failures.length, 1);
  assert.equal(failures[0].operationId, waiting.operationId);
  assert.ok(recoveries.some(event => event.phase === "completed" && event.operationId === waiting.operationId));
  const timing = failures[0].timeoutTiming;
  assert.equal(timing.kind, "generation");
  assert.equal(timing.lastProgressAt, null);
  assert.equal(timing.deadlineAt - timing.timerArmedAt, 250 + requestUploadAllowanceMs(sentPackets[0].wireBytes));
  assert.ok(timing.firedAt >= timing.timerArmedAt);
  assert.ok(timing.timerLagMs >= 0);
  assert.doesNotMatch(JSON.stringify(timing), /fixture|Bearer/u);
});
