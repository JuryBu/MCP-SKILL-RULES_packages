import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { CoreError } from "../src/contracts.mjs";
import {
  assertSafeRegexPattern,
  evaluateMatch,
  matchTopicPattern,
  validateMatchRule,
} from "../src/event-matcher.mjs";
import {
  computeNextCronTime,
  createTimerProvider,
  parseTimezoneOffset,
} from "../src/event-providers/timer.mjs";
import {
  createLocalEventProvider,
  MAX_EVENT_HOP_COUNT,
  normalizeEmittedEvent,
} from "../src/event-providers/local-event.mjs";
import {
  emitLocalEventViaHttp,
  parseCliArgs,
  resolveEmitConnection,
  runCli,
} from "../scripts/emit-event.mjs";

const moduleRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const emitScriptPath = resolve(moduleRoot, "scripts", "emit-event.mjs");

// ============================================================================
// 1. event-matcher.mjs
// ============================================================================

test("event-matcher: topic 通配符 (* 单段 / ** 多段 / . 与 / 分隔 / 数组 OR)", () => {
  assert.equal(matchTopicPattern("training.*", "training.epoch"), true);
  assert.equal(matchTopicPattern("training.*", "training.epoch.done"), false);
  assert.equal(matchTopicPattern("training.**", "training.epoch"), true);
  assert.equal(matchTopicPattern("training.**", "training.a.b.c"), true);
  assert.equal(matchTopicPattern("training.**", "training"), true);
  assert.equal(matchTopicPattern("github/**/opened", "github/org/repo/opened"), true);
  assert.equal(matchTopicPattern("github/**/opened", "github/opened"), true);
  assert.equal(matchTopicPattern("github/*/opened", "github/repo/opened"), true);
  assert.equal(matchTopicPattern("github/*/opened", "github/org/repo/opened"), false);
  assert.equal(matchTopicPattern("a.b", "a/b"), false);
  assert.equal(matchTopicPattern("*", "single"), true);
  assert.equal(matchTopicPattern("*", "a.b"), false);
  assert.equal(matchTopicPattern("**", "a.b/c"), true);

  const rule = { topic: ["training.*", "github/issues/*"] };
  validateMatchRule(rule);
  assert.equal(evaluateMatch(rule, { topic: "training.epoch" }).matched, true);
  assert.equal(evaluateMatch(rule, { topic: "github/issues/opened" }).matched, true);
  assert.equal(evaluateMatch(rule, { topic: "github/pr/opened" }).matched, false);
});

test("event-matcher: 全部 12 种条件操作符全覆盖", () => {
  const event = {
    topic: "training.epoch",
    title: "Epoch 10 completed",
    author: "trainer-bot",
    payload: {
      status: "running",
      env: "prod",
      tags: ["gpu", "fp16"],
      loss: 0.25,
      epoch: 10,
      zero: 0,
      flag: false,
      empty: "",
      nullable: null,
      note: "checkpoint saved at step 1000",
    },
  };

  const passingRule = {
    conditions: [
      { field: "payload.status", op: "eq", value: "running" },
      { field: "payload.status", op: "ne", value: "failed" },
      { field: "payload.env", op: "in", value: ["staging", "prod"] },
      { field: "payload.env", op: "not_in", value: ["dev", "test"] },
      { field: "title", op: "contains", value: "Epoch 10" },
      { field: "payload.tags", op: "contains", value: "fp16" },
      { field: "payload.note", op: "starts_with", value: "checkpoint" },
      { field: "payload.epoch", op: "gt", value: 9 },
      { field: "payload.epoch", op: "gte", value: 10 },
      { field: "payload.loss", op: "lt", value: 0.3 },
      { field: "payload.loss", op: "lte", value: 0.25 },
      { field: "payload.zero", op: "exists", value: true },
      { field: "payload.flag", op: "exists", value: true },
      { field: "payload.empty", op: "exists", value: true },
      { field: "payload.nullable", op: "exists", value: false },
      { field: "payload.missing", op: "exists", value: false },
      { field: "payload.note", op: "regex", value: "step\\s+\\d+" },
    ],
  };

  validateMatchRule(passingRule);
  const res = evaluateMatch(passingRule, event);
  assert.equal(res.matched, true);

  // 数值比较不把字符串当数字隐式转换
  const badNumRes = evaluateMatch(
    { conditions: [{ field: "payload.status", op: "gt", value: 0 }] },
    event,
  );
  assert.equal(badNumRes.matched, false);
});

