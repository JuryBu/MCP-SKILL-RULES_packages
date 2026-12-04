import assert from "node:assert/strict";
import test from "node:test";
import { createTaskRouter } from "../src/task-router.mjs";

function task(overrides = {}) {
  return {
    taskId: "语音处理",
    conversationId: "thread-example-primary",
    localRole: "training",
    sourceMachine: "development",
    targetMachine: "training",
    trustedPeerQq: "1000000003",
    generation: 1,
    status: "open",
    lastSeenSeq: 0,
    lastAckedSeq: 0,
    lastSeenAt: null,
    lastAckedAt: null,
    wakeCooldownMs: 60_000,
    wakePending: false,
    wakeSentAt: null,
    wakeMessageSeq: null,
    wakeMessageAt: null,
    activeWakeId: null,
    wakePromptSha256: null,
    lastWakeAt: null,
    ledgerInitialized: true,
    pendingMessages: [],
    activeWakes: [],
    ...overrides,
  };
}

function message(sequence, overrides = {}) {
  return {
    messageId: String(sequence),
    messageSeq: String(sequence),
    senderId: "1000000003",
    isSelf: false,
    taskId: "语音处理",
    sourceMachine: "development",
    targetMachine: "training",
    time: new Date(Date.parse("2026-07-24T08:00:00.000Z") + Number(sequence) * 1000).toISOString(),
    text: "测试消息",
    attachments: [],
    ...overrides,
  };
}

function fixture(options = {}) {
  let currentTask = task(options.task);
  let currentTime = Date.parse(options.now ?? "2026-07-24T08:00:00.000Z");
  let currentMessages = options.messages ?? [message(10)];
  const calls = [];
  const acknowledgedSequences = new Set(options.acknowledgedSequences ?? []);
  const registry = {
    list: () => currentTask.status === "open" ? [{ ...currentTask }] : [],
    observeMessages: (input) => {
      calls.push({ type: "observeMessages", input });
      const pendingMessages = [...currentTask.pendingMessages];
      for (const observed of input.messages) {
        if (acknowledgedSequences.has(observed.messageSeq)) continue;
        if (!pendingMessages.some((message) => message.messageSeq === observed.messageSeq)) {
          pendingMessages.push({ ...observed, lastRemindedAt: null });
        }
      }
      const latest = input.messages.at(-1);
      currentTask = {
        ...currentTask,
        ledgerInitialized: true,
        pendingMessages,
        lastSeenSeq: latest.messageSeq,
        lastSeenAt: latest.messageAt,
      };
      return { ...currentTask };
    },
    acquireWakeLease: (input) => {
      calls.push({ type: "acquireWakeLease", input });
      if (options.leaseBlocked && !(options.leaseReason === "wake_cooldown" && input.threadIdleVerified)) {
        return { ...currentTask, acquired: false, reason: options.leaseReason ?? "lease_active" };
      }
      currentTask = {
        ...currentTask,
        wakePending: true,
        wakeSentAt: new Date(currentTime).toISOString(),
        wakeMessageSeq: input.messages.at(-1).messageSeq,
        wakeMessageAt: input.messages.at(-1).messageAt,
        activeWakeId: input.wakeId,
        wakePromptSha256: input.promptSha256,
        activeWakes: [{
          wakeId: input.wakeId,
          messageSeqs: input.messages.map((message) => message.messageSeq),
          leaseStartedAt: new Date(currentTime).toISOString(),
          sentAt: null,
          status: "leased",
          legacy: false,
        }],
      };
      return { ...currentTask, acquired: true, reason: "acquired" };
    },
    confirmWakeSent: (input) => {
      calls.push({ type: "confirmWakeSent", input });
      currentTask = {
        ...currentTask,
        lastWakeAt: currentTask.wakeSentAt,
        pendingMessages: currentTask.pendingMessages.map((message) => currentTask.activeWakes[0]?.messageSeqs.includes(message.messageSeq)
          ? { ...message, lastRemindedAt: currentTask.wakeSentAt }
          : message),
        activeWakes: currentTask.activeWakes.map((wake) => ({
          ...wake,
          sentAt: currentTask.wakeSentAt,
          status: "sent",
        })),
      };
      return { ...currentTask };
    },
    releaseWakeLease: (input) => {
      calls.push({ type: "releaseWakeLease", input });
      currentTask = {
        ...currentTask,
        wakePending: false,
        wakeSentAt: null,
        activeWakeId: null,
        activeWakes: [],
      };
      return { ...currentTask };
    },
  };
  const notifier = {
    readRecentMessages: options.readRecentMessages ?? (async () => ({
      scannedCount: currentMessages.length,
      messages: currentMessages,
    })),
  };
  const bridge = {
    inspectThread: async (threadId) => {
      calls.push({ type: "inspectThread", threadId });
      return options.threadState ?? { threadId, status: "busy", busy: true, found: true };
    },
    wake: async (input) => {
      calls.push({ type: "wake", input });
      if (options.wakeError) throw options.wakeError;
      return options.wakeResult ?? { outcome: "accepted", status: "busy", started: true, turn: { id: "turn-1" } };
    },
  };
  return {
    registry,
    notifier,
    bridge,
    calls,
    getTask: () => currentTask,
    now: () => new Date(currentTime),
    advance: (milliseconds) => {
      currentTime += milliseconds;
    },
    setMessages: (messages) => {
      currentMessages = messages;
    },
    isMaintenanceActive: async () => Boolean(options.maintenanceActive),
    ...(options.controlPlane ? { controlPlane: options.controlPlane } : {}),
  };
}

