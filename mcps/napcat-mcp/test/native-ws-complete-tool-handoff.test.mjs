import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import http from "node:http";
import { createRequire } from "node:module";
import test from "node:test";
import { WebSocket, WebSocketServer } from "ws";
import { createCodexModelStreamProxy } from "../src/codex-model-stream-proxy.mjs";
import { createIncrementalResponsesTransport } from "../src/incremental-responses-transport.mjs";
import { attachNativeResponsesRelay } from "../src/native-responses-ws-bridge.mjs";

const metadata = { thread_id: "handoff-thread", turn_id: "handoff-turn", request_kind: "turn" };
const original = {
  type: "response.create", model: "offline-fixture", store: false,
  input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "Return the fixture results." }] }],
  client_metadata: { "x-codex-turn-metadata": JSON.stringify(metadata) },
};
const reasoning = {
  type: "reasoning", id: "rs_original", status: "completed",
  summary: [{ type: "summary_text", text: "Collect the fixture results." }],
};
const message = {
  type: "message", role: "assistant", id: "msg_original", status: "completed",
  content: [{ type: "output_text", text: "Checking the fixture.", annotations: [] }],
};
const functionCall = {
  type: "function_call", id: "fc_original", call_id: "call_function", name: "fixture_lookup",
  arguments: '{"value":5}', status: "completed",
};
const customCall = {
  type: "custom_tool_call", id: "ctc_original", call_id: "call_custom", name: "fixture_parse",
  input: "fixture record", status: "completed",
};
const hostedCall = { type: "mcp_call", id: "mcp_fixture", name: "fixture_remote", server_label: "fixture",
  arguments: "{}", output: "fixture only", status: "completed" };
const shellCall = { type: "local_shell_call", id: "lsc_fixture", call_id: "call_shell", status: "completed",
  action: { type: "exec", command: ["fixture-not-executed"] } };
const nextCall = { ...functionCall, id: "fc_next", call_id: "call_next", arguments: '{"value":9}' };
const answer = { ...message, id: "msg_final", content: [{ type: "output_text", text: "Fixture complete.", annotations: [] }] };
const timeReminder = { type: "message", role: "developer", content: [{ type: "input_text",
  text: "<current_time_reminder>\nIt is 2026-12-17 16:58:44 UTC.\n</current_time_reminder>" }] };
const terminalTypes = new Set(["response.completed", "response.failed", "response.incomplete", "error"]);

function toolResult(item) {
  return { type: item.type + "_output", call_id: item.call_id, output: "result for " + item.call_id };
}

function publishItem(send, item, outputIndex, beforeDone) {
  const pending = { ...item, status: "in_progress" };
  if (item.type === "reasoning") pending.summary = [];
  if (item.type === "message") pending.content = [];
  if (item.type === "function_call") pending.arguments = "";
  if (item.type === "custom_tool_call") pending.input = "";
  send({ type: "response.output_item.added", output_index: outputIndex, item: pending });
  const position = { item_id: item.id, output_index: outputIndex };
  if (item.type === "message") send({ type: "response.output_text.delta", ...position,
    content_index: 0, delta: item.content[0].text });
  if (item.type === "function_call") send({ type: "response.function_call_arguments.delta", ...position, delta: item.arguments });
  if (item.type === "custom_tool_call") send({ type: "response.custom_tool_call_input.delta", ...position, delta: item.input });
  beforeDone?.();
  send({ type: "response.output_item.done", output_index: outputIndex, item });
}

