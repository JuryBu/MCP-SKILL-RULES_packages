/**
 * SuperSwarm MCP Runner 核心调度编排引擎。
 * 严格实现 docs/PROTOCOL_CONTRACT_V02.md 第 4 节全量状态机与防双投/防双活不变量：
 * - register -> 启动首拍 reconcile_query 核对本地非终态账本（全部单任务入队串行并正确恢复槽位占用）；
 * - 严格递增 heartbeat_seq + 真实物理可用内存熔断 + drain 排空（归零前补发末拍确认心跳）；
 * - 活跃页 steer_dispatches 异步入队不阻塞心跳，与关页后 follow_up 唯一互斥且强亲和原 Runner；
 * - 每条消息级 (task_id, lease_generation, message_seq, op_id) 两阶段 begin_send 持久门控；
 * - 一旦发出 begin_send 后遇网络断流/超时或重放返回既有许可，严守 Fail-Closed 报 reconcile_unknown，绝不二次点击或谎报 dispatch_failed。
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  ACTION_KINDS,
  DEFAULTS,
  ERROR_CODES,
  GEMINI_MODES,
  MACHINE_ROLES,
  PROGRESS_PHASES,
  RECONCILE_ACTIONS,
} from '../constants.mjs';
import { SlotPausedError } from '../browser/gemini-driver.mjs';
import { sanitizeStringValue } from '../storage/event-logger.mjs';
import { TERMINAL_STATUSES } from '../storage/runner-ledger.mjs';

const SAFE_TASK_ID_PATTERN = /^[a-zA-Z0-9._-]{1,128}$/;

function normalizeTerminalStatus(raw, fallback = 'released') {
  const s = String(raw ?? '').trim().toLowerCase();
  return TERMINAL_STATUSES.has(s) ? s : fallback;
}

function isExplicitTaskTerminalStatus(raw) {
  const s = String(raw ?? '').trim().toLowerCase();
  return s === 'completed' || s === 'cancelled' || s === 'failed' || s === 'expired';
}

const SESSION_RENEW_CODES = new Set([
  'SESSION_RENEW_REQUIRED',
  'SESSION_SUPERSEDED',
]);

/**
 * 提取网关错误响应中的显式业务错误码（兼容顶层字段及 RC6/S2.4 的 payload.error.code 嵌套结构）。
 */
export function extractGatewayErrorCode(errOrResp) {
  if (!errOrResp || typeof errOrResp !== 'object') return null;
  const candidates = [
    errOrResp.payload?.error?.code,
    errOrResp.payload?.code,
    typeof errOrResp.payload?.error === 'string' ? errOrResp.payload.error : null,
    errOrResp.payload?.reason,
    errOrResp.error?.code,
    errOrResp.code,
    typeof errOrResp.error === 'string' ? errOrResp.error : null,
    errOrResp.reason,
  ];
  for (const val of candidates) {
    if (typeof val === 'string' && val.trim()) {
      return val.trim().toUpperCase();
    }
  }
  return null;
}

/**
 * 判定响应或异常是否明确要求重新注册会话：
 * - 命中 SESSION_RENEW_REQUIRED / SESSION_SUPERSEDED 必返回 true；
 * - 若携带明确非会话业务码（如 409 STALE_GENERATION、403 RUNNER_FORBIDDEN 等），严禁误触发全会话重注册；
 * - 未携带显式业务码时，向下兼容裸 HTTP 401 / 409。
 */
export function isSessionRenewRequired(errOrResp) {
  if (!errOrResp || typeof errOrResp !== 'object') return false;
  const explicitCode = extractGatewayErrorCode(errOrResp);
  if (explicitCode) {
    return SESSION_RENEW_CODES.has(explicitCode);
  }
  return errOrResp.statusCode === 401 || errOrResp.statusCode === 409;
}

export class RunnerEngine {
  constructor({
    config,
    gateway,
    ledger,
    memoryGuard,
    jobLauncher,
    chromePool,
    driver,
    eventLogger,
    hooks = {},
    fastEmptyPullThresholdMs = 500,
    fastEmptyPullBackoffMs = 1000,
  }) {
    this.config = config;
    this.gateway = gateway;
    this.ledger = ledger;
    this.memoryGuard = memoryGuard;
    this.jobLauncher = jobLauncher;
    this.chromePool = chromePool;
    this.driver = driver;
    this.eventLogger = eventLogger;
    this.hooks = hooks;
    this.fastEmptyPullThresholdMs = Math.max(0, Number(fastEmptyPullThresholdMs) || 0);
    this.fastEmptyPullBackoffMs = Math.max(0, Number(fastEmptyPullBackoffMs) || 0);

    this.bootInstanceId = `boot_${crypto.randomUUID()}`;
    this.sessionGen = 0;
    this.heartbeatSeq = 0;
    this.heartbeatIntervalSec = config.heartbeatIntervalSec;
    this.offlineThresholdSec = DEFAULTS.OFFLINE_THRESHOLD_SEC;
    this.earlyCloseVerified = false;

    this.running = false;
    this.draining = false;
    this.stopped = false;
    this.abortController = null;
    this.heartbeatTimer = null;
    this.pullLoopPromise = null;
    this.activeHeartbeatPromise = null;
    this._registerPromise = null;

    // taskId -> { taskId, leaseGeneration, slotId, slotFenceGen, state }
    this.activeLeases = new Map();
    // 同 taskId 串行队列（覆盖派发、续聊、关页与重启对账，消除并发竞态）
    this.taskQueues = new Map();
    // 追踪所有在途后台任务 Promise，供 stop() 排空
    this.inFlightWork = new Set();
  }

  getCapabilities() {
    return {
      native_image_upload: true,
      manual_login_mode: true,
      job_object_mode: this.jobLauncher.getMode(),
      prefer_ipv4: this.config.preferIpv4,
    };
  }

  getActiveLeaseSnapshots() {
    const out = [];
    for (const item of this.activeLeases.values()) {
      out.push({
        task_id: item.taskId,
        lease_generation: item.leaseGeneration,
        slot_id: item.slotId,
        slot_fence_gen: item.slotFenceGen,
        page_open: this.driver.hasActivePage(item.taskId),
        has_chat_url: Boolean(this.ledger.getChatUrl(item.taskId)),
      });
    }
    return out;
  }

