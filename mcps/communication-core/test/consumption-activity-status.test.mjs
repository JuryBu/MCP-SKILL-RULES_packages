import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildConsumptionActivity,
  compactConsumptionActivity,
  projectConsumptionActivity,
  projectExecutionFailure,
} from "../src/consumption-activity.mjs";
import { identityKey } from "../src/contracts.mjs";
import { CommunicationCore } from "../src/core.mjs";
import { attachCoreRelay, prepareCoreRelay } from "../src/core-relay-bridge.mjs";
import { projectModelObservation } from "../src/host-model-observation.mjs";
import { createAntigravityStatusReader, HostStatusProvider } from "../src/host-status.mjs";
import { cqEncodedLength, encodeRelayFrame } from "../src/relay-envelope.mjs";
import { RemoteCoreDispatcher } from "../src/remote-core-dispatcher.mjs";
import { MessageStore } from "../src/store.mjs";
import { AntigravityLsTransport } from "../src/transports/antigravity-ls.mjs";

const target = {
  machine_id: "training",
  host: "antigravity",
  surface: "desktop",
  conversation_id: "synthetic-train-conv-0001",
};
const endpoint = {
  pid: 101,
  host_pid: 202,
  port: 29002,
  ls_ports: [29002],
  host_ports: [29001],
  csrf: "csrf-secret-sentinel",
};

function makeStep(index, { withModel = false, createdAt = "2026-12-05T03:00:00.000Z", completedAt = null, cascadeId = target.conversation_id, trajectoryId = "traj-main" } = {}) {
  return {
    metadata: {
      sourceTrajectoryStepInfo: {
        cascadeId,
        trajectoryId,
        stepIndex: index,
      },
      createdAt,
      ...(completedAt ? { completedAt } : {}),
      ...(withModel ? {
        modelUsage: {
          model: "MODEL_PLACEHOLDER_M535",
          apiProvider: "API_PROVIDER_GOOGLE_GEMINI",
        },
      } : {}),
    },
  };
}

test("AntigravityLsTransport: 尾 32 步无模型步时自动深尾回探至 128 步并标记 live_tail", async context => {
  const calls = [];
  const instance = new AntigravityLsTransport({
    discover: () => assert.fail("should not rediscover"),
    fetchImpl: async (_url, options) => {
      const payload = JSON.parse(options.body);
      calls.push(payload);
      if (payload.stepOffset === 168) {
        return Response.json({
          steps: Array.from({ length: 32 }, (_u, i) => makeStep(168 + i, {
            withModel: false,
            createdAt: "2026-12-05T03:20:00.000Z",
          })),
        });
      }
      if (payload.stepOffset === 72) {
        return Response.json({
          steps: Array.from({ length: 128 }, (_u, i) => makeStep(72 + i, {
            withModel: i === 20,
            createdAt: "2026-12-05T03:05:00.000Z",
            completedAt: i === 20 ? "2026-12-05T03:05:12.000Z" : null,
          })),
        });
      }
      throw new Error(`unexpected offset ${payload.stepOffset}`);
    },
  });
  context.after(() => instance.close());
  instance.endpoints.set(target.conversation_id, { ...endpoint, trajectory_id: "traj-main", observed_at: Date.now() });

  const result = await instance.describeModel(target, {
    description: {
      cascade_id: target.conversation_id,
      trajectory_id: "traj-main",
      step_count: 200,
      updated_at: "2026-12-05T03:20:05.000Z",
    },
    kind: "last_invocation",
  });

  assert.equal(calls.length, 2);
  assert.equal(calls[0].stepOffset, 168);
  assert.equal(calls[1].stepOffset, 72);
  assert.equal(result.model, "MODEL_PLACEHOLDER_M535");
  assert.equal(result.step_index, 92);
  assert.equal(result.tail_count, 128);
  assert.equal(result.step_completed_at, "2026-12-05T03:05:12.000Z");
  assert.equal(result.observation_freshness, "live_tail");
  assert.equal(result.latest_step_at, "2026-12-05T03:20:00.000Z");
  assert.equal(result.trajectory_updated_at, "2026-12-05T03:20:05.000Z");

  const projected = projectModelObservation({ last_invocation: result }, "antigravity_ls").last_invocation;
  assert.equal(projected.tail_count, 128);
  assert.equal(projected.observation_freshness, "live_tail");
  assert.equal(projected.step_completed_at, "2026-12-05T03:05:12.000Z");
  assert.equal(projected.trajectory_updated_at, "2026-12-05T03:20:05.000Z");
});

test("AntigravityLsTransport: 超 128 步无模型步时回退同 trajectory LRU 缓存并显式标 cached_last_known，不同 trajectory 不串用", async context => {
  let phase = "seed";
  const instance = new AntigravityLsTransport({
    discover: () => assert.fail("should not rediscover"),
    fetchImpl: async (_url, options) => {
      const payload = JSON.parse(options.body);
      if (phase === "seed") {
        return Response.json({
          steps: Array.from({ length: 32 }, (_u, i) => makeStep(payload.stepOffset + i, {
            withModel: i === 30,
            createdAt: "2026-12-05T02:00:00.000Z",
            completedAt: i === 30 ? "2026-12-05T02:00:15.000Z" : null,
          })),
        });
      }
      const len = phase === "foreign" ? 32 : (payload.stepOffset === 368 ? 32 : 128);
      const traj = phase === "foreign" ? "traj-other" : "traj-main";
      return Response.json({
        steps: Array.from({ length: len }, (_u, i) => makeStep(payload.stepOffset + i, {
          withModel: false,
          trajectoryId: traj,
          createdAt: "2026-12-05T03:30:00.000Z",
        })),
      });
    },
  });
  context.after(() => instance.close());
  instance.endpoints.set(target.conversation_id, { ...endpoint, trajectory_id: "traj-main", observed_at: Date.now() });

  const seeded = await instance.describeModel(target, {
    description: { cascade_id: target.conversation_id, trajectory_id: "traj-main", step_count: 100 },
    kind: "last_invocation",
  });
  assert.equal(seeded.observation_freshness, "live_tail");
  assert.equal(seeded.step_completed_at, "2026-12-05T02:00:15.000Z");

  phase = "stale_tail";
  const cached = await instance.describeModel(target, {
    description: {
      cascade_id: target.conversation_id,
      trajectory_id: "traj-main",
      step_count: 400,
      updated_at: "2026-12-05T03:30:02.000Z",
    },
    kind: "last_invocation",
  });
  assert.equal(cached.model, "MODEL_PLACEHOLDER_M535");
  assert.equal(cached.step_index, 98);
  assert.equal(cached.step_completed_at, "2026-12-05T02:00:15.000Z");
  assert.equal(cached.observation_freshness, "cached_last_known");
  assert.equal(cached.latest_step_at, "2026-12-05T03:30:00.000Z");
  assert.equal(cached.trajectory_updated_at, "2026-12-05T03:30:02.000Z");

  // 不同 trajectoryId 绝对不能串用缓存
  phase = "foreign";
  instance.endpoints.set(target.conversation_id, { ...endpoint, trajectory_id: "traj-other", observed_at: Date.now() });
  const foreign = await instance.describeModel(target, {
    description: { cascade_id: target.conversation_id, trajectory_id: "traj-other", step_count: 32 },
    kind: "last_invocation",
  });
  assert.equal(foreign.model, "unknown");
  assert.equal(foreign.code, "model_tail_unavailable");
  assert.equal(foreign.latest_step_at, "2026-12-05T03:30:00.000Z");
});

