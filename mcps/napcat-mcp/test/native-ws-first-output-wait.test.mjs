import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import { WebSocket, WebSocketServer } from "ws";
import { createCodexModelStreamProxy } from "../src/codex-model-stream-proxy.mjs";
import { createIncrementalResponsesTransport } from "../src/incremental-responses-transport.mjs";

const metadata = { thread_id: "adaptive-thread", turn_id: "slow-generation", request_kind: "turn" };
const request = { type: "response.create", model: "offline-model", store: false,
  input: [{ role: "user", content: "test" }], client_metadata: { "x-codex-turn-metadata": JSON.stringify(metadata) } };

async function roundTrip(context, { echo = "match", late = true, tool = false, incremental = false } = {}) {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0, autoPong: false });
  await once(server, "listening");
  const origin = "http://127.0.0.1:" + server.address().port;
  const timeout = 800;
  const calls = [], events = [], received = [], pings = [], timers = new Set();
  const transport = createIncrementalResponsesTransport({ responseTimeoutMs: timeout });
  const proxy = createCodexModelStreamProxy({ port: 0, upstreamOrigin: origin, incrementalTransport: transport,
    incrementalUpstreamUrl: origin.replace("http:", "ws:") + "/v1/responses", nativeWebSocketEnabled: true,
    managedRecovery: true, managedRetryBaseMs: 10, onEvent: event => events.push(event) });
  let client;
  context.after(async () => {
    for (const timer of timers) clearTimeout(timer);
    client?.terminate();
    for (const peer of server.clients) peer.terminate();
    await proxy.stop();
    await new Promise(resolve => server.close(resolve));
    assert.equal(transport.status().active, 0);
    assert.equal(transport.status().retainedBytes, 0);
  });
  server.on("connection", peer => {
    peer.on("error", () => {});
    peer.on("ping", token => {
      pings.push(calls.length);
      if (echo === "match") peer.pong(token);
      if (echo === "wrong") peer.pong(Buffer.from("unrelated"));
    });
    peer.on("message", bytes => {
      const body = JSON.parse(bytes);
      calls.push(body);
      const number = calls.length;
      const attempt = number - (incremental ? 1 : 0);
      const id = "response-" + number;
      const send = frame => {
        if (peer.readyState === WebSocket.OPEN) peer.send(JSON.stringify({ ...frame, response_id: id }));
      };
      send({ type: "response.created", response: { id, status: "in_progress", output: [] } });
      if (attempt === 1 || (attempt === 2 && !late)) return;
      const finish = () => {
        const item = tool && attempt === 2
          ? { type: "function_call", name: "fixture", arguments: "{}", id: "item-1", call_id: "call-1", status: "completed" }
          : { type: "message", id: "message-" + number, role: "assistant", status: "completed",
            content: [{ type: "output_text", text: "result", annotations: [] }] };
        if (item.type === "function_call") {
          send({ type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress", arguments: "" } });
          send({ type: "response.function_call_arguments.delta", output_index: 0, item_id: item.id, delta: "{}" });
        } else {
          send({ type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress", content: [] } });
          send({ type: "response.output_text.delta", output_index: 0, content_index: 0, item_id: item.id, delta: "result" });
        }
        send({ type: "response.output_item.done", output_index: 0, item });
        send({ type: "response.completed", response: { id, status: "completed", output: [item] } });
      };
      if (attempt === 2) timers.add(setTimeout(finish, timeout * 1.25));
      else finish();
    });
  });
  const port = (await proxy.start()).port;
  client = new WebSocket("ws://127.0.0.1:" + port + "/v1/responses");
  client.on("error", () => {});
  await once(client, "open");
  const completed = await new Promise((resolve, reject) => {
    timers.add(setTimeout(() => reject(new Error("no terminal event")), 6500));
    client.on("close", () => reject(new Error("client disconnected")));
    client.on("message", bytes => {
      const event = JSON.parse(bytes);
      received.push(event);
      if (event.type === "error" || event.type === "response.failed") reject(new Error(event.type));
      if (event.type !== "response.completed") return;
      if (incremental && event.response.id === "response-1") {
        client.send(JSON.stringify({ ...request, previous_response_id: event.response.id,
          input: [{ role: "user", content: "next" }] }));
      } else resolve(event.response);
    });
    client.send(JSON.stringify(request));
  });
  return { calls, events, received, pings, completed,
    waits: events.filter(event => event.type === "native_ws_first_output_wait"),
    failures: events.filter(event => event.type === "native_ws_failure_diagnostic") };
}

test("managed WS gives a confirmed silent retry time for late text without starting another attempt", async context => {
  const result = await roundTrip(context);
  assert.equal(result.calls.length, 2);
  assert.deepEqual(result.pings, [2]);
  assert.equal(result.failures.length, 1);
  assert.equal(result.failures[0].rawCode, "WS_TERMINAL_TIMEOUT");
  assert.equal(result.waits.length, 1);
  assert.equal(result.waits[0].extensionMs, 400);
  assert.equal(result.failures[0].operationId, result.waits[0].operationId);
  assert.equal(result.completed.id, "response-1");
  assert.equal(result.received.filter(event => event.type === "response.output_text.delta").length, 1);
});

test("a late tool after incremental rebuild is only delivered once", async context => {
  const result = await roundTrip(context, { incremental: true, tool: true });
  assert.equal(result.calls.length, 3);
  assert.equal(result.calls[1].previous_response_id, "response-1");
  assert.equal(result.calls[2].previous_response_id, undefined);
  assert.deepEqual(result.pings, [3]);
  assert.equal(result.waits.length, 1);
  assert.equal(result.received.filter(event => event.type === "response.output_item.done"
    && event.item?.call_id === "call-1").length, 1);
});

for (const echo of ["absent", "wrong", "match"]) {
  test("a silent retry with " + echo + " pong does not continuously extend the operation", async context => {
    const result = await roundTrip(context, { echo, late: false });
    assert.equal(result.calls.length, 3);
    assert.deepEqual(result.pings, [2]);
    assert.equal(result.waits.length, echo === "match" ? 1 : 0);
    assert.equal(result.failures.length, 2);
    const [first, retry] = result.failures.map(event => event.timeoutTiming);
    assert.equal(first.kind, "generation");
    assert.equal(retry.lastProgressAt, null);
    assert.equal(retry.timeoutMs - first.timeoutMs, echo === "match" ? 400 : 0);
  });
}
