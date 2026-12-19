import assert from "node:assert/strict";
import crypto from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createInnerProxyCoordinator } from "../src/inner-proxy-coordinator.mjs";
import { createInnerInternalMemoryRouter } from "../src/inner-internal-memory-router.mjs";

const { WebSocket, WebSocketServer } = createRequire(import.meta.url)("ws");
const responses = "/backend-api/codex/responses";
const metadataHeader = "x-codex-turn-metadata";
const clientMetadata = (turn, kind = "turn") => ({
  "x-openai-subagent": "memory_consolidation",
  [metadataHeader]: JSON.stringify({ thread_id: "memory-fixture", turn_id: turn, request_kind: kind,
    thread_source: "memory_consolidation", turn_trigger: "memory_consolidation" }),
});
const packet = turn => ({ model: "synthetic", client_metadata: clientMetadata(turn),
  input: [{ role: "user", content: "synthetic" }] });
const tool = { type: "function_call", call_id: "call_fixture", id: "fc_fixture",
  name: "local_probe", arguments: "{}", status: "completed" };
const created = { type: "response.created", response: { id: "resp_fixture", status: "in_progress", output: [] } };
const delivered = { type: "response.output_item.done", output_index: 0, item: tool };
const completed = { type: "response.completed", response: { id: "resp_fixture", status: "completed", output: [] } };

