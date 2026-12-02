import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { NapcatOwnerAdapter } from "../src/adapters/napcat-owner.mjs";
import { startLiveFromConfig } from "../src/live-runtime.mjs";

async function writeFixture(root) {
  const configPath = join(root, "live.config.json");
  const stateDir = join(root, "state");
  const endpointFile = join(root, "endpoint.json");
  await writeFile(configPath, JSON.stringify({
    adapter_mode: "live_test",
    host: "127.0.0.1",
    port: 0,
    local_machine_id: "development",
    adapters: [
      {
        id: "private-napcat",
        kind: "napcat_owner",
        base_url: "http://127.0.0.1:14588/napcat/mcp",
        route_key: "owner-private-route",
        conversation_id: "conv-source",
      },
    ],
    targets: [
      {
        machine_id: "development",
        host: "qq",
        surface: "private",
        conversation_id: "owner-private",
        binding_id: "owner-private",
        binding_generation: 1,
        adapter_id: "private-napcat",
        capabilities: { next_model_boundary: true, when_idle: false },
      },
    ],
    principals: [
      {
        id: "agent-principal",
        token: "test-token-qq-offline-monitor-123456",
        identity: { machine_id: "development", host: "antigravity", surface: "desktop", conversation_id: "conv-source" },
        allowed_targets: ["owner-private"],
        origin_kinds: ["agent_message"],
      },
    ],
    allowed_conversation_ids: ["conv-source", "owner-private"],
  }), "utf8");
  return { configPath, stateDir, endpointFile };
}

test("startLiveFromConfig rejects QQ target as offline alert sink", async () => {
  const root = await mkdtemp(join(tmpdir(), "comm-core-qq-alert-bad-"));
  try {
    const fixture = await writeFixture(root);
    await assert.rejects(() => startLiveFromConfig({
      ...fixture,
      qqOfflineAlert: {
        target: { machine_id: "development", host: "qq", surface: "private", conversation_id: "owner-private" },
        send: () => {},
      },
    }), error => error?.code === "invalid_config");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("startLiveFromConfig wires NapcatOwnerAdapter offline failures into QqOfflineMonitor and local maintenance sink", async () => {
  const root = await mkdtemp(join(tmpdir(), "comm-core-qq-alert-live-"));
  let runtime;
  try {
    const fixture = await writeFixture(root);
    let clock = Date.parse("2026-12-02T15:00:00.000Z");
    const reports = [];
    const sinkAlerts = [];
    const recoveries = [];
    let napcatMode = "offline";

    const fakeTransport = {
      async status() {
        return napcatMode === "offline"
          ? { ok: true, ready: false, reachable: false, error: { code: "ONEBOT_NETWORK_ERROR" } }
          : { ok: true, ready: true, reachable: true };
      },
      async sendOwnerAlert() {
        if (napcatMode === "unknown") {
          const err = new Error("transport timeout after send");
          err.code = "unavailable";
          err.request_sent = true;
          throw err;
        }
        return {
          ok: true,
          sent: true,
          verified: true,
          statePersisted: true,
          messageId: "998877",
          target: { targetKey: "owner-private" },
        };
      },
      async close() {},
    };

    let createdAdapter;
    runtime = await startLiveFromConfig({
      ...fixture,
      onError: msg => reports.push(msg),
      qqOfflineAlert: {
        failureThreshold: 2,
        alertCooldownMs: 30 * 60 * 1000,
        now: () => clock,
        target: { machine_id: "development", host: "antigravity", surface: "desktop", conversation_id: "maint-proxy" },
        send: (target, payload) => sinkAlerts.push({ target, payload }),
        onRecovered: payload => recoveries.push(payload),
      },
      factories: {
        napcat_owner: (entry, hooks) => {
          createdAdapter = new NapcatOwnerAdapter({
            transport: fakeTransport,
            routeKey: entry.route_key,
            conversationId: entry.conversation_id,
            ...hooks,
          });
          return createdAdapter;
        },
      },
    });

    assert.ok(runtime.qqOfflineMonitor);
    assert.ok(createdAdapter);

    const deliverInput = attempt => ({
      message: {
        message_id: `msg-${attempt}`,
        envelope: {
          caller: { machine_id: "development", host: "antigravity", surface: "desktop", conversation_id: "conv-source" },
          origin: { kind: "agent_message", channel: "antigravity", source_ref: "conv-source" },
          text: "测试QQ离线监视",
          attachment_refs: [],
        },
      },
      delivery: { delivery_id: `deliv-${attempt}`, attempt_count: attempt },
      target: { machine_id: "development", host: "qq", surface: "private", conversation_id: "owner-private" },
    });

    // 第 1 次离线不报警
    const r1 = await createdAdapter.deliver(deliverInput(1));
    assert.equal(r1.outcome, "busy");
    assert.equal(r1.reason, "napcat_not_ready");
    assert.equal(sinkAlerts.length, 0);
    assert.equal(runtime.qqOfflineMonitor.getDiagnostics().consecutive_failures, 1);

    // 第 2 次离线达到阈值，触发本机维护告警（绝不发 QQ）且写入运维 report
    clock += 10_000;
    const r2 = await createdAdapter.deliver(deliverInput(2));
    assert.equal(r2.outcome, "busy");
    assert.equal(sinkAlerts.length, 1);
    assert.equal(sinkAlerts[0].target.host, "antigravity");
    assert.equal(sinkAlerts[0].payload.event, "qq_channel_persistent_offline");
    assert.ok(reports.some(line => line.includes("本机 QQ 出站通道持续离线")));

    // 冷却期内第 3 次重试不再刷屏
    clock += 10_000;
    await createdAdapter.deliver(deliverInput(3));
    assert.equal(sinkAlerts.length, 1);
    assert.equal(runtime.qqOfflineMonitor.getDiagnostics().consecutive_failures, 3);

    // 发送后未知态（unknown）绝不解除离线告警
    clock += 10_000;
    napcatMode = "unknown";
    const rUnknown = await createdAdapter.deliver(deliverInput(4));
    assert.equal(rUnknown.outcome, "unknown");
    assert.equal(runtime.qqOfflineMonitor.getDiagnostics().offline, true);
    assert.equal(recoveries.length, 0);

    // 真实 accepted 投递后触发 onOfflineRecovered 自动清零并触发恢复回调
    clock += 10_000;
    napcatMode = "online";
    const rOk = await createdAdapter.deliver(deliverInput(5));
    assert.equal(rOk.outcome, "accepted");
    assert.equal(runtime.qqOfflineMonitor.getDiagnostics().offline, false);
    assert.equal(runtime.qqOfflineMonitor.getDiagnostics().consecutive_failures, 0);
    assert.equal(recoveries.length, 1);
    assert.equal(recoveries[0].event, "qq_channel_recovered");
  } finally {
    await runtime?.close();
    await rm(root, { recursive: true, force: true });
  }
});
