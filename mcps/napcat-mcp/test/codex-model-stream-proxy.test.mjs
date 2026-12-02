import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import { once } from "node:events";
import zlib from "node:zlib";
import {
  classifyCodexModelRequest,
  createCodexModelStreamProxy,
  isMeaningfulResponsesSseFrame,
} from "../src/codex-model-stream-proxy.mjs";

function metadataHeader(requestKind = "turn", threadId = "thread-test") {
  return JSON.stringify({ request_kind: requestKind, thread_id: threadId, turn_id: "turn-test" });
}

function sse(event) {
  return `data: ${JSON.stringify(event)}\n\n`;
}

async function listen(server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return server.address().port;
}

async function request(port, body, options = {}) {
  const json = Buffer.from(JSON.stringify(body));
  const payload = options.contentEncoding === "gzip"
    ? zlib.gzipSync(json)
    : options.contentEncoding === "zstd"
      ? zlib.zstdCompressSync(json)
      : json;
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: "127.0.0.1",
      port,
      path: options.path ?? "/backend-api/codex/responses",
      method: "POST",
      headers: {
        "content-type": "application/json",
        "content-length": String(payload.length),
        ...(options.contentEncoding ? { "content-encoding": options.contentEncoding } : {}),
        "x-codex-turn-metadata": metadataHeader(options.requestKind ?? "turn", options.threadId),
        authorization: "Bearer secret-test-token",
      },
    }, (res) => {
      const chunks = [];
      let settled = false;
      const finish = (aborted = false) => {
        if (settled) return;
        settled = true;
        resolve({ statusCode: res.statusCode, body: Buffer.concat(chunks).toString("utf8"), headers: res.headers, aborted });
      };
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => finish(false));
      res.on("aborted", () => finish(true));
      res.on("error", reject);
    });
    req.once("error", reject);
    req.end(payload);
  });
}

test("request classification uses x-codex-turn-metadata and guards resumable turn kinds", () => {
  assert.deepEqual(classifyCodexModelRequest({ headers: { "x-codex-turn-metadata": metadataHeader("turn") } }).requestKind, "turn");
  assert.equal(classifyCodexModelRequest({ headers: { "x-codex-turn-metadata": metadataHeader("turn") } }).guarded, true);
  assert.equal(classifyCodexModelRequest({ headers: { "x-codex-turn-metadata": metadataHeader("compaction") } }).guarded, true);
  assert.equal(classifyCodexModelRequest({ headers: {} }).guarded, false);
});

test("late output from a timed out stored attempt is discarded and stops blind replay via reconciliation", async (t) => {
  let attempts = 0;
  let delayed;
  const upstream = http.createServer((req, res) => {
    attempts += 1;
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(sse({ type: "response.in_progress" }));
    delayed = setTimeout(() => {
      if (!res.destroyed) {
        res.write(sse({ type: "response.output_text.delta", delta: "OLD" }));
        res.end(sse({ type: "response.completed" }));
      }
    }, 300);
  });
  const upstreamPort = await listen(upstream);
  const proxy = createCodexModelStreamProxy({ port: 0, upstreamOrigin: `http://127.0.0.1:${upstreamPort}`, firstProgressTimeoutMs: 80, progressIdleTimeoutMs: 80, fastRetryDelayMs: 0 });
  await proxy.start();
  t.after(async () => { clearTimeout(delayed); await proxy.stop(); upstream.closeAllConnections?.(); upstream.close(); });
  const first = await request(proxy.status().port, { stream: true, store: true, tools: [] }, { turnId: "late-out" });
  assert.equal(attempts, 1);
  assert.doesNotMatch(first.body, /OLD/u);
  assert.match(first.body, /上游是否完成了本次请求仍待核对.*停止自动重发/u);
});

