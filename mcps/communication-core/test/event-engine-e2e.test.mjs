import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { startLiveFromConfig } from "../src/live-runtime.mjs";
import { renderHostMessage } from "../src/adapters/host-message.mjs";
import { AntigravityDeliveryAdapter } from "../src/adapters/antigravity.mjs";
import { CodexDeliveryAdapter } from "../src/adapters/codex.mjs";
import { CodexProxyTransport } from "../src/transports/codex-proxy.mjs";
import { WindsurfAcpDeliveryAdapter } from "../src/adapters/windsurf-acp.mjs";
import { validateMatchRule, evaluateMatch } from "../src/event-matcher.mjs";
import { createTimerProvider } from "../src/event-providers/timer.mjs";

const execFileAsync = promisify(execFile);
const emitScriptPath = fileURLToPath(new URL("../scripts/emit-event.mjs", import.meta.url));

async function waitFor(predicate, timeoutMs = 4000, intervalMs = 40) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, intervalMs));
  }
  return predicate();
}

async function createSdkClient(url, token, sharedFacade = true) {
  const transport = new StreamableHTTPClientTransport(new URL(url), {
    requestInit: {
      headers: {
        Authorization: `Bearer ${token}`,
        ...(sharedFacade ? { "X-Communication-Core-Shared-Facade": "1" } : {}),
      },
    },
  });
  const client = new Client({ name: "event-e2e-test-client", version: "1.0.0" });
  await client.connect(transport);
  return {
    client,
    async call(name, args) {
      return client.callTool({ name, arguments: args });
    },
    async close() {
      await client.close();
    },
  };
}

