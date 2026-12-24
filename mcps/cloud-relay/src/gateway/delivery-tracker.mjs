import { CATLINK_PEER_SYNC_ENTITY, DELIVERY_STAGES } from "../protocol.mjs";
import {
  DEFAULT_DELIVERY_TRACKER_MAX_LIFETIME_MS,
  DEFAULT_DELIVERY_TRACKER_POLL_MS,
  DEFAULT_DELIVERY_TRACKER_SLOW_POLL_MS,
  DEFAULT_DELIVERY_TRACKER_TIMEOUT_MS,
  MAX_TRACKERS_PER_ENTITY,
  OFFLINE_STATUS_CODES,
  TERMINAL_FAILED_DELIVERIES,
} from "./http-utils.mjs";

const RECOVERY_LOOKBACK_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_SLOW_POLL_BATCH = 20;
const RECOVERY_CONCURRENCY = 4;

function isNotFoundCoreError(err) {
  const code = String(err?.code ?? "").toLowerCase();
  const msg = String(err?.message ?? "").toLowerCase();
  return (
    code.includes("not_found") ||
    code.includes("404") ||
    msg.includes("not_found") ||
    msg.includes("message not found") ||
    msg.includes("不存在")
  );
}

function isTerminalTrackerStatus(status) {
  return status === "completed" || status === "expired";
}

/**
 * Restart-resilient two-tier delivery tracker for communication-core messages:
 * 1. Persists in-flight `catlink_msg_id <-> core_message_id` mappings into SQLite `delivery_trackers`.
 * 2. Tier 1 (0..timeoutMs, default 10m): active `communication_wait(until="any")` loop pushing real-time
 *    stage 4/5 updates (fanned out across ALL active cloud nodes) and `presence_update` hints.
 * 3. Tier 2 (timeoutMs..maxLifetimeMs, default 24h): releases the long-poll connection and checks remaining
 *    unfinished tasks fairly (ORDER BY updated_at_ms ASC) via a single low-power periodic `getMessageStatus`
 *    sweep (`slow_poll`), plus instant completion whenever an `owner_outbound` reply arrives.
 * 4. Startup recovery: reconciles both persisted `delivery_trackers` AND legacy pre-v1.5 non-terminal
 *    `state_tracks` rows carrying `meta.core_message_id`, immediately closing messages completed across restarts.
 */
export class CatLinkDeliveryTracker {
  #pool;
  #coreBridge;
  #broadcastWs;
  #ownerSyncEntity;
  #timeoutMs;
  #pollMs;
  #slowPollMs;
  #maxLifetimeMs;
  #closed = false;
  #generation = 0;
  #closeController = new AbortController();
  #activeDeliveryTrackers = new Set(); // AbortController
  #activeHotByMsgId = new Map(); // msgId -> trackerEntry
  #activeEntityTrackers = new Map(); // entityId -> Array<trackerEntry>
  #reconcilingMsgIds = new Set(); // Prevents overlapping startup & slow_poll reconcile on same msg_id
  #slowPollTimer = null;
  #slowPollRunning = false;
  #lastPruneAtMs = 0;
  #recoveryPromise = null;

