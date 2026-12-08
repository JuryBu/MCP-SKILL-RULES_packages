import test from "node:test";
import assert from "node:assert/strict";
import {
  AntigravityLsTransport,
  classifyAntigravityErrorStep,
  compactAntigravitySteps,
  evaluateAntigravityExecutionFailure,
  extractCascadeConfigFromGeneratorMetadata,
} from "../src/transports/antigravity-ls.mjs";

const target = { conversation_id: "test-cascade" };
const summary = { trajectorySummaries: { "test-cascade": { trajectoryId: "test-trajectory", status: "CASCADE_RUN_STATUS_IDLE", stepCount: 2, summary: "测试", trajectoryMetadata: { rootConversationId: "test-cascade" } } } };
const candidate = { pid: 123, ports: [12345], csrf: "private-test-sentinel" };

function setup(fetchImpl, options = {}) {
  return new AntigravityLsTransport({ discover: async () => [candidate], fetchImpl, ...options });
}

test("LS发现仅接受准确root绑定并正确解码中文", async () => {
  const calls = [];
  const transport = setup(async (url, options) => { calls.push({ url, options }); return Response.json(summary); });
  const description = await transport.describe(target);
  assert.equal(description.cascade_id, "test-cascade");
  assert.equal(description.trajectory_id, "test-trajectory");
  assert.equal(description.title, "测试");
  assert.equal(calls[0].url, "http://127.0.0.1:12345/exa.language_server_pb.LanguageServerService/GetAllCascadeTrajectories");
  assert.equal(calls[0].options.headers["x-codeium-csrf-token"], candidate.csrf);
  assert.equal(calls[0].options.redirect, "error");
  assert.equal(JSON.stringify(description).includes(candidate.csrf), false);
  await transport.close();
});

function storedSteps() {
  return { steps: [0, 1].map(stepIndex => ({
    type: "CORTEX_STEP_TYPE_USER_INPUT", status: "CORTEX_STEP_STATUS_DONE",
    userInput: { items: [{ text: "已保存的目标对话" }] },
    metadata: { sourceTrajectoryStepInfo: { stepIndex, cascadeId: target.conversation_id, trajectoryId: "stored-trajectory" } },
  })) };
}

test("未加载目标可由只读保存轨迹核身份，不创建对话或覆盖模型", async () => {
  const calls = [];
  const transport = setup(async (url, options) => {
    calls.push({ method: url.split("/").at(-1), input: JSON.parse(options.body) });
    return Response.json(url.endsWith("GetAllCascadeTrajectories") ? {} : storedSteps());
  });
  const description = await transport.describe(target);
  assert.equal(description.cascade_id, target.conversation_id);
  assert.equal(description.trajectory_id, "stored-trajectory");
  assert.equal(description.status, "CASCADE_RUN_STATUS_NOT_LOADED");
  assert.equal(description.identity_source, "persisted_trajectory_steps");
  assert.equal(description.step_count, 2);
  assert.deepEqual(calls, [{ method: "GetAllCascadeTrajectories", input: {} }, { method: "GetCascadeTrajectorySteps", input: { cascadeId: target.conversation_id, stepOffset: 0 } }]);
});

test("保存轨迹缺失、身份混杂或步骤不连续时仍保持目标不可达", async () => {
  const fixtures = [ {}, { steps: [] }, storedSteps(), storedSteps(), storedSteps() ];
  fixtures[2].steps[1].metadata.sourceTrajectoryStepInfo.cascadeId = "other-root";
  fixtures[3].steps[1].metadata.sourceTrajectoryStepInfo.trajectoryId = "other-trajectory";
  fixtures[4].steps[1].metadata.sourceTrajectoryStepInfo.stepIndex = 3;
  for (const fixture of fixtures) {
    const transport = setup(async url => Response.json(url.endsWith("GetAllCascadeTrajectories") ? {} : fixture));
    await assert.rejects(transport.describe(target), { code: "ls_target_unavailable" });
  }
});

test("目标标题相同但root不符时不接受", async () => {
  const changed = structuredClone(summary);
  changed.trajectorySummaries["test-cascade"].trajectoryMetadata.rootConversationId = "other";
  const transport = setup(async () => Response.json(changed));
  await assert.rejects(transport.describe(target), { code: "ls_target_unavailable" });
});

test("多个实际端点同时含目标时拒绝猜测", async () => {
  const transport = new AntigravityLsTransport({ discover: async () => [{ ...candidate, ports: [12345, 12346] }], fetchImpl: async () => Response.json(summary) });
  await assert.rejects(transport.describe(target), { code: "ls_target_ambiguous" });
});

test("发送前重新核目标，禁止其它方法和跨目标载荷", async () => {
  const calls = [];
  const transport = setup(async (url, options) => { calls.push({ url, body: JSON.parse(options.body) }); return Response.json(url.endsWith("GetAllCascadeTrajectories") ? summary : {}); });
  await assert.rejects(transport.call("SendAgentMessage", {}, { target }), { code: "ls_target_mismatch" });
  await assert.rejects(transport.call("SendUserCascadeMessage", { cascadeId: "other" }, { target }), { code: "ls_target_mismatch" });
  assert.equal(calls.length, 0);
  const payload = { cascadeId: target.conversation_id, items: [{ text: "正文" }], clientMessageId: "original-request" };
  assert.deepEqual(await transport.call("SendUserCascadeMessage", payload, { target }), {});
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1].body, payload);
});

test("submission tracking reports only the mutation and aborts before a delayed resolution can send", async () => {
  let reported = 0;
  let writes = 0;
  const controller = new AbortController();
  const transport = setup(async url => {
    if (url.endsWith("GetAllCascadeTrajectories")) return Response.json(summary);
    assert.equal(reported, 1);
    writes += 1;
    return Response.json({});
  });
  assert.equal(transport.submissionTracking, true);
  await transport.describe(target);
  assert.equal(reported, 0);
  await transport.call("SendUserCascadeMessage", { cascadeId: target.conversation_id }, { target, onRequestStarted() { reported += 1; } });
  assert.equal(writes, 1);
  transport.resolve = async () => { controller.abort(); return { endpoint: candidate }; };
  await assert.rejects(transport.call("SendUserCascadeMessage", { cascadeId: target.conversation_id }, { target, signal: controller.signal, onRequestStarted() { reported += 1; } }), error => error.requestSent === false);
  assert.equal(reported, 1);
  assert.equal(writes, 1);
  await transport.close();
});

test("步骤压缩排除thinking签名配置和凭据，只保留正文与原生身份", () => {
  const result = compactAntigravitySteps({ steps: [
    { type: "CORTEX_STEP_TYPE_USER_INPUT", status: "CORTEX_STEP_STATUS_DONE", userInput: { items: [{ text: "第一段" }, { text: "第二段" }], clientMessageId: "request-original", apiKey: candidate.csrf }, metadata: { sourceTrajectoryStepInfo: { stepIndex: 6, cascadeId: "test-cascade", trajectoryId: "test-trajectory" } } },
    { type: "CORTEX_STEP_TYPE_PLANNER_RESPONSE", status: "CORTEX_STEP_STATUS_DONE", plannerResponse: { response: "回复正文", messageId: "native-response", thinking: candidate.csrf, thinkingSignature: candidate.csrf }, secret: candidate.csrf },
  ] }, 6);
  assert.equal(result.steps[0].user_input.text, "第一段\n第二段");
  assert.equal(result.steps[0].user_input.client_message_id, "request-original");
  assert.equal(result.steps[1].index, 7);
  assert.equal(result.steps[1].assistant_response.text, "回复正文");
  assert.equal(JSON.stringify(result).includes(candidate.csrf), false);
  assert.equal(JSON.stringify(result).includes("thinking"), false);
});

