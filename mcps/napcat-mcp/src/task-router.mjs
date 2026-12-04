import crypto from "node:crypto";
import { machineRolesEqual } from "./machine-role.mjs";

function messageSequence(message) {
  const sequence = Number(message?.messageSeq ?? message?.messageId ?? -1);
  return Number.isSafeInteger(sequence) && sequence >= 0 ? sequence : null;
}

function messageTimestamp(message) {
  const timestamp = Date.parse(message?.time ?? "");
  return Number.isFinite(timestamp) ? timestamp : null;
}

function historyMessageKey(message) {
  return [
    String(message?.senderId ?? ""),
    String(messageSequence(message) ?? ""),
    String(message?.time ?? ""),
  ].join("\0");
}

function expectedPeerMachine(task) {
  if (task.localRole && machineRolesEqual(task.localRole, task.sourceMachine)) return task.targetMachine;
  if (task.localRole && machineRolesEqual(task.localRole, task.targetMachine)) return task.sourceMachine;
  return "";
}

function eligibleMessage(task, message) {
  if (!message || message.isSelf) return false;
  if (String(message.messageType ?? "business") !== "business") return false;
  if (String(message.taskId ?? "") !== task.taskId) return false;
  if (String(message.senderId ?? "") !== task.trustedPeerQq) return false;
  if (task.localRole && !machineRolesEqual(message.targetMachine, task.localRole)) return false;
  const peerMachine = expectedPeerMachine(task);
  if (peerMachine && !machineRolesEqual(message.sourceMachine, peerMachine)) return false;
  return messageSequence(message) !== null && messageTimestamp(message) !== null;
}

export function buildWakeId(task, pendingMessages, pendingThroughTime = null) {
  const normalizedMessages = Array.isArray(pendingMessages)
    ? pendingMessages.map((message) => ({
        messageSeq: Number(message.messageSeq ?? message.message_seq),
        messageAt: String(message.messageAt ?? message.message_time ?? message.time),
        lastRemindedAt: message.lastRemindedAt ?? null,
      }))
    : [{ messageSeq: Number(pendingMessages), messageAt: String(pendingThroughTime) }];
  return crypto.createHash("sha256").update([
    "wake:v3",
    task.taskId,
    String(task.generation),
    task.conversationId,
    ...normalizedMessages.flatMap((message) => [String(message.messageSeq), message.messageAt, String(message.lastRemindedAt ?? "")]),
  ].join("\0"), "utf8").digest("hex");
}

function buildWakePrompt(task, pendingMessages, newMessages, wakeId) {
  const pendingSequences = pendingMessages.map((message) => message.messageSeq);
  const newSequences = newMessages.map((message) => message.messageSeq);
  const previouslyPendingSequences = pendingSequences.filter((sequence) => !newSequences.includes(sequence));
  const pendingThroughSequence = pendingSequences.at(-1);
  const replyContracts = pendingMessages
    .filter((message) => message.replyRequired)
    .map((message) => ({
      message_seq: message.messageSeq,
      expected_reply: message.expectedReply,
      reply_deadline_at: message.replyDeadlineAt,
      next_check_at: message.nextCheckAt,
    }));
  const lines = [
    "[NAPCAT_TASK_WAKE]",
    `task_id=${task.taskId}`,
    `generation=${task.generation}`,
    `pending_message_seqs=${JSON.stringify(pendingSequences)}`,
    `new_message_seqs=${JSON.stringify(newSequences)}`,
    `previously_pending_message_seqs=${JSON.stringify(previouslyPendingSequences)}`,
    `pending_through_message_seq=${pendingThroughSequence}`,
    `wake_id=${wakeId}`,
  ];
  if (replyContracts.length) lines.push(`reply_contracts=${JSON.stringify(replyContracts)}`);
  if (previouslyPendingSequences.length) {
    lines.push("这是运输成功但业务仍未完成或未精确 ACK 的 12 小时复核提醒，只核对上述 message_seq；先向可信对端报告异常，持续异常才通过主人通知通道求助。");
  }
  lines.push("ExampleGroup 固定群有结构化 task 消息。machine_received / conversation_received 只证明运输或持久化，不等于业务回复。请调用 napcat_read_recent 按 task_id 读取并处理；若预计超过 60 秒，可先发送 IN_PROGRESS 并给出 next_check_at，但最终固定回复仍须发送。完成一条或多条后调用 napcat_task_ack，参数 expected_generation 原样使用本提示 generation，wake_id 原样回传，processed_message_seqs 只列实际完成项；未列消息继续待处理。message_seq 不保证数字递增，不能自行取最大值或确认未处理消息。");
  return lines.join("\n");
}

