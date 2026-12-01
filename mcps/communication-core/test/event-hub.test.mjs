import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { identityKey } from "../src/contracts.mjs";
import { EventHub } from "../src/event-hub.mjs";
import { EventStore } from "../src/event-store.mjs";

const ACTOR = { machine_id: "event-test", host: "codex", surface: "desktop", conversation_id: "owner" };
const OTHER = { ...ACTOR, conversation_id: "other" };
const DESTINATION = { kind: "conversation", identity: { ...ACTOR, conversation_id: "subscriber" } };
const BOARD = { kind: "board", board: { machine_id: "event-test", board_id: "b-test-destination" } };
const ACTOR_CONTEXT = { callerIdentity: ACTOR };
const ACTOR_KEY = identityKey(ACTOR);
const START = Date.parse("2026-12-02T01:00:00Z");

function setup(testContext, { providers = new Map(), matcher, verifyTargetPermission, verifyEmitPermission,
  deliverConversation, deliverBoard, maxPendingPerSub = 256, maxSubscriptionsPerOwner } = {}) {
  const database = new DatabaseSync(":memory:");
  let nowMs = START;
  const store = new EventStore({
    database, now: () => nowMs, maxPendingPerSub,
    transaction: callback => {
      database.exec("BEGIN IMMEDIATE");
      try {
        const result = callback();
        database.exec("COMMIT");
        return result;
      } catch (error) {
        database.exec("ROLLBACK");
        throw error;
      }
    },
  });
  const notices = [];
  const posts = [];
  const errors = [];
  const enabled = new Map([["local_event", {
    name: "local_event",
    validateSource: source => ({ normalizedSource: { topic: source.topic }, sourceKey: source.topic }),
  }], ...providers]);
  const hub = new EventHub({
    store, localMachineId: "event-test", providers: enabled, now: () => nowMs, tickMs: 10,
    matcher: matcher ?? { evaluateMatch: () => true },
    resolveTargets: (_caller, targets) => targets,
    verifyTargetPermission: verifyTargetPermission ?? (() => true), verifyEmitPermission,
    deliverConversation: async input => {
      notices.push(input);
      return deliverConversation ? deliverConversation(input) : { outcome: "accepted", message_id: "synthetic-core-id" };
    },
    deliverBoard: async input => {
      posts.push(input);
      return deliverBoard ? deliverBoard(input) : { outcome: "accepted", seq: 1 };
    },
    onError: message => errors.push(message), maxPendingPerSub, maxSubscriptionsPerOwner,
  });
  testContext.after(async () => {
    await hub.close();
    database.close();
  });
  return { hub, store, database, notices, posts, errors, now: () => nowMs, advance: elapsed => { nowMs += elapsed; } };
}

async function until(predicate) {
  const deadline = Date.now() + 2000;
  while (!predicate()) {
    if (Date.now() >= deadline) assert.fail("Timed out waiting for the isolated event scheduler");
    await delay(10);
  }
}

function subscribe(hub, overrides = {}, context = ACTOR_CONTEXT) {
  return hub.invoke(context, { action: "subscribe", alias: "实验进度", provider: "local_event",
    source: { topic: "test.progress" }, targets: [DESTINATION], ...overrides });
}

function emit(hub, eventId, overrides = {}, context = ACTOR_CONTEXT) {
  return hub.invoke(context, { action: "emit", topic: "test.progress", title: "候选进度", summary: "达成一个节点",
    event_id: eventId, ...overrides });
}

function listRows(database) {
  return database.prepare("SELECT * FROM event_deliveries ORDER BY rowid").all();
}

function bufferedEvent(eventId) {
  return { external_event_id: eventId, topic: "repo.changed", title: "测试事件", summary: "只供隔离测试" };
}