test("buildConsumptionActivity: 精准识破 7fcfb7f2 内网假绿灯、区分运行中真忙、捕获 704fc220 标 done 零回复", () => {
  const nowMs = Date.parse("2026-12-05T03:31:00.000Z");

  // 1) 7fcfb7f2 同型：内网通 host_online=true 但对端 LLM 卡死 29 分钟未消费
  const stalled = buildConsumptionActivity({
    scope: "conversation",
    nowMs,
    status: {
      host_online: true,
      conversation_exists: true,
      conversation_running: false,
      model_observation: {
        last_invocation: {
          model: "MODEL_PLACEHOLDER_M535",
          step_completed_at: "2026-12-05T01:08:00.000Z",
          observation_freshness: "cached_last_known",
        },
      },
    },
    summary: {
      pending_reply_required_count: 1,
      stalled_reply_required_count: 1,
      done_without_reply_count: 0,
      unprocessed_accepted_count: 1,
      oldest_unanswered_age_ms: 29 * 60 * 1000,
      last_ack_at: "2026-12-05T01:05:00.000Z",
      last_reply_at: "2026-12-05T01:04:00.000Z",
    },
  });
  assert.equal(stalled.health_hint, "possible_stall");
  assert.equal(stalled.model_observation_freshness, "cached_last_known");
  assert.equal(stalled.oldest_unanswered_age_ms, 29 * 60 * 1000);
  assert.match(stalled.hint_reason, /滞留超阈值/);

  // 2) 对方真正在跑长活且 2 分钟前刚推进模型 → busy 而非 possible_stall
  const busy = buildConsumptionActivity({
    scope: "conversation",
    nowMs,
    status: {
      host_online: true,
      conversation_exists: true,
      conversation_running: true,
      model_observation: {
        last_invocation: {
          model: "MODEL_PLACEHOLDER_M535",
          step_completed_at: "2026-12-05T03:29:00.000Z",
          observation_freshness: "live_tail",
        },
      },
    },
    summary: {
      pending_reply_required_count: 1,
      stalled_reply_required_count: 1,
      done_without_reply_count: 0,
      unprocessed_accepted_count: 0,
      oldest_unanswered_age_ms: 12 * 60 * 1000,
      last_ack_at: "2026-12-05T03:20:00.000Z",
      last_reply_at: null,
    },
  });
  assert.equal(busy.health_hint, "busy");

  // 3) 704fc220 同型：标 done 却无 in_reply_to 回信
  const doneNoReply = buildConsumptionActivity({
    scope: "conversation",
    nowMs,
    status: { host_online: true, conversation_exists: true, conversation_running: false },
    summary: {
      pending_reply_required_count: 1,
      stalled_reply_required_count: 0,
      done_without_reply_count: 1,
      unprocessed_accepted_count: 0,
      oldest_unanswered_age_ms: 60 * 60 * 1000,
    },
  });
  assert.equal(doneNoReply.health_hint, "done_without_reply");

  // 4) 正常无积压 → healthy
  const healthy = buildConsumptionActivity({
    scope: "conversation",
    nowMs,
    status: { host_online: true, conversation_exists: true, conversation_running: false },
    summary: { pending_reply_required_count: 0, stalled_reply_required_count: 0, done_without_reply_count: 0, unprocessed_accepted_count: 0, oldest_unanswered_age_ms: null },
  });
  assert.equal(healthy.health_hint, "healthy");

  // 5) 宿主离线 → unknown
  const offline = buildConsumptionActivity({
    scope: "host",
    nowMs,
    status: { host_online: false },
    summary: { stalled_reply_required_count: 2 },
  });
  assert.equal(offline.health_hint, "unknown");

  // 6) 反例：较新的非模型轨迹更新(latest_step_at/trajectory_updated_at)绝不冒充 last_model_completed_at，也不把卡死误判成 busy
  const fakeFreshTrajectory = buildConsumptionActivity({
    scope: "conversation",
    nowMs,
    status: {
      host_online: true,
      conversation_exists: true,
      conversation_running: true,
      model_observation: {
        last_invocation: {
          model: "MODEL_PLACEHOLDER_M535",
          step_completed_at: "2026-12-05T02:50:00.000Z",
          latest_step_at: "2026-12-05T03:30:30.000Z",
          trajectory_updated_at: "2026-12-05T03:30:40.000Z",
          observation_freshness: "cached_last_known",
        },
      },
    },
    summary: {
      pending_reply_required_count: 1,
      stalled_reply_required_count: 1,
      done_without_reply_count: 0,
      unprocessed_accepted_count: 0,
      oldest_unanswered_age_ms: 20 * 60 * 1000,
      last_ack_at: "2026-12-05T02:45:00.000Z",
      last_reply_at: null,
    },
  });
  assert.equal(fakeFreshTrajectory.last_model_completed_at, "2026-12-05T02:50:00.000Z");
  assert.equal(fakeFreshTrajectory.health_hint, "possible_stall");
});

test("projectConsumptionActivity & compactConsumptionActivity: 严格白名单脱敏并防非法字段污染", () => {
  const projected = projectConsumptionActivity({
    scope: "conversation",
    health_hint: "possible_stall",
    window_minutes: 1440,
    stall_threshold_ms: 600000,
    last_model_completed_at: "2026-12-05T03:00:00.000Z",
    last_model_completed_age_ms: 120000,
    model_observation_freshness: "cached_last_known",
    last_ack_at: "2026-12-05T03:01:00.000Z",
    last_reply_at: null,
    pending_reply_required_count: 1,
    stalled_reply_required_count: 1,
    done_without_reply_count: 0,
    unprocessed_accepted_count: 1,
    oldest_unanswered_age_ms: 900000,
    hint_reason: "滞留 15 分钟\n恶意换行",
    leaked_message_id: "should-be-stripped",
    leaked_text: "secret",
  });
  assert.equal(projected.health_hint, "possible_stall");
  assert.equal(Object.hasOwn(projected, "leaked_message_id"), false);
  assert.equal(Object.hasOwn(projected, "leaked_text"), false);
  assert.equal(projected.hint_reason.includes("\n"), false);

  const minimal = compactConsumptionActivity(projected, true);
  assert.equal(minimal.health_hint, "possible_stall");
  assert.equal(Object.hasOwn(minimal, "hint_reason"), false);
  assert.equal(projectConsumptionActivity({ scope: "bad", health_hint: "healthy" }), undefined);
});

const failedAt = "2026-12-06T11:30:01.000Z";
const priorTermination = "EXECUTOR_TERMINATION_REASON_NO_TOOL_CALL";
const failureSample = {
  code: "plan_model_not_specified", occurred_at: failedAt, current: true, termination_reason: priorTermination,
};

