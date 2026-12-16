import assert from "node:assert/strict";
import crypto from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const sourceRoot = process.env.CAPACITY_TEST_SOURCE_ROOT ?? fileURLToPath(new URL("../src/", import.meta.url));
const { createInnerProxyCoordinator } = await import(pathToFileURL(path.join(sourceRoot, "inner-proxy-coordinator.mjs")));
const { createInnerNativeTurnSource } = await import(pathToFileURL(path.join(sourceRoot, "inner-native-turn-source.mjs")));
const hash = bytes => crypto.createHash("sha256").update(bytes).digest("hex");
const frame = event => `data: ${JSON.stringify(event)}\n\n`;

test("managed HTTP: an accepted empty overload is retried without sending a synthetic root completion",
  { timeout: 55000 }, async context => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "http-capacity-turn-"));
    const requests = [];
    const events = [];
    const upstream = http.createServer(async (request, response) => {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      requests.push({ at: performance.now(), hash: hash(Buffer.concat(chunks)) });
      response.writeHead(200, { "content-type": "text/event-stream" });
      const id = "test-response-" + requests.length;
      response.write(frame({ type: "response.created", response: { id, status: "in_progress", output: [] } }));
      if (requests.length === 1) {
        response.write(frame({ type: "response.in_progress", response: { id, status: "in_progress", output: [] } }));
        response.write(frame({ type: "ping" }));
        response.end(frame({ type: "response.failed", response: { id, status: "failed", output: [],
          error: { code: "server_is_overloaded", message: "Selected model is at capacity" } } }));
      } else {
        response.write(frame({ type: "response.output_text.delta", response_id: id, output_index: 0,
          item_id: "ok-message", content_index: 0, delta: "recovered locally" }));
        response.end(frame({ type: "response.completed", response: { id, status: "completed", output: [] } }));
      }
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const identity = Object.freeze({ generation: "fixture" });
    const coordinator = createInnerProxyCoordinator({
      mode: "isolated", ownerId: "http-capacity-test", nativeSourceId: "http-capacity-client",
      checkpointRoot: root, upstreamOrigin: `http://127.0.0.1:${upstream.address().port}`,
      environment: { MODEL_OBSERVER_ENABLED: "false", CODEX_MODEL_STREAM_PROXY_MANAGED_RECOVERY: "1",
        CODEX_MODEL_STREAM_PROXY_INCREMENTAL_WS: "0", CODEX_MODEL_STREAM_PROXY_INCREMENTAL_IMAGES: "0",
        CODEX_MODEL_STREAM_PROXY_NATIVE_WS_ENABLED: "1", CODEX_MODEL_STREAM_PROXY_HEARTBEAT_INTERVAL_MS: "100" },
      getExpectedNativeIdentity: Object.assign(async () => identity, { isCurrent: current => current === identity }),
      onEvent: event => events.push(event),
    });
    context.after(async () => {
      await coordinator.close();
      upstream.closeAllConnections();
      await new Promise(resolve => upstream.close(resolve));
      assert.equal(coordinator.liveCodeParticipant().snapshot().state.rootBodyBudget.status().usedBytes, 0);
      assert.equal(path.dirname(fs.realpathSync(root)), fs.realpathSync(os.tmpdir()));
      assert.ok(path.basename(root).startsWith("http-capacity-turn-"));
      fs.rmSync(root, { recursive: true, maxRetries: 3, retryDelay: 100 });
      assert.equal(fs.existsSync(root), false);
    });
    const names = { runner: "codex-model-stream-proxy-runner.mjs", core: "codex-model-stream-proxy.mjs",
      helper: "thread-recovery-handoff.mjs", control: "inner-runner-handoff-control.mjs" };
    const endpoint = await coordinator.start({ runnerPath: path.join(sourceRoot, names.runner),
      expectedHashes: Object.fromEntries(Object.entries(names).map(([name, file]) => [name, hash(fs.readFileSync(path.join(sourceRoot, file)))])) });
    const native = createInnerNativeTurnSource({ sourceId: "http-capacity-client", coordinator });
    const threadId = "http-capacity-thread", turnId = "http-capacity-turn";
    await native.observe({ method: "turn/started", recoveryConnectionGeneration: "fixture",
      params: { threadId, turn: { id: turnId } } });
    const payload = { model: "synthetic", stream: true, store: false, input: [
      { role: "user", content: "synthetic input" },
      { type: "function_call", name: "prior", arguments: "{}", call_id: "prior-call" },
      { type: "function_call_output", call_id: "prior-call", output: "prior result" }
    ] };
    payload.input[0].content += "a".repeat(2_700_592 - Buffer.byteLength(JSON.stringify(payload)));
    const body = JSON.stringify(payload);
    const response = await fetch(`http://127.0.0.1:${endpoint.port}/backend-api/codex/responses`, {
      method: "POST", headers: { "content-type": "application/json", accept: "text/event-stream",
        "x-codex-turn-metadata": JSON.stringify({ request_kind: "turn", thread_id: threadId, turn_id: turnId }) },
      body, signal: AbortSignal.timeout(45000)
    });
    const text = await response.text();
    const worker = coordinator.status().workers.find(item => item.alive);
    const diagnostics = fs.readFileSync(path.join(root, worker.workerId, "codex-model-stream-proxy.jsonl"), "utf8")
      .trim().split(/\r?\n/u).map(line => JSON.parse(line));
    const finishes = diagnostics.filter(row => row.type === "upstream_attempt_finished");
    const rootTerminals = events.filter(event => event.type === "root_model_response_finished");
    context.diagnostic(JSON.stringify({ requests: requests.length, nativeRetrySignal: diagnostics.some(row => row.type === "native_retry_signal"),
      upstream: finishes.map(row => [row.reason, row.kind, row.acceptance]), status: response.status,
      finalFromRoot: text.includes("msg_proxy_root_"), rootTerminals: rootTerminals.length,
      retryAfterMs: Math.round(requests[1]?.at - requests[0]?.at), bytes: Buffer.byteLength(body) }));
    assert.equal(requests.length, 2);
    assert.equal(diagnostics.some(row => row.type === "native_retry_signal"), false);
    assert.deepEqual(finishes.map(row => row.kind), ["retryable_failure", "completed"]);
    assert.ok(requests[1].at - requests[0].at >= 29500);
    assert.ok(requests.every(item => item.hash === hash(body)));
    assert.equal(rootTerminals.length, 0);
    assert.equal(new Set(finishes.map(row => row.requestId)).size, 1);
    assert.match(text, /recovered locally/u);
    assert.doesNotMatch(text, /msg_proxy_root_|未自动重发|test-response-1/u);
    assert.equal(text.match(/"type":"response\.completed"/gu)?.length, 1);
    await native.observe({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "completed" } } });
  });