test("真实步骤请求沿root并保留独立轨迹身份", async () => {
  const calls = [];
  const transport = setup(async (url, options) => { calls.push(JSON.parse(options.body)); return Response.json(url.endsWith("GetAllCascadeTrajectories") ? summary : { steps: [{ type: "CORTEX_STEP_TYPE_PLANNER_RESPONSE", status: "CORTEX_STEP_STATUS_DONE", plannerResponse: { response: "ok", messageId: "response-id" } }] }); });
  const result = await transport.readSteps(target, { stepOffset: 12 });
  assert.deepEqual(calls[1], { cascadeId: target.conversation_id, stepOffset: 12 });
  assert.equal(result.steps[0].index, 12);
});

test("带后续工具调用的 STOP_PATTERN 口播不能作为最终回信", () => {
  const base = { response: "synthetic visible text", stopReason: "STOP_REASON_STOP_PATTERN" };
  const result = compactAntigravitySteps({ steps: [
    { plannerResponse: { ...base, toolCalls: [{ function: "synthetic tool" }] } },
    { plannerResponse: { ...base, toolCalls: [] } },
    { plannerResponse: base },
    { plannerResponse: { ...base, toolCalls: {} } },
  ] });
  assert.deepEqual(result.steps.map(step => step.assistant_response.final), [false, true, true, false]);
  assert.equal(result.steps[0].assistant_response.has_tool_calls, true);
});

test("protobuf省略空repeated步骤时按真实空页处理，异常形状仍拒绝", () => {
  assert.deepEqual(compactAntigravitySteps({}, 30), { steps: [] });
  for (const body of [{ steps: null }, { steps: {} }, { error: "invalid" }, null]) {
    assert.throws(() => compactAntigravitySteps(body), { code: "ls_invalid_steps" });
  }
});

test("非JSON、超预算和HTTP错误均不回显外部诊断", async () => {
  for (const response of [new Response(candidate.csrf, { status: 500 }), new Response(candidate.csrf), new Response("x".repeat(1200))]) {
    const transport = setup(async () => response, { maxResponseBytes: 1024 });
    await assert.rejects(transport.request({ ...candidate, port: 12345 }, "GetAllCascadeTrajectories", {}), error => {
      assert.equal(error.message.includes(candidate.csrf), false);
      return true;
    });
  }
});

test("关闭后不再读取或发送", async () => {
  const transport = setup(async () => Response.json(summary));
  await transport.close();
  await assert.rejects(transport.request({ ...candidate, port: 12345 }, "GetAllCascadeTrajectories", {}), { code: "ls_method_rejected" });
});

test("第二次只读定位失败明确尚未发送，未知HTTP结果继续保持未知", async () => {
  const client = setup(async () => { throw new Error("read unavailable"); });
  await assert.rejects(client.call("SendUserCascadeMessage", { cascadeId: target.conversation_id }, { target }), error => error.requestSent === false);
  const uncertain = setup(async url => { if (url.endsWith("GetAllCascadeTrajectories")) return Response.json(summary); throw new Error("write result unavailable"); });
  await assert.rejects(uncertain.call("SendUserCascadeMessage", { cascadeId: target.conversation_id }, { target }), error => error.requestSent !== false);
});

test("错误步白名单分类与步骤压缩严格脱敏，零原始错误/堆栈/凭据泄漏", () => {
  const secretSentinel = "SECRET_PATH_TOKEN_98765";
  const ts = "2026-12-06T10:39:27.747Z";
  const cases = [
    {
      name: "plan_model_not_specified",
      shortError: `failed to construct executor: plan model not specified; you must specify a valid model (${secretSentinel})`,
      expected: "plan_model_not_specified",
    },
    {
      name: "policy_blocked",
      shortError: `A response attempt was blocked by content safety filters: sensitive words (${secretSentinel})`,
      expected: "policy_blocked",
    },
    {
      name: "api_error_eof",
      shortError: `API error (attempt 3): Post "https://example.invalid/streamGenerateContent": EOF (${secretSentinel})`,
      expected: "api_error",
    },
    {
      name: "api_error_400",
      shortError: `FAILED_PRECONDITION (code 400): User location is not supported (${secretSentinel})`,
      expected: "api_error",
    },
    {
      name: "executor_error_generic",
      shortError: `unexpected runtime panic (${secretSentinel})`,
      expected: "executor_error",
    },
  ];
  for (const tc of cases) {
    const rawStep = {
      type: "CORTEX_STEP_TYPE_ERROR_MESSAGE",
      status: "CORTEX_STEP_STATUS_DONE",
      metadata: { createdAt: ts, sourceTrajectoryStepInfo: { stepIndex: 10, cascadeId: "test-cascade", trajectoryId: "test-trajectory" } },
      errorMessage: {
        shouldShowUser: true,
        error: {
          errorCode: 2,
          userErrorMessage: "Agent execution terminated due to error.",
          shortError: tc.shortError,
          modelErrorMessage: tc.shortError,
          fullError: `stack: ${secretSentinel}`,
        },
      },
    };
    const classified = classifyAntigravityErrorStep(rawStep);
    assert.deepEqual(classified, { code: tc.expected, occurred_at: ts }, tc.name);
    const compacted = compactAntigravitySteps({ steps: [rawStep] }, 10);
    assert.deepEqual(compacted.steps[0].execution_error, { code: tc.expected, occurred_at: ts }, tc.name);
    assert.equal(JSON.stringify(compacted).includes(secretSentinel), false, `must not leak raw error in ${tc.name}`);
  }
});

test("describeModel 不依赖读到模型名即透出脱敏 execution_failure，旧报错绝不覆盖新进展或 RUNNING", async () => {
  const errAt = "2026-12-06T11:00:06.018Z";
  const errSteps = [
    {
      type: "CORTEX_STEP_TYPE_USER_INPUT",
      status: "CORTEX_STEP_STATUS_DONE",
      metadata: { createdAt: "2026-12-06T11:00:06.000Z", sourceTrajectoryStepInfo: { stepIndex: 0, cascadeId: "test-cascade", trajectoryId: "test-trajectory" } },
      userInput: { items: [{ text: "ping" }], clientMessageId: "d-1" },
    },
    {
      type: "CORTEX_STEP_TYPE_ERROR_MESSAGE",
      status: "CORTEX_STEP_STATUS_DONE",
      metadata: { createdAt: errAt, sourceTrajectoryStepInfo: { stepIndex: 1, cascadeId: "test-cascade", trajectoryId: "test-trajectory" } },
      errorMessage: { error: { shortError: "failed to construct executor: plan model not specified; you must specify a valid model", fullError: "RAW_SECRET_STACK" } },
    },
  ];

  // 1. 还原后台丢失隐式配置现场：摘要 terminationReason 仍是 NO_TOOL_CALL 且尾步无任何 modelUsage，仍须报 plan_model_not_specified + current:true
  const summaryWithNoToolCall = structuredClone(summary);
  summaryWithNoToolCall.trajectorySummaries["test-cascade"].latestExecutorTerminationReason = "EXECUTOR_TERMINATION_REASON_NO_TOOL_CALL";
  const transport = setup(async url => Response.json(url.endsWith("GetAllCascadeTrajectories") ? summaryWithNoToolCall : { steps: errSteps }));
  try {
    const desc = await transport.describe(target);
    assert.equal(desc.latest_executor_termination_reason, "EXECUTOR_TERMINATION_REASON_NO_TOOL_CALL");
    const obs = await transport.describeModel(target, { description: desc, kind: "last_invocation" });
    assert.equal(obs.model, "unknown");
    assert.equal(obs.code, "model_tail_unavailable");
    assert.deepEqual(obs.execution_failure, {
      code: "plan_model_not_specified",
      occurred_at: errAt,
      current: true,
      termination_reason: "EXECUTOR_TERMINATION_REASON_NO_TOOL_CALL",
    });
    assert.equal(JSON.stringify(obs).includes("RAW_SECRET_STACK"), false);
  } finally {
    await transport.close();
  }

  // 2. 错误步后已有新 PLANNER_RESPONSE 推进 -> current:false；或当前 RUNNING -> current:false
  const recoveredSteps = [
    ...errSteps,
    {
      type: "CORTEX_STEP_TYPE_PLANNER_RESPONSE",
      status: "CORTEX_STEP_STATUS_DONE",
      metadata: { completedAt: "2026-12-06T11:02:00.000Z", sourceTrajectoryStepInfo: { stepIndex: 2, cascadeId: "test-cascade", trajectoryId: "test-trajectory" } },
      plannerResponse: { response: "ok" },
    },
  ];
  assert.equal(evaluateAntigravityExecutionFailure({ steps: recoveredSteps, status: "CASCADE_RUN_STATUS_IDLE" }).current, false);
  assert.equal(evaluateAntigravityExecutionFailure({ steps: errSteps, status: "CASCADE_RUN_STATUS_RUNNING" }).current, false);

  // 3. 尾步无 ERROR_MESSAGE 但 terminationReason=ERROR 且非 RUNNING、尾步非正常回复 -> executor_error current:true
  const termOnly = evaluateAntigravityExecutionFailure({
    steps: [{ type: "CORTEX_STEP_TYPE_VIEW_FILE", status: "CORTEX_STEP_STATUS_ERROR", metadata: { createdAt: errAt } }],
    status: "CASCADE_RUN_STATUS_IDLE",
    terminationReason: "EXECUTOR_TERMINATION_REASON_ERROR",
  });
  assert.deepEqual(termOnly, {
    code: "executor_error",
    occurred_at: errAt,
    current: true,
    termination_reason: "EXECUTOR_TERMINATION_REASON_ERROR",
  });
});

