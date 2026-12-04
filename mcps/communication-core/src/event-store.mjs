import { randomBytes } from "node:crypto";
import { CoreError, identityKey, normalizeIdentity, requireInteger, requireText } from "./contracts.mjs";

const PROVIDERS = new Set(["github", "local_file", "local_event", "timer", "http_poll", "webhook"]);
const MODES = new Set(["instant", "digest", "silent"]);
const POLICIES = new Set(["next_model_boundary", "when_idle"]);
const MISFIRES = new Set(["coalesce_once", "skip"]);
const STATES = new Set(["active", "paused"]);
const OUTCOMES = new Set(["accepted", "busy", "retry", "failed", "expired"]);
const ERROR_CODES = new Set([
  "busy", "forbidden", "event_backpressure", "provider_unavailable", "provider_poll_failed", "invalid_provider_result",
  "delivery_failed", "delivery_unconfirmed", "target_permission_denied", "delivery_busy", "unsupported_target",
  "board_post_conflict", "board_archived", "board_not_found", "board_unavailable", "invalid_input", "unsupported",
  "request_cancelled", "request_timeout", "rate_limited", "relay_rate_limited", "expired",
]);
const MAX_EVENT_BATCH = 256;
const MAX_EVENTS_RETAINED = 500;
const DEFAULT_TTL_MS = 86400000;
const DEFAULT_DIGEST_MS = 900000;
const MAX_DELAY_MS = 2147483647;
const MAX_TTL_MS = 31536000000;
const MAX_CURSOR_BYTES = 65536;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS event_subscriptions (
  subscription_id TEXT PRIMARY KEY,
  owner_key TEXT NOT NULL,
  owner_json TEXT NOT NULL CHECK (json_valid(owner_json)),
  owner_principal_id TEXT,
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
CREATE INDEX IF NOT EXISTS event_subscriptions_due_idx ON event_subscriptions(status,next_poll_at,source_key);
CREATE TABLE IF NOT EXISTS event_records (
  event_uid TEXT PRIMARY KEY,
  subscription_id TEXT NOT NULL REFERENCES event_subscriptions(subscription_id) ON DELETE CASCADE,
  external_event_id TEXT NOT NULL,
  topic TEXT NOT NULL,
  title TEXT NOT NULL,
  summary TEXT NOT NULL,
  payload_json TEXT NOT NULL CHECK (json_valid(payload_json) AND length(CAST(payload_json AS BLOB)) <= 16384),
  trace_id TEXT,
  hop_count INTEGER NOT NULL DEFAULT 0 CHECK (hop_count BETWEEN 0 AND 4),
  occurred_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(subscription_id,external_event_id)
) STRICT;
CREATE TABLE IF NOT EXISTS event_deliveries (
  delivery_uid TEXT PRIMARY KEY,
  subscription_id TEXT NOT NULL REFERENCES event_subscriptions(subscription_id) ON DELETE CASCADE,
  event_uid TEXT NOT NULL REFERENCES event_records(event_uid) ON DELETE CASCADE,
  target_key TEXT NOT NULL,
  target_json TEXT NOT NULL CHECK (json_valid(target_json)),
  delivery_policy TEXT NOT NULL CHECK (delivery_policy IN ('next_model_boundary','when_idle')),
  status TEXT NOT NULL CHECK (status IN ('pending','coalescing','delivering','accepted','expired','failed')),
  batch_key TEXT,
  attempt_count INTEGER NOT NULL DEFAULT 0,
  window_ms INTEGER NOT NULL,
  next_retry_at INTEGER NOT NULL DEFAULT 0,
  expires_at INTEGER,
  core_message_id TEXT,
  last_error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(subscription_id,event_uid,target_key)
) STRICT;
CREATE INDEX IF NOT EXISTS event_deliveries_due_idx ON event_deliveries(status,next_retry_at);
CREATE INDEX IF NOT EXISTS event_deliveries_batch_idx ON event_deliveries(batch_key) WHERE batch_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS event_deliveries_event_idx ON event_deliveries(event_uid,status);
CREATE TABLE IF NOT EXISTS event_poll_state (
  source_key TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  state_json TEXT NOT NULL CHECK (json_valid(state_json)),
  updated_at TEXT NOT NULL
) STRICT;
`;

function enumValue(value, allowed, label) {
  if (!allowed.has(value)) throw new CoreError("invalid_input", label + "不受支持");
  return value;
}

function encoded(value, label, limit = 16384) {
  let json;
  try {
    json = JSON.stringify(value);
  } catch {
    throw new CoreError("invalid_input", label + "不是可保存的 JSON");
  }
  if (typeof json !== "string" || Buffer.byteLength(json) > limit) {
    throw new CoreError("invalid_input", label + "超过 JSON 大小限制");
  }
  return json;
}

function shortText(value, label, limit, allowEmpty = false) {
  if (allowEmpty && (value === "" || value === undefined)) return "";
  return requireText(value, label, limit).trim();
}

function aliasKey(alias) {
  return alias.normalize("NFKC").trim().toLowerCase();
}

function makeId(prefix) {
  return prefix + randomBytes(8).toString("hex");
}

function normalizedConfig(input, previous) {
  const mode = enumValue(input.notifyMode ?? previous?.notify_mode ?? "instant", MODES, "提醒方式");
  const policy = enumValue(input.deliveryPolicy ?? previous?.delivery_policy ?? "next_model_boundary", POLICIES, "投递策略");
  const configuredTtl = input.ttlMs !== undefined ? input.ttlMs
    : policy === previous?.delivery_policy ? previous.ttl_ms : policy === "when_idle" ? null : DEFAULT_TTL_MS;
  const ttl = configuredTtl === null ? null : requireInteger(configuredTtl, "有效期", 1, MAX_TTL_MS);
  return {
    alias: shortText(input.alias ?? previous?.alias, "订阅别名", 128),
    note: shortText(input.note ?? previous?.note, "订阅说明", 512, true),
    matchJson: encoded(input.match ?? previous?.match ?? {}, "匹配条件"),
    targetsJson: encoded(normalizeTargets(input.targets ?? previous?.targets), "订阅目标", 16384),
    mode, policy, ttl,
    coalesceMs: requireInteger(input.coalesceMs ?? previous?.coalesce_ms ?? 4000, "合帧窗口", 0, 60000),
    digestInterval: requireInteger(input.digestIntervalMs ?? previous?.digest_interval_ms ?? 0, "摘要间隔", 0, MAX_DELAY_MS),
    misfire: enumValue(input.misfirePolicy ?? previous?.misfire_policy ?? "coalesce_once", MISFIRES, "漏触发策略"),
    pollInterval: requireInteger(input.pollIntervalMs ?? previous?.poll_interval_ms ?? 60000, "轮询间隔",
      (input.provider ?? previous?.provider) === "local_event" ? 0 : 100, MAX_DELAY_MS),
    status: enumValue(input.status ?? previous?.status ?? "active", STATES, "订阅状态"),
  };
}

function normalizeTargets(targets) {
  if (!Array.isArray(targets) || targets.length < 1 || targets.length > 16) {
    throw new CoreError("invalid_input", "订阅须有 1 至 16 个具体对话或交流板目标");
  }
  const unique = new Map();
  for (const target of targets) {
    if (target?.kind === "conversation") {
      const identity = normalizeIdentity(target.identity);
      unique.set("conversation:" + identityKey(identity), { kind: "conversation", identity });
    } else if (target?.kind === "board") {
      const board = {
        machine_id: shortText(target.board?.machine_id, "交流板机器", 128),
        board_id: shortText(target.board?.board_id, "交流板标识", 128),
      };
      unique.set("board:" + JSON.stringify([board.machine_id, board.board_id]), { kind: "board", board });
    } else {
      throw new CoreError("invalid_input", "订阅目标不是具体对话或交流板");
    }
  }
  return [...unique.values()];
}

function targetKey(target) {
  return target.kind === "conversation" ? "conversation:" + identityKey(target.identity)
    : "board:" + JSON.stringify([target.board.machine_id, target.board.board_id]);
}

function isoTime(value) {
  if (!Number.isFinite(value) || Math.abs(value) > 8640000000000000) {
    throw new CoreError("invalid_input", "事件时间无效");
  }
  return new Date(value).toISOString();
}

function subscriptionRow(row) {
  if (!row) return null;
  const { owner_json, source_json, match_json, match_state_json, targets_json, cursor_json, ...fields } = row;
  return { ...fields, owner: JSON.parse(owner_json), source: JSON.parse(source_json), match: JSON.parse(match_json),
    match_state: JSON.parse(match_state_json), targets: JSON.parse(targets_json), cursor: JSON.parse(cursor_json) };
}

function eventRow(row) {
  if (!row) return null;
  const { payload_json, ...event } = row;
  return { ...event, payload: JSON.parse(payload_json) };
}

export function safeEventError(error, fallback = "delivery_failed") {
  const code = typeof error === "string" ? error : error?.code;
  return ERROR_CODES.has(code) ? code : fallback;
}

function normalizeEvent(event, nowMs, { internal = false } = {}) {
  if (!event || typeof event !== "object" || Array.isArray(event)) {
    throw new CoreError("invalid_input", "事件必须是对象");
  }
  const id = shortText(event.external_event_id ?? event.event_id ?? event.id, "事件标识", 512);
  if (!internal && id.startsWith("internal:")) throw new CoreError("invalid_input", "事件标识不能使用内部命名空间");
  const occurred = event.occurred_at ?? nowMs;
  return {
    id, topic: shortText(event.topic, "事件主题", 256),
    title: shortText(event.title, "事件标题", 1024),
    summary: shortText(event.summary, "事件摘要", 4096, true),
    payloadJson: encoded(event.payload ?? {}, "事件载荷"),
    trace: event.trace_id == null ? null : shortText(event.trace_id, "事件链标识", 256),
    hops: requireInteger(event.hop_count ?? 0, "事件跳数", 0, 4),
    occurred: isoTime(typeof occurred === "string" ? Date.parse(occurred) : occurred),
  };
}

function newDeliveryDelay(sub) {
  return sub.notify_mode === "digest" ? sub.digest_interval_ms || DEFAULT_DIGEST_MS : sub.coalesce_ms;
}

export class EventStore {
  #database;
  #write;
  #now;
  #maxPending;
  #statements = new Map();

  constructor({ database, transaction, now = () => Date.now(), maxPendingPerSub = 256 }) {
    this.#database = database;
    this.#write = transaction;
    this.#now = now;
    this.#maxPending = requireInteger(maxPendingPerSub, "每订阅待发上限", 1, 256);
    this.#write(() => {
      this.#database.exec(SCHEMA);
      const columns = this.#database.prepare("PRAGMA table_info(event_subscriptions)").all();
      if (!columns.some(column => column.name === "owner_principal_id")) {
        this.#database.exec("ALTER TABLE event_subscriptions ADD COLUMN owner_principal_id TEXT");
      }
    });
  }

  #sql(sql) {
    let statement = this.#statements.get(sql);
    if (!statement) {
      statement = this.#database.prepare(sql);
      this.#statements.set(sql, statement);
    }
    return statement;
  }

  #byId(id) {
    return this.#sql("SELECT * FROM event_subscriptions WHERE subscription_id=?").get(id);
  }

  getSubscriptionById(id) {
    return subscriptionRow(this.#byId(id));
  }

  getByDedupeKey(ownerKey, dedupeKey) {
    if (dedupeKey == null) return null;
    return subscriptionRow(this.#sql("SELECT * FROM event_subscriptions WHERE owner_key=? AND dedupe_key=?").get(ownerKey, dedupeKey));
  }

  createSubscription(input) {
    const owner = normalizeIdentity(input.owner);
    const ownerKey = identityKey(owner);
    const ownerPrincipalId = input.ownerPrincipalId == null ? null : shortText(input.ownerPrincipalId, "订阅主体标识", 128);
    const dedupeKey = input.dedupeKey == null ? null : shortText(input.dedupeKey, "订阅去重键", 192);
    return this.#write(() => {
      const duplicate = this.getByDedupeKey(ownerKey, dedupeKey);
      if (duplicate) return { ...duplicate, duplicate: true };
      const conf = normalizedConfig(input);
      const maxOwned = requireInteger(input.maxSubscriptionsPerOwner ?? 64, "订阅数上限", 1, 64);
      const { count } = this.#sql("SELECT count(*) AS count FROM event_subscriptions WHERE owner_key=?").get(ownerKey);
      if (count >= maxOwned) throw new CoreError("event_subscription_limit", "本对话的事件订阅数已达上限");
      this.#assertAliasAvailable(ownerKey, conf.alias);
      const id = makeId("sub-");
      const provider = enumValue(input.provider, PROVIDERS, "事件来源");
      const sourceKey = shortText(input.sourceKey, "事件源归并键", 4096);
      const current = this.#now();
      this.#sql(`INSERT INTO event_subscriptions
        (subscription_id,owner_key,owner_json,owner_principal_id,alias,alias_key,note,provider,source_json,source_key,match_json,
         targets_json,notify_mode,delivery_policy,coalesce_ms,digest_interval_ms,misfire_policy,ttl_ms,poll_interval_ms,
         status,dedupe_key,cursor_json,next_poll_at,created_at,updated_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
        id, ownerKey, encoded(owner, "订阅所有者"), ownerPrincipalId, conf.alias, aliasKey(conf.alias), conf.note, provider,
        encoded(input.source, "事件源"), sourceKey, conf.matchJson, conf.targetsJson, conf.mode, conf.policy,
        conf.coalesceMs, conf.digestInterval, conf.misfire, conf.ttl, conf.pollInterval, conf.status, dedupeKey,
        encoded(input.cursor ?? {}, "事件游标", MAX_CURSOR_BYTES), input.nextPollAt ?? current, isoTime(current), isoTime(current),
      );
      if (input.pollState !== undefined && !this.#sql("SELECT 1 FROM event_poll_state WHERE source_key=?").get(sourceKey)
          && !this.#sql("SELECT 1 FROM event_subscriptions WHERE source_key=? AND subscription_id<>?").get(sourceKey, id)) {
        this.#putPollState(sourceKey, provider, input.pollState, current);
      }
      return { ...this.getSubscriptionById(id), duplicate: false };
    });
  }

  #assertAliasAvailable(ownerKey, alias, except) {
    if (/^sub-[0-9a-f]{16}$/i.test(alias)) throw new CoreError("invalid_input", "订阅别名不能与标识格式相同");
    const row = this.#sql("SELECT subscription_id FROM event_subscriptions WHERE owner_key=? AND alias_key=?")
      .get(ownerKey, aliasKey(alias));
    if (row && row.subscription_id !== except) throw new CoreError("event_alias_conflict", "订阅别名已被使用");
  }

  getSubscription(ownerKey, idOrAlias) {
    const key = shortText(idOrAlias, "订阅标识或别名", 128);
    const row = /^sub-[0-9a-f]{16}$/i.test(key)
      ? this.#sql("SELECT * FROM event_subscriptions WHERE owner_key=? AND subscription_id=?").get(ownerKey, key)
      : this.#sql("SELECT * FROM event_subscriptions WHERE owner_key=? AND alias_key=?").get(ownerKey, aliasKey(key));
    return subscriptionRow(row);
  }

  listSubscriptions(ownerKey, { status, limit = 20, cursor = "" } = {}) {
    const pageSize = requireInteger(limit, "订阅页大小", 1, 100);
    const state = status === undefined || status === "all" ? null : enumValue(status, STATES, "订阅状态");
    const rows = this.#sql(`SELECT * FROM event_subscriptions
      WHERE owner_key=? AND (? IS NULL OR status=?) AND subscription_id>?
      ORDER BY subscription_id LIMIT ?`).all(ownerKey, state, state, cursor, pageSize + 1);
    return { subscriptions: rows.slice(0, pageSize).map(subscriptionRow),
      next_cursor: rows.length > pageSize ? rows[pageSize - 1].subscription_id : null };
  }

  listAllActiveSubscriptions() {
    return this.#sql("SELECT * FROM event_subscriptions WHERE status='active' ORDER BY source_key,subscription_id")
      .all().map(subscriptionRow);
  }

  updateSubscription(ownerKey, idOrAlias, patch) {
    return this.#write(() => {
      const current = this.getSubscription(ownerKey, idOrAlias);
      if (!current) return null;
      const conf = normalizedConfig(patch, current);
      const ownerPrincipalId = patch.ownerPrincipalId === undefined
        ? (current.owner_principal_id ?? null)
        : (patch.ownerPrincipalId === null ? null : shortText(patch.ownerPrincipalId, "订阅主体标识", 128));
      this.#assertAliasAvailable(ownerKey, conf.alias, current.subscription_id);
      const nowMs = this.#now();
      this.#sql(`UPDATE event_subscriptions SET owner_principal_id=?,alias=?,alias_key=?,note=?,match_json=?,match_state_json=?,
        targets_json=?,notify_mode=?,delivery_policy=?,coalesce_ms=?,digest_interval_ms=?,misfire_policy=?,
        ttl_ms=?,poll_interval_ms=?,status=?,next_poll_at=?,revision=revision+1,updated_at=? WHERE subscription_id=?`).run(
        ownerPrincipalId, conf.alias, aliasKey(conf.alias), conf.note, conf.matchJson,
        patch.match === undefined ? encoded(current.match_state, "匹配状态") : "{}", conf.targetsJson,
        conf.mode, conf.policy, conf.coalesceMs, conf.digestInterval, conf.misfire, conf.ttl, conf.pollInterval,
        conf.status, current.status === "paused" && conf.status === "active" ? nowMs : current.next_poll_at,
        isoTime(nowMs), current.subscription_id,
      );
      return this.getSubscriptionById(current.subscription_id);
    });
  }

  deleteSubscription(ownerKey, idOrAlias) {
    return this.#write(() => {
      const current = this.getSubscription(ownerKey, idOrAlias);
      if (!current) return false;
      this.#sql("DELETE FROM event_subscriptions WHERE subscription_id=?").run(current.subscription_id);
      this.#sql(`DELETE FROM event_poll_state WHERE source_key=? AND NOT EXISTS (
        SELECT 1 FROM event_subscriptions WHERE source_key=?
      )`).run(current.source_key, current.source_key);
      return true;
    });
  }

  #putPollState(sourceKey, provider, state, nowMs) {
    this.#sql(`INSERT INTO event_poll_state(source_key,provider,state_json,updated_at) VALUES(?,?,?,?)
      ON CONFLICT(source_key) DO UPDATE SET provider=excluded.provider,state_json=excluded.state_json,updated_at=excluded.updated_at`)
      .run(sourceKey, enumValue(provider, PROVIDERS, "事件来源"), encoded(state, "共享轮询状态", 65536), isoTime(nowMs));
  }

  putPollState(sourceKey, provider, state) {
    return this.#write(() => this.#putPollState(sourceKey, provider, state, this.#now()));
  }

  getPollState(sourceKey) {
    const row = this.#sql("SELECT state_json FROM event_poll_state WHERE source_key=?").get(sourceKey);
    return row ? JSON.parse(row.state_json) : null;
  }

  hasRecordedEvent(subscriptionId, externalEventId) {
    return Boolean(this.#sql("SELECT 1 FROM event_records WHERE subscription_id=? AND external_event_id=?")
      .get(subscriptionId, externalEventId));
  }

  getDeliveryHealth(subscriptionId) {
    const pending = this.#sql(`SELECT count(*) AS count FROM event_deliveries
      WHERE subscription_id=? AND status IN ('pending','coalescing','delivering')`).get(subscriptionId);
    const issue = this.#sql(`SELECT last_error,updated_at FROM event_deliveries
      WHERE subscription_id=? AND last_error IS NOT NULL ORDER BY updated_at DESC,rowid DESC LIMIT 1`).get(subscriptionId);
    return { pending_deliveries: pending.count, last_delivery_issue: issue ? { ...issue } : null };
  }

  markPollFailure(subscriptionId, { expectedRevision, nextPollAt, error } = {}) {
    return this.#write(() => this.#sql(`UPDATE event_subscriptions SET consecutive_errors=consecutive_errors+1,
      next_poll_at=?,last_error=? WHERE subscription_id=? AND status='active' AND (? IS NULL OR revision=?)`).run(
      nextPollAt ?? this.#now() + 30000, safeEventError(error, "provider_poll_failed"), subscriptionId,
      expectedRevision ?? null, expectedRevision ?? null,
    ).changes !== 0);
  }

  recordMatchedEventsAndAdvanceCursor({ subscriptionId, events, nextCursor, nextPollAt, pollState,
    nextMatchState, expectedRevision, maxPendingPerSub } = {}) {
    if (!Array.isArray(events) || events.length > MAX_EVENT_BATCH) {
      throw new CoreError("event_backpressure", "单次事件批次超限，游标未推进");
    }
    const nowMs = this.#now();
    const timestamp = isoTime(nowMs);
    const normalized = events.map(event => normalizeEvent(event, nowMs));
    const cursorJson = nextCursor === undefined ? null : encoded(nextCursor, "事件游标", MAX_CURSOR_BYTES);
    const nextMatchJson = nextMatchState === undefined ? null : encoded(nextMatchState, "匹配状态");
    return this.#write(() => {
      const sub = this.getSubscriptionById(subscriptionId);
      if (!sub || sub.status !== "active" || (expectedRevision !== undefined && sub.revision !== expectedRevision)) {
        return { stale: true, recorded: 0, deliveries: 0, overflow: 0 };
      }
      const ids = new Set();
      const existing = this.#sql("SELECT 1 FROM event_records WHERE subscription_id=? AND external_event_id=?");
      const fresh = normalized.filter(event => {
        if (ids.has(event.id) || existing.get(subscriptionId, event.id)) return false;
        ids.add(event.id);
        return true;
      });
      const coalesceRecurringTimer = sub.provider === "timer" && sub.source?.kind !== "once";
      if (coalesceRecurringTimer && sub.notify_mode !== "silent" && fresh.length) {
        this.#sql(`UPDATE event_deliveries SET status='expired',last_error='expired',updated_at=?
          WHERE subscription_id=? AND status IN ('pending','coalescing') AND expires_at IS NOT NULL
          AND expires_at<=? AND batch_key IS NULL`).run(timestamp, subscriptionId, nowMs);
      }
      const busyTargets = coalesceRecurringTimer && sub.notify_mode !== "silent" && fresh.length
        ? new Set(this.#sql(`SELECT DISTINCT target_key FROM event_deliveries
          WHERE subscription_id=? AND (
            status='delivering'
            OR (status IN ('pending','coalescing') AND (expires_at IS NULL OR expires_at>?))
          )`).all(subscriptionId, nowMs).map(row => row.target_key))
        : null;
      const eligibleTimerTargets = busyTargets
        ? sub.targets.filter(target => !busyTargets.has(targetKey(target)))
        : null;
      let regularCount = sub.notify_mode === "silent" ? 0 : fresh.length;
      let overflow = 0;
      let deliveryCount = 0;
      let coalescedPending = 0;
      if (coalesceRecurringTimer) {
        if (regularCount && eligibleTimerTargets.length) {
          const maxPending = Math.min(this.#maxPending, maxPendingPerSub ?? this.#maxPending);
          const { count } = this.#sql(`SELECT count(*) AS count FROM event_deliveries
            WHERE subscription_id=? AND status IN ('pending','coalescing','delivering')`).get(subscriptionId);
          if (count + eligibleTimerTargets.length > maxPending) {
            throw new CoreError("event_backpressure", "订阅待发积压已满，保留原事件和游标");
          }
        }
        const deliverIndex = regularCount && eligibleTimerTargets.length ? fresh.length - 1 : -1;
        const eventIds = fresh.map((event, index) => {
          const targets = index === deliverIndex ? eligibleTimerTargets : [];
          deliveryCount += targets.length;
          return this.#insertEvent(sub, event, timestamp, nowMs, targets.length > 0, targets);
        });
        coalescedPending = regularCount ? Math.max(0, fresh.length * sub.targets.length - deliveryCount) : 0;
        const pollAt = nextPollAt == null ? null : requireInteger(nextPollAt, "下次轮询时间", 0);
        this.#sql(`UPDATE event_subscriptions SET cursor_json=coalesce(?,cursor_json),
          match_state_json=coalesce(?,match_state_json),next_poll_at=coalesce(?,next_poll_at),
          last_poll_at=coalesce(?,last_poll_at),last_event_at=coalesce(?,last_event_at),
          consecutive_errors=0,last_error=NULL,trigger_count=trigger_count+?,updated_at=? WHERE subscription_id=?`).run(
          cursorJson, nextMatchJson, pollAt, pollAt === null ? null : nowMs, fresh.length ? nowMs : null,
          fresh.length, timestamp, subscriptionId,
        );
        if (pollState !== undefined) this.#putPollState(sub.source_key, sub.provider, pollState, nowMs);
        if (eventIds.length) this.#prune(subscriptionId);
        return {
          stale: false, recorded: fresh.length, deliveries: deliveryCount,
          overflow: 0, coalesced_pending: coalescedPending, event_uids: eventIds,
        };
      }
      if (regularCount) {
        const maxPending = Math.min(this.#maxPending, maxPendingPerSub ?? this.#maxPending);
        const { count } = this.#sql(`SELECT count(*) AS count FROM event_deliveries
          WHERE subscription_id=? AND status IN ('pending','coalescing','delivering')`).get(subscriptionId);
        const fit = Math.floor(Math.max(0, maxPending - count) / sub.targets.length);
        if (fit < regularCount) {
          if (sub.delivery_policy === "when_idle" || fit === 0) {
            throw new CoreError("event_backpressure", "订阅待发积压已满，保留原事件和游标");
          }
          regularCount = fit - 1;
          overflow = fresh.length - regularCount;
        }
      }
      const eventIds = fresh.map((event, index) => this.#insertEvent(sub, event, timestamp, nowMs, index < regularCount));
      if (overflow) {
        const overflowEvent = normalizeEvent({
          id: makeId("internal:overflow:"), topic: "event_queue_overflow", title: "事件积压摘要",
          summary: "本轮另有 " + overflow + " 条事件，详情可用 read_events 查阅。", payload: { count: overflow },
        }, nowMs, { internal: true });
        this.#insertEvent(sub, overflowEvent, timestamp, nowMs, true);
      }
      const pollAt = nextPollAt == null ? null : requireInteger(nextPollAt, "下次轮询时间", 0);
      this.#sql(`UPDATE event_subscriptions SET cursor_json=coalesce(?,cursor_json),
        match_state_json=coalesce(?,match_state_json),next_poll_at=coalesce(?,next_poll_at),
        last_poll_at=coalesce(?,last_poll_at),last_event_at=coalesce(?,last_event_at),
        consecutive_errors=0,last_error=NULL,trigger_count=trigger_count+?,updated_at=? WHERE subscription_id=?`).run(
        cursorJson, nextMatchJson, pollAt, pollAt === null ? null : nowMs, fresh.length ? nowMs : null,
        fresh.length, timestamp, subscriptionId,
      );
      if (pollState !== undefined) this.#putPollState(sub.source_key, sub.provider, pollState, nowMs);
      if (eventIds.length) this.#prune(subscriptionId);
      return { stale: false, recorded: fresh.length, deliveries: (regularCount + Number(overflow > 0)) * sub.targets.length,
        overflow, event_uids: eventIds };
    });
  }

  #insertEvent(sub, event, timestamp, nowMs, deliver, targetsOverride = null) {
    const eventUid = makeId("evt-");
    this.#sql(`INSERT INTO event_records(event_uid,subscription_id,external_event_id,topic,title,summary,
      payload_json,trace_id,hop_count,occurred_at,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)`).run(
      eventUid, sub.subscription_id, event.id, event.topic, event.title, event.summary, event.payloadJson,
      event.trace, event.hops, event.occurred, timestamp,
    );
    if (deliver) {
      const inserted = this.#sql(`INSERT INTO event_deliveries(delivery_uid,subscription_id,event_uid,target_key,
        target_json,delivery_policy,status,window_ms,next_retry_at,expires_at,created_at,updated_at)
        VALUES(?,?,?,?,?,?,'coalescing',?,?,?,?,?)`);
      const windowMs = newDeliveryDelay(sub);
      const targets = targetsOverride ?? sub.targets;
      for (const target of targets) {
        inserted.run(makeId("evd-"), sub.subscription_id, eventUid, targetKey(target), encoded(target, "事件目标"),
          sub.delivery_policy, windowMs, nowMs + windowMs, sub.ttl_ms === null ? null : nowMs + sub.ttl_ms, timestamp, timestamp);
      }
    }
    return eventUid;
  }

  #prune(subscriptionId) {
    const { count } = this.#sql("SELECT count(*) AS count FROM event_records WHERE subscription_id=?").get(subscriptionId);
    if (count <= MAX_EVENTS_RETAINED) return;
    this.#sql(`DELETE FROM event_records WHERE event_uid IN (
      SELECT record.event_uid FROM event_records record WHERE record.subscription_id=? AND NOT EXISTS (
        SELECT 1 FROM event_deliveries delivery WHERE delivery.event_uid=record.event_uid
        AND delivery.status IN ('pending','coalescing','delivering')
      ) ORDER BY record.rowid LIMIT ?
    )`).run(subscriptionId, count - MAX_EVENTS_RETAINED);
  }

  listRecentEvents(ownerKey, idOrAlias, { limit = 10, afterEventUid } = {}) {
    const sub = this.getSubscription(ownerKey, idOrAlias);
    if (!sub) return null;
    const size = requireInteger(limit, "事件页大小", 1, 100);
    const before = afterEventUid === undefined ? null : this.#sql(`SELECT rowid AS position FROM event_records
      WHERE subscription_id=? AND event_uid=?`).get(sub.subscription_id, afterEventUid)?.position;
    if (before === undefined) throw new CoreError("invalid_cursor", "事件游标不存在或已滚动清理");
    const rows = this.#sql(`SELECT * FROM event_records WHERE subscription_id=? AND (? IS NULL OR rowid<?)
      ORDER BY rowid DESC LIMIT ?`).all(sub.subscription_id, before, before, size + 1);
    return { events: rows.slice(0, size).map(eventRow), next_cursor: rows.length > size ? rows[size - 1].event_uid : null };
  }

  recoverInterruptedDeliveries() {
    return this.#write(() => this.#sql(`UPDATE event_deliveries SET status='pending',updated_at=?
      WHERE status='delivering'`).run(isoTime(this.#now())).changes);
  }

  claimReadyDeliveries({ nowMs = this.#now(), limit = 16 } = {}) {
    const limitRows = requireInteger(limit, "投递批次上限", 1, 64);
    return this.#write(() => {
      const stamp = isoTime(nowMs);
      this.#sql(`UPDATE event_deliveries SET status='expired',last_error='expired',updated_at=?
        WHERE status IN ('pending','coalescing') AND expires_at IS NOT NULL AND expires_at<=?
        AND batch_key IS NULL`).run(stamp, nowMs);
      const result = [];
      const select = this.#sql(`SELECT item.* FROM event_deliveries item JOIN event_subscriptions sub
        ON sub.subscription_id=item.subscription_id WHERE sub.status='active' AND item.status IN ('pending','coalescing')
        AND item.next_retry_at<=? ORDER BY item.next_retry_at,item.rowid LIMIT 1`);
      while (result.length < limitRows) {
        const anchor = select.get(nowMs);
        if (!anchor) break;
        const key = anchor.batch_key ?? makeId("event-batch-");
        const remain = limitRows - result.length;
        const group = anchor.batch_key
          ? this.#sql(`SELECT * FROM event_deliveries WHERE batch_key=? AND status IN ('pending','coalescing')
            ORDER BY rowid`).all(key)
          : this.#sql(`SELECT * FROM event_deliveries WHERE subscription_id=? AND target_key=? AND delivery_policy=?
            AND batch_key IS NULL AND status IN ('pending','coalescing') AND window_ms=? AND created_at<=?
            AND ((? IS NULL AND expires_at IS NULL) OR (? IS NOT NULL AND expires_at IS NOT NULL))
            ORDER BY rowid LIMIT ?`).all(anchor.subscription_id, anchor.target_key, anchor.delivery_policy, anchor.window_ms,
            isoTime(anchor.next_retry_at), anchor.expires_at, anchor.expires_at, Math.min(remain, 12));
        if (result.length && group.length > remain) break;
        if (!group.length) throw new CoreError("event_delivery_inconsistent", "待发事件的合帧记录不完整");
        const expiresAt = anchor.expires_at === null ? null : Math.min(...group.map(item => item.expires_at));
        const claim = this.#sql(`UPDATE event_deliveries SET status='delivering',batch_key=?,expires_at=?,
          attempt_count=attempt_count+1,updated_at=? WHERE delivery_uid=?`);
        const subscription = this.getSubscriptionById(anchor.subscription_id);
        for (const item of group) {
          claim.run(key, expiresAt, stamp, item.delivery_uid);
          const { target_json, ...fields } = item;
          result.push({ ...fields, batch_key: key, expires_at: expiresAt, status: "delivering", attempt_count: item.attempt_count + 1,
            target: JSON.parse(target_json), subscription,
            event: eventRow(this.#sql("SELECT * FROM event_records WHERE event_uid=?").get(item.event_uid)) });
        }
      }
      return result;
    });
  }

  markDeliveryResult({ deliveryUid, ...result }) {
    return this.markDeliveryResults({ deliveryUids: [deliveryUid], ...result })[0] ?? null;
  }

  markDeliveryResults({ deliveryUids, outcome, coreMessageId, nextRetryAt, error, permanent = false }) {
    enumValue(outcome, OUTCOMES, "事件投递结果");
    if (!Array.isArray(deliveryUids) || deliveryUids.length > 64) throw new CoreError("invalid_input", "投递结果批次无效");
    const nowMs = this.#now();
    const stamp = isoTime(nowMs);
    const messageId = coreMessageId == null ? null : shortText(coreMessageId, "核心消息标识", 256);
    return this.#write(() => deliveryUids.flatMap(id => {
      const row = this.#sql("SELECT * FROM event_deliveries WHERE delivery_uid=?").get(id);
      if (!row || row.status !== "delivering") return [];
      if (messageId && row.core_message_id && row.core_message_id !== messageId) {
        throw new CoreError("event_delivery_inconsistent", "不能替换已记录的核心消息标识");
      }
      const eternal = row.expires_at === null;
      const expired = !eternal && (outcome === "expired" || row.expires_at <= nowMs);
      const canWait = eternal && row.delivery_policy === "when_idle";
      const status = outcome === "accepted" ? "accepted"
        : expired ? "expired"
          : outcome === "failed" && (permanent || !canWait) ? "failed"
            : "pending";
      const delay = Math.min(30000, 1000 * 2 ** Math.min(5, Math.max(0, row.attempt_count - 1)));
      const next = status === "pending" ? Math.max(nowMs + delay, nextRetryAt ?? 0) : row.next_retry_at;
      const reason = status === "accepted" ? null : status === "expired" ? "expired"
        : safeEventError(error, outcome === "busy" ? "delivery_busy" : "delivery_failed");
      this.#sql(`UPDATE event_deliveries SET status=?,core_message_id=coalesce(?,core_message_id),
        next_retry_at=?,last_error=?,updated_at=? WHERE delivery_uid=?`).run(status, messageId, next, reason, stamp, id);
      return [{ delivery_uid: id, status, next_retry_at: next, core_message_id: messageId ?? row.core_message_id }];
    }));
  }
}

export function createEventStore(options) {
  return new EventStore(options);
}
