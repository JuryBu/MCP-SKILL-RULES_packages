import assert from "node:assert/strict";
import { mkdtempSync, rmSync, rmdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { identityKey } from "../src/contracts.mjs";
import { EventStore } from "../src/event-store.mjs";

const OWNER = { machine_id: "event-test", host: "codex", surface: "desktop", conversation_id: "owner" };
const OTHER = { ...OWNER, conversation_id: "other" };
const DESTINATION = { kind: "conversation", identity: OWNER };
const BOARD = { kind: "board", board: { machine_id: "event-test", board_id: "b-event-test" } };
const START = Date.parse("2026-12-02T00:00:00Z");

function openFixture({ path = ":memory:", time = START, maxPendingPerSub = 256 } = {}) {
  const database = new DatabaseSync(path);
  let nowMs = time;
  const transaction = callback => {
    database.exec("BEGIN IMMEDIATE");
    try {
      const result = callback();
      database.exec("COMMIT");
      return result;
    } catch (error) {
      database.exec("ROLLBACK");
      throw error;
    }
  };
  const store = new EventStore({ database, transaction, now: () => nowMs, maxPendingPerSub });
  return { database, store, now: () => nowMs, advance: delta => { nowMs += delta; } };
}

function session(testContext, options) {
  const fixture = openFixture(options);
  testContext.after(() => fixture.database.close());
  return fixture;
}

function subscription(store, overrides = {}) {
  return store.createSubscription({
    owner: OWNER, alias: "进度提醒", provider: "local_event", source: { topic: "progress" }, sourceKey: "local:progress",
    targets: [DESTINATION], ...overrides,
  });
}

function event(id, overrides = {}) {
  return { event_id: id, topic: "progress", title: "测试进度", summary: "已运行一轮", payload: { progress: 50 }, ...overrides };
}

function save(store, sub, events, options = {}) {
  return store.recordMatchedEventsAndAdvanceCursor({ subscriptionId: sub.subscription_id, events, ...options });
}

test("four STRICT tables; owner-scoped aliases and creation keys; update reuses stable id", testContext => {
  const { database, store } = session(testContext);
  const names = database.prepare("PRAGMA table_list").all().filter(row => row.name.startsWith("event_"));
  assert.deepEqual(names.map(row => row.name).sort(), ["event_deliveries", "event_poll_state", "event_records", "event_subscriptions"]);
  assert.ok(names.every(row => row.strict === 1));
  const initial = subscription(store, { alias: "进度Ａ", deliveryPolicy: "when_idle", dedupeKey: "same-request" });
  assert.equal(initial.ttl_ms, null);
  assert.equal(subscription(store, { dedupeKey: "same-request" }).subscription_id, initial.subscription_id);
  assert.throws(() => subscription(store, { alias: "进度a" }), { code: "event_alias_conflict" });
  const unrelated = subscription(store, { owner: OTHER, alias: "进度a", dedupeKey: "same-request" });
  assert.notEqual(unrelated.subscription_id, initial.subscription_id);
  assert.equal(store.getSubscription(identityKey(OTHER), initial.subscription_id), null);
  const renamed = store.updateSubscription(identityKey(OWNER), "进度a", { alias: "新进度", status: "paused" });
  assert.equal(renamed.subscription_id, initial.subscription_id);
  assert.equal(store.getSubscription(identityKey(OWNER), "新进度").status, "paused");
  assert.equal(store.listSubscriptions(identityKey(OWNER), { status: "active" }).subscriptions.length, 0);
  assert.equal(store.listAllActiveSubscriptions().length, 1);
});

test("event, per-target deliveries, cursor and shared poll state commit together and deduplicate", testContext => {
  const { database, store } = session(testContext);
  const sub = subscription(store, { targets: [DESTINATION, BOARD] });
  database.exec(`CREATE TRIGGER event_test_rollback BEFORE UPDATE OF cursor_json ON event_subscriptions
    BEGIN SELECT RAISE(ABORT, 'synthetic transaction failure'); END`);
  assert.throws(() => save(store, sub, [event("first")], { nextCursor: { page: 1 }, pollState: { etag: "one" } }),
    /synthetic transaction failure/);
  assert.equal(database.prepare("SELECT count(*) AS count FROM event_records").get().count, 0);
  assert.equal(database.prepare("SELECT count(*) AS count FROM event_deliveries").get().count, 0);
  assert.equal(store.getPollState(sub.source_key), null);
  assert.deepEqual(store.getSubscriptionById(sub.subscription_id).cursor, {});
  database.exec("DROP TRIGGER event_test_rollback");
  const persisted = save(store, sub, [event("first"), event("first")], {
    nextCursor: { page: 1 }, pollState: { etag: "one" }, nextMatchState: { crossed: true }, nextPollAt: START + 5000,
  });
  assert.equal(persisted.recorded, 1);
  assert.equal(persisted.deliveries, 2);
  assert.equal(save(store, sub, [event("first")]).recorded, 0);
  assert.deepEqual(store.getPollState(sub.source_key), { etag: "one" });
  const reloaded = store.getSubscriptionById(sub.subscription_id);
  assert.deepEqual(reloaded.cursor, { page: 1 });
  assert.deepEqual(reloaded.match_state, { crossed: true });
  assert.equal(reloaded.trigger_count, 1);
  assert.throws(() => save(store, sub, [event("large", { payload: { value: "z".repeat(16385) } })],
    { nextCursor: { page: 2 } }), { code: "invalid_input" });
  assert.deepEqual(store.getSubscriptionById(sub.subscription_id).cursor, { page: 1 });
});

test("stale poll cannot write after subscription changes, and a late seed cannot overwrite a shared validator", testContext => {
  const { store } = session(testContext);
  const first = subscription(store, { pollState: { etag: "baseline" } });
  const second = subscription(store, { alias: "第二项", pollState: { etag: "new-subscription" } });
  assert.deepEqual(store.getPollState(first.source_key), { etag: "baseline" });
  const changed = store.updateSubscription(identityKey(OWNER), first.subscription_id, { status: "paused" });
  assert.notEqual(changed.revision, first.revision);
  assert.equal(save(store, first, [event("stale")], { expectedRevision: first.revision, pollState: { etag: "stale" } }).stale, true);
  assert.equal(store.hasRecordedEvent(first.subscription_id, "stale"), false);
  assert.ok(store.deleteSubscription(identityKey(OWNER), first.subscription_id));
  assert.deepEqual(store.getPollState(second.source_key), { etag: "baseline" });
  assert.ok(store.deleteSubscription(identityKey(OWNER), second.subscription_id));
  assert.equal(store.getPollState(second.source_key), null);
});

test("when_idle survives restart and days of waiting without losing the frozen batch or original core message", testContext => {
  const directory = mkdtempSync(join(tmpdir(), "comm-event-store-"));
  const path = join(directory, "events.sqlite");
  let active = openFixture({ path });
  testContext.after(() => {
    active?.database.close();
    rmSync(path, { force: true });
    rmdirSync(directory);
  });
  const sub = subscription(active.store, { deliveryPolicy: "when_idle" });
  save(active.store, sub, [event("one")]);
  active.advance(2000);
  save(active.store, sub, [event("two")]);
  active.advance(2000);
  const firstClaim = active.store.claimReadyDeliveries();
  assert.equal(firstClaim.length, 2);
  const key = firstClaim[0].batch_key;
  assert.ok(firstClaim.every(row => row.expires_at === null && row.batch_key === key));
  const deliveryUids = firstClaim.map(row => row.delivery_uid);
  active.store.markDeliveryResults({ deliveryUids, outcome: "busy", coreMessageId: "original-core-message" });
  save(active.store, sub, [event("after-first-attempt")]);
  active.advance(86400000 * 4);
  const preCrash = active.store.claimReadyDeliveries().filter(row => row.batch_key === key);
  assert.deepEqual(preCrash.map(row => row.delivery_uid), deliveryUids);
  const restartAt = active.now();
  active.database.close();
  active = null;
  active = openFixture({ path, time: restartAt });
  assert.ok(active.store.recoverInterruptedDeliveries() >= 2);
  const retry = active.store.claimReadyDeliveries().filter(row => row.batch_key === key);
  assert.deepEqual(retry.map(row => row.delivery_uid), deliveryUids);
  assert.ok(retry.every(row => row.expires_at === null && row.core_message_id === "original-core-message"));
  const pending = active.store.markDeliveryResults({ deliveryUids, outcome: "expired" });
  assert.ok(pending.every(row => row.status === "pending"));
  active.advance(30000);
  const released = active.store.claimReadyDeliveries().filter(row => row.batch_key === key);
  assert.deepEqual(released.map(row => row.delivery_uid), deliveryUids);
  assert.ok(active.store.markDeliveryResults({ deliveryUids, outcome: "accepted" }).every(row => row.status === "accepted"));
});

test("explicit TTL expires; finite coalescing freezes one deadline instead of splitting a retry batch", testContext => {
  const { database, store, advance, now } = session(testContext);
  const expiry = subscription(store, { deliveryPolicy: "when_idle", ttlMs: 1000 });
  save(store, expiry, [event("explicit-expiry")]);
  advance(4000);
  assert.deepEqual(store.claimReadyDeliveries(), []);
  assert.equal(database.prepare("SELECT status FROM event_deliveries").get().status, "expired");
  const finite = subscription(store, { alias: "有限期", ttlMs: 8000 });
  const earliest = now() + 8000;
  save(store, finite, [event("first")]);
  advance(1000);
  save(store, finite, [event("second")]);
  advance(3000);
  const group = store.claimReadyDeliveries();
  assert.equal(group.length, 2);
  assert.ok(group.every(row => row.expires_at === earliest));
  assert.ok(store.markDeliveryResults({ deliveryUids: group.map(row => row.delivery_uid), outcome: "busy" })
    .every(row => row.status === "pending"));
});

test("pressure never advances an indefinite queue, but ordinary overflow leaves one summary and readable history", testContext => {
  const { store, advance } = session(testContext, { maxPendingPerSub: 2 });
  const infinite = subscription(store, { deliveryPolicy: "when_idle" });
  save(store, infinite, [event("one"), event("two")], { nextCursor: { index: 2 }, pollState: { etag: "original" } });
  assert.throws(() => save(store, infinite, [event("three")], { nextCursor: { index: 3 }, pollState: { etag: "later" } }),
    { code: "event_backpressure" });
  assert.equal(store.getSubscriptionById(infinite.subscription_id).cursor.index, 2);
  assert.equal(store.getPollState(infinite.source_key).etag, "original");
  assert.equal(store.hasRecordedEvent(infinite.subscription_id, "three"), false);

  const normal = subscription(store, { alias: "普通" });
  const result = save(store, normal, [event("one"), event("two"), event("three"), event("four")]);
  assert.equal(result.overflow, 3);
  assert.equal(result.deliveries, 2);
  advance(4000);
  const normalRows = store.claimReadyDeliveries().filter(row => row.subscription_id === normal.subscription_id);
  assert.equal(normalRows.length, 2);
  assert.equal(normalRows.find(row => row.event.topic === "event_queue_overflow").event.payload.count, 3);
  assert.ok(store.hasRecordedEvent(normal.subscription_id, "four"));
});

test("rolling history retains live deliveries and pagination, and unsubscribe deletes only its own rows", testContext => {
  const { database, store } = session(testContext);
  const sub = subscription(store, { deliveryPolicy: "when_idle" });
  save(store, sub, [event("early-still-pending")]);
  store.updateSubscription(identityKey(OWNER), sub.subscription_id, { notifyMode: "silent" });
  for (const batch of [0, 1, 2]) {
    save(store, sub, Array.from({ length: 180 }, (_, index) => event("silent-" + batch + "-" + index)));
  }
  assert.equal(database.prepare("SELECT count(*) AS count FROM event_records").get().count, 500);
  assert.ok(store.hasRecordedEvent(sub.subscription_id, "early-still-pending"));
  const firstPage = store.listRecentEvents(identityKey(OWNER), sub.subscription_id, { limit: 4 });
  const laterPage = store.listRecentEvents(identityKey(OWNER), sub.subscription_id, { limit: 4, afterEventUid: firstPage.next_cursor });
  assert.equal(firstPage.events.length, 4);
  assert.equal(laterPage.events.length, 4);
  assert.ok(laterPage.events.every(record => !firstPage.events.some(first => first.event_uid === record.event_uid)));
  assert.equal(store.deleteSubscription(identityKey(OTHER), sub.subscription_id), false);
  assert.equal(store.deleteSubscription(identityKey(OWNER), sub.subscription_id), true);
  assert.equal(database.prepare("SELECT count(*) AS count FROM event_deliveries").get().count, 0);
  assert.equal(database.prepare("SELECT count(*) AS count FROM event_records").get().count, 0);
});

test("legacy event_subscriptions without owner_principal_id auto-migrates and persists ownerPrincipalId", testContext => {
  const dir = mkdtempSync(join(tmpdir(), "event-store-migrate-"));
  const dbPath = join(dir, "legacy.sqlite");
  const legacyDb = new DatabaseSync(dbPath);
  legacyDb.exec(`
    CREATE TABLE event_subscriptions (
      subscription_id TEXT PRIMARY KEY,
      owner_key TEXT NOT NULL,
      owner_json TEXT NOT NULL CHECK (json_valid(owner_json)),
      alias TEXT NOT NULL,
      alias_key TEXT NOT NULL,
      note TEXT NOT NULL DEFAULT '',
      provider TEXT NOT NULL CHECK (provider IN ('github','local_file','local_event','timer','http_poll','webhook')),
      source_json TEXT NOT NULL CHECK (json_valid(source_json)),
      source_key TEXT NOT NULL,
      match_json TEXT NOT NULL CHECK (json_valid(match_json)),
      match_state_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(match_state_json)),
      targets_json TEXT NOT NULL CHECK (json_valid(targets_json)),
      notify_mode TEXT NOT NULL DEFAULT 'instant' CHECK (notify_mode IN ('instant','digest','silent')),
      delivery_policy TEXT NOT NULL DEFAULT 'next_model_boundary' CHECK (delivery_policy IN ('next_model_boundary','when_idle')),
      coalesce_ms INTEGER NOT NULL DEFAULT 4000,
      digest_interval_ms INTEGER NOT NULL DEFAULT 0,
      misfire_policy TEXT NOT NULL DEFAULT 'coalesce_once' CHECK (misfire_policy IN ('coalesce_once','skip')),
      ttl_ms INTEGER,
      poll_interval_ms INTEGER NOT NULL DEFAULT 60000,
      status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','paused')),
      dedupe_key TEXT,
      cursor_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(cursor_json)),
      next_poll_at INTEGER NOT NULL DEFAULT 0,
      last_poll_at INTEGER,
      last_event_at INTEGER,
      consecutive_errors INTEGER NOT NULL DEFAULT 0,
      last_error TEXT,
      trigger_count INTEGER NOT NULL DEFAULT 0,
      revision INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE (owner_key, alias_key),
      UNIQUE (owner_key, dedupe_key)
    ) STRICT;
  `);
  legacyDb.prepare(`INSERT INTO event_subscriptions
    (subscription_id,owner_key,owner_json,alias,alias_key,provider,source_json,source_key,match_json,targets_json,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    "sub-0123456789abcdef", identityKey(OWNER), JSON.stringify(OWNER), "旧库存量", "旧库存量",
    "local_event", JSON.stringify({ topic: "legacy" }), "local_event:legacy", "{}", JSON.stringify([DESTINATION]),
    "2026-12-02T00:00:00.000Z", "2026-12-02T00:00:00.000Z",
  );
  legacyDb.close();

  const { database, store } = openFixture({ path: dbPath });
  testContext.after(() => {
    database.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const migrated = store.getSubscriptionById("sub-0123456789abcdef");
  assert.equal(migrated.owner_principal_id, null);
  const updatedLegacy = store.updateSubscription(identityKey(OWNER), migrated.subscription_id, { ownerPrincipalId: "authorized-codex-host" });
  assert.equal(updatedLegacy.owner_principal_id, "authorized-codex-host");
  const created = subscription(store, { alias: "新订阅", ownerPrincipalId: "authorized-codex-host" });
  assert.equal(created.owner_principal_id, "authorized-codex-host");
  const preserved = store.updateSubscription(identityKey(OWNER), created.subscription_id, { note: "保留原主体" });
  assert.equal(preserved.owner_principal_id, "authorized-codex-host");
});

test("recurring timer coalesces new ticks while a target still has an undelivered pending/delivering timer", testContext => {
  const { database, store, now, advance } = openFixture({ time: Date.parse("2026-12-04T16:00:00.000Z") });
  testContext.after(() => database.close());

  const targetA = DESTINATION;
  const targetB = { kind: "conversation", identity: OTHER };
  const sub = store.createSubscription({
    owner: OWNER,
    provider: "timer",
    source: { kind: "cron", expr: "*/30 * * * *", timezone: "+08:00" },
    sourceKey: "timer:cron:*/30",
    alias: "半小时巡查",
    match: {},
    targets: [targetA, targetB],
    deliveryPolicy: "when_idle",
    coalesceMs: 0,
    misfirePolicy: "coalesce_once",
    pollIntervalMs: 60000,
  });

  // Tick 1: both targets receive 1 delivery; targetA delivers and succeeds, targetB is offline (busy -> pending)
  const tick1 = store.recordMatchedEventsAndAdvanceCursor({
    subscriptionId: sub.subscription_id,
    expectedRevision: sub.revision,
    events: [{ id: "timer:t1", topic: "timer.fired", title: "巡查 T1", summary: "T1" }],
    nextCursor: { last_scheduled_at_ms: now() },
    nextPollAt: now() + 1800000,
    maxPendingPerSub: 2,
  });
  assert.equal(tick1.deliveries, 2);
  assert.equal(tick1.coalesced_pending, 0);

  const claimed1 = store.claimReadyDeliveries({ nowMs: now(), limit: 16 });
  assert.equal(claimed1.length, 2);
  const delA = claimed1.find(row => row.target.identity.conversation_id === OWNER.conversation_id);
  const delB = claimed1.find(row => row.target.identity.conversation_id === OTHER.conversation_id);
  store.markDeliveryResult({ deliveryUid: delA.delivery_uid, outcome: "accepted", coreMessageId: "msg-a-1" });
  store.markDeliveryResult({ deliveryUid: delB.delivery_uid, outcome: "busy", coreMessageId: "msg-b-1", error: "delivery_busy" });

  // Ticks 2..6 while targetB stays offline for hours (even with tight maxPendingPerSub=2!)
  for (let i = 2; i <= 6; i += 1) {
    advance(1800000);
    const tick = store.recordMatchedEventsAndAdvanceCursor({
      subscriptionId: sub.subscription_id,
      expectedRevision: sub.revision,
      events: [{ id: `timer:t${i}`, topic: "timer.fired", title: `巡查 T${i}`, summary: `T${i}` }],
      nextCursor: { last_scheduled_at_ms: now() },
      nextPollAt: now() + 1800000,
      maxPendingPerSub: 2,
    });
    // targetA is idle/accepted so it gets 1 new delivery; targetB still has delB pending so it is coalesced (0 new deliveries)
    assert.equal(tick.recorded, 1);
    assert.equal(tick.deliveries, 1);
    assert.equal(tick.coalesced_pending, 1);

    // Drain targetA immediately, keep targetB busy/offline
    const roundClaim = store.claimReadyDeliveries({ nowMs: now() + 60000, limit: 16 });
    const roundA = roundClaim.filter(row => row.target.identity.conversation_id === OWNER.conversation_id);
    const roundB = roundClaim.filter(row => row.target.identity.conversation_id === OTHER.conversation_id);
    assert.equal(roundA.length, 1);
    assert.equal(roundB.length, 1);
    assert.equal(roundB[0].delivery_uid, delB.delivery_uid);
    store.markDeliveryResult({ deliveryUid: roundA[0].delivery_uid, outcome: "accepted", coreMessageId: `msg-a-${i}` });
    store.markDeliveryResult({ deliveryUid: roundB[0].delivery_uid, outcome: "busy", coreMessageId: "msg-b-1", error: "delivery_busy" });
  }

  // Verify targetB still has exactly 1 pending delivery across all 6 ticks, while all 6 events are retained in event_records
  assert.equal(store.getDeliveryHealth(sub.subscription_id).pending_deliveries, 1);
  assert.equal(store.listRecentEvents(identityKey(OWNER), sub.subscription_id, { limit: 10 }).events.length, 6);

  // TargetB finally comes back online -> receives ONLY 1 timer delivery (not 6!)
  advance(120000);
  const resumed = store.claimReadyDeliveries({ nowMs: now(), limit: 16 });
  assert.equal(resumed.length, 1);
  assert.equal(resumed[0].delivery_uid, delB.delivery_uid);
  store.markDeliveryResult({ deliveryUid: resumed[0].delivery_uid, outcome: "accepted", coreMessageId: "msg-b-1" });
  assert.equal(store.getDeliveryHealth(sub.subscription_id).pending_deliveries, 0);

  // Next tick 7 delivers normally to both targets again
  advance(1800000);
  const tick7 = store.recordMatchedEventsAndAdvanceCursor({
    subscriptionId: sub.subscription_id,
    expectedRevision: sub.revision,
    events: [{ id: "timer:t7", topic: "timer.fired", title: "巡查 T7", summary: "T7" }],
    nextCursor: { last_scheduled_at_ms: now() },
    nextPollAt: now() + 1800000,
    maxPendingPerSub: 2,
  });
  assert.equal(tick7.deliveries, 2);
  assert.equal(tick7.coalesced_pending, 0);

  // Finite-TTL edge case: an expired-but-unclaimed tick must NOT suppress the next fresh tick
  const ttlSub = store.createSubscription({
    owner: OWNER,
    provider: "timer",
    source: { kind: "interval", every_sec: 6 },
    sourceKey: "timer:interval:6s",
    alias: "短TTL定时",
    match: {},
    targets: [targetB],
    deliveryPolicy: "next_model_boundary",
    coalesceMs: 0,
    misfirePolicy: "skip",
    ttlMs: 5000,
    pollIntervalMs: 6000,
  });
  const firstTtl = store.recordMatchedEventsAndAdvanceCursor({
    subscriptionId: ttlSub.subscription_id,
    expectedRevision: ttlSub.revision,
    events: [{ id: "timer:ttl:1", topic: "timer.fired", title: "TTL 1", summary: "1" }],
    maxPendingPerSub: 1,
  });
  assert.equal(firstTtl.deliveries, 1);
  // Advance 6s (> 5s TTL) WITHOUT claiming firstTtl yet -> second tick must still enqueue a fresh delivery
  advance(6000);
  const secondTtl = store.recordMatchedEventsAndAdvanceCursor({
    subscriptionId: ttlSub.subscription_id,
    expectedRevision: ttlSub.revision,
    events: [{ id: "timer:ttl:2", topic: "timer.fired", title: "TTL 2", summary: "2" }],
    maxPendingPerSub: 1,
  });
  assert.equal(secondTtl.recorded, 1);
  assert.equal(secondTtl.deliveries, 1);
  assert.equal(secondTtl.coalesced_pending, 0);
  const claimedTtl = store.claimReadyDeliveries({ nowMs: now(), limit: 16 }).filter(row => row.subscription_id === ttlSub.subscription_id);
  assert.equal(claimedTtl.length, 1);
  assert.equal(claimedTtl[0].event.external_event_id, "timer:ttl:2");

  // Non-timer subscriptions (e.g. github) must NEVER drop deliveries when a target has a pending delivery
  const ghSub = store.createSubscription({
    owner: OWNER,
    provider: "github",
    source: { repo: "owner/repo", watch: ["issues"] },
    sourceKey: "github:owner/repo",
    alias: "仓库监控",
    match: {},
    targets: [targetB],
    deliveryPolicy: "when_idle",
    coalesceMs: 0,
    pollIntervalMs: 60000,
  });
  store.recordMatchedEventsAndAdvanceCursor({
    subscriptionId: ghSub.subscription_id,
    expectedRevision: ghSub.revision,
    events: [{ id: "gh:1", topic: "github.issue", title: "Issue 1", summary: "1" }],
  });
  const gh1 = store.claimReadyDeliveries({ nowMs: now(), limit: 16 }).filter(row => row.subscription_id === ghSub.subscription_id);
  assert.equal(gh1.length, 1);
  store.markDeliveryResult({ deliveryUid: gh1[0].delivery_uid, outcome: "busy", coreMessageId: "gh-msg-1" });
  const gh2 = store.recordMatchedEventsAndAdvanceCursor({
    subscriptionId: ghSub.subscription_id,
    expectedRevision: ghSub.revision,
    events: [{ id: "gh:2", topic: "github.issue", title: "Issue 2", summary: "2" }],
  });
  assert.equal(gh2.deliveries, 1);
  assert.equal(store.getDeliveryHealth(ghSub.subscription_id).pending_deliveries, 2);
});