test("multiple eligible messages coalesce into one wake", async () => {
  const current = fixture({ messages: [message(10), message(12), message(11)] });
  const router = createTaskRouter(current);
  const result = await router.scanOnce();
  assert.equal(result.wakeCount, 1);
  assert.equal(result.results[0].pendingThroughSequence, 12);
  assert.equal(current.calls.filter((call) => call.type === "wake").length, 1);
  const leaseInput = current.calls.find((call) => call.type === "acquireWakeLease").input;
  assert.equal(leaseInput.taskId, "语音处理");
  assert.equal(leaseInput.expectedGeneration, 1);
  assert.equal(leaseInput.leaseMs, 300_000);
  assert.deepEqual(leaseInput.messages.map((entry) => entry.messageSeq), [10, 11, 12]);
  assert.match(leaseInput.wakeId, /^[a-f0-9]{64}$/);
  assert.match(leaseInput.promptSha256, /^[a-f0-9]{64}$/);
  assert.match(current.calls.find((call) => call.type === "wake").input.prompt, /task_id=语音处理/);
  assert.match(current.calls.find((call) => call.type === "wake").input.prompt, /pending_through_message_seq=12/);
  assert.match(current.calls.find((call) => call.type === "wake").input.prompt, /new_message_seqs=\[10,11,12\]/);
  assert.match(current.calls.find((call) => call.type === "wake").input.prompt, /previously_pending_message_seqs=\[\]/);
  assert.match(current.calls.find((call) => call.type === "wake").input.prompt, /wake_id=/);
  assert.equal(current.getTask().wakePending, true);
});

test("router paginates beyond the latest fifty without comparing cross-account sequences", async () => {
  const allMessages = Array.from({ length: 120 }, (_, index) => message(index + 1, {
    taskId: index === 9 ? "语音处理" : "other-task",
  }));
  const readArgs = [];
  const current = fixture({
    task: { createdAt: "2026-07-24T07:59:00.000Z" },
    readRecentMessages: async (input) => {
      readArgs.push(structuredClone(input));
      if (input.message_seq === undefined) {
        return { scannedCount: 50, messages: allMessages.slice(70) };
      }
      if (Number(input.message_seq) === 71) {
        return { scannedCount: 50, messages: allMessages.slice(20, 70) };
      }
      if (Number(input.message_seq) === 21) {
        return { scannedCount: 20, messages: allMessages.slice(0, 20) };
      }
      return { scannedCount: 0, messages: [] };
    },
  });
  const result = await createTaskRouter(current).scanOnce();
  assert.equal(result.history.pagesScanned, 4);
  assert.equal(result.wakeCount, 1);
  assert.deepEqual(readArgs, [
    { count: 50 },
    { count: 50, message_seq: 71 },
    { count: 50, message_seq: 21 },
    { count: 50, message_seq: 1 },
  ]);
  assert.deepEqual(current.calls.find((call) => call.type === "acquireWakeLease").input.messages.map((item) => item.messageSeq), [10]);
});