test("event-matcher: 原型污染字段拦截与安全点路径访问", () => {
  for (const dangerous of [
    "__proto__",
    "payload.__proto__.polluted",
    "constructor",
    "payload.constructor.prototype",
    "prototype",
    "a..b",
    ".leading",
  ]) {
    assert.throws(
      () => validateMatchRule({ conditions: [{ field: dangerous, op: "exists", value: true }] }),
      error => error instanceof CoreError && error.code === "invalid_input",
      `应当拦截危险路径: ${dangerous}`,
    );
  }

  // threshold 的 field 与 run_key_field 也同样拦截原型链字段
  assert.throws(
    () => validateMatchRule({ threshold: { field: "payload.__proto__", op: "gte", value: 1 } }),
    error => error instanceof CoreError && error.code === "invalid_input",
  );
  assert.throws(
    () => validateMatchRule({
      threshold: { field: "payload.progress", op: "gte", value: 0.8, run_key_field: "payload.constructor" },
    }),
    error => error instanceof CoreError && error.code === "invalid_input",
  );

  // 原型上的普通方法如 toString 不应被当成对象自有属性命中
  const protoProbe = evaluateMatch(
    { conditions: [{ field: "payload.toString", op: "exists", value: true }] },
    { topic: "t", payload: {} },
  );
  assert.equal(protoProbe.matched, false);
});

test("event-matcher: ReDoS 防护（超长模式/嵌套量词/重叠交替/反向引用拒拦 + 2048 截断）", () => {
  // 长度超 128 拒拦
  assert.throws(
    () => assertSafeRegexPattern("a".repeat(129)),
    error => error instanceof CoreError && error.code === "invalid_input",
  );

  // 嵌套量词与回溯炸弹拒拦
  const redosPatterns = [
    "(a+)+",
    "(a*)*",
    "([a-zA-Z]+)+$",
    "(a{1,5})+",
    "(a|aa)+",
    "((a|aa))+",
    "(foo|bar)*",
    "(a)\\1",
    "(?=abc)a+",
    "a{200}",
  ];
  for (const pattern of redosPatterns) {
    assert.throws(
      () => validateMatchRule({ conditions: [{ field: "title", op: "regex", value: pattern }] }),
      error => error instanceof CoreError && error.code === "invalid_input",
      `应当拦截危险正则: ${pattern}`,
    );
  }

  // 待测文本超过 2048 字符时被截断，2048 之外的标记不应被匹配
  const longText = `${"x".repeat(2050)}NEEDLE`;
  const rule = { conditions: [{ field: "payload.log", op: "regex", value: "NEEDLE" }] };
  assert.equal(evaluateMatch(rule, { topic: "log", payload: { log: longText } }).matched, false);

  const withinLimit = `${"x".repeat(2000)}NEEDLE`;
  assert.equal(evaluateMatch(rule, { topic: "log", payload: { log: withinLimit } }).matched, true);
});

test("event-matcher: 进度阈值 first_crossing / reset_below / step / every 与纯函数状态隔离", () => {
  // 1) first_crossing（默认模式）
  const firstCrossingRule = {
    threshold: {
      field: "payload.progress",
      op: "gte",
      value: 0.8,
      mode: "first_crossing",
      run_key_field: "payload.run_id",
    },
  };
  validateMatchRule(firstCrossingRule);

  const initialState = {};
  const r1 = evaluateMatch(firstCrossingRule, { payload: { run_id: "run-A", progress: 0.7 } }, initialState);
  assert.equal(r1.matched, false);
  assert.deepEqual(initialState, {}); // 绝不原地篡改入参

  const r2 = evaluateMatch(firstCrossingRule, { payload: { run_id: "run-A", progress: 0.8 } }, r1.nextRuntimeState);
  assert.equal(r2.matched, true);

  // 85%、95% 不再重复炸屏
  const r3 = evaluateMatch(firstCrossingRule, { payload: { run_id: "run-A", progress: 0.85 } }, r2.nextRuntimeState);
  assert.equal(r3.matched, false);
  assert.equal(r3.reason, "threshold_already_crossed");

  const r4 = evaluateMatch(firstCrossingRule, { payload: { run_id: "run-A", progress: 0.95 } }, r3.nextRuntimeState);
  assert.equal(r4.matched, false);

  // 更换 run_id 后再次 80% 重新触发一次
  const r5 = evaluateMatch(firstCrossingRule, { payload: { run_id: "run-B", progress: 0.8 } }, r4.nextRuntimeState);
  assert.equal(r5.matched, true);

  const r6 = evaluateMatch(firstCrossingRule, { payload: { run_id: "run-B", progress: 0.9 } }, r5.nextRuntimeState);
  assert.equal(r6.matched, false);

  // 2) reset_below: true 允许掉回下方后再跨过时重新触发
  const resetRule = {
    threshold: {
      field: "payload.progress",
      op: "gte",
      value: 0.8,
      mode: "first_crossing",
      reset_below: true,
    },
  };
  const a1 = evaluateMatch(resetRule, { payload: { progress: 0.85 } }, {});
  assert.equal(a1.matched, true);
  const a2 = evaluateMatch(resetRule, { payload: { progress: 0.5 } }, a1.nextRuntimeState);
  assert.equal(a2.matched, false);
  const a3 = evaluateMatch(resetRule, { payload: { progress: 0.82 } }, a2.nextRuntimeState);
  assert.equal(a3.matched, true);

  // 3) step 模式（向上，验证 0.1 / 0.2 / 0.3 浮点精度与跳步）
  const stepRule = {
    threshold: {
      field: "payload.progress",
      op: "gte",
      value: 0.1,
      mode: "step",
      step: 0.1,
    },
  };
  let state = {};
  const steps = [
    [0.05, false],
    [0.1, true],
    [0.15, false],
    [0.2, true],
    [0.3, true], // 浮点 (0.3 - 0.1)/0.1 = 1.9999999999999998 必须精确跨到第 2 阶
    [0.35, false],
    [0.55, true], // 跳步推进
    [0.59, false],
    [0.6, true],
  ];
  for (const [val, expected] of steps) {
    const out = evaluateMatch(stepRule, { payload: { progress: val } }, state);
    assert.equal(out.matched, expected, `progress=${val} 期望 matched=${expected}`);
    state = out.nextRuntimeState;
  }

  // step 模式向下（loss 每下降 0.1 触发）
  const lossStepRule = {
    threshold: { field: "payload.loss", op: "lte", value: 1.0, mode: "step", step: 0.1 },
  };
  let lossState = {};
  for (const [loss, expected] of [[1.2, false], [1.0, true], [0.95, false], [0.9, true], [0.7, true], [0.75, false]]) {
    const out = evaluateMatch(lossStepRule, { payload: { loss } }, lossState);
    assert.equal(out.matched, expected, `loss=${loss} 期望 matched=${expected}`);
    lossState = out.nextRuntimeState;
  }

  // 4) every 模式
  const everyRule = { threshold: { field: "payload.progress", op: "gte", value: 0.8, mode: "every" } };
  assert.equal(evaluateMatch(everyRule, { payload: { progress: 0.8 } }).matched, true);
  assert.equal(evaluateMatch(everyRule, { payload: { progress: 0.9 } }).matched, true);
  assert.equal(evaluateMatch(everyRule, { payload: { progress: 0.5 } }).matched, false);
});

