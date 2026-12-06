import assert from "node:assert/strict";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { CodexDeliveryAdapter } from "../src/adapters/codex.mjs";
import { renderHostMessage, REPLY_OVERDUE_PRINCIPAL_ID } from "../src/adapters/host-message.mjs";
import { identityKey } from "../src/contracts.mjs";
import { startLiveFromConfig } from "../src/live-runtime.mjs";
import { ReplyOverdueMonitor, replyOverdueDedupeKey } from "../src/reply-overdue-monitor.mjs";
import { MessageStore } from "../src/store.mjs";

const minuteMs = 60_000;
const iso = (value) => new Date(value).toISOString();
const sender = { machine_id: "development", host: "codex", surface: "desktop", conversation_id: "test-source" };
const receiver = { machine_id: "development", host: "antigravity", surface: "desktop", conversation_id: "test-target" };
const epoch = Date.now() - 12 * minuteMs;

async function tempRoot() {
  return mkdtemp(join(await realpath(tmpdir()), "core-reply-overdue-"));
}

async function removeRoot(root) {
  assert.equal(dirname(root), await realpath(tmpdir()));
  assert.match(basename(root), /^core-reply-overdue-[A-Za-z0-9]+$/);
  await rm(root, { recursive: true, force: true });
}

async function setupStore(context) {
  const root = await tempRoot();
  const filePath = join(root, "core.sqlite");
  const fixture = { filePath, store: new MessageStore({ filePath }) };
  context.after(async () => {
    fixture.store.close();
    await removeRoot(root);
  });
  return fixture;
}

function seed(store, {
  messageId, source = sender, target = receiver, createdMs = epoch + 1000, acceptedMs = createdMs,
  status = "accepted", processing = "pending", kind = "agent_message", principalId = "fixture-source", replyRequired = true,
}) {
  const text = "isolated-fixture-not-for-reminder";
  const sourceKey = identityKey(source);
  const targetKey = identityKey(target);
  store.insertMessage({
    message_id: messageId, source_key: sourceKey, target_key: targetKey, created_at: iso(createdMs),
    dedupe_key: "original-" + messageId, payload_hash: "fixture", principal_id: principalId, processing,
    envelope: { caller: source, target, origin: { kind }, text, reply_required: replyRequired },
    delivery_status: status,
  });
  store.insertDelivery({
    delivery_id: "delivery-" + messageId, message_id: messageId, target_key: targetKey,
    status, created_at: iso(createdMs), updated_at: iso(acceptedMs),
  });
}

function monitorFixture(store, { now = () => epoch, inspectTargetStatus, deliverNotice, ...options } = {}) {
  const notices = [];
  const overdueStore = store.openReplyOverdueStore();
  const monitor = new ReplyOverdueMonitor({
    store, overdueStore, localMachineId: sender.machine_id, now, inspectTargetStatus,
    deliverNotice: deliverNotice ?? (notice => {
      notices.push(notice);
      return { prepared: true, message_id: "notice-" + notice.originalMessageId };
    }),
    ...options,
  });
  return { monitor, notices, overdueStore };
}

test("accepted but unprocessed starts the ten-minute clock at acceptance, not creation", async context => {
  const { store } = await setupStore(context);
  let nowMs = epoch;
  const { monitor, notices, overdueStore } = monitorFixture(store, {
    now: () => nowMs, inspectTargetStatus: () => ({ host_online: true, conversation_running: false }),
  });
  const original = "synthetic-accepted-stall";
  const acceptedMs = epoch + minuteMs;
  seed(store, { messageId: original, acceptedMs });
  nowMs = acceptedMs + 10 * minuteMs - 1;
  assert.equal((await monitor.scanOnce()).alerted, 0);
  nowMs += 1;
  assert.equal((await monitor.scanOnce()).alerted, 1);
  assert.equal(notices[0].alertKind, "unanswered_timeout");
  assert.deepEqual(notices[0].target, sender);
  assert.equal(notices[0].dedupeKey, replyOverdueDedupeKey(original, "unanswered_timeout"));
  assert.match(notices[0].text, /未见处理进展/u);
  assert.doesNotMatch(notices[0].text, /isolated-fixture-not-for-reminder/);
  assert.equal(overdueStore.hasAlerted(original, "unanswered_timeout"), true);
  assert.equal((await monitor.scanOnce()).alerted, 0);
});