test("recoverPlanModelIfNeeded 精确捕获紧邻 plan_model_not_specified 并原样回填同轨迹原配置（含长工具链锚点），绝不重发原正文", async () => {
  const validConfig = {
    plannerConfig: {
      declarativeMixinConfig: { tools: [{ name: "read_file", builtin: true }] },
      planModel: "MODEL_PLACEHOLDER_M528",
      useAiCredits: true,
    },
    executorConfig: { useCoreDirect: true },
    conversationHistoryConfig: {},
  };
  const stepList = [];
  // step 10: 远古历史 USER_INPUT 带 lastUserConfig（模拟 300 步长工具链之后）
  for (let i = 0; i < 320; i += 1) {
    stepList.push({
      type: i === 10 ? "CORTEX_STEP_TYPE_USER_INPUT" : "CORTEX_STEP_TYPE_VIEW_FILE",
      status: "CORTEX_STEP_STATUS_DONE",
      metadata: { sourceTrajectoryStepInfo: { stepIndex: i, cascadeId: "test-cascade", trajectoryId: "test-trajectory" } },
      ...(i === 10 ? { userInput: { items: [{ text: "历史消息" }], lastUserConfig: validConfig } } : {}),
    });
  }
  // step 320: 本次刚发送的 USER_INPUT；step 321: 紧邻 plan model not specified 报错步
  stepList.push({
    type: "CORTEX_STEP_TYPE_USER_INPUT",
    status: "CORTEX_STEP_STATUS_DONE",
    metadata: { sourceTrajectoryStepInfo: { stepIndex: 320, cascadeId: "test-cascade", trajectoryId: "test-trajectory" } },
    userInput: { items: [{ text: "ORIGINAL_BODY_MUST_NOT_REPEAT" }], clientMessageId: "del-320" },
  });
  stepList.push({
    type: "CORTEX_STEP_TYPE_ERROR_MESSAGE",
    status: "CORTEX_STEP_STATUS_DONE",
    metadata: { createdAt: "2026-12-06T11:00:06.018Z", sourceTrajectoryStepInfo: { stepIndex: 321, cascadeId: "test-cascade", trajectoryId: "test-trajectory" } },
    errorMessage: { error: { shortError: "failed to construct executor: plan model not specified; you must specify a valid model" } },
  });

  const sentPayloads = [];
  const longSummary = {
    trajectorySummaries: {
      "test-cascade": {
        trajectoryId: "test-trajectory",
        status: "CASCADE_RUN_STATUS_IDLE",
        stepCount: 320,
        lastUserInputStepIndex: 10,
        summary: "长工具链会话",
        trajectoryMetadata: { rootConversationId: "test-cascade" },
      },
    },
  };
  const transport = setup(async (url, options) => {
    const method = url.split("/").at(-1);
    const body = JSON.parse(options.body);
    if (method === "GetAllCascadeTrajectories") return Response.json(longSummary);
    if (method === "GetCascadeTrajectorySteps") {
      return Response.json({ steps: stepList.slice(body.stepOffset) });
    }
    if (method === "SendUserCascadeMessage") {
      sentPayloads.push(body);
      return Response.json({});
    }
    throw new Error(`unexpected ${method}`);
  }, { postSendCheckDelaysMs: [1, 1], modelRecoveryCooldownMs: 30_000 });

  try {
    const desc = await transport.describe(target);
    assert.equal(desc.last_user_input_step_index, 10);
    const outcome = await transport.recoverPlanModelIfNeeded(target, { deliveryId: "del-320", description: desc });
    assert.deepEqual(outcome, { recovered: true });
    assert.equal(sentPayloads.length, 1);
    assert.equal(sentPayloads[0].cascadeId, "test-cascade");
    assert.equal(sentPayloads[0].clientMessageId, "del-320:plan-model-recovery");
    assert.deepEqual(sentPayloads[0].cascadeConfig, validConfig);
    assert.equal(sentPayloads[0].items[0].text.includes("ORIGINAL_BODY_MUST_NOT_REPEAT"), false);

    // 冷却窗内再次命中同一轨迹绝不重复发第二条恢复唤醒
    const second = await transport.recoverPlanModelIfNeeded(target, { deliveryId: "del-320", description: desc });
    assert.deepEqual(second, { recovered: false, reason: "cooldown_active" });
    assert.equal(sentPayloads.length, 1);
  } finally {
    await transport.close();
  }
});