test("执行失败投影只收固定字段，当前失败优先于健康或滞留，历史失败不覆盖新运行", () => {
  assert.deepEqual(projectExecutionFailure({
    ...failureSample, shortError: "PRIVATE_FIXTURE_ERROR", config: { auth: "PRIVATE_FIXTURE_CONFIG" },
  }), failureSample);
  assert.equal(projectExecutionFailure({ ...failureSample, code: "__proto__" }), undefined);
  assert.equal(projectExecutionFailure({ ...failureSample, current: "true" }), undefined);
  assert.deepEqual(projectExecutionFailure({
    ...failureSample, occurred_at: "PRIVATE_FIXTURE_DATE", termination_reason: "PRIVATE_FIXTURE_TERMINATION",
  }), { code: "plan_model_not_specified", current: true });
  const status = { host_online: true, conversation_exists: true, conversation_running: false, execution_failure: failureSample };
  const activity = buildConsumptionActivity({ status, summary: { stalled_reply_required_count: 1 } });
  assert.equal(activity.health_hint, "execution_failed");
  assert.match(activity.hint_reason, /未指定有效的规划模型/u);
  assert.equal(projectConsumptionActivity(activity).health_hint, "execution_failed");
  assert.equal(compactConsumptionActivity(activity, true).health_hint, "execution_failed");
  assert.equal(buildConsumptionActivity({ status: { ...status, conversation_running: true } }).health_hint, "healthy");
  assert.notEqual(buildConsumptionActivity({ status: { ...status, raw_status: "CASCADE_RUN_STATUS_RUNNING" } }).health_hint, "execution_failed");
  assert.notEqual(buildConsumptionActivity({ status: { ...status, conversation_running: "unknown" } }).health_hint, "execution_failed");
  assert.equal(buildConsumptionActivity({ status: { ...status, execution_failure: { ...failureSample, current: false } } }).health_hint, "healthy");
  assert.equal(buildConsumptionActivity({ scope: "host", status }).health_hint, "healthy");
  assert.equal(buildConsumptionActivity({ status: { ...status, host_online: false } }).health_hint, "unknown");
});

test("反重力状态在读不到模型时仍给错误步，旧终止原因不掩盖缺模错", async context => {
  let running = false;
  const descriptions = [];
  const candidateReader = createAntigravityStatusReader({
    async describeHost() { return { host_online: true, transport_ready: true }; },
    async describe(address) {
      return {
        cascade_id: address.conversation_id, trajectory_id: "fixture-trajectory",
        step_count: 38, status: running ? "RUNNING" : "IDLE",
        latest_executor_termination_reason: priorTermination,
      };
    },
    async describeModel(_address, { description, kind }) {
      descriptions.push({ description, kind });
      if (kind === "last_invocation") {
        return {
          model: "unknown", code: "model_tail_unavailable",
          execution_failure: { ...failureSample, shortError: "PRIVATE_FIXTURE_ERROR" },
        };
      }
      return { model: "unknown", execution_failure: { code: "executor_error", current: true } };
    },
  }, { configured_delivery_modes: { next_model_boundary: true, when_idle: true } });
  const provider = new HostStatusProvider({ localMachineId: "training", providers: { antigravity: candidateReader } });
  context.after(() => provider.close());
  const stopped = await provider.getStatus(target);
  assert.equal(descriptions[0].kind, "last_invocation");
  assert.equal(descriptions[0].description.status, "IDLE");
  assert.equal(descriptions[0].description.latest_executor_termination_reason, priorTermination);
  assert.equal(stopped.model_observation.last_invocation.model, "unknown");
  assert.deepEqual(stopped.execution_failure, failureSample);
  assert.doesNotMatch(JSON.stringify(stopped), /PRIVATE_FIXTURE_ERROR/u);
  assert.equal(buildConsumptionActivity({ status: stopped }).health_hint, "execution_failed");
  running = true;
  const resumed = await provider.getStatus({ ...target, conversation_id: "noncached-running-conversation" });
  assert.deepEqual(resumed.execution_failure, { ...failureSample, current: false });
  assert.equal(resumed.conversation_running, true);
  assert.notEqual(buildConsumptionActivity({ status: resumed }).health_hint, "execution_failed");
  const hostTarget = { machine_id: target.machine_id, host: target.host, surface: target.surface };
  assert.equal((await provider.getStatus(hostTarget)).execution_failure, undefined);
});

