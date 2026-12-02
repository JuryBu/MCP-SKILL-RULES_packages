import assert from "node:assert/strict";
import test from "node:test";
import { QqOfflineMonitor, createSafeLocalMaintenanceAlertSink, isQqTargetIdentity } from "../src/qq-offline-monitor.mjs";

test("QqOfflineMonitor alerts once per outage after threshold, ignores unknown/sent and cloud fallback exhausted", () => {
  let clock = Date.parse("2026-12-02T15:00:00.000Z");
  const alerts = [];
  const recoveries = [];
  const monitor = new QqOfflineMonitor({
    failureThreshold: 3,
    minOfflineDurationMs: 120_000,
    alertCooldownMs: 30 * 60 * 1000,
    now: () => clock,
    onAlert: payload => alerts.push(payload),
    onRecovered: payload => recoveries.push(payload),
  });

  // 已发/未知态或云回退耗尽态绝不误记为直连 QQ 离线
  const ignoredSent = monitor.recordOfflineFailure({ reason: "napcat_not_ready", request_sent: true });
  assert.equal(ignoredSent.recorded, false);
  const ignoredUnknown = monitor.recordOfflineFailure({ reason: "napcat_not_ready", outcome_unknown: true });
  assert.equal(ignoredUnknown.recorded, false);
  const ignoredCloud = monitor.recordOfflineFailure({ reason: "napcat_not_ready", cloud_fallback_exhausted: true });
  assert.equal(ignoredCloud.recorded, false);
  assert.equal(monitor.getDiagnostics().consecutive_failures, 0);

  // 第 1、2 次瞬态失败未达阈值，不误报
  assert.equal(monitor.recordOfflineFailure({ target_key: '["development","qq","private","owner-private"]', reason: "napcat_not_ready", attempt_count: 1 }).alerted, false);
  clock += 10_000;
  assert.equal(monitor.recordOfflineFailure({ target_key: '["development","qq","private","owner-private"]', reason: "napcat_not_ready", attempt_count: 2 }).alerted, false);
  assert.equal(alerts.length, 0);

  // 第 3 次达阈值，触发唯一一次告警
  clock += 10_000;
  const third = monitor.recordOfflineFailure({ target_key: '["development","qq","private","owner-private"]', reason: "napcat_not_ready", attempt_count: 3 });
  assert.equal(third.alerted, true);
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].event, "qq_channel_persistent_offline");
  assert.equal(alerts[0].consecutive_failures, 3);
  assert.deepEqual(alerts[0].affected_targets, ['["development","qq","private","owner-private"]']);

  // 同一离线段冷却期内重复重试不再刷屏
  for (let i = 4; i <= 10; i += 1) {
    clock += 30_000;
    const res = monitor.recordOfflineFailure({ target_key: '["development","qq","private","owner-private"]', reason: "napcat_not_ready", attempt_count: i });
    assert.equal(res.alerted, false);
  }
  assert.equal(alerts.length, 1);

  // 超过 30 分钟冷却仍离线，允许再提醒一次
  clock += 31 * 60 * 1000;
  const reAlert = monitor.recordOfflineFailure({ target_key: '["development","qq","private","owner-private"]', reason: "napcat_not_ready", attempt_count: 11 });
  assert.equal(reAlert.alerted, true);
  assert.equal(alerts.length, 2);

  // 恢复后清零并触发一次恢复通知
  clock += 5_000;
  const rec = monitor.recordSuccess();
  assert.equal(rec.recovered, true);
  assert.equal(rec.diagnostics.offline, false);
  assert.equal(rec.diagnostics.consecutive_failures, 0);
  assert.deepEqual(rec.diagnostics.affected_targets, []);
  assert.equal(recoveries.length, 1);
  assert.equal(recoveries[0].event, "qq_channel_recovered");
});

test("QqOfflineMonitor caps affected targets and isolates callback errors", () => {
  let clock = Date.parse("2026-12-02T15:00:00.000Z");
  const monitor = new QqOfflineMonitor({
    failureThreshold: 1,
    now: () => clock,
    onAlert: () => { throw new Error("sink boom"); },
    onRecovered: () => Promise.reject(new Error("async boom")),
  });

  for (let i = 0; i < 80; i += 1) {
    clock += 1000;
    monitor.recordOfflineFailure({ target_key: `["development","qq","group","g-${i}"]`, reason: "napcat_not_ready" });
  }
  const diag = monitor.getDiagnostics();
  assert.equal(diag.affected_targets.length, 64);
  assert.equal(diag.affected_targets[0], '["development","qq","group","g-16"]');
  assert.equal(diag.affected_targets[63], '["development","qq","group","g-79"]');

  // onRecovered 异步抛错不炸主路径
  assert.doesNotThrow(() => monitor.recordSuccess());
});

test("createSafeLocalMaintenanceAlertSink blocks QQ targets and permits local maintenance targets", () => {
  assert.equal(isQqTargetIdentity({ machine_id: "development", host: "qq", surface: "private", conversation_id: "owner-private" }), true);
  assert.equal(isQqTargetIdentity('["development","qq","private","owner-private"]'), true);
  assert.equal(isQqTargetIdentity({ machine_id: "development", host: "antigravity", surface: "desktop", conversation_id: "maint-1" }), false);

  assert.throws(() => createSafeLocalMaintenanceAlertSink({
    target: { machine_id: "development", host: "qq", surface: "private", conversation_id: "owner-private" },
    send: () => {},
  }), /禁止发往QQ/);

  assert.throws(() => createSafeLocalMaintenanceAlertSink({
    target: '["development","qq","group","members"]',
    send: () => {},
  }), /禁止发往QQ/);

  const sent = [];
  const sink = createSafeLocalMaintenanceAlertSink({
    target: { machine_id: "development", host: "antigravity", surface: "desktop", conversation_id: "maint-1" },
    send: (target, payload) => sent.push({ target, payload }),
  });
  sink({ event: "qq_channel_persistent_offline" });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].target.host, "antigravity");
});