test("recoverPlanModelIfNeeded 安全反例：非缺模错、异轨迹配置、无效模型名、并发撞车与 RUNNING 态一律严控不乱发", async () => {
  const validConfig = { plannerConfig: { planModel: "MODEL_PLACEHOLDER_M528" }, executorConfig: { useCoreDirect: true } };

  // 1. policy_blocked / api_error 绝不触发恢复唤醒
  for (const errText of [
    "A response attempt was blocked by content safety filters",
    "API error (attempt 3): EOF",
  ]) {
    let sends = 0;
    const steps = [
      { type: "CORTEX_STEP_TYPE_USER_INPUT", metadata: { sourceTrajectoryStepInfo: { stepIndex: 0, cascadeId: "test-cascade", trajectoryId: "test-trajectory" } }, userInput: { lastUserConfig: validConfig } },
      { type: "CORTEX_STEP_TYPE_USER_INPUT", metadata: { sourceTrajectoryStepInfo: { stepIndex: 1, cascadeId: "test-cascade", trajectoryId: "test-trajectory" } }, userInput: { clientMessageId: "del-err" } },
      { type: "CORTEX_STEP_TYPE_ERROR_MESSAGE", metadata: { sourceTrajectoryStepInfo: { stepIndex: 2, cascadeId: "test-cascade", trajectoryId: "test-trajectory" } }, errorMessage: { error: { shortError: errText } } },
    ];
    const transport = setup(async (url, options) => {
      const m = url.split("/").at(-1);
      if (m === "GetAllCascadeTrajectories") return Response.json(summary);
      if (m === "GetCascadeTrajectorySteps") return Response.json({ steps: steps.slice(JSON.parse(options.body).stepOffset) });
      if (m === "GetCascadeTrajectoryGeneratorMetadata") return Response.json({});
      if (m === "SendUserCascadeMessage") sends += 1;
      return Response.json({});
    }, { postSendCheckDelaysMs: [1] });
    try {
      const desc = await transport.describe(target);
      const res = await transport.recoverPlanModelIfNeeded(target, { deliveryId: "del-err", description: desc });
      assert.equal(res.recovered, false);
      assert.equal(sends, 0);
    } finally {
      await transport.close();
    }
  }

  // 2. 异 trajectoryId 或非法/unknown planModel 配置绝不借用
  {
    let sends = 0;
    const badSteps = [
      { type: "CORTEX_STEP_TYPE_USER_INPUT", metadata: { sourceTrajectoryStepInfo: { stepIndex: 0, cascadeId: "test-cascade", trajectoryId: "foreign-trajectory" } }, userInput: { lastUserConfig: validConfig } },
      { type: "CORTEX_STEP_TYPE_USER_INPUT", metadata: { sourceTrajectoryStepInfo: { stepIndex: 1, cascadeId: "test-cascade", trajectoryId: "test-trajectory" } }, userInput: { lastUserConfig: { plannerConfig: { planModel: "unknown" } } } },
      { type: "CORTEX_STEP_TYPE_USER_INPUT", metadata: { sourceTrajectoryStepInfo: { stepIndex: 2, cascadeId: "test-cascade", trajectoryId: "test-trajectory" } }, userInput: { clientMessageId: "del-no-cfg" } },
      { type: "CORTEX_STEP_TYPE_ERROR_MESSAGE", metadata: { sourceTrajectoryStepInfo: { stepIndex: 3, cascadeId: "test-cascade", trajectoryId: "test-trajectory" } }, errorMessage: { error: { shortError: "plan model not specified" } } },
    ];
    const transport = setup(async (url, options) => {
      const m = url.split("/").at(-1);
      if (m === "GetAllCascadeTrajectories") return Response.json(summary);
      if (m === "GetCascadeTrajectorySteps") return Response.json({ steps: badSteps.slice(JSON.parse(options.body).stepOffset) });
      if (m === "GetCascadeTrajectoryGeneratorMetadata") return Response.json({});
      if (m === "SendUserCascadeMessage") sends += 1;
      return Response.json({});
    }, { postSendCheckDelaysMs: [1] });
    try {
      const desc = await transport.describe(target);
      const res = await transport.recoverPlanModelIfNeeded(target, { deliveryId: "del-no-cfg", description: desc });
      assert.deepEqual(res, { recovered: false, reason: "no_recoverable_config" });
      assert.equal(sends, 0);
    } finally {
      await transport.close();
    }
  }

  // 3. 并发两路同时撞 plan_model_not_specified 仅发 1 次恢复唤醒；RUNNING 态直接跳过
  {
    let sends = 0;
    const steps = [
      { type: "CORTEX_STEP_TYPE_USER_INPUT", metadata: { sourceTrajectoryStepInfo: { stepIndex: 0, cascadeId: "test-cascade", trajectoryId: "test-trajectory" } }, userInput: { userConfig: validConfig } },
      { type: "CORTEX_STEP_TYPE_USER_INPUT", metadata: { sourceTrajectoryStepInfo: { stepIndex: 1, cascadeId: "test-cascade", trajectoryId: "test-trajectory" } }, userInput: { clientMessageId: "del-race" } },
      { type: "CORTEX_STEP_TYPE_ERROR_MESSAGE", metadata: { sourceTrajectoryStepInfo: { stepIndex: 2, cascadeId: "test-cascade", trajectoryId: "test-trajectory" } }, errorMessage: { error: { shortError: "plan model not specified" } } },
    ];
    const transport = setup(async (url, options) => {
      const m = url.split("/").at(-1);
      if (m === "GetAllCascadeTrajectories") return Response.json(summary);
      if (m === "GetCascadeTrajectorySteps") return Response.json({ steps: steps.slice(JSON.parse(options.body).stepOffset) });
      sends += 1;
      await new Promise(r => setTimeout(r, 15));
      return Response.json({});
    }, { postSendCheckDelaysMs: [1], modelRecoveryCooldownMs: 30_000 });
    try {
      const desc = await transport.describe(target);
      const runningSkip = await transport.recoverPlanModelIfNeeded(target, {
        deliveryId: "del-race",
        description: { ...desc, status: "CASCADE_RUN_STATUS_RUNNING" },
      });
      assert.deepEqual(runningSkip, { recovered: false, reason: "target_running" });
      assert.equal(sends, 0);

      const [r1, r2] = await Promise.all([
        transport.recoverPlanModelIfNeeded(target, { deliveryId: "del-race", description: desc }),
        transport.recoverPlanModelIfNeeded(target, { deliveryId: "del-race", description: desc }),
      ]);
      assert.equal(sends, 1, "concurrent hits must deduplicate to a single recovery wake");
      assert.equal([r1.recovered, r2.recovered].filter(Boolean).length, 1);
    } finally {
      await transport.close();
    }
  }
});


