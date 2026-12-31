import assert from "node:assert/strict";
import { once } from "node:events";
import { setTimeout as pause } from "node:timers/promises";
import test from "node:test";
import { WebSocket, WebSocketServer } from "ws";
import { createCodexModelStreamProxy } from "../src/codex-model-stream-proxy.mjs";
import { createIncrementalResponsesTransport } from "../src/incremental-responses-transport.mjs";
import { createModelOperationLedger } from "../src/model-operation-ledger.mjs";

const metadata = { thread_id: "delivery-thread", turn_id: "delivery-turn", request_kind: "turn" };
const key = Object.values(metadata).join("\u0000");
const payload = { type: "response.create", model: "offline-fixture", input: [{ role: "user", content: "initial input" }],
  client_metadata: { "x-codex-turn-metadata": JSON.stringify(metadata) } };
const assistant = { type: "message", id: "delivered-text", role: "assistant", status: "completed",
  content: [{ type: "output_text", text: "retained progress", annotations: [] }] };
const tool = { type: "function_call", name: "fixture", arguments: "", id: "item-1", call_id: "call-1", status: "in_progress" };
const complete = { ...tool, arguments: '{"value":5}', status: "completed" };
const added = (item = tool, index = 1) => ({ type: "response.output_item.added", item, output_index: index });
const done = (item = complete, index = 1) => ({ type: "response.output_item.done", item, output_index: index });
const delta = (text = '{"value":', type = "function_call_arguments", index = 1) => ({
  type: "response." + type + ".delta", item_id: "item-" + index, output_index: index, delta: text,
});

async function run(context, frames, { end = "reset", request = {}, failSave = false } = {}) {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(server, "listening");
  const upstreamOrigin = "http://127.0.0.1:" + server.address().port;
  const incoming = [], outgoing = [], activity = [], sequenceAtTool = [];
  let saved;
  let storageFailures = 0;
  server.on("connection", socket => {
    socket.on("error", () => {});
    socket.on("message", bytes => {
      incoming.push(JSON.parse(bytes.toString()));
      const id = "response-" + incoming.length;
      let sequence = 0;
      const send = frame => socket.send(JSON.stringify({ response_id: id, ...frame, sequence_number: sequence++ }));
      send({ type: "response.created", response: { id, status: "in_progress", output: [] } });
      send(added({ ...assistant, status: "in_progress", content: [] }, 0));
      send({ type: "response.output_text.delta", output_index: 0, item_id: assistant.id,
        content_index: 0, delta: assistant.content[0].text });
      send(done(assistant, 0));
      for (const frame of frames) send(frame);
      if (end === "completed") send({ type: "response.completed", response: { id, status: "completed", output: [assistant, complete] } });
      else if (end === "reset") setTimeout(() => socket.terminate(), 25);
      else if (end === "refusal") send({ type: "error", error: { type: "safety_policy_violation", code: "safety_policy_violation" } });
      else setTimeout(() => socket.close(end), 25);
    });
  });
  const transport = createIncrementalResponsesTransport({ responseTimeoutMs: 1800 });
  const proxy = createCodexModelStreamProxy({ port: 0, upstreamOrigin, incrementalTransport: transport,
    incrementalUpstreamUrl: upstreamOrigin.replace("http:", "ws:") + "/v1/responses", nativeWebSocketEnabled: true,
    managedRecovery: true, managedRetryBaseMs: 10, onEvent: event => activity.push(event),
    onOperationStateChange: state => {
      if (failSave && state.entries.some(([, entry]) => entry.continuation?.tools?.length || entry.phase === "unresolved")) {
        storageFailures++;
        throw new Error("fixture store unavailable");
      }
      saved = structuredClone(state);
    } });
  const client = new WebSocket("ws://127.0.0.1:" + (await proxy.start()).port + "/v1/responses");
  context.after(async () => {
    client.terminate();
    for (const socket of server.clients) socket.terminate();
    await proxy.stop();
    await new Promise(resolve => server.close(resolve));
    assert.equal(proxy.status().activeRequests, 0);
    assert.equal(transport.status().retainedBytes, 0);
  });
  client.on("error", () => {});
  client.on("message", bytes => {
    const event = JSON.parse(bytes.toString());
    outgoing.push(event);
    if (event.type === "response.output_item.done" && event.item?.type === "function_call") sequenceAtTool.push(event.sequence_number);
  });
  await once(client, "open");
  client.send(JSON.stringify({ ...payload, ...request }));
  const expires = Date.now() + 3500;
  while (client.readyState === WebSocket.OPEN && !outgoing.some(frame =>
    ["response.completed", "response.failed", "response.incomplete", "error"].includes(frame.type)) && Date.now() < expires) await pause(10);
  assert.ok(Date.now() < expires, "terminal response or closed connection expected");
  assert.equal(incoming.length, 1);
  assert.equal(outgoing.filter(event => event.delta === assistant.content[0].text).length, 1);
  const continuation = activity.some(event => event.type === "native_ws_client_continuation");
  return { outgoing, saved, continuation, sequenceAtTool, storageFailures, client, incoming, activity };
}

const progress = { type: "response.in_progress", response: { id: "response-1", status: "in_progress", output: [] } };