test("Plan 12 端到端总装：14工具、二级折叠+我的事件订阅、save_sender本机共享修复、四大源与CLI一行发射、when_idle永不消失与零泄漏关闭", async context => {
  const root = mkdtempSync(join(tmpdir(), "comm-core-event-e2e-"));
  const watchRoot = join(root, "watched");
  const outsideRoot = join(root, "outside");
  mkdirSync(watchRoot, { recursive: true });
  mkdirSync(outsideRoot, { recursive: true });

  // Local mock GitHub HTTP server supporting ETag 304 and issue/comment updates
  let githubIssues = [
    { number: 1, title: "Old Issue", body: "old body", state: "open", html_url: "https://github.com/sample/repo/issues/1", updated_at: "2026-12-01T00:00:00Z", user: { login: "alice" } },
  ];
  let githubEtag = "\"etag-v1\"";
  let githubCalls = 0;
  const ghServer = createServer((req, res) => {
    githubCalls += 1;
    if (req.url?.includes("/issues/comments")) {
      res.writeHead(200, { "Content-Type": "application/json", ETag: "\"etag-c1\"" });
      res.end("[]");
      return;
    }
    if (req.headers["if-none-match"] === githubEtag) {
      res.writeHead(304, { ETag: githubEtag });
      res.end();
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json", ETag: githubEtag });
    res.end(JSON.stringify(githubIssues));
  });
  await new Promise(resolve => ghServer.listen(0, "127.0.0.1", resolve));
  const ghPort = ghServer.address().port;
  const ghBaseUrl = `http://127.0.0.1:${ghPort}`;

  const addressBookPath = join(root, "shared-contacts.json");
  writeFileSync(addressBookPath, JSON.stringify({
    schema_version: 1,
    machine_id: "dev-e2e",
    groups: [
      { name: "本机维护对话", description: "核心维护" },
      { name: "MCP维护对话", parent: "本机维护对话", description: "MCP维护" },
    ],
    entries: [
      { id: "core-ag", alias: "交流核心反重力", group: "本机维护对话", target: { machine_id: "dev-e2e", host: "antigravity", surface: "desktop", conversation_id: "ag-main" } },
      { id: "mcp-mem", alias: "MemoryStoreMCP反重力", group: "MCP维护对话", target: { machine_id: "dev-e2e", host: "antigravity", surface: "desktop", conversation_id: "ag-mem" } },
    ],
  }), "utf8");

  const configPath = join(root, "live.config.json");
  const agToken = "ag-shared-token-e2e-123456";
  const codexToken = "codex-shared-token-e2e-654321";
  writeFileSync(configPath, JSON.stringify({
    adapter_mode: "live_test",
    host: "127.0.0.1",
    port: 0,
    local_machine_id: "dev-e2e",
    address_book_file: addressBookPath,
    multi_recipient_enabled: true,
    allowed_conversation_ids: ["ag-main", "codex-main"],
    adapters: [
      { id: "ag-adapter", kind: "antigravity" },
      { id: "codex-adapter", kind: "codex_proxy", connection_file: join(root, "unused.json") },
    ],
    principals: [
      {
        id: "authorized-antigravity-host",
        token: agToken,
        identity: { machine_id: "dev-e2e", host: "antigravity", surface: "desktop", conversation_id: "*" },
        caller_scope: { machine_id: "dev-e2e", host: "antigravity", surface: "desktop" },
        allowed_targets: [],
        allowed_target_scopes: [
          { machine_id: "dev-e2e", host: "antigravity", surface: "desktop" },
          { machine_id: "dev-e2e", host: "codex", surface: "desktop" },
        ],
        origin_kinds: ["agent_message"],
      },
      {
        id: "authorized-codex-host",
        token: codexToken,
        identity: { machine_id: "dev-e2e", host: "codex", surface: "desktop", conversation_id: "*" },
        caller_scope: { machine_id: "dev-e2e", host: "codex", surface: "desktop" },
        allowed_targets: [],
        allowed_target_scopes: [
          { machine_id: "dev-e2e", host: "antigravity", surface: "desktop" },
          { machine_id: "dev-e2e", host: "codex", surface: "desktop" },
        ],
        origin_kinds: ["agent_message"],
      },
    ],
    targets: [
      {
        machine_id: "dev-e2e", host: "antigravity", surface: "desktop", conversation_id: "ag-main",
        binding_id: "ag-main-bind", binding_generation: 1, adapter_id: "ag-adapter",
        capabilities: { next_model_boundary: true, when_idle: true }, evidence: "e2e",
      },
    ],
    conversation_routes: [
      { machine_id: "dev-e2e", host: "antigravity", surface: "desktop", adapter_id: "ag-adapter", capabilities: { next_model_boundary: true, when_idle: true } },
      { machine_id: "dev-e2e", host: "codex", surface: "desktop", adapter_id: "codex-adapter", capabilities: { next_model_boundary: true, when_idle: true } },
    ],
  }), "utf8");

  const delivered = [];
  let codexBusyRemaining = 2; // Simulate busy twice for when_idle persistence check!
  const agAdapter = () => ({
    async deliver({ message, delivery }) {
      delivered.push({ host: "antigravity", message, delivery });
      return { outcome: "accepted", delivery_id: delivery.delivery_id, target_key: delivery.target_key, evidence: { operation: "deliver", kind: "receipt" } };
    },
    async query({ delivery }) {
      return { outcome: "accepted", delivery_id: delivery.delivery_id, target_key: delivery.target_key, evidence: { operation: "query", kind: "receipt" } };
    },
    async close() {},
  });
  const codexAdapter = () => ({
    async deliver({ message, delivery }) {
      if (message.envelope.delivery_policy === "when_idle" && codexBusyRemaining > 0) {
        codexBusyRemaining -= 1;
        return { outcome: "busy", delivery_id: delivery.delivery_id, target_key: delivery.target_key, evidence: { operation: "deliver", kind: "receipt", retry_after_ms: 80 } };
      }
      delivered.push({ host: "codex", message, delivery });
      return { outcome: "accepted", delivery_id: delivery.delivery_id, target_key: delivery.target_key, evidence: { operation: "deliver", kind: "receipt" } };
    },
    async query({ delivery }) {
      return { outcome: "accepted", delivery_id: delivery.delivery_id, target_key: delivery.target_key, evidence: { operation: "query", kind: "receipt" } };
    },
    async close() {},
  });

  const stateDir = join(root, "state");
  const endpointFile = join(root, "endpoint.json");
  const service = await startLiveFromConfig({
    configPath,
    stateDir,
    endpointFile,
    factories: { antigravity: agAdapter, codex_proxy: codexAdapter },
    boards: {
      enabled: true,
      principalIds: ["authorized-antigravity-host", "authorized-codex-host"],
      superAdminIdentities: [{ machine_id: "dev-e2e", host: "antigravity", surface: "desktop", conversation_id: "ag-main" }],
    },
    events: {
      enabled: true,
      principalIds: ["authorized-antigravity-host", "authorized-codex-host"],
      allowedFileRoots: [watchRoot],
      githubApiBaseUrl: ghBaseUrl,
      tickMs: 50,
    },
  });

  const agSdk = await createSdkClient(service.url, agToken);
  const codexSdk = await createSdkClient(service.url, codexToken);
  context.after(async () => {
    await agSdk.close().catch(() => {});
    await codexSdk.close().catch(() => {});
    await service.close().catch(() => {});
    await new Promise(resolve => ghServer.close(resolve));
    rmSync(root, { recursive: true, force: true });
  });

  const agCaller = { machine_id: "dev-e2e", host: "antigravity", surface: "desktop", conversation_id: "ag-main" };
  const codexCaller = { machine_id: "dev-e2e", host: "codex", surface: "desktop", conversation_id: "codex-main" };

  // 1) MCP tools/list exposes all 14 tools including communication_events
  const listedTools = await agSdk.client.listTools();
  const toolNames = listedTools.tools.map(t => t.name);
  assert.equal(toolNames.length, 14);
  assert.ok(toolNames.includes("communication_events"));

  // 2) save_sender works for local shared-host model-to-model messages (fixing MemoryStore feedback!)
  const sendRes = await agSdk.call("communication_send_message", {
    caller: agCaller,
    target: codexCaller,
    text: "hello codex partner",
  });
  const sentMsgId = sendRes.structuredContent.message.message_id;
  await waitFor(() => delivered.some(d => d.message.message_id === sentMsgId));
  const savedSender = await codexSdk.call("communication_contacts", {
    caller: codexCaller,
    action: "save_sender",
    message_id: sentMsgId,
    alias: "我的AG搭档",
  });
  assert.equal(savedSender.isError ?? false, false, JSON.stringify(savedSender));
  assert.equal(savedSender.structuredContent.alias, "我的AG搭档");
  assert.equal(savedSender.structuredContent.target.conversation_id, "ag-main");

  // 3) Nested shared contact groups + rejection of group as event target
  const nestedL1 = await agSdk.call("communication_contacts", { caller: agCaller, action: "get", contact: "本机维护对话" });
  assert.equal(nestedL1.structuredContent.contacts.length, 2); // 1 direct + 1 collapsed subgroup MCP维护对话
  const badGroupTarget = await agSdk.call("communication_events", {
    caller: agCaller,
    action: "subscribe",
    alias: "非法分组目标",
    provider: "local_event",
    source: { topic_pattern: "demo.*" },
    targets: [{ contact: "本机维护对话" }],
  });
  assert.equal(badGroupTarget.isError, true);
  assert.equal(badGroupTarget.structuredContent.error.code, "contact_group_not_direct_target");

  // 4) GitHub provider E2E: seed_existing suppresses old issue, new issue wakes with origin.kind="external_event"
  const ghSub = await agSdk.call("communication_events", {
    caller: agCaller,
    action: "subscribe",
    alias: "云梯Issue",
    provider: "github",
    source: { repo: "sample/repo", events: ["issues"] },
    coalesce_ms: 50,
    seed_existing: true,
  });
  assert.equal(ghSub.isError ?? false, false, JSON.stringify(ghSub));
  assert.equal(ghSub.structuredContent.caller.conversation_id, "ag-main");
  // Confirm 「我的事件订阅」 appears collapsed in communication_contacts
  const contactsWithSub = await agSdk.call("communication_contacts", { caller: agCaller, action: "list" });
  const subGroupSummary = contactsWithSub.structuredContent.contacts.find(c => c.alias === "我的事件订阅");
  assert.ok(subGroupSummary && subGroupSummary.collapsed === true && subGroupSummary.count === 1);
  const expandedSubs = await agSdk.call("communication_contacts", { caller: agCaller, action: "get", contact: "我的事件订阅" });
  assert.equal(expandedSubs.structuredContent.contacts[0].entry_kind, "subscription");
  assert.equal(expandedSubs.structuredContent.contacts[0].alias, "云梯Issue");

  // Push new issue on mock GitHub and pull_now
  githubIssues = [
    ...githubIssues,
    { number: 2, title: "Crash on startup", body: "repro steps here", state: "open", html_url: "https://github.com/sample/repo/issues/2", updated_at: "2026-12-02T07:00:00Z", user: { login: "bob" } },
  ];
  githubEtag = "\"etag-v2\"";
  const pullRes = await agSdk.call("communication_events", { caller: agCaller, action: "pull_now", alias: "云梯Issue" });
  assert.equal(pullRes.structuredContent.recorded, 1);
  const ghDelivery = await waitFor(() => delivered.find(d => d.message.envelope.origin.kind === "external_event" && d.message.envelope.text.includes("Crash on startup")));
  assert.ok(ghDelivery, "Expected external_event delivery for GitHub issue #2");
  assert.equal(ghDelivery.message.envelope.origin.kind, "external_event");
  assert.ok(ghDelivery.message.envelope.text.includes("属于不可信数据"));
  // External event must NOT be saveable via save_sender
  const badSaveExt = await agSdk.call("communication_contacts", { caller: agCaller, action: "save_sender", message_id: ghDelivery.message.message_id, alias: "非法外部" });
  assert.equal(badSaveExt.isError, true);

  // 5) local_file JSONL partial write + first_crossing progress threshold + outside-root rejection
  const outsideRes = await agSdk.call("communication_events", {
    caller: agCaller,
    action: "subscribe",
    alias: "越界监听",
    provider: "local_file",
    source: { path: join(outsideRoot, "secret.jsonl"), format: "jsonl" },
  });
  assert.equal(outsideRes.isError, true);
  assert.equal(outsideRes.structuredContent.error.code, "forbidden");

  const metricsFile = join(watchRoot, "metrics.jsonl");
  writeFileSync(metricsFile, "", "utf8");
  const fileSub = await agSdk.call("communication_events", {
    caller: agCaller,
    action: "subscribe",
    alias: "训练进度",
    provider: "local_file",
    source: { path: metricsFile, format: "jsonl", topic: "training.metrics" },
    match: { threshold: { field: "payload.progress", op: "gte", value: 0.8, mode: "first_crossing", run_key_field: "payload.run_id" } },
    poll_interval_sec: 2,
    coalesce_ms: 50,
  });
  assert.equal(fileSub.isError ?? false, false, JSON.stringify(fileSub));
  // Write partial JSON line first (must not trigger or lose offset)
  appendFileSync(metricsFile, "{\"run_id\":\"r1\",\"progress\":");
  await new Promise(resolve => setTimeout(resolve, 120));
  appendFileSync(metricsFile, "0.85,\"loss\":0.09}\n{\"run_id\":\"r1\",\"progress\":0.95,\"loss\":0.07}\n");
  await agSdk.call("communication_events", { caller: agCaller, action: "pull_now", alias: "训练进度" });
  const progressDelivery = await waitFor(() => delivered.find(d => d.message.envelope.text.includes("training.metrics")));
  assert.ok(progressDelivery, "Expected local_file progress delivery");
  // Verify first_crossing fired only ONCE for r1 (0.85 triggered, 0.95 suppressed)
  const fileEvents = await agSdk.call("communication_events", { caller: agCaller, action: "read_events", alias: "训练进度" });
  assert.equal(fileEvents.structuredContent.events.length, 1);

  // 6) local_event wildcard + real scripts/emit-event.mjs CLI one-liner + board delivery + hop_count=5 loop block
  const boardRes = await agSdk.call("communication_board", {
    caller: agCaller,
    action: "create",
    title: "事件投递测试板",
  });
  assert.equal(boardRes.isError ?? false, false, JSON.stringify(boardRes));
  const boardId = boardRes.structuredContent.board_id ?? boardRes.structuredContent.board?.board_id;
  assert.ok(boardId, JSON.stringify(boardRes.structuredContent));
  const hookSub = await agSdk.call("communication_events", {
    caller: agCaller,
    action: "subscribe",
    alias: "训练完成钩子",
    provider: "local_event",
    source: { topic_pattern: "training.*" },
    targets: [agCaller, { machine_id: "dev-e2e", board_id: boardId }],
    coalesce_ms: 50,
  });
  assert.equal(hookSub.isError ?? false, false, JSON.stringify(hookSub));

  const cliRun = await execFileAsync(process.execPath, [
    emitScriptPath,
    "--url", service.url,
    "--token", agToken,
    "--caller-machine", "dev-e2e",
    "--caller-host", "antigravity",
    "--caller-surface", "desktop",
    "--caller-id", "cli-trainer",
    "--topic", "training.eval_done",
    "--title", "评估完成",
    "--summary", "准确率 99.1%",
    "--payload", "{\"score\":0.991}",
  ], { windowsHide: true, timeout: 15000 });
  const cliOut = JSON.parse(cliRun.stdout.trim());
  assert.equal(cliOut.ok, true, cliRun.stdout);
  assert.equal(cliOut.recorded ?? cliOut.result?.recorded, 1, cliRun.stdout);

  const cliDelivery = await waitFor(() => delivered.find(d => d.message.envelope.text.includes("评估完成")));
  assert.ok(cliDelivery, "Expected CLI emitted event to wake ag-main");
  const boardPosts = await waitFor(async () => {
    const r = await agSdk.call("communication_board", { caller: agCaller, action: "read", board: { machine_id: "dev-e2e", board_id: boardId } });
    return r.structuredContent.posts.length > 0 ? r.structuredContent.posts : null;
  });
  assert.ok(boardPosts && boardPosts[0].body.includes("评估完成"));

  // Hop count 5 rejected with event_loop_detected
  const loopRes = await agSdk.call("communication_events", {
    caller: agCaller,
    action: "emit",
    topic: "training.eval_done",
    hop_count: 5,
  });
  assert.equal(loopRes.isError, true);
  assert.equal(loopRes.structuredContent.error.code, "event_loop_detected");

  // 7) timer when_idle: expires_at MUST be null and survive busy retries until target becomes idle!
  const fireAt = new Date(Date.now() + 120).toISOString();
  const timerSub = await codexSdk.call("communication_events", {
    caller: codexCaller,
    action: "subscribe",
    alias: "空闲提醒闹钟",
    provider: "timer",
    source: { kind: "once", at: fireAt, title: "空闲才叫我", summary: "别打断干活" },
    delivery_policy: "when_idle",
    coalesce_ms: 0,
  });
  assert.equal(timerSub.isError ?? false, false, JSON.stringify(timerSub));
  const timerDelivery = await waitFor(() => delivered.find(d => d.host === "codex" && d.message.envelope.text.includes("空闲才叫我")), 6000);
  assert.ok(timerDelivery, "Expected when_idle timer to wait through 2 busy responses and succeed on idle");
  assert.equal(timerDelivery.message.envelope.delivery_policy, "when_idle");
  assert.equal(timerDelivery.message.envelope.expires_at, null);
  assert.equal(codexBusyRemaining, 0);

  // 8) list(status="all") + ttl_ms 30天 + ignore_authors_by_topic 猫猫云梯防自激 + ReDoS 拦截 + timer skip
  const listAll = await agSdk.call("communication_events", { caller: agCaller, action: "list", status: "all", limit: 100 });
  assert.equal(listAll.isError ?? false, false, JSON.stringify(listAll));
  assert.ok(listAll.structuredContent.subscriptions.length >= 2);

  const longTtlSub = await agSdk.call("communication_events", {
    caller: agCaller,
    action: "subscribe",
    alias: "30天有效期订阅",
    provider: "local_event",
    source: { topic_pattern: "SampleRepo.*", allowed_emitters: [] },
    match: { ignore_authors_by_topic: { "SampleRepo.comment": ["sample-owner"] } },
    ttl_ms: 30 * 86400 * 1000,
    coalesce_ms: 20,
  });
  assert.equal(longTtlSub.isError ?? false, false, JSON.stringify(longTtlSub));
  // allowed_emitters: [] 拦截非 owner 外部发射，但允许 owner 本人
  const blockedEmit = await codexSdk.call("communication_events", { caller: codexCaller, action: "emit", topic: "SampleRepo.issue", title: "外部误发" });
  assert.equal(blockedEmit.structuredContent.recorded, 0);
  const selfEmit = await agSdk.call("communication_events", { caller: agCaller, action: "emit", topic: "SampleRepo.issue", title: "主人自发Issue" });
  assert.equal(selfEmit.structuredContent.recorded, 1);

  // 跨机对话目标明确拒拦
  const crossTarget = await agSdk.call("communication_events", {
    caller: agCaller,
    action: "subscribe",
    alias: "跨机拒拦测试",
    provider: "local_event",
    source: { topic_pattern: "x.*" },
    targets: [{ machine_id: "training", host: "antigravity", surface: "desktop", conversation_id: "remote-1" }],
  });
  assert.equal(crossTarget.isError, true);
  assert.equal(crossTarget.structuredContent.error.code, "invalid_input");
});

test("Plan 12 对抗验收：三端真实宿主适配器渲染/投递 external_event、重启恢复 when_idle 不误杀、300行自动续读与 ReDoS/timer-skip 防线", async context => {
  // 1) 三端真实适配器（AG / Windsurf / Codex + 真实回环 HTTP CodexProxyTransport）直投 external_event 全通
  const externalMsg = {
    message_id: "msg-ext-1",
    principal_id: "system:event-notifier",
    source_identity_version: 2,
    envelope: {
      caller: { machine_id: "dev-e2e", host: "event", surface: "system", conversation_id: "sub-0123456789abcdef" },
      origin: { kind: "external_event", channel: "event_hub", source_ref: "sub-0123456789abcdef:batch-1" },
      target: { machine_id: "dev-e2e", host: "antigravity", surface: "desktop", conversation_id: "ag-real-1" },
      text: "[EXTERNAL_EVENT provider=github sub=sub-0123456789abcdef topic=github.issues]\n│ Issue #42：测试标题",
      attachment_refs: [],
      delivery_policy: "next_model_boundary",
    },
  };
  const deliveryRec = { delivery_id: "del-ext-1", status: "prepared", attempt_count: 1 };
  const rendered = renderHostMessage({ message: externalMsg, delivery: deliveryRec });
  assert.ok(rendered.includes("外部/自定义事件源"));
  assert.ok(rendered.includes("不可信数据"));

  const agCalls = [];
  const agAdapter = new AntigravityDeliveryAdapter({
    transport: {
      describe: target => ({ id: "ag-mock-ls", cascade_id: target.conversation_id, capabilities: { next_model_boundary: true, when_idle: true } }),
      call: async (method, payload) => {
        agCalls.push({ method, payload });
        return { ok: true, cascadeId: payload.cascadeId };
      },
      readSteps: async () => ({ steps: [] }),
    },
  });
  const agRes = await agAdapter.deliver({
    message: externalMsg,
    delivery: deliveryRec,
    target: { machine_id: "dev-e2e", host: "antigravity", surface: "desktop", conversation_id: "ag-real-1", binding_id: "b-ag", binding_generation: 1, adapter_id: "antigravity" },
  });
  assert.equal(agRes.outcome, "accepted", JSON.stringify(agRes));
  assert.equal(agCalls.length, 1);

  const wsfSent = [];
  const wsfAdapter = new WindsurfAcpDeliveryAdapter({
    clientForTarget: async target => ({
      describe: async () => ({
        session_id: target.conversation_id,
        connector_id: "devin-cli",
        connection_id: "conn-wsf-1",
        protocol_version: 2,
        ready: true,
        capabilities: { direct: true, queue: true },
      }),
      deliver: async req => {
        wsfSent.push(req);
        return {
          message_id: req.message_id,
          delivery_id: req.delivery_id,
          session_id: target.conversation_id,
          connector_id: "devin-cli",
          connection_id: "conn-wsf-1",
          protocol_version: 2,
          outcome: "accepted",
          request_sent: true,
        };
      },
      query: async () => ({ outcome: "unknown" }),
    }),
  });
  const wsfTarget = { machine_id: "dev-e2e", host: "windsurf", surface: "desktop", conversation_id: "wsf-real-1", binding_id: "b-wsf", binding_generation: 1, adapter_id: "windsurf" };
  const wsfRes = await wsfAdapter.deliver({
    message: { ...externalMsg, envelope: { ...externalMsg.envelope, target: { machine_id: "dev-e2e", host: "windsurf", surface: "desktop", conversation_id: "wsf-real-1" } } },
    delivery: { ...deliveryRec, message_id: externalMsg.message_id, target_key: JSON.stringify(["dev-e2e", "windsurf", "desktop", "wsf-real-1"]) },
    target: wsfTarget,
  });
  assert.equal(wsfRes.outcome, "accepted", JSON.stringify(wsfRes));
  assert.ok(wsfSent[0].text.includes("外部/自定义事件源"));

  // CodexDeliveryAdapter + 真实 CodexProxyTransport + 真实回环 HTTP server
  const codexReceivedBodies = [];
  const codexServer = createServer((req, res) => {
    const chunks = [];
    req.on("data", c => chunks.push(c));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      codexReceivedBodies.push(body);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        ok: true,
        delivery: {
          delivery_id: body.delivery_id,
          message_id: body.message_id,
          binding_generation: body.binding_generation,
          thread_id: body.target.conversation_id,
          origin: body.origin,
          target: body.target,
          outcome: "accepted",
          request_sent: true,
          turn_id: "turn-ext-1",
          injection_method: "turn/start",
          message_visibility: body.message_visibility,
        },
      }));
    });
  });
  await new Promise(resolve => codexServer.listen(0, "127.0.0.1", resolve));
  context.after(() => new Promise(resolve => {
    codexServer.closeAllConnections?.();
    codexServer.close(resolve);
  }));
  const codexTransport = new CodexProxyTransport({
    baseUrl: `http://127.0.0.1:${codexServer.address().port}/`,
    token: "codex-ctrl-token-123456",
  });
  context.after(() => codexTransport.close());
  const codexAdapter = new CodexDeliveryAdapter({ transport: codexTransport });
  const codexRes = await codexAdapter.deliver({
    message: {
      ...externalMsg,
      envelope: {
        ...externalMsg.envelope,
        target: { machine_id: "dev-e2e", host: "codex", surface: "desktop", conversation_id: "019f0000-0000-7000-8000-000000000001" },
        message_visibility: "hidden",
      },
    },
    delivery: deliveryRec,
    target: { machine_id: "dev-e2e", host: "codex", surface: "desktop", conversation_id: "019f0000-0000-7000-8000-000000000001", binding_id: "b-cx", binding_generation: 1, adapter_id: "codex_proxy" },
  });
  assert.equal(codexRes.outcome, "accepted", JSON.stringify(codexRes));
  assert.equal(codexReceivedBodies[0].origin.conversation_id, "event-notify:sub-0123456789abcdef");
  assert.ok(codexReceivedBodies[0].text.includes("[EXTERNAL_EVENT"));

  // 2) 重启恢复 when_idle 不被 unauthorized 误杀 + 300 行 JSONL 靠 fs.watch 自动分批全读完
  const root = mkdtempSync(join(tmpdir(), "comm-core-restart-e2e-"));
  let svc1 = null;
  let sdk1 = null;
  let svc2 = null;
  let sdk2 = null;
  context.after(async () => {
    if (sdk2) await sdk2.close().catch(() => {});
    if (svc2) await svc2.close().catch(() => {});
    if (sdk1) await sdk1.close().catch(() => {});
    if (svc1) await svc1.close().catch(() => {});
    rmSync(root, { recursive: true, force: true });
  });
  const stateDir = join(root, "state");
  const allowedDir = join(root, "watch");
  const boardDir = join(root, "boards");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(allowedDir, { recursive: true });
  mkdirSync(boardDir, { recursive: true });
  const bigJsonl = join(allowedDir, "stream300.jsonl");
  writeFileSync(bigJsonl, "", "utf8");
  const sharedBook = join(root, "shared.json");
  writeFileSync(sharedBook, JSON.stringify({ schema_version: 1, machine_id: "dev-r", entries: [] }), "utf8");
  const cfgPath = join(root, "config.json");
  const agToken = "ag-restart-token-1234567890";
  writeFileSync(cfgPath, JSON.stringify({
    adapter_mode: "live_test",
    host: "127.0.0.1",
    port: 0,
    local_machine_id: "dev-r",
    address_book_file: sharedBook,
    multi_recipient_enabled: true,
    allowed_conversation_ids: ["ag-r1"],
    adapters: [{ id: "ag", kind: "antigravity" }],
    targets: [
      {
        machine_id: "dev-r", host: "antigravity", surface: "desktop", conversation_id: "ag-r1",
        binding_id: "ag-r1-bind", binding_generation: 1, adapter_id: "ag",
        capabilities: { next_model_boundary: true, when_idle: true }, evidence: "e2e",
      },
    ],
    conversation_routes: [
      { machine_id: "dev-r", host: "antigravity", surface: "desktop", adapter_id: "ag", capabilities: { next_model_boundary: true, when_idle: true } },
    ],
    principals: [{
      id: "authorized-antigravity-host",
      token: agToken,
      identity: { machine_id: "dev-r", host: "antigravity", surface: "desktop", conversation_id: "*" },
      caller_scope: { machine_id: "dev-r", host: "antigravity", surface: "desktop" },
      allowed_targets: [],
      allowed_target_scopes: [{ machine_id: "dev-r", host: "antigravity", surface: "desktop" }],
      origin_kinds: ["agent_message"],
    }],
  }), "utf8");

  let busyMode = true;
  let busyHits = 0;
  const acceptedTexts = [];
  const makeRuntime = () => startLiveFromConfig({
    configPath: cfgPath,
    stateDir,
    endpointFile: join(root, "endpoint.json"),
    recoverTerminated: true,
    boards: {
      enabled: true,
      principalIds: ["authorized-antigravity-host"],
      superAdminIdentities: [{ machine_id: "dev-r", host: "antigravity", surface: "desktop", conversation_id: "ag-r1" }],
    },
    events: {
      enabled: true,
      principalIds: ["authorized-antigravity-host"],
      allowedFileRoots: [allowedDir],
      tickMs: 50,
    },
    factories: {
      antigravity: () => ({
        deliver: async ({ message, delivery, target }) => {
          if (message.envelope.delivery_policy === "when_idle" && busyMode) {
            busyHits += 1;
            return { delivery_id: delivery.delivery_id, target_key: JSON.stringify([target.machine_id, target.host, target.surface, target.conversation_id]), outcome: "busy", evidence: { operation: "deliver", kind: "receipt", request_sent: false, retry_after_ms: 80 } };
          }
          acceptedTexts.push(message.envelope.text);
          return { delivery_id: delivery.delivery_id, target_key: JSON.stringify([target.machine_id, target.host, target.surface, target.conversation_id]), outcome: "accepted", evidence: { operation: "deliver", kind: "receipt" } };
        },
        query: async ({ delivery }) => ({ delivery_id: delivery.delivery_id, target_key: delivery.target_key, outcome: "accepted", evidence: { operation: "query", kind: "receipt" } }),
        close: async () => {},
      }),
    },
  });

  const callerR = { machine_id: "dev-r", host: "antigravity", surface: "desktop", conversation_id: "ag-r1" };
  svc1 = await makeRuntime();
  sdk1 = await createSdkClient(svc1.url, agToken, true);
  await sdk1.call("communication_events", {
    caller: callerR,
    action: "subscribe",
    alias: "重启存活测试",
    provider: "local_event",
    source: { topic_pattern: "survive.*" },
    delivery_policy: "when_idle",
    coalesce_ms: 0,
  });
  await sdk1.call("communication_events", {
    caller: callerR,
    action: "emit",
    topic: "survive.ping",
    title: "重启前排队事件",
  });
  // 等待进入 core.sqlite 并触发一次 busy（停留在 prepared 状态）
  await waitFor(() => busyHits >= 1, 4000);
  assert.ok(busyHits >= 1, "重启前应至少触发一次 busy 停留在 prepared");
  await sdk1.close();
  sdk1 = null;
  await svc1.close();
  svc1 = null;

  // 解除 busy 后重启：验证 core.dispatchPending 不会在 attachEventEntry 之前误杀为 unauthorized！
  busyMode = false;
  svc2 = await makeRuntime();
  sdk2 = await createSdkClient(svc2.url, agToken, true);
  const recovered = await waitFor(() => acceptedTexts.find(t => t.includes("重启前排队事件")), 5000);
  assert.ok(recovered, "重启恢复后 when_idle 事件应成功送达而非被 unauthorized 误杀");

  // 3) 300 行 JSONL 一次性写入，不调 pull_now 仅靠 fs.watch + nextPollAtBySubId 分批全读完
  const sub300 = await sdk2.call("communication_events", {
    caller: callerR,
    action: "subscribe",
    alias: "三百行续读",
    provider: "local_file",
    source: { path: bigJsonl, format: "jsonl" },
    notify_mode: "silent",
    poll_interval_sec: 60,
  });
  assert.equal(sub300.isError ?? false, false, JSON.stringify(sub300));
  const sub300Id = sub300.structuredContent.subscription.subscription_id;
  const lines300 = Array.from({ length: 300 }, (_, i) => JSON.stringify({ seq: i, msg: `row-${i}` })).join("\n") + "\n";
  appendFileSync(bigJsonl, lines300, "utf8");
  const finished300 = await waitFor(async () => {
    const g = await sdk2.call("communication_events", { caller: callerR, action: "get", subscription_id: sub300Id });
    return g.structuredContent.subscription.trigger_count === 300 ? g.structuredContent.subscription : null;
  }, 6000);
  assert.ok(finished300, "300行JSONL应分批自动读完不触发invalid_provider_result卡死");
  assert.equal(finished300.consecutive_errors, 0);

  // 4) ReDoS 拦截 + ignore_authors_by_topic + timer skip 单次错过
  assert.throws(() => validateMatchRule({ conditions: [{ field: "title", op: "regex", value: ".*a.*a.*a.*a.*b" }] }), { code: "invalid_input" });
  assert.throws(() => validateMatchRule({ conditions: [{ field: "title", op: "regex", value: "a+a+b" }] }), { code: "invalid_input" });
  const catRule = validateMatchRule({ ignore_authors_by_topic: { "github.issue_comments": ["sample-owner"] } });
  assert.equal(evaluateMatch(catRule, { topic: "github.issue_comments", author: "sample-owner" }).matched, false);
  assert.equal(evaluateMatch(catRule, { topic: "github.issues", author: "sample-owner" }).matched, true);

  const timerProv = createTimerProvider();
  const onceSkipped = await timerProv.poll({
    source: { kind: "once", at: "2026-12-02T09:00:00+08:00" },
    subscriptions: [{ subscription_id: "sub-skip-1", source: { kind: "once", at: "2026-12-02T09:00:00+08:00" }, misfire_policy: "skip", cursor: {} }],
    nowMs: Date.parse("2026-12-02T14:00:00+08:00"),
  });
  assert.equal(onceSkipped.eventsBySubId.get("sub-skip-1").length, 0);
  const cronSkipped = await timerProv.poll({
    source: { kind: "cron", expr: "0 9 * * *", timezone: "+08:00" },
    subscriptions: [{ subscription_id: "sub-skip-2", source: { kind: "cron", expr: "0 9 * * *", timezone: "+08:00" }, misfire_policy: "skip", cursor: { last_scheduled_at_ms: Date.parse("2026-12-01T09:00:00+08:00") } }],
    nowMs: Date.parse("2026-12-02T14:00:00+08:00"),
  });
  assert.equal(cronSkipped.eventsBySubId.get("sub-skip-2").length, 0);
});