test("R1对抗回归：真实无截断长尾 + 900KiB大步 + step 0 锚点 + 超限回退缓存 + 冷会话NOT_LOADED + 用户切模放弃", async () => {
  const validConfig = { plannerConfig: { planModel: "MODEL_PLACEHOLDER_M528" }, executorConfig: { useCoreDirect: true } };

  // 1. step 0 为唯一历史 USER_INPUT 且尾部紧跟 900 KiB 大工具输出（>768 KiB），仍可精确命中并恢复
  {
    const bigText = "X".repeat(900 * 1024);
    const steps = [
      {
        type: "CORTEX_STEP_TYPE_USER_INPUT",
        metadata: { sourceTrajectoryStepInfo: { stepIndex: 0, cascadeId: "test-cascade", trajectoryId: "test-trajectory" } },
        userInput: { items: [{ text: "首次输入" }], lastUserConfig: validConfig },
      },
      {
        type: "CORTEX_STEP_TYPE_GENERIC",
        metadata: { sourceTrajectoryStepInfo: { stepIndex: 1, cascadeId: "test-cascade", trajectoryId: "test-trajectory" } },
        generic: { output: bigText },
      },
      {
        type: "CORTEX_STEP_TYPE_USER_INPUT",
        metadata: { sourceTrajectoryStepInfo: { stepIndex: 2, cascadeId: "test-cascade", trajectoryId: "test-trajectory" } },
        userInput: { items: [{ text: "新来信" }], clientMessageId: "del-big" },
      },
      {
        type: "CORTEX_STEP_TYPE_ERROR_MESSAGE",
        metadata: { sourceTrajectoryStepInfo: { stepIndex: 3, cascadeId: "test-cascade", trajectoryId: "test-trajectory" } },
        errorMessage: { error: { shortError: "failed to construct executor: plan model not specified; you must specify a valid model" } },
      },
    ];
    const sent = [];
    const transport = setup(async (url, options) => {
      const m = url.split("/").at(-1);
      const body = JSON.parse(options.body);
      if (m === "GetAllCascadeTrajectories") {
        return Response.json({
          trajectorySummaries: {
            "test-cascade": {
              trajectoryId: "test-trajectory",
              status: "CASCADE_RUN_STATUS_IDLE",
              stepCount: 2,
              lastUserInputStepIndex: 0,
              trajectoryMetadata: { rootConversationId: "test-cascade" },
            },
          },
        });
      }
      if (m === "GetCascadeTrajectorySteps") return Response.json({ steps: steps.slice(body.stepOffset) });
      if (m === "SendUserCascadeMessage") {
        sent.push(body);
        return Response.json({});
      }
      throw new Error(m);
    }, { postSendCheckDelaysMs: [1] });
    try {
      const desc = await transport.describe(target);
      assert.equal(desc.last_user_input_step_index, 0);
      const outcome = await transport.recoverPlanModelIfNeeded(target, { deliveryId: "del-big", description: desc });
      assert.deepEqual(outcome, { recovered: true });
      assert.equal(sent.length, 1);
      assert.deepEqual(sent[0].cascadeConfig, validConfig);
    } finally {
      await transport.close();
    }
  }

  // 2. 冷会话 NOT_LOADED（persisted_trajectory_steps）自动填充 last_user_input_step_index 与配置缓存；
  // 即使后续前翻撞 ls_response_too_large 也能借同轨迹缓存安全恢复
  {
    const coldSteps = [
      {
        type: "CORTEX_STEP_TYPE_USER_INPUT",
        status: "CORTEX_STEP_STATUS_DONE",
        metadata: { sourceTrajectoryStepInfo: { stepIndex: 0, cascadeId: "test-cascade", trajectoryId: "test-trajectory" } },
        userInput: { items: [{ text: "冷会话首步" }], userConfig: validConfig },
      },
      {
        type: "CORTEX_STEP_TYPE_PLANNER_RESPONSE",
        status: "CORTEX_STEP_STATUS_DONE",
        metadata: { sourceTrajectoryStepInfo: { stepIndex: 1, cascadeId: "test-cascade", trajectoryId: "test-trajectory" } },
        plannerResponse: { response: "收到" },
      },
    ];
    let afterSend = false;
    const sent = [];
    const transport = setup(async (url, options) => {
      const m = url.split("/").at(-1);
      const body = JSON.parse(options.body);
      if (m === "GetAllCascadeTrajectories") return Response.json({ trajectorySummaries: {} });
      if (m === "GetCascadeTrajectorySteps") {
        if (!afterSend) return Response.json({ steps: coldSteps.slice(body.stepOffset) });
        if (body.stepOffset === 0) {
          // 模拟前翻到 step 0 撞超限
          return Response.json({ steps: [{ huge: "Y".repeat(6000) }] });
        }
        return Response.json({
          steps: [
            {
              type: "CORTEX_STEP_TYPE_USER_INPUT",
              metadata: { sourceTrajectoryStepInfo: { stepIndex: 2, cascadeId: "test-cascade", trajectoryId: "test-trajectory" } },
              userInput: { items: [{ text: "唤醒冷会话" }], clientMessageId: "del-cold" },
            },
            {
              type: "CORTEX_STEP_TYPE_ERROR_MESSAGE",
              metadata: { sourceTrajectoryStepInfo: { stepIndex: 3, cascadeId: "test-cascade", trajectoryId: "test-trajectory" } },
              errorMessage: { error: { shortError: "plan model not specified" } },
            },
          ],
        });
      }
      if (m === "SendUserCascadeMessage") {
        sent.push(body);
        return Response.json({});
      }
      throw new Error(m);
    }, { postSendCheckDelaysMs: [1], maxResponseBytes: 4096 });
    try {
      const desc = await transport.describe(target);
      assert.equal(desc.status, "CASCADE_RUN_STATUS_NOT_LOADED");
      assert.equal(desc.last_user_input_step_index, 0);
      afterSend = true;
      const outcome = await transport.recoverPlanModelIfNeeded(target, { deliveryId: "del-cold", description: desc });
      assert.deepEqual(outcome, { recovered: true });
      assert.equal(sent.length, 1);
      assert.deepEqual(sent[0].cascadeConfig, validConfig);
    } finally {
      await transport.close();
    }
  }

  // 3. 报错步之后用户刚手动切模继续（steps[userPos + 2] 有非错误步），必须放弃补发旧配置
  {
    let sends = 0;
    const steps = [
      { type: "CORTEX_STEP_TYPE_USER_INPUT", metadata: { sourceTrajectoryStepInfo: { stepIndex: 0, cascadeId: "test-cascade", trajectoryId: "test-trajectory" } }, userInput: { userConfig: validConfig } },
      { type: "CORTEX_STEP_TYPE_USER_INPUT", metadata: { sourceTrajectoryStepInfo: { stepIndex: 1, cascadeId: "test-cascade", trajectoryId: "test-trajectory" } }, userInput: { clientMessageId: "del-manual" } },
      { type: "CORTEX_STEP_TYPE_ERROR_MESSAGE", metadata: { sourceTrajectoryStepInfo: { stepIndex: 2, cascadeId: "test-cascade", trajectoryId: "test-trajectory" } }, errorMessage: { error: { shortError: "plan model not specified" } } },
      { type: "CORTEX_STEP_TYPE_USER_INPUT", metadata: { sourceTrajectoryStepInfo: { stepIndex: 3, cascadeId: "test-cascade", trajectoryId: "test-trajectory" } }, userInput: { items: [{ text: "我切了新模型继续" }] } },
    ];
    const transport = setup(async (url, options) => {
      const m = url.split("/").at(-1);
      if (m === "GetAllCascadeTrajectories") return Response.json(summary);
      if (m === "GetCascadeTrajectorySteps") return Response.json({ steps: steps.slice(JSON.parse(options.body).stepOffset) });
      if (m === "GetCascadeTrajectoryGeneratorMetadata") return Response.json({});
      if (m === "SendUserCascadeMessage") sends += 1;
      return Response.json({});
    }, { postSendCheckDelaysMs: [1] });
    try {
      const desc = await transport.describe(target);
      const res = await transport.recoverPlanModelIfNeeded(target, { deliveryId: "del-manual", description: desc });
      assert.deepEqual(res, { recovered: false, reason: "already_progressed" });
      assert.equal(sends, 0);
    } finally {
      await transport.close();
    }
  }

  // 4. MODEL_UNSPECIFIED / 超 64KiB 配置一律拦截；错误分类严守主字段优先、安全拦截优先与 gRPC 码大小写敏感
  {
    assert.equal(classifyAntigravityErrorStep({
      type: "CORTEX_STEP_TYPE_ERROR_MESSAGE",
      errorMessage: {
        error: {
          shortError: "blocked by content safety filter",
          fullError: "debug echo: plan model not specified",
        },
      },
    })?.code, "policy_blocked");
    assert.equal(classifyAntigravityErrorStep({
      type: "CORTEX_STEP_TYPE_ERROR_MESSAGE",
      errorMessage: { error: { shortError: "local internal error in executor setup" } },
    })?.code, "executor_error");
    assert.equal(classifyAntigravityErrorStep({
      type: "CORTEX_STEP_TYPE_ERROR_MESSAGE",
      errorMessage: { error: { shortError: "rpc status INTERNAL from upstream" } },
    })?.code, "api_error");

    const oversizeConfig = { plannerConfig: { planModel: "MODEL_PLACEHOLDER_M528" }, blob: "Z".repeat(70 * 1024) };
    let sends = 0;
    const steps = [
      { type: "CORTEX_STEP_TYPE_USER_INPUT", metadata: { sourceTrajectoryStepInfo: { stepIndex: 0, cascadeId: "test-cascade", trajectoryId: "test-trajectory" } }, userInput: { lastUserConfig: { plannerConfig: { planModel: "MODEL_UNSPECIFIED" } } } },
      { type: "CORTEX_STEP_TYPE_USER_INPUT", metadata: { sourceTrajectoryStepInfo: { stepIndex: 1, cascadeId: "test-cascade", trajectoryId: "test-trajectory" } }, userInput: { lastUserConfig: oversizeConfig } },
      { type: "CORTEX_STEP_TYPE_USER_INPUT", metadata: { sourceTrajectoryStepInfo: { stepIndex: 2, cascadeId: "test-cascade", trajectoryId: "test-trajectory" } }, userInput: { clientMessageId: "del-badcfg" } },
      { type: "CORTEX_STEP_TYPE_ERROR_MESSAGE", metadata: { sourceTrajectoryStepInfo: { stepIndex: 3, cascadeId: "test-cascade", trajectoryId: "test-trajectory" } }, errorMessage: { error: { shortError: "plan model not specified" } } },
    ];
    const transport = setup(async (url, options) => {
      const m = url.split("/").at(-1);
      if (m === "GetAllCascadeTrajectories") return Response.json(summary);
      if (m === "GetCascadeTrajectorySteps") return Response.json({ steps: steps.slice(JSON.parse(options.body).stepOffset) });
      if (m === "GetCascadeTrajectoryGeneratorMetadata") return Response.json({});
      if (m === "SendUserCascadeMessage") sends += 1;
      return Response.json({});
    }, { postSendCheckDelaysMs: [1] });
    try {
      const desc = await transport.describe(target);
      const res = await transport.recoverPlanModelIfNeeded(target, { deliveryId: "del-badcfg", description: desc });
      assert.deepEqual(res, { recovered: false, reason: "no_recoverable_config" });
      assert.equal(sends, 0);
    } finally {
      await transport.close();
    }
  }

  // 5. evaluateAntigravityExecutionFailure 坏反例：
  // (a) 报错步后仅跟裸 USER_INPUT / CHECKPOINT / EPHEMERAL_MESSAGE 不得洗白为 current: false
  const noFakeGreen = evaluateAntigravityExecutionFailure({
    status: "CASCADE_RUN_STATUS_IDLE",
    steps: [
      { type: "CORTEX_STEP_TYPE_ERROR_MESSAGE", metadata: { createdAt: "2026-12-06T11:00:00.000Z" }, errorMessage: { error: { shortError: "plan model not specified" } } },
      { type: "CORTEX_STEP_TYPE_CHECKPOINT" },
      { type: "CORTEX_STEP_TYPE_EPHEMERAL_MESSAGE" },
      { type: "CORTEX_STEP_TYPE_USER_INPUT", userInput: { items: [{ text: "又发一条仍未执行" }] } },
    ],
  });
  assert.equal(noFakeGreen?.code, "plan_model_not_specified");
  assert.equal(noFakeGreen?.current, true);

  // (b) 历史已恢复 ERROR_MESSAGE 后最新工具步以 EXECUTOR_TERMINATION_REASON_ERROR 失败，不被旧错截胡
  const newerTerminationError = evaluateAntigravityExecutionFailure({
    status: "CASCADE_RUN_STATUS_IDLE",
    terminationReason: "EXECUTOR_TERMINATION_REASON_ERROR",
    steps: [
      { type: "CORTEX_STEP_TYPE_ERROR_MESSAGE", metadata: { createdAt: "2026-12-06T10:00:00.000Z" }, errorMessage: { error: { shortError: "API error: EOF" } } },
      { type: "CORTEX_STEP_TYPE_PLANNER_RESPONSE", status: "CORTEX_STEP_STATUS_DONE", metadata: { completedAt: "2026-12-06T10:01:00.000Z" } },
      { type: "CORTEX_STEP_TYPE_MCP_TOOL", status: "CORTEX_STEP_STATUS_ERROR", metadata: { completedAt: "2026-12-06T11:05:00.000Z" } },
    ],
  });
  assert.equal(newerTerminationError?.code, "executor_error");
  assert.equal(newerTerminationError?.current, true);
  assert.equal(newerTerminationError?.occurred_at, "2026-12-06T11:05:00.000Z");

  // 6. describeModel 深尾 deep.mismatch 局部收敛，保留快路径 execution_failure 绝不丢块
  {
    let stepCalls = 0;
    const fastSteps = Array.from({ length: 32 }, (_u, idx) => ({
      type: idx === 31 ? "CORTEX_STEP_TYPE_ERROR_MESSAGE" : "CORTEX_STEP_TYPE_USER_INPUT",
      status: "CORTEX_STEP_STATUS_DONE",
      metadata: {
        createdAt: "2026-12-06T11:10:00.000Z",
        sourceTrajectoryStepInfo: { stepIndex: 68 + idx, cascadeId: "test-cascade", trajectoryId: "test-trajectory" },
      },
      ...(idx === 31 ? { errorMessage: { error: { shortError: "plan model not specified" } } } : { userInput: { items: [{ text: "x" }] } }),
    }));
    const transport = setup(async (url, options) => {
      const m = url.split("/").at(-1);
      if (m === "GetAllCascadeTrajectories") return Response.json(summary);
      if (m === "GetCascadeTrajectorySteps") {
        stepCalls += 1;
        if (stepCalls === 1) return Response.json({ steps: fastSteps });
        // 深尾回探模拟并发新增长步致 mismatch
        return Response.json({ steps: Array.from({ length: 130 }, () => ({})) });
      }
      throw new Error(m);
    });
    try {
      const desc = await transport.describe(target);
      const obs = await transport.describeModel(target, {
        description: { ...desc, step_count: 100 },
        kind: "last_invocation",
      });
      assert.equal(obs.code, "model_tail_unavailable");
      assert.equal(obs.execution_failure?.code, "plan_model_not_specified");
      assert.equal(obs.execution_failure?.current, true);
    } finally {
      await transport.close();
    }
  }
});