function publicError(error) {
  return {
    code: error?.code ?? "UNEXPECTED_ERROR",
    message: error?.message ?? String(error),
    outcomeUnknown: Boolean(error?.outcomeUnknown),
  };
}

function buildObservedMessageInput(message) {
  const expectedReply = message.expectedReply === undefined || message.expectedReply === null
    ? null
    : String(message.expectedReply).trim() || null;
  const replyDeadlineAt = message.replyDeadlineAt === undefined || message.replyDeadlineAt === null
    ? null
    : String(message.replyDeadlineAt).trim() || null;
  const nextCheckAt = message.nextCheckAt === undefined || message.nextCheckAt === null
    ? null
    : String(message.nextCheckAt).trim() || null;
  return {
    messageSeq: messageSequence(message),
    messageAt: message.time,
    replyRequired: message.replyRequired === true,
    expectedReply,
    replyDeadlineAt,
    nextCheckAt,
  };
}

function validateObservedMessageInput(entry) {
  if (typeof entry.replyRequired !== "boolean") return "replyRequired 必须是布尔值";
  if (entry.expectedReply !== null && entry.expectedReply.length > 240) {
    return "expectedReply 不能超过 240 个字符";
  }
  if (entry.replyDeadlineAt !== null && !Number.isFinite(Date.parse(entry.replyDeadlineAt))) {
    return "replyDeadlineAt 必须是有效时间";
  }
  if (entry.nextCheckAt !== null && !Number.isFinite(Date.parse(entry.nextCheckAt))) {
    return "nextCheckAt 必须是有效时间";
  }
  if (entry.replyRequired && entry.expectedReply === null) {
    return "replyRequired=true 时 expectedReply 不能为空";
  }
  if (!entry.replyRequired && (entry.expectedReply !== null || entry.replyDeadlineAt !== null || entry.nextCheckAt !== null)) {
    return "无回复任务不能携带 expectedReply、replyDeadlineAt 或 nextCheckAt";
  }
  return null;
}

function isIsolatedMessageError(error) {
  return error?.code === "INVALID_ARGUMENT" || error?.code === "MESSAGE_SEQ_CONFLICT";
}

function observeMessagesWithIsolation(registry, task, validMessages, validInputs, skippedMalformedMessages) {
  try {
    const seenTask = registry.observeMessages({
      taskId: task.taskId,
      expectedGeneration: task.generation,
      messages: validInputs,
    });
    return { seenTask, acceptedMessages: validMessages };
  } catch (error) {
    if (!isIsolatedMessageError(error)) throw error;
    let seenTask = null;
    const acceptedMessages = [];
    for (let index = 0; index < validInputs.length; index += 1) {
      const entry = validInputs[index];
      try {
        seenTask = registry.observeMessages({
          taskId: task.taskId,
          expectedGeneration: task.generation,
          messages: [entry],
        });
        acceptedMessages.push(validMessages[index]);
      } catch (singleError) {
        if (!isIsolatedMessageError(singleError)) throw singleError;
        skippedMalformedMessages.push({
          messageSeq: entry.messageSeq,
          messageAt: entry.messageAt,
          code: singleError.code,
          reason: singleError.message ?? String(singleError),
        });
      }
    }
    return { seenTask, acceptedMessages };
  }
}