  constructor({
    pool,
    coreBridge = null,
    broadcastWs,
    ownerSyncEntity = null,
    timeoutMs = DEFAULT_DELIVERY_TRACKER_TIMEOUT_MS,
    pollMs = DEFAULT_DELIVERY_TRACKER_POLL_MS,
    slowPollMs = DEFAULT_DELIVERY_TRACKER_SLOW_POLL_MS,
    maxLifetimeMs = DEFAULT_DELIVERY_TRACKER_MAX_LIFETIME_MS,
  }) {
    this.#pool = pool;
    this.#coreBridge = coreBridge ?? null;
    this.#broadcastWs = broadcastWs;
    this.#ownerSyncEntity = ownerSyncEntity ?? null;
    this.#timeoutMs = Math.max(500, Number(timeoutMs) || DEFAULT_DELIVERY_TRACKER_TIMEOUT_MS);
    this.#pollMs = Math.max(100, Math.min(45_000, Number(pollMs) || DEFAULT_DELIVERY_TRACKER_POLL_MS));
    this.#slowPollMs = Math.max(50, Number(slowPollMs) || DEFAULT_DELIVERY_TRACKER_SLOW_POLL_MS);
    this.#maxLifetimeMs = Math.max(
      this.#timeoutMs,
      Number(maxLifetimeMs) || DEFAULT_DELIVERY_TRACKER_MAX_LIFETIME_MS
    );
  }

  resetForStart() {
    this.#generation += 1;
    this.#closed = false;
    this.#slowPollRunning = false;
    this.#reconcilingMsgIds.clear();
    if (this.#closeController.signal.aborted) {
      this.#closeController = new AbortController();
    }
  }

  whenRecovered() {
    return this.#recoveryPromise ?? Promise.resolve({ recovered: 0, completed: 0, resumed: 0 });
  }

  emitPresenceUpdate({ entityId, msgId = null, phase = "idle", status = null, text = "", note = null }) {
    if (!entityId || this.#closed) return;
    const now = Date.now();
    this.#broadcastWs(
      {
        type: "presence_update",
        data: {
          entity_id: entityId,
          target_entity: entityId,
          phase,
          status: status ?? phase,
          text: typeof text === "string" ? text : "",
          note: note ?? (text || null),
          msg_id: msgId,
          last_msg_id: msgId,
          updated_at_ms: now,
        },
      },
      entityId
    );
  }

  #safeRingStoreCall(fn, fallback = null) {
    if (this.#pool.ringStore?.isClosed) return fallback;
    try {
      return fn();
    } catch {
      return fallback;
    }
  }

  #getOwnState(msgId) {
    const states = this.#safeRingStoreCall(() => this.#pool.ringStore.getStatesForMessage(msgId), []);
    if (!Array.isArray(states)) return null;
    return states.find((s) => s.reporter_peer === this.#pool.peerId) ?? null;
  }

  #isPersistedTerminal(msgId) {
    const existing = this.#safeRingStoreCall(() => this.#pool.ringStore.getDeliveryTracker(msgId), null);
    return Boolean(existing && isTerminalTrackerStatus(existing.status));
  }

  #reportTrack({ msgId, targetEntity, stage, ackSeq, result = null, note = null, coreMessageId, extraMeta = null }) {
    if (this.#pool.ringStore?.isClosed) {
      return { updated: false, tombstoned: false, current: null, sentNodeId: null, sentNodeIds: [] };
    }
    const isConv = typeof targetEntity === "string" && targetEntity.startsWith("conv:");
    const mirrorEntities = this.#ownerSyncEntity && isConv ? [CATLINK_PEER_SYNC_ENTITY] : null;
    const stateMeta = {
      ...(coreMessageId ? { core_message_id: coreMessageId } : {}),
      ...(isConv ? { conversation_entity: targetEntity } : {}),
      ...(extraMeta && typeof extraMeta === "object" ? extraMeta : {}),
    };
    return this.#pool.reportStateTrack({
      msgId,
      targetEntity,
      fromPeer: this.#pool.peerId,
      reporterPeer: this.#pool.peerId,
      stage,
      ackSeq,
      result,
      note,
      meta: stateMeta,
      fanoutAllNodes: true,
      mirrorEntities,
    });
  }

  #ensureSlowPollScheduled(gen = this.#generation) {
    if (this.#closed || gen !== this.#generation || !this.#coreBridge || this.#slowPollTimer) return;
    this.#slowPollTimer = setInterval(() => {
      void this.#tickSlowPoll().catch(() => {});
    }, this.#slowPollMs);
    this.#slowPollTimer.unref?.();
  }

  #stopSlowPollIfIdle() {
    if (!this.#slowPollTimer) return;
    const count = this.#safeRingStoreCall(() => this.#pool.ringStore.countSlowPollDeliveryTrackers(), 0);
    if (!count || count <= 0) {
      clearInterval(this.#slowPollTimer);
      this.#slowPollTimer = null;
    }
  }

  #finalizeExpiredRecord(rec, { note = "追踪已超时，请以最新回复为准" } = {}) {
    if (this.#closed) return;
    if (this.#isPersistedTerminal(rec.msg_id)) return;
    const ownState = this.#getOwnState(rec.msg_id);
    const alreadyTerminalState =
      ownState && ownState.stage === DELIVERY_STAGES.PROCESSED && (ownState.result === "done" || ownState.result === "failed");
    const prevAck = Math.max(Number(rec.processing_ack_seq ?? 0), Number(ownState?.ack_seq ?? 0));
    const finalAckSeq = Math.max(prevAck + 100, 100);
    const reachedStage4 = Boolean(rec.sent_stage4) || Number(ownState?.stage ?? 0) >= DELIVERY_STAGES.HOST_DELIVERED;
    if (!alreadyTerminalState) {
      this.#reportTrack({
        msgId: rec.msg_id,
        targetEntity: rec.target_entity,
        stage: DELIVERY_STAGES.PROCESSED,
        ackSeq: finalAckSeq,
        result: "failed",
        note,
        coreMessageId: rec.core_message_id,
        extraMeta: {
          failed_stage: reachedStage4 ? DELIVERY_STAGES.PROCESSED : DELIVERY_STAGES.HOST_DELIVERED,
        },
      });
    }
    this.#safeRingStoreCall(() =>
      this.#pool.ringStore.upsertDeliveryTracker({
        msg_id: rec.msg_id,
        core_message_id: rec.core_message_id,
        target_entity: rec.target_entity,
        core_target: rec.core_target ?? null,
        cursor: rec.cursor ?? null,
        sent_stage4: Boolean(rec.sent_stage4) || Number(ownState?.stage ?? 0) >= DELIVERY_STAGES.HOST_DELIVERED,
        processing_ack_seq: finalAckSeq,
        status: "expired",
        terminal_result: "failed",
        terminal_note: note,
        created_at_ms: rec.created_at_ms,
        updated_at_ms: Date.now(),
        expires_at_ms: rec.expires_at_ms ?? rec.created_at_ms + this.#maxLifetimeMs,
      })
    );
  }

  #completePersistedRecord(
    rec,
    {
      result = "done",
      note = null,
      phase = "idle",
      text = "",
      emitPresence = false,
      suppressIdle = false,
      failedStage = null,
      deliveryStatus = null,
    } = {}
  ) {
    if (this.#closed) return;
    const hot = this.#activeHotByMsgId.get(rec.msg_id);
    if (hot) {
      hot.complete({ result, note, phase, text, suppressIdle, emitPresence, failedStage, deliveryStatus });
      return;
    }
    if (this.#isPersistedTerminal(rec.msg_id)) return;

    const ownState = this.#getOwnState(rec.msg_id);
    const prevAck = Math.max(Number(rec.processing_ack_seq ?? 0), Number(ownState?.ack_seq ?? 0));
    const alreadyStage4 = Boolean(rec.sent_stage4) || Number(ownState?.stage ?? 0) >= DELIVERY_STAGES.HOST_DELIVERED;

    if (result === "done" && !alreadyStage4) {
      this.#reportTrack({
        msgId: rec.msg_id,
        targetEntity: rec.target_entity,
        stage: DELIVERY_STAGES.HOST_DELIVERED,
        ackSeq: 1,
        coreMessageId: rec.core_message_id,
      });
    }

    const finalAckSeq = Math.max(prevAck + 100, 100);
    const extraMeta =
      result === "failed"
        ? {
            failed_stage:
              Number.isInteger(failedStage)
                ? failedStage
                : alreadyStage4
                  ? DELIVERY_STAGES.PROCESSED
                  : DELIVERY_STAGES.HOST_DELIVERED,
            ...(deliveryStatus ? { delivery_status: deliveryStatus } : {}),
          }
        : null;
    this.#reportTrack({
      msgId: rec.msg_id,
      targetEntity: rec.target_entity,
      stage: DELIVERY_STAGES.PROCESSED,
      ackSeq: finalAckSeq,
      result,
      note,
      coreMessageId: rec.core_message_id,
      extraMeta,
    });

    this.#safeRingStoreCall(() =>
      this.#pool.ringStore.upsertDeliveryTracker({
        msg_id: rec.msg_id,
        core_message_id: rec.core_message_id,
        target_entity: rec.target_entity,
        core_target: rec.core_target ?? null,
        cursor: rec.cursor ?? null,
        sent_stage4: result === "done" || alreadyStage4,
        processing_ack_seq: finalAckSeq,
        status: "completed",
        terminal_result: result,
        terminal_note: note,
        created_at_ms: rec.created_at_ms,
        updated_at_ms: Date.now(),
        expires_at_ms: rec.expires_at_ms ?? rec.created_at_ms + this.#maxLifetimeMs,
      })
    );

    if (emitPresence && !(phase === "idle" && suppressIdle)) {
      this.emitPresenceUpdate({
        entityId: rec.target_entity,
        msgId: rec.msg_id,
        phase,
        status: result,
        text,
        note,
      });
    }
  }

  /**
   * Called when an assistant `owner_outbound` reply arrives for `entityId`.
   * Completes BOTH in-memory hot trackers AND persisted `slow_poll` trackers created at or before `replyCreatedAtMs`.
   */
  completeForEntity(entityId, { replyCreatedAtMs = Date.now(), note = "对方已回复" } = {}) {
    if (!entityId || this.#closed) return;
    const cutoffMs = Number(replyCreatedAtMs) || Date.now();
    const completedMsgIds = new Set();

    const list = this.#activeEntityTrackers.get(entityId);
    const remaining = [];
    const toCompleteHot = [];
    if (list && list.length > 0) {
      for (const entry of list) {
        if (entry.createdAtMs <= cutoffMs) toCompleteHot.push(entry);
        else remaining.push(entry);
      }
      if (remaining.length > 0) this.#activeEntityTrackers.set(entityId, remaining);
      else this.#activeEntityTrackers.delete(entityId);
    }

    const suppressIdle = remaining.length > 0;
    for (const entry of toCompleteHot) {
      completedMsgIds.add(entry.msgId);
      try {
        entry.complete({ result: "done", note, phase: "idle", text: "", suppressIdle });
      } catch {}
    }

    const persisted = this.#safeRingStoreCall(
      () => this.#pool.ringStore.listActiveDeliveryTrackersByEntity(entityId, { maxCreatedAtMs: cutoffMs }),
      []
    );
    for (const rec of persisted) {
      if (completedMsgIds.has(rec.msg_id)) continue;
      this.#completePersistedRecord(rec, {
        result: "done",
        note,
        phase: "idle",
        text: "",
        emitPresence: false,
        suppressIdle: true,
      });
    }
    this.#stopSlowPollIfIdle();
  }

  /**
   * Synchronizes tracker state when a terminal state track arrives externally
   * (via `POST /api/v1/messages/:id/state` or cloud `state_update`).
   */
  markExternalState(msgId, { stage, result = null, note = null, targetEntity = null, ackSeq = 0 } = {}) {
    if (!msgId) return;
    if (stage === DELIVERY_STAGES.PROCESSED && (result === "done" || result === "failed")) {
      const hot = this.#activeHotByMsgId.get(msgId);
      if (hot) {
        const othersRemaining = hot.cancelSilent();
        const entityId = targetEntity || hot.targetEntity || null;
        if (entityId && othersRemaining === 0) {
          this.emitPresenceUpdate({
            entityId,
            msgId,
            phase: "idle",
            status: result,
            text: "",
            note,
          });
        }
      }
      this.#safeRingStoreCall(() =>
        this.#pool.ringStore.completeDeliveryTracker(msgId, {
          status: "completed",
          terminalResult: result,
          terminalNote: note,
          sentStage4: result === "done",
          processingAckSeq: Math.max(0, Number(ackSeq) || 0),
        })
      );
      this.#stopSlowPollIfIdle();
    }
  }

  /**
   * Starts (or resumes) persisted tracking for a communication-core message.
   */
  track({
    msgId,
    targetEntity,
    coreMessageId,
    coreTarget = null,
    initialCursor = null,
    initialDelivered = false,
    initialProcessingAckSeq = 0,
    createdAtMs = Date.now(),
    expiresAtMs = null,
    hotDeadlineMs = null,
  }) {
    if (!this.#coreBridge || !coreMessageId || !msgId || this.#closed) return;
    if (this.#activeHotByMsgId.has(msgId)) return;
    if (this.#isPersistedTerminal(msgId)) return;

    const gen = this.#generation;
    const now = Date.now();
    const resolvedExpiresAtMs = Number(expiresAtMs) || createdAtMs + this.#maxLifetimeMs;
    const deadline = Number(hotDeadlineMs) || now + this.#timeoutMs;
    const ownState = this.#getOwnState(msgId);

    // If an ultra-fast assistant reply already landed before track() was invoked, complete immediately!
    if (
      ownState &&
      ownState.stage === DELIVERY_STAGES.PROCESSED &&
      (ownState.result === "done" || ownState.result === "failed")
    ) {
      this.#safeRingStoreCall(() =>
        this.#pool.ringStore.upsertDeliveryTracker({
          msg_id: msgId,
          core_message_id: coreMessageId,
          target_entity: targetEntity,
          core_target: coreTarget,
          cursor: initialCursor,
          sent_stage4: true,
          processing_ack_seq: Number(ownState.ack_seq ?? 100),
          status: "completed",
          terminal_result: ownState.result,
          terminal_note: ownState.note ?? null,
          created_at_ms: createdAtMs,
          updated_at_ms: now,
          expires_at_ms: resolvedExpiresAtMs,
        })
      );
      return;
    }

    const alreadyReplied = this.#safeRingStoreCall(
      () =>
        this.#pool.ringStore.hasNewerAssistantReply({
          logicalEntity: targetEntity,
          origMsgId: msgId,
          afterCreatedAtMs: createdAtMs,
        }),
      false
    );
    if (alreadyReplied && ownState?.result !== "processing") {
      this.#completePersistedRecord(
        {
          msg_id: msgId,
          core_message_id: coreMessageId,
          target_entity: targetEntity,
          core_target: coreTarget,
          cursor: initialCursor,
          sent_stage4: Boolean(initialDelivered),
          processing_ack_seq: Math.max(Number(initialProcessingAckSeq) || 0, Number(ownState?.ack_seq ?? 0)),
          created_at_ms: createdAtMs,
          expires_at_ms: resolvedExpiresAtMs,
        },
        { result: "done", note: "对方已回复", emitPresence: true }
      );
      return;
    }

    let sentStage4 = Boolean(initialDelivered) || Number(ownState?.stage ?? 0) >= DELIVERY_STAGES.HOST_DELIVERED;
    let processingAckSeq = Math.max(
      0,
      Number(initialProcessingAckSeq) || 0,
      ownState?.stage === DELIVERY_STAGES.PROCESSED ? Number(ownState.ack_seq ?? 0) : 0
    );
    let cursor = initialCursor;

    this.#safeRingStoreCall(() =>
      this.#pool.ringStore.upsertDeliveryTracker({
        msg_id: msgId,
        core_message_id: coreMessageId,
        target_entity: targetEntity,
        core_target: coreTarget,
        cursor,
        sent_stage4: sentStage4,
        processing_ack_seq: processingAckSeq,
        status: "active",
        created_at_ms: createdAtMs,
        updated_at_ms: now,
        expires_at_ms: resolvedExpiresAtMs,
      })
    );

    const ac = new AbortController();
    this.#activeDeliveryTrackers.add(ac);
    let finished = false;

    const removeSelfFromMaps = () => {
      if (this.#activeHotByMsgId.get(msgId) === trackerEntry) {
        this.#activeHotByMsgId.delete(msgId);
      }
      const curList = this.#activeEntityTrackers.get(targetEntity);
      if (!curList) return 0;
      const idx = curList.indexOf(trackerEntry);
      if (idx >= 0) curList.splice(idx, 1);
      if (curList.length === 0) {
        this.#activeEntityTrackers.delete(targetEntity);
        return 0;
      }
      return curList.length;
    };

    const persistProgress = (patch = {}) => {
      this.#safeRingStoreCall(() =>
        this.#pool.ringStore.updateDeliveryTrackerProgress(msgId, {
          cursor,
          sentStage4,
          processingAckSeq,
          ...patch,
          updatedAtMs: Date.now(),
        })
      );
    };

    const ensureStage4 = () => {
      if (sentStage4) return;
      sentStage4 = true;
      this.#reportTrack({
        msgId,
        targetEntity,
        stage: DELIVERY_STAGES.HOST_DELIVERED,
        ackSeq: 1,
        coreMessageId,
      });
      persistProgress({ sentStage4: true });
    };

    const complete = ({
      result = "done",
      note = null,
      phase = "idle",
      text = "",
      suppressIdle = false,
      emitPresence = true,
      failedStage = null,
      deliveryStatus = null,
    } = {}) => {
      if (finished) return;
      finished = true;
      const othersRemaining = removeSelfFromMaps();
      if (result === "done") ensureStage4();
      const latestOwnAck = Number(this.#getOwnState(msgId)?.ack_seq ?? 0);
      const finalAckSeq = Math.max(processingAckSeq, latestOwnAck) + 100;
      processingAckSeq = finalAckSeq;
      const extraMeta =
        result === "failed"
          ? {
              failed_stage:
                Number.isInteger(failedStage)
                  ? failedStage
                  : sentStage4
                    ? DELIVERY_STAGES.PROCESSED
                    : DELIVERY_STAGES.HOST_DELIVERED,
              ...(deliveryStatus ? { delivery_status: deliveryStatus } : {}),
            }
          : null;
      this.#reportTrack({
        msgId,
        targetEntity,
        stage: DELIVERY_STAGES.PROCESSED,
        ackSeq: finalAckSeq,
        result,
        note,
        coreMessageId,
        extraMeta,
      });
      this.#safeRingStoreCall(() =>
        this.#pool.ringStore.completeDeliveryTracker(msgId, {
          status: "completed",
          terminalResult: result,
          terminalNote: note,
          sentStage4: sentStage4 || result === "done",
          processingAckSeq: finalAckSeq,
          updatedAtMs: Date.now(),
        })
      );
      if (emitPresence && !(phase === "idle" && (suppressIdle || othersRemaining > 0))) {
        this.emitPresenceUpdate({
          entityId: targetEntity,
          msgId,
          phase,
          status: result,
          text,
          note,
        });
      }
      try { ac.abort(); } catch {}
      this.#stopSlowPollIfIdle();
    };

    const handoffToSlowPollOrExpire = () => {
      if (this.#closed || gen !== this.#generation || this.#isPersistedTerminal(msgId)) return;
      if (Date.now() < resolvedExpiresAtMs) {
        persistProgress({ status: "slow_poll" });
        this.#ensureSlowPollScheduled(gen);
      } else {
        this.#finalizeExpiredRecord({
          msg_id: msgId,
          core_message_id: coreMessageId,
          target_entity: targetEntity,
          core_target: coreTarget,
          cursor,
          sent_stage4: sentStage4,
          processing_ack_seq: processingAckSeq,
          created_at_ms: createdAtMs,
          expires_at_ms: resolvedExpiresAtMs,
        });
      }
    };

    const demoteToSlowPoll = () => {
      if (finished || this.#closed) return;
      finished = true;
      removeSelfFromMaps();
      handoffToSlowPollOrExpire();
      try { ac.abort(); } catch {}
    };

    const cancelSilent = () => {
      if (finished) return 0;
      finished = true;
      const othersRemaining = removeSelfFromMaps();
      try { ac.abort(); } catch {}
      return othersRemaining;
    };

    const trackerEntry = { msgId, targetEntity, coreMessageId, createdAtMs, ac, complete, demoteToSlowPoll, cancelSilent };
    this.#activeHotByMsgId.set(msgId, trackerEntry);
    const entityList = this.#activeEntityTrackers.get(targetEntity) ?? [];
    entityList.push(trackerEntry);
    while (entityList.length > MAX_TRACKERS_PER_ENTITY) {
      const oldest = entityList.shift();
      try { oldest?.demoteToSlowPoll(); } catch {}
    }
    this.#activeEntityTrackers.set(targetEntity, entityList);

    (async () => {
      let consecutiveIdleProbes = 0;
      let idleHintEmitted = false;
      let emptyLoopStreak = 0;
      let transientErrorStreak = 0;

      const isStale = () => finished || this.#closed || gen !== this.#generation || ac.signal.aborted;

      const sleepAbortable = (ms) =>
        new Promise((resolve) => {
          if (isStale()) return resolve();
          const t = setTimeout(resolve, ms);
          t.unref?.();
          ac.signal.addEventListener("abort", () => { clearTimeout(t); resolve(); }, { once: true });
        });

      const processEvents = (events) => {
        for (const ev of events) {
          if (!ev || typeof ev !== "object" || isStale()) continue;
          const kind = ev.kind;
          const data = ev.data && typeof ev.data === "object" ? ev.data : {};

          if (kind === "delivery") {
            const st = data.status;
            if (st === "accepted") {
              ensureStage4();
              this.emitPresenceUpdate({
                entityId: targetEntity,
                msgId,
                phase: "thinking",
                status: "thinking",
                text: "已送达，对方正在准备回复...",
              });
            } else if (TERMINAL_FAILED_DELIVERIES.has(st)) {
              complete({
                result: "failed",
                note: data.error?.message || st,
                phase: st === "failed_before_send" ? "offline" : "idle",
                text:
                  st === "failed_before_send"
                    ? "对方离线或投递失败"
                    : st === "unsupported"
                      ? "目标当前不支持此投递方式"
                      : "投递超时未送达",
                failedStage: DELIVERY_STAGES.HOST_DELIVERED,
                deliveryStatus: st,
              });
              return true;
            } else if (st === "unknown") {
              this.emitPresenceUpdate({
                entityId: targetEntity,
                msgId,
                phase: "queued",
                status: "unknown",
                text: "投递结果确认中...",
              });
            }
          } else if (kind === "processing") {
            const proc = data.processing;
            const note = typeof data.note === "string" && data.note.trim() ? data.note.trim() : null;
            if (proc === "processing") {
              ensureStage4();
              const latestOwnAck = Number(this.#getOwnState(msgId)?.ack_seq ?? 0);
              processingAckSeq = Math.max(processingAckSeq, latestOwnAck) + 1;
              consecutiveIdleProbes = 0;
              idleHintEmitted = false;
              this.#reportTrack({
                msgId,
                targetEntity,
                stage: DELIVERY_STAGES.PROCESSED,
                ackSeq: processingAckSeq,
                result: "processing",
                note,
                coreMessageId,
              });
              persistProgress({ sentStage4: true, processingAckSeq });
              this.emitPresenceUpdate({
                entityId: targetEntity,
                msgId,
                phase: "typing",
                status: "processing",
                text: note || "对方正在处理中...",
                note,
              });
            } else if (proc === "done") {
              complete({
                result: "done",
                note,
                phase: "done_no_reply",
                text: note || "已阅并处理完成",
              });
              return true;
            } else if (proc === "failed") {
              complete({
                result: "failed",
                note: note || "处理失败",
                phase: "idle",
                text: note || "处理失败",
                failedStage: DELIVERY_STAGES.PROCESSED,
              });
              return true;
            }
          } else if (kind === "reply") {
            complete({ result: "done", note: "对方已回复", phase: "idle", text: "" });
            return true;
          }
        }
        return finished;
      };

      try {
        while (!isStale() && Date.now() < deadline) {
          const pollSlice = idleHintEmitted ? Math.min(30_000, this.#pollMs * 2) : this.#pollMs;
          const remaining = Math.min(pollSlice, Math.max(100, deadline - Date.now()));
          let res;
          try {
            res = await this.#coreBridge.waitForMessageStatus({
              messageId: coreMessageId,
              afterCursor: cursor,
              waitMs: remaining,
              until: "any",
              signal: ac.signal,
            });
            transientErrorStreak = 0;
          } catch (err) {
            if (isStale()) return;
            transientErrorStreak += 1;
            const errCode = String(err?.code ?? err?.cause?.code ?? "");
            const isRestartRefused =
              errCode === "ECONNREFUSED" ||
              errCode === "CORE_UNAVAILABLE" ||
              /ECONNREFUSED|fetch failed/i.test(String(err?.message ?? ""));
            const maxTransient = isRestartRefused ? 10 : 3;
            if (transientErrorStreak >= maxTransient) throw err;
            await sleepAbortable(Math.min(2_500, 600 * transientErrorStreak));
            continue;
          }
          if (isStale() || this.#isPersistedTerminal(msgId)) return;
          if (res?.next_cursor && res.next_cursor !== cursor) {
            cursor = res.next_cursor;
            persistProgress({ cursor });
          }

          const events = Array.isArray(res?.events) ? res.events : [];
          if (events.length > 0) {
            consecutiveIdleProbes = 0;
            emptyLoopStreak = 0;
            if (processEvents(events)) return;
            continue;
          }

          const legacyDelivery = res?.message?.delivery_status ?? res?.delivery?.status ?? null;
          const legacyProc = res?.message?.processing ?? null;
          const legacyNote = res?.message?.processing_note ?? null;
          if (legacyDelivery || (legacyProc && legacyProc !== "pending")) {
            emptyLoopStreak = 0;
            const synth = [];
            if (legacyDelivery) synth.push({ kind: "delivery", data: { status: legacyDelivery } });
            if (legacyProc && legacyProc !== "pending") {
              synth.push({ kind: "processing", data: { processing: legacyProc, note: legacyNote } });
            }
            if (synth.length > 0 && processEvents(synth)) return;
          }

          if (!res?.timed_out) {
            emptyLoopStreak += 1;
            await sleepAbortable(Math.min(2_000, 300 * emptyLoopStreak));
            continue;
          }
          emptyLoopStreak = 0;

          if (coreTarget && !isStale()) {
            const statusRes = await this.#coreBridge
              .getConversationStatus({ target: coreTarget, signal: ac.signal })
              .catch(() => null);
            if (isStale() || this.#isPersistedTerminal(msgId)) return;

            const isOffline =
              statusRes &&
              (statusRes.host_online === false ||
                statusRes.conversation_exists === false ||
                statusRes.can_deliver === false ||
                OFFLINE_STATUS_CODES.has(statusRes.code));

            if (isOffline) {
              this.emitPresenceUpdate({
                entityId: targetEntity,
                msgId,
                phase: "offline",
                status: "offline",
                text: "对方当前不在线",
              });
              consecutiveIdleProbes += 1;
              if (consecutiveIdleProbes >= 2 && !sentStage4) break;
            } else if (statusRes?.conversation_running === true) {
              consecutiveIdleProbes = 0;
              idleHintEmitted = false;
              this.emitPresenceUpdate({
                entityId: targetEntity,
                msgId,
                phase: processingAckSeq > 0 ? "typing" : "thinking",
                status: processingAckSeq > 0 ? "processing" : "thinking",
                text: processingAckSeq > 0 ? "对方正在处理中..." : "对方正在思考中...",
              });
            } else if (sentStage4 && statusRes?.conversation_running === "unknown") {
              this.emitPresenceUpdate({
                entityId: targetEntity,
                msgId,
                phase: processingAckSeq > 0 ? "typing" : "thinking",
                status: "thinking",
                text: "已送达，等待对方响应...",
              });
            } else if (sentStage4 && statusRes && statusRes.conversation_running === false) {
              consecutiveIdleProbes += 1;
              if (consecutiveIdleProbes >= 2) {
                const msgSnap = await this.#coreBridge
                  .getMessageStatus({ messageId: coreMessageId, signal: ac.signal })
                  .catch(() => null);
                if (isStale() || this.#isPersistedTerminal(msgId)) return;
                const finalProc = msgSnap?.message?.processing ?? null;
                const snapDelivery = msgSnap?.delivery?.status ?? msgSnap?.message?.delivery_status ?? null;
                if (finalProc === "done" || finalProc === "failed") {
                  complete({
                    result: finalProc,
                    note: msgSnap?.message?.processing_note ?? null,
                    phase: finalProc === "done" ? "done_no_reply" : "idle",
                    text: finalProc === "done" ? msgSnap?.message?.processing_note || "已阅并处理完成" : "处理失败",
                    ...(finalProc === "failed" ? { failedStage: DELIVERY_STAGES.PROCESSED } : {}),
                  });
                  return;
                }
                if (TERMINAL_FAILED_DELIVERIES.has(snapDelivery)) {
                  complete({
                    result: "failed",
                    note: snapDelivery,
                    phase: "idle",
                    text: "投递失败",
                    failedStage: DELIVERY_STAGES.HOST_DELIVERED,
                    deliveryStatus: snapDelivery,
                  });
                  return;
                }
                if (!idleHintEmitted) {
                  idleHintEmitted = true;
                  this.emitPresenceUpdate({
                    entityId: targetEntity,
                    msgId,
                    phase: "done_no_reply",
                    status: "done_no_reply",
                    text: "对方已收到消息，当前暂无新回复",
                  });
                }
              }
            }
          }
        }

        if (!isStale() && !this.#isPersistedTerminal(msgId)) {
          const finalSnap = await this.#coreBridge
            .getMessageStatus({ messageId: coreMessageId, signal: ac.signal })
            .catch(() => null);
          if (isStale() || this.#isPersistedTerminal(msgId)) return;
          const finalProc = finalSnap?.message?.processing ?? null;
          const snapDelivery = finalSnap?.delivery?.status ?? finalSnap?.message?.delivery_status ?? null;
          if (finalProc === "done" || finalProc === "failed") {
            complete({
              result: finalProc,
              note: finalSnap?.message?.processing_note ?? null,
              phase: finalProc === "done" ? "done_no_reply" : "idle",
              text: finalProc === "done" ? finalSnap?.message?.processing_note || "已阅并处理完成" : "处理失败",
              ...(finalProc === "failed" ? { failedStage: DELIVERY_STAGES.PROCESSED } : {}),
            });
            return;
          }
          if (TERMINAL_FAILED_DELIVERIES.has(snapDelivery)) {
            complete({
              result: "failed",
              note: snapDelivery,
              phase: "idle",
              text: "投递失败",
              failedStage: DELIVERY_STAGES.HOST_DELIVERED,
              deliveryStatus: snapDelivery,
            });
            return;
          }
        }

        if (!isStale()) {
          const othersRemaining = removeSelfFromMaps();
          if (othersRemaining === 0) {
            this.emitPresenceUpdate({ entityId: targetEntity, msgId, phase: "idle", status: "timeout", text: "" });
          }
          handoffToSlowPollOrExpire();
        }
      } catch {
        if (!isStale()) {
          const othersRemaining = removeSelfFromMaps();
          if (othersRemaining === 0) {
            this.emitPresenceUpdate({ entityId: targetEntity, msgId, phase: "idle", status: "error", text: "" });
          }
          handoffToSlowPollOrExpire();
        }
      } finally {
        this.#activeDeliveryTrackers.delete(ac);
        removeSelfFromMaps();
      }
    })();
  }

  /**
   * Reconciles a single persisted or legacy unfinished record against communication-core.
   */
  async #reconcileSingleRecord(
    rec,
    { allowHotResume = false, gen = this.#generation, signal = this.#closeController.signal } = {}
  ) {
    if (this.#closed || gen !== this.#generation || signal?.aborted || !this.#coreBridge) return "skipped";
    if (this.#activeHotByMsgId.has(rec.msg_id)) return "resumed_hot";
    if (this.#reconcilingMsgIds.has(rec.msg_id)) return "skipped";
    if (this.#isPersistedTerminal(rec.msg_id)) return "skipped";

    this.#reconcilingMsgIds.add(rec.msg_id);
    try {
      const now = Date.now();
      const expiresAtMs = Number(rec.expires_at_ms) || rec.created_at_ms + this.#maxLifetimeMs;
      const hotDeadlineMs = rec.created_at_ms + this.#timeoutMs;

      let snap = null;
      try {
        snap = await this.#coreBridge.getMessageStatus({
          messageId: rec.core_message_id,
          signal,
        });
      } catch (err) {
        if (this.#closed || gen !== this.#generation || signal?.aborted) return "skipped";
        if (this.#isPersistedTerminal(rec.msg_id)) return "skipped";

        if (isNotFoundCoreError(err)) {
          const hasReply = this.#safeRingStoreCall(
            () =>
              this.#pool.ringStore.hasNewerAssistantReply({
                logicalEntity: rec.target_entity,
                origMsgId: rec.msg_id,
                afterCreatedAtMs: rec.created_at_ms,
              }),
            false
          );
          if (hasReply) {
            this.#completePersistedRecord(rec, { result: "done", note: "对方已回复", emitPresence: false });
            return "completed";
          }
          this.#finalizeExpiredRecord(rec, { note: "核心记录已清理，请以最新回复为准" });
          return "expired";
        }

        if (now < expiresAtMs) {
          this.#safeRingStoreCall(() =>
            this.#pool.ringStore.upsertDeliveryTracker({
              ...rec,
              status: "slow_poll",
              updated_at_ms: now,
              expires_at_ms: expiresAtMs,
            })
          );
          this.#ensureSlowPollScheduled(gen);
          return "slow_poll";
        }
        this.#finalizeExpiredRecord(rec);
        return "expired";
      }

      if (this.#closed || gen !== this.#generation) return "skipped";
      if (this.#isPersistedTerminal(rec.msg_id)) return "skipped";

      const proc = snap?.message?.processing ?? null;
      const procNote =
        typeof snap?.message?.processing_note === "string" && snap.message.processing_note.trim()
          ? snap.message.processing_note.trim()
          : null;
      const deliveryStatus = snap?.delivery?.status ?? snap?.message?.delivery_status ?? null;

      if (proc === "done" || proc === "failed") {
        this.#completePersistedRecord(rec, {
          result: proc,
          note: procNote ?? (proc === "failed" ? "处理失败" : null),
          phase: proc === "done" ? "done_no_reply" : "idle",
          text: proc === "done" ? procNote || "已阅并处理完成" : procNote || "处理失败",
          emitPresence: false,
          ...(proc === "failed" ? { failedStage: DELIVERY_STAGES.PROCESSED } : {}),
        });
        return "completed";
      }

      if (TERMINAL_FAILED_DELIVERIES.has(deliveryStatus)) {
        this.#completePersistedRecord(rec, {
          result: "failed",
          note: snap?.delivery?.error?.message || deliveryStatus,
          phase: "idle",
          text: "投递失败",
          emitPresence: false,
          failedStage: DELIVERY_STAGES.HOST_DELIVERED,
          deliveryStatus,
        });
        return "completed";
      }

      const ownState = this.#getOwnState(rec.msg_id);
      let sentStage4 = Boolean(rec.sent_stage4) || Number(ownState?.stage ?? 0) >= DELIVERY_STAGES.HOST_DELIVERED;
      let processingAckSeq = Math.max(
        0,
        Number(rec.processing_ack_seq ?? 0),
        ownState?.stage === DELIVERY_STAGES.PROCESSED ? Number(ownState.ack_seq ?? 0) : 0
      );

      if (deliveryStatus === "accepted" && !sentStage4) {
        sentStage4 = true;
        this.#reportTrack({
          msgId: rec.msg_id,
          targetEntity: rec.target_entity,
          stage: DELIVERY_STAGES.HOST_DELIVERED,
          ackSeq: 1,
          coreMessageId: rec.core_message_id,
        });
      }

      if (proc === "processing") {
        const noteChanged = Boolean(procNote && procNote !== ownState?.note);
        if (processingAckSeq === 0 || ownState?.stage !== DELIVERY_STAGES.PROCESSED || noteChanged) {
          processingAckSeq += 1;
          this.#reportTrack({
            msgId: rec.msg_id,
            targetEntity: rec.target_entity,
            stage: DELIVERY_STAGES.PROCESSED,
            ackSeq: processingAckSeq,
            result: "processing",
            note: procNote,
            coreMessageId: rec.core_message_id,
          });
        }
      }

      const hasReply = this.#safeRingStoreCall(
        () =>
          this.#pool.ringStore.hasNewerAssistantReply({
            logicalEntity: rec.target_entity,
            origMsgId: rec.msg_id,
            afterCreatedAtMs: rec.created_at_ms,
          }),
        false
      );
      if (hasReply && (proc !== "processing" || now >= expiresAtMs)) {
        this.#completePersistedRecord(
          { ...rec, sent_stage4: sentStage4, processing_ack_seq: processingAckSeq },
          { result: "done", note: "对方已回复", emitPresence: false }
        );
        return "completed";
      }

      if (now >= expiresAtMs) {
        this.#finalizeExpiredRecord({ ...rec, sent_stage4: sentStage4, processing_ack_seq: processingAckSeq });
        return "expired";
      }

      if (allowHotResume && now < hotDeadlineMs) {
        if (this.#isPersistedTerminal(rec.msg_id)) return "skipped";
        this.track({
          msgId: rec.msg_id,
          targetEntity: rec.target_entity,
          coreMessageId: rec.core_message_id,
          coreTarget: rec.core_target ?? null,
          initialCursor: rec.cursor ?? null,
          initialDelivered: sentStage4,
          initialProcessingAckSeq: processingAckSeq,
          createdAtMs: rec.created_at_ms,
          expiresAtMs,
          hotDeadlineMs,
        });
        return "resumed_hot";
      }

      this.#safeRingStoreCall(() =>
        this.#pool.ringStore.upsertDeliveryTracker({
          ...rec,
          sent_stage4: sentStage4,
          processing_ack_seq: processingAckSeq,
          status: "slow_poll",
          updated_at_ms: now,
          expires_at_ms: expiresAtMs,
        })
      );
      this.#ensureSlowPollScheduled(gen);
      return "slow_poll";
    } finally {
      this.#reconcilingMsgIds.delete(rec.msg_id);
    }
  }

  async #tickSlowPoll() {
    const gen = this.#generation;
    const runSignal = this.#closeController.signal;
    if (this.#closed || !this.#coreBridge || this.#slowPollRunning) return;
    this.#slowPollRunning = true;
    try {
      const now = Date.now();
      if (now - this.#lastPruneAtMs >= 3_600_000) {
        this.#lastPruneAtMs = now;
        this.#safeRingStoreCall(() => this.#pool.ringStore.pruneDeliveryTrackers(now - RECOVERY_LOOKBACK_MS));
      }
      const slowItems = this.#safeRingStoreCall(
        () => this.#pool.ringStore.listSlowPollDeliveryTrackers({ limit: MAX_SLOW_POLL_BATCH }),
        []
      );
      if (!Array.isArray(slowItems) || slowItems.length === 0) {
        this.#stopSlowPollIfIdle();
        return;
      }
      for (const rec of slowItems) {
        if (this.#closed || gen !== this.#generation || runSignal.aborted) break;
        await this.#reconcileSingleRecord(rec, { allowHotResume: false, gen, signal: runSignal });
      }
      if (!this.#closed && gen === this.#generation) {
        this.#stopSlowPollIfIdle();
      }
    } finally {
      if (gen === this.#generation) {
        this.#slowPollRunning = false;
      }
    }
  }

  /**
   * Non-blocking startup reconciliation pass across persisted trackers and legacy pre-v1.5 state_tracks.
   */
  recoverOnStartup() {
    const gen = this.#generation;
    const runSignal = this.#closeController.signal;
    if (!this.#coreBridge || this.#closed) {
      this.#recoveryPromise = Promise.resolve({ recovered: 0, completed: 0, resumed: 0 });
      return this.#recoveryPromise;
    }

    const task = (async () => {
      const candidates = new Map();
      const persistedActive = this.#safeRingStoreCall(
        () => this.#pool.ringStore.listActiveDeliveryTrackers({ limit: 200 }),
        []
      );
      for (const rec of persistedActive) candidates.set(rec.msg_id, rec);

      const minUpdated = Date.now() - RECOVERY_LOOKBACK_MS;
      const legacyTracks = this.#safeRingStoreCall(
        () =>
          this.#pool.ringStore.listUnfinishedCoreStateTracks({
            reporterPeer: this.#pool.peerId,
            minUpdatedAtMs: minUpdated,
            limit: 100,
          }),
        []
      );
      for (const st of legacyTracks) {
        if (candidates.has(st.msg_id)) continue;
        const parts = typeof st.target_entity === "string" && st.target_entity.startsWith("conv:")
          ? st.target_entity.split(":")
          : [];
        const inferredTarget =
          parts.length >= 4
            ? {
                machine_id: parts[1],
                host: parts[2],
                surface: this.#coreBridge.getKnownSurface?.(st.target_entity, "desktop") ?? "desktop",
                conversation_id: parts.slice(3).join(":"),
              }
            : null;
        candidates.set(st.msg_id, {
          msg_id: st.msg_id,
          core_message_id: st.core_message_id,
          target_entity: st.target_entity,
          core_target: inferredTarget,
          cursor: null,
          sent_stage4: st.stage >= DELIVERY_STAGES.HOST_DELIVERED,
          processing_ack_seq: st.stage === DELIVERY_STAGES.PROCESSED ? st.ack_seq : 0,
          status: "slow_poll",
          created_at_ms: st.created_at_ms,
          updated_at_ms: st.updated_at_ms,
          expires_at_ms: st.created_at_ms + this.#maxLifetimeMs,
        });
      }

      const items = [...candidates.values()];
      let completed = 0;
      let resumed = 0;
      let idx = 0;

      const worker = async () => {
        while (!this.#closed && gen === this.#generation && !runSignal.aborted) {
          const curIdx = idx++;
          if (curIdx >= items.length) break;
          const outcome = await this.#reconcileSingleRecord(items[curIdx], {
            allowHotResume: true,
            gen,
            signal: runSignal,
          });
          if (outcome === "completed") completed += 1;
          else if (outcome === "resumed_hot" || outcome === "slow_poll") resumed += 1;
        }
      };

      const workers = [];
      const count = Math.min(RECOVERY_CONCURRENCY, items.length);
      for (let i = 0; i < count; i++) workers.push(worker());
      await Promise.allSettled(workers);

      if (!this.#closed && gen === this.#generation) {
        const pruneNow = Date.now();
        this.#lastPruneAtMs = pruneNow;
        this.#safeRingStoreCall(() => this.#pool.ringStore.pruneDeliveryTrackers(pruneNow - RECOVERY_LOOKBACK_MS));
        this.#stopSlowPollIfIdle();
      }

      return { recovered: items.length, completed, resumed };
    })();

    this.#recoveryPromise = task;
    return task;
  }

  close() {
    this.#generation += 1;
    this.#closed = true;
    this.#slowPollRunning = false;
    this.#reconcilingMsgIds.clear();
    try { this.#closeController.abort(); } catch {}
    if (this.#slowPollTimer) {
      clearInterval(this.#slowPollTimer);
      this.#slowPollTimer = null;
    }
    for (const ac of [...this.#activeDeliveryTrackers]) {
      try { ac.abort(); } catch {}
    }
    this.#activeDeliveryTrackers.clear();
    this.#activeHotByMsgId.clear();
    this.#activeEntityTrackers.clear();
  }
}
