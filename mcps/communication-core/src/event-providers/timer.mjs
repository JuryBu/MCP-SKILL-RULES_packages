import { assertExactKeys, CoreError, digest, requireText } from "../contracts.mjs";

const DEFAULT_TIMEZONE = "+08:00";
const DEFAULT_TIMEZONE_OFFSET_MINUTES = 480;
const MAX_PAYLOAD_BYTES = 16384;
const MAX_TITLE_BYTES = 256;
const MAX_SUMMARY_BYTES = 2048;
const MAX_CRON_SEARCH_YEARS = 8;
const MAX_DUE_SCAN_ITERATIONS = 600_000;

const TIMEZONE_ALIASES = new Map([
  ["UTC", 0],
  ["GMT", 0],
  ["Z", 0],
  ["Asia/Shanghai", 480],
  ["Asia/Beijing", 480],
  ["PRC", 480],
]);

const DAYS_IN_MONTH = [0, 31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

function isPlainObject(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function validateOptionalMetadata(source) {
  const meta = {};
  if (source.title !== undefined) {
    meta.title = requireText(source.title, "source.title", MAX_TITLE_BYTES);
  }
  if (source.summary !== undefined) {
    if (typeof source.summary !== "string" || Buffer.byteLength(source.summary, "utf8") > MAX_SUMMARY_BYTES) {
      throw new CoreError("invalid_input", `source.summary 必须是大小不超过 ${MAX_SUMMARY_BYTES} 字节的字符串`);
    }
    meta.summary = source.summary;
  }
  if (source.payload !== undefined) {
    if (!isPlainObject(source.payload)) {
      throw new CoreError("invalid_input", "source.payload 必须是普通 JSON 对象");
    }
    let serialized;
    try {
      serialized = JSON.stringify(source.payload);
    } catch {
      throw new CoreError("invalid_input", "source.payload 必须是可序列化 JSON 对象");
    }
    if (typeof serialized !== "string" || Buffer.byteLength(serialized, "utf8") > MAX_PAYLOAD_BYTES) {
      throw new CoreError("invalid_input", "source.payload 大小超过 16 KiB 上限");
    }
    meta.payload = JSON.parse(serialized);
  }
  return meta;
}

export function parseTimezoneOffset(timezone = DEFAULT_TIMEZONE) {
  if (typeof timezone === "number") {
    if (!Number.isSafeInteger(timezone) || timezone < -720 || timezone > 840) {
      throw new CoreError("invalid_input", "timezoneOffsetMinutes 超出有效范围 (-720..840)");
    }
    return timezone;
  }
  if (typeof timezone !== "string" || !timezone.trim()) {
    throw new CoreError("invalid_input", "timezone 必须是非空字符串或分钟偏移整数");
  }
  const trimmed = timezone.trim();
  if (TIMEZONE_ALIASES.has(trimmed)) {
    return TIMEZONE_ALIASES.get(trimmed);
  }
  const match = /^([+-])(\d{2}):?(\d{2})$/.exec(trimmed);
  if (!match) {
    throw new CoreError("invalid_input", `不支持的 timezone 格式: ${trimmed}`);
  }
  const sign = match[1] === "-" ? -1 : 1;
  const hours = Number(match[2]);
  const minutes = Number(match[3]);
  if (hours > 14 || minutes > 59) {
    throw new CoreError("invalid_input", `timezone 偏移超出范围: ${trimmed}`);
  }
  const offset = sign * (hours * 60 + minutes);
  if (offset < -720 || offset > 840) {
    throw new CoreError("invalid_input", `timezone 偏移超出范围: ${trimmed}`);
  }
  return offset;
}

function formatOffsetLabel(offsetMinutes) {
  if (offsetMinutes === 0) return "Z";
  const sign = offsetMinutes < 0 ? "-" : "+";
  const abs = Math.abs(offsetMinutes);
  const hh = String(Math.floor(abs / 60)).padStart(2, "0");
  const mm = String(abs % 60).padStart(2, "0");
  return `${sign}${hh}:${mm}`;
}

export function formatLocalIso(utcMs, offsetMinutes = DEFAULT_TIMEZONE_OFFSET_MINUTES) {
  const local = new Date(utcMs + offsetMinutes * 60_000);
  const yyyy = String(local.getUTCFullYear()).padStart(4, "0");
  const mm = String(local.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(local.getUTCDate()).padStart(2, "0");
  const hh = String(local.getUTCHours()).padStart(2, "0");
  const mi = String(local.getUTCMinutes()).padStart(2, "0");
  const ss = String(local.getUTCSeconds()).padStart(2, "0");
  const ms = local.getUTCMilliseconds();
  const frac = ms > 0 ? `.${String(ms).padStart(3, "0")}` : "";
  return `${yyyy}-${mm}-${dd}T${hh}:${mi}:${ss}${frac}${formatOffsetLabel(offsetMinutes)}`;
}

function isLeapYear(year) {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

function daysInCalendarMonth(year, month) {
  if (month === 2) return isLeapYear(year) ? 29 : 28;
  return DAYS_IN_MONTH[month];
}

function parseOnceAt(at, timezone) {
  const raw = requireText(at, "source.at", 64).trim();
  const match = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(Z|z|[+-]\d{2}:?\d{2})?$/.exec(raw);
  if (!match) {
    throw new CoreError("invalid_input", "source.at 必须是有效的 ISO8601 时间字符串");
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = match[6] ? Number(match[6]) : 0;
  const millisecond = match[7] ? Number(match[7].padEnd(3, "0")) : 0;
  const inlineTz = match[8];

  if (month < 1 || month > 12) throw new CoreError("invalid_input", "source.at 月份无效");
  const maxDay = daysInCalendarMonth(year, month);
  if (day < 1 || day > maxDay) throw new CoreError("invalid_input", "source.at 日期在对应月份不存在");
  if (hour > 23 || minute > 59 || second > 59) throw new CoreError("invalid_input", "source.at 时分秒无效");

  let offsetMinutes;
  if (inlineTz) {
    offsetMinutes = parseTimezoneOffset(inlineTz.toUpperCase());
  } else if (timezone !== undefined) {
    offsetMinutes = parseTimezoneOffset(timezone);
  } else {
    throw new CoreError("invalid_input", "source.at 缺少明确时区偏移且未提供 source.timezone");
  }

  const utcMs = Date.UTC(year, month - 1, day, hour, minute, second, millisecond) - offsetMinutes * 60_000;
  if (!Number.isFinite(utcMs)) {
    throw new CoreError("invalid_input", "source.at 时间超出有效范围");
  }
  return {
    utcMs,
    iso: new Date(utcMs).toISOString(),
    offsetMinutes,
    localIso: formatLocalIso(utcMs, offsetMinutes),
  };
}

function parseCronField(fieldText, min, max, { mapSevenToZero = false } = {}) {
  if (!fieldText || fieldText.length > 64) {
    throw new CoreError("invalid_input", `cron 字段无效: ${fieldText}`);
  }
  const values = new Set();
  const isWildcard = fieldText === "*";
  const parts = fieldText.split(",");
  if (parts.length > 64) {
    throw new CoreError("invalid_input", "cron 字段逗号项过多");
  }
  for (const part of parts) {
    if (!part) throw new CoreError("invalid_input", `cron 字段含空项: ${fieldText}`);
    const stepSplit = part.split("/");
    if (stepSplit.length > 2) throw new CoreError("invalid_input", `cron 步长语法无效: ${part}`);
    const rangePart = stepSplit[0];
    let step = 1;
    if (stepSplit.length === 2) {
      if (!/^[1-9][0-9]*$/.test(stepSplit[1])) {
        throw new CoreError("invalid_input", `cron 步长必须是正整数: ${part}`);
      }
      step = Number(stepSplit[1]);
      if (step > max - min + 1) {
        throw new CoreError("invalid_input", `cron 步长超出字段范围: ${part}`);
      }
    }

    let start;
    let end;
    if (rangePart === "*") {
      start = min;
      end = max;
    } else if (rangePart.includes("-")) {
      const bounds = rangePart.split("-");
      if (bounds.length !== 2 || !/^\d+$/.test(bounds[0]) || !/^\d+$/.test(bounds[1])) {
        throw new CoreError("invalid_input", `cron 区间语法无效: ${part}`);
      }
      start = Number(bounds[0]);
      end = Number(bounds[1]);
      if (start < min || end > max || start > end) {
        throw new CoreError("invalid_input", `cron 区间超出范围 (${min}-${max}): ${part}`);
      }
    } else {
      if (!/^\d+$/.test(rangePart)) {
        throw new CoreError("invalid_input", `cron 数值无效: ${part}`);
      }
      start = Number(rangePart);
      if (start < min || start > max) {
        throw new CoreError("invalid_input", `cron 数值超出范围 (${min}-${max}): ${part}`);
      }
      end = stepSplit.length === 2 ? max : start;
    }

    for (let v = start; v <= end; v += step) {
      values.add(mapSevenToZero && v === 7 ? 0 : v);
    }
  }

  if (values.size === 0) {
    throw new CoreError("invalid_input", `cron 字段无有效取值: ${fieldText}`);
  }
  const sorted = [...values].sort((a, b) => a - b);
  return { values, sorted, isWildcard };
}

export function parseCronExpression(cronExpr) {
  const raw = requireText(cronExpr, "cronExpr", 128).trim();
  const fields = raw.split(/\s+/);
  if (fields.length !== 5) {
    throw new CoreError("invalid_input", "cron 表达式必须是标准 5 字段格式 (分 时 日 月 周)");
  }
  const minute = parseCronField(fields[0], 0, 59);
  const hour = parseCronField(fields[1], 0, 23);
  const dayOfMonth = parseCronField(fields[2], 1, 31);
  const month = parseCronField(fields[3], 1, 12);
  const dayOfWeek = parseCronField(fields[4], 0, 7, { mapSevenToZero: true });

  // 当 dayOfWeek 为通配且 dayOfMonth 非通配时，确认所选月份中至少存在一个合法日（如拒拦 0 0 31 2 *）
  if (dayOfWeek.isWildcard && !dayOfMonth.isWildcard) {
    let anyValidDate = false;
    for (const m of month.sorted) {
      for (const d of dayOfMonth.sorted) {
        if (d <= DAYS_IN_MONTH[m]) {
          anyValidDate = true;
          break;
        }
      }
      if (anyValidDate) break;
    }
    if (!anyValidDate) {
      throw new CoreError("invalid_input", `cron 表达式日期与月份组合永不成立: ${raw}`);
    }
  }

  return {
    normalized: fields.join(" "),
    minute,
    hour,
    dayOfMonth,
    month,
    dayOfWeek,
  };
}

function nextInSorted(sorted, current) {
  for (let i = 0; i < sorted.length; i += 1) {
    if (sorted[i] >= current) return sorted[i];
  }
  return null;
}

function matchesCronDay(parsed, day, weekday) {
  const domWild = parsed.dayOfMonth.isWildcard;
  const dowWild = parsed.dayOfWeek.isWildcard;
  if (domWild && dowWild) return true;
  if (domWild) return parsed.dayOfWeek.values.has(weekday);
  if (dowWild) return parsed.dayOfMonth.values.has(day);
  return parsed.dayOfMonth.values.has(day) || parsed.dayOfWeek.values.has(weekday);
}

export function computeNextCronTime(cronExpr, afterMs, timezoneOffsetMinutes = DEFAULT_TIMEZONE_OFFSET_MINUTES) {
  if (typeof afterMs !== "number" || !Number.isFinite(afterMs)) {
    throw new CoreError("invalid_input", "afterMs 必须是有限毫秒时间戳");
  }
  const offsetMinutes = parseTimezoneOffset(timezoneOffsetMinutes);
  const parsed = typeof cronExpr === "string" ? parseCronExpression(cronExpr) : cronExpr;
  const offsetMs = offsetMinutes * 60_000;

  const localAfterMs = afterMs + offsetMs;
  const startLocalMs = (Math.floor(localAfterMs / 60_000) + 1) * 60_000;
  const cursor = new Date(startLocalMs);
  const maxYear = cursor.getUTCFullYear() + MAX_CRON_SEARCH_YEARS;

  let guard = 0;
  while (cursor.getUTCFullYear() <= maxYear && guard < 10_000) {
    guard += 1;
    const year = cursor.getUTCFullYear();
    const month = cursor.getUTCMonth() + 1;
    const nextMonth = nextInSorted(parsed.month.sorted, month);
    if (nextMonth === null) {
      cursor.setUTCFullYear(year + 1, parsed.month.sorted[0] - 1, 1);
      cursor.setUTCHours(parsed.hour.sorted[0], parsed.minute.sorted[0], 0, 0);
      continue;
    }
    if (nextMonth !== month) {
      cursor.setUTCFullYear(year, nextMonth - 1, 1);
      cursor.setUTCHours(parsed.hour.sorted[0], parsed.minute.sorted[0], 0, 0);
      continue;
    }

    const day = cursor.getUTCDate();
    const weekday = cursor.getUTCDay();
    if (!matchesCronDay(parsed, day, weekday)) {
      cursor.setUTCDate(day + 1);
      cursor.setUTCHours(parsed.hour.sorted[0], parsed.minute.sorted[0], 0, 0);
      continue;
    }

    const hour = cursor.getUTCHours();
    const nextHour = nextInSorted(parsed.hour.sorted, hour);
    if (nextHour === null) {
      cursor.setUTCDate(day + 1);
      cursor.setUTCHours(parsed.hour.sorted[0], parsed.minute.sorted[0], 0, 0);
      continue;
    }
    if (nextHour !== hour) {
      cursor.setUTCHours(nextHour, parsed.minute.sorted[0], 0, 0);
      continue;
    }

    const minute = cursor.getUTCMinutes();
    const nextMinute = nextInSorted(parsed.minute.sorted, minute);
    if (nextMinute === null) {
      cursor.setUTCHours(hour + 1, parsed.minute.sorted[0], 0, 0);
      continue;
    }
    if (nextMinute !== minute) {
      cursor.setUTCMinutes(nextMinute, 0, 0);
      continue;
    }

    return cursor.getTime() - offsetMs;
  }

  throw new CoreError("invalid_input", "无法在合理时间范围内计算出下一次 cron 触发时刻");
}

function parseTimestampMs(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function validateTimerSource(source) {
  if (!source || typeof source !== "object" || Array.isArray(source)) {
    throw new CoreError("invalid_input", "timer source 必须是对象");
  }
  if (source.kind === "once") {
    assertExactKeys(source, ["kind", "at", "timezone", "title", "summary", "payload"], "timer.source");
    const parsedAt = parseOnceAt(source.at, source.timezone);
    const meta = validateOptionalMetadata(source);
    const normalizedSource = {
      kind: "once",
      at: parsedAt.localIso,
      ...(source.timezone !== undefined ? { timezone: typeof source.timezone === "string" ? source.timezone.trim() : formatOffsetLabel(parsedAt.offsetMinutes) } : {}),
      ...meta,
    };
    return {
      normalizedSource,
      sourceKey: `timer:once:${digest(normalizedSource).slice(0, 16)}`,
      defaultPollIntervalMs: 60_000,
      minPollIntervalMs: 1_000,
    };
  }
  if (source.kind === "cron") {
    assertExactKeys(source, ["kind", "expr", "timezone", "title", "summary", "payload"], "timer.source");
    const parsedCron = parseCronExpression(source.expr);
    const tzInput = source.timezone ?? DEFAULT_TIMEZONE;
    const offsetMinutes = parseTimezoneOffset(tzInput);
    const tzLabel = typeof tzInput === "string" ? tzInput.trim() : formatOffsetLabel(offsetMinutes);
    const meta = validateOptionalMetadata(source);
    const normalizedSource = {
      kind: "cron",
      expr: parsedCron.normalized,
      timezone: tzLabel,
      ...meta,
    };
    return {
      normalizedSource,
      sourceKey: `timer:cron:${digest(normalizedSource).slice(0, 16)}`,
      defaultPollIntervalMs: 60_000,
      minPollIntervalMs: 1_000,
    };
  }
  throw new CoreError("invalid_input", "timer source.kind 必须是 once 或 cron");
}

function buildTimerEvent({ subSource, scheduledAtMs, offsetMinutes, misfired, missedCount, firstMissedMs }) {
  const scheduledAtIso = new Date(scheduledAtMs).toISOString();
  const localDisplay = formatLocalIso(scheduledAtMs, offsetMinutes);
  const customPayload = isPlainObject(subSource.payload) ? structuredClone(subSource.payload) : {};

  if (misfired) {
    const firstMissedIso = new Date(firstMissedMs).toISOString();
    const misfireNote = `跳过/合并了 ${missedCount} 次关机期间错过的定时点，最近一次应触发于 ${localDisplay}`;
    const summary = subSource.summary ? `${subSource.summary}（${misfireNote}）` : misfireNote;
    return {
      external_event_id: `timer:misfire:${scheduledAtIso}`,
      topic: "timer.fired",
      title: subSource.title ?? `定时补发（${subSource.kind === "cron" ? subSource.expr : "once"}）`,
      summary,
      occurred_at: scheduledAtIso,
      payload: {
        ...customPayload,
        timer_kind: subSource.kind,
        ...(subSource.kind === "cron" ? { cron_expr: subSource.expr, timezone: subSource.timezone ?? DEFAULT_TIMEZONE } : {}),
        scheduled_at: scheduledAtIso,
        scheduled_at_local: localDisplay,
        misfired: true,
        missed_count: missedCount,
        first_missed_at: firstMissedIso,
      },
    };
  }

  return {
    external_event_id: `timer:${scheduledAtIso}`,
    topic: "timer.fired",
    title: subSource.title ?? (subSource.kind === "cron" ? `定时触发：${subSource.expr}` : "一次性定时触发"),
    summary: subSource.summary ?? `定时计划已到点触发（计划时刻：${localDisplay}）`,
    occurred_at: scheduledAtIso,
    payload: {
      ...customPayload,
      timer_kind: subSource.kind,
      ...(subSource.kind === "cron" ? { cron_expr: subSource.expr, timezone: subSource.timezone ?? DEFAULT_TIMEZONE } : {}),
      scheduled_at: scheduledAtIso,
      scheduled_at_local: localDisplay,
      misfired: false,
      missed_count: 0,
    },
  };
}

export function createTimerProvider({ now = () => Date.now() } = {}) {
  return {
    name: "timer",

    validateSource(source) {
      return validateTimerSource(source);
    },

    async seed(source, { nowMs = now() } = {}) {
      const { normalizedSource } = validateTimerSource(source);
      if (normalizedSource.kind === "once") {
        const parsedAt = parseOnceAt(normalizedSource.at, normalizedSource.timezone);
        return {
          cursor: {
            completed: false,
            initialized_at: new Date(nowMs).toISOString(),
          },
          nextPollAt: parsedAt.utcMs,
          pollState: {},
        };
      }
      const offsetMinutes = parseTimezoneOffset(normalizedSource.timezone ?? DEFAULT_TIMEZONE);
      const nextFire = computeNextCronTime(normalizedSource.expr, nowMs, offsetMinutes);
      return {
        cursor: {
          last_scheduled_at: new Date(nowMs).toISOString(),
          last_scheduled_at_ms: nowMs,
        },
        nextPollAt: nextFire,
        pollState: {},
      };
    },

    async poll({ source, subscriptions = [], pollState = {}, nowMs = now() } = {}) {
      const eventsBySubId = new Map();
      const nextCursorBySubId = new Map();
      const nextPollAtBySubId = new Map();
      let minNextPollAt = null;

      const updateMinPollAt = candidate => {
        if (typeof candidate !== "number" || !Number.isFinite(candidate)) return;
        if (minNextPollAt === null || candidate < minNextPollAt) {
          minNextPollAt = candidate;
        }
      };

      for (const sub of subscriptions) {
        const subId = sub.subscription_id ?? sub.id;
        const subSource = sub.source ?? source;
        const cursor = sub.cursor && typeof sub.cursor === "object" && !Array.isArray(sub.cursor) ? { ...sub.cursor } : {};
        const misfirePolicy = sub.misfire_policy ?? "coalesce_once";

        if (subSource.kind === "once") {
          if (cursor.completed === true) {
            eventsBySubId.set(subId, []);
            nextCursorBySubId.set(subId, cursor);
            nextPollAtBySubId.set(subId, null);
            continue;
          }
          const parsedAt = parseOnceAt(subSource.at, subSource.timezone);
          if (nowMs < parsedAt.utcMs) {
            eventsBySubId.set(subId, []);
            nextCursorBySubId.set(subId, cursor);
            nextPollAtBySubId.set(subId, parsedAt.utcMs);
            updateMinPollAt(parsedAt.utcMs);
            continue;
          }
          const misfireGraceMs = 60_000;
          const isMisfired = nowMs - parsedAt.utcMs > misfireGraceMs;
          if (isMisfired && misfirePolicy === "skip") {
            eventsBySubId.set(subId, []);
            nextCursorBySubId.set(subId, {
              ...cursor,
              completed: true,
              skipped: true,
              last_scheduled_at: parsedAt.iso,
              last_scheduled_at_ms: parsedAt.utcMs,
            });
            nextPollAtBySubId.set(subId, null);
            continue;
          }
          const event = buildTimerEvent({
            subSource,
            scheduledAtMs: parsedAt.utcMs,
            offsetMinutes: parsedAt.offsetMinutes,
            misfired: isMisfired,
            missedCount: isMisfired ? 1 : 0,
          });
          eventsBySubId.set(subId, [event]);
          nextCursorBySubId.set(subId, {
            ...cursor,
            completed: true,
            last_scheduled_at: parsedAt.iso,
            last_scheduled_at_ms: parsedAt.utcMs,
          });
          nextPollAtBySubId.set(subId, null);
          continue;
        }

        if (subSource.kind === "cron") {
          const parsedCron = parseCronExpression(subSource.expr);
          const offsetMinutes = parseTimezoneOffset(subSource.timezone ?? DEFAULT_TIMEZONE);
          const anchorMs = parseTimestampMs(cursor.last_scheduled_at_ms)
            ?? parseTimestampMs(cursor.last_scheduled_at)
            ?? parseTimestampMs(sub.created_at)
            ?? nowMs;

          let scanAfterMs = anchorMs;
          let dueCount = 0;
          let firstScheduledMs = null;
          let latestScheduledMs = null;
          let nextFutureMs = null;

          for (let step = 0; step < MAX_DUE_SCAN_ITERATIONS; step += 1) {
            const candidateMs = computeNextCronTime(parsedCron, scanAfterMs, offsetMinutes);
            if (candidateMs > nowMs) {
              nextFutureMs = candidateMs;
              break;
            }
            if (dueCount === 0) firstScheduledMs = candidateMs;
            latestScheduledMs = candidateMs;
            dueCount += 1;
            scanAfterMs = candidateMs;
          }

          if (nextFutureMs === null) {
            nextFutureMs = computeNextCronTime(parsedCron, nowMs, offsetMinutes);
            latestScheduledMs = Math.floor(nowMs / 60_000) * 60_000;
          }

          if (dueCount === 0) {
            eventsBySubId.set(subId, []);
            nextCursorBySubId.set(subId, cursor);
            nextPollAtBySubId.set(subId, nextFutureMs);
            updateMinPollAt(nextFutureMs);
            continue;
          }

          const latestScheduledIso = new Date(latestScheduledMs).toISOString();
          const misfireGraceMs = 60_000;
          if (dueCount === 1 && (nowMs - latestScheduledMs) <= misfireGraceMs) {
            const event = buildTimerEvent({
              subSource,
              scheduledAtMs: latestScheduledMs,
              offsetMinutes,
              misfired: false,
              missedCount: 0,
            });
            eventsBySubId.set(subId, [event]);
            nextCursorBySubId.set(subId, {
              ...cursor,
              last_scheduled_at: latestScheduledIso,
              last_scheduled_at_ms: latestScheduledMs,
            });
            nextPollAtBySubId.set(subId, nextFutureMs);
            updateMinPollAt(nextFutureMs);
            continue;
          }

          if (misfirePolicy === "skip") {
            eventsBySubId.set(subId, []);
            nextCursorBySubId.set(subId, {
              ...cursor,
              last_scheduled_at: latestScheduledIso,
              last_scheduled_at_ms: latestScheduledMs,
              last_skipped_count: dueCount,
            });
            nextPollAtBySubId.set(subId, nextFutureMs);
            updateMinPollAt(nextFutureMs);
            continue;
          }

          // 默认 misfire_policy === "coalesce_once"
          const event = buildTimerEvent({
            subSource,
            scheduledAtMs: latestScheduledMs,
            offsetMinutes,
            misfired: true,
            missedCount: dueCount,
            firstMissedMs: firstScheduledMs,
          });
          eventsBySubId.set(subId, [event]);
          nextCursorBySubId.set(subId, {
            ...cursor,
            last_scheduled_at: latestScheduledIso,
            last_scheduled_at_ms: latestScheduledMs,
            last_misfire_count: dueCount,
          });
          nextPollAtBySubId.set(subId, nextFutureMs);
          updateMinPollAt(nextFutureMs);
          continue;
        }

        throw new CoreError("invalid_input", `不支持的 timer.kind: ${String(subSource?.kind)}`);
      }

      return {
        eventsBySubId,
        nextCursorBySubId,
        nextPollAtBySubId,
        nextPollAt: minNextPollAt,
        nextPollState: pollState && typeof pollState === "object" ? { ...pollState } : {},
      };
    },
  };
}