test("task router emits machine and conversation receipts after durable ledger acceptance", async () => {
  const receiptCalls = [];
  const controlPlane = {
    keepAlive: () => false,
    scanGroupHistory: async () => ({ enabled: true, results: [] }),
    scanOwnerReplies: async () => ({ enabled: true, results: [] }),
    acknowledgeBusinessMessages: async (messages, stage) => {
      receiptCalls.push({ stage, deliveryIds: messages.map((entry) => entry.deliveryId) });
      return messages.map((entry) => ({ deliveryId: entry.deliveryId, stage, sent: true }));
    },
  };
  const current = fixture({
    controlPlane,
    messages: [
      message(10, { messageType: "business", deliveryId: "delivery-10" }),
      message(11, { messageType: "business", deliveryId: "delivery-11" }),
    ],
  });
  const result = await createTaskRouter(current).scanOnce();
  assert.equal(result.results[0].outcome, "accepted");
  assert.deepEqual(receiptCalls, [
    { stage: "machine_received", deliveryIds: ["delivery-10", "delivery-11"] },
    { stage: "conversation_received", deliveryIds: ["delivery-10", "delivery-11"] },
  ]);
  assert.equal(current.getTask().pendingMessages.length, 2);
});

test("reply-required task wakes preserve the fixed final reply contract", async () => {
  const current = fixture({
    messages: [message(30, {
      replyRequired: true,
      expectedReply: "TASK_30_COMPLETED",
      replyDeadlineAt: "2026-07-24T12:00:00.000Z",
      nextCheckAt: "2026-07-24T08:30:00.000Z",
    })],
  });
  const result = await createTaskRouter(current).scanOnce();
  assert.equal(result.results[0].outcome, "accepted");
  const observed = current.calls.find((call) => call.type === "observeMessages").input.messages[0];
  assert.equal(observed.replyRequired, true);
  assert.equal(observed.expectedReply, "TASK_30_COMPLETED");
  const prompt = current.calls.find((call) => call.type === "wake").input.prompt;
  assert.match(prompt, /TASK_30_COMPLETED/);
  assert.match(prompt, /IN_PROGRESS/);
  assert.match(prompt, /最终固定回复仍须发送/);
});

test("pending task messages receive at most one exact reminder every twelve hours", async () => {
  const current = fixture({ messages: [message(40)] });
  const router = createTaskRouter(current);
  assert.equal((await router.scanOnce()).results[0].outcome, "accepted");
  current.advance(12 * 60 * 60 * 1000 - 1);
  assert.equal((await router.scanOnce()).results[0].outcome, "awaiting_ack");
  current.advance(1);
  const reminder = await router.scanOnce();
  assert.equal(reminder.results[0].outcome, "accepted");
  const wakeCalls = current.calls.filter((call) => call.type === "wake");
  assert.equal(wakeCalls.length, 2);
  assert.match(wakeCalls[1].input.prompt, /previously_pending_message_seqs=\[40\]/);
  assert.match(wakeCalls[1].input.prompt, /12 小时复核提醒/);
  assert.match(wakeCalls[1].input.prompt, /精确 ACK/);
  current.advance(60_000);
  assert.equal((await router.scanOnce()).results[0].outcome, "awaiting_ack");
});

test("a fresh task message does not re-remind older pending messages before twelve hours", async () => {
  const current = fixture({ messages: [message(50)] });
  const router = createTaskRouter(current);
  await router.scanOnce();
  current.advance(60 * 60 * 1000);
  current.setMessages([message(50), message(51)]);
  const result = await router.scanOnce();
  assert.equal(result.results[0].outcome, "accepted");
  const leaseCalls = current.calls.filter((call) => call.type === "acquireWakeLease");
  assert.deepEqual(leaseCalls.at(-1).input.messages.map((entry) => entry.messageSeq), [51]);
});

test("taskless ordinary group messages never enter the task reminder flow", async () => {
  const current = fixture({ messages: [message(60, { taskId: "", sourceMachine: "", targetMachine: "" })] });
  const result = await createTaskRouter(current).scanOnce();
  assert.equal(result.results[0].outcome, "no_new_message");
  assert.equal(current.calls.some((call) => call.type === "observeMessages"), false);
  assert.equal(current.calls.some((call) => call.type === "wake"), false);
});

