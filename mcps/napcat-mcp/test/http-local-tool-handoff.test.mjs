import assert from "node:assert/strict";
import http from "node:http";
import { setTimeout as pause } from "node:timers/promises";
import test from "node:test";
import { createCodexModelStreamProxy } from "../src/codex-model-stream-proxy.mjs";
import { createSseFrameParser, parseSseFrame } from "../src/sse-frame-parser.mjs";

const metadata = { thread_id: "http-handoff-thread", turn_id: "http-handoff-turn", request_kind: "turn" };
const user = { type: "message", role: "user", content: [{ type: "input_text", text: "Synthetic HTTP handoff fixture" }] };
const reasoning = { type: "reasoning", id: "rs_fixture", summary: [], encrypted_content: "synthetic-opaque-receipt" };
const message = { type: "message", id: "msg_fixture", role: "assistant", status: "completed",
  content: [{ type: "output_text", text: "The fixture is ready.", annotations: [] }] };
const fn = { type: "function_call", id: "fc_fixture", call_id: "call_function", name: "fixture_echo",
  status: "completed", arguments: '{"message":"fixture"}' };
const custom = { type: "custom_tool_call", id: "ct_fixture", call_id: "call_custom", name: "fixture_custom",
  status: "completed", input: "fixture document" };
const clock = { type: "message", role: "developer", content: [{ type: "input_text",
  text: "<current_time_reminder>\nIt is 2026-12-17 17:00:00 UTC.\n</current_time_reminder>" }] };
const tools = [{ type: "function", name: fn.name, parameters: { type: "object", properties: { message: { type: "string" } } } },
  { type: "custom", name: custom.name }];
const payload = { model: "owned-http-fixture", stream: true, store: false, tools, input: [user] };
const resultFor = item => ({ type: item.type === "function_call" ? "function_call_output" : "custom_tool_call_output",
  call_id: item.call_id, output: "synthetic result" });
const marker = event => event.proxy_local_tool_handoff === true;
const entry = state => state.snapshots.at(-1)?.entries[0]?.[1];

async function until(predicate, description) {
  const deadline = Date.now() + 2000;
  while (!predicate()) {
    assert.ok(Date.now() < deadline, description);
    await pause(10);
  }
}

async function fixture(context, { persist = true, save, operationState, ...options } = {}) {
  const calls = [];
  const events = [];
  const snapshots = [];
  const clients = new Set();
  const upstream = http.createServer((request, response) => {
    request.setEncoding("utf8");
    let body = "";
    request.on("data", chunk => { body += chunk; });
    request.once("end", () => {
      const responseId = "resp_fixture_" + (calls.length + 1);
      let sequence = -1;
      const packet = JSON.parse(body);
      const send = event => response.write("event: " + event.type + "\ndata: "
        + JSON.stringify({ sequence_number: ++sequence, ...event }) + "\n\n");
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.flushHeaders();
      calls.push({ packet, responseId, send, response,
        created: () => send({ type: "response.created", response: { id: responseId, status: "in_progress", output: [] } }),
        item: (type, item, index) => send({ type: "response.output_item." + type, response_id: responseId, item, output_index: index }),
        complete: (output = []) => {
          send({ type: "response.completed", response: { id: responseId, status: "completed", output } });
          response.end();
        },
        disconnect: mode => mode === "reset" ? response.socket.destroy() : response.end(),
      });
    });
  });
  await new Promise(resolve => upstream.listen(0, "127.0.0.1", resolve));
  const proxy = createCodexModelStreamProxy({ port: 0, upstreamOrigin: "http://127.0.0.1:" + upstream.address().port,
    managedRecovery: true, managedRetryBaseMs: 20, fastRetryDelayMs: 0, operationState,
    uploadAllowanceMsPerMiB: 0, maxUploadAllowanceMs: 0,
    firstProgressTimeoutMs: 2200, firstLastProgressTimeoutMs: 2200, progressIdleTimeoutMs: 2200,
    onEvent: event => events.push(event),
    ...(persist ? { onOperationStateChange: state => { save?.(state); snapshots.push(state); } } : {}), ...options });
  context.after(async () => {
    for (const client of clients) client.destroy();
    await proxy.stop();
    upstream.closeAllConnections();
    await new Promise(resolve => upstream.close(resolve));
    assert.equal(proxy.status().activeRequests, 0);
    assert.equal(proxy.status().requestBuffer.usedBytes, 0);
  });
  await proxy.start();
  const send = (packet = payload, { tracked = true } = {}) => {
    const received = [];
    let statusCode;
    const client = http.request({ hostname: "127.0.0.1", port: proxy.status().port, path: "/v1/responses", method: "POST",
      headers: { "content-type": "application/json",
        ...(tracked ? { "x-codex-turn-metadata": JSON.stringify(metadata) } : {}) } });
    clients.add(client);
    const done = new Promise((resolve, reject) => {
      client.once("response", response => {
        statusCode = response.statusCode;
        const parser = createSseFrameParser((_wire, frame) => {
          const event = parseSseFrame(frame).event;
          if (event) received.push(event);
        });
        response.on("data", chunk => parser.push(chunk));
        response.once("end", () => { parser.end(); resolve(received); });
        response.once("error", reject);
      });
      client.once("error", reject);
    });
    done.catch(() => {});
    client.end(JSON.stringify(packet));
    return { client, received, done, status: () => statusCode };
  };
  const call = async index => {
    await until(() => calls.length > index, "missing synthetic upstream request");
    return calls[index];
  };
  return { calls, events, snapshots, proxy, send, call };
}