test("done has a full sixty-second grace and can be cleared by a linked reply", async context => {
  const { store } = await setupStore(context);
  let nowMs = epoch;
  const { monitor, notices } = monitorFixture(store, { now: () => nowMs });
  seed(store, { messageId: "done-no-reply", processing: "done" });
  seed(store, { messageId: "done-with-reply", processing: "done" });
  seed(store, { messageId: "done-missing-event", processing: "done" });
  const firstDone = store.appendEvent("done-no-reply", "processing", { processing: "done" });
  store.appendEvent("done-with-reply", "processing", { processing: "done" });
  nowMs = Date.parse(firstDone.created_at) + minuteMs - 1;
  assert.equal((await monitor.scanOnce()).alerted, 0);
  store.appendEvent("done-with-reply", "reply", { message_id: "linked-reply" });
  nowMs += 1;
  assert.equal((await monitor.scanOnce()).alerted, 1);
  assert.deepEqual(notices.map(notice => notice.originalMessageId), ["done-no-reply"]);
  assert.equal(notices[0].alertKind, "done_without_reply");
  assert.match(notices[0].text, /已标记处理完成/u);
});

test("first-enable watermark and recorded alerts survive store restart without hiding later work", async context => {
  const fixture = await setupStore(context);
  let nowMs = epoch;
  const oldMs = epoch - minuteMs;
  seed(fixture.store, { messageId: "previous-history", createdMs: oldMs });
  const first = monitorFixture(fixture.store, { now: () => nowMs });
  seed(fixture.store, { messageId: "first-new" });
  nowMs += 11 * minuteMs;
  seed(fixture.store, { messageId: "later-new", createdMs: nowMs });
  assert.equal((await first.monitor.scanOnce()).alerted, 1);
  assert.equal(first.notices[0].originalMessageId, "first-new");
  fixture.store.close();
  fixture.store = new MessageStore({ filePath: fixture.filePath });
  nowMs += 11 * minuteMs;
  const later = monitorFixture(fixture.store, { now: () => nowMs });
  assert.equal(later.overdueStore.getEnabledSinceAt(), iso(epoch));
  assert.equal(later.overdueStore.hasAlerted("first-new", "unanswered_timeout"), true);
  assert.equal((await later.monitor.scanOnce()).alerted, 1);
  assert.deepEqual(later.notices.map(notice => notice.originalMessageId), ["later-new"]);
});

test("only unreplied local agent-to-agent originals qualify, with one status check per target", async context => {
  const { store } = await setupStore(context);
  let nowMs = epoch;
  let probes = 0;
  const { monitor, notices } = monitorFixture(store, {
    now: () => nowMs,
    inspectTargetStatus: () => {
      probes += 1;
      return { host_online: true, conversation_running: true, consumption_activity: { health_hint: "possible_stall" } };
    },
  });
  for (const [messageId, options] of [
    ["human-qq", { target: { ...receiver, host: "qq", surface: "private" } }],
    ["human-catlink", { target: { ...receiver, host: "catlink", surface: "bridge" } }],
    ["human-origin", { kind: "human_message" }],
    ["self", { target: sender }],
    ["system", { principalId: "system:reply-overdue-monitor" }],
    ["remote-origin", { source: { ...sender, machine_id: "training" } }],
    ["processing-failed", { processing: "failed" }],
    ["send-unknown", { status: "unknown" }],
    ["reply-optional", { replyRequired: false }],
    ["already-replied", {}],
    ["pending", {}],
    ["running", { processing: "processing" }],
  ]) seed(store, { messageId, ...options });
  store.appendEvent("already-replied", "reply", { message_id: "linked-reply" });
  nowMs += 11 * minuteMs;
  assert.equal((await monitor.scanOnce()).alerted, 2);
  assert.deepEqual(new Set(notices.map(notice => notice.originalMessageId)), new Set(["pending", "running"]));
  for (const notice of notices) assert.match(notice.text, /运行态但近期未见模型推进/u);
  assert.equal(probes, 1);
});

test("status inspection is bounded even if a reader ignores abort, and a late reply suppresses the alert", async context => {
  const { store } = await setupStore(context);
  let nowMs = epoch;
  let signal;
  const { monitor, notices } = monitorFixture(store, {
    now: () => nowMs, statusTimeoutMs: 100,
    inspectTargetStatus: (_target, options) => {
      signal = options.signal;
      return new Promise(() => {});
    },
  });
  const other = monitorFixture(store, {
    now: () => nowMs,
    inspectTargetStatus: () => store.appendEvent("replied-during-read", "reply", { message_id: "late" }),
  });
  seed(store, { messageId: "replied-during-read" });
  nowMs += 11 * minuteMs;
  assert.equal((await other.monitor.scanOnce()).alerted, 0);
  seed(store, { messageId: "slow-status", createdMs: epoch + 2000 });
  const [outcome] = await Promise.all([monitor.scanOnce(), delay(150)]);
  assert.equal(outcome.alerted, 1);
  assert.equal(signal.aborted, true);
  assert.match(notices[0].text, /无法确认/u);
});