  evaluateAdmission() {
    const mem = this.memoryGuard.evaluateAdmission();
    const activePages = this.driver.getActivePageCount();
    const pageCapacityAvailable = activePages < this.config.maxBrowserPages;
    const admitNewDispatch = !this.draining && mem.admitNewDispatch && pageCapacityAvailable;
    let reason = mem.reason || 'ok';
    if (this.draining) reason = 'draining';
    else if (!mem.admitNewDispatch) reason = 'avail_ram_below_threshold';
    else if (!pageCapacityAvailable) reason = 'max_browser_pages_reached';
    return {
      ...mem,
      activePages,
      maxBrowserPages: this.config.maxBrowserPages,
      draining: this.draining,
      admitNewDispatch,
      reason,
    };
  }

  getLocalStatusSnapshot() {
    const admission = this.evaluateAdmission();
    return {
      ok: true,
      runner_id: this.config.runnerId,
      machine_role: this.config.machineRole,
      boot_instance_id: this.bootInstanceId,
      session_gen: this.sessionGen,
      heartbeat_seq: this.heartbeatSeq,
      running: this.running,
      draining: this.draining,
      early_close_verified: this.earlyCloseVerified,
      job_object_mode: this.jobLauncher.getMode(),
      memory: {
        total_ram_mb: admission.totalRamMb,
        avail_ram_mb: admission.availRamMb,
        mem_load_pct: admission.memLoadPct,
        min_avail_ram_mb: admission.minAvailRamMb,
        pressure: admission.memoryPressure,
        source: admission.source,
      },
      counters: {
        browser_active_pages: admission.activePages,
        max_browser_pages: admission.maxBrowserPages,
        active_leases: this.activeLeases.size,
      },
      admit_new_dispatch: admission.admitNewDispatch,
      admit_reason: admission.reason,
      slots: this.chromePool.getDetailedLocalStatus(),
    };
  }

  triggerDrain(reason = 'manual_local_drain') {
    if (!this.draining) {
      this.draining = true;
      this.eventLogger?.emit('runner_drain_started', { reason });
    }
    return { ok: true, draining: true, active_pages: this.driver.getActivePageCount() };
  }

  /**
   * 带单飞锁的注册与对账入口，避免心跳与长轮询遇 401/409 时并发重复注册。
   */
  async ensureRegistered() {
    if (this._registerPromise) {
      return this._registerPromise;
    }
    this._registerPromise = this.registerAndReconcile();
    try {
      return await this._registerPromise;
    } finally {
      this._registerPromise = null;
    }
  }

  /**
   * 单次注册 + 首拍对账初始化（供常驻运行与单测分步调用）。
   */
  async registerAndReconcile() {
    this.ledger.load();
    const res = await this.gateway.register({
      bootInstanceId: this.bootInstanceId,
      capabilities: this.getCapabilities(),
      slots: this.chromePool.getSlotSnapshots(),
    });
    this.sessionGen = Number(res.session_gen || 1);
    if (Number.isFinite(res.heartbeat_interval_sec) && res.heartbeat_interval_sec > 0) {
      this.heartbeatIntervalSec = Number(res.heartbeat_interval_sec);
    }
    if (Number.isFinite(res.offline_threshold_sec) && res.offline_threshold_sec > 0) {
      this.offlineThresholdSec = Number(res.offline_threshold_sec);
    }
    this.earlyCloseVerified = Boolean(res.early_close_verified);
    this.eventLogger?.emit('runner_registered', {
      runner_id: this.config.runnerId,
      session_gen: this.sessionGen,
      early_close_verified: this.earlyCloseVerified,
    });

    const reconcileSummary = await this.reconcileOnReconnect();
    return { registerResponse: res, reconcileSummary };
  }

  /**
   * 启动或重连首拍：把本地 runner-ledger.json 中所有非终态记录批量送网关核对。
   */
  async reconcileOnReconnect() {
    const items = this.ledger.buildReconcileItems();
    if (items.length === 0) {
      return { checked: 0, actions: [] };
    }
    const resp = await this.gateway.reconcileQuery({
      sessionGen: this.sessionGen,
      items,
    });
    const directives = Array.isArray(resp.directives) ? resp.directives : [];
    const executed = [];

    for (const dir of directives) {
      const outcome = await this.enqueueTaskWork(dir.task_id, () => this._applyReconcileDirective(dir));
      executed.push(outcome);
    }

    return { checked: items.length, actions: executed };
  }