async function startFixture(context, initialItems, {
  partial = false, relay = false, hidden = false, operationState, replies, sourcePort, createWebSocket, onSending,
  maxBufferedRequestBytes = sourcePort ? 1024 * 1024 : undefined,
} = {}) {
  const upstream = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  const incoming = [], interrupts = [], peers = [], activity = [];
  const transport = createIncrementalResponsesTransport({ responseTimeoutMs: 3000, createWebSocket });
  if (onSending) {
    const create = transport.createRequestClient;
    transport.createRequestClient = options => create({ ...options, onPacketSending(packet) {
      onSending(packet);
      return options.onPacketSending(packet);
    } });
  }
  let proxy, saved, outer, bridge;
  context.after(async () => {
    for (const peer of peers) peer.terminate();
    if (bridge) await bridge.close();
    if (outer) await new Promise(resolve => outer.close(resolve));
    for (const socket of upstream.clients) socket.terminate();
    await proxy?.stop();
    await new Promise(resolve => upstream.close(resolve));
    assert.equal(proxy?.status().activeRequests ?? 0, 0);
    assert.equal(transport.status().retainedBytes, 0);
  });
  upstream.on("connection", socket => {
    socket.on("error", () => {});
    socket.on("message", bytes => {
      const packet = JSON.parse(bytes.toString());
      if (packet.type === "response.interrupt") {
        interrupts.push(packet);
        socket.terminate();
        return;
      }
      const id = "resp_fixture_" + (incoming.length + 1);
      incoming.push({ packet, socket });
      if (replies?.[incoming.length - 1]?.dropBeforeResponse) {
        socket.terminate();
        return;
      }
      let sequence = 0;
      const send = frame => socket.send(JSON.stringify({ response_id: id, ...frame, sequence_number: sequence++ }));
      send({ type: "response.created", response: { id, status: "in_progress", output: [] } });
      if (replies) {
        const step = replies[incoming.length - 1];
        assert.ok(step, "unexpected upstream request");
        step.output.forEach((item, index) => publishItem(send, item, index));
        if (!step.cut) send({ type: "response.completed", response: { id, status: "completed", output: step.output } });
        return;
      }
      const items = incoming.length === 1 ? initialItems : incoming.length === 2 ? [nextCall] : [answer];
      const publishPartial = () => {
        const item = { ...customCall, input: "", status: "in_progress" };
        const outputIndex = items.length;
        send({ type: "response.output_item.added", output_index: outputIndex, item });
        send({ type: "response.custom_tool_call_input.delta", output_index: outputIndex, item_id: item.id, delta: "partial" });
      };
      items.forEach((item, index) => publishItem(send, item, index,
        incoming.length === 1 && partial && item === functionCall ? publishPartial : undefined));
      if (incoming.length === 1) {
        if (hidden) publishPartial();
        send({ type: "response.in_progress", response: { id, status: "in_progress", output: [] } });
      } else send({ type: "response.completed", response: { id, status: "completed", output: items } });
    });
  });
  await once(upstream, "listening");
  const origin = "127.0.0.1:" + upstream.address().port;
  proxy = createCodexModelStreamProxy({
    host: "127.0.0.1", port: 0, upstreamOrigin: sourcePort ? "http://127.0.0.1:" + sourcePort : "http://" + origin,
    maxBufferedRequestBytes,
    incrementalTransport: transport, incrementalUpstreamUrl: "ws://" + origin + "/v1/responses",
    nativeWebSocketEnabled: true, managedRecovery: true, managedRetryBaseMs: 10, operationState,
    ...(onSending ? { maxNetworkRetries: 1 } : {}),
    onEvent: event => activity.push(event),
    onOperationStateChange: state => { saved = structuredClone(state); },
  });
  const address = await proxy.start();
  let port = address.port;
  if (relay) {
    outer = http.createServer();
    bridge = attachNativeResponsesRelay({
      server: outer, onEvent: event => activity.push(event),
      acquire: async () => ({ url: "ws://127.0.0.1:" + address.port + "/v1/responses", release() {} }),
    });
    outer.listen(0, "127.0.0.1");
    await once(outer, "listening");
    port = outer.address().port;
  }
  return {
    incoming, interrupts, activity, snapshot: () => saved, httpOrigin: "http://127.0.0.1:" + address.port,
    async connect() {
      const socket = new WebSocket("ws://127.0.0.1:" + port + "/v1/responses");
      peers.push(socket);
      const changes = new EventEmitter();
      const peer = { socket, frames: [], closeCode: null, send: packet => socket.send(JSON.stringify(packet)) };
      socket.on("error", () => {});
      socket.on("message", bytes => { peer.frames.push(JSON.parse(bytes.toString())); changes.emit("update"); });
      socket.on("close", code => { peer.closeCode = code; changes.emit("update"); });
      peer.wait = async (read, label) => {
        const signal = AbortSignal.timeout(4000);
        for (;;) {
          const value = read();
          if (value != null) return value;
          assert.equal(peer.closeCode, null, label + ": peer closed before the expected event");
          await once(changes, "update", { signal });
        }
      };
      peer.terminal = (offset = 0) => peer.wait(
        () => peer.frames.slice(offset).find(frame => terminalTypes.has(frame.type)), "terminal response");
      await once(socket, "open", { signal: AbortSignal.timeout(4000) });
      return peer;
    },
  };
}

async function assertBlocked(fixture, payload, label) {
  const count = fixture.incoming.length;
  const eventOffset = fixture.activity.length;
  const peer = await fixture.connect();
  peer.send(payload);
  await peer.wait(() => peer.frames.find(frame => terminalTypes.has(frame.type)) ?? peer.closeCode, label);
  assert.equal(fixture.incoming.length, count, label + ": rejected input must not reach upstream");
  assert.ok(fixture.activity.slice(eventOffset).some(event => event.code === "MODEL_OPERATION_REPLAY_BLOCKED"),
    label + ": expected an explicit replay refusal");
  assert.ok(peer.frames.every(frame => !frame.item?.call_id), label + ": no executable item may be reissued");
  peer.socket.close(1000);
  await peer.wait(() => peer.closeCode, label + ": release rejected peer");
}