test("durable ledger acceptance emits conversation receipts during legal wake cooldown", async () => {
  const receiptCalls = [];
  const controlPlane = {
    keepAlive: () => false,
    scanGroupHistory: async () => ({ enabled: true, results: [] }),
    scanOwnerReplies: async () => ({ enabled: true, results: [] }),
    acknowledgeBusinessMessages: async (messages, stage) => {
      receiptCalls.push({ stage, deliveryIds: messages.map((entry) => entry.deliveryId) });
      return messages.map((entry) => ({ deliveryId: entry.deliveryId, stage, sent: true }));
    },
  };
  const current = fixture({
    controlPlane,
    leaseBlocked: true,
    leaseReason: "wake_cooldown",
    messages: [message(12, { messageType: "business", deliveryId: "delivery-cooldown-12" })],
  });
  const result = await createTaskRouter(current).scanOnce();
  assert.equal(result.results[0].outcome, "wake_cooldown");
  assert.equal(current.calls.some((call) => call.type === "wake"), false);
  assert.equal(current.getTask().pendingMessages.some((entry) => entry.messageSeq === 12), true);
  assert.deepEqual(receiptCalls, [
    { stage: "machine_received", deliveryIds: ["delivery-cooldown-12"] },
    { stage: "conversation_received", deliveryIds: ["delivery-cooldown-12"] },
  ]);
  assert.deepEqual(result.results[0].conversationReceipts, [
    { deliveryId: "delivery-cooldown-12", stage: "conversation_received", sent: true },
  ]);
});

test("controlled developer alias reaches the durable task ledger in both directions", async () => {
  const training = fixture({
    messages: [message(14, { sourceMachine: "developer", targetMachine: "training" })],
  });
  const trainingResult = await createTaskRouter(training).scanOnce();
  assert.equal(trainingResult.results[0].outcome, "accepted");
  assert.deepEqual(
    training.calls.find((call) => call.type === "observeMessages").input.messages.map((entry) => entry.messageSeq),
    [14],
  );

  const development = fixture({
    task: { localRole: "development", sourceMachine: "training", targetMachine: "development" },
    messages: [message(15, { sourceMachine: "training", targetMachine: "developer" })],
  });
  const developmentResult = await createTaskRouter(development).scanOnce();
  assert.equal(developmentResult.results[0].outcome, "accepted");
  assert.deepEqual(
    development.calls.find((call) => call.type === "observeMessages").input.messages.map((entry) => entry.messageSeq),
    [15],
  );
});

test("new messages wake without re-reminding old messages before the twelve-hour interval", async () => {
  const originalTime = message(10).time;
  const current = fixture({
    task: {
      lastWakeAt: "2026-07-24T07:49:00.000Z",
      pendingMessages: [{ messageSeq: 10, messageAt: originalTime, lastRemindedAt: "2026-07-24T07:49:00.000Z" }],
    },
    messages: [message(10), message(11)],
  });
  const result = await createTaskRouter(current).scanOnce();
  assert.equal(result.results[0].outcome, "accepted");
  const leaseInput = current.calls.find((call) => call.type === "acquireWakeLease").input;
  assert.deepEqual(leaseInput.messages.map((entry) => entry.messageSeq), [11]);
  const prompt = current.calls.find((call) => call.type === "wake").input.prompt;
  assert.match(prompt, /new_message_seqs=\[11\]/);
  assert.match(prompt, /previously_pending_message_seqs=\[\]/);
});

test("maintenance recheck after lease acquisition prevents the final wake write", async () => {
  const current = fixture({ maintenanceActive: true, messages: [message(10)] });
  const result = await createTaskRouter(current).scanOnce();
  assert.equal(result.results[0].outcome, "automation_paused");
  assert.equal(current.calls.some((call) => call.type === "wake"), false);
  const released = current.calls.find((call) => call.type === "releaseWakeLease").input;
  assert.match(released.expectedWakeId, /^[a-f0-9]{64}$/);
});

test("self, untrusted, wrong-task, and wrong-machine messages never wake", async () => {
  const current = fixture({ messages: [
    message(10, { isSelf: true }),
    message(11, { senderId: "999" }),
    message(12, { taskId: "数字图像处理" }),
    message(13, { targetMachine: "development" }),
    message(14, { sourceMachine: "trainer" }),
    message(15, { targetMachine: "training-preview" }),
  ] });
  const result = await createTaskRouter(current).scanOnce();
  assert.equal(result.results[0].outcome, "no_new_message");
  assert.equal(current.calls.some((call) => call.type === "wake"), false);
});