test("HostStatusProvider + RemoteCoreDispatcher: 跨机 status_reply 瘦身保留 step_completed_at/consumption_activity 且兼容旧版无该字段", async context => {
  const remoteActivity = buildConsumptionActivity({
    scope: "conversation",
    nowMs: Date.parse("2026-12-05T03:35:00.000Z"),
    status: {
      host_online: true,
      conversation_exists: true,
      conversation_running: false,
      model_observation: {
        last_invocation: {
          model: "MODEL_PLACEHOLDER_M535",
          step_completed_at: "2026-12-05T03:00:00.000Z",
          observation_freshness: "cached_last_known",
        },
      },
    },
    summary: {
      pending_reply_required_count: 1,
      stalled_reply_required_count: 1,
      done_without_reply_count: 0,
      unprocessed_accepted_count: 1,
      oldest_unanswered_age_ms: 29 * 60 * 1000,
    },
  });

  // 1) HostStatusProvider 跨机接收端透传新字段并兼容老版无该字段
  const providerWithActivity = new HostStatusProvider({
    localMachineId: "development",
    machineProviders: new Map([["training", new Map([["antigravity", {
      source: "remote_core_relay",
      cursorGeneration: 1,
      configured_delivery_modes: { next_model_boundary: true, when_idle: true },
      async getRemoteStatus(reqTarget) {
        return {
          target: reqTarget,
          host_online: true,
          conversation_exists: true,
          conversation_running: false,
          can_deliver: true,
          transport_ready: true,
          host_can_receive: true,
          configured_delivery_modes: { next_model_boundary: true, when_idle: true },
          delivery_modes: { next_model_boundary: true, when_idle: true },
          model_observation: {
            current_selection: { model: "unknown", source: "remote_core_relay", code: "model_observation_unavailable" },
            last_invocation: {
              model: "MODEL_PLACEHOLDER_M535",
              source: "antigravity_ls_model_usage",
              field: "steps.metadata.modelUsage.model",
              step_completed_at: "2026-12-05T03:00:00.000Z",
              observation_freshness: "cached_last_known",
            },
          },
          consumption_activity: { ...remoteActivity, leaked: "drop-me" },
        };
      },
    }]])]]),
  });
  context.after(() => providerWithActivity.close());

  const probed = await providerWithActivity.getStatus(target);
  assert.equal(probed.consumption_activity?.health_hint, "possible_stall");
  assert.equal(probed.consumption_activity?.stalled_reply_required_count, 1);
  assert.equal(Object.hasOwn(probed.consumption_activity, "leaked"), false);
  assert.equal(probed.model_observation.last_invocation.step_completed_at, "2026-12-05T03:00:00.000Z");
  assert.equal(probed.model_observation.last_invocation.observation_freshness, "cached_last_known");

  // 2) 老版本远端不返 consumption_activity 时不报错
  const legacyProvider = new HostStatusProvider({
    localMachineId: "development",
    machineProviders: new Map([["training", new Map([["antigravity", {
      source: "remote_core_relay",
      cursorGeneration: 1,
      configured_delivery_modes: { next_model_boundary: true, when_idle: true },
      async getRemoteStatus(reqTarget) {
        return {
          target: reqTarget,
          host_online: true,
          conversation_exists: true,
          conversation_running: false,
          can_deliver: true,
          transport_ready: true,
          host_can_receive: true,
          configured_delivery_modes: { next_model_boundary: true, when_idle: true },
          delivery_modes: { next_model_boundary: true, when_idle: true },
        };
      },
    }]])]]),
  });
  context.after(() => legacyProvider.close());
  const legacyStatus = await legacyProvider.getStatus(target);
  assert.equal(legacyStatus.host_online, true);
  assert.equal(Object.hasOwn(legacyStatus, "consumption_activity"), false);

  // 3) RemoteCoreDispatcher status_reply 瘦身档（模拟 1800 字符降级帧）仍保留 step_completed_at 与 consumption_activity
  const sentFrames = [];
  const dispatcher = new RemoteCoreDispatcher({
    localMachineId: "training",
    transport: {
      bundleEnabled: false,
      async sendFrame(req) { sentFrames.push(req); return { status: "sent", relay_id: req.relay_id ?? "rly_reply" }; },
      async pollInbound() { return []; },
    },
    policy: {
      defaults: { allow_message: false, allow_status: false, allow_directory: false, allow_snapshot: false, allow_file_bundle: false },
      peers: { development: { allow_message: true, allow_status: true, allow_directory: false, allow_snapshot: false, allow_file_bundle: false } },
    },
    localHandlers: {
      async queryLocalStatus() {
        return {
          target,
          observed_at: "2026-12-05T03:35:00.000Z",
          source: "antigravity_ls",
          host_online: true,
          conversation_exists: true,
          conversation_running: false,
          can_deliver: true,
          transport_ready: true,
          control_enabled: "unknown",
          control_ready: "unknown",
          host_can_receive: true,
          configured_delivery_modes: { next_model_boundary: true, when_idle: true },
          delivery_modes: { next_model_boundary: true, when_idle: true },
          raw_status: "CASCADE_RUN_STATUS_IDLE",
          reason: "x".repeat(400),
          model_observation: {
            current_selection: { model: "unknown", source: "antigravity_renderer_model_selection", code: "model_observation_unavailable", reason: "y".repeat(300) },
            last_invocation: {
              model: "MODEL_PLACEHOLDER_M535",
              source: "antigravity_ls_model_usage",
              field: "steps.metadata.modelUsage.model",
              provider: "API_PROVIDER_GOOGLE_GEMINI",
              conversation_id: target.conversation_id,
              trajectory_id: "traj-long-id-1234567890",
              catalog_label: "Gemini 4 Neon (XHigh)",
              catalog_model_id: "gemini-4-neon-xhigh",
              step_index: 2385,
              step_created_at: "2026-12-05T02:59:55.000Z",
              step_started_at: "2026-12-05T02:59:58.000Z",
              step_completed_at: "2026-12-05T03:00:00.000Z",
              observation_freshness: "cached_last_known",
              observed_at: "2026-12-05T03:35:00.000Z",
            },
          },
          consumption_activity: remoteActivity,
        };
      },
    },
  });
  context.after(() => dispatcher.close());

  const res = await dispatcher.handleInboundEvent({
    event_id: "ev-status-1",
    relay_key: "relay-dev-train",
    group_id: "group-test",
    route_generation: 1,
    source_machine: "development",
    sender_verified: true,
    frame: {
      relay_id: "rly_status_compact_test_001",
      op: "status_query",
      from_machine: "development",
      to_machine: "training",
      source: "antigravity/desktop/synthetic-dev-conv-0001",
      recipients: ["antigravity/desktop/synthetic-train-conv-0001"],
      body: "",
      meta: {
        hop_count: 1,
        request_id: "req_status_01",
        scope: "conversation",
        target,
      },
    },
  });
  assert.equal(res.status, "applied", JSON.stringify(res));
  assert.equal(sentFrames.length, 1);
  const replyBody = sentFrames[0].body ?? "";
  assert.ok(replyBody.length > 0 && replyBody.length <= 1500, `compacted status_reply body unexpectedly large: ${replyBody.length}`);
  const parsed = JSON.parse(replyBody);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.status.model_observation.last_invocation.step_completed_at, "2026-12-05T03:00:00.000Z");
  assert.equal(parsed.status.model_observation.last_invocation.observation_freshness, "cached_last_known");
  assert.equal(parsed.status.consumption_activity.health_hint, "possible_stall");
  assert.equal(parsed.status.consumption_activity.stalled_reply_required_count, 1);
});