function withSkippedMalformed(result, skippedMalformedMessages) {
  if (!skippedMalformedMessages.length) return result;
  return { ...result, skippedMalformedMessages };
}

export function createTaskRouter(options = {}) {
  const registry = options.registry;
  const notifier = options.notifier;
  const bridge = options.bridge;
  const controlPlane = options.controlPlane ?? null;
  if (!registry || !notifier || !bridge) throw new Error("task router 需要 registry、notifier 和 bridge");
  const historyCount = Math.max(1, Math.min(50, Number(options.historyCount ?? 50)));
  const historyMaxPages = Math.max(1, Math.min(200, Number(options.historyMaxPages ?? 40)));
  const controlHistoryLookbackMs = Math.max(0, Number(options.controlHistoryLookbackMs ?? 15 * 60 * 1000));
  const fullScanResyncIntervalMs = Math.max(60_000, Number(options.fullScanResyncIntervalMs ?? 6 * 60 * 60 * 1000));
  const steadyStateLookbackMs = Math.max(controlHistoryLookbackMs, Number(options.steadyStateLookbackMs ?? 15 * 60 * 1000));
  const wakeLeaseMs = Math.max(1000, Number(options.wakeLeaseMs ?? 300000));
  const businessReminderIntervalMs = Math.max(60_000, Number(options.businessReminderIntervalMs ?? 12 * 60 * 60 * 1000));
  const now = typeof options.now === "function" ? options.now : () => new Date();
  const isMaintenanceActive = typeof options.isMaintenanceActive === "function"
    ? options.isMaintenanceActive
    : () => false;
  let lastCoveredNewestAt = null;
  let lastFullScanAt = null;
  let lastTaskSignature = "";

  function taskSignature(tasks) {
    return tasks.map((task) => `${task.taskId}:${task.generation}:${task.ledgerInitialized ? 1 : 0}`).sort().join("\0");
  }

  function historyBoundary(tasks) {
    const currentTime = now().getTime();
    const candidates = [currentTime - controlHistoryLookbackMs];
    for (const task of tasks) {
      for (const value of [task.lastSeenAt, task.lastAckedAt, task.createdAt]) {
        const timestamp = Date.parse(value ?? "");
        if (Number.isFinite(timestamp)) {
          candidates.push(timestamp);
          break;
        }
      }
    }
    const rawBoundary = Math.min(...candidates);
    const sig = taskSignature(tasks);
    const hasUninitialized = tasks.some((task) => !task.ledgerInitialized);
    const canUseIncremental = !hasUninitialized
      && lastFullScanAt !== null
      && lastCoveredNewestAt !== null
      && sig === lastTaskSignature
      && currentTime >= lastFullScanAt
      && currentTime - lastFullScanAt < fullScanResyncIntervalMs;
    if (!canUseIncremental) {
      return { boundary: rawBoundary, fullScan: true, taskSig: sig };
    }
    return {
      boundary: Math.max(rawBoundary, lastCoveredNewestAt - steadyStateLookbackMs),
      fullScan: false,
      taskSig: sig,
    };
  }

  async function readHistoryForScan(tasks) {
    const { boundary, fullScan, taskSig } = historyBoundary(tasks);
    const first = await notifier.readRecentMessages({ count: historyCount });
    const messagesByKey = new Map();
    for (const message of first.messages ?? []) messagesByKey.set(historyMessageKey(message), message);
    let pagesScanned = 1;
    let stopReason = "boundary_reached";
    let historyComplete = false;
    while (messagesByKey.size > 0) {
      const chronological = [...messagesByKey.values()]
        .filter((message) => messageTimestamp(message) !== null)
        .sort((left, right) => messageTimestamp(left) - messageTimestamp(right));
      const oldest = chronological[0];
      if (!oldest || messageTimestamp(oldest) <= boundary) {
        historyComplete = true;
        stopReason = "boundary_reached";
        break;
      }
      if (pagesScanned >= historyMaxPages) {
        stopReason = "page_limit_reached";
        break;
      }
      const anchor = messageSequence(oldest);
      if (anchor === null) {
        stopReason = "missing_receiver_local_anchor";
        break;
      }
      const page = await notifier.readRecentMessages({ count: historyCount, message_seq: anchor });
      pagesScanned += 1;
      let added = 0;
      for (const message of page.messages ?? []) {
        const key = historyMessageKey(message);
        if (messagesByKey.has(key)) continue;
        messagesByKey.set(key, message);
        added += 1;
      }
      if (added === 0) {
        historyComplete = true;
        stopReason = "history_exhausted";
        break;
      }
    }
    if (messagesByKey.size === 0) {
      historyComplete = true;
      stopReason = "history_empty";
    }
    const messages = [...messagesByKey.values()]
      .sort((left, right) => (messageTimestamp(left) ?? 0) - (messageTimestamp(right) ?? 0));
    const newestMessageTs = messages.length ? messageTimestamp(messages.at(-1)) : null;
    return {
      messages,
      scannedCount: messages.length,
      pagesScanned,
      historyComplete,
      stopReason,
      boundaryAt: new Date(boundary).toISOString(),
      _scanMeta: { fullScan, taskSig, newestMessageTs },
    };
  }

  async function scanTask(task, sharedHistory = null) {
    try {
      const history = sharedHistory ?? await notifier.readRecentMessages({ count: historyCount });
      const eligible = history.messages
        .filter((message) => eligibleMessage(task, message))
        .sort((left, right) => messageTimestamp(left) - messageTimestamp(right));
      const hasExistingPending = Array.isArray(task.pendingMessages) && task.pendingMessages.length > 0;
      let messagesToObserve = eligible;
      if (eligible.length && !task.ledgerInitialized) {
        const lastAckedAt = task.lastAckedAt === null ? null : Date.parse(task.lastAckedAt);
        const acknowledgedIndex = task.lastAckedSeq > 0
          ? eligible.findLastIndex((message) => messageSequence(message) === task.lastAckedSeq)
          : -1;
        messagesToObserve = acknowledgedIndex >= 0
          ? eligible.slice(acknowledgedIndex + 1)
          : eligible.filter((message) => lastAckedAt === null || messageTimestamp(message) >= lastAckedAt);
      }
      if (!messagesToObserve.length && !hasExistingPending) {
        return { taskId: task.taskId, outcome: "no_new_message", scannedCount: history.scannedCount };
      }
      const validMessages = [];
      const validInputs = [];
      const skippedMalformedMessages = [];
      for (const message of messagesToObserve) {
        const entry = buildObservedMessageInput(message);
        const malformedReason = validateObservedMessageInput(entry);
        if (malformedReason) {
          skippedMalformedMessages.push({
            messageSeq: entry.messageSeq,
            messageAt: entry.messageAt,
            code: "INVALID_ARGUMENT",
            reason: malformedReason,
          });
          continue;
        }
        validMessages.push(message);
        validInputs.push(entry);
      }
      let seenTask = task;
      let machineReceipts = [];
      let conversationReceipts = [];
      if (validMessages.length) {
        const observed = observeMessagesWithIsolation(
          registry,
          task,
          validMessages,
          validInputs,
          skippedMalformedMessages,
        );
        const acceptedMessages = observed.acceptedMessages;
        seenTask = observed.seenTask;
        if (!acceptedMessages.length || !seenTask) {
          if (!hasExistingPending) {
            return {
              taskId: task.taskId,
              outcome: "malformed_messages_skipped",
              scannedCount: history.scannedCount,
              skippedMalformedMessages,
            };
          }
          seenTask = task;
        } else {
          machineReceipts = controlPlane
            ? await controlPlane.acknowledgeBusinessMessages(acceptedMessages, "machine_received")
            : [];
          conversationReceipts = controlPlane
            ? await controlPlane.acknowledgeBusinessMessages(acceptedMessages, "conversation_received")
            : [];
        }
      } else if (!hasExistingPending) {
        return {
          taskId: task.taskId,
          outcome: "malformed_messages_skipped",
          scannedCount: history.scannedCount,
          skippedMalformedMessages,
        };
      }
      const pendingMessages = seenTask.pendingMessages
        .sort((left, right) => Date.parse(left.messageAt) - Date.parse(right.messageAt));
      const newMessages = pendingMessages
        .filter((message) => message.lastRemindedAt === null)
        .sort((left, right) => Date.parse(left.messageAt) - Date.parse(right.messageAt));
      const currentTime = now().getTime();
      const reminderMessages = pendingMessages
        .filter((message) => message.lastRemindedAt !== null)
        .filter((message) => currentTime - Date.parse(message.lastRemindedAt) >= businessReminderIntervalMs)
        .sort((left, right) => Date.parse(left.messageAt) - Date.parse(right.messageAt));
      const wakeMessages = [...newMessages, ...reminderMessages]
        .filter((message, index, source) => source.findIndex((candidate) => candidate.messageSeq === message.messageSeq) === index)
        .sort((left, right) => Date.parse(left.messageAt) - Date.parse(right.messageAt));
      if (!wakeMessages.length) {
        return withSkippedMalformed({
          taskId: task.taskId,
          outcome: pendingMessages.length ? "awaiting_ack" : "no_new_message",
          pendingCount: pendingMessages.length,
          scannedCount: history.scannedCount,
          machineReceipts,
          conversationReceipts,
        }, skippedMalformedMessages);
      }
      const pendingThroughMessage = wakeMessages.at(-1);
      const wakeBoundarySequence = pendingThroughMessage.messageSeq;
      const wakeBoundaryTime = pendingThroughMessage.messageAt;
      const wakeId = buildWakeId(seenTask, wakeMessages);
      const prompt = buildWakePrompt(seenTask, wakeMessages, newMessages, wakeId);
      const promptHash = crypto.createHash("sha256").update(prompt, "utf8").digest("hex");
      const currentTimeMs = now().getTime();
      const lastWakeAtMs = seenTask.lastWakeAt === null ? null : Date.parse(seenTask.lastWakeAt);
      const hasActiveSentWake = Array.isArray(seenTask.activeWakes)
        && seenTask.activeWakes.some((wake) => wake.status === "sent");
      const cooldownActive = hasActiveSentWake
        && lastWakeAtMs !== null
        && currentTimeMs < lastWakeAtMs + seenTask.wakeCooldownMs;
      let threadIdleVerified = false;
      if (cooldownActive && typeof bridge.inspectThread === "function") {
        try {
          const threadState = await bridge.inspectThread(seenTask.conversationId);
          threadIdleVerified = threadState?.status === "idle";
        } catch {
          threadIdleVerified = false;
        }
      }
      const lease = registry.acquireWakeLease({
        taskId: task.taskId,
        expectedGeneration: task.generation,
        leaseMs: wakeLeaseMs,
        messages: wakeMessages,
        wakeId,
        promptSha256: promptHash,
        threadIdleVerified,
      });
      if (!lease.acquired) {
        return withSkippedMalformed({
          taskId: task.taskId,
          outcome: lease.reason,
          pendingCount: pendingMessages.length,
          pendingMessageSeqs: wakeMessages.map((message) => message.messageSeq),
          newMessageSeqs: newMessages.map((message) => message.messageSeq),
          reminderMessageSeqs: reminderMessages.map((message) => message.messageSeq),
          pendingThroughSequence: wakeBoundarySequence,
          wakeId,
          machineReceipts,
          conversationReceipts,
        }, skippedMalformedMessages);
      }
      if (await isMaintenanceActive()) {
        registry.releaseWakeLease({
          taskId: task.taskId,
          expectedGeneration: task.generation,
          expectedWakeSentAt: lease.wakeSentAt,
          expectedWakeId: wakeId,
        });
        return withSkippedMalformed({
          taskId: task.taskId,
          outcome: "automation_paused",
          pendingCount: pendingMessages.length,
          pendingMessageSeqs: wakeMessages.map((message) => message.messageSeq),
          newMessageSeqs: newMessages.map((message) => message.messageSeq),
          reminderMessageSeqs: reminderMessages.map((message) => message.messageSeq),
          pendingThroughSequence: wakeBoundarySequence,
          wakeId,
          machineReceipts,
          conversationReceipts,
        }, skippedMalformedMessages);
      }
      let wake;
      try {
        wake = await bridge.wake({
          threadId: seenTask.conversationId,
          prompt,
          wakeId,
          taskId: seenTask.taskId,
          generation: seenTask.generation,
          localRole: seenTask.localRole,
          sourceMachine: seenTask.sourceMachine,
          targetMachine: seenTask.targetMachine,
          trustedPeerQq: seenTask.trustedPeerQq,
          pendingMessageSeqs: wakeMessages.map((message) => message.messageSeq),
          newMessageSeqs: newMessages.map((message) => message.messageSeq),
          reminderMessageSeqs: reminderMessages.map((message) => message.messageSeq),
          pendingThroughSequence: wakeBoundarySequence,
          pendingThroughTime: wakeBoundaryTime,
          promptSha256: promptHash,
        });
      } catch (error) {
        registry.releaseWakeLease({
          taskId: task.taskId,
          expectedGeneration: task.generation,
          expectedWakeSentAt: lease.wakeSentAt,
          expectedWakeId: wakeId,
        });
        return withSkippedMalformed({ taskId: task.taskId, outcome: "wake_failed", error: publicError(error), pendingMessageSeqs: wakeMessages.map((message) => message.messageSeq), newMessageSeqs: newMessages.map((message) => message.messageSeq), reminderMessageSeqs: reminderMessages.map((message) => message.messageSeq), pendingThroughSequence: wakeBoundarySequence, wakeId, machineReceipts, conversationReceipts }, skippedMalformedMessages);
      }
      if (wake.outcome === "accepted" || wake.outcome === "completed") {
        registry.confirmWakeSent({
          taskId: task.taskId,
          expectedGeneration: task.generation,
          expectedWakeSentAt: lease.wakeSentAt,
          expectedWakeId: wakeId,
        });
        return withSkippedMalformed({
          taskId: task.taskId,
          outcome: wake.outcome,
          pendingCount: pendingMessages.length,
          pendingMessageSeqs: wakeMessages.map((message) => message.messageSeq),
          newMessageSeqs: newMessages.map((message) => message.messageSeq),
          reminderMessageSeqs: reminderMessages.map((message) => message.messageSeq),
          pendingThroughSequence: wakeBoundarySequence,
          wakeId,
          turnId: wake.turn?.id ?? wake.turn?.turnId ?? null,
          machineReceipts,
          conversationReceipts,
        }, skippedMalformedMessages);
      }
      if (wake.outcome === "unknown" && wake.error?.outcomeUnknown) {
        registry.confirmWakeSent({
          taskId: task.taskId,
          expectedGeneration: task.generation,
          expectedWakeSentAt: lease.wakeSentAt,
          expectedWakeId: wakeId,
        });
        return withSkippedMalformed({
          taskId: task.taskId,
          outcome: "wake_unknown",
          pendingCount: pendingMessages.length,
          pendingMessageSeqs: wakeMessages.map((message) => message.messageSeq),
          newMessageSeqs: newMessages.map((message) => message.messageSeq),
          reminderMessageSeqs: reminderMessages.map((message) => message.messageSeq),
          pendingThroughSequence: wakeBoundarySequence,
          wakeId,
          error: wake.error,
          machineReceipts,
          conversationReceipts,
        }, skippedMalformedMessages);
      }
      registry.releaseWakeLease({
        taskId: task.taskId,
        expectedGeneration: task.generation,
        expectedWakeSentAt: lease.wakeSentAt,
        expectedWakeId: wakeId,
      });
      return withSkippedMalformed({
        taskId: task.taskId,
        outcome: wake.outcome === "busy" ? "thread_busy" : "thread_unavailable",
        pendingCount: pendingMessages.length,
        pendingMessageSeqs: pendingMessages.map((message) => message.messageSeq),
        newMessageSeqs: newMessages.map((message) => message.messageSeq),
        pendingThroughSequence: wakeBoundarySequence,
        wakeId,
        threadStatus: wake.status,
        machineReceipts,
        conversationReceipts,
      }, skippedMalformedMessages);
    } catch (error) {
      return { taskId: task.taskId, outcome: "scan_error", error: publicError(error) };
    }
  }

  async function scanOnce() {
    const tasks = registry.list({ status: "open" });
    const keepAlive = Boolean(controlPlane?.keepAlive());
    if (!tasks.length && !keepAlive) {
      return { scannedAt: new Date().toISOString(), openTaskCount: 0, keepAlive: false, wakeCount: 0, results: [] };
    }
    let history;
    try {
      history = await readHistoryForScan(tasks);
    } catch (error) {
      const failure = publicError(error);
      return {
        scannedAt: new Date().toISOString(),
        openTaskCount: tasks.length,
        keepAlive,
        wakeCount: 0,
        results: tasks.length
          ? tasks.map((task) => ({ taskId: task.taskId, outcome: "scan_error", error: failure }))
          : [{ taskId: "control-plane", outcome: "scan_error", error: failure }],
      };
    }
    const controlGroup = controlPlane ? await controlPlane.scanGroupHistory(history.messages) : null;
    const deliveryReconciliation = controlPlane?.reconcileOutgoingDeliveries
      ? await controlPlane.reconcileOutgoingDeliveries()
      : null;
    const ownerReplies = controlPlane ? await controlPlane.scanOwnerReplies() : null;
    const results = [];
    for (const task of tasks) results.push(await scanTask(task, history));
    const controlOk = !controlGroup || (controlGroup.outcome !== "control_scan_error" && !controlGroup.error);
    const tasksOk = results.every((result) => result.outcome !== "scan_error");
    const meta = history._scanMeta;
    if (controlOk && tasksOk && meta && history.stopReason !== "missing_receiver_local_anchor") {
      const canAdvanceAnchor = meta.fullScan || history.historyComplete === true;
      if (canAdvanceAnchor && meta.newestMessageTs !== null) {
        lastCoveredNewestAt = lastCoveredNewestAt === null
          ? meta.newestMessageTs
          : Math.max(lastCoveredNewestAt, meta.newestMessageTs);
      }
      if (meta.fullScan && meta.newestMessageTs !== null) {
        lastFullScanAt = now().getTime();
        lastTaskSignature = meta.taskSig;
      }
    }
    return {
      scannedAt: new Date().toISOString(),
      openTaskCount: tasks.length,
      keepAlive,
      wakeCount: results.filter((result) => result.outcome === "accepted" || result.outcome === "completed").length,
      results,
      history: {
        pagesScanned: history.pagesScanned,
        historyComplete: history.historyComplete,
        stopReason: history.stopReason,
        boundaryAt: history.boundaryAt,
      },
      controlPlane: { group: controlGroup, deliveries: deliveryReconciliation, ownerReplies },
    };
  }

  return { scanOnce, scanTask };
}