test("event-matcher: ignore_authors 大小写不敏感拦截且不推进阈值状态", () => {
  const rule = {
    ignore_authors: ["Bot-Self", "ci-runner"],
    threshold: { field: "payload.progress", op: "gte", value: 0.8, mode: "first_crossing" },
  };

  // 被忽略作者即使 progress=0.9 也不触发且不消耗 first_crossing 名额
  const ignored1 = evaluateMatch(rule, { author: "bot-self", payload: { progress: 0.9 } }, {});
  assert.equal(ignored1.matched, false);
  assert.equal(ignored1.reason, "author_ignored");

  const ignored2 = evaluateMatch(rule, { payload: { author: "CI-RUNNER", progress: 0.95 } }, ignored1.nextRuntimeState);
  assert.equal(ignored2.matched, false);
  assert.equal(ignored2.reason, "author_ignored");

  // 正常作者到达 0.8 仍然能够首次触发
  const valid = evaluateMatch(rule, { author: "human-dev", payload: { progress: 0.8 } }, ignored2.nextRuntimeState);
  assert.equal(valid.matched, true);
});

// ============================================================================
// 2. event-providers/timer.mjs
// ============================================================================

test("timer provider: validateSource 校验合法与非法边界", () => {
  const provider = createTimerProvider();
  assert.equal(provider.name, "timer");

  // 合法 once（带偏移 & 带独立 timezone）
  const once1 = provider.validateSource({ kind: "once", at: "2026-12-03T08:00:00+08:00", title: "早安提醒" });
  assert.equal(once1.normalizedSource.kind, "once");
  assert.equal(once1.normalizedSource.at, "2026-12-03T08:00:00+08:00");

  const once2 = provider.validateSource({ kind: "once", at: "2026-12-03T08:00:00", timezone: "Asia/Shanghai" });
  assert.equal(once2.normalizedSource.at, "2026-12-03T08:00:00+08:00");

  // 合法 cron（默认 +08:00）
  const cron1 = provider.validateSource({ kind: "cron", expr: "*/15 9-17 * * 1-5" });
  assert.equal(cron1.normalizedSource.timezone, "+08:00");
  assert.equal(cron1.normalizedSource.expr, "*/15 9-17 * * 1-5");

  // 拒绝缺时区
  assert.throws(
    () => provider.validateSource({ kind: "once", at: "2026-12-03T08:00:00" }),
    error => error instanceof CoreError && error.code === "invalid_input",
  );
  // 拒绝不存在的日期 2 月 30 日
  assert.throws(
    () => provider.validateSource({ kind: "once", at: "2026-02-30T10:00:00+08:00" }),
    error => error instanceof CoreError && error.code === "invalid_input",
  );
  // 拒绝永不成立的 cron（2 月 31 日）
  assert.throws(
    () => provider.validateSource({ kind: "cron", expr: "0 0 31 2 *" }),
    error => error instanceof CoreError && error.code === "invalid_input",
  );
  // 拒绝非法字段数
  assert.throws(
    () => provider.validateSource({ kind: "cron", expr: "0 0 * *" }),
    error => error instanceof CoreError && error.code === "invalid_input",
  );
  // 拒绝超 16 KiB payload
  assert.throws(
    () => provider.validateSource({ kind: "cron", expr: "0 * * * *", payload: { blob: "x".repeat(17000) } }),
    error => error instanceof CoreError && error.code === "invalid_input",
  );
});

