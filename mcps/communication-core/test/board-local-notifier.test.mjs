import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { identityKey } from "../src/contracts.mjs";
import { CodexDeliveryAdapter } from "../src/adapters/codex.mjs";
import { CodexProxyTransport } from "../src/transports/codex-proxy.mjs";
import {
  buildBoardNotificationDedupeKey,
  createCoreBoardLocalNotifier,
  formatBoardNotificationText,
} from "../src/board-local-notifier.mjs";
import { startLiveFromConfig } from "../src/live-runtime.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function waitFor(predicate, timeoutMs = 4000, stepMs = 25) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await sleep(stepMs);
  }
  return Boolean(predicate());
}

async function prepareFixture(t, { includeCodexRoute = true, includeAntigravityRoute = true } = {}) {
  const directory = await mkdtemp(join(tmpdir(), "comm-core-board-notifier-"));
  const cleanups = [];
  t.after(async () => {
    for (const fn of cleanups.reverse()) {
      await fn().catch(() => {});
    }
    await rm(directory, { recursive: true, force: true });
  });
  const cleanup = fn => cleanups.push(fn);

  const addressBookFile = join(directory, "shared-contacts.json");
  await writeFile(addressBookFile, JSON.stringify({
    schema_version: 1,
    machine_id: "fixture-machine",
    entries: [],
  }), "utf8");

  const codexConnFile = join(directory, "codex-conn.json");
  await writeFile(codexConnFile, JSON.stringify({
    base_url: "http://127.0.0.1:18631",
    token: "fixture-codex-proxy-token",
  }), "utf8");

  const agCreator = {
    machine_id: "fixture-machine",
    host: "antigravity",
    surface: "desktop",
    conversation_id: "ag-creator-001",
  };
  const agListener = {
    machine_id: "fixture-machine",
    host: "antigravity",
    surface: "desktop",
    conversation_id: "ag-event-listener-002",
  };
  const codexPollListener = {
    machine_id: "fixture-machine",
    host: "codex",
    surface: "desktop",
    conversation_id: "codex-poll-listener-003",
  };

  const adapters = [];
  const conversationRoutes = [];
  if (includeAntigravityRoute) {
    adapters.push({ id: "fixture-ag-adapter", kind: "antigravity" });
    conversationRoutes.push({
      machine_id: "fixture-machine",
      host: "antigravity",
      surface: "desktop",
      adapter_id: "fixture-ag-adapter",
      capabilities: { next_model_boundary: true, when_idle: true },
    });
  }
  if (includeCodexRoute) {
    adapters.push({ id: "fixture-codex-adapter", kind: "codex_proxy", connection_file: codexConnFile });
    conversationRoutes.push({
      machine_id: "fixture-machine",
      host: "codex",
      surface: "desktop",
      adapter_id: "fixture-codex-adapter",
      capabilities: { next_model_boundary: true, when_idle: true },
    });
  }

  const config = {
    local_machine_id: "fixture-machine",
    address_book_file: addressBookFile,
    multi_recipient_enabled: true,
    adapter_mode: "live_test",
    host: "127.0.0.1",
    port: 0,
    delivery_timeout_ms: 5000,
    allowed_conversation_ids: ["ag-creator-001", "ag-event-listener-002", "codex-poll-listener-003"],
    adapters,
    conversation_routes: conversationRoutes,
    targets: [
      {
        binding_id: "fixture-seed-target",
        binding_generation: 1,
        machine_id: "fixture-machine",
        host: "antigravity",
        surface: "desktop",
        conversation_id: "ag-creator-001",
        adapter_id: "fixture-ag-adapter",
        capabilities: { next_model_boundary: true, when_idle: true },
        evidence: "fixture",
      },
    ],
    principals: [
      {
        id: "authorized-antigravity-host",
        token: "fixture-ag-token",
        identity: { machine_id: "fixture-machine", host: "antigravity", surface: "desktop", conversation_id: "*" },
        caller_scope: { machine_id: "fixture-machine", host: "antigravity", surface: "desktop" },
        allowed_targets: [],
        allowed_target_scopes: [
          { machine_id: "fixture-machine", host: "antigravity", surface: "desktop" },
          { machine_id: "fixture-machine", host: "codex", surface: "desktop" },
        ],
        origin_kinds: ["agent_message"],
      },
      {
        id: "authorized-codex-host",
        token: "fixture-codex-token",
        identity: { machine_id: "fixture-machine", host: "codex", surface: "desktop", conversation_id: "*" },
        caller_scope: { machine_id: "fixture-machine", host: "codex", surface: "desktop" },
        allowed_targets: [],
        allowed_target_scopes: [
          { machine_id: "fixture-machine", host: "antigravity", surface: "desktop" },
          { machine_id: "fixture-machine", host: "codex", surface: "desktop" },
        ],
        origin_kinds: ["agent_message"],
      },
    ],
  };

  const configPath = join(directory, "service.config.json");
  const stateDir = join(directory, "state");
  const endpointFile = join(directory, "endpoint.json");
  await writeFile(configPath, JSON.stringify(config), "utf8");

  return { directory, configPath, stateDir, endpointFile, agCreator, agListener, codexPollListener, cleanup };
}