test("acknowledged messages and active leases suppress duplicate wake", async () => {
  const acknowledged = fixture({
    task: {
      lastSeenSeq: 10,
      lastAckedSeq: 10,
      lastSeenAt: message(10).time,
      lastAckedAt: message(10).time,
    },
    messages: [message(10)],
    acknowledgedSequences: [10],
  });
  assert.equal((await createTaskRouter(acknowledged).scanOnce()).results[0].outcome, "no_new_message");
  const leased = fixture({ leaseBlocked: true, messages: [message(11)] });
  assert.equal((await createTaskRouter(leased).scanOnce()).results[0].outcome, "lease_active");
  assert.equal(leased.calls.some((call) => call.type === "wake"), false);
  const cooldown = fixture({ leaseBlocked: true, leaseReason: "wake_cooldown", messages: [message(12)] });
  assert.equal((await createTaskRouter(cooldown).scanOnce()).results[0].outcome, "wake_cooldown");
  assert.equal(cooldown.calls.some((call) => call.type === "wake"), false);
});

test("an idle thread bypasses active-wake cooldown for a newly pending message", async () => {
  const oldMessage = message(10, { time: "2026-07-24T08:00:00.000Z" });
  const newMessage = message(11, { time: "2026-07-24T08:00:10.000Z" });
  const current = fixture({
    now: "2026-07-24T08:00:30.000Z",
    task: {
      lastWakeAt: "2026-07-24T08:00:00.000Z",
      pendingMessages: [{
        messageSeq: oldMessage.messageSeq,
        messageAt: oldMessage.time,
        lastRemindedAt: "2026-07-24T08:00:00.000Z",
      }],
      activeWakes: [{
        wakeId: "old-wake",
        messageSeqs: [oldMessage.messageSeq],
        leaseStartedAt: "2026-07-24T08:00:00.000Z",
        sentAt: "2026-07-24T08:00:00.000Z",
        status: "sent",
        legacy: false,
      }],
    },
    messages: [oldMessage, newMessage],
    leaseBlocked: true,
    leaseReason: "wake_cooldown",
    threadState: { status: "idle", busy: false, found: true },
  });
  const result = await createTaskRouter(current).scanOnce();
  assert.equal(result.results[0].outcome, "accepted");
  assert.equal(current.calls.filter((call) => call.type === "inspectThread").length, 1);
  assert.equal(current.calls.find((call) => call.type === "acquireWakeLease").input.threadIdleVerified, true);
  assert.equal(current.calls.filter((call) => call.type === "wake").length, 1);
});

test("later messages wake even when their numeric message_seq is smaller", async () => {
  const earlier = message(2_036_527_306, { time: "2026-07-26T21:00:14.000Z" });
  const later = message(576_088_251, { time: "2026-07-26T22:42:13.000Z" });
  const current = fixture({
    task: {
      lastSeenSeq: Number(earlier.messageSeq),
      lastAckedSeq: Number(earlier.messageSeq),
      lastSeenAt: earlier.time,
      lastAckedAt: earlier.time,
      ledgerInitialized: false,
    },
    messages: [earlier, later],
  });
  const result = await createTaskRouter(current).scanOnce();
  assert.equal(result.wakeCount, 1);
  assert.equal(result.results[0].pendingThroughSequence, Number(later.messageSeq));
  assert.match(
    current.calls.find((call) => call.type === "wake").input.prompt,
    /pending_through_message_seq=576088251/,
  );
});

test("messages after the acknowledged token wake even when timestamps are equal", async () => {
  const sharedTimestamp = "2026-07-26T22:42:13.000Z";
  const current = fixture({
    task: {
      lastSeenSeq: 10,
      lastAckedSeq: 10,
      lastSeenAt: sharedTimestamp,
      lastAckedAt: sharedTimestamp,
      ledgerInitialized: false,
    },
    messages: [
      message(9, { time: sharedTimestamp }),
      message(10, { time: sharedTimestamp }),
      message(11, { time: sharedTimestamp }),
    ],
  });
  const result = await createTaskRouter(current).scanOnce();
  assert.equal(result.wakeCount, 1);
  assert.equal(result.results[0].pendingThroughSequence, 11);
});