test("timer provider: computeNextCronTime 跨午夜/跨月末/闰年/周末/北京时间 +08:00 边界", () => {
  assert.equal(parseTimezoneOffset("+08:00"), 480);
  assert.equal(parseTimezoneOffset("Asia/Shanghai"), 480);
  assert.equal(parseTimezoneOffset("UTC"), 0);

  // 1) 北京时间跨午夜：2026-12-01 23:59:30+08:00 -> 2026-12-02 00:00:00+08:00 (UTC 2026-12-01T16:00:00Z)
  const beforeMidnightBj = Date.parse("2026-12-01T23:59:30+08:00");
  const nextMidnightBj = computeNextCronTime("0 0 * * *", beforeMidnightBj, "+08:00");
  assert.equal(nextMidnightBj, Date.parse("2026-12-02T00:00:00+08:00"));
  assert.equal(new Date(nextMidnightBj).toISOString(), "2026-12-01T16:00:00.000Z");

  // 刚好在整点上必须严格推进到下一天
  const nextDayBj = computeNextCronTime("0 0 * * *", nextMidnightBj, 480);
  assert.equal(nextDayBj, Date.parse("2026-12-03T00:00:00+08:00"));

  // 2) 跨月末：4 月只有 30 天，1 月 31 日的 31 号任务跳过 2 月直接落到 3 月 31 日
  const jan31 = Date.parse("2026-01-31T08:00:00+08:00");
  const mar31 = computeNextCronTime("0 8 31 * *", jan31, "Asia/Shanghai");
  assert.equal(mar31, Date.parse("2026-03-31T08:00:00+08:00"));

  const apr30 = Date.parse("2026-04-30T23:50:00+08:00");
  const may1 = computeNextCronTime("5 0 * * *", apr30, "+08:00");
  assert.equal(may1, Date.parse("2026-05-01T00:05:00+08:00"));

  // 3) 闰年 2 月 29 日：2026 年跨到 2028-02-29
  const leapNext = computeNextCronTime("30 8 29 2 *", Date.parse("2026-12-02T00:00:00+08:00"), "+08:00");
  assert.equal(leapNext, Date.parse("2028-02-29T08:30:00+08:00"));

  // 4) 周末：0 和 7 都表示周日（2026-12-02 是周三，下一个周日是 2026-12-06）
  const wed = Date.parse("2026-12-02T10:00:00+08:00");
  const sunByZero = computeNextCronTime("0 9 * * 0", wed, "+08:00");
  const sunBySeven = computeNextCronTime("0 9 * * 7", wed, "+08:00");
  assert.equal(sunByZero, Date.parse("2026-12-06T09:00:00+08:00"));
  assert.equal(sunBySeven, sunByZero);

  // 5) 步长与逗号组合
  const stepNext = computeNextCronTime("1,15,30,45 */2 * * *", Date.parse("2026-12-02T00:15:00Z"), "UTC");
  assert.equal(stepNext, Date.parse("2026-12-02T00:30:00Z"));

  // 6) DOM 与 DOW 同时非 * 时为 Vixie OR 语义（每月 15 日 或 每周日）
  const domOrDow = computeNextCronTime("0 9 15 * 0", wed, "+08:00");
  assert.equal(domOrDow, Date.parse("2026-12-06T09:00:00+08:00")); // 先到周日 12-06

  // 7) 跨年边界（2026-12-31 23:59+08:00 -> 2027-01-01 00:00+08:00）
  const newYearNext = computeNextCronTime("0 0 1 1 *", Date.parse("2026-12-31T23:59:00+08:00"), "+08:00");
  assert.equal(newYearNext, Date.parse("2027-01-01T00:00:00+08:00"));
});