test("a temporarily unreachable sender does not block subsequent overdue originals", async context => {
  const { store } = await setupStore(context);
  const attempts = [];
  let nowMs = epoch;
  const { monitor } = monitorFixture(store, {
    now: () => nowMs, maxAlertsPerTick: 1,
    deliverNotice: (notice) => {
      attempts.push(notice.originalMessageId);
      if (notice.originalMessageId === "unavailable-first") return { accepted: false };
      return { prepared: true, message_id: "newer-reminder" };
    },
  });
  seed(store, { messageId: "unavailable-first", createdMs: epoch + 1 });
  seed(store, { messageId: "available-next", createdMs: epoch + 2 });
  nowMs += 11 * minuteMs;
  assert.equal((await monitor.scanOnce()).alerted, 0);
  assert.equal((await monitor.scanOnce()).alerted, 1);
  assert.deepEqual(attempts, ["unavailable-first", "available-next"]);
});

test("逾期提醒区分当前执行失败、无时间关联、旧失败和已经恢复运行", async context => {
  const { store } = await setupStore(context);
  const acceptedMs = epoch + 1000;
  let nowMs = epoch;
  const observations = new Map([
    ["missing-model", { execution_failure: { code: "plan_model_not_specified", current: true, occurred_at: iso(acceptedMs + 18), shortError: "PRIVATE_FIXTURE_ERROR" } }],
    ["before-receipt", { execution_failure: { code: "plan_model_not_specified", current: true, occurred_at: iso(acceptedMs + 18) } }],
    ["blocked", { execution_failure: { code: "policy_blocked", current: true } }],
    ["older-api", { execution_failure: { code: "api_error", current: true, occurred_at: iso(acceptedMs - 1) } }],
    ["running-again", { conversation_running: true, execution_failure: { code: "executor_error", current: true, occurred_at: iso(acceptedMs + 30) } }],
  ]);
  const { monitor, notices } = monitorFixture(store, {
    now: () => nowMs,
    inspectTargetStatus: target => ({
      host_online: true, conversation_exists: true, conversation_running: false, ...observations.get(target.conversation_id),
    }),
  });
  for (const name of observations.keys()) {
    seed(store, { messageId: name, target: { ...receiver, conversation_id: name }, acceptedMs: name === "before-receipt" ? acceptedMs + 200 : acceptedMs });
  }
  nowMs += 11 * minuteMs;
  assert.equal((await monitor.scanOnce()).alerted, 5);
  const alerts = new Map(notices.map(notice => [notice.originalMessageId, notice.text]));
  assert.match(alerts.get("missing-model"), /原信接收后.*未指定有效的规划模型.*尚不能确认是这封原信触发/u);
  assert.doesNotMatch(alerts.get("missing-model"), /PRIVATE_FIXTURE_ERROR/u);
  assert.match(alerts.get("before-receipt"), /未指定有效的规划模型.*早于原信的接收回执.*不能确认/u);
  assert.match(alerts.get("blocked"), /安全策略拦截.*缺少时间证据/u);
  assert.match(alerts.get("blocked"), /不要自动重试或换通道/u);
  assert.doesNotMatch(alerts.get("older-api"), /上游 API 报错/u);
  assert.match(alerts.get("running-again"), /仍在运行/u);
  assert.doesNotMatch(alerts.get("running-again"), /执行器报错/u);
});

test("跨机逾期提醒不比较两机时钟，也不把目标的一次错误归给两封原信", async context => {
  const { store } = await setupStore(context);
  const acceptedMs = epoch + 1000;
  let nowMs = epoch;
  const clockOffsets = { "slow-clock": -5 * minuteMs, "fast-clock": 5 * minuteMs };
  const { monitor, notices } = monitorFixture(store, {
    now: () => nowMs,
    inspectTargetStatus: target => ({
      host_online: true, conversation_exists: true, conversation_running: false,
      execution_failure: { code: "api_error", current: true, occurred_at: iso(acceptedMs + clockOffsets[target.conversation_id]) },
    }),
  });
  for (const targetId of Object.keys(clockOffsets)) {
    const target = { ...receiver, machine_id: "training", conversation_id: targetId };
    for (const index of [1, 2]) seed(store, { messageId: `${targetId}-${index}`, target, acceptedMs: acceptedMs + index });
  }
  nowMs += 11 * minuteMs;
  assert.equal((await monitor.scanOnce()).alerted, 4);
  for (const notice of notices) {
    assert.match(notice.text, /上游 API 报错.*跨机状态不能确认与这封原信的关系/u);
    assert.doesNotMatch(notice.text, /原信接收后|早于原信/u);
  }
});