test("same-second messages remain pending when the acknowledged token has left the history window", async () => {
  const sharedTimestamp = "2026-07-26T22:42:13.000Z";
  const current = fixture({
    task: {
      lastSeenSeq: 10,
      lastAckedSeq: 10,
      lastSeenAt: sharedTimestamp,
      lastAckedAt: sharedTimestamp,
      ledgerInitialized: false,
    },
    messages: [
      message(11, { time: sharedTimestamp }),
      message(12, { time: "2026-07-26T22:42:14.000Z" }),
    ],
  });
  const result = await createTaskRouter(current).scanOnce();
  assert.equal(result.wakeCount, 1);
  assert.equal(result.results[0].pendingCount, 2);
  assert.equal(result.results[0].pendingThroughSequence, 12);
});

test("busy or unavailable threads release the lease", async () => {
  for (const wakeResult of [
    { outcome: "busy", status: "busy", started: false },
    { outcome: "unknown", status: "not_found", started: null, reason: "thread_not_found" },
  ]) {
    const current = fixture({ wakeResult });
    const result = await createTaskRouter(current).scanOnce();
    assert.equal(["thread_busy", "thread_unavailable"].includes(result.results[0].outcome), true);
    assert.equal(current.getTask().wakePending, false);
  }
});

test("unknown mutating outcome keeps lease while known failure releases it", async () => {
  const unknown = fixture({ wakeResult: {
    outcome: "unknown",
    status: "unknown",
    started: null,
    error: { code: "APP_SERVER_TIMEOUT", outcomeUnknown: true },
  } });
  assert.equal((await createTaskRouter(unknown).scanOnce()).results[0].outcome, "wake_unknown");
  assert.equal(unknown.getTask().wakePending, true);

  const failure = fixture({ wakeError: Object.assign(new Error("known failure"), { code: "APP_SERVER_RPC_ERROR" }) });
  assert.equal((await createTaskRouter(failure).scanOnce()).results[0].outcome, "wake_failed");
  assert.equal(failure.getTask().wakePending, false);
});

test("multiple open tasks share one fixed-group history read", async () => {
  const tasks = [
    task({ taskId: "语音处理", conversationId: "thread-a" }),
    task({ taskId: "数字图像处理", conversationId: "thread-b" }),
  ];
  let readCount = 0;
  const wakes = [];
  const pendingByTask = new Map(tasks.map((item) => [item.taskId, []]));
  const registry = {
    list: () => tasks.map((item) => ({ ...item, pendingMessages: pendingByTask.get(item.taskId) })),
    observeMessages: ({ taskId, messages }) => {
      const pending = pendingByTask.get(taskId);
      for (const observed of messages) {
        if (!pending.some((message) => message.messageSeq === observed.messageSeq)) {
          pending.push({ ...observed, lastRemindedAt: null });
        }
      }
      return {
        ...tasks.find((item) => item.taskId === taskId),
        pendingMessages: pending,
      };
    },
    acquireWakeLease: ({ taskId, wakeId }) => ({
      ...tasks.find((item) => item.taskId === taskId),
      acquired: true,
      reason: "acquired",
      wakeSentAt: "2026-07-24T08:00:00.000Z",
      activeWakeId: wakeId,
    }),
    confirmWakeSent: () => {},
    releaseWakeLease: () => {},
  };
  const notifier = {
    async readRecentMessages() {
      readCount += 1;
      return {
        scannedCount: 2,
        messages: [message(10), message(11, { taskId: "数字图像处理" })],
      };
    },
  };
  const bridge = {
    async wake(input) {
      wakes.push(input);
      return { outcome: "accepted", status: "busy", started: true, turn: { id: `turn-${wakes.length}` } };
    },
  };
  const result = await createTaskRouter({ registry, notifier, bridge }).scanOnce();
  assert.equal(readCount, 1);
  assert.equal(result.wakeCount, 2);
  assert.deepEqual(wakes.map((entry) => entry.threadId), ["thread-a", "thread-b"]);
});