test("timer provider: 一次性定时 once 触发并标记 completed 不重发", async () => {
  const provider = createTimerProvider();
  const targetIso = "2026-12-02T10:00:00+08:00";
  const targetMs = Date.parse(targetIso);
  const sub = {
    subscription_id: "sub-once-1",
    source: { kind: "once", at: targetIso, title: "发布会开始", payload: { tag: "launch" } },
    cursor: {},
    misfire_policy: "coalesce_once",
    created_at: "2026-12-02T09:00:00+08:00",
  };

  // 到点前：零事件，精准返回 nextPollAt === targetMs
  const before = await provider.poll({ subscriptions: [sub], nowMs: targetMs - 1000 });
  assert.deepEqual(before.eventsBySubId.get("sub-once-1"), []);
  assert.equal(before.nextPollAt, targetMs);
  assert.equal(before.nextPollAtBySubId.get("sub-once-1"), targetMs);

  // 到点后：触发 1 条并标记 completed: true
  const atDue = await provider.poll({ subscriptions: [sub], nowMs: targetMs + 500 });
  const events = atDue.eventsBySubId.get("sub-once-1");
  assert.equal(events.length, 1);
  assert.equal(events[0].topic, "timer.fired");
  assert.equal(events[0].external_event_id, `timer:${new Date(targetMs).toISOString()}`);
  assert.equal(events[0].title, "发布会开始");
  assert.equal(events[0].payload.tag, "launch");
  assert.equal(events[0].payload.misfired, false);
  const nextCursor = atDue.nextCursorBySubId.get("sub-once-1");
  assert.equal(nextCursor.completed, true);
  assert.equal(atDue.nextPollAt, null);

  // 再次 poll：completed 为 true 不再重复触发
  const after = await provider.poll({
    subscriptions: [{ ...sub, cursor: nextCursor }],
    nowMs: targetMs + 60_000,
  });
  assert.deepEqual(after.eventsBySubId.get("sub-once-1"), []);
  assert.equal(after.nextPollAt, null);
});

test("timer provider: 关机错过 5 次定时点 —— coalesce_once 合并补发 1 条 vs skip 跳过", async () => {
  const provider = createTimerProvider();
  // 每小时整点触发；上次已触发为 08:00+08:00，关机到 13:10+08:00，错过 09/10/11/12/13 共 5 次！
  const lastMs = Date.parse("2026-12-02T08:00:00+08:00");
  const nowMs = Date.parse("2026-12-02T13:10:00+08:00");
  const latestDueMs = Date.parse("2026-12-02T13:00:00+08:00");
  const nextFutureMs = Date.parse("2026-12-02T14:00:00+08:00");

  const subCoalesce = {
    subscription_id: "sub-cron-coalesce",
    source: { kind: "cron", expr: "0 * * * *", timezone: "+08:00", title: "整点巡检" },
    cursor: { last_scheduled_at: new Date(lastMs).toISOString() },
    misfire_policy: "coalesce_once",
  };
  const subSkip = {
    subscription_id: "sub-cron-skip",
    source: { kind: "cron", expr: "0 * * * *", timezone: "+08:00", title: "可跳过巡检" },
    cursor: { last_scheduled_at: new Date(lastMs).toISOString() },
    misfire_policy: "skip",
  };

  const result = await provider.poll({ subscriptions: [subCoalesce, subSkip], nowMs });

  // coalesce_once: 恰好合并补发 1 条
  const coalescedEvents = result.eventsBySubId.get("sub-cron-coalesce");
  assert.equal(coalescedEvents.length, 1);
  assert.equal(coalescedEvents[0].topic, "timer.fired");
  assert.equal(coalescedEvents[0].external_event_id, `timer:misfire:${new Date(latestDueMs).toISOString()}`);
  assert.match(coalescedEvents[0].summary, /5/);
  assert.match(coalescedEvents[0].summary, /2026-12-02T13:00:00\+08:00/);
  assert.equal(coalescedEvents[0].payload.misfired, true);
  assert.equal(coalescedEvents[0].payload.missed_count, 5);
  assert.equal(result.nextCursorBySubId.get("sub-cron-coalesce").last_scheduled_at_ms, latestDueMs);
  assert.equal(result.nextPollAtBySubId.get("sub-cron-coalesce"), nextFutureMs);

  // skip: 全部跳过，0 条事件，游标推进到 13:00，nextPollAt 指向 14:00
  const skippedEvents = result.eventsBySubId.get("sub-cron-skip");
  assert.deepEqual(skippedEvents, []);
  assert.equal(result.nextCursorBySubId.get("sub-cron-skip").last_scheduled_at_ms, latestDueMs);
  assert.equal(result.nextPollAtBySubId.get("sub-cron-skip"), nextFutureMs);
  assert.equal(result.nextPollAt, nextFutureMs);

  // 下一整点 14:00 正常到点（仅 1 个到点时刻）
  const normalPoll = await provider.poll({
    subscriptions: [{ ...subCoalesce, cursor: result.nextCursorBySubId.get("sub-cron-coalesce") }],
    nowMs: nextFutureMs + 1000,
  });
  const normalEvents = normalPoll.eventsBySubId.get("sub-cron-coalesce");
  assert.equal(normalEvents.length, 1);
  assert.equal(normalEvents[0].external_event_id, `timer:${new Date(nextFutureMs).toISOString()}`);
  assert.equal(normalEvents[0].payload.misfired, false);
});

// ============================================================================
// 3. event-providers/local-event.mjs
// ============================================================================