test("consumption activity aggregates exact recipient or one host without returning raw messages", async context => {
  const { store } = await setupStore(context);
  const base = Date.now() - 20 * minuteMs;
  const sibling = { ...receiver, conversation_id: "different-conversation" };
  seed(store, { messageId: "stalled-original", createdMs: base });
  seed(store, { messageId: "acknowledged-original", createdMs: base, target: sibling, processing: "done" });
  seed(store, { messageId: "other-host", createdMs: base, target: { ...receiver, machine_id: "training" } });
  const ack = store.appendEvent("acknowledged-original", "processing", { processing: "done" });
  const reply = store.appendEvent("acknowledged-original", "reply", { message_id: "paired" });
  const nowMs = Date.now() + 1;
  const exact = store.summarizeConsumptionActivity({ targetKey: identityKey(receiver), nowMs });
  const combined = store.summarizeConsumptionActivity({ hostScope: receiver, nowMs });
  assert.equal(exact.unprocessed_accepted_count, 1);
  assert.equal(exact.stalled_reply_required_count, 1);
  assert.equal(exact.last_ack_at, null);
  assert.equal(combined.unprocessed_accepted_count, 1);
  assert.equal(combined.pending_reply_required_count, 1);
  assert.equal(combined.done_without_reply_count, 0);
  assert.equal(combined.last_ack_at, ack.created_at);
  assert.equal(combined.last_reply_at, reply.created_at);
  assert.doesNotMatch(JSON.stringify(combined), /original|different-conversation|paired|isolated-fixture/);
});

function configuredTarget(identity, adapterId) {
  return { ...identity, binding_id: identity.conversation_id, binding_generation: 1, adapter_id: adapterId,
    capabilities: { next_model_boundary: true, when_idle: true } };
}

async function setupRuntime(context, replyOverdueAlert, onError) {
  const root = await tempRoot();
  const configPath = join(root, "config.json");
  const notices = [];
  const exact = { id: "fixture-source", token: "isolated-source-token-123456", identity: sender,
    allowed_targets: [receiver.conversation_id], origin_kinds: ["agent_message"] };
  const scoped = { id: "fixture-scoped", token: "isolated-scope-token-123456", identity: { ...sender, conversation_id: "test-scope" },
    allowed_targets: [], allowed_target_scopes: [{ machine_id: "development", host: "antigravity", surface: "desktop" }],
    origin_kinds: ["agent_message"] };
  context.after(async () => removeRoot(root));
  await writeFile(configPath, JSON.stringify({
    adapter_mode: "live_test", local_machine_id: "development", port: 0,
    adapters: [{ id: "fake-codex", kind: "codex_proxy", connection_file: join(root, "not-used.json") },
      { id: "fake-ag", kind: "antigravity" }],
    targets: [configuredTarget(sender, "fake-codex"), configuredTarget(receiver, "fake-ag")],
    principals: [exact, scoped],
    allowed_conversation_ids: [sender.conversation_id, receiver.conversation_id, scoped.identity.conversation_id],
  }));
  const runtime = await startLiveFromConfig({
    configPath, stateDir: join(root, "state"), endpointFile: join(root, "endpoint.json"), replyOverdueAlert, onError,
    factories: {
      codex_proxy: () => new CodexDeliveryAdapter({
        transport: { submit: (request) => {
          notices.push(request);
          return { delivery_id: request.delivery_id, target: request.target, outcome: "accepted" };
        }, query: async () => null },
      }),
      antigravity: () => ({
        deliver: async ({ delivery, target }) => ({ delivery_id: delivery.delivery_id, target_key: identityKey(target), outcome: "accepted" }),
        query: async () => null,
      }),
    },
  });
  return { runtime, exact, scoped, notices };
}

async function within(predicate, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await delay(25);
  }
  assert.ok(predicate(), "expected isolated runtime state did not arrive");
}