  async _applyReconcileDirective(dir) {
    const taskId = dir.task_id;
    const leaseGen = Number(dir.lease_generation);
    const messageSeq = Number(dir.message_seq ?? 0);
    const opId = dir.op_id || `reconcile_${taskId}_g${leaseGen}_m${messageSeq}`;
    const action = dir.action;
    const localEntry = this.ledger.getTask(taskId);

    // 迟到旧代永远不得写入或释放新代
    if (localEntry && leaseGen < Number(localEntry.lease_generation)) {
      return { task_id: taskId, lease_generation: leaseGen, skipped: 'stale_generation' };
    }

    if (action === RECONCILE_ACTIONS.RELEASE_PAGE) {
      // 多轮续聊保护：若网关仅对某条未放行续聊返回非终态释放，而任务仍有其他已放行在途消息，绝不误杀首轮任务
      const otherPermitted = this.ledger.hasOtherPermittedMessages(taskId, leaseGen, messageSeq);
      if (otherPermitted && !isExplicitTaskTerminalStatus(dir.terminal_status)) {
        this.ledger.markPhase({
          taskId,
          leaseGeneration: leaseGen,
          messageSeq,
          phase: PROGRESS_PHASES.DISPATCH_FAILED,
        });
        return { task_id: taskId, action, result: 'message_closed_task_preserved' };
      }

      await this.driver.releasePage(taskId).catch(() => {});
      const slotId = localEntry?.slot_id || dir.slot_id;
      if (slotId) this.chromePool.markSlotIdle(slotId, taskId);
      this.activeLeases.delete(taskId);
      this.ledger.markTerminal({
        taskId,
        leaseGeneration: leaseGen,
        terminalStatus: normalizeTerminalStatus(dir.terminal_status, 'completed'),
      });
      this.cleanupTaskAttachments(taskId);
      return { task_id: taskId, action, result: 'released' };
    }

    if (action === RECONCILE_ACTIONS.WAIT_OR_HOLD_PAGE) {
      const slotId = localEntry?.slot_id || dir.slot_id;
      if (slotId) {
        this.chromePool.markSlotBusy(slotId, taskId, { allowRecover: true });
        this.activeLeases.set(taskId, {
          taskId,
          leaseGeneration: leaseGen,
          slotId,
          slotFenceGen: Number(localEntry?.slot_fence_gen || dir.slot_fence_gen || 0),
          state: 'waiting_cloud',
        });
      }
      return { task_id: taskId, action, result: 'held' };
    }

    if (action === RECONCILE_ACTIONS.INSPECT_READONLY_CHAT_URL) {
      const localChatUrl = this.ledger.getChatUrl(taskId);
      const slotId = localEntry?.slot_id || dir.slot_id;
      if (!localChatUrl || !slotId) {
        this.ledger.markPhase({
          taskId,
          leaseGeneration: leaseGen,
          messageSeq,
          phase: PROGRESS_PHASES.RECONCILE_UNKNOWN,
          errorCode: ERROR_CODES.CHAT_URL_MISSING,
        });
        await this.reportProgressSafe({
          taskId,
          leaseGeneration: leaseGen,
          messageSeq,
          opId,
          slotId: slotId || 'unknown',
          phase: PROGRESS_PHASES.RECONCILE_UNKNOWN,
          reasonCode: ERROR_CODES.CHAT_URL_MISSING,
          retryable: false,
          detail: '本机缺少会话网址，无法只读复核，转人工或维护核查',
        });
        return { task_id: taskId, action, result: 'reconcile_unknown_no_chat_url' };
      }

      let inspectRes = { outcome: 'unknown', detail: '未确认' };
      try {
        inspectRes = await this.driver.inspectReadonlyChatUrl({
          slotId,
          chatUrl: localChatUrl,
          expectedPromptSnippet: dir.prompt_snippet || '',
        });
      } catch (err) {
        inspectRes = { outcome: 'unknown', detail: sanitizeStringValue(err?.message || 'inspect_error') };
      }

      if (inspectRes.outcome === 'confirmed_failed') {
        this.ledger.markPhase({
          taskId,
          leaseGeneration: leaseGen,
          messageSeq,
          phase: PROGRESS_PHASES.RECONCILE_CONFIRMED_FAILED,
        });
        if (!this.ledger.hasOtherPermittedMessages(taskId, leaseGen, messageSeq)) {
          this.ledger.markTerminal({
            taskId,
            leaseGeneration: leaseGen,
            terminalStatus: 'failed',
          });
          this.chromePool.markSlotIdle(slotId, taskId);
          this.activeLeases.delete(taskId);
          this.cleanupTaskAttachments(taskId);
        }
        await this.reportProgressSafe({
          taskId,
          leaseGeneration: leaseGen,
          messageSeq,
          opId,
          slotId,
          phase: PROGRESS_PHASES.RECONCILE_CONFIRMED_FAILED,
          retryable: false,
          detail: inspectRes.detail || '只读复查证实网页报错未发出',
        });
        return { task_id: taskId, action, result: 'reconcile_confirmed_failed' };
      }

      if (inspectRes.outcome === 'confirmed_sent') {
        this.ledger.markPhase({
          taskId,
          leaseGeneration: leaseGen,
          messageSeq,
          phase: PROGRESS_PHASES.PROMPT_SENT_UNCONFIRMED,
        });
        this.chromePool.markSlotBusy(slotId, taskId, { allowRecover: true });
        this.activeLeases.set(taskId, {
          taskId,
          leaseGeneration: leaseGen,
          slotId,
          slotFenceGen: Number(localEntry?.slot_fence_gen || 0),
          state: 'waiting_cloud',
        });
        await this.reportProgressSafe({
          taskId,
          leaseGeneration: leaseGen,
          messageSeq,
          opId,
          slotId,
          phase: PROGRESS_PHASES.PROMPT_SENT_UNCONFIRMED,
          retryable: false,
          detail: '只读复查确认会话已发出，继续等待网关认领',
        });
        return { task_id: taskId, action, result: 'reconcile_confirmed_sent' };
      }

      this.ledger.markPhase({
        taskId,
        leaseGeneration: leaseGen,
        messageSeq,
        phase: PROGRESS_PHASES.RECONCILE_UNKNOWN,
      });
      await this.reportProgressSafe({
        taskId,
        leaseGeneration: leaseGen,
        messageSeq,
        opId,
        slotId,
        phase: PROGRESS_PHASES.RECONCILE_UNKNOWN,
        retryable: false,
        detail: inspectRes.detail || '只读复查未能明确判定是否发出',
      });
      return { task_id: taskId, action, result: 'reconcile_unknown' };
    }

    if (action === RECONCILE_ACTIONS.MARK_UNKNOWN_NEEDS_RECONCILE) {
      const slotId = localEntry?.slot_id || dir.slot_id;
      this.ledger.markPhase({
        taskId,
        leaseGeneration: leaseGen,
        messageSeq,
        phase: PROGRESS_PHASES.RECONCILE_UNKNOWN,
      });
      if (slotId) this.chromePool.markSlotIdle(slotId, taskId);
      this.activeLeases.delete(taskId);
      this.eventLogger?.emit('task_unknown_needs_reconcile', {
        task_id: taskId,
        lease_generation: leaseGen,
        slot_id: slotId,
      }, 'warn');
      return { task_id: taskId, action, result: 'marked_unknown' };
    }

    return { task_id: taskId, action, result: 'ignored_unknown_action' };
  }

  /**
   * 仅发送一次心跳请求（供常规周期心跳与 dev_fallback 排空末拍确认复用）。
   */
  async _sendHeartbeatPayload() {
    this.heartbeatSeq += 1;
    const admission = this.evaluateAdmission();
    const resp = await this.gateway.heartbeat({
      sessionGen: this.sessionGen,
      heartbeatSeq: this.heartbeatSeq,
      availRamMb: admission.availRamMb,
      memLoadPct: admission.memLoadPct,
      admitNewDispatch: admission.admitNewDispatch,
      browserActivePages: admission.activePages,
      slots: this.chromePool.getSlotSnapshots(),
      activeLeases: this.getActiveLeaseSnapshots(),
    });
    return { admission, response: resp };
  }

  /**
   * 执行单次心跳：上报真实可用内存、三态计数与活跃租约，处理 drain / release_pages / steer_dispatches。
   * 注意：steer_dispatches 异步入队执行，绝不阻塞心跳循环触发假离线；
   * 传 waitForSteers: true 时供同步单测等待本拍派出的 steer 全部执行完毕。
   */
  async runHeartbeatOnce({ waitForSteers = false } = {}) {
    const p = this._runHeartbeatInternal({ waitForSteers });
    this.activeHeartbeatPromise = p;
    try {
      return await p;
    } finally {
      if (this.activeHeartbeatPromise === p) {
        this.activeHeartbeatPromise = null;
      }
    }
  }