async function fixture(context, onUpstream, onHttp) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "memory-outcome-")));
  const calls = [];
  const closures = [];
  const upstream = http.createServer((request, response) => {
    request.resume();
    request.on("end", () => {
      calls.push("http");
      if (onHttp) onHttp(response, request);
      else response.end("unexpected");
    });
  });
  const sockets = new WebSocketServer({ server: upstream });
  sockets.on("connection", socket => {
    socket.on("error", () => {});
    socket.on("message", raw => {
      calls.push("ws");
      const payload = JSON.parse(raw);
      if (JSON.parse(payload.client_metadata[metadataHeader]).turn_id === "next") {
        socket.send(JSON.stringify(created));
        socket.send(JSON.stringify(completed));
      } else onUpstream(socket);
    });
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  const origin = "http://127.0.0.1:" + upstream.address().port;
  const environment = Object.fromEntries(Object.keys(process.env)
    .filter(key => /^(CODEX|OPENAI|MCP|MODEL_OBSERVER)_/u.test(key)).map(key => [key, ""]));
  Object.assign(environment, { MODEL_OBSERVER_ENABLED: "false", CODEX_MODEL_STREAM_PROXY_MANAGED_RECOVERY: "1",
    CODEX_MODEL_STREAM_PROXY_INCREMENTAL_WS: "1", CODEX_MODEL_STREAM_PROXY_NATIVE_WS_ENABLED: "1",
    CODEX_MODEL_STREAM_PROXY_WS_UPSTREAM_URL: origin.replace("http:", "ws:") + responses,
    CODEX_MODEL_STREAM_PROXY_DRAIN_TIMEOUT_MS: "1000" });
  const coordinator = createInnerProxyCoordinator({ ownerId: "memory-outcome", nativeSourceId: "fixture-native",
    checkpointRoot: root, upstreamOrigin: origin, environment });
  context.after(async () => {
    for (const socket of sockets.clients) socket.terminate();
    await coordinator.close();
    sockets.close();
    upstream.closeAllConnections();
    await new Promise(resolve => upstream.close(resolve));
    assert.ok(coordinator.status().workers.every(worker => !worker.alive));
    fs.rmSync(root, { recursive: true });
  });
  const source = fileURLToPath(new URL("../src/", import.meta.url));
  const hashes = Object.entries({ runner: "codex-model-stream-proxy-runner.mjs", core: "codex-model-stream-proxy.mjs",
    helper: "thread-recovery-handoff.mjs", control: "inner-runner-handoff-control.mjs" })
    .map(([name, file]) => [name, crypto.createHash("sha256").update(fs.readFileSync(path.join(source, file))).digest("hex")]);
  const endpoint = await coordinator.start({ runnerPath: path.join(source, "codex-model-stream-proxy-runner.mjs"),
    expectedHashes: Object.fromEntries(hashes) });
  const shared = coordinator.liveCodeParticipant().snapshot().state;
  const identity = { pid: 12345, parentPid: 23456, creationTime: "fixture", executablePath: "fixture", generation: "fixture" };
  const grants = [];
  const control = (method, params) => shared.dispatch("control", shared.defaultWorker, method, params);
  shared.internalMemoryRouter = createInnerInternalMemoryRouter({
    verifier: { verify: async () => ({ trusted: true, identity }), dispose() {} },
    getExpectedIdentity: Object.assign(async () => identity, { isCurrent: current => current === identity }),
    getDefaultWorker: () => shared.defaultWorker, isWorkerAlive: worker => worker.child.connected, isClosing: () => shared.closing,
    control(worker, method, params) {
      assert.equal(worker, shared.defaultWorker);
      if (method === "authorizeInternalMemory") grants.push(params.grant.operationId);
      return control(method, params);
    },
  });
  const target = "127.0.0.1:" + endpoint.port + responses;
  return {
    grants, calls, closures, status: () => control("internalMemoryStatus", {}),
    async ws(turn) {
      const client = new WebSocket("ws://" + target);
      const events = [];
      const done = new Promise((resolve, reject) => {
        const timer = setTimeout(() => { client.terminate(); reject(new Error("missing terminal")); }, 5000);
        client.on("error", reject);
        client.on("message", data => {
          const event = JSON.parse(data);
          events.push(event);
          if (event.type === "response.completed") client.close();
        });
        client.once("close", code => { clearTimeout(timer); closures.push(code); resolve(events); });
      });
      client.on("open", () => client.send(JSON.stringify({ ...packet(turn), type: "response.create" })));
      return done;
    },
    async post(turn, input = packet(turn).input, compact = false) {
      const metadata = clientMetadata(turn, compact ? "compaction" : "turn");
      const response = await fetch("http://" + target + (compact ? "/compact" : ""), { method: "POST", signal: AbortSignal.timeout(5000),
        headers: { "content-type": "application/json", ...metadata },
        body: JSON.stringify({ ...packet(turn), input, client_metadata: metadata, stream: !compact }) });
      return { status: response.status, body: await response.text() };
    },
  };
}

for (const withTool of [true, false]) {
  test("undecided memory step stops WS and HTTP replay; tool delivered: " + withTool, async context => {
    const state = await fixture(context, socket => {
      socket.send(JSON.stringify(created));
      if (withTool) socket.send(JSON.stringify(delivered));
      socket.terminate();
    });
    const first = await state.ws("original");
    const repeat = await state.ws("original");
    const fallback = await state.post("original");
    assert.deepEqual(state.calls, ["ws"]);
    assert.equal((await state.status()).unknown, 1);
    assert.equal(first.filter(event => event.type === delivered.type).length, Number(withTool));
    assert.deepEqual([first.at(-1)?.status, repeat.at(-1)?.status, fallback.status], [400, 400, 400]);
    assert.deepEqual(state.closures, [1000, 1000]);
    assert.equal(new Set(state.grants).size, 1);
    for (const events of [first, repeat]) {
      assert.equal(events.filter(event => event.type === "error").length, 1);
      assert.equal(events.at(-1).error.code, "memory_result_unknown");
      assert.equal(events.at(-1).error.message, fallback.body);
      assert.ok(!events.some(event => event.type === "response.completed"));
    }
    assert.doesNotMatch(fallback.body, /503|reconnect|INTERNAL_|COORDINATOR_|127\.0\.0\.1|invalid_prompt/u);
    assert.equal((await state.ws("next")).at(-1)?.type, "response.completed");
    assert.deepEqual(state.calls, ["ws", "ws"]);
    assert.equal(new Set(state.grants).size, 2);
    assert.equal((await state.status()).unknown, 1);
  });
}

test("a running memory operation is not a terminal rejection, and it can still finish", async context => {
  const { promise, resolve } = Promise.withResolvers();
  const state = await fixture(context, socket => {
    socket.send(JSON.stringify(created));
    resolve(socket);
  });
  const running = state.ws("original");
  const socket = await Promise.race([promise, running.then(() => { throw new Error("upstream missing"); })]);
  assert.equal((await state.status()).sending, 1);
  const second = await state.post("original");
  assert.equal(second.status, 503);
  assert.equal((await state.status()).unknown, 0);
  socket.send(JSON.stringify(completed));
  assert.equal((await running).at(-1).type, "response.completed");
  assert.deepEqual(state.calls, ["ws"]);
});

test("a policy close after tool delivery keeps both the closure reason and the unresolved operation", async context => {
  const state = await fixture(context, socket => {
    socket.send(JSON.stringify(created));
    socket.send(JSON.stringify(delivered));
    socket.close(1008, "private upstream detail");
  });
  const events = await state.ws("original");
  const failure = events.at(-1);
  assert.equal(failure.error.code, "memory_connection_policy");
  assert.equal(failure.status, 400);
  assert.doesNotMatch(failure.error.message, /private upstream detail|invalid_prompt/u);
  assert.equal(events.filter(event => event.type === delivered.type).length, 1);
  assert.equal((await state.status()).unknown, 1);
  assert.equal((await state.post("original")).status, 400);
  assert.deepEqual(state.calls, ["ws"]);
});

test("a buffered memory compaction with a lost reply stops on the original HTTP request", async context => {
  const state = await fixture(context, socket => {
    socket.send(JSON.stringify(created));
    socket.send(JSON.stringify(completed));
  }, response => response.destroy());
  assert.equal((await state.ws("original")).at(-1).type, "response.completed");
  const compact = await state.post("original", undefined, true);
  assert.equal((await state.status()).unknown, 1);
  assert.deepEqual(state.calls, ["ws", "http"]);
  assert.equal(compact.status, 400);
  assert.equal((await state.post("original")).body, compact.body);
  assert.deepEqual(state.calls, ["ws", "http"]);
});

test("an explicit upstream authentication rejection during compaction is not a lost reply", async context => {
  const state = await fixture(context, socket => {
    socket.send(JSON.stringify(created));
    socket.send(JSON.stringify(completed));
  }, response => {
    response.writeHead(401, { "content-type": "application/json" });
    response.end(JSON.stringify({ error: { code: "invalid_api_key", message: "fixture only" } }));
  });
  assert.equal((await state.ws("original")).at(-1).type, "response.completed");
  const compact = await state.post("original", undefined, true);
  assert.equal(compact.status, 401);
  assert.doesNotMatch(compact.body, /停止自动重试|memory_result_unknown|fixture only/u);
  assert.deepEqual(state.calls, ["ws", "http"]);
});

test("the next turn can submit a genuine tool output while the earlier operation stays blocked", async context => {
  const seen = [];
  const state = await fixture(context, socket => {
    socket.send(JSON.stringify(created));
    socket.send(JSON.stringify(delivered));
    socket.terminate();
  }, (response, request) => {
    seen.push(JSON.parse(request.headers[metadataHeader]).turn_id);
    const responseId = "resp_next_" + seen.length;
    const output = seen.length === 1 ? [{ ...tool, call_id: "call_next", id: "fc_next" }] : [];
    response.writeHead(200, { "content-type": "text/event-stream" });
    const frame = { type: "response.completed", response: { id: responseId, status: "completed", output } };
    response.end("data: " + JSON.stringify(frame) + "\n\n");
  });
  assert.equal((await state.ws("original")).at(-1).error.code, "memory_result_unknown");
  const step = await state.post("continue");
  assert.equal(step.status, 200);
  const call = JSON.parse(step.body.trim().slice(6)).response.output[0];
  assert.equal(call.call_id, "call_next");
  const reply = await state.post("continue", [...packet("continue").input, call,
    { type: "function_call_output", call_id: call.call_id, output: "synthetic response" }]);
  assert.equal(reply.status, 200);
  assert.equal(JSON.parse(reply.body.trim().slice(6)).response.status, "completed");
  assert.equal((await state.post("original")).status, 400);
  assert.deepEqual(seen, ["continue", "continue"]);
  assert.deepEqual(state.calls, ["ws", "http", "http"]);
  const status = await state.status();
  assert.equal(status.unknown, 1);
  assert.equal(status.completed, 2);
});

for (const sendHeaders of [true, false]) {
  test("HTTP memory transport failure stops repeated attempts; stream opened: " + sendHeaders, async context => {
    const state = await fixture(context, socket => socket.terminate(), response => {
      if (!sendHeaders) { response.destroy(); return; }
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end([created, delivered].map(event => "data: " + JSON.stringify(event) + "\n\n").join(""));
    });
    const first = await state.post("original");
    assert.equal(first.status, sendHeaders ? 200 : 400);
    if (sendHeaders) assert.doesNotMatch(first.body, /response.completed/u);
    const retry = await state.post("original", [...packet("original").input, tool,
      { type: "function_call_output", call_id: tool.call_id, output: "synthetic output" }]);
    assert.equal(retry.status, 400);
    assert.doesNotMatch(retry.body, /COORDINATOR_|INTERNAL_|503|127\.0\.0\.1/u);
    assert.equal((await state.ws("original")).at(-1).error.code, "memory_result_unknown");
    assert.equal(new Set(state.grants).size, 1);
    assert.deepEqual(state.calls, ["http"]);
    assert.equal((await state.status()).unknown, 1);
    assert.equal((await state.ws("next")).at(-1).type, "response.completed");
  });
}
