import { randomBytes } from "node:crypto";
import { assertExactKeys, CoreError, digest, identityKey, requireText } from "../contracts.mjs";
import { matchTopicPattern, validateTopicPattern } from "../event-matcher.mjs";

export const MAX_EVENT_HOP_COUNT = 4;
const MAX_TOPIC_BYTES = 256;
const MAX_TITLE_BYTES = 256;
const MAX_SUMMARY_BYTES = 2048;
const MAX_PAYLOAD_BYTES = 16384;
const MAX_ID_BYTES = 128;
const MAX_ALLOWED_EMITTERS = 64;

const EMIT_KEYS = [
  "topic",
  "title",
  "summary",
  "payload",
  "event_id",
  "trace_id",
  "hop_count",
  "occurred_at",
  "author",
];

function isPlainObject(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function hasControlChars(text) {
  return /[\u0000-\u001f\u007f]/.test(text);
}

function deriveEmitterAuthor(caller) {
  if (!caller || typeof caller !== "object") return "local-emitter";
  const host = typeof caller.host === "string" && caller.host.trim() ? caller.host.trim() : null;
  const conversationId = typeof caller.conversation_id === "string" && caller.conversation_id.trim() ? caller.conversation_id.trim() : null;
  if (host && conversationId) return `${host}:${conversationId}`;
  if (conversationId) return conversationId;
  if (host) return host;
  return "local-emitter";
}

function normalizeEmitter(caller) {
  if (!caller || typeof caller !== "object" || Array.isArray(caller)) return null;
  const out = {};
  for (const field of ["machine_id", "host", "surface", "conversation_id"]) {
    if (typeof caller[field] === "string" && caller[field].trim()) {
      out[field] = caller[field].trim();
    }
  }
  return Object.keys(out).length > 0 ? out : null;
}

export function normalizeEmittedEvent(input, caller = null, nowIso = new Date().toISOString()) {
  assertExactKeys(input, EMIT_KEYS, "emit");

  const topic = requireText(input.topic, "topic", MAX_TOPIC_BYTES).trim();
  if (hasControlChars(topic)) {
    throw new CoreError("invalid_input", "topic 包含非法控制字符");
  }

  const title = input.title === undefined
    ? topic
    : requireText(input.title, "title", MAX_TITLE_BYTES).trim();

  let summary = "";
  if (input.summary !== undefined) {
    if (typeof input.summary !== "string" || Buffer.byteLength(input.summary, "utf8") > MAX_SUMMARY_BYTES) {
      throw new CoreError("invalid_input", `summary 必须是大小不超过 ${MAX_SUMMARY_BYTES} 字节的字符串`);
    }
    summary = input.summary;
  }

  let payload = {};
  if (input.payload !== undefined) {
    if (!isPlainObject(input.payload)) {
      throw new CoreError("invalid_input", "payload 必须是普通 JSON 对象");
    }
    let serialized;
    try {
      serialized = JSON.stringify(input.payload);
    } catch {
      throw new CoreError("invalid_input", "payload 必须是可序列化的 JSON 对象");
    }
    if (typeof serialized !== "string" || Buffer.byteLength(serialized, "utf8") > MAX_PAYLOAD_BYTES) {
      throw new CoreError("invalid_input", "payload 大小超过 16 KiB 上限");
    }
    payload = JSON.parse(serialized);
  }

  const eventId = input.event_id === undefined
    ? `le-${randomBytes(12).toString("hex")}`
    : requireText(input.event_id, "event_id", MAX_ID_BYTES).trim();
  if (hasControlChars(eventId)) {
    throw new CoreError("invalid_input", "event_id 包含非法控制字符");
  }

  const traceId = input.trace_id === undefined
    ? `tr-${randomBytes(12).toString("hex")}`
    : requireText(input.trace_id, "trace_id", MAX_ID_BYTES).trim();
  if (hasControlChars(traceId)) {
    throw new CoreError("invalid_input", "trace_id 包含非法控制字符");
  }

  const hopCount = input.hop_count === undefined ? 0 : input.hop_count;
  if (!Number.isSafeInteger(hopCount) || hopCount < 0) {
    throw new CoreError("invalid_input", "hop_count 必须是大于等于 0 的整数");
  }
  if (hopCount > MAX_EVENT_HOP_COUNT) {
    throw new CoreError(
      "event_loop_detected",
      "自定义事件因果链跳数超过上限(4)，已拦截防循环",
      { expose_message: true, hop_count: hopCount, max_hop_count: MAX_EVENT_HOP_COUNT },
    );
  }

  let occurredAt = nowIso;
  if (input.occurred_at !== undefined) {
    const candidate = requireText(input.occurred_at, "occurred_at", 64).trim();
    if (!Number.isFinite(Date.parse(candidate))) {
      throw new CoreError("invalid_input", "occurred_at 必须是有效的 ISO 时间");
    }
    occurredAt = candidate;
  }

  const author = input.author !== undefined
    ? requireText(input.author, "author", 256).trim()
    : deriveEmitterAuthor(caller);

  const emitter = normalizeEmitter(caller);

  return {
    external_event_id: `local:${eventId}`,
    event_id: eventId,
    topic,
    title,
    summary,
    payload,
    trace_id: traceId,
    hop_count: hopCount,
    occurred_at: occurredAt,
    author,
    ...(emitter ? { emitter } : {}),
  };
}

function validateLocalEventSource(source) {
  assertExactKeys(source, ["topic_pattern", "allowed_emitters"], "local_event.source");
  const topicPattern = validateTopicPattern(source.topic_pattern, "local_event.source.topic_pattern");

  let allowedEmitters;
  if (source.allowed_emitters !== undefined) {
    if (!Array.isArray(source.allowed_emitters) || source.allowed_emitters.length > MAX_ALLOWED_EMITTERS) {
      throw new CoreError("invalid_input", `local_event.source.allowed_emitters 必须是最多 ${MAX_ALLOWED_EMITTERS} 项的字符串数组`);
    }
    allowedEmitters = source.allowed_emitters.map((item, idx) =>
      requireText(item, `local_event.source.allowed_emitters[${idx}]`, 256).trim());
  }

  const normalizedSource = {
    topic_pattern: topicPattern,
    ...(allowedEmitters !== undefined ? { allowed_emitters: allowedEmitters } : {}),
  };
  return {
    normalizedSource,
    sourceKey: `local_event:${digest(normalizedSource).slice(0, 16)}`,
    defaultPollIntervalMs: 0,
    minPollIntervalMs: 0,
  };
}

function matchesAllowedEmitters(allowedEmitters, event, caller) {
  if (allowedEmitters === undefined) return true;
  if (!Array.isArray(allowedEmitters) || allowedEmitters.length === 0) return false;
  const allowedLower = new Set(allowedEmitters.map(item => item.toLowerCase()));
  const candidates = new Set();

  const sourceCaller = caller ?? event?.emitter;
  if (sourceCaller && typeof sourceCaller === "object") {
    const host = typeof sourceCaller.host === "string" ? sourceCaller.host.trim().toLowerCase() : "";
    const cid = typeof sourceCaller.conversation_id === "string" ? sourceCaller.conversation_id.trim().toLowerCase() : "";
    if (host && cid) {
      candidates.add(`${host}:${cid}`);
      candidates.add(`${host}:*`);
    }
    if (sourceCaller.machine_id && host && cid) {
      try {
        candidates.add(identityKey(sourceCaller).toLowerCase());
      } catch {
        // 忽略不完整身份
      }
    }
  } else if (typeof event?.author === "string" && event.author.includes(":")) {
    candidates.add(event.author.trim().toLowerCase());
  }
  for (const candidate of candidates) {
    if (allowedLower.has(candidate)) return true;
  }
  return false;
}

export function createLocalEventProvider() {
  return {
    name: "local_event",

    validateSource(source) {
      return validateLocalEventSource(source);
    },

    async seed() {
      return { cursor: {}, pollState: {} };
    },

    async poll({ subscriptions = [], pollState = {} } = {}) {
      const eventsBySubId = new Map();
      const nextCursorBySubId = new Map();
      for (const sub of subscriptions) {
        const subId = sub.subscription_id ?? sub.id;
        eventsBySubId.set(subId, []);
        nextCursorBySubId.set(subId, sub.cursor && typeof sub.cursor === "object" ? { ...sub.cursor } : {});
      }
      return {
        eventsBySubId,
        nextCursorBySubId,
        nextPollAt: null,
        nextPollState: pollState && typeof pollState === "object" ? { ...pollState } : {},
      };
    },

    matchesTopic(source, event) {
      if (!source || typeof source.topic_pattern !== "string") return false;
      return matchTopicPattern(source.topic_pattern, event?.topic);
    },

    matchesAllowedEmitter(allowedEmitters, event, caller = null) {
      return matchesAllowedEmitters(allowedEmitters, event, caller);
    },

    matchesSubscription(source, event, caller = null) {
      if (!source || typeof source.topic_pattern !== "string") return false;
      if (!matchTopicPattern(source.topic_pattern, event?.topic)) return false;
      return matchesAllowedEmitters(source.allowed_emitters, event, caller);
    },
  };
}