test("local-event provider: validateSource / hop_count=4 通过 / hop_count=5 精准拦截 / 超大 payload 拒拦", () => {
  const provider = createLocalEventProvider();
  assert.equal(provider.name, "local_event");
  assert.equal(MAX_EVENT_HOP_COUNT, 4);

  const validated = provider.validateSource({
    topic_pattern: "training.**",
    allowed_emitters: ["local-event-cli", "antigravity:conv-1"],
  });
  assert.equal(validated.normalizedSource.topic_pattern, "training.**");
  assert.equal(validated.defaultPollIntervalMs, 0);

  // hop_count = 4 正常通过
  const caller = { machine_id: "development", host: "antigravity", surface: "desktop", conversation_id: "conv-1" };
  const ok4 = normalizeEmittedEvent({
    topic: "training.epoch",
    summary: "epoch 4 done",
    payload: { progress: 0.85, loss: 0.12 },
    hop_count: 4,
  }, caller, "2026-12-02T07:00:00.000Z");

  assert.equal(ok4.topic, "training.epoch");
  assert.equal(ok4.title, "training.epoch"); // 默认等于 topic
  assert.equal(ok4.hop_count, 4);
  assert.equal(ok4.author, "antigravity:conv-1");
  assert.ok(ok4.external_event_id.startsWith("local:"));
  assert.equal(provider.matchesSubscription(validated.normalizedSource, ok4, caller), true);

  // 非授权发射方不匹配 allowed_emitters
  const otherCaller = { machine_id: "development", host: "codex", surface: "desktop", conversation_id: "stranger" };
  const otherEvt = normalizeEmittedEvent({ topic: "training.epoch" }, otherCaller);
  assert.equal(provider.matchesSubscription(validated.normalizedSource, otherEvt, otherCaller), false);

  // hop_count = 5 精准拦截 event_loop_detected
  assert.throws(
    () => normalizeEmittedEvent({ topic: "training.epoch", hop_count: 5 }, caller),
    error => error instanceof CoreError
      && error.code === "event_loop_detected"
      && error.message.includes("上限(4)"),
  );

  // 负数或非整数 hop_count 报 invalid_input
  assert.throws(
    () => normalizeEmittedEvent({ topic: "training.epoch", hop_count: -1 }, caller),
    error => error instanceof CoreError && error.code === "invalid_input",
  );

  // 超 16 KiB payload 拒拦
  assert.throws(
    () => normalizeEmittedEvent({ topic: "training.epoch", payload: { huge: "A".repeat(17_000) } }, caller),
    error => error instanceof CoreError && error.code === "invalid_input",
  );

  // 非普通对象 payload（数组/null）拒拦
  assert.throws(
    () => normalizeEmittedEvent({ topic: "training.epoch", payload: [1, 2, 3] }, caller),
    error => error instanceof CoreError && error.code === "invalid_input",
  );
  assert.throws(
    () => normalizeEmittedEvent({ topic: "training.epoch", payload: null }, caller),
    error => error instanceof CoreError && error.code === "invalid_input",
  );
});

// ============================================================================
// 4. scripts/emit-event.mjs（真实本地 HTTP 测试服务器验通）
// ============================================================================

async function startMockMcpServer(t, handler) {
  const received = [];
  const server = createServer((req, res) => {
    const chunks = [];
    req.on("data", chunk => chunks.push(chunk));
    req.on("end", () => {
      const rawBody = Buffer.concat(chunks).toString("utf8");
      let json = null;
      try { json = JSON.parse(rawBody); } catch {}
      const entry = {
        method: req.method,
        url: req.url,
        headers: req.headers,
        body: json,
      };
      received.push(entry);
      handler(entry, res);
    });
  });

  await new Promise((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(0, "127.0.0.1", () => {
      server.removeListener("error", rejectListen);
      resolveListen();
    });
  });

  const { port } = server.address();
  const url = `http://127.0.0.1:${port}/mcp`;
  t.after(() => new Promise(resolveClose => server.close(() => resolveClose())));
  return { server, url, received };
}