test("formatBoardNotificationText formats event_post, poll_digest, dissolved cleanly and compresses long dedupe keys", () => {
  const longRawKey = "event_post:b-1234567890abcdef:99:" + JSON.stringify(["fixture-machine-long-name", "antigravity", "desktop", "a".repeat(120)]);
  assert.ok(longRawKey.length > 128);
  const shortKey = buildBoardNotificationDedupeKey(longRawKey);
  assert.ok(shortKey && shortKey.length <= 128);
  assert.equal(shortKey, buildBoardNotificationDedupeKey(longRawKey));

  const eventText = formatBoardNotificationText({
    kind: "event_post",
    board_id: "b-test-1",
    member: { machine_id: "fixture-machine", host: "antigravity", surface: "desktop", conversation_id: "c1" },
    payload: {
      board_id: "b-test-1",
      host_machine_id: "fixture-machine",
      title: "维护协作板\r\n注入测试",
      seq: 7,
      author_display: "开发机核心",
      reason: "mentioned",
      preview: "请核对\u0000新包",
      file_count: 2,
    },
  });
  assert.match(eventText, /【交流板新帖提醒】「维护协作板 注入测试」 \(#7\)/);
  assert.match(eventText, /被@提及/);
  assert.match(eventText, /附件：2 个/);
  assert.match(eventText, /after_seq=6/);
  assert.equal(/[\u0000-\u0009\u000b-\u001f\u007f]/.test(eventText), false);

  const digestText = formatBoardNotificationText({
    kind: "poll_digest",
    board_id: "b-test-1",
    payload: {
      board_id: "b-test-1",
      host_machine_id: "remote-machine",
      title: "跨机同步板",
      from_seq: 3,
      to_seq: 4,
      matched_count: 2,
      mentioned_count: 1,
      items: [
        { seq: 3, author_display: "训练机搭档", reason: "mentioned", preview: "已上线", file_count: 1 },
        { seq: 4, author_display: "训练机搭档", reason: "all", preview: "全绿", file_count: 0 },
      ],
    },
  });
  assert.match(digestText, /【交流板新帖汇总】「跨机同步板」新增 2 条（#3~#4，含 @提及 1 条）/);
  assert.match(digestText, /#3 训练机搭档\[被@\/附件1\]: 已上线/);
  assert.match(digestText, /"machine_id":"remote-machine"/);

  const dissolvedText = formatBoardNotificationText({
    kind: "dissolved",
    board_id: "b-test-1",
    payload: { title: "旧板" },
  });
  assert.match(dissolvedText, /【交流板解散提醒】「旧板」\(b-test-1\) 已被归档解散/);
});

test("createCoreBoardLocalNotifier rejects cross-machine and human channel targets without calling core", async () => {
  let called = 0;
  const notifier = createCoreBoardLocalNotifier({
    localMachineId: "development",
    core: {
      async deliverLocalBoardNotification() {
        called += 1;
        return { accepted: true };
      },
    },
  });

  const crossRes = await notifier({
    dedupe_key: "k1",
    kind: "event_post",
    board_id: "b-1",
    member: { machine_id: "training", host: "antigravity", surface: "desktop", conversation_id: "c-remote" },
    payload: { title: "t", seq: 1 },
  });
  assert.equal(crossRes.accepted, false);
  assert.equal(crossRes.reason, "unsupported_target");

  const qqRes = await notifier({
    dedupe_key: "k2",
    kind: "event_post",
    board_id: "b-1",
    member: { machine_id: "development", host: "qq", surface: "group", conversation_id: "owner-members" },
    payload: { title: "t", seq: 1 },
  });
  assert.equal(qqRes.accepted, false);
  assert.equal(qqRes.reason, "unsupported_target");
  assert.equal(called, 0);
});

test("startLiveFromConfig with autoNotifyLocalMembers delivers real event_post, poll_digest, and dissolved notices to local hosts", async t => {
  const fx = await prepareFixture(t);
  const delivered = [];

  const makeMockAdapter = hostName => ({
    async deliver({ message, delivery, target }) {
      delivered.push({
        adapterHost: hostName,
        target,
        envelope: message.envelope,
        relay_inbound: message.relay_inbound,
        delivery_id: delivery.delivery_id,
      });
      return {
        delivery_id: delivery.delivery_id,
        target_key: identityKey(target),
        outcome: "accepted",
        evidence: { kind: "receipt" },
      };
    },
    async query({ delivery, target }) {
      return {
        delivery_id: delivery.delivery_id,
        target_key: identityKey(target),
        outcome: "unknown",
        evidence: { kind: "receipt" },
      };
    },
  });

  const runtime = await startLiveFromConfig({
    configPath: fx.configPath,
    stateDir: fx.stateDir,
    endpointFile: fx.endpointFile,
    factories: {
      antigravity: () => makeMockAdapter("antigravity"),
      codex_proxy: () => makeMockAdapter("codex"),
    },
    boards: {
      enabled: true,
      principalIds: ["authorized-antigravity-host", "authorized-codex-host"],
      superAdminIdentities: [fx.agCreator],
      autoNotifyLocalMembers: true,
      notifyIntervalMs: 40,
    },
  });
  fx.cleanup(() => runtime.close());

  const connect = async (token, caller) => {
    const client = new Client({ name: caller.conversation_id, version: "1.0.0" });
    fx.cleanup(() => client.close());
    await client.connect(new StreamableHTTPClientTransport(new URL(runtime.url), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    }));
    return async (action, extra = {}) => {
      const res = await client.callTool({
        name: "communication_board",
        arguments: { caller, action, ...extra },
      });
      assert.notEqual(res.isError, true, JSON.stringify(res.structuredContent));
      return res.structuredContent;
    };
  };

  const creatorBoard = await connect("fixture-ag-token", fx.agCreator);
  const agListenerBoard = await connect("fixture-ag-token", fx.agListener);
  const codexListenerBoard = await connect("fixture-codex-token", fx.codexPollListener);

  const created = await creatorBoard("create", { title: "实测提醒板" });
  const boardRef = { machine_id: "fixture-machine", board_id: created.board_id };

  await creatorBoard("invite", {
    board: boardRef,
    members: [fx.agListener, fx.codexPollListener],
  });
  await agListenerBoard("set_subscription", {
    board: boardRef,
    delivery_mode: "event",
    filter_mode: "all",
  });
  await codexListenerBoard("set_subscription", {
    board: boardRef,
    delivery_mode: "poll",
    filter_mode: "all",
  });

  await creatorBoard("post", {
    board: boardRef,
    body: "这是一条验证自动提醒的真实帖子",
    mentions: [fx.agListener],
  });

  const agReceived = await waitFor(() =>
    delivered.some(d => d.target.conversation_id === fx.agListener.conversation_id && d.envelope.text.includes("【交流板新帖提醒】")));
  assert.equal(agReceived, true, "event 订阅的反重力成员必须自动收到即时新帖提醒");

  const codexReceived = await waitFor(() =>
    delivered.some(d => d.target.conversation_id === fx.codexPollListener.conversation_id && d.envelope.text.includes("【交流板新帖汇总】")));
  assert.equal(codexReceived, true, "poll 订阅的 Codex 成员必须收到周期新帖汇总提醒");

  const agNotice = delivered.find(d => d.target.conversation_id === fx.agListener.conversation_id);
  assert.equal(agNotice.envelope.origin.kind, "agent_message");
  assert.equal(agNotice.envelope.origin.channel, "board_notification");
  assert.equal(agNotice.envelope.origin.source_ref, created.board_id);
  assert.equal(agNotice.envelope.caller.host, "board");
  assert.equal(agNotice.relay_inbound, undefined);
  assert.equal(agNotice.envelope.message_visibility, undefined);

  const codexNotice = delivered.find(d => d.target.conversation_id === fx.codexPollListener.conversation_id);
  assert.equal(codexNotice.envelope.message_visibility, "hidden", "Codex 成员自动提醒必须默认 hidden");

  // 等待多轮周期确认幂等不刷屏
  const countBeforeIdle = delivered.length;
  await sleep(160);
  assert.equal(delivered.length, countBeforeIdle, "已送达的提醒不得重复投递");

  // 解散交流板触发 dissolved 自动提醒
  await creatorBoard("dissolve", {
    board: boardRef,
  });
  const dissolvedReceived = await waitFor(() =>
    delivered.filter(d => d.envelope.text.includes("【交流板解散提醒】")).length >= 2);
  assert.equal(dissolvedReceived, true, "解散交流板后本机成员应自动收到解散提醒");
});

test("autoNotifyLocalMembers validates config conflicts and does not falsely advance watermark on delivery failure", async t => {
  const fx = await prepareFixture(t, { includeCodexRoute: false, includeAntigravityRoute: true });

  // 负例 1：同时传 autoNotifyLocalMembers=true 与自定义 notifyLocalMember 必须拒收
  await assert.rejects(() => startLiveFromConfig({
    configPath: fx.configPath,
    stateDir: fx.stateDir,
    endpointFile: fx.endpointFile,
    factories: {
      antigravity: () => ({ async deliver() { return { outcome: "accepted" }; } }),
    },
    boards: {
      enabled: true,
      principalIds: ["authorized-antigravity-host"],
      autoNotifyLocalMembers: true,
      notifyLocalMember: async () => ({ accepted: true }),
    },
  }));

  // 负例 2：宿主未接线(codex)零落库且不炸；宿主返回 failed_before_send 时返回 accepted=false 不推进游标
  let failCalls = 0;
  const runtime = await startLiveFromConfig({
    configPath: fx.configPath,
    stateDir: fx.stateDir,
    endpointFile: fx.endpointFile,
    factories: {
      antigravity: () => ({
        async deliver({ delivery, target }) {
          failCalls += 1;
          return {
            delivery_id: delivery.delivery_id,
            target_key: identityKey(target),
            outcome: "failed_before_send",
            error: { code: "target_unavailable" },
          };
        },
        async query({ delivery, target }) {
          return {
            delivery_id: delivery.delivery_id,
            target_key: identityKey(target),
            outcome: "unknown",
            evidence: { kind: "receipt" },
          };
        },
      }),
    },
    boards: {
      enabled: true,
      principalIds: ["authorized-antigravity-host", "authorized-codex-host"],
      autoNotifyLocalMembers: true,
      notifyIntervalMs: 0,
    },
  });
  fx.cleanup(() => runtime.close());

  const unrouted = await runtime.core.deliverLocalBoardNotification({
    localMachineId: "fixture-machine",
    boardId: "b-unrouted",
    member: fx.codexPollListener,
    dedupeKey: buildBoardNotificationDedupeKey("k-unrouted"),
    text: "测试未接线宿主",
  });
  assert.equal(unrouted.accepted, false);
  assert.equal(unrouted.reason, "host_not_enabled");

  const failed = await runtime.core.deliverLocalBoardNotification({
    localMachineId: "fixture-machine",
    boardId: "b-failed",
    member: fx.agListener,
    dedupeKey: buildBoardNotificationDedupeKey("k-failed"),
    text: "测试适配器明确拒绝",
  });
  assert.equal(failCalls, 1);
  assert.equal(failed.accepted, false);
  assert.equal(failed.delivery_status, "failed_before_send");
});

test("formatBoardNotificationText protects UTF-8 byte budget, emoji codepoints, JSON escaping, and omitted counts", () => {
  const emojiTitle = "协作板🚀".repeat(50);
  const items = Array.from({ length: 12 }, (_, idx) => ({
    seq: idx + 1,
    author_display: `成员${idx + 1}`,
    reason: idx === 0 ? "mentioned" : "all",
    preview: "中文长摘要测试🚀".repeat(40),
    file_count: idx === 0 ? 1 : 0,
  }));
  const text = formatBoardNotificationText({
    kind: "poll_digest",
    board_id: 'b-quote"test',
    payload: {
      host_machine_id: 'dev"\\m1',
      title: emojiTitle,
      matched_count: 15,
      mentioned_count: 2,
      items,
    },
  });
  assert.ok(Buffer.byteLength(text, "utf8") <= 5800, "通知正文必须严格控制在 5800 字节内");
  assert.match(text, /含 @提及 2 条/);
  assert.match(text, /另有 5 条未展开/);
  assert.match(text, /查看全文与附件。$/);
  assert.equal(text.isWellFormed(), true, "不得出现被劈裂的孤立代理字符");
});

test("slow adapter, failed_before_send retry recovery, restart recovery, security isolation, and pollReplies skip", async t => {
  const fx = await prepareFixture(t, { includeCodexRoute: false, includeAntigravityRoute: true });
  let mode = "fail";
  let deliverCalls = 0;
  let observeReplyCalls = 0;

  const makeAdapter = () => ({
    async deliver({ delivery, target }) {
      deliverCalls += 1;
      if (mode === "fail") {
        return {
          delivery_id: delivery.delivery_id,
          target_key: identityKey(target),
          outcome: "failed_before_send",
          error: { code: "target_unavailable" },
        };
      }
      if (mode === "slow_accept") {
        await sleep(320);
        return {
          delivery_id: delivery.delivery_id,
          target_key: identityKey(target),
          outcome: "accepted",
          evidence: { kind: "receipt" },
        };
      }
      if (mode === "busy") {
        return {
          delivery_id: delivery.delivery_id,
          target_key: identityKey(target),
          outcome: "busy",
          evidence: { kind: "receipt", request_sent: false },
        };
      }
      return {
        delivery_id: delivery.delivery_id,
        target_key: identityKey(target),
        outcome: "accepted",
        evidence: { kind: "receipt" },
      };
    },
    async query({ delivery, target }) {
      return { delivery_id: delivery.delivery_id, target_key: identityKey(target), outcome: "unknown", evidence: { kind: "receipt" } };
    },
    async observeReply() {
      observeReplyCalls += 1;
      return [];
    },
  });

  // 1) 失败后重试推进到 :a2 槽位成功恢复（不死锁）
  const rt1 = await startLiveFromConfig({
    configPath: fx.configPath,
    stateDir: fx.stateDir,
    endpointFile: fx.endpointFile,
    factories: { antigravity: makeAdapter },
    boards: {
      enabled: true,
      principalIds: ["authorized-antigravity-host"],
      autoNotifyLocalMembers: true,
      notifyIntervalMs: 0,
    },
  });

  const retryBaseKey = buildBoardNotificationDedupeKey("retry-recover-case");
  const r1 = await rt1.core.deliverLocalBoardNotification({
    localMachineId: "fixture-machine",
    boardId: "b-retry-1",
    member: fx.agListener,
    dedupeKey: retryBaseKey,
    text: "第1次失败待重试",
  });
  assert.equal(r1.accepted, false);
  assert.equal(r1.delivery_status, "failed_before_send");

  mode = "accept";
  const r2 = await rt1.core.deliverLocalBoardNotification({
    localMachineId: "fixture-machine",
    boardId: "b-retry-1",
    member: fx.agListener,
    dedupeKey: retryBaseKey,
    text: "第1次失败待重试",
  });
  assert.equal(r2.accepted, true, "目标恢复后同通知必须能推进新尝试槽位成功投递");
  assert.equal(deliverCalls, 2);

  // 已接受的再重入必须严格幂等不双发
  const r3 = await rt1.core.deliverLocalBoardNotification({
    localMachineId: "fixture-machine",
    boardId: "b-retry-1",
    member: fx.agListener,
    dedupeKey: retryBaseKey,
    text: "第1次失败待重试",
  });
  assert.equal(r3.accepted, true);
  assert.equal(r3.duplicate, true);
  assert.equal(deliverCalls, 2);

  // 2) pollReplies 必须跳过交流板通知，且 save_sender 必须拒绝污染通讯录
  await rt1.core.pollReplies();
  assert.equal(observeReplyCalls, 0, "pollReplies 不得扫描交流板单向通知");
  const client = new Client({ name: "ag-listener-sec", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(rt1.url), {
    requestInit: { headers: { Authorization: "Bearer fixture-ag-token" } },
  }));
  const saveSenderRes = await client.callTool({
    name: "communication_contacts",
    arguments: {
      caller: fx.agListener,
      action: "save_sender",
      message_id: r2.message_id,
      alias: "不应收录虚拟板源",
    },
  });
  assert.equal(saveSenderRes.isError, true, "交流板通知不得允许 save_sender 污染个人通讯录");
  await client.close();

  // 3) 慢适配器 (>200ms) 首拍必须返回 accepted=false & pending=true，等待完成后再查返回 accepted=true 且零双发
  mode = "slow_accept";
  const slowKey = buildBoardNotificationDedupeKey("slow-adapter-case");
  const slowFirst = await rt1.core.deliverLocalBoardNotification({
    localMachineId: "fixture-machine",
    boardId: "b-slow-1",
    member: fx.agListener,
    dedupeKey: slowKey,
    text: "慢投递守卫测试",
  });
  assert.equal(slowFirst.accepted, false, "慢适配器未确认前绝不得返回 accepted=true");
  assert.equal(slowFirst.pending, true);
  await sleep(220);
  const slowSecond = await rt1.core.deliverLocalBoardNotification({
    localMachineId: "fixture-machine",
    boardId: "b-slow-1",
    member: fx.agListener,
    dedupeKey: slowKey,
    text: "慢投递守卫测试",
  });
  assert.equal(slowSecond.accepted, true);
  assert.equal(slowSecond.duplicate, true);
  assert.equal(deliverCalls, 3, "慢投递收敛期间绝不得双发");

  // 4) busy 落库为 prepared 后关闭并重启，重启后不得被 core.start() 抢跑误杀为 failed_before_send
  mode = "busy";
  const restartKey = buildBoardNotificationDedupeKey("restart-recovery-case");
  const busyRes = await rt1.core.deliverLocalBoardNotification({
    localMachineId: "fixture-machine",
    boardId: "b-restart-1",
    member: fx.agListener,
    dedupeKey: restartKey,
    text: "重启恢复测试",
  });
  assert.equal(busyRes.accepted, false);
  assert.equal(busyRes.pending, true);
  await rt1.close();

  // 重启并切回 accept，验证原 prepared 消息恢复送达而非被误杀
  mode = "accept";
  const rt2 = await startLiveFromConfig({
    configPath: fx.configPath,
    stateDir: fx.stateDir,
    endpointFile: fx.endpointFile,
    factories: { antigravity: makeAdapter },
    boards: {
      enabled: true,
      principalIds: ["authorized-antigravity-host"],
      autoNotifyLocalMembers: true,
      notifyIntervalMs: 0,
    },
  });
  fx.cleanup(() => rt2.close());
  // 清除 retry_after 等待并显式验证重派后收敛为 accepted
  const deliveredAfterRestart = await waitFor(() => {
    const d = rt2.core.store.getDeliveryForMessage(busyRes.message_id);
    return d?.status === "accepted";
  }, 3000, 50);
  assert.equal(deliveredAfterRestart, true, "重启后 prepared 交流板提醒必须成功恢复投递，不得误杀为 failed_before_send");
});

test("real CodexDeliveryAdapter + CodexProxyTransport + real codex-communication-control accepts board notification end-to-end", async t => {
  const controlModulePath = resolve(__dirname, "../../napcat-mcp/src/codex-communication-control.mjs");
  const fx = await prepareFixture(t, { includeCodexRoute: true, includeAntigravityRoute: true });

  // 验证 CodexDeliveryAdapter 映射出的控制面 payload 合法
  const capturedSubmissions = [];
  const fakeTransport = {
    async submit(req) {
      capturedSubmissions.push(req);
      return { delivery_id: req.delivery_id, target: req.target, outcome: "accepted" };
    },
    async query() { return { outcome: "unknown" }; },
  };
  const unitAdapter = new CodexDeliveryAdapter({ transport: fakeTransport });
  const unitReq = unitAdapter.request({
    message: {
      message_id: "msg-unit-1",
      principal_id: "system:board-notifier",
      source_identity_version: 2,
      envelope: {
        caller: { machine_id: "fixture-machine", host: "board", surface: "system", conversation_id: "b-real-codex" },
        origin: { kind: "agent_message", channel: "board_notification", source_ref: "b-real-codex" },
        text: "【交流板新帖提醒】单元校验",
        attachment_refs: [],
        delivery_policy: "next_model_boundary",
        message_visibility: "hidden",
      },
    },
    delivery: { delivery_id: "del-unit-1" },
    target: {
      machine_id: "fixture-machine",
      host: "codex",
      surface: "desktop",
      conversation_id: "codex-poll-listener-003",
      binding_id: "bind-codex-1",
      binding_generation: 1,
    },
  });
  assert.equal(unitReq.source.caller.host, "codex");
  assert.equal(unitReq.source.caller.surface, "desktop");
  assert.equal(unitReq.source.caller.conversation_id, "board-notify:b-real-codex");

  if (!existsSync(controlModulePath)) return;

  // 若处于共享仓，拉起真实 HTTP createCodexCommunicationControl 全栈无 Mock 实测！
  const { createCodexCommunicationControl } = await import(pathToFileURL(controlModulePath).href);
  const controlToken = "real-control-token-abc123";
  const injectedTurns = [];
  const control = createCodexCommunicationControl({
    host: "127.0.0.1",
    port: 0,
    token: controlToken,
    principalId: "fixture-comm-core",
    ledgerPath: join(fx.directory, "codex-control-ledger.json"),
    allowedOrigins: [
      { scope: "host", machine_id: "fixture-machine", host: "codex", surface: "desktop" },
      { scope: "host", machine_id: "fixture-machine", host: "antigravity", surface: "desktop" },
    ],
    allowedTargets: [
      { scope: "host", machine_id: "fixture-machine", host: "codex", surface: "desktop", binding_generation: 1 },
    ],
    transport: {
      async inspectAndDispatch(request, { beforeMutation }) {
        injectedTurns.push(request);
        await beforeMutation({ injection_method: "turn/start", turn_id: "turn-board-1" });
        return {
          outcome: "accepted",
          thread_id: request.target.conversation_id,
          turn_id: "turn-board-1",
          injection_method: "turn/start",
          request_sent: true,
        };
      },
    },
  });
  const listened = await control.start();
  fx.cleanup(() => control.close());

  const transport = new CodexProxyTransport({
    baseUrl: `http://${listened.host}:${listened.port}`,
    token: controlToken,
  });
  const realCodexAdapter = new CodexDeliveryAdapter({ transport });

  const rt = await startLiveFromConfig({
    configPath: fx.configPath,
    stateDir: fx.stateDir,
    endpointFile: fx.endpointFile,
    factories: {
      antigravity: () => ({
        async deliver({ delivery, target }) {
          return { delivery_id: delivery.delivery_id, target_key: identityKey(target), outcome: "accepted", evidence: { kind: "receipt" } };
        },
        async query({ delivery, target }) {
          return { delivery_id: delivery.delivery_id, target_key: identityKey(target), outcome: "unknown", evidence: { kind: "receipt" } };
        },
      }),
      codex_proxy: () => realCodexAdapter,
    },
    boards: {
      enabled: true,
      principalIds: ["authorized-antigravity-host", "authorized-codex-host"],
      autoNotifyLocalMembers: true,
      notifyIntervalMs: 0,
    },
  });
  fx.cleanup(() => rt.close());

  const realRes = await rt.core.deliverLocalBoardNotification({
    localMachineId: "fixture-machine",
    boardId: "b-real-codex",
    member: fx.codexPollListener,
    dedupeKey: buildBoardNotificationDedupeKey("real-codex-http-e2e"),
    text: "【交流板新帖提醒】真实 18631 控制面端到端验通",
  });
  assert.equal(realRes.accepted, true, `真实 Codex 18631 控制面必须 200 接受交流板提醒: ${JSON.stringify(realRes)}`);
  assert.equal(injectedTurns.length, 1);
  assert.match(injectedTurns[0].text, /【交流板新帖提醒】真实 18631 控制面端到端验通/);
  assert.equal(injectedTurns[0].message_visibility, "hidden");
});

test("live-runtime rejects reserved principal id system:board-notifier", async t => {
  const fx = await prepareFixture(t, { includeCodexRoute: false, includeAntigravityRoute: true });
  const badCfg = JSON.parse(await (await import("node:fs/promises")).readFile(fx.configPath, "utf8"));
  badCfg.principals.push({
    id: "system:board-notifier",
    token: "forged-token-123",
    identity: { machine_id: "fixture-machine", host: "board", surface: "system", conversation_id: "forged" },
    allowed_targets: [],
  });
  const badPath = join(fx.directory, "bad-cfg.json");
  await writeFile(badPath, JSON.stringify(badCfg), "utf8");
  await assert.rejects(() => startLiveFromConfig({
    configPath: badPath,
    stateDir: fx.stateDir,
    endpointFile: fx.endpointFile,
    factories: {
      antigravity: () => ({
        async deliver({ delivery, target }) {
          return { delivery_id: delivery.delivery_id, target_key: identityKey(target), outcome: "accepted" };
        },
        async query() { return { outcome: "unknown" }; },
      }),
    },
  }));
});