for (const mode of ["eof", "reset"]) {
  test("HTTP " + mode + " returns persisted raw items and only admits a full successor", { timeout: 8000 }, async context => {
    const state = await fixture(context);
    const first = state.send();
    const original = await state.call(0);
    const delivered = [reasoning, message, fn, custom];
    original.created();
    original.item("done", reasoning, 0);
    original.item("done", message, 1);
    original.item("added", { ...fn, status: "in_progress", arguments: "" }, 2);
    original.send({ type: "response.function_call_arguments.delta", output_index: 2, item_id: fn.id, delta: fn.arguments });
    original.send({ type: "response.function_call_arguments.done", output_index: 2, item_id: fn.id, arguments: fn.arguments });
    original.item("done", fn, 2);
    original.item("done", custom, 3);
    await until(() => first.received.some(event => event.item?.id === custom.id), "tools must be delivered before disconnect");
    assert.equal(entry(state).phase, "submitting");
    assert.equal(entry(state).continuation.tools.length, 2);
    original.disconnect(mode);
    const events = await first.done;
    assert.deepEqual(events.filter(event => event.type === "response.output_item.done").map(event => event.item), delivered);
    assert.deepEqual(events.find(marker)?.response, { id: original.responseId, status: "completed", output: delivered });
    assert.equal(events.at(-1).sequence_number, 8);
    assert.equal(events.filter(event => event.type === "response.completed").length, 1);
    assert.equal(events.some(event => event.type === "response.failed"), false);
    assert.equal(state.events.find(event => event.type === "http_tool_handoff")?.reason,
      mode === "reset" ? "ECONNRESET" : "STREAM_ENDED_WITHOUT_COMPLETION");
    assert.equal(state.calls.length, 1);
    assert.equal(entry(state).phase, "unresolved");
    assert.equal(entry(state).acceptance, "accepted");
    assert.equal(entry(state).clientContinuation.toolCount, 2);
    assert.equal(state.proxy.status().counters.actualCompletions, 0);
    assert.equal(state.proxy.status().counters.failed, 1);

    const resumed = mode === "reset" ? await fixture(context, { operationState: state.snapshots.at(-1) }) : state;
    const start = resumed.calls.length;
    const exact = { ...payload, input: [user, ...delivered, resultFor(fn), resultFor(custom)] };
    const illegal = [payload, { ...exact, previous_response_id: original.responseId }, { ...exact, input: exact.input.slice(0, -1) },
      { ...exact, input: [user, ...delivered, resultFor(fn), resultFor(fn)] },
      { ...exact, input: [...exact.input, clock, clock] },
      { ...exact, input: [user, reasoning, { ...message, content: [{ type: "output_text", text: "Changed." }] }, fn, custom,
        resultFor(fn), resultFor(custom)] }];
    for (const packet of illegal) {
      assert.equal((await resumed.send(packet).done).some(marker), false);
      assert.equal(resumed.calls.length, start);
    }
    const successorPayload = mode === "reset" ? { ...exact, input: [...exact.input, clock] } : exact;
    const valid = resumed.send(successorPayload);
    const successor = await resumed.call(start);
    assert.deepEqual(successor.packet, successorPayload);
    successor.created();
    successor.complete();
    assert.equal((await valid.done).at(-1).response.id, successor.responseId);
    assert.equal(resumed.proxy.status().counters.actualCompletions, 1);
    await resumed.send(exact).done;
    assert.equal(resumed.calls.length, start + 1, "the same results cannot start the successor twice");
  });
}