for (const [name, frames] of [
  ["interleaved progress", [added(), progress, delta(), progress]],
  ["function arguments", [added(), delta()]],
  ["custom tool input", [added({ ...tool, type: "custom_tool_call" }), delta("a".repeat(3794), "custom_tool_call_input")]],
  ["local shell call", [added({ ...tool, type: "local_shell_call" })]],
  ["arguments done only", [added(), delta(complete.arguments), { type: "response.function_call_arguments.done",
    item_id: tool.id, output_index: 1, arguments: complete.arguments }]],
  ["parallel unfinished calls", [added(), added({ ...tool, id: "item-2", call_id: "call-2" }, 2), delta("partial", "function_call_arguments", 2), delta()]],
]) test("socket reset after text with " + name + " hands off completed text, never the original call", async context => {
  const result = await run(context, frames);
  assert.equal(result.continuation, true);
  assert.equal(result.outgoing.at(-1).type, "response.failed");
  assert.ok(result.outgoing.every(frame => !frame.item?.call_id && !frame.item_id?.startsWith("item-")));
  const ledger = createModelOperationLedger({ state: result.saved });
  assert.equal(ledger.canContinue(key, payload), false);
  assert.throws(() => ledger.begin(key, payload), { code: "MODEL_OPERATION_REPLAY_BLOCKED" });
  assert.equal(ledger.canContinue(key, { ...payload, input: [...payload.input, assistant, tool] }), false);
  assert.equal(ledger.canContinue(key, { ...payload, input: [...payload.input,
    { ...assistant, content: [{ type: "output_text", text: "substitution" }] }] }), false);
  assert.equal(ledger.canContinue(key, { ...payload, input: [...payload.input, assistant] }), true);
});

for (const [name, frames, options] of [
  ["hosted queued", [added({ type: "mcp_call", id: "remote", status: "queued" }, 2), added(), delta()]],
  ["hosted arguments", [delta("{}", "mcp_call_arguments", 2), added(), delta()]],
  ["unknown item", [added({ type: "future_execution", id: "remote", status: "queued" }, 2), added(), delta()]],
  ["stored response", [added(), delta()], { request: { store: true } }],
  ["background", [added(), delta()], { request: { background: true } }],
  ["protocol refusal", [added(), delta()], { end: 1008 }],
  ["policy refusal", [added(), delta()], { end: "refusal" }],
  ["orphan parameter", [delta()]],
  ["overflow", [added(), delta("x".repeat(1100000))]],
  ["late persistence error", [added(), delta()], { failSave: true }],
]) test("no provisional handoff on " + name, async context => {
  const result = await run(context, frames, options);
  assert.equal(result.continuation, false);
  if (options?.failSave) assert.ok(result.storageFailures > 0);
  assert.equal(result.sequenceAtTool.length, 0);
});

test("progress passes a pending tool without publishing its parameters or breaking sequence numbers", async context => {
  const result = await run(context, [added(), progress, delta(complete.arguments), progress, done()], { end: "completed" });
  assert.equal(result.continuation, false);
  assert.deepEqual(result.outgoing.slice(4).map(event => event.type), ["response.in_progress", "response.in_progress",
    "response.output_item.added", "response.function_call_arguments.delta", "response.output_item.done", "response.completed"]);
  assert.deepEqual(result.sequenceAtTool, [8]);
  assert.deepEqual(result.outgoing.map(event => event.sequence_number), result.outgoing.map((event, index) => index));
});

test("successful delivery keeps tool frames in sequence and executes exactly once", async context => {
  const result = await run(context, [added(), delta(complete.arguments), done()], { end: "completed" });
  assert.equal(result.continuation, false);
  assert.deepEqual(result.sequenceAtTool, [6]);
  assert.deepEqual(result.outgoing.map(event => event.sequence_number), [0, 1, 2, 3, 4, 5, 6, 7]);
  assert.equal(result.outgoing.at(-1).response.status, "completed");
});

test("an eligible completed call survives a reset via handoff, not a protected stop notice", async context => {
  const result = await run(context, [added(), delta(complete.arguments), done()]);
  assert.equal(result.continuation, false);
  assert.equal(result.sequenceAtTool.length, 1);
  assert.equal(result.activity.filter(event => event.type === "native_ws_tool_handoff").length, 1);
  assert.ok(!result.outgoing.some(frame => frame.item?.id?.startsWith("msg_proxy_")));
  assert.deepEqual(result.outgoing.at(-1).response.output, [assistant, complete]);
});

for (const correct of [true, false]) test("protected stored response blocks replay; repeated notice scoped to the delivered call: " + correct, async context => {
  const result = await run(context, [added(), delta(complete.arguments), done()], { request: { store: true } });
  const before = result.outgoing.length;
  assert.ok(result.outgoing.some(frame => frame.delta?.includes("仍待核实")));
  result.client.send(JSON.stringify({ ...payload, previous_response_id: "response-1",
    input: [{ type: "function_call_output", call_id: correct ? tool.call_id : "another-call", output: "local response" }] }));
  const deadline = Date.now() + 2500;
  while (!result.outgoing.slice(before).some(frame => frame.type === "response.completed") && Date.now() < deadline) await pause(10);
  const remaining = result.outgoing.slice(before);
  assert.ok(remaining.some(frame => frame.type === "response.completed"));
  assert.ok(result.activity.some(event => event.code === "MODEL_OPERATION_REPLAY_BLOCKED"));
  assert.equal(result.incoming.length, 1);
  assert.equal(result.sequenceAtTool.length, 1);
  assert.equal(remaining.some(frame => frame.type === "response.output_text.delta"), !correct);
});