test("跨机直发和 1800 字 CQ 降级都保住执行错误，旧端可读统计，新端恢复精准状态", async context => {
  const sent = [];
  let rawStatus = "IDLE";
  const dispatcher = new RemoteCoreDispatcher({
    localMachineId: "training",
    transport: {
      bundleEnabled: false,
      async sendFrame(frame) { sent.push(frame); return { status: "sent", relay_id: frame.relay_id }; },
      async pollInbound() { return []; },
    },
    policy: { defaults: { allow_status: false, allow_file_bundle: false }, peers: { development: { allow_status: true } } },
    localHandlers: {
      async queryLocalStatus({ target: requested }) {
        return {
          target: requested, source: "antigravity_ls", observed_at: failedAt, host_online: true,
          conversation_exists: true, conversation_running: false, can_deliver: true,
          raw_status: rawStatus,
          execution_failure: { ...failureSample, shortError: "PRIVATE_FIXTURE_WIRE_ERROR" },
          consumption_activity: { scope: "conversation", health_hint: "execution_failed", stalled_reply_required_count: 1 },
        };
      },
    },
  });
  context.after(() => dispatcher.close());
  const inspect = async (suffix, explicitFrame) => {
    const outcome = await dispatcher.handleInboundEvent({
      event_id: `ev-execution-${suffix}`, relay_key: "relay-dev-train", group_id: "group-test",
      route_generation: 1, source_machine: "development", sender_verified: true,
      frame: explicitFrame ?? {
        relay_id: `rly_status_execution_${suffix}`, op: "status_query", from_machine: "development", to_machine: "training",
        source: "antigravity/desktop/fixture-requester", recipients: [`antigravity/desktop/${target.conversation_id}`], body: "",
        meta: { hop_count: 1, request_id: `req-execution-${suffix}`, scope: "conversation", target },
      },
    });
    assert.equal(outcome.status, "applied", JSON.stringify(outcome));
    const frame = sent.at(-1);
    const { frameText } = encodeRelayFrame({
      ...frame, from_machine: "training", to_machine: frame.target_machine,
      relay_id: "rly_00000000-0000-0000-0000-000000000000",
    }, { maxFrameChars: 1800 });
    assert.ok(cqEncodedLength(frameText) <= 1800);
    const wire = JSON.parse(frame.body).status;
    assert.equal(wire.consumption_activity.health_hint, "unknown");
    assert.doesNotMatch(JSON.stringify(wire), /PRIVATE_FIXTURE_WIRE_ERROR/u);
    return wire;
  };
  const full = await inspect("full");
  assert.deepEqual(full.execution_failure, failureSample);
  assert.equal(full.consumption_activity.stalled_reply_required_count, 1);

  rawStatus = "unused oversized status ".repeat(100);
  const compact = await inspect("compact");
  const withoutTermination = { code: failureSample.code, current: true, occurred_at: failedAt };
  assert.deepEqual(compact.execution_failure, withoutTermination);
  assert.equal(compact.raw_status, undefined);

  const systemEndpoint = "core/system/dispatcher";
  const constrainedTarget = { ...target, conversation_id: "a".repeat(120) + "&".repeat(136) };
  const requestId = "req_00000000-0000-0000-0000-000000000000";
  const relayId = "rly_00000000-0000-0000-0000-000000000000";
  const constrainedQuery = {
    relay_id: relayId, op: "status_query", from_machine: "development", to_machine: "training",
    source: systemEndpoint, recipients: [systemEndpoint], body: "",
    meta: { request_id: requestId, scope: "conversation", target: constrainedTarget, hop_count: 1 },
  };
  assert.ok(encodeRelayFrame(constrainedQuery).cqLength <= 1800);
  assert.throws(() => encodeRelayFrame({
    relay_id: "rly_00000000-0000-0000-0000-000000000001", op: "status_reply",
    from_machine: "training", to_machine: "development", in_reply_to: relayId,
    source: systemEndpoint, recipients: [systemEndpoint],
    meta: { in_reply_to_request_id: requestId, ok: true, hop_count: 1, observed_at: failedAt },
    body: JSON.stringify({ ok: true, status: {
      target: constrainedTarget, observed_at: failedAt, source: "antigravity_ls", host_online: true,
      conversation_exists: true, conversation_running: false, can_deliver: true,
      consumption_activity: { scope: "conversation", health_hint: "unknown" },
      execution_failure: { code: failureSample.code, current: true },
    } }),
  }), error => error.code === "relay_frame_too_large" && error.details.cq_encoded_length > 1800);
  const tight = await inspect("constrained", constrainedQuery);
  assert.deepEqual(tight.target, constrainedTarget);
  assert.equal(tight.execution_failure.code, failureSample.code);
  assert.equal(tight.execution_failure.current, true);
  assert.equal(projectConsumptionActivity(tight.consumption_activity).health_hint, "unknown");

  let remoteStatus = compact;
  const provider = new HostStatusProvider({
    localMachineId: "development",
    machineProviders: new Map([["training", new Map([["antigravity", {
      async getRemoteStatus(requested) { return { ...remoteStatus, target: requested }; },
    }]])]]),
  });
  context.after(() => provider.close());
  const restored = await provider.getStatus(target);
  assert.deepEqual(restored.execution_failure, withoutTermination);
  assert.equal(restored.consumption_activity.health_hint, "execution_failed");
  assert.match(restored.consumption_activity.hint_reason, /未指定有效的规划模型/u);
  remoteStatus = { ...compact, conversation_running: "unknown", raw_status: "CASCADE_RUN_STATUS_RUNNING" };
  const running = await provider.getStatus({ ...target, conversation_id: "remote-conversation-now-running" });
  assert.deepEqual(running.execution_failure, { ...withoutTermination, current: false });
  assert.equal(running.consumption_activity.health_hint, "unknown");
});

test("R1双审坏反例1: MessageStore.summarizeConsumptionActivity 严格拦截1秒新pending、单向通知、60s宽限done与unknown宿主假绿灯", context => {
  const dir = mkdtempSync(join(tmpdir(), "comm-core-activity-store-"));
  const store = new MessageStore({ filePath: join(dir, "core.sqlite") });
  context.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const src = { machine_id: "development", host: "antigravity", surface: "desktop", conversation_id: "synthetic-src-1" };
  const dst = { machine_id: "development", host: "antigravity", surface: "desktop", conversation_id: "synthetic-dst-1" };
  const srcKey = identityKey(src);
  const dstKey = identityKey(dst);

  const insertMsg = ({ id, replyRequired, processing, createdAt, acceptedAt, doneAt = null, withReply = false }) => {
    store.insertMessage({
      message_id: id,
      source_key: srcKey,
      target_key: dstKey,
      dedupe_key: `dk-${id}`,
      payload_hash: "a".repeat(64),
      principal_id: "authorized-antigravity-host",
      created_at: createdAt,
      delivery_status: "accepted",
      processing,
      envelope: {
        caller: src,
        origin: { kind: "agent_message", channel: "antigravity", source_ref: src.conversation_id },
        target: dst,
        dedupe_key: `dk-${id}`,
        text: "ping",
        attachment_refs: [],
        delivery_policy: "next_model_boundary",
        reply_required: replyRequired,
        expires_at: "2026-12-06T00:00:00.000Z",
        in_reply_to: null,
        origin_receipt_binding: null,
      },
    });
    store.insertDelivery({
      delivery_id: `del-${id}`,
      message_id: id,
      target_key: dstKey,
      status: "accepted",
      attempt_count: 1,
      created_at: createdAt,
      updated_at: acceptedAt,
    });
    // 用确定时间戳写事件以精确测试边界
    store.appendEvent(id, "delivery", { status: "accepted" });
    if (doneAt) store.appendEvent(id, "processing", { processing: "done" });
    if (withReply) store.appendEvent(id, "reply", { message_id: `rep-${id}` });
  };

  const baseMs = Date.now();
  const oneSecAgo = new Date(baseMs - 1000).toISOString();
  const twentyMinAgo = new Date(baseMs - 20 * 60 * 1000).toISOString();

  // 1) 刚发 1 秒的必回消息 + 20 分钟前的单向知会(reply_required=false) + 已有回信但未 ack 的消息 -> 全部不能触发 possible_stall
  insertMsg({ id: "msg-fresh-1s", replyRequired: true, processing: "pending", createdAt: oneSecAgo, acceptedAt: oneSecAgo });
  insertMsg({ id: "msg-oneway-20m", replyRequired: false, processing: "pending", createdAt: twentyMinAgo, acceptedAt: twentyMinAgo });
  insertMsg({ id: "msg-replied-pending", replyRequired: true, processing: "pending", createdAt: twentyMinAgo, acceptedAt: twentyMinAgo, withReply: true });
  insertMsg({ id: "msg-done-grace", replyRequired: true, processing: "done", createdAt: twentyMinAgo, acceptedAt: twentyMinAgo, doneAt: oneSecAgo });

  const nowMs = Date.now() + 1000;
  const sumClean = store.summarizeConsumptionActivity({ targetKey: dstKey, nowMs, stallThresholdMs: 600_000, doneGraceMs: 60_000 });
  assert.equal(sumClean.unprocessed_accepted_count, 0);
  assert.equal(sumClean.stalled_reply_required_count, 0);
  assert.equal(sumClean.done_without_reply_count, 0);
  assert.equal(sumClean.pending_reply_required_count, 1);
  // 宽限期内的 20 分钟老 done 消息绝不能污染 oldest_unanswered_age_ms
  assert.ok(sumClean.oldest_unanswered_age_ms !== null && sumClean.oldest_unanswered_age_ms < 10_000);

  const actClean = buildConsumptionActivity({
    scope: "conversation",
    nowMs,
    status: { host_online: true, conversation_exists: true, conversation_running: false },
    summary: sumClean,
  });
  assert.equal(actClean.health_hint, "healthy");

  // 2) host_online === "unknown"（如 ls_timeout）即使有历史活动也绝不假报 healthy
  const actUnknownHost = buildConsumptionActivity({
    scope: "host",
    nowMs,
    status: { host_online: "unknown" },
    summary: { ...sumClean, last_ack_at: oneSecAgo, last_activity_at: oneSecAgo },
  });
  assert.equal(actUnknownHost.health_hint, "unknown");
});