test("receipt or handoff save failure closes conservatively", { timeout: 8000 }, async context => {
  for (const mode of ["tool receipt", "handoff"]) {
    await context.test(mode, async nested => {
      const state = await fixture(nested, { save: snapshot => {
        const record = snapshot.entries[0]?.[1];
        if (mode === "tool receipt" ? record?.continuation?.tools.length : record?.clientContinuation) {
          throw new Error("synthetic persistence failure");
        }
      } });
      const client = state.send();
      const original = await state.call(0);
      original.created();
      original.item("done", fn, 0);
      if (mode === "handoff") {
        await until(() => client.received.some(event => event.item?.id === fn.id), "persisted tool was not delivered");
        original.disconnect("reset");
      }
      const events = await client.done;
      assert.equal(events.at(-1).type, "response.failed");
      assert.equal(events.some(marker), false);
      assert.equal(events.some(event => event.item?.id === fn.id), mode === "handoff");
      assert.equal(entry(state).requiresReconciliation, true);
      assert.equal(entry(state).clientContinuation, undefined);
      await state.send({ ...payload, input: [user, fn, resultFor(fn)] }).done;
      assert.equal(state.calls.length, 1);
    });
  }
});

test("zero output and wholly staged tool fragments keep the existing safe retry", { timeout: 8000 }, async context => {
  for (const mode of ["empty", "partial tool"]) {
    await context.test(mode, async nested => {
      const state = await fixture(nested);
      const client = state.send();
      const original = await state.call(0);
      original.created();
      if (mode === "partial tool") {
        original.item("added", { ...fn, status: "in_progress", arguments: "" }, 0);
        original.send({ type: "response.function_call_arguments.delta", output_index: 0, item_id: fn.id, delta: '{"message":' });
      }
      await until(() => state.events.some(event => event.type === (mode === "empty" ? "upstream_response_started" : "tool_call_observed")),
        "original synthetic prelude not observed");
      original.disconnect("reset");
      const second = await state.call(1);
      assert.deepEqual(second.packet, payload);
      second.created();
      second.complete();
      const events = await client.done;
      assert.equal(events.some(event => marker(event) || event.item?.id === fn.id || event.item_id === fn.id), false);
      assert.equal(events.filter(event => event.type === "response.created").length, 1);
      assert.equal(events.at(-1).response.id, second.responseId);
    });
  }
});

test("text, hosted work, and requests without an eligible persistent binding never get tool handoff", { timeout: 10000 }, async context => {
  for (const mode of ["text", "hosted", "store", "background", "untracked", "incremental", "no state sink"]) {
    await context.test(mode, async nested => {
      const state = await fixture(nested, { persist: mode !== "no state sink", maxConsecutiveAttempts: 1 });
      const packet = { ...payload, ...(mode === "store" ? { store: true }
        : mode === "background" ? { background: true } : mode === "incremental" ? { previous_response_id: "resp_prior" } : {}) };
      const client = state.send(packet, { tracked: mode !== "untracked" });
      if (mode === "untracked") {
        assert.equal((await client.done).some(marker), false);
        assert.equal(client.status(), 400);
        assert.equal(state.calls.length, 0);
        return;
      }
      const original = await state.call(0);
      original.created();
      if (mode === "hosted") original.item("added", { type: "mcp_call", id: "mcp_fixture", name: "never_called", status: "in_progress" }, 0);
      const withText = ["text", "incremental", "no state sink"].includes(mode);
      if (withText) original.item("done", message, 0);
      if (mode !== "text") original.item("done", fn, mode === "hosted" || withText ? 1 : 0);
      original.disconnect("eof");
      const events = await client.done;
      assert.equal(events.some(marker), false);
      if (mode !== "text") assert.equal(events.some(event => event.item?.id === fn.id), false);
      if (mode === "text") assert.equal(events.some(event => event.item?.id === message.id), true);
      if (["text", "hosted", "store", "background", "incremental"].includes(mode)) assert.equal(entry(state).requiresReconciliation, true);
      assert.equal(state.calls.length, 1);
    });
  }
});