for (const { closeCode, calls, withReminder, relay = false, hidden = false } of [
  { closeCode: 1006, calls: [functionCall], withReminder: false },
  { closeCode: 1012, calls: [functionCall, customCall], withReminder: true },
  { closeCode: 1006, calls: [functionCall], withReminder: true, relay: true, hidden: true },
]) test("WS " + closeCode + (relay ? " via relay" : "") + " hands off completed calls and continues with real tool output", { timeout: 12000 }, async context => {
  const initialItems = [reasoning, message, ...calls];
  const fixture = await startFixture(context, initialItems, { relay, hidden });
  const first = await fixture.connect();
  first.send(original);
  await first.wait(() => first.frames.find(frame => frame.type === "response.output_item.done"
    && frame.item?.id === calls.at(-1).id), "complete original call");
  assert.equal(fixture.incoming.length, 1);
  assert.equal(fixture.snapshot().entries[0][1].continuation.tools.length, calls.length, "call receipts persisted before disconnect");
  const interruptedSocket = fixture.incoming[0].socket;
  if (closeCode === 1006) interruptedSocket.terminate();
  else interruptedSocket.close(1012);

  const handoff = await first.terminal();
  assert.equal(handoff.type, "response.completed");
  assert.equal(handoff.response.id, first.frames.find(frame => frame.type === "response.created").response.id);
  assert.equal(handoff.response.status, "completed");
  assert.equal(handoff.response.error ?? null, null);
  assert.deepEqual(handoff.response.output, initialItems, "terminal should contain only the original delivered items");
  assert.equal(await first.wait(() => first.closeCode, "normal handoff close"), 1000);
  if (relay) assert.equal(fixture.activity.some(event => event.type === "native_ws_relay_failed"), false);
  if (hidden) assert.equal(first.frames.some(frame => frame.item?.id === customCall.id || frame.item_id === customCall.id), false);
  assert.deepEqual(first.frames.filter(frame => frame.type === "response.output_item.done").map(frame => frame.item), initialItems);
  assert.deepEqual(first.frames.filter(frame => frame.type === "response.output_text.delta").map(frame => frame.delta),
    [message.content[0].text]);
  assert.deepEqual(first.frames.filter(frame => terminalTypes.has(frame.type)), [handoff]);
  assert.equal(fixture.incoming.length, 1, "interrupted generation was not retried upstream");

  const results = calls.map(toolResult).reverse();
  const prefix = [...original.input, ...handoff.response.output];
  const resumed = { ...original, input: [...prefix, ...results,
    ...(withReminder ? [timeReminder] : [])] };
  if (calls.length > 1) {
    for (const [label, invalid] of [
      ["original request", original],
      ["result-only delta for the interrupted response", { ...original, previous_response_id: handoff.response.id, input: results }],
      ["missing second result", { ...original, input: [...prefix, results[0]] }],
      ["duplicate result in the full input", { ...original, input: [...prefix, ...results, results[0]] }],
      ["wrong result call_id", { ...original, input: [...prefix, { ...results[0], call_id: "call_unrelated" }, results[1]] }],
      ["wrong result type", { ...original, input: [...prefix, { ...results[0], type: "function_call_output" }, results[1]] }],
      ["missing original input prefix", { ...original, input: [...initialItems, ...results] }],
      ["substituted delivered call", { ...original, input: [...prefix.slice(0, -1), { ...customCall, input: "substitution" }, ...results] }],
      ["unfinished item not in the delivered history", { ...original, input: [...prefix, ...results,
        { ...nextCall, arguments: "{", status: "in_progress" }] }],
      ["invalid time reminder", { ...original, input: [...prefix, ...results, { ...timeReminder,
        content: [{ type: "input_text", text: timeReminder.content[0].text.replace("16:58:44", "26:58:44") }] }] }],
    ]) await assertBlocked(fixture, invalid, label);
  }
  const fresh = await fixture.connect();
  fresh.send(resumed);
  const response = await fresh.terminal();
  assert.equal(response.type, "response.completed");
  assert.deepEqual(response.response.output, [nextCall]);
  assert.deepEqual(fresh.frames.filter(frame => frame.type === "response.output_item.done").map(frame => frame.item), [nextCall]);
  assert.equal(fixture.incoming.length, 2);
  assert.notEqual(fixture.incoming[1].socket, interruptedSocket);
  assert.equal(fixture.incoming[1].packet.previous_response_id, undefined);
  assert.deepEqual(fixture.incoming[1].packet.input, resumed.input);

  const offset = fresh.frames.length;
  const nextResult = toolResult(nextCall);
  fresh.send({ ...original, previous_response_id: response.response.id, input: [nextResult] });
  const final = await fresh.terminal(offset);
  assert.equal(final.type, "response.completed");
  assert.deepEqual(final.response.output, [answer]);
  assert.equal(fixture.incoming.length, 3);
  assert.equal(fixture.incoming[2].socket, fixture.incoming[1].socket);
  assert.equal(fixture.incoming[2].packet.previous_response_id, "resp_fixture_2");
  assert.deepEqual(fixture.incoming[2].packet.input, [nextResult]);
  await assertBlocked(fixture, resumed, "consumed continuation on another peer");
  if (withReminder) await assertBlocked(fixture, { ...original, input: [...prefix, ...calls.map(toolResult)] },
    "consumed continuation with reordered results and no clock item");
});

for (const changeAt of ["handoff", "resume"]) test("WS retry history with source body at " + changeAt,
  { timeout: 14000 }, async context => {
    const httpPackets = [];
    const local = http.createServer(async (request, response) => {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      httpPackets.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      response.writeHead(200, { "content-type": "text/event-stream" });
      let sequence = 0;
      const id = "resp_http_" + httpPackets.length;
      const send = frame => response.write("event: " + frame.type + "\ndata: "
        + JSON.stringify({ ...frame, response_id: id, sequence_number: sequence++ }) + "\n\n");
      send({ type: "response.created", response: { id, status: "in_progress", output: [] } });
      if (changeAt === "handoff" && httpPackets.length === 1) {
        send({ type: "response.output_item.done", item: customCall, output_index: 0 });
      } else {
        send({ type: "response.output_item.done", item: answer, output_index: 0 });
        send({ type: "response.completed", response: { id, status: "completed", output: [answer] } });
      }
      response.end();
    });
    local.listen(0, "127.0.0.1");
    await once(local, "listening");
    context.after(async () => {
      local.closeAllConnections();
      await new Promise(resolve => local.close(resolve));
    });
    const early = { ...reasoning, id: "rs_earlier_source", encrypted_content: "opaque-source" };
    const replies = [{ output: [early], cut: true }, { output: [functionCall] }, { output: [customCall], cut: true }];
    const fixture = await startFixture(context, [], { replies, sourcePort: local.address().port });
    const peer = await fixture.connect();
    const seed = { ...original, input: [{ type: "message", role: "user", content: "s".repeat(22000) }] };
    peer.send(seed);
    const cutAfter = async item => {
      await peer.wait(() => peer.frames.find(frame => frame.type === "response.output_item.done" && frame.item?.id === item.id), "ready");
      fixture.incoming.at(-1).socket.terminate();
    };
    await cutAfter(early);
    const prior = await peer.terminal();
    const offset = peer.frames.length;
    const output = { ...toolResult(functionCall), output: "r".repeat(changeAt === "handoff" ? 1150000 : 1035000) };
    peer.send({ ...original, previous_response_id: prior.response.id, input: [output] });
    if (changeAt === "handoff") {
      const end = await peer.terminal(offset);
      assert.equal(httpPackets.length, 1);
      assert.deepEqual(end.response.output.map(item => item.type), ["message"]);
      assert.ok(fixture.activity.some(event => event.code === "STREAM_ENDED_WITHOUT_COMPLETION"));
      assert.deepEqual(httpPackets[0].input, [...seed.input, functionCall, output]);
      assert.equal(peer.frames.slice(offset).filter(frame => frame.type === "response.output_item.done" && frame.item?.id === customCall.id).length, 0);
      return;
    }
    await cutAfter(customCall);
    await peer.terminal(offset);
    await peer.wait(() => peer.closeCode, "handoff");
    const { status, ...retained } = early;
    const client = { ...original, input: [...seed.input, { ...retained, content: null }, functionCall, output, customCall, toolResult(customCall)] };
    const fresh = await fixture.connect();
    fresh.send(client);
    const end = await fresh.terminal();
    assert.deepEqual(end.response.output, [answer]);
    assert.equal(httpPackets.length, 1);
    assert.deepEqual(httpPackets[0].input, client.input);
    await assertBlocked(fixture, client, "no duplicate large-body delivery");
    assert.equal(httpPackets.length, 1);
  });

