import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import { WebSocket, WebSocketServer } from "ws";
import { CodexAppServerProxy } from "../src/codex-app-server-proxy.mjs";

test("desktop loopback hides local admission details without hiding retry or changing the failed turn", { timeout: 5000 }, async context => {
  const events = [];
  const upstream = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  let desktop;
  let proxy;
  context.after(async () => {
    desktop?.terminate();
    await proxy?.close();
    for (const socket of upstream.clients) socket.terminate();
    await new Promise(resolve => upstream.close(resolve));
  });
  await once(upstream, "listening");
  const accepted = once(upstream, "connection");
  proxy = new CodexAppServerProxy({ upstreamUrl: `ws://127.0.0.1:${upstream.address().port}`,
    controlToken: "local-coordinator-display-fixture", onEvent: event => events.push(event) });
  proxy.downstreamPort = 0;
  proxy.controlPort = 0;
  await proxy.start();
  desktop = new WebSocket(`ws://127.0.0.1:${proxy.websocketServer.address().port}`);
  const frames = [];
  const drain = new Promise((resolve, reject) => {
    desktop.once("error", reject);
    desktop.on("message", bytes => {
      const frame = bytes.toString();
      if (JSON.parse(frame).method === "fixture/drain") resolve();
      else frames.push(frame);
    });
  });
  await once(desktop, "open");
  const [native] = await accepted;

  const identity = { threadId: "fixture-thread", turnId: "fixture-turn" };
  const url = "http://127.0.0.1:42001/responses";
  const rawHttp = `unexpected status 503 Service Unavailable: COORDINATOR_REQUEST_NOT_ACCEPTED, url: ${url}`;
  const rawWs = "unexpected status 503 Service Unavailable: The local WebSocket connection must be re-established., url: "
    + "ws://127.0.0.1:42001/responses";
  const codexErrorInfo = { responseStreamDisconnected: { httpStatusCode: 503 } };
  const notification = (method, params) => ({ jsonrpc: "2.0", method, params });
  const retry = (error, willRetry = true) => notification("error", { ...identity, willRetry, error });
  const item = { type: "agentMessage", id: "saved-message", text: rawHttp };
  const started = notification("turn/started", { ...identity, turn: { id: identity.turnId, items: [], status: "inProgress", error: null } });
  const firstRetry = retry({ message: "Reconnecting... 1/5", additionalDetails: rawWs, codexErrorInfo });
  const secondRetry = retry({ message: `Reconnecting... 2/5: ${rawHttp}`, additionalDetails: rawHttp, codexErrorInfo });
  const unnumberedRetry = retry({ message: rawHttp, additionalDetails: null, codexErrorInfo: "other" });
  const retainOnly = retry({ message: rawHttp, additionalDetails: null, codexErrorInfo }, false);
  const completed = notification("turn/completed", { ...identity, turn: { id: identity.turnId,
    items: [item], status: "failed", error: { message: rawHttp, additionalDetails: rawWs, codexErrorInfo } } });
  const unrelatedRetry = retry({ message: "Reconnecting... 3/5", additionalDetails: "unexpected status 503 Service Unavailable, url: https://example.invalid/responses",
    codexErrorInfo });
  const unrelatedTerminal = notification("turn/completed", { ...identity, turn: { id: "another-turn", items: [], status: "failed",
    error: { message: "unexpected status 503 Service Unavailable, url: https://example.invalid/responses", additionalDetails: null } } });
  const unrelatedPayload = notification("item/completed", { ...identity, item });
  const largeItem = { ...item, text: "saved:" + "x".repeat(4 * 1024 * 1024) + rawHttp };
  const largeTerminal = notification("turn/completed", { ...identity, turn: { ...completed.params.turn, items: [largeItem] } });
  const largeRetry = retry({ message: "Reconnecting... 5/5", additionalDetails: rawWs + "x".repeat(4 * 1024 * 1024), codexErrorInfo });
  const localWithoutCode = retry({ message: "Reconnecting... 3/5", additionalDetails: `unexpected status 503 Service Unavailable, url: ${url}`, codexErrorInfo });
  const largeUnrelated = notification("turn/completed", { ...identity, turn: { ...unrelatedTerminal.params.turn, items: [largeItem] } });
  const fallback = notification("warning", { ...identity, message: "Falling back from WebSockets to HTTPS transport. " + rawWs });
  const largeFallback = notification("warning", { ...fallback.params, history: largeItem.text });
  const otherWarning = notification("warning", { ...identity, message: "Unrelated warning" });
  const shortFailure = notification("turn/completed", { ...identity, turn: { ...largeTerminal.params.turn,
    error: { message: "COORDINATOR_REQUEST_NOT_ACCEPTED", additionalDetails: null, codexErrorInfo } } });
  const memoryFailure = (code, message, items = []) => notification("turn/completed", {
    ...identity, turn: { id: identity.turnId, items, status: "failed", error: {
      message: JSON.stringify({ type: "error", status: 400, error: { type: "invalid_request_error", code, message } }),
      additionalDetails: null, codexErrorInfo: "other",
    } },
  });
  const unknown = "这一步的执行结果还无法确认，已停止自动重试，避免重复执行。";
  const policy = "上游按连接策略关闭了会话，执行结果仍待核实，已停止自动重试。";
  const unknownStop = memoryFailure("memory_result_unknown", unknown);
  const policyStop = memoryFailure("memory_connection_policy", policy, [largeItem]);
  const unrelatedMemory = memoryFailure("memory_result_unknown", "different service");

  for (const frame of [started, firstRetry, secondRetry, unnumberedRetry, retainOnly, completed,
    unrelatedRetry, unrelatedTerminal, unrelatedPayload, largeTerminal, largeRetry, localWithoutCode, largeUnrelated,
    fallback, largeFallback, otherWarning, shortFailure, unknownStop, policyStop, unrelatedMemory]) {
    native.send(JSON.stringify(frame, null, 2));
  }
  native.send(JSON.stringify(notification("fixture/drain", {})));
  await drain;

  assert.equal(frames.length, 19);
  assert.equal(frames[0], JSON.stringify(started, null, 2));
  for (const [index, count] of [[1, 1], [2, 2]]) {
    const result = JSON.parse(frames[index]);
    assert.deepEqual(result, retry({ message: `Reconnecting... ${count}/5`, additionalDetails: null, codexErrorInfo }));
  }
  assert.deepEqual(JSON.parse(frames[3]), retry({ message: "本机暂未接入，正在重连。", additionalDetails: null, codexErrorInfo: "other" }));
  assert.deepEqual(JSON.parse(frames[4]), { ...completed, params: { ...completed.params, turn: { ...completed.params.turn,
    error: { message: "本机模型服务未能接入本次请求，已有内容已保留。", additionalDetails: null, codexErrorInfo } } } });
  assert.deepEqual(frames.slice(5, 8), [unrelatedRetry, unrelatedTerminal, unrelatedPayload].map(frame => JSON.stringify(frame, null, 2)));
  const largeResult = JSON.parse(frames[8]).params.turn;
  assert.deepEqual(largeResult.error, JSON.parse(frames[4]).params.turn.error);
  assert.equal(largeResult.status, "failed");
  assert.equal(largeResult.items[0].text === largeItem.text, true);
  for (const [index, count] of [[9, 5], [10, 3]]) {
    const error = JSON.parse(frames[index]).params.error;
    assert.equal(error.additionalDetails === null, true);
    assert.equal(error.message, `Reconnecting... ${count}/5`);
    assert.deepEqual(error.codexErrorInfo, codexErrorInfo);
  }
  assert.equal(frames[11] === JSON.stringify(largeUnrelated, null, 2), true);
  for (const index of [12, 13]) {
    const warning = JSON.parse(frames[index]);
    assert.equal(warning.method, "warning");
    assert.equal(warning.params.message, "本机长连接暂时接不上，正在改用 HTTP 继续。");
    assert.equal(warning.params.turnId, identity.turnId);
  }
  assert.equal(JSON.parse(frames[13]).params.history === largeItem.text, true);
  assert.equal(frames[14], JSON.stringify(otherWarning, null, 2));
  assert.ok(Buffer.byteLength(frames[15]) <= Buffer.byteLength(JSON.stringify(shortFailure, null, 2)));
  const shortResult = JSON.parse(frames[15]).params.turn;
  assert.equal(shortResult.status, "failed");
  assert.match(shortResult.error.message, /本机/u);
  assert.equal(shortResult.items[0].text === largeItem.text, true);
  for (const [index, expected] of [[16, unknown], [17, policy]]) {
    const result = JSON.parse(frames[index]).params.turn;
    assert.equal(result.status, "failed");
    assert.deepEqual(result.error, { message: expected, additionalDetails: null, codexErrorInfo: "other" });
  }
  assert.equal(JSON.parse(frames[17]).params.turn.items[0].text === largeItem.text, true);
  assert.equal(frames[18], JSON.stringify(unrelatedMemory, null, 2));
  assert.equal(events.filter(event => event.type === "desktop_model_failure_retained").length, 1);
});