for (const mode of ["text", "tool"]) test("HTTP hides unfinished arguments after completed " + mode, { timeout: 6000 }, async context => {
  const state = await fixture(context);
  const first = state.send();
  const initial = await state.call(0);
  initial.created();
  initial.item("done", reasoning, 0);
  initial.item("done", message, 1);
  if (mode === "tool") initial.item("done", fn, 2);
  initial.item("added", { ...custom, status: "in_progress", input: "" }, 3);
  initial.send({ type: "response.custom_tool_call_input.delta", output_index: 3, item_id: custom.id, delta: "unfinished" });
  await until(() => first.received.some(event => event.item?.id === (mode === "tool" ? fn.id : message.id)), "earlier item delivered");
  initial.disconnect("reset");
  const events = await first.done;
  assert.equal(events.some(frame => frame.item?.id === custom.id || frame.item_id === custom.id), false);
  assert.equal(events.at(-1).type, mode === "tool" ? "response.completed" : "response.failed");
  assert.ok(entry(state).clientContinuation);
  const input = [user, reasoning, message, ...(mode === "tool" ? [fn, resultFor(fn)] : [])];
  const resumed = state.send({ ...payload, input });
  const next = await state.call(1);
  assert.deepEqual(next.packet.input, input);
  next.created();
  next.complete();
  assert.equal((await resumed.done).at(-1).type, "response.completed");
  assert.equal(state.calls.length, 2);
});

test("disk-backed HTTP accepts both interleaved receipts, never just a suffix", { timeout: 12000 }, async context => {
  const state = await fixture(context, { maxBufferedRequestBytes: 1024 });
  const history = [{ ...user, content: [{ type: "input_text", text: "test.".repeat(8192) }] }];
  const packet = { ...payload, input: history };
  const first = state.send(packet);
  const request = await state.call(0);
  request.created();
  request.item("added", { ...fn, arguments: "", status: "in_progress" }, 0);
  request.item("added", { ...custom, input: "", status: "in_progress" }, 1);
  request.item("done", fn, 0);
  request.item("done", custom, 1);
  await until(() => first.received.filter(event => event.type === "response.output_item.done").length === 2,
    "the two complete tools must both be delivered");
  request.disconnect("reset");
  assert.ok((await first.done).some(marker));
  assert.ok(state.events.some(event => event.type === "request_body_source_ready"));
  const suffix = [fn, custom, resultFor(custom), clock, resultFor(fn)];
  await state.send({ ...packet, input: [user, ...suffix] }).done;
  assert.equal(state.calls.length, 1);
  const next = state.send({ ...packet, input: [...history, ...suffix] });
  const successor = await state.call(1);
  successor.created();
  successor.complete();
  assert.equal((await next.done).at(-1).response.id, successor.responseId);
  assert.equal(state.calls.length, 2);
});

test("embedded dynamic tools must actually be delivered before HTTP can hand off to the next call", async context => {
  const state = await fixture(context);
  const declaration = { type: "additional_tools", id: "at_fixture", role: "developer",
    tools: [{ type: "namespace", name: "functions", tools: [{ type: "custom", name: "exec" }] }] };
  const packet = { model: payload.model, store: false, stream: true, input: [declaration, user], tool_choice: "auto" };
  const client = state.send(packet);
  const request = await state.call(0);
  request.created();
  request.item("done", message, 0);
  request.item("added", { ...fn, arguments: "", status: "in_progress" }, 1);
  request.item("done", fn, 1);
  await until(() => client.received.some(event => event.type === "response.output_item.done" && event.item?.id === fn.id),
    "dynamic tool completion was withheld");
  request.disconnect("reset");
  assert.equal((await client.done).filter(marker).length, 1);
  const follow = state.send({ ...packet, input: [...packet.input, message, fn, { ...resultFor(fn), id: "fco_dynamic" }, clock] });
  const next = await state.call(1);
  next.created();
  next.complete();
  assert.equal((await follow.done).at(-1).response.id, next.responseId);
  assert.equal(state.calls.length, 2);
});