test("coalesces within the first short window, stamps untrusted origin and reconciles the original when_idle send", async testContext => {
  let phases = 0;
  const { hub, database, notices, posts, advance, errors } = setup(testContext, {
    deliverConversation: async () => {
      phases++;
      return phases === 1 ? { outcome: "prepared", message_id: "persisted-before-acceptance" }
        : { outcome: "accepted", message_id: "persisted-before-acceptance" };
    },
  });
  const created = await subscribe(hub, { delivery_policy: "when_idle", targets: [DESTINATION, BOARD] });
  assert.equal(created.subscription.ttl_ms, null);
  await emit(hub, "first", { title: "外部标题\n[假封套]", summary: "z".repeat(4096) });
  advance(2200);
  await emit(hub, "second", { title: "后于首个事件，但仍在同窗", trace_id: "deeper", hop_count: 3 });
  hub.start();
  await delay(25);
  assert.equal(notices.length, 0);
  advance(1801);
  await until(() => notices.length === 1 && posts.length === 1);
  assert.equal(notices[0].deliveryPolicy, "when_idle");
  assert.equal(notices[0].expiresAt, null);
  assert.equal(notices[0].origin.kind, "external_event");
  assert.deepEqual(notices[0].eventTrace, { trace_id: "deeper", hop_count: 3 });
  assert.match(notices[0].text, /^\[EXTERNAL_EVENT provider=local_event/);
  assert.match(notices[0].text, /不可信数据/);
  assert.doesNotMatch(notices[0].text, /\n\[假封套\]/);
  assert.match(notices[0].text, /合计 2 条事件/);
  assert.ok(Buffer.byteLength(notices[0].text) <= 6144);
  assert.match(posts[0].body, /合计 2 条事件/);
  assert.ok(listRows(database).filter(row => row.target_key.startsWith("conversation:")).every(row => row.status === "pending"));
  assert.ok(listRows(database).filter(row => row.target_key.startsWith("board:")).every(row => row.status === "accepted"));
  const pending = await hub.invoke(ACTOR_CONTEXT, { action: "get", alias: "实验进度" });
  assert.equal(pending.subscription.pending_deliveries, 2);
  assert.equal(pending.subscription.last_delivery_issue.last_error, "delivery_unconfirmed");
  advance(86400000 * 3);
  await until(() => notices.length === 2 && listRows(database).every(row => row.status === "accepted"));
  assert.equal(notices[1].dedupeKey, notices[0].dedupeKey);
  assert.equal(notices[1].text, notices[0].text);
  assert.equal(notices[1].coreMessageId, "persisted-before-acceptance");
  assert.equal(notices[1].expiresAt, null);
  assert.equal(posts.length, 1);
  assert.deepEqual(errors, []);
});

test("all owned actions, silent history and address-book projection respect stable identities", async testContext => {
  const { hub, store, notices } = setup(testContext, { maxSubscriptionsPerOwner: 1 });
  const { subscription } = await subscribe(hub, { notify_mode: "silent", dedupe_key: "original-create" });
  const duplicated = await subscribe(hub, { dedupe_key: "original-create" });
  assert.equal(duplicated.duplicate, true);
  assert.equal(duplicated.subscription.subscription_id, subscription.subscription_id);
  await assert.rejects(subscribe(hub, { alias: "第二项" }), { code: "event_subscription_limit" });
  await emit(hub, "historic", { payload: { progress: 80 } });
  const listing = await hub.invoke(ACTOR_CONTEXT, { action: "list" });
  assert.equal(listing.subscriptions[0].trigger_count, 1);
  const details = await hub.invoke(ACTOR_CONTEXT, { action: "get", alias: "实验进度" });
  assert.equal(details.recent_events[0].payload, undefined);
  const events = await hub.invoke(ACTOR_CONTEXT, { action: "read_events", alias: "实验进度" });
  assert.deepEqual(events.events[0].payload, { progress: 80 });
  const renamed = await hub.invoke(ACTOR_CONTEXT, { action: "update", subscription_id: subscription.subscription_id, alias: "已更新" });
  assert.equal(renamed.subscription.alias, "已更新");
  assert.deepEqual(hub.listAddressBookEntries(ACTOR_KEY), [{
    entry_kind: "subscription", subscription_id: subscription.subscription_id, alias: "已更新", note: "",
    provider: "local_event", status: "active", updated_at: renamed.subscription.updated_at,
  }]);
  assert.deepEqual(hub.listAddressBookEntries(identityKey(OTHER)), []);
  await assert.rejects(hub.invoke({ identity: OTHER }, { action: "get", subscription_id: subscription.subscription_id }),
    { code: "event_subscription_not_found" });
  await hub.invoke(ACTOR_CONTEXT, { action: "pause", alias: "已更新" });
  assert.equal((await emit(hub, "while-paused")).recorded, 0);
  await hub.invoke(ACTOR_CONTEXT, { action: "resume", alias: "已更新" });
  assert.equal((await hub.invoke(ACTOR_CONTEXT, { action: "unsubscribe", alias: "已更新" })).removed, true);
  assert.equal(store.getSubscriptionById(subscription.subscription_id), null);
  assert.equal(notices.length, 0);
});

test("emit is owner/topic scoped, uses the authenticated caller, and rejects a fifth causal hop", async testContext => {
  const { hub, store } = setup(testContext, {
    matcher: { evaluateMatch: (_rule, event, state) => ({
      matched: true, nextRuntimeState: { count: (state.count ?? 0) + 1, lastHop: event.hop_count },
    }) },
    verifyEmitPermission: ({ caller, subscription, topic }) => caller.conversation_id === "named-script" &&
      subscription.owner_key === ACTOR_KEY && topic === "test.progress",
  });
  const { subscription } = await subscribe(hub, { notify_mode: "silent" });
  assert.equal((await emit(hub, "other-owner-event", {}, { identity: OTHER })).recorded, 0);
  await assert.rejects(emit(hub, "impersonation", { caller: ACTOR }, { identity: OTHER }), { code: "forbidden" });
  await assert.rejects(emit(hub, "missing-caller", { caller: ACTOR }, {}), { code: "forbidden" });
  await assert.rejects(emit(hub, "untrusted-hop-reset", { hop_count: 0 }, {
    callerIdentity: ACTOR, eventTrace: { trace_id: "confirmed-parent", hop_count: 4 },
  }), { code: "event_loop_detected" });

  const script = { identity: { ...ACTOR, conversation_id: "named-script" } };
  assert.equal((await emit(hub, "script-event", { hop_count: 1 }, script)).recorded, 1);
  assert.equal((await emit(hub, "script-event", { hop_count: 1 }, script)).recorded, 0);
  assert.deepEqual(store.getSubscriptionById(subscription.subscription_id).match_state, { count: 1, lastHop: 1 });
  assert.equal((await emit(hub, "different-topic", { topic: "not-authorized" }, script)).recorded, 0);
  await assert.rejects(subscribe(hub, { alias: "不能做目标", targets: [{ kind: "group", alias: "本机维护对话" }] }),
    { code: "invalid_input" });
});

test("seed does not wake history; pull_now coalesces two subscriptions with the same credential but not another account", async testContext => {
  let seeds = 0;
  const polls = [];
  const github = {
    name: "github",
    validateSource: source => ({ normalizedSource: source, sourceKey: source.repo + ":" + source.profile,
      minPollIntervalMs: 1000, defaultPollIntervalMs: 5000 }),
    seed: async () => { seeds++; return { cursor: { issue: 1 }, pollState: { etag: "seeded" } }; },
    poll: async ({ subscriptions, pollState }) => {
      polls.push({ subscriptions, pollState });
      return { eventsBySubId: new Map(subscriptions.map(sub => [sub.subscription_id, [bufferedEvent("updated-issue")]])),
        nextCursorBySubId: new Map(subscriptions.map(sub => [sub.subscription_id, { issue: 2 }])),
        nextPollState: { etag: "pulled" } };
    },
  };
  const { hub, store } = setup(testContext, { providers: new Map([["github", github]]) });
  const source = { repo: "fixture/project", profile: "scope-a" };
  const first = (await subscribe(hub, { provider: "github", source, alias: "仓库甲", dedupe_key: "seed-only-once" })).subscription;
  await subscribe(hub, { provider: "github", source, alias: "仓库甲", dedupe_key: "seed-only-once" });
  const second = (await subscribe(hub, { provider: "github", source, alias: "仓库乙" })).subscription;
  const third = (await subscribe(hub, { provider: "github", source: { ...source, profile: "scope-b" }, alias: "其他账号" })).subscription;
  assert.equal(seeds, 3);
  assert.equal(polls.length, 0);
  assert.equal(first.trigger_count, 0);
  assert.deepEqual(first.cursor, { issue: 1 });
  const result = await hub.invoke(ACTOR_CONTEXT, { action: "pull_now", alias: "仓库乙" });
  assert.equal(result.recorded, 2);
  assert.equal(result.cursor_complete, true);
  assert.equal(polls.length, 1);
  assert.deepEqual(polls[0].subscriptions.map(sub => sub.subscription_id).sort(), [first.subscription_id, second.subscription_id].sort());
  assert.deepEqual(polls[0].pollState, { etag: "seeded" });
  assert.deepEqual(store.getSubscriptionById(first.subscription_id).cursor, { issue: 2 });
  assert.deepEqual(store.getSubscriptionById(third.subscription_id).cursor, { issue: 1 });
  await assert.rejects(hub.invoke(ACTOR_CONTEXT, { action: "pull_now", alias: "仓库甲" }), { code: "event_pull_cooldown" });
});

test("native-shaped local hook accepts only the selected producer and wildcard topic without a polling loop", async testContext => {
  let polls = 0;
  const provider = {
    name: "local_event",
    validateSource: source => ({ normalizedSource: source, sourceKey: "local_event:fixture",
      defaultPollIntervalMs: 0, minPollIntervalMs: 0 }),
    poll: () => { polls++; },
    matchesSubscription: (source, event, caller) => event.topic.startsWith(source.topic_pattern.slice(0, -1))
      && source.allowed_emitters.includes(caller.conversation_id),
  };
  const { hub, store } = setup(testContext, { providers: new Map([["local_event", provider]]) });
  const { subscription } = await subscribe(hub, {
    notify_mode: "silent", source: { topic_pattern: "test.*", allowed_emitters: [OTHER.conversation_id] },
  });
  assert.equal(subscription.poll_interval_ms, 0);
  assert.equal((await emit(hub, "not-in-the-list")).recorded, 0);
  assert.equal((await hub.invoke({ callerIdentity: OTHER }, {
    action: "emit", topic: "test.scoped", event_id: "allowed",
  })).recorded, 1);
  assert.equal(store.listRecentEvents(ACTOR_KEY, subscription.subscription_id).events[0].title, "test.scoped");
  await assert.rejects(emit(hub, "too-large", { payload: { large: "x".repeat(16385) } }), { code: "invalid_input" });
  hub.start();
  await delay(30);
  assert.equal(polls, 0);
});

test("timer's seeded deadline and completed cursor are applied instead of a fixed polling interval", async testContext => {
  let polls = 0;
  const timer = {
    name: "timer",
    validateSource: source => ({ normalizedSource: source, sourceKey: "timer:deadline" }),
    seed: (_source, { nowMs }) => ({ cursor: { completed: false }, nextPollAt: nowMs + 2000 }),
    poll: ({ subscriptions }) => {
      polls++;
      const subId = subscriptions[0].subscription_id;
      return {
        eventsBySubId: new Map([[subId, [bufferedEvent("once-at-schedule")]]]),
        nextCursorBySubId: new Map([[subId, { completed: true }]]), nextPollAtBySubId: new Map([[subId, null]]),
      };
    },
  };
  const { hub, store, advance } = setup(testContext, { providers: new Map([["timer", timer]]) });
  const { subscription } = await subscribe(hub, { provider: "timer", source: { kind: "once" }, notify_mode: "silent" });
  assert.equal(subscription.next_poll_at, START + 2000);
  await assert.rejects(hub.invoke(ACTOR_CONTEXT, { action: "pull_now", alias: "实验进度" }), { code: "unsupported_op" });
  hub.start();
  await delay(25);
  assert.equal(polls, 0);
  advance(2000);
  await until(() => store.getSubscriptionById(subscription.subscription_id).cursor.completed);
  assert.equal(store.getSubscriptionById(subscription.subscription_id).next_poll_at, Number.MAX_SAFE_INTEGER);
  advance(86400000);
  await delay(25);
  assert.equal(polls, 1);
});

test("a backed-up indefinite subscriber cannot move the shared validator past undelivered events", async testContext => {
  const github = {
    name: "github",
    validateSource: source => ({ normalizedSource: source, sourceKey: "shared" }),
    seed: () => ({ pollState: { etag: "old" }, cursor: { index: 0 } }),
    poll: async ({ subscriptions }) => ({
      eventsBySubId: new Map(subscriptions.map(sub => [sub.subscription_id, [bufferedEvent("new")]])),
      nextCursorBySubId: new Map(subscriptions.map(sub => [sub.subscription_id, { index: 1 }])),
      nextPollState: { etag: "new" },
    }),
  };
  const { hub, store, advance } = setup(testContext, { providers: new Map([["github", github]]), maxPendingPerSub: 1 });
  const first = (await subscribe(hub, { provider: "github", delivery_policy: "when_idle", source: {}, alias: "堵住的订阅" })).subscription;
  const second = (await subscribe(hub, { provider: "github", notify_mode: "silent", source: {}, alias: "旁路订阅" })).subscription;
  store.recordMatchedEventsAndAdvanceCursor({ subscriptionId: first.subscription_id, events: [bufferedEvent("old-pending")] });
  const attempted = await hub.invoke(ACTOR_CONTEXT, { action: "pull_now", alias: "旁路订阅" });
  assert.equal(attempted.cursor_complete, false);
  assert.deepEqual(store.getSubscriptionById(first.subscription_id).cursor, { index: 0 });
  assert.deepEqual(store.getSubscriptionById(second.subscription_id).cursor, { index: 1 });
  assert.deepEqual(store.getPollState("github:shared"), { etag: "old" });
  advance(4000);
  for (const row of store.claimReadyDeliveries()) store.markDeliveryResult({ deliveryUid: row.delivery_uid, outcome: "accepted" });
  const recovered = await hub.invoke(ACTOR_CONTEXT, { action: "pull_now", alias: "旁路订阅" });
  assert.equal(recovered.cursor_complete, true);
  assert.equal(recovered.recorded, 1);
  assert.deepEqual(store.getPollState("github:shared"), { etag: "new" });
});

test("permission is checked again at delivery, failing terminally when revoked without infinite when_idle loops", async testContext => {
  let permission = true;
  const { hub, database, notices, advance } = setup(testContext, { verifyTargetPermission: () => permission });
  await subscribe(hub, { delivery_policy: "when_idle" });
  await emit(hub, "waiting");
  permission = false;
  advance(4001);
  hub.start();
  await until(() => listRows(database)[0]?.last_error === "target_permission_denied");
  assert.equal(notices.length, 0);
  assert.equal(listRows(database)[0].expires_at, null);
  assert.equal(listRows(database)[0].status, "failed");
});

test("unsubscribe cancels an orphaned in-flight poll and close releases watchers, timers and providers", async testContext => {
  let pollStarted = false;
  let pollAborted = false;
  let watchStarted = false;
  let watchdogReleased = 0;
  let providerClosed = 0;
  const provider = {
    name: "local_file",
    validateSource: source => ({ normalizedSource: source, sourceKey: "file" }),
    poll: ({ signal }) => new Promise(resolve => {
      pollStarted = true;
      signal.addEventListener("abort", () => { pollAborted = true; resolve({ eventsBySubId: new Map() }); }, { once: true });
    }),
    watch: async () => {
      watchStarted = true;
      const handle = setInterval(() => {}, 60000);
      return { close() { clearInterval(handle); watchdogReleased++; } };
    },
    close: async () => { providerClosed++; },
  };
  const { hub, database } = setup(testContext, { providers: new Map([["local_file", provider]]) });
  const before = process.getActiveResourcesInfo().filter(item => item === "Timeout").length;
  await subscribe(hub, { provider: "local_file", source: { name: "synthetic-log" } });
  hub.start();
  await until(() => pollStarted && watchStarted);
  await hub.invoke(ACTOR_CONTEXT, { action: "unsubscribe", alias: "实验进度" });
  await until(() => pollAborted && watchdogReleased === 1);
  const firstClose = hub.close();
  assert.equal(hub.close(), firstClose);
  await firstClose;
  assert.equal(providerClosed, 1);
  assert.equal(process.getActiveResourcesInfo().filter(item => item === "Timeout").length, before);
  assert.equal(listRows(database).length, 0);
  await assert.rejects(hub.invoke(ACTOR_CONTEXT, { action: "list" }), { code: "request_cancelled" });
});