  async _runHeartbeatInternal({ waitForSteers = false } = {}) {
    const { admission, response: resp } = await this._sendHeartbeatPayload();

    if (isSessionRenewRequired(resp)) {
      this.eventLogger?.emit('heartbeat_session_renew_required', { session_gen: this.sessionGen }, 'warn');
      await this.ensureRegistered();
      return { admission, response: resp, renewed: true };
    }

    if (resp.drain) {
      this.triggerDrain('gateway_drain_directive');
    }

    const releasePages = Array.isArray(resp.release_pages) ? resp.release_pages : [];
    let releasedAny = false;
    for (const rel of releasePages) {
      const ok = await this.enqueueTaskWork(rel.task_id, () => this.handleReleasePageDirective(rel));
      if (ok) releasedAny = true;
    }

    const steers = Array.isArray(resp.steer_dispatches) ? resp.steer_dispatches : [];
    const steerPromises = [];
    for (const steer of steers) {
      const sp = this.trackBackgroundWork(
        this.enqueueTaskWork(steer.task_id, () => this.handleSteerDispatch(steer)),
      );
      steerPromises.push(sp);
    }
    if (waitForSteers && steerPromises.length > 0) {
      await Promise.allSettled(steerPromises);
    }

    await this.chromePool.reapIdleBrowsers();

    // dev_fallback 在收到 drain 且全部活跃页与租约排空后：先补发一拍 browser_active_pages=0 确认心跳，再优雅退出
    if (
      this.draining &&
      this.config.machineRole === MACHINE_ROLES.DEV_FALLBACK &&
      this.driver.getActivePageCount() === 0 &&
      this.activeLeases.size === 0 &&
      this.inFlightWork.size === 0
    ) {
      if (releasedAny || admission.activePages > 0) {
        await this._sendHeartbeatPayload().catch((err) => {
          this.eventLogger?.emit('final_drain_heartbeat_error', { error: err?.message || 'unknown' }, 'warn');
        });
      }
      this.eventLogger?.emit('dev_fallback_drained_exit', { runner_id: this.config.runnerId });
      if (typeof this.hooks.onDrainComplete === 'function') {
        await this.hooks.onDrainComplete();
      }
      if (this.running) {
        await this.stop({ fromHeartbeat: true });
      }
    }

    return { admission, response: resp };
  }

  async handleReleasePageDirective(rel) {
    const taskId = rel.task_id;
    const leaseGen = Number(rel.lease_generation);
    const active = this.activeLeases.get(taskId);
    const localEntry = this.ledger.getTask(taskId);

    // 迟到旧代绝对不得释放新代页面与槽位
    const currentGen = active?.leaseGeneration ?? localEntry?.lease_generation ?? 0;
    if (leaseGen < Number(currentGen)) {
      this.eventLogger?.emit('ignore_stale_release_page', {
        task_id: taskId,
        stale_gen: leaseGen,
        current_gen: currentGen,
      }, 'warn');
      return false;
    }

    await this.driver.releasePage(taskId).catch(() => {});
    const slotId = active?.slotId || localEntry?.slot_id || rel.slot_id;
    if (slotId) {
      this.chromePool.markSlotIdle(slotId, taskId);
    }
    this.activeLeases.delete(taskId);
    this.ledger.markTerminal({
      taskId,
      leaseGeneration: leaseGen,
      terminalStatus: normalizeTerminalStatus(rel.reason, 'released'),
    });
    this.cleanupTaskAttachments(taskId);
    this.eventLogger?.emit('page_released', {
      task_id: taskId,
      lease_generation: leaseGen,
      slot_id: slotId,
      reason: rel.reason || 'completed',
    });
    return true;
  }