test("a stream that already exposed text ends for a native retry without losing the streamed text", async (t) => {
  let attempts = 0;
  const events = [];
  const upstream = http.createServer((req, res) => {
    attempts += 1;
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(sse({ type: "response.output_text.delta", delta: "visible" }));
    setTimeout(() => res.destroy(new Error("simulated disconnect")), 10);
  });
  const upstreamPort = await listen(upstream);
  const proxy = createCodexModelStreamProxy({ port: 0, upstreamOrigin: `http://127.0.0.1:${upstreamPort}`, firstProgressTimeoutMs: 40, onEvent: (event) => events.push(event) });
  await proxy.start();
  t.after(async () => { await proxy.stop(); upstream.closeAllConnections?.(); upstream.close(); });

  const result = await request(proxy.status().port, { stream: true, tools: [{ type: "function", name: "safe" }] });
  await new Promise((resolve) => setTimeout(resolve, 70));
  assert.equal(result.aborted, false);
  assert.equal(attempts, 1);
  assert.match(result.body, /visible/u);
  assert.equal(events.filter((event) => event.type === "native_retry_signal").length, 0);
  assert.match(result.body, /上游是否完成了本次请求仍待核对.*停止自动重发/u);
});

test("SSE progress ignores status-only frames and accepts text, reasoning, tool arguments, and completion", () => {
  assert.equal(isMeaningfulResponsesSseFrame(sse({ type: "response.in_progress" }).trim()), false);
  assert.equal(isMeaningfulResponsesSseFrame(sse({ type: "response.output_text.delta", item_id: "metadata-only" }).trim()), false);
  assert.equal(isMeaningfulResponsesSseFrame(sse({ type: "response.output_text.delta", delta: "a" }).trim()), true);
  assert.equal(isMeaningfulResponsesSseFrame(sse({ type: "response.reasoning_summary_text.delta", delta: "r" }).trim()), true);
  assert.equal(isMeaningfulResponsesSseFrame(sse({ type: "response.function_call_arguments.delta", delta: "{}" }).trim()), true);
  assert.equal(isMeaningfulResponsesSseFrame(sse({ type: "response.completed" }).trim()), true);
});

test("ordinary turn records a retry signal and exposes only the client retry output", async (t) => {
  let attempts = 0;
  const upstream = http.createServer((req, res) => {
    attempts += 1;
    assert.equal(req.headers.authorization, "Bearer secret-test-token");
    assert.equal(req.headers["accept-encoding"], "identity");
    if (attempts === 1) {
      res.writeHead(503, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { code: "server_error", message: "temporary" } }));
      return;
    }
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(sse({ type: "response.output_text.delta", delta: "recovered" }) + sse({ type: "response.completed" }));
  });
  const upstreamPort = await listen(upstream);
  const events = [];
  const proxy = createCodexModelStreamProxy({
    port: 0,
    upstreamOrigin: `http://127.0.0.1:${upstreamPort}`,
    firstProgressTimeoutMs: 80, fastRetryDelayMs: 0,
    maxConsecutiveAttempts: 2,
    onEvent: (event) => events.push(event),
  });
  await proxy.start();
  t.after(async () => { await proxy.stop(); upstream.closeAllConnections?.(); upstream.close(); });

  const first = await request(proxy.status().port, { stream: true, tools: [{ type: "function", name: "safe" }] }, { threadId: "ordinary-retry-thread" });
  assert.equal(first.statusCode, 200);
  assert.equal(attempts, 1);
  assert.equal(events.filter((event) => event.type === "native_retry_signal").length, 1);
  const result = await request(proxy.status().port, { stream: true, tools: [{ type: "function", name: "safe" }] }, { threadId: "ordinary-retry-thread" });
  assert.equal(result.statusCode, 200);
  assert.equal(attempts, 2);
  assert.match(result.body, /recovered/u);
  assert.doesNotMatch(result.body, /"attempt":1/u);
  assert.equal(events.filter((event) => event.type === "retry_exhausted_completed_idle").length, 0);
});