test("R1双审坏反例2: 极限 1800 帧不双清时间戳（36字符UUID保留last_model_completed_at；超长ID平滑降级tiny不炸帧）", async context => {
  const sentFrames = [];
  const longConvId = "synthetic-uuid-0000-0000-000000000001";
  const longTarget = { machine_id: "training", host: "antigravity", surface: "desktop", conversation_id: longConvId };
  const activity = buildConsumptionActivity({
    scope: "conversation",
    nowMs: Date.parse("2026-12-05T03:35:00.000Z"),
    status: {
      host_online: true,
      conversation_exists: true,
      conversation_running: false,
      model_observation: {
        last_invocation: {
          model: "MODEL_PLACEHOLDER_M535",
          step_completed_at: "2026-12-05T03:00:00.000Z",
          observation_freshness: "cached_last_known",
        },
      },
    },
    summary: {
      pending_reply_required_count: 1,
      stalled_reply_required_count: 1,
      done_without_reply_count: 1,
      unprocessed_accepted_count: 1,
      oldest_unanswered_age_ms: 29 * 60 * 1000,
      last_ack_at: "2026-12-05T03:01:00.000Z",
    },
  });

  const dispatcher = new RemoteCoreDispatcher({
    localMachineId: "training",
    transport: {
      bundleEnabled: false,
      async sendFrame(req) { sentFrames.push(req); return { status: "sent", relay_id: "rly_limit" }; },
      async pollInbound() { return []; },
    },
    policy: {
      defaults: { allow_message: false, allow_status: false, allow_directory: false, allow_snapshot: false, allow_file_bundle: false },
      peers: { development: { allow_message: true, allow_status: true, allow_directory: false, allow_snapshot: false, allow_file_bundle: false } },
    },
    localHandlers: {
      async queryLocalStatus() {
        return {
          target: longTarget,
          observed_at: "2026-12-05T03:35:00.000Z",
          source: "antigravity_ls",
          host_online: true,
          conversation_exists: true,
          conversation_running: false,
          can_deliver: true,
          transport_ready: true,
          control_enabled: "unknown",
          control_ready: "unknown",
          host_can_receive: true,
          configured_delivery_modes: { next_model_boundary: true, when_idle: true },
          delivery_modes: { next_model_boundary: true, when_idle: true },
          raw_status: "CASCADE_RUN_STATUS_IDLE",
          code: "status_conversation_unknown",
          reason: "x".repeat(400),
          model_observation: {
            current_selection: { model: "MODEL_CURRENT_LONG_NAME_TEST", source: "antigravity_renderer_model_selection", field: "modelSelection.byConversation.model", catalog_model_id: "gemini-4-carbon-high" },
            last_invocation: {
              model: "MODEL_PLACEHOLDER_M535",
              source: "antigravity_ls_model_usage",
              field: "steps.metadata.modelUsage.model",
              catalog_model_id: "gemini-4-neon-xhigh",
              catalog_label: "Gemini 4 Neon (XHigh)",
              step_completed_at: "2026-12-05T03:00:00.000Z",
              observation_freshness: "cached_last_known",
            },
          },
          consumption_activity: activity,
        };
      },
    },
  });
  context.after(() => dispatcher.close());

  const res = await dispatcher.handleInboundEvent({
    event_id: "ev-limit-1",
    relay_key: "relay-dev-train",
    group_id: "group-test",
    route_generation: 1,
    source_machine: "development",
    sender_verified: true,
    frame: {
      relay_id: "rly_status_limit_001",
      op: "status_query",
      from_machine: "development",
      to_machine: "training",
      source: "antigravity/desktop/synthetic-dev-conv-0001",
      recipients: [`antigravity/desktop/${longConvId}`],
      body: "",
      meta: { hop_count: 1, request_id: "req_limit_01", scope: "conversation", target: longTarget },
    },
  });
  assert.equal(res.status, "applied", JSON.stringify(res));
  assert.equal(sentFrames.length, 1);
  const parsed = JSON.parse(sentFrames[0].body);
  assert.equal(parsed.ok, true);
  // 哪怕跌入最底层降级，consumption_activity 与模型时间戳绝不同时清零
  const hasModelTs = parsed.status.model_observation?.last_invocation?.step_completed_at === "2026-12-05T03:00:00.000Z"
    || parsed.status.consumption_activity?.last_model_completed_at === "2026-12-05T03:00:00.000Z";
  assert.equal(hasModelTs, true, `both timestamps lost: ${sentFrames[0].body}`);
  assert.equal(parsed.status.consumption_activity?.health_hint, "possible_stall");
});

test("R1双审坏反例3: 深尾 128 步超 350ms 时局部收敛并保留 cached_last_known 缓存", async context => {
  let phase = "seed";
  const instance = new AntigravityLsTransport({
    discover: () => assert.fail("no rediscover"),
    fetchImpl: async (_url, options) => {
      const payload = JSON.parse(options.body);
      if (phase === "seed") {
        return Response.json({
          steps: Array.from({ length: 32 }, (_u, i) => makeStep(payload.stepOffset + i, {
            withModel: i === 29,
            completedAt: i === 29 ? "2026-12-05T02:10:00.000Z" : null,
          })),
        });
      }
      if (payload.stepOffset === 368) {
        return Response.json({
          steps: Array.from({ length: 32 }, (_u, i) => makeStep(368 + i, { withModel: false, createdAt: "2026-12-05T03:40:00.000Z" })),
        });
      }
      // 模拟深尾 128 步卡慢超 350ms 子预算
      await new Promise((_resolve, reject) => {
        options.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      });
      return Response.json({ steps: [] });
    },
  });
  context.after(() => instance.close());
  instance.endpoints.set(target.conversation_id, { ...endpoint, trajectory_id: "traj-main", observed_at: Date.now() });

  await instance.describeModel(target, {
    description: { cascade_id: target.conversation_id, trajectory_id: "traj-main", step_count: 100 },
    kind: "last_invocation",
  });
  phase = "slow_deep";
  const res = await instance.describeModel(target, {
    description: { cascade_id: target.conversation_id, trajectory_id: "traj-main", step_count: 400, updated_at: "2026-12-05T03:40:01.000Z" },
    kind: "last_invocation",
  });
  assert.equal(res.model, "MODEL_PLACEHOLDER_M535");
  assert.equal(res.step_completed_at, "2026-12-05T02:10:00.000Z");
  assert.equal(res.observation_freshness, "cached_last_known");
  assert.equal(res.latest_step_at, "2026-12-05T03:40:00.000Z");
});