for (const published of [true, false]) test("a matching reported HTTP tool does not publish a second stop notice or allow execution; published=" + published, async context => {
  const state = await fixture(context);
  const first = state.send();
  const original = await state.call(0);
  original.created();
  if (published) original.item("done", fn, 0);
  original.item("added", { type: "mcp_call", id: "remote", name: "fixture", status: "in_progress" }, Number(published));
  original.item("done", { type: "mcp_call", id: "remote", name: "fixture", status: "completed", output: "unknown" }, Number(published));
  if (!published) original.item("done", fn, 1);
  await until(() => first.received.some(event => event.item?.id === "remote"), "remote seen");
  original.disconnect("reset");
  const notices = events => events.filter(event => event.type === "response.output_text.delta").length;
  const frames = await first.done;
  assert.equal(frames.some(frame => frame.type === "response.output_item.done" && frame.item?.id === fn.id), published);
  assert.equal(notices(frames), 1);
  const prior = frames.find(frame => frame.type === "response.output_item.done" && frame.item?.id?.startsWith("msg_proxy_"));
  assert.ok(prior);
  const replay = { ...payload, input: [user, fn, prior.item, { ...resultFor(fn), id: "fco_test" }, clock] };
  assert.equal(notices(await state.send(replay).done), published ? 0 : 1);
  assert.equal(notices(await state.send({ ...payload, input: [user, fn, resultFor(fn), clock] }).done), published ? 0 : 1);
  assert.equal(notices(await state.send({ ...replay, input: [...replay.input, user] }).done), 1);
  assert.equal(state.calls.length, 1);
  assert.equal(entry(state).requiresReconciliation, true);
});

test("refusal, residual items, partial frames and client cancellation prevent handoff after a tool", { timeout: 10000 }, async context => {
  for (const mode of ["refusal", "residual tool", "residual text", "partial frame", "unterminated item", "cancel"]) {
    await context.test(mode, async nested => {
      const state = await fixture(nested);
      const client = state.send();
      const original = await state.call(0);
      original.created();
      original.item("done", fn, 0);
      await until(() => client.received.some(event => event.item?.id === fn.id), "earlier tool must be delivered");
      if (mode === "cancel") {
        client.client.destroy();
        await until(() => state.proxy.status().activeRequests === 0, "cancelled response was not released");
      } else {
        if (mode === "refusal") original.send({ type: "error", error: { code: "content_policy_violation" } });
        if (mode === "residual tool") {
          original.item("added", { ...custom, status: "in_progress", input: "" }, 1);
          original.item("added", { ...message, status: "in_progress", content: [] }, 2);
          await until(() => client.received.some(event => event.item?.id === custom.id), "interleaved residual item was not exposed");
        }
        if (mode === "residual text") {
          original.item("added", { ...message, status: "in_progress", content: [] }, 1);
          original.send({ type: "response.output_text.delta", output_index: 1, content_index: 0, item_id: message.id, delta: "unfinished" });
          await until(() => client.received.some(event => event.item_id === message.id), "residual text was not exposed");
        }
        if (mode === "partial frame") original.response.write('event: response.output_item.done\ndata: {"type":"response.');
        if (mode === "unterminated item") original.response.write("data: " + JSON.stringify({
          type: "response.output_item.done", response_id: original.responseId, output_index: 1, item: custom,
        }));
        original.disconnect("eof");
        assert.equal((await client.done).at(-1).type, "response.failed");
      }
      assert.equal(client.received.some(marker), false);
      assert.equal(client.received.some(event => event.type === "response.output_item.done" && event.item?.id === custom.id), false);
      assert.equal(entry(state).requiresReconciliation, true);
      assert.equal(state.calls.length, 1);
    });
  }
});

test("a genuine upstream completion still counts once and does not reissue the tool", { timeout: 6000 }, async context => {
  const state = await fixture(context);
  const client = state.send();
  const original = await state.call(0);
  original.created();
  original.item("done", fn, 0);
  await until(() => client.received.some(event => event.item?.id === fn.id), "tool must precede the genuine terminal");
  original.complete([fn]);
  const events = await client.done;
  assert.equal(events.some(marker), false);
  assert.equal(events.filter(event => event.type === "response.output_item.done").length, 1);
  assert.equal(events.at(-1).response.id, original.responseId);
  assert.equal(state.proxy.status().counters.actualCompletions, 1);
});