test("concurrent healthy request is not delayed or cancelled by another stalled request", async (t) => {
  const attempts = new Map();
  const upstream = http.createServer((req, res) => {
    const key = req.headers["x-codex-turn-metadata"].includes("slow-thread") ? "slow" : "fast";
    attempts.set(key, (attempts.get(key) ?? 0) + 1);
    res.writeHead(200, { "content-type": "text/event-stream" });
    if (key === "fast" || attempts.get(key) === 2) {
      res.end(sse({ type: "response.output_text.delta", delta: key }) + sse({ type: "response.completed" }));
    } else {
      res.write(sse({ type: "response.in_progress" }));
    }
  });
  const upstreamPort = await listen(upstream);
  const proxy = createCodexModelStreamProxy({
    port: 0,
    upstreamOrigin: `http://127.0.0.1:${upstreamPort}`,
    firstProgressTimeoutMs: 1000,
    maxConsecutiveAttempts: 2,
  });
  await proxy.start();
  t.after(async () => { await proxy.stop(); upstream.closeAllConnections?.(); upstream.close(); });

  const slow = request(proxy.status().port, { stream: true, tools: [{ type: "function", name: "safe" }] }, { threadId: "slow-thread" });
  const started = Date.now();
  const fast = await request(proxy.status().port, { stream: true, tools: [{ type: "function", name: "safe" }] }, { threadId: "fast-thread" });
  assert.equal(fast.statusCode, 200);
  assert.ok(Date.now() - started < 750, "fast request including bounded inspection should complete before the slow watchdog fires");
  assert.match(fast.body, /fast/u);
  const slowFirst = await slow;
  assert.doesNotMatch(slowFirst.body, /slow/u);
  const slowResult = await request(proxy.status().port, { stream: true, tools: [{ type: "function", name: "safe" }] }, { threadId: "slow-thread" });
  assert.match(slowResult.body, /"delta":"slow"/u);
  assert.doesNotMatch(slowResult.body, /上游是否完成|proxy_operation_recovery_protected/u);
});

test("compaction uses native retry without ordinary idle completion while hosted turns use the guard", async (t) => {
  let attempts = 0;
  let turnAttempts = 0;
  let compactionAttempts = 0;
  const upstream = http.createServer((req, res) => {
    attempts += 1;
    const metadata = JSON.parse(req.headers["x-codex-turn-metadata"]);
    if (metadata.request_kind === "compaction") {
      compactionAttempts += 1;
      if (compactionAttempts === 1) {
        res.writeHead(503, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { code: "server_error", message: "temporary" } }));
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      const item = { type: "compaction", id: "real-compaction", encrypted_content: "opaque-summary" };
      res.end(sse({ type: "response.output_item.done", output_index: 0, item })
        + sse({ type: "response.completed", response: { id: "compact-result", status: "completed", output: [item] } }));
      return;
    }
    res.writeHead(200, { "content-type": "text/event-stream" });
    turnAttempts += 1;
    if (turnAttempts === 1) {
      res.write(sse({ type: "response.in_progress" }));
      res.write(sse({ type: "response.mcp_call.in_progress", item_id: "trusted-execution-marker" }));
      return;
    }
    res.end(sse({ type: "response.output_text.delta", delta: "recovered" }) + sse({ type: "response.completed" }));
  });
  const upstreamPort = await listen(upstream);
  const proxy = createCodexModelStreamProxy({
    port: 0,
    upstreamOrigin: `http://127.0.0.1:${upstreamPort}`,
    firstProgressTimeoutMs: 40,
    fastRetryDelayMs: 0,
    maxConsecutiveAttempts: 2,
  });
  await proxy.start();
  t.after(async () => { await proxy.stop(); upstream.closeAllConnections?.(); upstream.close(); });

  const compactFirst = await request(proxy.status().port, { stream: true, tools: [] }, { requestKind: "compaction" });
  assert.equal(compactFirst.statusCode, 200);
  const compact = await request(proxy.status().port, { stream: true, tools: [] }, { requestKind: "compaction" });
  assert.equal(compact.statusCode, 200);
  assert.equal(attempts, 2);
  assert.match(compact.body, /summary/u);
  assert.equal(proxy.status().counters.compactionInternalRetries, 0);
  const firstHosted = await request(proxy.status().port, { tools: [{ type: "web_search" }] }, { contentEncoding: "zstd", threadId: "hosted-thread" });
  assert.doesNotMatch(firstHosted.body, /recovered/u);
  const hosted = await request(proxy.status().port, { tools: [{ type: "web_search" }] }, { contentEncoding: "zstd", threadId: "hosted-thread" });
  assert.equal(hosted.statusCode, 200);
  assert.match(hosted.body, /上游是否完成了本次请求仍待核对.*停止自动重发/u);
  assert.equal(attempts, 3);
  assert.equal(turnAttempts, 1);
});