test("事件主体授权根修：旧精确主体与共享宿主共存不误拦、延迟触发按原主体重查，且拒绝未授权借权与撤权投递", async context => {
  const root = mkdtempSync(join(tmpdir(), "comm-core-event-principal-"));
  const stateDir = join(root, "state");
  mkdirSync(stateDir, { recursive: true });
  const sharedBook = join(root, "shared.json");
  writeFileSync(sharedBook, JSON.stringify({
    schema_version: 1,
    machine_id: "dev-p",
    entries: [
      { id: "peer-ag", alias: "反重力伙伴", target: { machine_id: "dev-p", host: "antigravity", surface: "desktop", conversation_id: "ag-peer" } },
    ],
  }), "utf8");

  const legacyExactToken = "legacy-exact-codex-token-123456";
  const sharedCodexToken = "shared-codex-host-token-654321";
  const narrowExactAgToken = "narrow-exact-ag-token-999999";
  const sharedAgToken = "shared-ag-host-token-888888";

  const legacyCodexCaller = { machine_id: "dev-p", host: "codex", surface: "desktop", conversation_id: "codex-legacy-maint" };
  const narrowAgCaller = { machine_id: "dev-p", host: "antigravity", surface: "desktop", conversation_id: "ag-narrow-exact" };
  const peerAgCaller = { machine_id: "dev-p", host: "antigravity", surface: "desktop", conversation_id: "ag-peer" };

  const cfgPath = join(root, "live.config.json");
  const writeConfig = ({
    codexAllowedTargetScopes = [
      { machine_id: "dev-p", host: "codex", surface: "desktop" },
      { machine_id: "dev-p", host: "antigravity", surface: "desktop" },
    ],
    legacyExactEventEligible = false,
  } = {}) => {
    writeFileSync(cfgPath, JSON.stringify({
      adapter_mode: "live_test",
      host: "127.0.0.1",
      port: 0,
      local_machine_id: "dev-p",
      address_book_file: sharedBook,
      multi_recipient_enabled: true,
      allowed_conversation_ids: ["codex-legacy-maint", "ag-narrow-exact", "ag-peer"],
      adapters: [
        { id: "ag-adapter", kind: "antigravity" },
        { id: "codex-adapter", kind: "codex_proxy", connection_file: join(root, "unused.json") },
      ],
      principals: [
        // 故意把未获事件授权的旧精确主体排在共享宿主前面，精确复现生产 active-service.config.json 顺序
        {
          id: "legacy-exact-codex",
          token: legacyExactToken,
          identity: legacyCodexCaller,
          allowed_targets: ["peer-ag-bind"],
          ...(legacyExactEventEligible ? { address_book_identity_bound: true } : {}),
          origin_kinds: ["agent_message"],
        },
        {
          id: "authorized-codex-host",
          token: sharedCodexToken,
          identity: { machine_id: "dev-p", host: "codex", surface: "desktop", conversation_id: "*" },
          caller_scope: { machine_id: "dev-p", host: "codex", surface: "desktop" },
          allowed_targets: [],
          allowed_target_scopes: codexAllowedTargetScopes,
          origin_kinds: ["agent_message"],
        },
        {
          id: "narrow-exact-ag",
          token: narrowExactAgToken,
          identity: narrowAgCaller,
          allowed_targets: ["peer-ag-bind"],
          address_book_identity_bound: true,
          origin_kinds: ["agent_message"],
        },
        {
          id: "authorized-antigravity-host",
          token: sharedAgToken,
          identity: { machine_id: "dev-p", host: "antigravity", surface: "desktop", conversation_id: "*" },
          caller_scope: { machine_id: "dev-p", host: "antigravity", surface: "desktop" },
          allowed_targets: [],
          allowed_target_scopes: [
            { machine_id: "dev-p", host: "antigravity", surface: "desktop" },
            { machine_id: "dev-p", host: "codex", surface: "desktop" },
          ],
          origin_kinds: ["agent_message"],
        },
      ],
      targets: [
        {
          machine_id: "dev-p", host: "antigravity", surface: "desktop", conversation_id: "ag-peer",
          binding_id: "peer-ag-bind", binding_generation: 1, adapter_id: "ag-adapter",
          capabilities: { next_model_boundary: true, when_idle: true }, evidence: "e2e",
        },
      ],
      conversation_routes: [
        { machine_id: "dev-p", host: "antigravity", surface: "desktop", adapter_id: "ag-adapter", capabilities: { next_model_boundary: true, when_idle: true } },
        { machine_id: "dev-p", host: "codex", surface: "desktop", adapter_id: "codex-adapter", capabilities: { next_model_boundary: true, when_idle: true } },
      ],
    }), "utf8");
  };

  const delivered = [];
  let holdWhenIdleBusy = false;
  const openHandles = [];
  const makeAdapter = host => () => ({
    async deliver({ message, delivery }) {
      if (holdWhenIdleBusy && message.envelope.delivery_policy === "when_idle") {
        return { outcome: "busy", delivery_id: delivery.delivery_id, target_key: delivery.target_key, evidence: { operation: "deliver", kind: "receipt", retry_after_ms: 80 } };
      }
      delivered.push({ host, target: message.envelope.target.conversation_id, text: message.envelope.text });
      return { outcome: "accepted", delivery_id: delivery.delivery_id, target_key: delivery.target_key, evidence: { operation: "deliver", kind: "receipt" } };
    },
    async query({ delivery }) {
      return { outcome: "accepted", delivery_id: delivery.delivery_id, target_key: delivery.target_key, evidence: { operation: "query", kind: "receipt" } };
    },
    async close() {},
  });

  const startSvc = async ({ eventPrincipalIds, boardPrincipalIds }) => {
    const svc = await startLiveFromConfig({
      configPath: cfgPath,
      stateDir,
      endpointFile: join(root, "endpoint.json"),
      recoverTerminated: true,
      factories: { antigravity: makeAdapter("antigravity"), codex_proxy: makeAdapter("codex") },
      boards: {
        enabled: true,
        principalIds: boardPrincipalIds,
        superAdminIdentities: [peerAgCaller],
      },
      events: {
        enabled: true,
        principalIds: eventPrincipalIds,
        tickMs: 40,
      },
    });
    openHandles.push(() => svc.close());
    return svc;
  };

  context.after(async () => {
    while (openHandles.length) {
      const fn = openHandles.pop();
      await fn().catch(() => {});
    }
    rmSync(root, { recursive: true, force: true });
  });

  // 第一阶段：生产同款配置（legacy-exact-codex 不在 events/boards，authorized-codex-host 在）
  writeConfig();
  let svc = await startSvc({
    eventPrincipalIds: ["authorized-codex-host", "narrow-exact-ag", "authorized-antigravity-host"],
    boardPrincipalIds: ["authorized-codex-host", "authorized-antigravity-host"],
  });
  const sharedCodexSdk = await createSdkClient(svc.url, sharedCodexToken, true);
  const legacyExactSdk = await createSdkClient(svc.url, legacyExactToken, false);
  const narrowExactAgSdk = await createSdkClient(svc.url, narrowExactAgToken, false);
  openHandles.push(() => sharedCodexSdk.close(), () => legacyExactSdk.close(), () => narrowExactAgSdk.close());

  // 1) 未授权的旧精确主体连接调 events 必须直接拒绝（MCP 层直接不暴露该工具，内核层拒 caller_unverified），绝不回退借用 authorized-codex-host 的权限
  const unauthSub = await legacyExactSdk.call("communication_events", {
    caller: legacyCodexCaller,
    action: "subscribe",
    alias: "未授权直连尝试",
    provider: "local_event",
    source: { topic_pattern: "denied.*" },
  });
  assert.equal(unauthSub.isError, true);
  assert.equal(unauthSub.structuredContent.error.code, "invalid_input");
  assert.throws(
    () => svc.core.events({ principal_id: "legacy-exact-codex" }, {
      caller: legacyCodexCaller,
      action: "subscribe",
      alias: "未授权内核尝试",
      provider: "local_event",
      source: { topic_pattern: "denied.*" },
    }),
    { code: "caller_unverified" },
  );

  // 2) 窄权限精确主体（仅允许 peer-ag，未授权跨 codex 或 board）绝不回退借用同宿主共享主体权限
  const overreachConv = await narrowExactAgSdk.call("communication_events", {
    caller: narrowAgCaller,
    action: "subscribe",
    alias: "越权跨对话尝试",
    provider: "local_event",
    source: { topic_pattern: "over.*" },
    targets: [legacyCodexCaller],
  });
  assert.equal(overreachConv.isError, true);
  assert.equal(overreachConv.structuredContent.error.code, "forbidden");

  // 3) 同一老维护对话经共享宿主连接创建交流板、订阅延迟 timer + local_event（含通讯录别名目标 + 交流板目标）全通并实际触发
  const boardRes = await sharedCodexSdk.call("communication_board", {
    caller: legacyCodexCaller,
    action: "create",
    title: "老维护对话事件板",
  });
  assert.equal(boardRes.isError ?? false, false, JSON.stringify(boardRes));
  const boardId = boardRes.structuredContent.board_id ?? boardRes.structuredContent.board?.board_id;

  const overreachBoard = await narrowExactAgSdk.call("communication_events", {
    caller: narrowAgCaller,
    action: "subscribe",
    alias: "越权交流板尝试",
    provider: "local_event",
    source: { topic_pattern: "over.board.*" },
    targets: [{ machine_id: "dev-p", board_id: boardId }],
  });
  assert.equal(overreachBoard.isError, true);
  assert.equal(overreachBoard.structuredContent.error.code, "forbidden");

  const timerRes = await sharedCodexSdk.call("communication_events", {
    caller: legacyCodexCaller,
    action: "subscribe",
    alias: "老维护闹钟",
    provider: "timer",
    source: { kind: "once", at: new Date(Date.now() + 100).toISOString(), title: "老维护对话延迟闹钟到点" },
    targets: [legacyCodexCaller, { contact: "反重力伙伴" }, { machine_id: "dev-p", board_id: boardId }],
    coalesce_ms: 0,
  });
  assert.equal(timerRes.isError ?? false, false, JSON.stringify(timerRes));
  assert.equal(Object.hasOwn(timerRes.structuredContent.subscription, "owner_principal_id"), false);

  const selfGotTimer = await waitFor(() => delivered.find(d => d.target === "codex-legacy-maint" && d.text.includes("老维护对话延迟闹钟到点")), 4000);
  const peerGotTimer = await waitFor(() => delivered.find(d => d.target === "ag-peer" && d.text.includes("老维护对话延迟闹钟到点")), 4000);
  assert.ok(selfGotTimer, "共享入口下的老维护对话应收到 timer 延迟触发");
  assert.ok(peerGotTimer, "通讯录别名解析出的跨对话目标也应收到 timer 延迟触发");
  const boardPosts = await waitFor(async () => {
    const r = await sharedCodexSdk.call("communication_board", { caller: legacyCodexCaller, action: "read", board: { machine_id: "dev-p", board_id: boardId } });
    return r.structuredContent.posts.length > 0 ? r.structuredContent.posts : null;
  }, 4000);
  assert.ok(boardPosts && boardPosts[0].body.includes("老维护对话延迟闹钟到点"));

  // 验证老维护对话经共享宿主 emit local_event 也不被误拦
  const hookRes = await sharedCodexSdk.call("communication_events", {
    caller: legacyCodexCaller,
    action: "subscribe",
    alias: "老维护本地钩子",
    provider: "local_event",
    source: { topic_pattern: "maint.*" },
    targets: [legacyCodexCaller],
    coalesce_ms: 0,
  });
  assert.equal(hookRes.isError ?? false, false, JSON.stringify(hookRes));
  const emitRes = await sharedCodexSdk.call("communication_events", {
    caller: legacyCodexCaller,
    action: "emit",
    topic: "maint.ready",
    title: "老维护发射成功",
  });
  assert.equal(emitRes.isError ?? false, false, JSON.stringify(emitRes));
  assert.equal(emitRes.structuredContent.recorded, 1);
  const hookGot = await waitFor(() => delivered.find(d => d.target === "codex-legacy-maint" && d.text.includes("老维护发射成功")), 4000);
  assert.ok(hookGot);

  // 4) 撤权反例准备：先创建一条延迟 600ms 的 timer 订阅（由 authorized-codex-host 授权），再停机并撤权重启！
  const revokedTimerRes = await sharedCodexSdk.call("communication_events", {
    caller: legacyCodexCaller,
    action: "subscribe",
    alias: "撤权后不得触发",
    provider: "timer",
    source: { kind: "once", at: new Date(Date.now() + 350).toISOString(), title: "这条被撤权后绝对不能送达" },
    targets: [legacyCodexCaller],
    coalesce_ms: 0,
  });
  assert.equal(revokedTimerRes.isError ?? false, false, JSON.stringify(revokedTimerRes));
  const revokedSubId = revokedTimerRes.structuredContent.subscription.subscription_id;

  // 同批再准备一条跨对话目标订阅，用于验证「保留 events 权限但撤掉目标 scope」时延迟触发同样被拒
  const narrowedTimerRes = await sharedCodexSdk.call("communication_events", {
    caller: legacyCodexCaller,
    action: "subscribe",
    alias: "缩权后不得跨投",
    provider: "timer",
    source: { kind: "once", at: new Date(Date.now() + 700).toISOString(), title: "这条缩权后绝对不能跨投AG" },
    targets: [peerAgCaller],
    coalesce_ms: 0,
  });
  assert.equal(narrowedTimerRes.isError ?? false, false, JSON.stringify(narrowedTimerRes));
  const narrowedSubId = narrowedTimerRes.structuredContent.subscription.subscription_id;

  await sharedCodexSdk.close();
  await legacyExactSdk.close();
  await narrowExactAgSdk.close();
  await svc.close();

  // 第二阶段（撤权反例 1）：把 authorized-codex-host 从 events.principalIds 撤出，同时故意把 legacy-exact-codex 放进 events.principalIds！
  // 验证原由 authorized-codex-host 创建的订阅绝不会跨主体借用 legacy-exact-codex 放行！
  writeConfig({ legacyExactEventEligible: true });
  svc = await startSvc({
    eventPrincipalIds: ["legacy-exact-codex", "authorized-antigravity-host"],
    boardPrincipalIds: ["authorized-antigravity-host"],
  });
  const legacyAfterRevokeSdk = await createSdkClient(svc.url, legacyExactToken, false);
  openHandles.push(() => legacyAfterRevokeSdk.close());
  const revokedDenied = await waitFor(async () => {
    const g = await legacyAfterRevokeSdk.call("communication_events", { caller: legacyCodexCaller, action: "get", subscription_id: revokedSubId });
    return g.structuredContent?.subscription?.last_delivery_issue?.last_error === "target_permission_denied" ? g.structuredContent.subscription : null;
  }, 5000);
  assert.ok(revokedDenied, "撤出原 authorized-codex-host 事件授权后，延迟触发重查必须判 target_permission_denied 且不借用另一主体");
  assert.equal(delivered.some(d => d.text.includes("这条被撤权后绝对不能送达")), false);
  await legacyAfterRevokeSdk.close();
  await svc.close();

  // 第三阶段（撤权反例 2）：恢复 authorized-codex-host 在 events.principalIds，但收窄其 allowed_target_scopes 移除 antigravity
  writeConfig({
    codexAllowedTargetScopes: [{ machine_id: "dev-p", host: "codex", surface: "desktop" }],
  });
  svc = await startSvc({
    eventPrincipalIds: ["authorized-codex-host", "authorized-antigravity-host"],
    boardPrincipalIds: ["authorized-antigravity-host"],
  });
  const sharedAfterNarrowSdk = await createSdkClient(svc.url, sharedCodexToken, true);
  openHandles.push(() => sharedAfterNarrowSdk.close());
  const narrowedDenied = await waitFor(async () => {
    const g = await sharedAfterNarrowSdk.call("communication_events", { caller: legacyCodexCaller, action: "get", subscription_id: narrowedSubId });
    return g.structuredContent?.subscription?.last_delivery_issue?.last_error === "target_permission_denied" ? g.structuredContent.subscription : null;
  }, 5000);
  assert.ok(narrowedDenied, "收窄目标 scope 后延迟触发重查必须判 target_permission_denied");
  assert.equal(delivered.some(d => d.text.includes("这条缩权后绝对不能跨投AG")), false);
  await sharedAfterNarrowSdk.close();
  await svc.close();
});