function execNodeScript(args, env) {
  return new Promise((resolveExec, rejectExec) => {
    const child = spawn(process.execPath, [emitScriptPath, ...args], {
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const outChunks = [];
    const errChunks = [];
    child.stdout.on("data", chunk => outChunks.push(chunk));
    child.stderr.on("data", chunk => errChunks.push(chunk));
    child.on("error", rejectExec);
    child.on("close", code => {
      resolveExec({
        code,
        stdout: Buffer.concat(outChunks).toString("utf8"),
        stderr: Buffer.concat(errChunks).toString("utf8"),
      });
    });
  });
}

test("scripts/emit-event.mjs: 参数解析 + 真实回环 HTTP + 注册表自动发现 + CLI 子进程验通", async t => {
  // 参数解析校验
  const parsed = parseCliArgs([
    "--topic", "training.epoch",
    "--title=训练完成",
    "--summary", "loss=0.08",
    "--hop-count", "2",
    "--caller-id", "trainer-script-1",
  ]);
  assert.equal(parsed.topic, "training.epoch");
  assert.equal(parsed.title, "训练完成");
  assert.equal(parsed.hopCount, 2);
  assert.equal(parsed.callerId, "trainer-script-1");
  assert.throws(() => parseCliArgs(["--payload", "{}", "--payload-file", "a.json"]));
  assert.throws(() => parseCliArgs(["--hop-count", "-1"]));

  // 启动真实本地 HTTP 服务器模拟 communication-core Streamable HTTP MCP 端点
  const expectedToken = "synthetic-emit-bearer-token-99";
  const mock = await startMockMcpServer(t, (req, res) => {
    if (req.headers.authorization !== `Bearer ${expectedToken}`) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32000, message: "unauthorized", data: { code: "unauthorized" } } }));
      return;
    }
    const args = req.body?.params?.arguments;
    if (args?.hop_count > 4) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        jsonrpc: "2.0",
        id: req.body.id,
        result: {
          isError: true,
          structuredContent: {
            error: { code: "event_loop_detected", message: "自定义事件因果链跳数超过上限(4)，已拦截防循环" },
          },
          content: [{ type: "text", text: "自定义事件因果链跳数超过上限(4)，已拦截防循环（event_loop_detected）" }],
        },
      }));
      return;
    }
    // 支持模拟 SSE 返回（当 topic === "sse.check"）
    if (args?.topic === "sse.check") {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.end(`event: message\ndata: ${JSON.stringify({
        jsonrpc: "2.0",
        id: req.body.id,
        result: {
          structuredContent: { ok: true, matched_subscriptions: 1, event_id: "evt-sse-1" },
          content: [{ type: "text", text: "ok" }],
        },
      })}\n\n`);
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({
      jsonrpc: "2.0",
      id: req.body.id,
      result: {
        structuredContent: {
          ok: true,
          event_id: args.event_id ?? "le-server-generated",
          matched_subscriptions: 2,
          topic: args.topic,
        },
        content: [{ type: "text", text: "ok" }],
      },
    }));
  });

  // 构造真实格式 registry.json + authorized-antigravity-host 连接文件 + endpoint 文件
  const tempDir = await mkdtemp(join(tmpdir(), "emit-event-test-"));
  t.after(() => rm(tempDir, { recursive: true, force: true }));

  const endpointFile = join(tempDir, "active.endpoint.json");
  const codexConnFile = join(tempDir, "codex-single.connection.json");
  const sharedAgConnFile = join(tempDir, "authorized-antigravity-host.connection.json");
  const registryFile = join(tempDir, "facade-registry.json");
  const payloadFile = join(tempDir, "metrics.json");

  await writeFile(endpointFile, JSON.stringify({
    version: 1,
    state: "listening",
    owner_id: "test-owner",
    pid: process.pid,
    url: mock.url,
    endpoint_file: endpointFile,
  }), "utf8");

  await writeFile(codexConnFile, JSON.stringify({
    endpoint_file: endpointFile,
    identity: { machine_id: "development", host: "codex", surface: "desktop", conversation_id: "codex-1" },
    token: "other-token",
  }), "utf8");

  await writeFile(sharedAgConnFile, JSON.stringify({
    endpoint_file: endpointFile,
    identity: { machine_id: "development", host: "antigravity", surface: "desktop", conversation_id: "*" },
    caller_scope: { machine_id: "development", host: "antigravity", surface: "desktop" },
    token: expectedToken,
  }), "utf8");

  await writeFile(registryFile, JSON.stringify({
    version: 1,
    connections: [
      { connection_file: codexConnFile },
      { connection_file: sharedAgConnFile },
    ],
  }), "utf8");

  await writeFile(payloadFile, JSON.stringify({ progress: 0.92, loss: 0.05 }), "utf8");

  // 1) 直测 resolveEmitConnection：应优先命中 authorized-antigravity-host 共享连接，且不发送 "*" 作为 conversation_id
  const resolved = await resolveEmitConnection({ env: { COMMUNICATION_CORE_FACADE_REGISTRY: registryFile } });
  assert.equal(resolved.url, mock.url);
  assert.equal(resolved.token, expectedToken);
  assert.equal(resolved.sharedFacade, true);
  assert.equal(resolved.caller.host, "antigravity");
  assert.equal(resolved.caller.conversation_id, "local-event-cli");

  // COMMUNICATION_CORE_EMIT_CONNECTION 优先级高于 COMMUNICATION_CORE_FACADE_REGISTRY
  const envConnResolved = await resolveEmitConnection({
    env: {
      COMMUNICATION_CORE_EMIT_CONNECTION: codexConnFile,
      COMMUNICATION_CORE_FACADE_REGISTRY: registryFile,
    },
  });
  assert.equal(envConnResolved.token, "other-token");
  assert.equal(envConnResolved.sharedFacade, false);
  assert.equal(envConnResolved.caller.conversation_id, "codex-1");

  // --config 支持 core config ({ principals: [...] }) + --endpoint-file
  const coreConfigFile = join(tempDir, "core.config.json");
  await writeFile(coreConfigFile, JSON.stringify({
    principals: [
      {
        id: "authorized-antigravity-host",
        token: expectedToken,
        identity: { machine_id: "development", host: "antigravity", surface: "desktop", conversation_id: "*" },
        caller_scope: { machine_id: "development", host: "antigravity", surface: "desktop" },
      },
    ],
  }), "utf8");
  const coreCfgResolved = await resolveEmitConnection({
    configPath: coreConfigFile,
    endpointFile,
    env: {},
  });
  assert.equal(coreCfgResolved.token, expectedToken);
  assert.equal(coreCfgResolved.sharedFacade, true);
  assert.equal(coreCfgResolved.url, mock.url);

  // 2) 直测 emitLocalEventViaHttp（含 SSE 响应兼容）
  const httpReceipt = await emitLocalEventViaHttp({
    topic: "sse.check",
    title: "SSE 检测",
    env: { COMMUNICATION_CORE_FACADE_REGISTRY: registryFile },
  });
  assert.equal(httpReceipt.ok, true);
  assert.equal(httpReceipt.result.event_id, "evt-sse-1");

  // 3) 真实子进程运行 CLI（验证自动发现、请求头、JSON-RPC 体、stdout 精简 JSON 与 exitCode=0）
  const cliRun = await execNodeScript([
    "--topic", "training.epoch",
    "--title", "训练完成",
    "--summary", "loss=0.08",
    "--payload", '{"progress":1.0,"loss":0.08}',
    "--event-id", "evt-cli-01",
    "--trace-id", "tr-cli-01",
    "--hop-count", "1",
  ], { ...process.env, COMMUNICATION_CORE_FACADE_REGISTRY: registryFile });

  assert.equal(cliRun.code, 0, `CLI stderr: ${cliRun.stderr}`);
  const parsedOut = JSON.parse(cliRun.stdout.trim());
  assert.equal(parsedOut.ok, true);
  assert.equal(parsedOut.result.event_id, "evt-cli-01");
  assert.equal(parsedOut.result.matched_subscriptions, 2);

  const lastReq = mock.received[mock.received.length - 1];
  assert.equal(lastReq.method, "POST");
  assert.equal(lastReq.url, "/mcp");
  assert.equal(lastReq.headers.authorization, `Bearer ${expectedToken}`);
  assert.equal(lastReq.headers["content-type"], "application/json");
  assert.equal(lastReq.headers.accept, "application/json, text/event-stream");
  assert.equal(lastReq.headers["x-communication-core-shared-facade"], "1");
  assert.equal(lastReq.body.jsonrpc, "2.0");
  assert.equal(lastReq.body.method, "tools/call");
  assert.equal(lastReq.body.params.name, "communication_events");
  assert.deepEqual(lastReq.body.params.arguments, {
    caller: {
      machine_id: "development",
      host: "antigravity",
      surface: "desktop",
      conversation_id: "local-event-cli",
    },
    action: "emit",
    topic: "training.epoch",
    title: "训练完成",
    summary: "loss=0.08",
    payload: { progress: 1.0, loss: 0.08 },
    event_id: "evt-cli-01",
    trace_id: "tr-cli-01",
    hop_count: 1,
  });

  // 4) --payload-file + --connection-file + --caller-id 验证
  const outBuf = [];
  const errBuf = [];
  const fileRun = await runCli([
    "--connection-file", sharedAgConnFile,
    "--caller-id", "custom-trainer-07",
    "--topic", "training.checkpoint",
    "--payload-file", payloadFile,
  ], {
    env: {},
    stdout: s => outBuf.push(s),
    stderr: s => errBuf.push(s),
  });
  assert.equal(fileRun.exitCode, 0);
  const fileReq = mock.received[mock.received.length - 1];
  assert.equal(fileReq.body.params.arguments.caller.conversation_id, "custom-trainer-07");
  assert.deepEqual(fileReq.body.params.arguments.payload, { progress: 0.92, loss: 0.05 });

  // 5) 服务端返回工具错误（hop_count=5 -> event_loop_detected）时 CLI 设 exitCode=1
  const errOut = [];
  const loopRun = await runCli([
    "--connection-file", sharedAgConnFile,
    "--topic", "training.loop",
    "--hop-count", "5",
  ], {
    env: {},
    stdout: () => {},
    stderr: s => errOut.push(s),
  });
  assert.equal(loopRun.exitCode, 1);
  const loopJson = JSON.parse(errOut.join("").trim());
  assert.equal(loopJson.ok, false);
  assert.equal(loopJson.error.code, "event_loop_detected");

  // 6) 安全护栏：拒绝非回环 URL & 拒绝非 listening 状态端点
  await assert.rejects(
    () => resolveEmitConnection({ url: "http://example.com/mcp", token: "abc" }),
    /本机回环/,
  );

  const stoppedEndpoint = join(tempDir, "stopped.endpoint.json");
  await writeFile(stoppedEndpoint, JSON.stringify({ state: "stopped", url: mock.url }), "utf8");
  await assert.rejects(
    () => resolveEmitConnection({ connectionFile: sharedAgConnFile, endpointFile: stoppedEndpoint, env: {} }),
    /未处于监听状态/,
  );
});