  /**
   * 单次长轮询拉单并执行（满足内存红线与非 drain 条件才发 pull_lease）。
   */
  async pullAndProcessOnce({ waitMs = null, signal = null } = {}) {
    const admission = this.evaluateAdmission();
    if (!admission.admitNewDispatch) {
      return { pulled: false, skippedReason: admission.reason, admission };
    }
    const availableSlotIds = this.config.slots
      .map((s) => s.slotId)
      .filter((id) => this.chromePool.isSlotAvailable(id));
    if (availableSlotIds.length === 0) {
      return { pulled: false, skippedReason: 'no_free_slots', admission };
    }

    const requestId = `pull_${this.config.runnerId}_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
    const res = await this.gateway.pullLease({
      sessionGen: this.sessionGen,
      requestId,
      availableSlotIds,
      waitMs: waitMs ?? this.config.pullLeaseTimeoutMs,
      signal,
    });
    if (isSessionRenewRequired(res)) {
      this.eventLogger?.emit('pull_session_renew_required', { session_gen: this.sessionGen }, 'warn');
      await this.ensureRegistered();
      return { pulled: false, skippedReason: 'session_renewed', admission };
    }
    if (!res || !res.lease) {
      return { pulled: false, skippedReason: 'empty_lease', admission };
    }

    const outcome = await this.enqueueTaskWork(res.lease.task_id, () => this.handleLease(res.lease));
    return { pulled: true, lease: res.lease, outcome, admission };
  }

  /**
   * 处理 pull_lease 返回的新对话（new_chat）或关页后续聊（follow_up）。
   */
  async handleLease(lease) {
    const taskId = lease.task_id;
    const leaseGeneration = Number(lease.lease_generation);
    const slotId = lease.slot_id;
    const slotFenceGen = Number(lease.slot_fence_gen ?? 0);
    const actionKind = lease.action_kind || ACTION_KINDS.NEW_CHAT;
    const messageSeq = Number(lease.message_seq ?? 0);
    const opId = lease.op_id || `op_${taskId}_g${leaseGeneration}_m${messageSeq}`;
    const mode = lease.mode || GEMINI_MODES.TASK;
    const model = lease.model;
    const prompt = lease.claim_prompt || lease.prompt || '';
    const fallbackAttachments = Array.isArray(lease.fallback_attachments) ? lease.fallback_attachments : [];

    // 1. 核查本地账本，严防重复点击已放行的同一消息或迟到旧代
    const existingTask = this.ledger.getTask(taskId);
    if (existingTask && leaseGeneration < Number(existingTask.lease_generation)) {
      return { status: 'ignored_stale_generation' };
    }
    const existingMsg = existingTask?.messages?.[String(messageSeq)];
    if (
      existingTask &&
      Number(existingTask.lease_generation) === leaseGeneration &&
      (existingMsg?.begin_send_permitted_at || existingMsg?.prompt_sent_at)
    ) {
      this.eventLogger?.emit('duplicate_send_blocked_by_ledger', {
        task_id: taskId,
        lease_generation: leaseGeneration,
        message_seq: messageSeq,
      }, 'warn');
      return { status: 'blocked_duplicate_already_permitted' };
    }

    // 2. 防止长轮询 TOCTOU 期间槽位已暂停/忙碌：绝不覆写暂停或占用态
    if (!this.chromePool.isSlotAvailable(slotId)) {
      const slotState = this.chromePool.getSlot(slotId)?.state || 'unavailable';
      await this.reportProgressSafe({
        taskId,
        leaseGeneration,
        messageSeq,
        opId,
        slotId,
        phase: PROGRESS_PHASES.DISPATCH_FAILED,
        reasonCode: 'SLOT_NOT_AVAILABLE',
        retryable: true,
        detail: `派发前复检槽位已不可用（当前状态：${slotState}）`,
      });
      return { status: 'slot_not_available', slotState };
    }

    // 3. follow_up 必须强亲和本机已存 chat_url，缺失直接报 CHAT_URL_MISSING，严禁错开新对话
    let localChatUrl = null;
    if (actionKind === ACTION_KINDS.FOLLOW_UP) {
      localChatUrl = this.ledger.getChatUrl(taskId);
      if (!localChatUrl) {
        await this.reportProgressSafe({
          taskId,
          leaseGeneration,
          messageSeq,
          opId,
          slotId,
          phase: PROGRESS_PHASES.DISPATCH_FAILED,
          reasonCode: ERROR_CODES.CHAT_URL_MISSING,
          retryable: false,
          detail: '执行器本机缺失该任务会话网址，拒绝错开新对话',
        });
        return { status: 'failed', reasonCode: ERROR_CODES.CHAT_URL_MISSING };
      }
    }

    this.chromePool.markSlotBusy(slotId, taskId);
    this.activeLeases.set(taskId, {
      taskId,
      leaseGeneration,
      slotId,
      slotFenceGen,
      state: 'dispatching',
    });

    const gateState = { beginSendAttempted: false, permitPersisted: false };
    try {
      await this.reportProgressSafe({
        taskId,
        leaseGeneration,
        messageSeq,
        opId,
        slotId,
        phase: PROGRESS_PHASES.DISPATCHING,
      });

      const localFiles = await this.downloadFallbackAttachments({
        taskId,
        leaseGeneration,
        attachments: fallbackAttachments,
      });

      const beforeClickSend = async () => this.executeTwoPhaseBeginSend({
        taskId,
        leaseGeneration,
        slotId,
        slotFenceGen,
        messageSeq,
        opId,
        actionKind,
        gateState,
      });

      const dispatchRes = await this.driver.executeDispatch({
        slotId,
        taskId,
        leaseGeneration,
        messageSeq,
        actionKind,
        mode,
        model,
        prompt,
        chatUrl: localChatUrl,
        fallbackFiles: localFiles,
        beforeClickSend,
      });

      if (!dispatchRes.sent) {
        return this.handleSendNotExecuted({
          taskId,
          leaseGeneration,
          messageSeq,
          opId,
          slotId,
          deniedReason: dispatchRes.deniedReason,
          gateState,
          keepSlotOnFailure: false,
        });
      }

      // 成功点击发送：先落本机 chat_url，再上报 prompt_sent_unconfirmed（绝不外传 chat_url）
      this.ledger.markPromptSent({
        taskId,
        leaseGeneration,
        messageSeq,
        chatUrl: dispatchRes.chatUrl || localChatUrl,
      });
      const leaseRec = this.activeLeases.get(taskId);
      if (leaseRec) leaseRec.state = 'prompt_sent_unconfirmed';

      await this.reportProgressSafe({
        taskId,
        leaseGeneration,
        messageSeq,
        opId,
        slotId,
        phase: PROGRESS_PHASES.PROMPT_SENT_UNCONFIRMED,
      });

      return { status: 'prompt_sent_unconfirmed', taskId, leaseGeneration, messageSeq };
    } catch (err) {
      return this.handleDispatchError({
        err,
        taskId,
        leaseGeneration,
        messageSeq,
        opId,
        slotId,
        gateState,
        keepSlotOnFailure: false,
      });
    }
  }

  /**
   * 处理活跃页上的中途纠偏/续聊（仅经 heartbeat.steer_dispatches 触发）。
   */
  async handleSteerDispatch(steer) {
    const taskId = steer.task_id;
    const leaseGeneration = Number(steer.lease_generation);
    const messageSeq = Number(steer.message_seq);
    const opId = steer.op_id || `steer_${taskId}_g${leaseGeneration}_m${messageSeq}`;
    const prompt = steer.prompt || '';
    const fallbackAttachments = Array.isArray(steer.fallback_attachments) ? steer.fallback_attachments : [];

    const active = this.activeLeases.get(taskId);
    const localTask = this.ledger.getTask(taskId);
    const slotId = active?.slotId || localTask?.slot_id;
    const slotFenceGen = Number(active?.slotFenceGen ?? localTask?.slot_fence_gen ?? 0);

    // 拒绝迟到旧代或无活跃页
    const currentGen = active?.leaseGeneration ?? localTask?.lease_generation ?? 0;
    if (leaseGeneration < Number(currentGen)) {
      return { status: 'ignored_stale_generation' };
    }
    if (!slotId || !this.driver.hasActivePage(taskId)) {
      await this.reportProgressSafe({
        taskId,
        leaseGeneration,
        messageSeq,
        opId,
        slotId: slotId || 'unknown',
        phase: PROGRESS_PHASES.DISPATCH_FAILED,
        reasonCode: 'ACTIVE_PAGE_MISSING',
        retryable: true,
        detail: '活跃页面已不存在，需改由 follow_up 重开本机已存会话网址',
      });
      return { status: 'active_page_missing' };
    }

    // 校验同代同 message_seq 幂等防重复点击
    const existingMsg = localTask && Number(localTask.lease_generation) === leaseGeneration
      ? localTask.messages?.[String(messageSeq)]
      : null;
    if (existingMsg?.begin_send_permitted_at || existingMsg?.prompt_sent_at) {
      return { status: 'blocked_duplicate_already_permitted' };
    }

    const gateState = { beginSendAttempted: false, permitPersisted: false };
    try {
      const localFiles = await this.downloadFallbackAttachments({
        taskId,
        leaseGeneration,
        attachments: fallbackAttachments,
      });

      const beforeClickSend = async () => this.executeTwoPhaseBeginSend({
        taskId,
        leaseGeneration,
        slotId,
        slotFenceGen,
        messageSeq,
        opId,
        actionKind: 'steer',
        gateState,
      });

      const res = await this.driver.sendSteerOnActivePage({
        taskId,
        messageSeq,
        prompt,
        fallbackFiles: localFiles,
        beforeClickSend,
      });

      if (!res.sent) {
        return this.handleSendNotExecuted({
          taskId,
          leaseGeneration,
          messageSeq,
          opId,
          slotId,
          deniedReason: res.deniedReason,
          gateState,
          keepSlotOnFailure: true,
        });
      }

      this.ledger.markPromptSent({
        taskId,
        leaseGeneration,
        messageSeq,
        chatUrl: res.chatUrl || this.ledger.getChatUrl(taskId),
      });
      await this.reportProgressSafe({
        taskId,
        leaseGeneration,
        messageSeq,
        opId,
        slotId,
        phase: PROGRESS_PHASES.PROMPT_SENT_UNCONFIRMED,
      });
      return { status: 'steer_sent', taskId, leaseGeneration, messageSeq };
    } catch (err) {
      return this.handleDispatchError({
        err,
        taskId,
        leaseGeneration,
        messageSeq,
        opId,
        slotId,
        gateState,
        keepSlotOnFailure: true,
      });
    }
  }

  /**
   * 统一处理门控未放行点击的两种本质不同场景：
   * - 若已触发过 begin_send 重放（already_permitted_replay）：已越过不可回退发送边界，严守 Fail-Closed 报 reconcile_unknown，绝不谎报 dispatch_failed 或盲目释放槽位；
   * - 若网关明确拒绝（permit_granted: false）：仅清理该条未放行消息并安全归还资源（多轮续聊时不破坏已有首轮任务）。
   */
  async handleSendNotExecuted({
    taskId,
    leaseGeneration,
    messageSeq,
    opId,
    slotId,
    deniedReason,
    gateState,
    keepSlotOnFailure,
  }) {
    if (gateState.permitPersisted || deniedReason === 'already_permitted_replay' || deniedReason === 'local_already_permitted') {
      this.ledger.markPhase({
        taskId,
        leaseGeneration,
        messageSeq,
        phase: PROGRESS_PHASES.RECONCILE_UNKNOWN,
        errorCode: deniedReason || ERROR_CODES.BEGIN_SEND_DENIED,
      });
      await this.reportProgressSafe({
        taskId,
        leaseGeneration,
        messageSeq,
        opId,
        slotId,
        phase: PROGRESS_PHASES.RECONCILE_UNKNOWN,
        reasonCode: deniedReason || ERROR_CODES.BEGIN_SEND_DENIED,
        retryable: false,
        detail: `begin_send 返回既有放行记录，严守零双投拦截二次点击并转待核查（${deniedReason}）`,
      });
      return { status: 'reconcile_unknown', deniedReason };
    }

    // 网关明确拒绝（permit_granted: false）：安全标记该消息失败，清理未放行脏状态与临时附件
    this.ledger.markPhase({
      taskId,
      leaseGeneration,
      messageSeq,
      phase: PROGRESS_PHASES.DISPATCH_FAILED,
      errorCode: deniedReason || ERROR_CODES.BEGIN_SEND_DENIED,
    });
    const hasOtherPermitted = this.ledger.hasOtherPermittedMessages(taskId, leaseGeneration, messageSeq);
    if (!keepSlotOnFailure && !hasOtherPermitted) {
      this.chromePool.markSlotIdle(slotId, taskId);
      this.activeLeases.delete(taskId);
      this.ledger.markTerminal({
        taskId,
        leaseGeneration,
        terminalStatus: 'released',
      });
      this.cleanupTaskAttachments(taskId);
    }
    await this.reportProgressSafe({
      taskId,
      leaseGeneration,
      messageSeq,
      opId,
      slotId,
      phase: PROGRESS_PHASES.DISPATCH_FAILED,
      reasonCode: deniedReason || ERROR_CODES.BEGIN_SEND_DENIED,
      retryable: false,
      detail: `发送门控明确拒绝：${deniedReason || 'denied'}`,
    });
    return { status: 'not_sent', deniedReason };
  }

  /**
   * 每条消息级两阶段防双投门控（严格落实 §4.2 第 5 项与防重放红线）：
   * 1) 本地账本先原子记录意图；
   * 2) 置位 gateState.beginSendAttempted = true 后向网关请求持久 begin_send（禁用跨入口 failover）；
   * 3) 若网关返回 replay/already_permitted 或本地已记录放行，同步置位 permitPersisted 并严禁再次点击；
   * 4) 仅首次明确 permit_granted: true 时原子持久化 begin_send_permitted_at 后放行唯一一次网页点击。
   */
  async executeTwoPhaseBeginSend({
    taskId,
    leaseGeneration,
    slotId,
    slotFenceGen,
    messageSeq,
    opId,
    actionKind,
    gateState = { beginSendAttempted: false, permitPersisted: false },
  }) {
    const localTask = this.ledger.getTask(taskId);
    const prevMsg = localTask?.messages?.[String(messageSeq)];
    if (
      localTask &&
      Number(localTask.lease_generation) === leaseGeneration &&
      (prevMsg?.begin_send_permitted_at || prevMsg?.prompt_sent_at)
    ) {
      gateState.permitPersisted = true;
      return { permitGranted: false, reason: 'local_already_permitted' };
    }

    // 第一阶段：点击发送前本机先原子落盘意图
    this.ledger.recordIntent({
      taskId,
      leaseGeneration,
      slotId,
      slotFenceGen,
      messageSeq,
      opId,
      actionKind,
    });

    if (typeof this.hooks.onBeforeBeginSend === 'function') {
      await this.hooks.onBeforeBeginSend({ taskId, leaseGeneration, messageSeq, opId });
    }

    // 第二阶段：一旦准备发出 begin_send 即置位 beginSendAttempted，发包后任何网络不确定异常一律 Fail-Closed
    gateState.beginSendAttempted = true;
    const res = await this.gateway.beginSend({
      sessionGen: this.sessionGen,
      taskId,
      leaseGeneration,
      messageSeq,
      slotId,
      slotFenceGen,
      opId,
    });

    if (!res || !res.permit_granted) {
      // 收到网关明确拒绝响应，确认并未越过发送边界
      gateState.beginSendAttempted = false;
      return { permitGranted: false, reason: res?.reason || 'denied' };
    }

    // 关键防双投红线：若本次为网络重试返回既有许可结果，严禁再次触发网页点击发送
    if (res.already_permitted === true || res.idempotent_replay === true || res.replayed === true) {
      this.ledger.markBeginSendPermitted({
        taskId,
        leaseGeneration,
        messageSeq,
        opId,
      });
      gateState.permitPersisted = true;
      this.eventLogger?.emit('begin_send_replay_click_blocked', {
        task_id: taskId,
        lease_generation: leaseGeneration,
        message_seq: messageSeq,
        op_id: opId,
      }, 'warn');
      return { permitGranted: false, reason: 'already_permitted_replay' };
    }

    this.ledger.markBeginSendPermitted({
      taskId,
      leaseGeneration,
      messageSeq,
      opId,
    });
    gateState.permitPersisted = true;

    if (typeof this.hooks.onAfterBeginSendBeforeClick === 'function') {
      await this.hooks.onAfterBeginSendBeforeClick({ taskId, leaseGeneration, messageSeq, opId });
    }

    return { permitGranted: true };
  }

  async downloadFallbackAttachments({ taskId, leaseGeneration, attachments }) {
    if (!attachments || attachments.length === 0) return [];
    const safeDir = this.resolveSafeTaskAttachmentDir(taskId);
    const paths = [];
    for (const att of attachments) {
      const dl = await this.gateway.downloadAttachment({
        taskId,
        leaseGeneration,
        attachment: att,
        destDir: safeDir,
      });
      paths.push(dl.destPath);
    }
    return paths;
  }

  resolveSafeTaskAttachmentDir(taskId) {
    const raw = String(taskId || '').trim();
    if (!SAFE_TASK_ID_PATTERN.test(raw) || raw === '.' || raw === '..') {
      throw new Error(`task_id 非法（拒绝路径穿越）：${raw}`);
    }
    const baseDir = path.resolve(this.config.paths.attachmentsCacheDir);
    const targetDir = path.resolve(baseDir, raw);
    if (!targetDir.startsWith(baseDir + path.sep)) {
      throw new Error('任务附件缓存目录越界，已拒绝操作');
    }
    return targetDir;
  }

  cleanupTaskAttachments(taskId) {
    try {
      const dir = this.resolveSafeTaskAttachmentDir(taskId);
      if (fs.existsSync(dir)) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    } catch {
      // 忽略非法 taskId 或清理异常，绝不跨出 attachmentsCacheDir
    }
  }

  async reportProgressSafe({
    taskId,
    leaseGeneration,
    messageSeq,
    opId,
    slotId,
    phase,
    reasonCode = null,
    retryable = false,
    detail = null,
  }) {
    const safeDetail = detail !== null && detail !== undefined
      ? sanitizeStringValue(String(detail)).slice(0, 500)
      : null;
    try {
      await this.gateway.reportProgress({
        sessionGen: this.sessionGen,
        taskId,
        leaseGeneration,
        messageSeq,
        opId,
        slotId,
        phase,
        reasonCode,
        retryable,
        detail: safeDetail,
      });
    } catch (err) {
      this.eventLogger?.emit('report_progress_failed', {
        task_id: taskId,
        phase,
        error: err?.message || 'unknown',
      }, 'warn');
    }
  }

  async handleDispatchError({
    err,
    taskId,
    leaseGeneration,
    messageSeq,
    opId,
    slotId,
    gateState,
    keepSlotOnFailure = false,
  }) {
    if (err instanceof SlotPausedError) {
      this.chromePool.pauseSlot(slotId, err.pauseState, err.reason || err.message);
      if (!keepSlotOnFailure && !gateState.beginSendAttempted && !gateState.permitPersisted) {
        this.chromePool.markSlotIdle(slotId, taskId);
        this.activeLeases.delete(taskId);
        this.cleanupTaskAttachments(taskId);
      }
      this.ledger.markPhase({
        taskId,
        leaseGeneration,
        messageSeq,
        phase: PROGRESS_PHASES.SLOT_PAUSED,
        errorCode: err.code,
      });
      await this.reportProgressSafe({
        taskId,
        leaseGeneration,
        messageSeq,
        opId,
        slotId,
        phase: PROGRESS_PHASES.SLOT_PAUSED,
        reasonCode: err.code,
        retryable: false,
        detail: err.message,
      });
      return { status: 'slot_paused', reasonCode: err.code };
    }

    // 硬红线：只要已发出 begin_send（响应未知）或已持久确认放行，任何异常一律 Fail-Closed 报 reconcile_unknown，严禁谎报 dispatch_failed(retryable: true)
    if (gateState.beginSendAttempted || gateState.permitPersisted) {
      const code = gateState.permitPersisted ? (err?.code || 'POST_PERMIT_ERROR') : 'BEGIN_SEND_UNCERTAIN';
      this.ledger.markPhase({
        taskId,
        leaseGeneration,
        messageSeq,
        phase: PROGRESS_PHASES.RECONCILE_UNKNOWN,
        errorCode: code,
      });
      await this.reportProgressSafe({
        taskId,
        leaseGeneration,
        messageSeq,
        opId,
        slotId,
        phase: PROGRESS_PHASES.RECONCILE_UNKNOWN,
        reasonCode: code,
        retryable: false,
        detail: `begin_send 已发出或已放行后出现异常，严守 Fail-Closed 转待核查：${err?.message || 'unknown'}`,
      });
      return { status: 'reconcile_unknown', reasonCode: code, error: sanitizeStringValue(err?.message || '') };
    }

    // 明确处于 begin_send 之前的普通失败：安全回收槽位与临时附件
    if (!keepSlotOnFailure && !this.ledger.hasOtherPermittedMessages(taskId, leaseGeneration, messageSeq)) {
      this.chromePool.markSlotIdle(slotId, taskId);
      this.activeLeases.delete(taskId);
      this.cleanupTaskAttachments(taskId);
    }
    this.ledger.markPhase({
      taskId,
      leaseGeneration,
      messageSeq,
      phase: PROGRESS_PHASES.DISPATCH_FAILED,
      errorCode: err?.code || 'DISPATCH_ERROR',
    });
    await this.reportProgressSafe({
      taskId,
      leaseGeneration,
      messageSeq,
      opId,
      slotId,
      phase: PROGRESS_PHASES.DISPATCH_FAILED,
      reasonCode: err?.code || 'DISPATCH_ERROR',
      retryable: true,
      detail: err?.message || 'dispatch_error',
    });
    return { status: 'dispatch_failed', error: sanitizeStringValue(err?.message || '') };
  }

  trackBackgroundWork(promise) {
    const tracked = Promise.resolve(promise).catch((err) => {
      this.eventLogger?.emit('background_task_error', { error: err?.message || 'unknown' }, 'warn');
    });
    this.inFlightWork.add(tracked);
    tracked.finally(() => {
      this.inFlightWork.delete(tracked);
    });
    return tracked;
  }

  enqueueTaskWork(taskId, fn) {
    const prev = this.taskQueues.get(taskId) || Promise.resolve();
    const next = prev.then(fn, fn);
    const tracked = next.finally(() => {
      if (this.taskQueues.get(taskId) === tracked) {
        this.taskQueues.delete(taskId);
      }
    });
    this.taskQueues.set(taskId, tracked);
    return tracked;
  }

  /**
   * 启动常驻后台循环（注册 + 对账 + 周期心跳 + 主动长轮询）。
   */
  async start() {
    if (this.running) return;
    this.running = true;
    this.stopped = false;
    this.abortController = new AbortController();

    let backoffMs = DEFAULTS.BACKOFF_BASE_MS;
    while (this.running) {
      try {
        await this.ensureRegistered();
        break;
      } catch (err) {
        this.eventLogger?.emit(
          err?.statusCode === 401 ? 'register_unauthorized' : 'register_failed_retry',
          {
            status_code: err?.statusCode ?? null,
            error: err?.message || 'unknown',
            backoff_ms: backoffMs,
          },
          'warn',
        );
        await sleep(backoffMs, this.abortController.signal).catch(() => {});
        backoffMs = Math.min(backoffMs * 2, DEFAULTS.BACKOFF_MAX_MS);
      }
    }

    if (!this.running) return;

    // 注册后立即发送首拍心跳，消除启动前一个心跳周期内网关判定 offline 与 pull_lease 空转窗口
    await this._runImmediateHeartbeatAfterRegister('startup');
    if (!this.running) return;

    this.scheduleNextHeartbeat();
    this.pullLoopPromise = this.runPullLoop();
  }

  /**
   * 在注册或重注册完成后立即补发一拍心跳，让核心第一时间收到 heartbeat_seq 与可用内存并置位在线。
   */
  async _runImmediateHeartbeatAfterRegister(trigger = 'startup') {
    if (!this.running) return;
    try {
      await this.runHeartbeatOnce();
    } catch (err) {
      this.eventLogger?.emit('immediate_heartbeat_error', {
        trigger,
        error: err?.message || 'unknown',
      }, 'warn');
    }
  }

  scheduleNextHeartbeat() {
    if (!this.running) return;
    if (this.heartbeatTimer) {
      clearTimeout(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    this.heartbeatTimer = setTimeout(async () => {
      this.heartbeatTimer = null;
      if (!this.running) return;
      try {
        await this.runHeartbeatOnce();
      } catch (err) {
        this.eventLogger?.emit('heartbeat_error', { error: err?.message || 'unknown' }, 'warn');
        if (isSessionRenewRequired(err)) {
          try {
            await this.ensureRegistered();
            await this._runImmediateHeartbeatAfterRegister('heartbeat_reregister');
          } catch (reErr) {
            this.eventLogger?.emit('reregister_error', { error: reErr?.message || 'unknown' }, 'warn');
          }
        }
      } finally {
        this.scheduleNextHeartbeat();
      }
    }, this.heartbeatIntervalSec * 1000);
    if (this.heartbeatTimer.unref) this.heartbeatTimer.unref();
  }

  async runPullLoop() {
    let backoffMs = DEFAULTS.BACKOFF_BASE_MS;
    while (this.running) {
      try {
        const pullStartedAt = Date.now();
        const res = await this.pullAndProcessOnce({ signal: this.abortController.signal });
        const pullElapsedMs = Date.now() - pullStartedAt;
        backoffMs = DEFAULTS.BACKOFF_BASE_MS;
        if (!res.pulled) {
          if (res.skippedReason !== 'empty_lease') {
            await sleep(1500, this.abortController.signal).catch(() => {});
          } else if (this.fastEmptyPullBackoffMs > 0 && pullElapsedMs < this.fastEmptyPullThresholdMs) {
            // 网关秒返空租约（如暂未准入、冷却或排空态）时主动退避，避免紧循环刷爆拉单计数
            await sleep(this.fastEmptyPullBackoffMs, this.abortController.signal).catch(() => {});
          }
        }
      } catch (err) {
        if (!this.running || err?.code === 'ABORT_ERR') break;
        if (isSessionRenewRequired(err)) {
          this.eventLogger?.emit('pull_session_superseded_reregister', {
            status_code: err?.statusCode ?? null,
            code: extractGatewayErrorCode(err) || 'SESSION_RENEW_REQUIRED',
          }, 'warn');
          let renewed = false;
          await this.ensureRegistered()
            .then(() => {
              renewed = true;
            })
            .catch((reErr) => {
              this.eventLogger?.emit('reregister_error', { error: reErr?.message || 'unknown' }, 'warn');
            });
          if (renewed) {
            await this._runImmediateHeartbeatAfterRegister('pull_reregister');
          }
          continue;
        }
        this.eventLogger?.emit('pull_lease_error', {
          error: err?.message || 'unknown',
          backoff_ms: backoffMs,
        }, 'warn');
        await sleep(backoffMs, this.abortController.signal).catch(() => {});
        backoffMs = Math.min(backoffMs * 2, DEFAULTS.BACKOFF_MAX_MS);
      }
    }
  }

  async stop({ fromHeartbeat = false } = {}) {
    if (this.stopped) return;
    this.stopped = true;
    this.running = false;
    if (this.heartbeatTimer) {
      clearTimeout(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.abortController) {
      this.abortController.abort();
    }
    if (this.pullLoopPromise) {
      await this.pullLoopPromise.catch(() => {});
      this.pullLoopPromise = null;
    }
    if (!fromHeartbeat && this.activeHeartbeatPromise) {
      await raceWithTimeout(this.activeHeartbeatPromise.catch(() => {}), 3000);
    }
    if (this.inFlightWork.size > 0) {
      await raceWithTimeout(Promise.allSettled(Array.from(this.inFlightWork)), 5000);
    }
    if (this.taskQueues.size > 0) {
      await raceWithTimeout(Promise.allSettled(Array.from(this.taskQueues.values())), 5000);
    }
    await this.driver.closeAllPages().catch(() => {});
    await this.chromePool.shutdownAll().catch(() => {});
    await this.jobLauncher.killAll().catch(() => {});
    this.gateway.destroy();
  }
}

function raceWithTimeout(promise, timeoutMs) {
  let timer = null;
  const timeoutPromise = new Promise((resolve) => {
    timer = setTimeout(resolve, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
  });
  return Promise.race([promise, timeoutPromise]).finally(() => {
    if (timer !== null) clearTimeout(timer);
  });
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      const err = new Error('sleep aborted');
      err.code = 'ABORT_ERR';
      reject(err);
    };
    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}