test("v17真机复现回归：无USER_INPUT裸ERROR_MESSAGE触发恢复 + generatorMetadataOffset有界二分兜底（含全部坏反例）", async () => {
  const sampleDeclarativeMixin = {
    promptSections: [{ builtinName: "identity" }],
    tools: [{ name: "read_file", builtin: true }],
    preInvocationHooks: [{ name: "message_delivery", builtin: true }],
    forceDisableFundamentalComponents: true,
  };
  const sampleGenMetaEntry = {
    stepIndices: [5145],
    chatModel: { model: "MODEL_PLACEHOLDER_M535", systemPrompt: "S".repeat(1200) },
    plannerConfig: {
      declarativeMixinConfig: sampleDeclarativeMixin,
      customizationDiscoveryConfig: {
        skills: { builtinSkillNames: ["antigravity_guide", "plugin"], exclude: ["permissioned-github"] },
        agents: { builtinAgentNames: ["self", "research"] },
        kindEnablement: { agent: true, mcp: true },
      },
      toolConfig: {
        runCommand: {
          maxCharsCommandStdout: 8192,
          autoCommandConfig: { autoExecutionPolicy: "CASCADE_COMMANDS_AUTO_EXECUTION_EAGER" },
        },
        code: { applyEdits: true },
      },
      planModel: "MODEL_PLACEHOLDER_M535",
      modelName: "gemini-4-neon-xhigh",
      maxOutputTokens: 262144,
      experiments: { values: { "enable-owl-slash-command": { boolValue: true } } },
      retryConfig: { apiRetry: { maxRetries: 8 } },
    },
  };

  // 1. 纯函数校验：投影精简结构与原生 userConfig 同构、零实验开关污染，坏反例一律拦截
  const projected = extractCascadeConfigFromGeneratorMetadata(sampleGenMetaEntry);
  assert.deepEqual(projected, {
    plannerConfig: {
      planModel: "MODEL_PLACEHOLDER_M535",
      declarativeMixinConfig: sampleDeclarativeMixin,
      customizationDiscoveryConfig: {
        skills: { builtinSkillNames: ["antigravity_guide", "plugin"] },
        agents: { builtinAgentNames: ["self", "research"] },
      },
      toolConfig: {
        runCommand: {
          autoCommandConfig: { autoExecutionPolicy: "CASCADE_COMMANDS_AUTO_EXECUTION_EAGER" },
        },
      },
    },
    executorConfig: { useCoreDirect: true },
    conversationHistoryConfig: {},
  });
  assert.equal(Object.hasOwn(projected.plannerConfig, "experiments"), false);
  assert.equal(Object.hasOwn(projected.plannerConfig, "retryConfig"), false);
  assert.equal(extractCascadeConfigFromGeneratorMetadata({
    ...sampleGenMetaEntry,
    chatModel: { model: "MODEL_GOOGLE_GEMINI_2_5_FLASH" },
  }), null);
  assert.equal(extractCascadeConfigFromGeneratorMetadata({
    plannerConfig: { planModel: "MODEL_UNSPECIFIED" },
  }), null);

  // 2. 完整端到端复现真实长对话：prevStepCount=5147 处无 USER_INPUT 直接写裸 ERROR_MESSAGE，
  //    且最近 256 步 USER_INPUT 全部缺失 userConfig/lastUserConfig，经 1376 条 generatorMetadata 有界二分精准救活
  {
    const totalGenMeta = 1376;
    const prevStepCount = 5147;
    const genMetaProbes = [];
    const sent = [];
    const makeGenItem = idx => {
      if (idx === totalGenMeta - 1) {
        return {
          stepIndices: [5145],
          chatModel: { model: "MODEL_GOOGLE_GEMINI_2_5_FLASH", systemPrompt: "A".repeat(400) },
          plannerConfig: { planModel: "MODEL_PLACEHOLDER_M535" },
        };
      }
      if (idx === totalGenMeta - 2) return sampleGenMetaEntry;
      return {
        stepIndices: [Math.min(5140, idx * 3)],
        chatModel: { model: "MODEL_PLACEHOLDER_M535", systemPrompt: "P".repeat(2200) },
        plannerConfig: { planModel: "MODEL_PLACEHOLDER_M535" },
      };
    };
    const transport = setup(async (url, options) => {
      const m = url.split("/").at(-1);
      const body = JSON.parse(options.body);
      if (m === "GetAllCascadeTrajectories") {
        return Response.json({
          trajectorySummaries: {
            "test-cascade": {
              trajectoryId: "test-trajectory",
              status: "CASCADE_RUN_STATUS_IDLE",
              stepCount: prevStepCount,
              lastUserInputStepIndex: 5055,
              trajectoryMetadata: { rootConversationId: "test-cascade" },
            },
          },
        });
      }
      if (m === "GetCascadeTrajectorySteps") {
        const off = body.stepOffset;
        if (off === prevStepCount) {
          return Response.json({
            steps: [{
              type: "CORTEX_STEP_TYPE_ERROR_MESSAGE",
              status: "CORTEX_STEP_STATUS_DONE",
              metadata: { sourceTrajectoryStepInfo: { stepIndex: prevStepCount, cascadeId: "test-cascade", trajectoryId: "test-trajectory" } },
              errorMessage: { error: { shortError: "failed to construct executor: plan model not specified; you must specify a valid model" } },
            }],
          });
        }
        return Response.json({
          steps: [{
            type: "CORTEX_STEP_TYPE_USER_INPUT",
            status: "CORTEX_STEP_STATUS_DONE",
            metadata: { sourceTrajectoryStepInfo: { stepIndex: Math.max(off, 5055), cascadeId: "test-cascade", trajectoryId: "test-trajectory" } },
            userInput: { items: [{ text: "无配置的历史来信" }], clientMessageId: "old-del" },
          }],
        });
      }
      if (m === "GetCascadeTrajectoryGeneratorMetadata") {
        const off = body.generatorMetadataOffset ?? 0;
        genMetaProbes.push(off);
        if (off >= totalGenMeta) return Response.json({});
        const count = totalGenMeta - off;
        const list = Array.from({ length: Math.min(count, 20) }, (_u, i) => makeGenItem(off + i));
        return Response.json({ generatorMetadata: list });
      }
      if (m === "SendUserCascadeMessage") {
        sent.push(body);
        return Response.json({});
      }
      throw new Error(`unexpected ${m}`);
    }, { postSendCheckDelaysMs: [1], maxResponseBytes: 16 * 1024 });

    try {
      const desc = await transport.describe(target);
      const outcome = await transport.recoverPlanModelIfNeeded(target, { deliveryId: "del-bare-5147", description: desc });
      assert.deepEqual(outcome, { recovered: true });
      assert.equal(sent.length, 1);
      assert.equal(sent[0].clientMessageId, "del-bare-5147:plan-model-recovery");
      assert.deepEqual(sent[0].cascadeConfig, projected);
      assert.ok(genMetaProbes.length >= 2 && genMetaProbes.length <= 16, `expected bounded binary search probes, got ${JSON.stringify(genMetaProbes)}`);
    } finally {
      await transport.close();
    }
  }

  // 3. 反例 A：发送前已有的旧裸报错（stepIndex = prevStepCount - 1）绝不误触发
  {
    let sends = 0;
    const prevStepCount = 10;
    const transport = setup(async (url, options) => {
      const m = url.split("/").at(-1);
      const body = JSON.parse(options.body);
      if (m === "GetAllCascadeTrajectories") {
        return Response.json({
          trajectorySummaries: {
            "test-cascade": {
              trajectoryId: "test-trajectory",
              status: "CASCADE_RUN_STATUS_IDLE",
              stepCount: prevStepCount,
              trajectoryMetadata: { rootConversationId: "test-cascade" },
            },
          },
        });
      }
      if (m === "GetCascadeTrajectorySteps") {
        if (body.stepOffset >= prevStepCount) return Response.json({ steps: [] });
        return Response.json({
          steps: [{
            type: "CORTEX_STEP_TYPE_ERROR_MESSAGE",
            status: "CORTEX_STEP_STATUS_DONE",
            metadata: { sourceTrajectoryStepInfo: { stepIndex: prevStepCount - 1, cascadeId: "test-cascade", trajectoryId: "test-trajectory" } },
            errorMessage: { error: { shortError: "plan model not specified" } },
          }],
        });
      }
      if (m === "SendUserCascadeMessage") sends += 1;
      return Response.json({});
    }, { postSendCheckDelaysMs: [1] });
    try {
      const desc = await transport.describe(target);
      const outcome = await transport.recoverPlanModelIfNeeded(target, { deliveryId: "del-old-bare", description: desc });
      assert.deepEqual(outcome, { recovered: false, reason: "no_plan_model_error" });
      assert.equal(sends, 0);
    } finally {
      await transport.close();
    }
  }

  // 4. 反例 B：裸报错后用户刚手动切模写入新非错误步（already_progressed）绝不覆盖；
  //    反例 C：裸报错为 api_error 绝不触发恢复
  for (const [label, stepsAtPrev, expectedReason] of [
    [
      "already_progressed",
      [
        {
          type: "CORTEX_STEP_TYPE_ERROR_MESSAGE",
          status: "CORTEX_STEP_STATUS_DONE",
          metadata: { sourceTrajectoryStepInfo: { stepIndex: 10, cascadeId: "test-cascade", trajectoryId: "test-trajectory" } },
          errorMessage: { error: { shortError: "plan model not specified" } },
        },
        {
          type: "CORTEX_STEP_TYPE_USER_INPUT",
          status: "CORTEX_STEP_STATUS_DONE",
          metadata: { sourceTrajectoryStepInfo: { stepIndex: 11, cascadeId: "test-cascade", trajectoryId: "test-trajectory" } },
          userInput: { items: [{ text: "用户切模继续" }] },
        },
      ],
      "already_progressed",
    ],
    [
      "bare_api_error",
      [
        {
          type: "CORTEX_STEP_TYPE_ERROR_MESSAGE",
          status: "CORTEX_STEP_STATUS_DONE",
          metadata: { sourceTrajectoryStepInfo: { stepIndex: 10, cascadeId: "test-cascade", trajectoryId: "test-trajectory" } },
          errorMessage: { error: { shortError: "API error (attempt 1): EOF" } },
        },
      ],
      "other_error:api_error",
    ],
  ]) {
    let sends = 0;
    const transport = setup(async (url, options) => {
      const m = url.split("/").at(-1);
      const body = JSON.parse(options.body);
      if (m === "GetAllCascadeTrajectories") {
        return Response.json({
          trajectorySummaries: {
            "test-cascade": {
              trajectoryId: "test-trajectory",
              status: "CASCADE_RUN_STATUS_IDLE",
              stepCount: 10,
              trajectoryMetadata: { rootConversationId: "test-cascade" },
            },
          },
        });
      }
      if (m === "GetCascadeTrajectorySteps") {
        return Response.json({ steps: body.stepOffset >= 10 ? stepsAtPrev : [] });
      }
      if (m === "SendUserCascadeMessage") sends += 1;
      return Response.json({});
    }, { postSendCheckDelaysMs: [1] });
    try {
      const desc = await transport.describe(target);
      const outcome = await transport.recoverPlanModelIfNeeded(target, { deliveryId: `del-${label}`, description: desc });
      assert.equal(outcome.recovered, false, label);
      assert.equal(outcome.reason, expectedReason, label);
      assert.equal(sends, 0, label);
    } finally {
      await transport.close();
    }
  }
});