test("steady-state scans stop at recent anchor instead of re-paginating stale months-old tasks", async () => {
  const baseMs = Date.parse("2026-12-04T12:00:00.000Z");
  // Simulate 150 recent messages spanning the last 3 hours (1 per minute, newest = baseMs)
  const allMessages = Array.from({ length: 150 }, (_, index) => message(index + 1, {
    taskId: "other-task",
    time: new Date(baseMs - (149 - index) * 60_000).toISOString(),
  }));
  let totalReadCalls = 0;
  let currentNow = baseMs + 30_000;
  let tasks = [task({
    taskId: "ancient-open-task",
    createdAt: "2026-08-02T09:32:26.000Z",
    lastSeenAt: "2026-08-07T13:48:20.000Z",
  })];
  const registry = {
    list: () => tasks,
    observeMessages: () => tasks[0],
    acquireWakeLease: () => ({ acquired: false, reason: "no_pending" }),
    confirmWakeSent: () => {},
    releaseWakeLease: () => {},
  };
  const notifier = {
    async readRecentMessages(input) {
      totalReadCalls += 1;
      if (input.message_seq === undefined) return { scannedCount: 50, messages: allMessages.slice(100) };
      const anchor = Number(input.message_seq);
      const start = Math.max(0, anchor - 51);
      const end = Math.max(0, anchor - 1);
      return { scannedCount: end - start, messages: allMessages.slice(start, end) };
    },
  };
  const router = createTaskRouter({
    registry,
    notifier,
    bridge: { wake: async () => ({ outcome: "accepted" }) },
    now: () => new Date(currentNow),
  });
  // First (cold-start) scan paginates through all available pages
  const first = await router.scanOnce();
  assert.equal(first.history.pagesScanned, 4);
  const callsAfterFirst = totalReadCalls;
  // Second and third steady-state scans cover the 50 latest messages (spanning 50m > 15m steady lookback) in 1 page!
  currentNow += 180_000;
  const second = await router.scanOnce();
  assert.equal(second.history.pagesScanned, 1);
  currentNow += 180_000;
  const third = await router.scanOnce();
  assert.equal(third.history.pagesScanned, 1);
  assert.equal(totalReadCalls - callsAfterFirst, 2);
  // When a new open task is registered, router performs a fresh full scan automatically
  tasks = [...tasks, task({ taskId: "newly-opened-task", generation: 1, createdAt: "2026-12-04T09:00:00.000Z" })];
  const afterNewTask = await router.scanOnce();
  assert.equal(afterNewTask.history.pagesScanned, 4);
});

test("incremental scan still wakes existing ledger pendingMessages even when pushed off page 1", async () => {
  const baseMs = Date.parse("2026-12-04T12:00:00.000Z");
  let currentNow = baseMs;
  const wakes = [];
  const existingPending = {
    messageSeq: 10,
    messageAt: new Date(baseMs - 30 * 60_000).toISOString(),
    replyRequired: false,
    expectedReply: null,
    replyDeadlineAt: null,
    nextCheckAt: null,
    lastRemindedAt: null,
  };
  let currentTask = task({
    taskId: "pending-task",
    createdAt: new Date(baseMs - 60 * 60_000).toISOString(),
    lastSeenAt: existingPending.messageAt,
    pendingMessages: [existingPending],
  });
  const recentOnly = Array.from({ length: 50 }, (_, idx) => message(100 + idx, {
    taskId: "other-task",
    time: new Date(baseMs - (49 - idx) * 60_000).toISOString(),
  }));
  const registry = {
    list: () => [{ ...currentTask }],
    observeMessages: () => currentTask,
    acquireWakeLease: ({ wakeId }) => ({ acquired: true, wakeSentAt: new Date(currentNow).toISOString(), wakeId }),
    confirmWakeSent: () => {
      currentTask = {
        ...currentTask,
        pendingMessages: currentTask.pendingMessages.map((m) => ({ ...m, lastRemindedAt: new Date(currentNow).toISOString() })),
      };
    },
    releaseWakeLease: () => {},
  };
  let busy = true;
  const router = createTaskRouter({
    registry,
    notifier: {
      readRecentMessages: async (input) => (input.message_seq === undefined ? { scannedCount: 50, messages: recentOnly } : { scannedCount: 0, messages: [] }),
    },
    bridge: {
      wake: async (input) => {
        if (busy) return { outcome: "busy", status: "busy" };
        wakes.push(input);
        return { outcome: "accepted", status: "busy", turn: { id: "t-1" } };
      },
    },
    now: () => new Date(currentNow),
  });
  // First scan: thread busy, pending remains
  const first = await router.scanOnce();
  assert.equal(first.results[0].outcome, "thread_busy");
  // Second scan (incremental, page 1 only has other-task): must still wake existingPending!
  currentNow += 180_000;
  busy = false;
  const second = await router.scanOnce();
  assert.equal(second.history.pagesScanned, 1);
  assert.equal(second.wakeCount, 1);
  assert.equal(wakes.length, 1);
  assert.deepEqual(wakes[0].pendingMessageSeqs, [10]);
});