test("live runtime dispatches a hidden reminder only to the sender with independent durable identity", async context => {
  const { runtime, exact, scoped, notices } = await setupRuntime(context, { overdueMs: 50, pollIntervalMs: 100 });
  try {
    const request = { caller: sender, target: receiver, reply_required: true, text: "isolated original" };
    const { message: sent } = await runtime.core.sendMessage({ principal_id: exact.id }, request);
    await within(() => notices.length === 1);
    const [notice] = notices;
    await within(() => runtime.core.store.getDeliveryForMessage(notice.message_id)?.status === "accepted");
    assert.equal(notice.message_visibility, "hidden");
    assert.equal(notice.delivery_policy, "next_model_boundary");
    assert.deepEqual(notice.source.caller, { ...sender, conversation_id: "reply-overdue:monitor" });
    assert.equal(notice.target.conversation_id, sender.conversation_id);
    assert.match(notice.body.text, /^这是交流核心发出的回复超期提醒。/u);
    const saved = runtime.core.store.getMessage(notice.message_id);
    assert.equal(saved.principal_id, REPLY_OVERDUE_PRINCIPAL_ID);
    assert.equal(saved.envelope.origin.source_ref, sent.message_id);
    assert.equal(saved.envelope.reply_required, false);
    assert.equal(saved.envelope.in_reply_to, null);
    assert.equal(runtime.core.store.hasReplyEvent(sent.message_id), false);
    assert.match(renderHostMessage({ message: saved, delivery: runtime.core.store.getDeliveryForMessage(notice.message_id), target: notice.target }),
      /^这是交流核心发出的回复超期提醒。/u);
    assert.equal(runtime.replyOverdueMonitor.getDiagnostics().alerts_sent, 1);
    const duplicate = runtime.core.deliverReplyOverdueNotice({
      target: sender, originalMessageId: sent.message_id, alertKind: "unanswered_timeout",
      dedupeKey: replyOverdueDedupeKey(sent.message_id, "unanswered_timeout"), text: "changed classification after restart",
    });
    assert.equal(duplicate.duplicate, true);
    assert.equal(duplicate.message_id, notice.message_id);
    const wrongRecipient = runtime.core.deliverReplyOverdueNotice({
      target: receiver, originalMessageId: sent.message_id, alertKind: "unanswered_timeout",
      dedupeKey: replyOverdueDedupeKey(sent.message_id, "unanswered_timeout"), text: "not allowed",
    });
    assert.equal(wrongRecipient.prepared, undefined);
    const exactStatus = await runtime.core.getStatus({ principal_id: exact.id }, { caller: exact.identity, ...receiver });
    assert.equal(exactStatus.consumption_activity.scope, "conversation");
    const hostRef = { machine_id: receiver.machine_id, host: receiver.host, surface: receiver.surface };
    const limitedHost = await runtime.core.getStatus({ principal_id: exact.id }, { caller: exact.identity, ...hostRef });
    assert.equal(limitedHost.consumption_activity, undefined);
    const scopedHost = await runtime.core.getStatus({ principal_id: scoped.id }, { caller: scoped.identity, ...hostRef });
    assert.equal(scopedHost.consumption_activity.scope, "host");
  } finally {
    await runtime.close();
  }
});

test("disabled runtime does not create a first-enable watermark", async context => {
  const { runtime } = await setupRuntime(context, false);
  try {
    assert.equal(runtime.replyOverdueMonitor, undefined);
    assert.equal(runtime.core.store.openReplyOverdueStore().getEnabledSinceAt(), null);
  } finally {
    await runtime.close();
  }
});

test("a monitor loop failure and a rejecting error sink leave ordinary delivery running", async context => {
  const reports = [];
  const fatalErrors = [];
  const { runtime, exact } = await setupRuntime(context, {
    pollIntervalMs: 100,
    onError: async (message) => {
      reports.push(message);
      throw new Error("isolated-report-sink-rejection");
    },
  }, (message) => { fatalErrors.push(message); });
  try {
    runtime.replyOverdueMonitor.scanOnce = async () => { throw new Error("isolated-monitor-error-not-for-logs"); };
    await within(() => reports.length > 0);
    assert.doesNotMatch(reports.join(""), /isolated-monitor-error/);
    assert.equal(fatalErrors.length, 0);
    const { message: sent } = await runtime.core.sendMessage({ principal_id: exact.id }, {
      caller: sender, target: receiver, reply_required: false, text: "ordinary test message",
    });
    await within(() => runtime.core.store.getDeliveryForMessage(sent.message_id)?.status === "accepted");
  } finally {
    await runtime.close();
  }
});