for (const code of [null, 1000, 1006]) test("idle upstream reset before a tool result: " + (code ?? "kept open"),
  { timeout: 10000 }, async context => {
    const replies = [{ output: [functionCall] }, { output: [nextCall] }, { output: [answer] }];
    const fixture = await startFixture(context, [], { replies });
    const peer = await fixture.connect();
    const initial = { ...original, input: [{ role: "user", content: "fixture".repeat(8192) }] };
    peer.send(initial);
    const first = await peer.terminal();
    const upstream = fixture.incoming[0].socket;
    const generation = fixture.activity.find(event => event.type === "native_ws_packet_sending").generation;
    if (code) {
      const closed = once(upstream, "close");
      if (code === 1006) upstream.terminate();
      else upstream.close(code, "private-close-message");
      await closed;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    const delta = [toolResult(functionCall)];
    const offset = peer.frames.length;
    peer.send({ ...original, previous_response_id: first.response.id, input: delta });
    const second = await peer.terminal(offset);
    assert.deepEqual(second.response.output, [nextCall]);
    const rebuilds = fixture.activity.filter(event => event.phase === "native_idle_context_rebuild");
    assert.equal(rebuilds.length, code ? 1 : 0);
    const request = fixture.incoming[1];
    assert.equal(request.socket === upstream, !code);
    assert.deepEqual(request.packet.input, code ? [...initial.input, functionCall, ...delta] : delta);
    assert.equal(request.packet.previous_response_id, code ? undefined : first.response.id);
    if (code) {
      const [event] = rebuilds;
      assert.equal(event.reason, "verified_completed_history");
      assert.equal(event.previousGeneration, generation);
      assert.equal(event.resetObserved, true);
      assert.equal(event.lastResetReason, "WS_CONNECTION_CLOSED");
      assert.equal(event.lastResetWasIdle, true);
      assert.equal(event.lastResetCloseCode, code);
      assert.equal(event.lastResetCloseCategory, code === 1000 ? "normal" : "abnormal");
      assert.ok(Number.isFinite(Date.parse(event.lastResetAt)));
      assert.ok(!JSON.stringify(event).includes("private-close-message"));
    }
    const offset2 = peer.frames.length;
    peer.send({ ...original, previous_response_id: second.response.id, input: [toolResult(nextCall)] });
    assert.deepEqual((await peer.terminal(offset2)).response.output, [answer]);
    assert.equal(fixture.incoming.length, 3);
    assert.equal(fixture.incoming[2].socket, request.socket);
    assert.deepEqual(fixture.incoming[2].packet.input, [toolResult(nextCall)]);
  });

test("a late close callback cannot misattribute an earlier generation's reset", { timeout: 10000 }, async context => {
  const sockets = [];
  const delayed = new EventEmitter();
  let release;
  class ControlledSocket extends WebSocket {
    emit(name, ...args) {
      if (name !== "close" || sockets[1] !== this) return super.emit(name, ...args);
      release = () => super.emit(name, ...args);
      delayed.emit("closed");
      return true;
    }
  }
  const fixture = await startFixture(context, [], {
    replies: [{ output: [functionCall] }, { output: [nextCall] }, { output: [answer] }],
    createWebSocket(url, options) {
      const socket = new ControlledSocket(url, options);
      sockets.push(socket);
      return socket;
    },
  });
  const peer = await fixture.connect();
  peer.send(original);
  const first = await peer.terminal();
  const closed = once(sockets[0], "close");
  fixture.incoming[0].socket.close(1000);
  await closed;
  const offset = peer.frames.length;
  peer.send({ ...original, previous_response_id: first.response.id, input: [toolResult(functionCall)] });
  const second = await peer.terminal(offset);
  const pending = once(delayed, "closed");
  fixture.incoming[1].socket.terminate();
  await pending;
  try {
    const after = peer.frames.length;
    peer.send({ ...original, previous_response_id: second.response.id, input: [toolResult(nextCall)] });
    assert.deepEqual((await peer.terminal(after)).response.output, [answer]);
    const rebuilds = fixture.activity.filter(event => event.phase === "native_idle_context_rebuild");
    assert.equal(rebuilds.length, 2);
    assert.equal(rebuilds[0].lastResetCloseCode, 1000);
    assert.notEqual(rebuilds[1].previousGeneration, rebuilds[0].previousGeneration);
    assert.equal(rebuilds[1].resetObserved, false);
    assert.ok(!Object.keys(rebuilds[1]).some(name => name.startsWith("lastReset")));
  } finally {
    release();
  }
});

for (const priorSend of [false, "accepted", "unacknowledged"]) test("a tool handoff claim survives local admission failure after a prior send=" + priorSend,
  { timeout: 13000 }, async context => {
    let sends = 0;
    let rejected = 0;
    const fixture = await startFixture(context, [], {
      replies: [{ output: [functionCall], cut: true },
        { output: [], cut: true, dropBeforeResponse: priorSend === "unacknowledged" }, { output: [answer] }],
      onSending(packet) {
        if (packet.warm || ++sends <= (priorSend ? 2 : 1)) return;
        rejected += 1;
        throw Object.assign(new Error("offline admission failure"), {
          code: "MODEL_OPERATION_RECOVERY_STATE_PERSISTENCE_FAILED", recoveryStatePendingAdmission: true,
          localRequestFailure: true, httpStatus: 503, requestTransmissionState: "not_sent",
        });
      },
    });
    const peer = await fixture.connect();
    peer.send(original);
    await peer.wait(() => peer.frames.find(frame => frame.type === "response.output_item.done"), "tool received");
    fixture.incoming[0].socket.terminate();
    await peer.wait(() => peer.closeCode, "tool handoff");
    const pending = fixture.snapshot().entries[0][1].clientContinuation;
    assert.equal(pending.toolCount, 1);
    const follow = { ...original, input: [...original.input, functionCall, toolResult(functionCall)] };
    const client = await fixture.connect();
    client.send(follow);
    if (priorSend === "accepted") {
      await client.wait(() => client.frames.find(frame => frame.type === "response.created"), "generation accepted");
      fixture.incoming[1].socket.terminate();
    }
    await client.wait(() => client.frames.find(frame => terminalTypes.has(frame.type)) ?? client.closeCode, "admission failed");
    assert.ok(rejected > 0);
    const saved = fixture.snapshot().entries[0][1];
    assert.equal(fixture.incoming.length, priorSend ? 2 : 1);
    if (priorSend) {
      assert.equal(saved.clientContinuation, undefined);
      assert.equal(saved.requiresReconciliation, true);
      assert.equal(saved.acceptance, "unknown");
      assert.ok(saved.spentInputs.length);
      await assertBlocked(fixture, follow, "no second claim after interrupted send");
    } else assert.deepEqual(saved.clientContinuation, pending);
  });

for (const priorRetry of [false, true]) test("client history survives a later tool handoff; earlier reasoning retry=" + priorRetry,
  { timeout: 16000 }, async context => {
    const early = { ...reasoning, id: "rs_early", summary: [], encrypted_content: "opaque-earlier" };
    const replacement = { ...early, id: "rs_later", encrypted_content: "opaque-later" };
    const done = { ...early, id: "rs_last", encrypted_content: "opaque-last" };
    const lastTool = { ...functionCall, id: "fc_last", call_id: "call_last" };
    const replies = [
      { output: [functionCall] },
      ...(priorRetry ? [{ output: [early], cut: true }] : []),
      { output: [replacement, customCall] },
      { output: [done, lastTool], cut: true },
      { output: [nextCall] },
      { output: [answer] },
    ];
    const fixture = await startFixture(context, [], { replies });
    const peer = await fixture.connect();
    const cutAfter = async item => {
      await peer.wait(() => peer.frames.find(frame => frame.type === "response.output_item.done" && frame.item?.id === item.id),
        "completed item before cut");
      fixture.incoming.at(-1).socket.terminate();
    };
    peer.send(original);
    const initial = await peer.terminal();
    const offset = peer.frames.length;
    peer.send({ ...original, previous_response_id: initial.response.id, input: [toolResult(functionCall)] });
    if (priorRetry) await cutAfter(early);
    const recovered = await peer.terminal(offset);
    assert.equal(recovered.type, "response.completed");
    assert.deepEqual(recovered.response.output, [replacement, customCall]);
    const firstResults = [...original.input, functionCall, toolResult(functionCall)];
    if (priorRetry) assert.deepEqual(fixture.incoming.at(-1).packet.input, firstResults);
    const checkpoint = peer.frames.length;
    peer.send({ ...original, previous_response_id: recovered.response.id, input: [toolResult(customCall)] });
    await cutAfter(lastTool);
    const handoff = await peer.terminal(checkpoint);
    assert.deepEqual(handoff.response.output, [done, lastTool]);
    assert.equal(await peer.wait(() => peer.closeCode, "handoff closed"), 1000);
    const retained = peer.frames.filter(frame => frame.type === "response.output_item.done").flatMap(({ item }) => {
      if (item.type !== "reasoning") return [item, toolResult(item)];
      const { status, ...rest } = item;
      return [{ ...rest, content: null }];
    });
    assert.deepEqual(retained.filter(item => item.type === "reasoning").map(item => item.id),
      priorRetry ? [early.id, replacement.id, done.id] : [replacement.id, done.id]);
    const resume = { ...original, input: [...original.input, ...retained, timeReminder] };
    if (priorRetry) {
      const altered = structuredClone(resume);
      altered.input.find(item => item.id === early.id).encrypted_content = "changed-earlier";
      await assertBlocked(fixture, altered, "changed prior reasoning");
      await assertBlocked(fixture, { ...resume, input: resume.input.filter(item => item.type !== "custom_tool_call_output") },
        "missing historical result");
      await assertBlocked(fixture, { ...resume, input: resume.input.slice(0, -2) }, "missing last result");
    }
    const continuation = await fixture.connect();
    continuation.send(resume);
    const next = await continuation.terminal();
    assert.deepEqual(next.response.output, [nextCall]);
    assert.deepEqual(fixture.incoming.at(-1).packet.input, resume.input);
    const step = continuation.frames.length;
    continuation.send({ ...original, previous_response_id: next.response.id, input: [toolResult(nextCall)] });
    assert.deepEqual((await continuation.terminal(step)).response.output, [answer]);
    assert.deepEqual(fixture.incoming.at(-1).packet.input, [toolResult(nextCall)]);
    assert.equal(fixture.incoming.length, replies.length);
    await assertBlocked(fixture, resume, "consumed retry history");
  });

test("WS -> HTTP -> WS recovery after worker restart retains both tool receipts", { timeout: 15000 }, async context => {
  const first = await startFixture(context, [reasoning, message, functionCall], { relay: true });
  const peer = await first.connect();
  peer.send(original);
  await peer.wait(() => peer.frames.find(frame => frame.item?.status === "completed"
    && frame.item.id === functionCall.id), "original tool");
  first.incoming[0].socket.terminate();
  const stop = await peer.terminal();
  assert.equal(await peer.wait(() => peer.closeCode, "handoff"), 1000);
  const input = [...original.input, ...stop.response.output, toolResult(functionCall), timeReminder];
  const packets = [];
  const upstream = http.createServer((request, response) => {
    let body = "";
    request.setEncoding("utf8");
    request.on("data", chunk => { body += chunk; });
    request.once("end", () => {
      packets.push(JSON.parse(body));
      const responseId = "resp_http";
      response.writeHead(200, { "content-type": "text/event-stream" });
      const send = event => response.write("event: " + event.type + "\ndata: " + JSON.stringify(event) + "\n\n");
      send({ type: "response.created", sequence_number: 0, response: { id: responseId, status: "in_progress", output: [] } });
      send({ type: "response.output_item.done", sequence_number: 1, response_id: responseId, output_index: 0, item: customCall });
      response.end();
    });
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  let snapshot;
  const second = createCodexModelStreamProxy({ port: 0, managedRecovery: true, managedRetryBaseMs: 10,
    upstreamOrigin: "http://127.0.0.1:" + upstream.address().port, operationState: first.snapshot(),
    onOperationStateChange: state => { snapshot = structuredClone(state); } });
  const address = await second.start();
  context.after(async () => {
    await second.stop();
    upstream.closeAllConnections();
    await new Promise(resolve => upstream.close(resolve));
  });
  const post = body => fetch("http://127.0.0.1:" + address.port + "/v1/responses", {
    method: "POST", headers: { "content-type": "application/json", "x-codex-turn-metadata": JSON.stringify(metadata) },
    body: JSON.stringify({ model: original.model, stream: true, store: false,
      tools: [{ type: "custom", name: customCall.name }], input: body }), signal: AbortSignal.timeout(4000),
  }).then(response => response.text());
  assert.match(await post(input), /proxy_local_tool_handoff/u);
  assert.deepEqual(packets.map(packet => packet.input), [input]);
  assert.equal(snapshot.entries[0][1].clientContinuation.inputProof.completedTools.length, 2);
  const third = await startFixture(context, [nextCall], { operationState: snapshot });
  await assertBlocked(third, { ...original, input }, "old consumed WS packet");
  const client = await third.connect();
  client.send({ ...original, input: [...input, customCall, toolResult(customCall)] });
  await client.wait(() => client.frames.find(frame => frame.item?.status === "completed"
    && frame.item.id === nextCall.id), "new tool after HTTP");
  assert.equal(third.incoming.length, 1);
  assert.equal(third.snapshot().entries[0][1].continuation.completedTools.length, 2);
  third.incoming[0].socket.terminate();
  await client.terminal();
  assert.equal(await client.wait(() => client.closeCode, "second WS handoff"), 1000);
});

const unavailableAfterTool = { type: "error", error: { type: "service_unavailable_error",
  message: "Unable to verify model access right now. Please retry." } };

async function failAfterLocalCall(context, failure, options = {}, items = [customCall]) {
  const request = { ...original, ...options };
  const calls = items.filter(item => item.call_id);
  const replies = [{ output: [functionCall] }, { output: [reasoning, ...items], cut: true },
    { output: [nextCall] }, { output: [answer] }];
  const fixture = await startFixture(context, [], { replies, relay: true, maxBufferedRequestBytes: 16 * 1024 });
  const peer = await fixture.connect();
  peer.send(request);
  const initial = await peer.terminal();
  const priorResult = toolResult(functionCall);
  const offset = peer.frames.length;
  peer.send({ ...request, previous_response_id: initial.response.id, input: [priorResult] });
  await peer.wait(() => peer.frames.find(frame => frame.type === "response.output_item.done" && frame.item?.id === calls.at(-1).id),
    "completed local tool before service error");
  assert.deepEqual(fixture.incoming.at(-1).packet.input, [priorResult]);
  assert.equal(fixture.snapshot().entries[0][1].continuation.tools.length, calls.length);
  fixture.incoming.at(-1).socket.send(JSON.stringify(failure));
  const stop = await peer.terminal(offset);
  assert.equal(fixture.incoming.length, 2, "no repeat of the generating request");
  assert.equal(stop.type, "response.completed");
  const delivered = peer.frames.filter(frame => frame.type === "response.output_item.done").map(frame => frame.item);
  assert.deepEqual(delivered.filter(item => item.call_id), [functionCall, ...calls]);
  const history = [...request.input, functionCall, priorResult, reasoning, ...items];
  return { fixture, request, peer, stop, history, delivered };
}

for (const [label, failure, options, expected] of [
  ["model verification unavailable", unavailableAfterTool, {}, "暂时无法核验模型访问权限"],
  ["temporary server error", { type: "error", status: 503, error: { type: "service_unavailable" } }, {}, "待核实"],
  ["capacity", { type: "error", error: { code: "server_is_overloaded" } }, {}, "满载"],
  ["unknown", { type: "error", error: { type: "unclassified", message: "unknown" } }, {}, "待核实"],
  ["explicit refusal", { type: "error", error: { type: "invalid_request_error", message: "Request blocked." } }, {}, "拦截"],
  ["quota", { type: "error", error: { code: "usage_limit_reached" } }, {}, "额度"],
  ["safety", { type: "error", error: { code: "safety_violation" } }, {}, "安全"],
  ["denied access", { ...unavailableAfterTool, error: { ...unavailableAfterTool.error, code: "permission_denied" } }, {}, "认证"],
  ["stored request", unavailableAfterTool, { store: true }, "待核实"],
]) test("a late tool result after a protected upstream error shows only one notice: " + label,
  { timeout: 10000 }, async context => {
    const { fixture, request, peer, stop, history, delivered } = await failAfterLocalCall(context, failure, options);
    const notices = delivered.filter(item => item.id?.startsWith("msg_proxy_"));
    assert.equal(notices.length, 1);
    const before = fixture.snapshot();
    assert.equal(before.entries[0][1].requiresReconciliation, true);
    const output = toolResult(customCall);
    const offset = peer.frames.length;
    peer.send({ ...request, previous_response_id: stop.response.id, input: [output, timeReminder] });
    const follow = await peer.terminal(offset);
    assert.deepEqual(follow.response.output, [], "the protected handback must not give a second answer");
    assert.ok(!peer.frames.slice(offset).some(frame => frame.type === "response.output_text.delta"));
    assert.ok(notices[0].content[0].text.includes(expected), notices[0].content[0].text);
    const rebuilt = await fixture.connect();
    rebuilt.send({ ...request, input: [...history, notices[0], output, timeReminder] });
    assert.deepEqual((await rebuilt.terminal()).response.output, []);
    const reconnected = await fixture.connect();
    reconnected.send({ ...request, previous_response_id: stop.response.id, input: [output, timeReminder] });
    const repeated = await reconnected.terminal();
    assert.deepEqual(repeated.response.output.map(item => item.content[0].text), [notices[0].content[0].text]);
    assert.ok(!JSON.stringify(before).includes(notices[0].content[0].text));
    const unrelated = await fixture.connect();
    unrelated.send({ ...request, input: [...history, notices[0], toolResult(nextCall)] });
    assert.ok((await unrelated.terminal()).response.output.some(item => item.id?.startsWith("msg_proxy_")));
    assert.deepEqual(fixture.snapshot(), before);
    assert.equal(fixture.incoming.length, 2);
  });

test("a rebuilt result binds the actual emitted notice, not earlier identical text", { timeout: 10000 }, async context => {
  const prior = { ...message, id: "msg_proxy_prior", phase: "commentary",
    content: [{ type: "output_text", text: "上游拒绝了本次请求，本轮已停止自动重试。" }] };
  const failure = { type: "error", error: { type: "invalid_request_error", message: "invalid request" } };
  const { fixture, history, delivered } = await failAfterLocalCall(context, failure, {}, [prior, customCall]);
  const emitted = delivered.at(-1);
  assert.notEqual(prior.id, emitted.id);
  assert.equal(prior.content[0].text, emitted.content[0].text);
  const retry = await fixture.connect();
  retry.send({ ...original, input: [...history, emitted, toolResult(customCall)] });
  assert.deepEqual((await retry.terminal()).response.output, []);
  assert.equal(fixture.incoming.length, 2);
});

test("a protected result is not silent if the first notice could not be confirmed", { timeout: 10000 }, async context => {
  const { WebSocket: BridgeSocket } = createRequire(import.meta.resolve("../src/native-responses-ws-bridge.mjs"))("ws");
  const send = BridgeSocket.prototype.send;
  let failed = false;
  context.mock.method(BridgeSocket.prototype, "send", function (data, ...args) {
    if (!failed && typeof data === "string" && data.includes("msg_proxy_") && typeof args.at(-1) === "function"
      && JSON.parse(data).type === "response.output_item.done") {
      failed = true;
      const callback = args.pop();
      return send.call(this, data, ...args, () => callback(new Error("notice send not confirmed")));
    }
    return send.call(this, data, ...args);
  });
  const { fixture, peer, stop } = await failAfterLocalCall(context, unavailableAfterTool);
  assert.ok(failed);
  const offset = peer.frames.length;
  peer.send({ ...original, previous_response_id: stop.response.id, input: [toolResult(customCall)] });
  assert.ok((await peer.terminal(offset)).response.output.some(item => item.id?.startsWith("msg_proxy_")));
  assert.equal(fixture.incoming.length, 2);
  assert.equal(fixture.snapshot().entries[0][1].requiresReconciliation, true);
});

for (const interruption of ["service error", "stored request disconnected"]) test(
  "losing the last relay hop before any notice leaves the original stop visible on a rebuilt result: " + interruption,
  { timeout: 10000 }, async context => {
    const fixture = await startFixture(context, [reasoning, customCall], { relay: true });
    const peer = await fixture.connect();
    const request = { ...original, store: interruption === "stored request disconnected" };
    peer.send(request);
    await peer.wait(() => peer.frames.find(frame => frame.type === "response.in_progress"), "local tool delivered");
    const { WebSocket: BridgeSocket } = createRequire(import.meta.resolve("../src/native-responses-ws-bridge.mjs"))("ws");
    const send = BridgeSocket.prototype.send;
    const relayPort = peer.socket._socket.remotePort;
    let dropped = false;
    context.mock.method(BridgeSocket.prototype, "send", function (data, ...args) {
      if (!dropped && this._socket?.localPort === relayPort && data.toString().includes("msg_proxy_")) {
        dropped = true;
        this.terminate();
        return;
      }
      return send.call(this, data, ...args);
    });
    if (request.store) fixture.incoming[0].socket.terminate();
    else fixture.incoming[0].socket.send(JSON.stringify(unavailableAfterTool));
    await peer.wait(() => peer.closeCode, "connection closed before the first notice");
    assert.ok(dropped);
    assert.ok(!peer.frames.some(frame => frame.item?.id?.startsWith("msg_proxy_")));
    const before = fixture.snapshot();
    assert.equal(before.entries[0][1].requiresReconciliation, true);
    const client = await fixture.connect();
    client.send({ ...request, input: [...request.input, reasoning, customCall, toolResult(customCall)] });
    const reply = await client.terminal();
    assert.equal(reply.response.output.length, 1);
    assert.match(reply.response.output[0].content[0].text, request.store ? /仍待核实/u : /暂时无法核验模型访问权限/u);
    assert.equal(fixture.incoming.length, 1);
    assert.deepEqual(fixture.snapshot(), before);
  });

test("a protected tool notice binds its response and the entire result set, not a new turn",
  { timeout: 10000 }, async context => {
    const { fixture, peer, stop } = await failAfterLocalCall(context, unavailableAfterTool, {}, [customCall, nextCall]);
    const input = [toolResult(nextCall), toolResult(customCall)];
    const exact = { ...original, previous_response_id: stop.response.id, input };
    for (const other of [{ ...exact, previous_response_id: "resp_unrelated" }, { ...exact, input: input.slice(1) },
      { ...exact, model: "other-fixture" }, { ...exact, input: [input[0], input[0]] }]) {
      const client = await fixture.connect();
      client.send(other);
      const reply = await client.terminal();
      assert.ok(reply.type === "error" || reply.response.output.some(item => item.id?.startsWith("msg_proxy_")));
    }
    const offset = peer.frames.length;
    peer.send(exact);
    assert.deepEqual((await peer.terminal(offset)).response.output, []);
    assert.equal(fixture.incoming.length, 2);
    const fresh = await fixture.connect();
    fresh.send({ ...original, client_metadata: { "x-codex-turn-metadata": JSON.stringify({ ...metadata, turn_id: "fresh-turn" }) } });
    assert.deepEqual((await fresh.terminal()).response.output, [nextCall]);
    assert.equal(fixture.incoming.length, 3);
  });

test("disk-backed HTTP confirms a prior WS notice from history but a cold worker retains only the protection",
  { timeout: 10000 }, async context => {
    const { fixture, history, delivered } = await failAfterLocalCall(context, unavailableAfterTool);
    const output = { ...toolResult(customCall), output: "tool result ".repeat(8192) };
    const input = [...history, delivered.at(-1), output, timeReminder];
    const protectedState = fixture.snapshot();
    const post = async items => (await fetch(fixture.httpOrigin + "/v1/responses", {
      method: "POST", headers: { "content-type": "application/json", "x-codex-turn-metadata": JSON.stringify(metadata) },
      body: JSON.stringify({ model: original.model, stream: true, store: false, input: items }), signal: AbortSignal.timeout(4000),
    })).text();
    const body = await post(input);
    assert.ok(fixture.activity.some(event => event.type === "request_body_source_ready"));
    assert.match(body, /response\.completed/u);
    assert.doesNotMatch(body, /msg_proxy_|response\.output_text\.delta/u);
    const missing = await post([...history, output, timeReminder]);
    assert.match(missing, /未重复提交/u);
    assert.equal(fixture.incoming.length, 2);
    assert.deepEqual(fixture.snapshot(), protectedState);
    const restored = await startFixture(context, [], { operationState: protectedState });
    const client = await restored.connect();
    client.send({ ...original, input });
    assert.ok((await client.terminal()).response.output.some(item => item.id?.startsWith("msg_proxy_")));
    assert.equal(restored.incoming.length, 0);
  });

for (const samePeer of [true, false]) test("one protected notice with clock, same peer=" + samePeer,
  { timeout: 10000 }, async context => {
    const initial = [reasoning, message, functionCall];
    const fixture = await startFixture(context, initial);
    const first = await fixture.connect();
    first.send({ ...original, store: true });
    await first.wait(() => first.frames.find(frame => frame.type === "response.in_progress"), "tool delivered");
    fixture.incoming[0].socket.terminate();
    const stop = await first.terminal();
    assert.ok(first.frames.some(frame => frame.delta?.includes("仍待核实")));
    const history = first.frames.filter(frame => frame.type === "response.output_item.done").map(frame => frame.item);
    assert.deepEqual(history.slice(0, -1), initial);
    assert.match(history.at(-1).content[0].text, /仍待核实/u);
    const output = toolResult(functionCall);
    const second = samePeer ? first : await fixture.connect();
    const offset = second.frames.length;
    second.send(samePeer ? { ...original, store: true, previous_response_id: stop.response.id, input: [output, timeReminder] }
      : { ...original, store: true, input: [...original.input, ...history, output, timeReminder] });
    await second.terminal(offset);
    assert.equal(fixture.incoming.length, 1);
    assert.equal(fixture.snapshot().entries[0][1].requiresReconciliation, true);
    assert.ok(!second.frames.slice(offset).some(frame => frame.type === "response.output_text.delta"));
    const unrelated = await fixture.connect();
    unrelated.send({ ...original, input: [...original.input, ...initial, output, { role: "user", content: "unrelated" }] });
    await unrelated.terminal();
    assert.ok(unrelated.frames.some(frame => frame.type === "response.output_text.delta"));
    assert.equal(fixture.incoming.length, 1);
  });

for (const { label, extraItems = [], partial = false, options = {}, interrupt = false } of [
  { label: "hosted execution", extraItems: [hostedCall] },
  { label: "local shell", extraItems: [shellCall] },
  { label: "a published but unfinished parallel call", partial: true },
  { label: "a stored response", options: { store: true } },
  { label: "an approved remote request", options: { input: [...original.input,
    { type: "mcp_approval_response", approval_request_id: "approval", approve: true }] } },
  { label: "a remote capability before its first event", options: { tools: [{ type: "mcp", server_label: "remote" }] } },
  { label: "an explicit client interrupt", interrupt: true },
]) test("WS 1006 protects a completed local call in the presence of " + label, { timeout: 10000 }, async context => {
  const fixture = await startFixture(context, [reasoning, message, functionCall, ...extraItems], { partial });
  const first = await fixture.connect();
  first.send({ ...original, ...options });
  await first.wait(() => first.frames.find(frame => frame.type === "response.in_progress"), "upstream progress after all fixtures");
  const delivered = first.frames.filter(frame => frame.type === "response.output_item.done").map(frame => frame.item);
  assert.ok(delivered.some(item => item.id === functionCall.id), "the supported local call was fully delivered");
  assert.ok(!delivered.some(item => item.id === customCall.id), "unfinished call was never published as complete");
  if (partial) assert.ok(first.frames.some(frame => frame.type === "response.custom_tool_call_input.delta"
    && frame.item_id === customCall.id), "interleaving exposed partial parameters before disconnect");
  if (interrupt) first.send({ type: "response.interrupt", mode: "discard_partial_items",
    response_id: first.frames.find(frame => frame.type === "response.created").response.id });
  else fixture.incoming[0].socket.terminate();
  const stop = await first.wait(() => first.frames.find(frame => terminalTypes.has(frame.type)) ?? first.closeCode, label);
  if (interrupt) assert.deepEqual(fixture.interrupts.map(packet => packet.response_id), ["resp_fixture_1"]);
  assert.ok(stop.type !== "response.completed" || !stop.response.output.some(item => item.call_id === functionCall.call_id),
    "protected stop must not solicit tool continuation");
  assert.equal(fixture.incoming.length, 1);
  first.socket.close(1000);
  await first.wait(() => first.closeCode, "release stopped peer");
  await assertBlocked(fixture, { ...original, input: [...original.input, ...delivered, toolResult(functionCall)] }, label);
});
