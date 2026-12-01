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