test("unary compact JSON preserves the real upstream output", async (t) => {
  const upstream = http.createServer((req, res) => {
    assert.match(req.url, /\/responses\/compact$/u);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({
      id: "compact-real",
      output: [{ type: "compaction", encrypted_content: "real compact output" }],
    }));
  });
  const upstreamPort = await listen(upstream);
  const proxy = createCodexModelStreamProxy({ port: 0, upstreamOrigin: `http://127.0.0.1:${upstreamPort}` });
  await proxy.start();
  t.after(async () => { await proxy.stop(); upstream.closeAllConnections?.(); upstream.close(); });

  const result = await request(
    proxy.status().port,
    { stream: false, tools: [] },
    { requestKind: "compaction", path: "/backend-api/codex/responses/compact" },
  );

  assert.equal(result.statusCode, 200);
  assert.match(result.body, /real compact output/u);
  assert.doesNotMatch(result.body, /网络重试|proxy_/u);
});

test("unary compact transient failure makes one upstream request and returns JSON 502", async (t) => {
  let attempts = 0;
  const upstream = http.createServer((_req, res) => {
    attempts += 1;
    res.writeHead(503, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { code: "server_error", message: "temporary failure" } }));
  });
  const upstreamPort = await listen(upstream);
  const proxy = createCodexModelStreamProxy({ port: 0, upstreamOrigin: `http://127.0.0.1:${upstreamPort}` });
  await proxy.start();
  t.after(async () => { await proxy.stop(); upstream.closeAllConnections?.(); upstream.close(); });

  const result = await request(
    proxy.status().port,
    { stream: false, tools: [] },
    { requestKind: "compaction", path: "/backend-api/codex/responses/compact" },
  );

  assert.equal(attempts, 1);
  assert.equal(result.statusCode, 502);
  assert.match(String(result.headers["content-type"]), /application\/json/u);
  assert.doesNotMatch(result.body, /response\.completed|response\.output_item/u);
});

test("stalled direct HTTP attempt with storage ends with a synthetic reconciliation completion without blind replay", async (t) => {
  let attempts = 0;
  const upstream = http.createServer((req, res) => {
    attempts += 1;
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(sse({ type: "response.in_progress" }));
  });
  const upstreamPort = await listen(upstream);
  const proxy = createCodexModelStreamProxy({ port: 0, upstreamOrigin: `http://127.0.0.1:${upstreamPort}`, firstProgressTimeoutMs: 60, fastRetryDelayMs: 0, progressIdleTimeoutMs: 60, maxConsecutiveAttempts: 2 });
  await proxy.start();
  t.after(async () => { await proxy.stop(); upstream.closeAllConnections?.(); upstream.close(); });
  const first = await request(proxy.status().port, { stream: true, store: true, tools: [] }, { turnId: "stalled-two" });
  assert.equal(first.statusCode, 200);
  assert.equal(attempts, 1);
  assert.match(first.body, /上游是否完成了本次请求仍待核对.*停止自动重发/u);
});