test("R1双审坏反例4: 跨机 core-relay-bridge 发送 reply_required=true 经 ingestRelayMessage 落盘并被远端 consumption_activity 捕获", async context => {
  const dir = mkdtempSync(join(tmpdir(), "comm-core-relay-req-"));
  const store = new MessageStore({ filePath: join(dir, "train.sqlite") });
  const devCaller = { machine_id: "development", host: "antigravity", surface: "desktop", conversation_id: "synthetic-dev-sender" };
  const trainTarget = { machine_id: "training", host: "antigravity", surface: "desktop", conversation_id: "synthetic-train-recv" };
  const core = new CommunicationCore({
    localMachineId: "training",
    store,
    targets: [{ ...trainTarget, binding_id: "b-train-1", binding_generation: 1, adapter_id: "ag-mock", capabilities: { next_model_boundary: true, when_idle: true } }],
    principals: [{ id: "authorized-train-host", identity: trainTarget, allowed_targets: [], origin_kinds: ["agent_message"] }],
    adapters: new Map([["ag-mock", {
      async deliver(input) {
        return { delivery_id: input.delivery.delivery_id, target_key: identityKey(input.target), outcome: "accepted", evidence: { kind: "transport" } };
      },
    }]]),
    statusProvider: new HostStatusProvider({
      localMachineId: "training",
      providers: {
        antigravity: {
          source: "antigravity_ls",
          configured_delivery_modes: { next_model_boundary: true, when_idle: true },
          async getHostStatus() { return { host_online: true, transport_ready: true }; },
          async describeConversation() { return { host_online: true, conversation_exists: true, status: "CASCADE_RUN_STATUS_IDLE" }; },
        },
      },
    }),
  });
  const relayCfg = prepareCoreRelay({
    transport: {
      bundleEnabled: false,
      async sendFrame() { return { status: "sent", relay_id: "rly_noop" }; },
      async poll() { return []; },
      async readEvents() { return []; },
    },
    peers: [{
      machine_id: "development",
      channel: "chan-train",
      sender_account: "10001",
      trust_source_identity: true,
      relay_key: "rk-1",
      group_id: "g-1",
      route_generation: 1,
      inbound_scopes: [{ host: "antigravity", surface: "desktop" }],
      outbound_scopes: [{ host: "antigravity", surface: "desktop" }],
      status_hosts: [{ host: "antigravity", surface: "desktop" }],
    }],
  }, "training");
  const bridge = attachCoreRelay(core, relayCfg, new Map(), { stateDir: dir });
  context.after(async () => {
    await bridge.close();
    await core.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  await core.start();
  const ingested = await core.ingestRelayMessage({
    frame: { relay_id: "rly_req_true_001" },
    relay_id: "rly_req_true_001",
    from_machine: "development",
    source: `antigravity/desktop/${devCaller.conversation_id}`,
    recipients: [`antigravity/desktop/${trainTarget.conversation_id}`],
    all_recipients: [],
    body: "请查证并回传",
    event: { relay_key: "rk-1", group_id: "g-1", route_generation: 1, source_machine: "development", sender_verified: true, sender_id: "10001" },
    meta: {
      request_id: "req_relay_true_1",
      delivery_policy: "next_model_boundary",
      expires_at: new Date(Date.now() + 3600_000).toISOString(),
      reply_required: true,
      origin_members: [{ endpoint: `antigravity/desktop/${trainTarget.conversation_id}`, message_id: "orig-dev-msg-1" }],
    },
    staged_files: [],
  });
  assert.equal(ingested.deliveries.length, 1);
  const localMsg = store.getMessage(ingested.deliveries[0].local_message_id);
  assert.equal(localMsg.envelope.reply_required, true);
  // 模拟 704fc220：远端直接标 done 却无回信
  core.ackProcessing({ principal_id: "authorized-train-host", identity: trainTarget }, { caller: trainTarget, message_id: localMsg.message_id, processing: "done" });
  // 跨过 60s 宽限期核查 consumption_activity
  const sum = store.summarizeConsumptionActivity({ targetKey: identityKey(trainTarget), nowMs: Date.now() + 120_000, doneGraceMs: 60_000 });
  assert.equal(sum.done_without_reply_count, 1);
  const act = buildConsumptionActivity({ scope: "conversation", nowMs: Date.now() + 120_000, status: { host_online: true, conversation_exists: true, conversation_running: false }, summary: sum });
  assert.equal(act.health_hint, "done_without_reply");
});


test("Plan 14 R1 真实 A→B 全链路端到端 + 旧端 5 档枚举兼容回归（AntigravityLsTransport → HostStatusProvider → RemoteCoreDispatcher → ReplyOverdueMonitor）", async context => {
  const { AntigravityLsTransport } = await import("../src/transports/antigravity-ls.mjs");
  const { createAntigravityStatusReader } = await import("../src/host-status.mjs");
  const { ReplyOverdueMonitor } = await import("../src/reply-overdue-monitor.mjs");

  const trainTarget = {
    machine_id: "training",
    host: "antigravity",
    surface: "desktop",
    conversation_id: "synthetic-target-e2e",
  };
  const devSender = {
    machine_id: "development",
    host: "antigravity",
    surface: "desktop",
    conversation_id: "synthetic-sender-e2e",
  };
  const errIso = "2026-12-06T10:41:46.018Z";

  // 1) 真实 AntigravityLsTransport 观测隐式配置丢失报错现场（含旧 NO_TOOL_CALL 终止原因与无 modelUsage）
  const lsTransport = new AntigravityLsTransport({
    discover: async () => [{ pid: 40001, csrf: "csrf-e2e", ports: [54321] }],
    fetchImpl: async url => {
      const method = url.split("/").at(-1);
      if (method === "GetAllCascadeTrajectories") {
        return Response.json({
          trajectorySummaries: {
            [trainTarget.conversation_id]: {
              trajectoryId: "traj-e2e-1",
              status: "CASCADE_RUN_STATUS_IDLE",
              stepCount: 2,
              lastModifiedTime: errIso,
              latestExecutorTerminationReason: "EXECUTOR_TERMINATION_REASON_NO_TOOL_CALL",
              trajectoryMetadata: { rootConversationId: trainTarget.conversation_id },
            },
          },
        });
      }
      if (method === "GetCascadeTrajectorySteps") {
        return Response.json({
          steps: [
            {
              type: "CORTEX_STEP_TYPE_USER_INPUT",
              status: "CORTEX_STEP_STATUS_DONE",
              metadata: {
                createdAt: "2026-12-06T10:41:46.000Z",
                sourceTrajectoryStepInfo: { stepIndex: 0, cascadeId: trainTarget.conversation_id, trajectoryId: "traj-e2e-1" },
              },
              userInput: { items: [{ text: "巡查消息" }] },
            },
            {
              type: "CORTEX_STEP_TYPE_ERROR_MESSAGE",
              status: "CORTEX_STEP_STATUS_DONE",
              metadata: {
                createdAt: errIso,
                sourceTrajectoryStepInfo: { stepIndex: 1, cascadeId: trainTarget.conversation_id, trajectoryId: "traj-e2e-1" },
              },
              errorMessage: {
                error: {
                  shortError: "failed to construct executor: plan model not specified; you must specify a valid model",
                  fullError: "SECRET_STACK_TRACE_MUST_NEVER_LEAK C:\\Users\\Private",
                },
              },
            },
          ],
        });
      }
      throw new Error(`unexpected ${method}`);
    },
  });
  context.after(() => lsTransport.close());

  const trainStatusProvider = new HostStatusProvider({
    localMachineId: "training",
    providers: {
      antigravity: createAntigravityStatusReader(lsTransport, {
        configured_delivery_modes: { next_model_boundary: true, when_idle: true },
      }),
    },
  });
  context.after(() => trainStatusProvider.close());

  // 2) 真实训练机侧状态 + 消费活跃度构建
  const localTrainStatus = await trainStatusProvider.getStatus(trainTarget);
  assert.equal(localTrainStatus.conversation_exists, true);
  assert.equal(localTrainStatus.conversation_running, false);
  assert.equal(localTrainStatus.model_observation.last_invocation.model, "unknown");
  assert.deepEqual(localTrainStatus.execution_failure, {
    code: "plan_model_not_specified",
    occurred_at: errIso,
    current: true,
    termination_reason: "EXECUTOR_TERMINATION_REASON_NO_TOOL_CALL",
  });
  assert.doesNotMatch(JSON.stringify(localTrainStatus), /SECRET_STACK_TRACE|Users\\Private|shortError/u);
  const trainActivity = buildConsumptionActivity({
    scope: "conversation",
    nowMs: Date.parse("2026-12-06T10:52:00.000Z"),
    status: localTrainStatus,
    summary: { pending_reply_required_count: 1, stalled_reply_required_count: 1, unprocessed_accepted_count: 1, oldest_unanswered_age_ms: 614_000 },
  });
  assert.equal(trainActivity.health_hint, "execution_failed");

  // 3) 经真实 RemoteCoreDispatcher 编码 1800 字安全跨机帧
  const sentFrames = [];
  const trainDispatcher = new RemoteCoreDispatcher({
    localMachineId: "training",
    transport: {
      bundleEnabled: false,
      async sendFrame(frame) { sentFrames.push(frame); return { status: "sent", relay_id: frame.relay_id }; },
      async pollInbound() { return []; },
    },
    policy: { defaults: { allow_status: false, allow_file_bundle: false }, peers: { development: { allow_status: true } } },
    localHandlers: {
      async queryLocalStatus() {
        return { ...localTrainStatus, consumption_activity: trainActivity };
      },
    },
  });
  context.after(() => trainDispatcher.close());

  const dispatched = await trainDispatcher.handleInboundEvent({
    event_id: "ev-e2e-plan14",
    relay_key: "rk-e2e",
    group_id: "g-e2e",
    route_generation: 1,
    source_machine: "development",
    sender_verified: true,
    frame: {
      relay_id: "rly_e2e_plan14_001",
      op: "status_query",
      from_machine: "development",
      to_machine: "training",
      source: `antigravity/desktop/${devSender.conversation_id}`,
      recipients: [`antigravity/desktop/${trainTarget.conversation_id}`],
      body: "",
      meta: { hop_count: 1, request_id: "req_e2e_plan14", scope: "conversation", target: trainTarget },
    },
  });
  assert.equal(dispatched.status, "applied");
  assert.equal(sentFrames.length, 1);
  const wireStatus = JSON.parse(sentFrames[0].body).status;

  // 4a) 验证未升级旧端（严格 5 档 HEALTH_HINTS 白名单）绝不丢弃 consumption_activity
  const LEGACY_5_HINTS = new Set(["healthy", "busy", "possible_stall", "done_without_reply", "unknown"]);
  assert.equal(LEGACY_5_HINTS.has(wireStatus.consumption_activity.health_hint), true);
  assert.equal(wireStatus.consumption_activity.stalled_reply_required_count, 1);

  // 4b) 新开发机 HostStatusProvider 接收后完整还原 execution_failure 与 execution_failed
  const devStatusProvider = new HostStatusProvider({
    localMachineId: "development",
    machineProviders: new Map([["training", new Map([["antigravity", {
      source: "remote_core_relay",
      cursorGeneration: 1,
      configured_delivery_modes: { next_model_boundary: true, when_idle: true },
      async getRemoteStatus() { return wireStatus; },
    }]])]]),
  });
  context.after(() => devStatusProvider.close());
  const remoteView = await devStatusProvider.getStatus(trainTarget);
  assert.equal(remoteView.execution_failure?.code, "plan_model_not_specified");
  assert.equal(remoteView.execution_failure?.current, true);
  assert.equal(remoteView.consumption_activity?.health_hint, "execution_failed");

  // 5) 送入真实 ReplyOverdueMonitor，验证跨机逾期告警精准识别未指定规划模型并拒绝跨机乱归因
  const dir = mkdtempSync(join(tmpdir(), "plan14-e2e-overdue-"));
  const store = new MessageStore({ filePath: join(dir, "dev.sqlite") });
  context.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const acceptedMs = Date.parse("2026-12-06T10:41:45.000Z");
  const nowMs = Date.parse("2026-12-06T10:53:00.000Z");
  const overdueStore = store.openReplyOverdueStore();
  overdueStore.ensureEnabledSinceAt(new Date(acceptedMs - 60_000).toISOString());
  const sourceKey = identityKey(devSender);
  const targetKey = identityKey(trainTarget);
  store.insertMessage({
    message_id: "msg-e2e-plan14-1",
    source_key: sourceKey,
    target_key: targetKey,
    created_at: new Date(acceptedMs - 500).toISOString(),
    dedupe_key: "dk-e2e-plan14-1",
    payload_hash: "fixture-e2e",
    principal_id: "p-dev",
    processing: "pending",
    envelope: {
      caller: devSender,
      target: trainTarget,
      origin: { kind: "agent_message" },
      text: "请查巡查",
      reply_required: true,
    },
    delivery_status: "accepted",
  });
  store.insertDelivery({
    delivery_id: "del-e2e-plan14-1",
    message_id: "msg-e2e-plan14-1",
    target_key: targetKey,
    status: "accepted",
    created_at: new Date(acceptedMs - 500).toISOString(),
    updated_at: new Date(acceptedMs).toISOString(),
  });
  const notices = [];
  const monitor = new ReplyOverdueMonitor({
    store,
    overdueStore,
    localMachineId: "development",
    now: () => nowMs,
    inspectTargetStatus: async reqTarget => devStatusProvider.getStatus(reqTarget),
    deliverNotice: async payload => { notices.push(payload); return { prepared: true, message_id: "notice-e2e-1" }; },
  });
  const scanned = await monitor.scanOnce();
  assert.equal(scanned.alerted, 1);
  assert.equal(notices.length, 1);
  assert.match(notices[0].text, /未指定有效的规划模型/u);
  assert.match(notices[0].text, /跨机状态不能确认与这封原信的关系/u);
  assert.doesNotMatch(notices[0].text, /SECRET_STACK_TRACE|shortError/u);
});