test("v18进程发现TTL缓存与故障即时重探：高频轮询零重复discover，重启/退出/新窗口0延迟自愈，空结果不缓存", async () => {
  // 1. 高频 describe + readSteps + describeHost 在 TTL 内复用缓存只调 1 次 discover；TTL 到期才刷新
  {
    let clock = 1_000_000;
    let discoverCalls = 0;
    let currentCandidate = { pid: 1001, ports: [15001], csrf: "csrf-v1" };
    const transport = new AntigravityLsTransport({
      now: () => clock,
      discoveryCacheTtlMs: 300_000,
      discover: async () => {
        discoverCalls += 1;
        return [currentCandidate];
      },
      fetchImpl: async url => {
        if (url.endsWith("GetCascadeTrajectorySteps")) {
          return Response.json({
            steps: [{
              type: "CORTEX_STEP_TYPE_PLANNER_RESPONSE",
              status: "CORTEX_STEP_STATUS_DONE",
              metadata: { sourceTrajectoryStepInfo: { stepIndex: 0, cascadeId: "test-cascade", trajectoryId: "test-trajectory" } },
              plannerResponse: { response: "ok", messageId: "m-1", stopReason: "STOP_REASON_STOP_PATTERN" },
            }],
          });
        }
        return Response.json(summary);
      },
    });
    try {
      await transport.describe(target);
      await transport.readSteps(target, { stepOffset: 0 });
      const host1 = await transport.describeHost();
      await transport.describe(target);
      assert.equal(host1.host_online, true);
      assert.equal(host1.responding_pid, 1001);
      assert.equal(discoverCalls, 1, "high-frequency calls within TTL must reuse cached process snapshot");

      // 推进时钟跨过 300s TTL，触发一次正常刷新并拿到新 PID
      currentCandidate = { pid: 1002, ports: [15002], csrf: "csrf-v2" };
      clock += 300_001;
      const host2 = await transport.describeHost();
      assert.equal(host2.host_online, true);
      assert.equal(host2.responding_pid, 1002);
      assert.equal(discoverCalls, 2);
    } finally {
      await transport.close();
    }
  }

  // 2. TTL 内 LS 突然重启换端口/换 CSRF：旧端口报错立即失效缓存并在同次调用无缝重探秒连新端口
  {
    let clock = 2_000_000;
    let discoverCalls = 0;
    let livePort = 16001;
    let liveCsrf = "csrf-old";
    let livePid = 2001;
    const transport = new AntigravityLsTransport({
      now: () => clock,
      discoveryCacheTtlMs: 300_000,
      discover: async () => {
        discoverCalls += 1;
        return [{ pid: livePid, ports: [livePort], csrf: liveCsrf }];
      },
      fetchImpl: async (url, init) => {
        const port = Number(new URL(url).port);
        if (port !== livePort) throw new Error("ECONNREFUSED");
        if (init.headers["x-codeium-csrf-token"] !== liveCsrf) return new Response("unauthorized", { status: 401 });
        return Response.json(summary);
      },
    });
    try {
      assert.equal((await transport.describe(target)).cascade_id, "test-cascade");
      assert.equal(discoverCalls, 1);

      // 仅过 5 秒（远未到 300s TTL），LS 重启换了新 PID/端口/CSRF
      clock += 5_000;
      livePid = 2002;
      livePort = 16002;
      liveCsrf = "csrf-new";
      const desc = await transport.describe(target);
      assert.equal(desc.cascade_id, "test-cascade");
      assert.equal(discoverCalls, 2, "stale port failure must invalidate cache and refresh immediately");

      // 再过 5 秒，LS 进程彻底退出：describeHost 绝不报假在线，立即刷新返回 ls_process_not_found
      clock += 5_000;
      livePort = 0;
      transport.discover = async () => {
        discoverCalls += 1;
        return [];
      };
      const offline = await transport.describeHost();
      assert.equal(offline.host_online, false);
      assert.equal(offline.code, "ls_process_not_found");
      assert.equal(discoverCalls, 3);

      // 空进程列表绝不缓存：1 秒后 LS 重新拉起应 0 延迟立刻发现
      clock += 1_000;
      livePid = 2003;
      livePort = 16003;
      liveCsrf = "csrf-revived";
      transport.discover = async () => {
        discoverCalls += 1;
        return [{ pid: livePid, ports: [livePort], csrf: liveCsrf }];
      };
      const online = await transport.describeHost();
      assert.equal(online.host_online, true);
      assert.equal(online.responding_pid, 2003);
      assert.equal(discoverCalls, 4);
    } finally {
      await transport.close();
    }
  }

  // 3. TTL 内新开第二个 LS 窗口：旧缓存未命中新对话目标时立即清缓存重探，0 延迟找到新对话
  {
    let discoverCalls = 0;
    let candidates = [{ pid: 3001, ports: [17001], csrf: "csrf-a" }];
    const otherTarget = { conversation_id: "second-window-cascade" };
    const transport = new AntigravityLsTransport({
      discoveryCacheTtlMs: 300_000,
      discover: async () => {
        discoverCalls += 1;
        return candidates;
      },
      fetchImpl: async url => {
        const port = Number(new URL(url).port);
        if (port === 17001) return Response.json(summary);
        if (port === 17002) {
          return Response.json({
            trajectorySummaries: {
              "second-window-cascade": {
                trajectoryId: "second-traj",
                status: "CASCADE_RUN_STATUS_IDLE",
                stepCount: 1,
                trajectoryMetadata: { rootConversationId: "second-window-cascade" },
              },
            },
          });
        }
        return Response.json({});
      },
    });
    try {
      await transport.describe(target);
      assert.equal(discoverCalls, 1);

      // 新开第二个窗口
      candidates = [
        { pid: 3001, ports: [17001], csrf: "csrf-a" },
        { pid: 3002, ports: [17002], csrf: "csrf-b" },
      ];
      const found = await transport.describe(otherTarget);
      assert.equal(found.cascade_id, "second-window-cascade");
      assert.equal(discoverCalls, 2, "missing target on cached candidates must trigger immediate refresh");
    } finally {
      await transport.close();
    }
  }

  // 4. discoveryCacheTtlMs=0 显式关闭缓存时每次均实时调用 discover
  {
    let discoverCalls = 0;
    const transport = new AntigravityLsTransport({
      discoveryCacheTtlMs: 0,
      discover: async () => {
        discoverCalls += 1;
        return [candidate];
      },
      fetchImpl: async () => Response.json(summary),
    });
    try {
      await transport.describe(target);
      await transport.describe(target);
      assert.equal(discoverCalls, 2);
    } finally {
      await transport.close();
    }
  }
});
