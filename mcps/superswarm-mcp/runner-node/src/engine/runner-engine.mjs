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
  ADMIT_REASONS,
  APPROVAL_CLEAR_REASONS,
  APPROVAL_KINDS,
  APPROVAL_OUTCOMES,
  DEFAULTS,
  ERROR_CODES,
  GEMINI_MODELS,
  GEMINI_MODES,
  LEGACY_SPEED_PROMPT_PROFILES,
  MACHINE_ROLES,
  PROGRESS_PHASES,
  RECONCILE_ACTIONS,
  RETRYABLE_ATTACHMENT_PRESERVE_REASONS,
  SAMPLE_OUTCOMES,
  SAMPLE_SKIP_OR_ERROR_REASONS,
  SLOT_STATES,
  SPEED_DISPATCH_STAGES,
  SPEED_FINISH_BASES,
  SPEED_NET_ANCHOR_MODES,
  SPEED_PROMPT_PROFILES,
  SPEED_SAMPLE_DEFAULTS,
  SPEED_SHORT_ANSWER_CLASSES,
  SPEED_STOP_CHECK_STATES,
  SPEED_TOKENIZER_VERSIONS,
} from '../constants.mjs';
import {
  FollowUpApprovalInterceptError,
  PageGeneratingBusyError,
  PlatformTaskLimitError,
  SlotPausedError,
  normalizeEffortRequest,
  normalizeModeLabel,
  normalizeModeRequest,
  resolveRequestedGeminiModel,
} from '../browser/gemini-driver.mjs';
import { GeminiSpeedSampler } from '../sampling/gemini-speed-sampler.mjs';
import {
  AttachmentDownloadLimiter,
  classifyAttachmentDownloadSizeClass,
} from './attachment-download-limiter.mjs';
import {
  buildNonCompletedSampleReport,
  resolveSpeedPromptVersion,
} from '../sampling/speed-metrics.mjs';
import { sanitizeStringValue } from '../storage/event-logger.mjs';
import { TERMINAL_STATUSES } from '../storage/runner-ledger.mjs';

const SAFE_TASK_ID_PATTERN = /^[a-zA-Z0-9._-]{1,128}$/;
const MAX_ACTIVE_LEASES_REPORT = 320;
const RETRYABLE_ATTACHMENT_PRESERVE_REASON_SET = new Set(
  RETRYABLE_ATTACHMENT_PRESERVE_REASONS.map((r) => String(r).trim().toLowerCase()),
);

function shouldPreserveTaskAttachmentsForReason(reason) {
  const normalized = String(reason ?? '').trim().toLowerCase();
  return Boolean(normalized && RETRYABLE_ATTACHMENT_PRESERVE_REASON_SET.has(normalized));
}

function normalizeTerminalStatus(raw, fallback = 'released') {
  const s = String(raw ?? '').trim().toLowerCase();
  if (s === 'task_cancelled') return 'cancelled';
  return TERMINAL_STATUSES.has(s) ? s : fallback;
}

function isExplicitNumericOpt(val) {
  return val !== undefined && val !== null && val !== '' && typeof val !== 'boolean';
}

function parseStrictNonNegIntOpt(val, fallback) {
  if (!isExplicitNumericOpt(val)) return fallback;
  const n = Number(val);
  return Number.isInteger(n) && n >= 0 ? n : fallback;
}

function parseStrictPosFiniteOpt(val, fallback) {
  if (!isExplicitNumericOpt(val)) return fallback;
  const n = Number(val);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function parseStrictNonNegFiniteOpt(val, fallback) {
  if (!isExplicitNumericOpt(val)) return fallback;
  const n = Number(val);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

function isExplicitTaskTerminalStatus(raw) {
  const s = String(raw ?? '').trim().toLowerCase();
  return s === 'completed' || s === 'cancelled' || s === 'failed' || s === 'expired';
}

function maxNonNegativeIntSeq(...values) {
  let best = 0;
  for (const raw of values) {
    const n = Number(raw);
    if (Number.isInteger(n) && n > best) {
      best = n;
    }
  }
  return best;
}

function getLedgerMaxMessageSeq(localEntry, leaseGeneration) {
  if (!localEntry || Number(localEntry.lease_generation) !== Number(leaseGeneration)) {
    return 0;
  }
  const msgs = localEntry.messages;
  if (!msgs || typeof msgs !== 'object' || Array.isArray(msgs)) {
    return 0;
  }
  let best = 0;
  for (const [key, item] of Object.entries(msgs)) {
    const keyNum = Number(key);
    if (Number.isInteger(keyNum) && keyNum > best) {
      best = keyNum;
    }
    const fieldNum = Number(item?.message_seq);
    if (Number.isInteger(fieldNum) && fieldNum > best) {
      best = fieldNum;
    }
  }
  return best;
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

const INITIAL_TASK_DELIVERY_GUARDRAIL =
  '严禁把最终成果仅留在网页正文或 Canvas 中而不落盘；长任务每 3～5 分钟调一次 report_progress 或 heartbeat_task 保活，定稿务必通过 workspace_write_chunk 写入 outbox/ 并调用 complete_task 正式交卷。';

/**
 * 仅针对正常业务初始领单（new_chat）末尾幂等附加防 Canvas 忘交卷护栏，
 * 绝不影响 follow_up/steer 续聊与 V2.2 chat 纯文本测速探针。
 */
export function appendDeliveryGuardrailToInitialPrompt(rawPrompt, actionKind) {
  const base = String(rawPrompt ?? '');
  if (actionKind !== ACTION_KINDS.NEW_CHAT || !base.trim()) {
    return base;
  }
  if (base.includes('严禁把最终成果仅留在网页正文或 Canvas 中而不落盘')) {
    return base;
  }
  return `${base.trimEnd()}\n\n${INITIAL_TASK_DELIVERY_GUARDRAIL}`;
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
    speedSampler = null,
    eventLogger,
    hooks = {},
    fastEmptyPullThresholdMs = 500,
    fastEmptyPullBackoffMs = 1000,
    heartbeatBackoffMaxMs = DEFAULTS.BACKOFF_MAX_MS,
    pullBackoffBaseMs = DEFAULTS.BACKOFF_BASE_MS,
    pullBackoffMaxMs = DEFAULTS.BACKOFF_MAX_MS,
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
    this.heartbeatBackoffMaxMs = Math.max(100, Number(heartbeatBackoffMaxMs) || DEFAULTS.BACKOFF_MAX_MS);
    this.pullBackoffBaseMs = Math.max(10, Number(pullBackoffBaseMs) || DEFAULTS.BACKOFF_BASE_MS);
    this.pullBackoffMaxMs = Math.max(this.pullBackoffBaseMs, Number(pullBackoffMaxMs) || DEFAULTS.BACKOFF_MAX_MS);

    this.bootInstanceId = `boot_${crypto.randomUUID()}`;
    this.sessionGen = 0;
    this.heartbeatSeq = 0;
    this.heartbeatIntervalSec = config.heartbeatIntervalSec;
    this.heartbeatErrorStreak = 0;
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
    // 心跳串行发送锁：确保常规心跳与所有辅助心跳（早关确认/配额/冷却）严格按递增 heartbeat_seq FIFO 发出，绝不乱序被网关拒收
    this._heartbeatSendChain = Promise.resolve();
    // 闲置回收与保活轮换防重入后台 Promise（绝不阻塞周期心跳主路径）
    this._idleReapPromise = null;
    // 当前正在挂起的 pull_lease 长轮询与拉单短睡控制器：当某槽早关页或终态释槽且旧长轮询未包含该槽时，毫秒级唤醒重拉
    this._activePull = null;
    this._pullSleepController = null;

    // taskId -> { taskId, leaseGeneration, slotId, slotFenceGen, state }
    this.activeLeases = new Map();
    // 同 taskId 串行队列（覆盖派发、续聊、关页与重启对账，消除并发竞态）
    this.taskQueues = new Map();
    // 单槽正在执行前端打开发送的槽位集合（确保单槽同刻开页发送 <=1 页防抢焦，同时允许双槽并行发单）
    this.slotDispatchInFlight = new Set();
    // 单槽正在执行官方用量页顺风车/按需采样的槽位集合（防采样 2~4s 内与派发抢页）
    this.slotQuotaProbeInFlight = new Set();
    // 单槽正在执行 V2.1.2 静默审批巡检的槽位集合（严守单槽同刻开页 <=1，防与派发/采样抢页）
    this.slotApprovalProbeInFlight = new Set();
    // 正在执行审批巡检的任务集合（同任务防重入）
    this.taskApprovalProbeInFlight = new Set();
    // 单槽正在执行 V2.2 无侵入纯文本流式测速采样的槽位集合（全机严守同刻最多 1 路测速、绝不同时锁双槽，计入 browser_active_pages）
    this.slotSpeedProbeInFlight = new Set();
    // V2.2.10：关页未证实的测速临时页隔离表（slotId -> { probeId, targetId, reportSnapshot, reportToGateway, diagnosticsV2, sinceAt }）；
    // 仓外持久化（零 URL/零原文），跨重连与换进程均保持单槽隔离（心跳报 busy 且 browser_active_pages>=1），
    // 仅在实证原目标页已关闭/不存在且专用清页确认补报送达网关 200 后才解除隔离。
    this.unconfirmedSpeedPages = new Map();
    this._unconfirmedSpeedPagesPath = this._resolveUnconfirmedSpeedPagesPath();
    this._reconcileUnconfirmedPromise = null;
    this._loadUnconfirmedSpeedPages();
    // 单槽正在异步执行 release_pages 关页善后的引用计数（slotId -> count），供 isSlotProtected 与 pull 准入共享防抢槽
    this.slotReleaseInFlight = new Map();
    // 正在执行或已领的测速 probe_id 防重入集合
    this.probeSpeedIdsInFlight = new Set();
    this.speedSampler = speedSampler || new GeminiSpeedSampler({
      config: this.config,
      chromePool: this.chromePool,
      driver: this.driver,
      eventLogger: this.eventLogger,
    });
    // 槽位上次尝试用量采样的时间戳（用于失败短冷却，防紧循环反复开页）
    this._lastQuotaProbeAttemptAt = new Map();
    // 追踪所有在途后台任务 Promise，供 stop() 排空
    this.inFlightWork = new Set();
    // 单槽轻量冷却到期自动唤醒计时器（slotId -> Timeout）
    this._cooldownWakeTimers = new Map();
    // 全机回退附件网络下载并发节流器（总并发默认 2、大附件默认 1，防多槽大 PDF 打爆跨机隧道拖垮心跳）
    this.attachmentDownloadLimiter = new AttachmentDownloadLimiter({
      maxTotalConcurrency: config?.attachmentDownloadMaxGlobalConcurrency ?? DEFAULTS.ATTACHMENT_DOWNLOAD_MAX_GLOBAL_CONCURRENCY,
      maxLargeConcurrency: config?.attachmentDownloadMaxLargeConcurrency ?? DEFAULTS.ATTACHMENT_DOWNLOAD_MAX_LARGE_CONCURRENCY,
    });
    this.attachmentDownloadLargeThresholdBytes = parseStrictNonNegIntOpt(
      config?.attachmentDownloadLargeThresholdBytes,
      DEFAULTS.ATTACHMENT_DOWNLOAD_LARGE_THRESHOLD_BYTES,
    );
    this.attachmentCacheTtlMs = parseStrictPosFiniteOpt(
      config?.attachmentCacheTtlMs,
      DEFAULTS.ATTACHMENT_CACHE_TTL_MS,
    );
    this.attachmentCachePruneIntervalMs = parseStrictNonNegFiniteOpt(
      config?.attachmentCachePruneIntervalMs,
      DEFAULTS.ATTACHMENT_CACHE_PRUNE_INTERVAL_MS,
    );
    // 正在执行回退附件下载的任务引用计数（taskId -> count），防止竞态清理或 TTL 扫描误删正在下载的新代目录
    this.activeAttachmentDownloadTasks = new Map();
    this._lastAttachmentPruneAt = 0;
    // 同代终态/释页指令有界幂等去重集（key = taskId|leaseGen|terminalStatus，上限 256 条防增长），
    // 兼顾尚未写入本地账本的早回收场景，杜绝网关重放同代 release_pages 刷屏重复 page_released 日志。
    this._releasedPageDedupKeys = new Set();

    // 活跃页在点击发送 4～8s 后异步落地真实会话 URL 时自动补写进本机账本（保障后续 follow_up / 对账）
    if (this.driver && typeof this.driver.setChatUrlObserver === 'function') {
      this.driver.setChatUrlObserver(({ taskId, chatUrl }) => {
        if (taskId && chatUrl && this.activeLeases.has(taskId) && !this.ledger.getChatUrl(taskId)) {
          this.ledger.setChatUrl(taskId, chatUrl);
        }
      });
    }
    // 活跃页观察器在等待认领期间兜底捕获 Gemini 平台并发上限拒单时，串行入队秒关页速败与单槽冷却
    if (this.driver && typeof this.driver.setPlatformTaskLimitObserver === 'function') {
      this.driver.setPlatformTaskLimitObserver((info) => {
        if (!info?.taskId) return;
        this.trackBackgroundWork(
          this.enqueueTaskWork(info.taskId, () => this.handlePlatformTaskLimitRejection(info)),
        );
      });
    }
    // 活跃页观察器检测到页面被外部关闭（死页自愈）时，同步切态 early_closed_cloud 并毫秒级唤醒拉单循环
    if (this.driver && typeof this.driver.setActivePageClosedExternallyObserver === 'function') {
      this.driver.setActivePageClosedExternallyObserver(({ taskId, slotId, leaseGeneration }) => {
        if (taskId) {
          const active = this.activeLeases.get(taskId);
          if (active && (!Number.isFinite(Number(leaseGeneration)) || Number(active.leaseGeneration) === Number(leaseGeneration))) {
            active.state = 'early_closed_cloud';
          }
        }
        if (slotId && this.running && !this.draining) {
          this.wakePullLoopForSlots([slotId], 'active_page_closed_externally');
        }
      });
    }
    // 活跃页后台观察器严格共享同一显式开关体系（沙箱/MCP/黑名单模式）与单任务上限计数（严禁绕过默认关闭开关或上限）
    if (this.driver && typeof this.driver.setMcpAutoApprovalPolicy === 'function') {
      this.driver.setMcpAutoApprovalPolicy({
        canApprove: (taskId) => this.canAutoApproveMcpForTask(taskId).allowed,
        canApproveKind: (taskId, kind) => this.canAutoApproveForTask(taskId, kind).allowed,
        recordApproved: (taskId) => {
          if (typeof this.ledger?.incrementAutoApprovalCount === 'function') {
            return this.ledger.incrementAutoApprovalCount(taskId);
          }
          return 0;
        },
      });
    }
  }

  getCapabilities() {
    return {
      native_image_upload: true,
      manual_login_mode: true,
      job_object_mode: this.jobLauncher.getMode(),
      prefer_ipv4: this.config.preferIpv4,
      gemini_v2_models: true,
      gemini_chat_effort: true,
      gemini_speed_v2: true,
      gemini_short_turn_verify: true,
      gemini_natural_prompt_v3: true,
      gemini_task_speed_v1: true,
    };
  }

  /**
   * 判定槽位当前是否持有任何打开的前端任务页（page_open === true）。
   */
  hasOpenPageOnSlot(slotId) {
    if (!slotId) return false;
    for (const item of this.activeLeases.values()) {
      if (item.slotId === slotId && this.driver.hasActivePage(item.taskId)) {
        return true;
      }
    }
    return false;
  }

  _resolveUnconfirmedSpeedPagesPath() {
    const dataRoot = this.config?.paths?.dataRoot
      || (this.config?.paths?.ledgerPath ? path.dirname(this.config.paths.ledgerPath) : null)
      || (this.ledger?.ledgerPath ? path.dirname(this.ledger.ledgerPath) : null);
    if (!dataRoot || typeof dataRoot !== 'string') return null;
    return path.join(dataRoot, 'unconfirmed-speed-pages.json');
  }

  _loadUnconfirmedSpeedPages() {
    const filePath = this._unconfirmedSpeedPagesPath;
    if (!filePath || !fs.existsSync(filePath)) return;
    try {
      const raw = fs.readFileSync(filePath, 'utf8');
      const parsed = JSON.parse(raw);
      const slots = parsed && typeof parsed === 'object' && parsed.slots && typeof parsed.slots === 'object'
        ? parsed.slots
        : null;
      if (!slots) return;
      const configuredSlotIds = new Set(
        Array.isArray(this.config?.slots) ? this.config.slots.map((s) => s.slotId).filter(Boolean) : [],
      );
      let prunedOrphanSlots = false;
      for (const [slotId, item] of Object.entries(slots)) {
        if (!slotId || !item || typeof item !== 'object') continue;
        if (configuredSlotIds.size > 0 && !configuredSlotIds.has(slotId)) {
          // 配置已移除该槽：启动加载时直接清理，防已删旧槽 403 永久拖死 browser_active_pages
          prunedOrphanSlots = true;
          continue;
        }
        this.unconfirmedSpeedPages.set(slotId, {
          probeId: String(item.probe_id || ''),
          targetId: item.target_id ? String(item.target_id) : null,
          reportSnapshot: item.report_snapshot && typeof item.report_snapshot === 'object' ? item.report_snapshot : null,
          reportToGateway: Boolean(item.report_to_gateway),
          diagnosticsV2: Boolean(item.diagnostics_v2),
          sinceAt: Number.isFinite(Number(item.since_at)) ? Number(item.since_at) : Date.now(),
        });
      }
      if (prunedOrphanSlots) {
        this._saveUnconfirmedSpeedPages();
      }
    } catch (err) {
      this.eventLogger?.emit('unconfirmed_speed_pages_load_error', {
        error: err?.message || 'unknown',
      }, 'warn');
    }
  }

  _saveUnconfirmedSpeedPages() {
    const filePath = this._unconfirmedSpeedPagesPath;
    if (!filePath) return;
    try {
      if (this.unconfirmedSpeedPages.size === 0) {
        if (fs.existsSync(filePath)) {
          fs.unlinkSync(filePath);
        }
        return;
      }
      const slots = {};
      for (const [slotId, entry] of this.unconfirmedSpeedPages.entries()) {
        slots[slotId] = {
          probe_id: String(entry?.probeId || ''),
          target_id: entry?.targetId ? String(entry.targetId) : null,
          report_snapshot: entry?.reportSnapshot && typeof entry.reportSnapshot === 'object' ? entry.reportSnapshot : null,
          report_to_gateway: Boolean(entry?.reportToGateway),
          diagnostics_v2: Boolean(entry?.diagnosticsV2),
          since_at: Number.isFinite(Number(entry?.sinceAt)) ? Number(entry.sinceAt) : Date.now(),
        };
      }
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}.tmp`;
      fs.writeFileSync(tmpPath, JSON.stringify({ version: 1, slots }, null, 2), 'utf8');
      fs.renameSync(tmpPath, filePath);
    } catch (err) {
      this.eventLogger?.emit('unconfirmed_speed_pages_save_error', {
        error: err?.message || 'unknown',
      }, 'warn');
    }
  }

  /**
   * 判定槽位是否因活跃测速或关页未证实测速页被隔离占用。
   */
  isSlotSpeedOccupied(slotId) {
    return Boolean(slotId && (this.slotSpeedProbeInFlight.has(slotId) || this.unconfirmedSpeedPages.has(slotId)));
  }

  /**
   * 统计当前测速相关的活跃/未证实关闭临时页去重数（用于 browser_active_pages 与排空门禁）。
   */
  getSpeedOccupiedSlotCount() {
    const occupied = new Set(this.slotSpeedProbeInFlight);
    for (const sid of this.unconfirmedSpeedPages.keys()) {
      occupied.add(sid);
    }
    return occupied.size;
  }

  /**
   * 对关页未证实而被隔离的测速槽位逐一实核目标页是否已关闭/确认不存在：
   * 1) 仅当原目标页经 CDP 实证消失（或原槽 Chrome 已退出）后，才向核心重发专用清页确认补报
   *    （原脱敏报告仅改 page_closed_confirmed=true、session_gen=当前最新，沿用原 X-Sample-Ref，可跨 boot）；
   * 2) 若须上报核心，必须收到核心 HTTP 200（applied=false/true 均可）后才移除持久化隔离并放行同槽 ready；
   * 3) 同进程重连/重新注册绝不自动解冻，确保防长期误锁且绝不提前放行。
   */
  async reconcileUnconfirmedSpeedPages() {
    if (this.unconfirmedSpeedPages.size === 0) return [];
    if (typeof this.speedSampler?.verifyOrCloseUnconfirmedTarget !== 'function') {
      return [];
    }
    // 单飞互斥锁：防止周期心跳与重连补心跳并发重入双发补报或误删新写入的隔离条目
    if (this._reconcileUnconfirmedPromise) {
      return this._reconcileUnconfirmedPromise;
    }
    const runPromise = (async () => {
      const released = [];
      let dirty = false;
      for (const [slotId, entry] of Array.from(this.unconfirmedSpeedPages.entries())) {
        if (this.slotSpeedProbeInFlight.has(slotId)) continue;
        if (this.unconfirmedSpeedPages.get(slotId) !== entry) continue;

        const slotObj = typeof this.chromePool?.getSlot === 'function' ? this.chromePool.getSlot(slotId) : null;
        if (!slotObj) {
          if (this.unconfirmedSpeedPages.get(slotId) === entry) {
            this.unconfirmedSpeedPages.delete(slotId);
            dirty = true;
          }
          continue;
        }

        const confirmedGone = await this.speedSampler
          .verifyOrCloseUnconfirmedTarget(slotId, entry?.targetId || null)
          .catch(() => false);
        if (!confirmedGone) continue;
        if (this.unconfirmedSpeedPages.get(slotId) !== entry) continue;

        const needsV2CloseConfirm = Boolean(
          entry?.reportToGateway &&
          entry?.reportSnapshot &&
          (entry.diagnosticsV2 || 'page_closed_confirmed' in entry.reportSnapshot),
        );
        if (needsV2CloseConfirm && this.sessionGen > 0) {
          const confirmReport = {
            ...entry.reportSnapshot,
            session_gen: this.sessionGen,
            page_closed_confirmed: true,
          };
          const confirmRes = await this.reportSampleSafe(confirmReport);
          if (!confirmRes?.reported) {
            const isPermanentReject = confirmRes?.statusCode === 400 || confirmRes?.errorCode === 'LOCAL_CONTRACT_REJECTED';
            if (isPermanentReject) {
              // 紧急回退旧核返回 HTTP 400 版本拒签或本地损坏快照契约拒签：绝不循环重试，且物理页已实证关闭，安全解除隔离
              this.eventLogger?.emit('speed_sample_close_confirm_rejected_400', {
                slot_id: slotId,
                probe_id: entry?.probeId || '',
                prompt_profile: confirmReport?.prompt_profile || null,
                status_code: confirmRes?.statusCode ?? null,
                error_code: confirmRes?.errorCode || null,
                error: confirmRes?.error || 'contract_rejected',
              }, 'warn');
            } else {
              this.eventLogger?.emit('speed_sample_close_confirm_retry_deferred', {
                slot_id: slotId,
                probe_id: entry?.probeId || '',
                status_code: confirmRes?.statusCode ?? null,
                error: confirmRes?.error || 'not_reported',
              }, 'warn');
              continue;
            }
          } else {
            this.eventLogger?.emit('speed_sample_close_confirm_reported', {
              slot_id: slotId,
              probe_id: entry?.probeId || '',
              applied: Boolean(confirmRes.applied),
            }, 'info');
          }
        } else if (needsV2CloseConfirm && this.sessionGen <= 0) {
          // 尚未完成注册取得有效 session_gen 前暂缓释放，等注册拿到有效 gen 后重发确认补报再解冻
          continue;
        }

        if (this.unconfirmedSpeedPages.get(slotId) !== entry) continue;
        this.unconfirmedSpeedPages.delete(slotId);
        dirty = true;
        released.push(slotId);
        this.eventLogger?.emit('speed_sample_unconfirmed_slot_released', {
          slot_id: slotId,
          probe_id: entry?.probeId || '',
        }, 'info');
      }
      if (dirty) {
        this._saveUnconfirmedSpeedPages();
      }
      if (released.length > 0 && this.running && !this.draining) {
        // 隔离在心跳后解除时立即补发一拍状态同步心跳（更新网关侧 slot ready 与 browser_active_pages），再唤醒拉单循环
        const wakeSlots = released.filter((sid) => this.isSlotAvailableForPull(sid));
        this.trackBackgroundWork(
          this._sendAndConsumeHeartbeat({
            reason: 'unconfirmed_speed_slot_released_sync',
            waitForReleasePages: false,
            waitForSteers: false,
            waitForApprovalProbes: false,
            waitForSpeedProbes: false,
            confirmDepth: 1,
          }).catch(() => {}).finally(() => {
            if (wakeSlots.length > 0 && this.running && !this.draining) {
              this.wakePullLoopForSlots(wakeSlots, 'unconfirmed_speed_page_closed');
            }
          }),
        );
      }
      return released;
    })();
    this._reconcileUnconfirmedPromise = runPromise;
    try {
      return await runPromise;
    } finally {
      if (this._reconcileUnconfirmedPromise === runPromise) {
        this._reconcileUnconfirmedPromise = null;
      }
    }
  }

  /**
   * 判定本机处于 BUSY 的槽位是否正在等待网关派发同一任务的关页后续聊（follow_up）：
   * 核心侧 pull_lease 要求该槽位在心跳中 state=="ready" 且出现在 available_slot_ids 中才会吐出 follow_up，
   * 同时核心的 occupied / Slot.hold 仍严格禁止向其派发新任务（new_chat）。
   */
  isSlotFollowUpReopenEligible(slotId) {
    if (
      this.slotDispatchInFlight.has(slotId) ||
      this.slotQuotaProbeInFlight.has(slotId) ||
      this.slotApprovalProbeInFlight.has(slotId) ||
      this.isSlotSpeedOccupied(slotId) ||
      this.hasOpenPageOnSlot(slotId)
    ) {
      return false;
    }
    const slot = this.chromePool.getSlot(slotId);
    if (!slot || slot.manualLoginActive || slot.state !== SLOT_STATES.BUSY || !slot.activeTaskId) {
      return false;
    }
    const active = this.activeLeases.get(slot.activeTaskId);
    if (!active || active.slotId !== slotId) {
      return false;
    }
    return !this.driver.hasActivePage(active.taskId) && Boolean(this.ledger.getChatUrl(active.taskId));
  }

  _isSlotReleasing(slotId) {
    return Boolean(slotId && (this.slotReleaseInFlight.get(slotId) || 0) > 0);
  }

  _incSlotReleaseInFlight(slotId) {
    if (!slotId) return;
    this.slotReleaseInFlight.set(slotId, (this.slotReleaseInFlight.get(slotId) || 0) + 1);
  }

  _decSlotReleaseInFlight(slotId) {
    if (!slotId) return;
    const next = (this.slotReleaseInFlight.get(slotId) || 0) - 1;
    if (next <= 0) {
      this.slotReleaseInFlight.delete(slotId);
    } else {
      this.slotReleaseInFlight.set(slotId, next);
    }
  }

  /**
   * 统一单调推进内存 activeLeases 中同代租约的 messageSeq（防核心 runner_last_dispatch_seq 领先导致漏巡检与锁槽）。
   */
  _advanceActiveLeaseMessageSeq(taskId, leaseGeneration, messageSeq) {
    const active = this.activeLeases.get(taskId);
    if (!active) return;
    if (Number(active.leaseGeneration) === Number(leaseGeneration)) {
      active.messageSeq = maxNonNegativeIntSeq(active.messageSeq, messageSeq);
    }
  }

  /**
   * 判定槽位当前是否可纳入 pull_lease 的 available_slot_ids：
   * - 严禁同槽并发开两页（slotDispatchInFlight / slotQuotaProbeInFlight / slotApprovalProbeInFlight / slotReleaseInFlight 或仍有 page_open=true 时绝不拉新单）；
   * - 若该槽无前端开页锁且无暂停/冷却/补登（即使挂有多条已早关页的云端在途任务），可立刻接新单或 follow_up；
   * - 兼容保守模式下 busy + !page_open + has_chat_url 等待同任务 follow_up 的槽。
   */
  isSlotAvailableForPull(slotId) {
    if (
      this.slotDispatchInFlight.has(slotId) ||
      this.slotQuotaProbeInFlight.has(slotId) ||
      this.slotApprovalProbeInFlight.has(slotId) ||
      this.isSlotSpeedOccupied(slotId) ||
      this._isSlotReleasing(slotId) ||
      this.hasOpenPageOnSlot(slotId)
    ) {
      return false;
    }
    return this.chromePool.isSlotAvailable(slotId) || this.isSlotFollowUpReopenEligible(slotId);
  }

  /**
   * 生成上报给远程网关的槽位状态快照：
   * - 只要槽位当前正在开页发送、正在用量采样、正在审批巡检、测速中/关页未证实隔离或存在任意 page_open=true 的任务，必报 busy 严守单槽同刻开页 <=1；
   * - 对无前端开页锁（含已早关页多云端在途）或等待 follow_up 重开的槽位上报健康态 ready；
   * - 若本地账本持有该槽最近一次纯数值 quota_observation（严格 6 字段），作为可选字段随心跳上报（绝不脑补归零）。
   */
  getGatewaySlotSnapshots() {
    return this.chromePool.getSlotSnapshots().map((snap) => {
      let next = snap;
      const isPausedOrCooldown =
        snap.state === SLOT_STATES.REAUTH_PAUSED ||
        snap.state === SLOT_STATES.CHALLENGE_PAUSED ||
        snap.state === SLOT_STATES.COOLDOWN ||
        snap.state === SLOT_STATES.DISABLED;
      if (
        !isPausedOrCooldown &&
        (this.slotDispatchInFlight.has(snap.slot_id) ||
          this.slotQuotaProbeInFlight.has(snap.slot_id) ||
          this.slotApprovalProbeInFlight.has(snap.slot_id) ||
          this.isSlotSpeedOccupied(snap.slot_id) ||
          this.hasOpenPageOnSlot(snap.slot_id))
      ) {
        next = { ...snap, state: SLOT_STATES.BUSY };
      } else if (!isPausedOrCooldown && this.isSlotFollowUpReopenEligible(snap.slot_id)) {
        next = { ...snap, state: SLOT_STATES.READY };
      }
      const quota = typeof this.ledger?.getSlotQuota === 'function' ? this.ledger.getSlotQuota(snap.slot_id) : null;
      if (quota) {
        return { ...next, quota_observation: quota };
      }
      return next;
    });
  }

  getActiveLeaseSnapshots() {
    const openItems = [];
    const cloudItems = [];
    for (const item of this.activeLeases.values()) {
      const pageOpen = this.driver.hasActivePage(item.taskId);
      const snap = {
        task_id: item.taskId,
        lease_generation: item.leaseGeneration,
        slot_id: item.slotId,
        slot_fence_gen: item.slotFenceGen,
        message_seq: Number.isFinite(Number(item.messageSeq)) ? Number(item.messageSeq) : 0,
        page_open: pageOpen,
        has_chat_url: Boolean(this.ledger.getChatUrl(item.taskId)),
      };
      if (pageOpen) {
        openItems.push(snap);
      } else {
        cloudItems.push(snap);
      }
    }
    const merged = openItems.concat(cloudItems);
    return merged.length > MAX_ACTIVE_LEASES_REPORT ? merged.slice(0, MAX_ACTIVE_LEASES_REPORT) : merged;
  }

  evaluateAdmission() {
    const mem = this.memoryGuard.evaluateAdmission();
    const taskActivePages = this.driver.getActivePageCount();
    const speedProbePages = this.getSpeedOccupiedSlotCount();
    // V2.2 / V2.2.10：活跃测速页与关页未证实隔离页均计入对外汇报的 browser_active_pages（确保关页未证实期间 >=1）
    const activePages = taskActivePages + speedProbePages;
    const openPageSlotIds = new Set();
    for (const item of this.activeLeases.values()) {
      if (this.driver.hasActivePage(item.taskId) && item.slotId) {
        openPageSlotIds.add(item.slotId);
      }
    }
    for (const sid of this.slotSpeedProbeInFlight) {
      openPageSlotIds.add(sid);
    }
    for (const sid of this.unconfirmedSpeedPages.keys()) {
      openPageSlotIds.add(sid);
    }
    let pendingOpeningSlots = 0;
    for (const sid of this.slotDispatchInFlight) {
      if (!openPageSlotIds.has(sid)) {
        pendingOpeningSlots += 1;
      }
    }
    for (const sid of this.slotQuotaProbeInFlight) {
      if (!openPageSlotIds.has(sid) && !this.slotDispatchInFlight.has(sid)) {
        pendingOpeningSlots += 1;
      }
    }
    for (const sid of this.slotApprovalProbeInFlight) {
      if (!openPageSlotIds.has(sid) && !this.slotDispatchInFlight.has(sid) && !this.slotQuotaProbeInFlight.has(sid)) {
        pendingOpeningSlots += 1;
      }
    }
    const effectiveActivePages = activePages + pendingOpeningSlots;
    const pageCapacityAvailable = effectiveActivePages < this.config.maxBrowserPages;
    const admitNewDispatch = !this.draining && mem.admitNewDispatch && pageCapacityAvailable;
    let reason = ADMIT_REASONS.OK;
    if (this.draining) reason = ADMIT_REASONS.DRAINING;
    else if (!mem.admitNewDispatch) reason = ADMIT_REASONS.AVAIL_RAM_BELOW_THRESHOLD;
    else if (!pageCapacityAvailable) reason = ADMIT_REASONS.MAX_BROWSER_PAGES_REACHED;
    return {
      ...mem,
      activePages,
      effectiveActivePages,
      maxBrowserPages: this.config.maxBrowserPages,
      draining: this.draining,
      admitNewDispatch,
      reason,
    };
  }

  getLocalStatusSnapshot() {
    const admission = this.evaluateAdmission();
    const cloudCountBySlot = new Map();
    let cloudInFlightTotal = 0;
    for (const item of this.activeLeases.values()) {
      if (!this.driver.hasActivePage(item.taskId)) {
        cloudInFlightTotal += 1;
        if (item.slotId) {
          cloudCountBySlot.set(item.slotId, (cloudCountBySlot.get(item.slotId) || 0) + 1);
        }
      }
    }
    const detailedSlots = this.chromePool.getDetailedLocalStatus().map((slot) => ({
      ...slot,
      dispatching: this.slotDispatchInFlight.has(slot.slot_id),
      probing_quota: this.slotQuotaProbeInFlight.has(slot.slot_id),
      probing_approval: this.slotApprovalProbeInFlight.has(slot.slot_id),
      probing_speed: this.slotSpeedProbeInFlight.has(slot.slot_id),
      unconfirmed_speed_page: this.unconfirmedSpeedPages.has(slot.slot_id),
      cloud_in_flight_count: cloudCountBySlot.get(slot.slot_id) || 0,
      quota_observation: typeof this.ledger?.getSlotQuota === 'function' ? this.ledger.getSlotQuota(slot.slot_id) : null,
    }));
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
      auto_approve_sandbox_run_command: Boolean(this.config.autoApproveSandboxRunCommand),
      auto_approve_superswarm_mcp_tool: Boolean(this.config.autoApproveSuperswarmMcpTool),
      auto_approve_blacklist_mode: Boolean(this.config.autoApproveBlacklistMode),
      max_auto_approvals_per_task: Number(this.config.maxAutoApprovalsPerTask ?? DEFAULTS.MAX_AUTO_APPROVALS_PER_TASK),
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
        dispatching_slots: this.slotDispatchInFlight.size,
        max_browser_pages: admission.maxBrowserPages,
        active_leases: this.activeLeases.size,
        cloud_in_flight_leases: cloudInFlightTotal,
      },
      admit_new_dispatch: admission.admitNewDispatch,
      admit_reason: admission.reason,
      slots: detailedSlots,
    };
  }

  triggerDrain(reason = 'manual_local_drain') {
    if (!this.draining) {
      this.draining = true;
      this.eventLogger?.emit('runner_drain_started', { reason });
    }
    return {
      ok: true,
      draining: true,
      active_pages: this.driver.getActivePageCount() + this.getSpeedOccupiedSlotCount(),
    };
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
      slots: this.getGatewaySlotSnapshots(),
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
   * 启动或重连首拍：把本地 runner-ledger.json 中所有非终态记录按上限（320 条/批）分页送网关核对。
   */
  async reconcileOnReconnect() {
    const items = this.ledger.buildReconcileItems();
    if (items.length === 0) {
      return { checked: 0, actions: [] };
    }
    const executed = [];
    for (let offset = 0; offset < items.length; offset += MAX_ACTIVE_LEASES_REPORT) {
      const batch = items.slice(offset, offset + MAX_ACTIVE_LEASES_REPORT);
      const resp = await this.gateway.reconcileQuery({
        sessionGen: this.sessionGen,
        items: batch,
      });
      const directives = Array.isArray(resp.directives) ? resp.directives : [];
      for (const dir of directives) {
        const outcome = await this.enqueueTaskWork(dir.task_id, () => this._applyReconcileDirective(dir));
        executed.push(outcome);
      }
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

      const closedOk = await this.driver.releasePage(taskId).catch(() => false);
      const stillOpen = this.driver.hasActivePage(taskId);
      const slotId = localEntry?.slot_id || dir.slot_id;
      if (!closedOk && stillOpen) {
        this.eventLogger?.emit('reconcile_release_page_unconfirmed', {
          task_id: taskId,
          lease_generation: leaseGen,
          slot_id: slotId,
        }, 'warn');
        return { task_id: taskId, action, result: 'release_unconfirmed' };
      }
      if (slotId) this.chromePool.markSlotIdle(slotId, taskId);
      this.activeLeases.delete(taskId);
      this.ledger.markTerminal({
        taskId,
        leaseGeneration: leaseGen,
        terminalStatus: normalizeTerminalStatus(dir.terminal_status, 'completed'),
      });
      if (!isExplicitTaskTerminalStatus(dir.terminal_status) && shouldPreserveTaskAttachmentsForReason(dir.reason || dir.terminal_status)) {
        this.cleanupTaskAttachmentPartFiles(taskId);
      } else {
        this.cleanupTaskAttachments(taskId);
      }
      return { task_id: taskId, action, result: 'released' };
    }

    if (action === RECONCILE_ACTIONS.WAIT_OR_HOLD_PAGE) {
      const slotId = localEntry?.slot_id || dir.slot_id;
      if (slotId) {
        const hasOpenPage = this.driver.hasActivePage(taskId);
        // 当 early_close_verified=true 且本进程并无打开的前端页时，该任务为云端早关页在途态，
        // 绝不抢占槽位的前端开页锁（允许同槽恢复多条云端在途任务并立即继续接新单）
        if (!this.earlyCloseVerified || hasOpenPage) {
          this.chromePool.markSlotBusy(slotId, taskId, { allowRecover: true });
        }
        const prevActive = this.activeLeases.get(taskId);
        const prevActiveSameGenSeq =
          prevActive && Number(prevActive.leaseGeneration) === leaseGen ? prevActive.messageSeq : 0;
        const ledgerMaxSeq = getLedgerMaxMessageSeq(localEntry, leaseGen);
        const mergedMsgSeq = maxNonNegativeIntSeq(prevActiveSameGenSeq, messageSeq, ledgerMaxSeq);
        this.activeLeases.set(taskId, {
          taskId,
          leaseGeneration: leaseGen,
          slotId,
          slotFenceGen: Number(localEntry?.slot_fence_gen || dir.slot_fence_gen || 0),
          messageSeq: mergedMsgSeq,
          state: hasOpenPage ? 'waiting_cloud' : 'early_closed_cloud',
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
          pageOpen: this.driver.hasActivePage(taskId),
          detail: '本机缺少会话网址，无法只读复核，转人工或维护核查',
        });
        return { task_id: taskId, action, result: 'reconcile_unknown_no_chat_url' };
      }

      if (this.isSlotSpeedOccupied(slotId)) {
        this.eventLogger?.emit('reconcile_inspect_skipped_speed_isolated', {
          task_id: taskId,
          lease_generation: leaseGen,
          slot_id: slotId,
        }, 'warn');
        return { task_id: taskId, action, result: 'deferred_slot_speed_isolated' };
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
          if (this.driver.hasActivePage(taskId)) {
            await this.driver.releasePage(taskId).catch(() => false);
          }
          if (!this.driver.hasActivePage(taskId)) {
            this.ledger.markTerminal({
              taskId,
              leaseGeneration: leaseGen,
              terminalStatus: 'failed',
            });
            this.chromePool.markSlotIdle(slotId, taskId);
            this.activeLeases.delete(taskId);
            this.cleanupTaskAttachments(taskId);
          }
        }
        await this.reportProgressSafe({
          taskId,
          leaseGeneration: leaseGen,
          messageSeq,
          opId,
          slotId,
          phase: PROGRESS_PHASES.RECONCILE_CONFIRMED_FAILED,
          retryable: false,
          pageOpen: this.driver.hasActivePage(taskId),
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
        const hasOpenPage = this.driver.hasActivePage(taskId);
        // 早关模式下若重启后本进程无活跃开页，绝不误锁槽位 BUSY（与 WAIT_OR_HOLD_PAGE 保持一致）
        if (!this.earlyCloseVerified || hasOpenPage) {
          this.chromePool.markSlotBusy(slotId, taskId, { allowRecover: true });
        }
        const prevActive = this.activeLeases.get(taskId);
        const prevActiveSameGenSeq =
          prevActive && Number(prevActive.leaseGeneration) === leaseGen ? prevActive.messageSeq : 0;
        const ledgerMaxSeq = getLedgerMaxMessageSeq(localEntry, leaseGen);
        this.activeLeases.set(taskId, {
          taskId,
          leaseGeneration: leaseGen,
          slotId,
          slotFenceGen: Number(localEntry?.slot_fence_gen || dir.slot_fence_gen || 0),
          messageSeq: maxNonNegativeIntSeq(prevActiveSameGenSeq, messageSeq, ledgerMaxSeq),
          state: hasOpenPage ? 'waiting_cloud' : 'early_closed_cloud',
        });
        await this.reportProgressSafe({
          taskId,
          leaseGeneration: leaseGen,
          messageSeq,
          opId,
          slotId,
          phase: PROGRESS_PHASES.PROMPT_SENT_UNCONFIRMED,
          retryable: false,
          pageOpen: hasOpenPage,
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
        pageOpen: this.driver.hasActivePage(taskId),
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
      if (this.driver.hasActivePage(taskId)) {
        await this.driver.releasePage(taskId).catch(() => false);
      }
      if (!this.driver.hasActivePage(taskId)) {
        if (slotId) this.chromePool.markSlotIdle(slotId, taskId);
        this.activeLeases.delete(taskId);
        this.cleanupTaskAttachments(taskId);
      }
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
   * 仅发送一次心跳请求（带严格 FIFO 串行发送锁、停机短路与重连对账屏障，供常规周期心跳与所有辅助心跳复用，
   * 彻底防止辅助心跳并发抢跑导致 heartbeat_seq 乱序被网关拒绝，或重连期间抢跑污染 reconcile_query）。
   */
  async _sendHeartbeatPayload() {
    const run = async () => {
      if (this.stopped) {
        const err = new Error('runner_stopped');
        err.code = 'RUNNER_STOPPED';
        throw err;
      }
      // 重连对账进行中时等待其完成，严防新 session_gen 心跳抢跑跳过核心首拍 hold 恢复
      if (this._registerPromise) {
        await this._registerPromise.catch(() => {});
        if (this.stopped) {
          const err = new Error('runner_stopped');
          err.code = 'RUNNER_STOPPED';
          throw err;
        }
      }
      this.heartbeatSeq += 1;
      const sentHeartbeatSeq = this.heartbeatSeq;
      const admission = this.evaluateAdmission();
      const resp = await this.gateway.heartbeat({
        sessionGen: this.sessionGen,
        heartbeatSeq: sentHeartbeatSeq,
        availRamMb: admission.availRamMb,
        memLoadPct: admission.memLoadPct,
        admitNewDispatch: admission.admitNewDispatch,
        admitReason: admission.reason,
        browserActivePages: admission.activePages,
        slots: this.getGatewaySlotSnapshots(),
        activeLeases: this.getActiveLeaseSnapshots(),
      });
      this.heartbeatErrorStreak = 0;
      return { admission, response: resp, heartbeatSeq: sentHeartbeatSeq };
    };
    const p = this._heartbeatSendChain.then(run, run);
    // 吞掉前序网络异常，避免单次心跳超时毒化后续心跳队列
    this._heartbeatSendChain = p.then(() => undefined, () => undefined);
    return p;
  }

  /**
   * 执行单次心跳：上报真实可用内存、三态计数与活跃租约，处理 drain / release_pages / steer_dispatches。
   * 注意：周期循环（scheduleNextHeartbeat）传 waitForReleasePages=false, waitForIdleReap=false，
   * 将关页、顺风车用量采样与闲置回收全量异步解耦出心跳主路径，绝不阻塞触发假离线；
   * 同步单测直接调用 runHeartbeatOnce() 时默认保持兼容同步等待（并支持显式开关测试非阻塞）。
   */
  async runHeartbeatOnce({
    waitForSteers = false,
    waitForApprovalProbes = false,
    waitForSpeedProbes = false,
    waitForReleasePages = true,
    waitForIdleReap = true,
  } = {}) {
    const p = this._runHeartbeatInternal({
      waitForSteers,
      waitForApprovalProbes,
      waitForSpeedProbes,
      waitForReleasePages,
      waitForIdleReap,
    });
    this.activeHeartbeatPromise = p;
    try {
      return await p;
    } finally {
      if (this.activeHeartbeatPromise === p) {
        this.activeHeartbeatPromise = null;
      }
    }
  }

  /**
   * 当槽位刚完成早关页/终态释放并回到可用态时，精准唤醒拉单循环：
   * - 若 pullLoop 正在短睡（如 no_free_slots / max_browser_pages_reached），立即打断休眠；
   * - 若 pullLoop 正挂着旧的 25s 长轮询，且该旧长轮询上报的 available_slot_ids 未包含新释放的可用槽位，
   *   则主动 Abort 旧长轮询并以 0ms 延迟重发包含最新可用槽位集合的新 pull_lease（绝不误伤已含该槽的长轮询）。
   */
  wakePullLoopForSlots(slotIds = null, reason = 'slot_ready') {
    if (!this.running || this.draining) return false;
    let woke = false;

    if (this._pullSleepController && !this._pullSleepController.signal.aborted) {
      this._pullSleepController.abort();
      woke = true;
    }

    if (this._activePull && !this._activePull.controller.signal.aborted) {
      const candidates = Array.isArray(slotIds) && slotIds.length > 0
        ? slotIds
        : this.config.slots.map((s) => s.slotId);
      const hasNewlyUncoveredReadySlot = candidates.some(
        (id) => id && this.isSlotAvailableForPull(id) && !this._activePull.availableSlotIds.has(id),
      );
      if (hasNewlyUncoveredReadySlot) {
        this._activePull.refreshed = true;
        this._activePull.refreshReason = reason;
        this._activePull.controller.abort();
        woke = true;
      }
    }
    return woke;
  }

  /**
   * 判定指定槽位是否达到顺风车官方用量采样间隔（默认 900s = 15 分钟；设为 0 表示关闭自动顺风车）。
   */
  isQuotaProbeDue(slotId, nowMs = Date.now()) {
    const intervalSec = Number(this.config.quotaProbeIntervalSec ?? DEFAULTS.QUOTA_PROBE_INTERVAL_SEC);
    if (!Number.isFinite(intervalSec) || intervalSec <= 0) {
      return false;
    }
    const intervalMs = intervalSec * 1000;
    const cached = typeof this.ledger?.getSlotQuota === 'function' ? this.ledger.getSlotQuota(slotId) : null;
    if (cached && Number.isFinite(cached.observed_at) && nowMs - cached.observed_at < intervalMs) {
      return false;
    }
    const lastAttempt = this._lastQuotaProbeAttemptAt.get(slotId) || 0;
    const retryCooldownMs = Math.min(60000, intervalMs);
    if (lastAttempt > 0 && nowMs - lastAttempt < retryCooldownMs) {
      return false;
    }
    return true;
  }

  /**
   * 零额外唤醒顺风车用量采样：
   * 严守硬红线——仅当某槽 Chrome 本来就活着（browserRunning===true）、当前无开页/无派发/非暂停/非补登、
   * 且距上次采样 >= quotaProbeIntervalSec 时，顺手花 2~4s 读取官方用量页并秒关标签页。
   * 绝不唤醒任何休眠 Chrome，也不干扰正在进行的任务。
   */
  async maybePiggybackQuotaProbe(slotId, { reason = 'idle_piggyback', nowMs = Date.now() } = {}) {
    if (!slotId || this.draining || typeof this.driver?.probeSlotUsage !== 'function') {
      return { probed: false, skipped: 'unsupported_or_draining' };
    }
    if (!this.isQuotaProbeDue(slotId, nowMs)) {
      return { probed: false, skipped: 'not_due' };
    }
    if (
      this.slotDispatchInFlight.has(slotId) ||
      this.slotQuotaProbeInFlight.has(slotId) ||
      this.slotApprovalProbeInFlight.has(slotId) ||
      this.isSlotSpeedOccupied(slotId) ||
      this.hasOpenPageOnSlot(slotId)
    ) {
      return { probed: false, skipped: 'slot_busy' };
    }
    const slot = typeof this.chromePool?.getSlot === 'function' ? this.chromePool.getSlot(slotId) : null;
    const aliveOwned = Boolean(
      slot && slot.ownedProcess && slot.handle && typeof slot.handle.isAlive === 'function' && slot.handle.isAlive(),
    );
    const isBrowserAlive = Boolean(slot && (aliveOwned || (!slot.ownedProcess && slot.browserRunning)));
    if (!slot || !isBrowserAlive || slot.manualLoginActive || slot.state !== SLOT_STATES.READY) {
      return { probed: false, skipped: 'browser_not_running_or_not_ready' };
    }
    const admission = this.evaluateAdmission();
    if (!admission.admitNewDispatch) {
      return { probed: false, skipped: admission.reason };
    }

    this._lastQuotaProbeAttemptAt.set(slotId, nowMs);
    this.slotQuotaProbeInFlight.add(slotId);
    this._abortActivePullIfContainsSlot(slotId, 'slot_reserved_for_quota_probe');
    try {
      const res = await this.driver.probeSlotUsage({
        slotId,
        allowLaunch: false,
        closeAfterIfLaunched: false,
      });
      if (res?.probed && res.quotaObservation && typeof this.ledger?.setSlotQuota === 'function') {
        const saved = this.ledger.setSlotQuota(slotId, res.quotaObservation);
        this.eventLogger?.emit('slot_quota_observed', {
          slot_id: slotId,
          trigger: reason,
          plan_tier: saved.plan_tier,
          current_used_pct: saved.current_used_pct,
          weekly_used_pct: saved.weekly_used_pct,
          observed_at: saved.observed_at,
        });
        return { probed: true, quota_observation: saved };
      }
      return { probed: false, skipped: res?.reason || 'probe_failed' };
    } catch (err) {
      this.eventLogger?.emit('slot_quota_probe_error', {
        slot_id: slotId,
        trigger: reason,
        error: err?.message || 'unknown',
      }, 'warn');
      return { probed: false, skipped: 'probe_exception' };
    } finally {
      this.slotQuotaProbeInFlight.delete(slotId);
      if (this.running && !this.draining && this.isSlotAvailableForPull(slotId)) {
        this.wakePullLoopForSlots([slotId], 'quota_probe_finished');
      }
    }
  }

  /**
   * 按需手动用量采样（供本地管理桥 POST /slots/:id/probe-usage 与 CLI probe-usage 调用）：
   * - 若槽位正在派发或存在活跃任务页，安全跳过绝不抢占；
   * - 若 allowLaunch=true 且该槽当前未起 Chrome，临时拉起采样完后立刻关闭保持零残留；
   * - 采样成功后落盘并在运行态立即补发一拍心跳上报给远程网关。
   */
  async probeUsageOnDemand(slotId = null, { allowLaunch = true } = {}) {
    if (typeof this.driver?.probeSlotUsage !== 'function') {
      throw new Error('当前驱动未实现 probeSlotUsage');
    }
    const targetSlotIds = slotId
      ? [slotId]
      : this.config.slots.map((s) => s.slotId);
    const results = [];
    let updatedAny = false;

    for (const sid of targetSlotIds) {
      if (
        this.slotDispatchInFlight.has(sid) ||
        this.slotQuotaProbeInFlight.has(sid) ||
        this.slotApprovalProbeInFlight.has(sid) ||
        this.isSlotSpeedOccupied(sid) ||
        this.hasOpenPageOnSlot(sid)
      ) {
        results.push({
          slot_id: sid,
          probed: false,
          reason: 'slot_busy',
          quota_observation: typeof this.ledger?.getSlotQuota === 'function' ? this.ledger.getSlotQuota(sid) : null,
        });
        continue;
      }
      this._lastQuotaProbeAttemptAt.set(sid, Date.now());
      this.slotQuotaProbeInFlight.add(sid);
      this._abortActivePullIfContainsSlot(sid, 'slot_reserved_for_on_demand_quota_probe');
      try {
        const res = await this.driver.probeSlotUsage({
          slotId: sid,
          allowLaunch: Boolean(allowLaunch),
          closeAfterIfLaunched: true,
        });
        let saved = typeof this.ledger?.getSlotQuota === 'function' ? this.ledger.getSlotQuota(sid) : null;
        if (res?.probed && res.quotaObservation && typeof this.ledger?.setSlotQuota === 'function') {
          saved = this.ledger.setSlotQuota(sid, res.quotaObservation);
          updatedAny = true;
          this.eventLogger?.emit('slot_quota_observed', {
            slot_id: sid,
            trigger: 'on_demand',
            plan_tier: saved.plan_tier,
            current_used_pct: saved.current_used_pct,
            weekly_used_pct: saved.weekly_used_pct,
            observed_at: saved.observed_at,
          });
        }
        results.push({
          slot_id: sid,
          probed: Boolean(res?.probed),
          reason: res?.reason || 'ok',
          quota_observation: saved,
        });
      } finally {
        this.slotQuotaProbeInFlight.delete(sid);
        if (this.running && !this.draining && this.isSlotAvailableForPull(sid)) {
          this.wakePullLoopForSlots([sid], 'on_demand_quota_probe_finished');
        }
      }
    }

    if (updatedAny && this.running && !this.draining && this.sessionGen > 0) {
      await this._sendAndConsumeHeartbeat({ reason: 'on_demand_quota_heartbeat', waitForReleasePages: false }).catch((err) => {
        this.eventLogger?.emit('quota_probe_heartbeat_error', { error: err?.message || 'unknown' }, 'warn');
      });
    }

    return {
      ok: true,
      updated_any: updatedAny,
      results,
    };
  }

  /**
   * 统一发送心跳并立即消费网关回包中的全部下发指令（session_renew / drain / release_pages / steer / approval_probes / speed_probes），
   * 彻底杜绝早关页确认、顺风车用量回传等辅助心跳静默吞掉一次性下发指令（如写入 dispatched_at 的 speed_probes）。
   */
  async _sendAndConsumeHeartbeat({
    reason = 'auxiliary_heartbeat',
    waitForSteers = false,
    waitForApprovalProbes = false,
    waitForSpeedProbes = false,
    waitForReleasePages = true,
    deferSessionRenew = false,
    confirmDepth = 0,
  } = {}) {
    const { admission, response: resp, heartbeatSeq: receivedHeartbeatSeq } = await this._sendHeartbeatPayload();
    const consumed = await this._consumeHeartbeatResponse(resp, {
      reason,
      heartbeatSeq: receivedHeartbeatSeq,
      waitForSteers,
      waitForApprovalProbes,
      waitForSpeedProbes,
      waitForReleasePages,
      deferSessionRenew,
      confirmDepth,
    });
    return {
      admission,
      response: resp,
      heartbeatSeq: receivedHeartbeatSeq,
      ...consumed,
    };
  }

  /**
   * 统一消费单次心跳回包（主周期心跳与各类辅助确认心跳共用）。
   */
  async _consumeHeartbeatResponse(
    resp,
    {
      reason = 'heartbeat',
      heartbeatSeq = null,
      waitForSteers = false,
      waitForApprovalProbes = false,
      waitForSpeedProbes = false,
      waitForReleasePages = true,
      deferSessionRenew = false,
      confirmDepth = 0,
    } = {},
  ) {
    if (!resp || typeof resp !== 'object') {
      return { renewed: false, releasedAny: false, earlyClosedAny: false, releasedSlotIds: new Set() };
    }

    const receivedHeartbeatSeq = Number.isInteger(Number(heartbeatSeq)) && Number(heartbeatSeq) >= 0
      ? Number(heartbeatSeq)
      : Number(this.heartbeatSeq);

    if (isSessionRenewRequired(resp)) {
      this.eventLogger?.emit('heartbeat_session_renew_required', { session_gen: this.sessionGen, reason }, 'warn');
      // 若当前正处于 enqueueTaskWork(taskId) 同步调用栈内（如 platform_task_limit 同步心跳），
      // 必须异步触发 ensureRegistered() 防止 reconcileOnReconnect -> enqueueTaskWork(taskId) 永久自死锁
      if (deferSessionRenew) {
        this.trackBackgroundWork(this.ensureRegistered());
      } else {
        await this.ensureRegistered();
      }
      return { renewed: true, releasedAny: false, earlyClosedAny: false, releasedSlotIds: new Set() };
    }

    if (resp.drain) {
      this.triggerDrain('gateway_drain_directive');
    }

    const releasePages = Array.isArray(resp.release_pages) ? resp.release_pages : [];
    let releasedAny = false;
    let earlyClosedAny = false;
    const releasedSlotIds = new Set();

    const executeReleasePagesBatch = async (trackedSlotIds = []) => {
      let batchReleasedAny = false;
      let batchEarlyClosedAny = false;
      const batchSlotIds = new Set();
      try {
        for (const rel of releasePages) {
          if (!rel || !rel.task_id) continue;
          let slotHint = null;
          let ok = false;
          try {
            slotHint = this.activeLeases.get(rel.task_id)?.slotId
              || this.ledger.getTask(rel.task_id)?.slot_id
              || rel.slot_id
              || null;
            ok = await this.enqueueTaskWork(rel.task_id, () => this.handleReleasePageDirective(rel));
          } catch (err) {
            this.eventLogger?.emit('release_page_directive_error', {
              task_id: rel?.task_id || null,
              error: err?.message || 'unknown',
            }, 'warn');
          }
          if (ok) {
            batchReleasedAny = true;
            if (slotHint) batchSlotIds.add(slotHint);
            if (String(rel.reason || '').trim().toLowerCase() === 'early_close_after_claim') {
              batchEarlyClosedAny = true;
            }
          }
        }
      } finally {
        for (const sid of trackedSlotIds) {
          this._decSlotReleaseInFlight(sid);
        }
      }

      // 收到 early_close_after_claim 关完页后立即补发一拍确认心跳（并同样消费其回包，限定最大嵌套深度防死循环），
      // 使网关无需干等下一轮心跳周期即可秒派下一单；紧接着唤醒挂起中的旧长轮询立即重拉最新可用槽位
      if (batchEarlyClosedAny && !this.draining && confirmDepth < 2) {
        await this._sendAndConsumeHeartbeat({
          reason: 'early_close_confirm',
          waitForSteers,
          waitForApprovalProbes,
          waitForSpeedProbes,
          waitForReleasePages,
          confirmDepth: confirmDepth + 1,
        }).catch((err) => {
          this.eventLogger?.emit('early_close_confirm_heartbeat_error', { error: err?.message || 'unknown' }, 'warn');
        });
      }
      if (batchReleasedAny && !this.draining && batchSlotIds.size > 0) {
        this.wakePullLoopForSlots(
          Array.from(batchSlotIds),
          batchEarlyClosedAny ? 'early_close_heartbeat_confirmed' : 'terminal_page_released',
        );
      }
      return { batchReleasedAny, batchEarlyClosedAny, batchSlotIds };
    };

    const shouldAwaitReleasePages = Boolean(
      waitForReleasePages || (this.draining && this.config.machineRole === MACHINE_ROLES.DEV_FALLBACK),
    );
    const asyncReleasingSlotIds = new Set();
    if (releasePages.length > 0) {
      const trackedSlotIds = [];
      for (const rel of releasePages) {
        if (!rel || !rel.task_id) continue;
        let sid = rel?.slot_id || this.activeLeases.get(rel.task_id)?.slotId || null;
        if (!sid) {
          try {
            sid = this.ledger.getTask(rel.task_id)?.slot_id || null;
          } catch {
            sid = null;
          }
        }
        if (sid) {
          this._incSlotReleaseInFlight(sid);
          trackedSlotIds.push(sid);
          if (!shouldAwaitReleasePages) asyncReleasingSlotIds.add(sid);
        }
      }
      const releaseWork = this.trackBackgroundWork(executeReleasePagesBatch(trackedSlotIds));
      if (shouldAwaitReleasePages) {
        const relSummary = (await releaseWork) || { batchReleasedAny: false, batchEarlyClosedAny: false, batchSlotIds: new Set() };
        releasedAny = Boolean(relSummary.batchReleasedAny);
        earlyClosedAny = Boolean(relSummary.batchEarlyClosedAny);
        for (const sid of relSummary.batchSlotIds || []) releasedSlotIds.add(sid);
      }
    }

    const steers = Array.isArray(resp.steer_dispatches) ? resp.steer_dispatches : [];
    const steerPromises = [];
    for (const steer of steers) {
      const sp = this.trackBackgroundWork(
        this.enqueueTaskWork(steer.task_id, () => this.handleSteerDispatch(steer)),
      );
      steerPromises.push(sp);
    }

    // V2.1.2 静默审批巡检：异步后台执行（单拍最多 2 条，绝不阻塞心跳主循环）；
    // 固定绑定收到该条指令那一拍的 receivedHeartbeatSeq（绝不取后续递增后的最新 heartbeatSeq）
    const approvalProbes = Array.isArray(resp.approval_probes) ? resp.approval_probes.slice(0, 2) : [];
    const approvalProbePromises = [];
    for (const probe of approvalProbes) {
      if (!probe || !probe.task_id) continue;
      const ap = this.trackBackgroundWork(
        this.enqueueTaskWork(probe.task_id, () => this.handleApprovalProbe(probe, { heartbeatSeq: receivedHeartbeatSeq })),
      );
      approvalProbePromises.push(ap);
    }

    // V2.2 渠道 B 按需手动纯文本流式测速取样：单拍最多 1 条、绝不阻塞心跳主循环、严禁自动定时拉起；
    // 同拍若有 approval_probes / steers 指向同槽，优先让位给高优先级业务巡检与续传
    const reservedSlots = new Set(asyncReleasingSlotIds);
    for (const st of steers) {
      const sid = st?.slot_id || (st?.task_id ? this.activeLeases.get(st.task_id)?.slotId : null);
      if (sid) reservedSlots.add(sid);
    }
    for (const ap of approvalProbes) {
      const sid =
        ap?.slot_id ||
        (ap?.task_id ? this.activeLeases.get(ap.task_id)?.slotId || this.ledger.getTask(ap.task_id)?.slot_id : null);
      if (sid) reservedSlots.add(sid);
    }

    const speedProbes = Array.isArray(resp.speed_probes) ? resp.speed_probes.slice(0, 1) : [];
    const speedProbePromises = [];
    for (const sProbe of speedProbes) {
      if (!sProbe || !sProbe.probe_id) continue;
      const sp = this.trackBackgroundWork(
        this.handleSpeedProbe(sProbe, { heartbeatResp: resp, reservedSlots, reportToGateway: true, allowLaunch: true }),
      );
      speedProbePromises.push(sp);
    }

    // 让已入队的单任务微任务推进一拍同步置位 slotApprovalProbeInFlight，防止 beforeReapSlot 场景下的同拍误回收
    if (approvalProbePromises.length > 0 || steerPromises.length > 0) {
      await Promise.resolve();
    }

    if (waitForSteers && steerPromises.length > 0) {
      await Promise.allSettled(steerPromises);
    }
    if (waitForApprovalProbes && approvalProbePromises.length > 0) {
      await Promise.allSettled(approvalProbePromises);
    }
    if (waitForSpeedProbes && speedProbePromises.length > 0) {
      await Promise.allSettled(speedProbePromises);
    }

    return { renewed: false, releasedAny, earlyClosedAny, releasedSlotIds };
  }

  /**
   * 后台单飞执行闲置非保活浏览器回收与保活浏览器安全轮换（含临回收顺风车用量采样），
   * 通过防重入锁避免周期心跳连续触发重入，且绝不阻塞周期心跳主路径。
   */
  _triggerIdleReapWork({ availRamMb = null, waitForReleasePages = false } = {}) {
    if (this._idleReapPromise) {
      return this._idleReapPromise;
    }
    const work = this.trackBackgroundWork(
      this.chromePool
        .reapIdleBrowsers(Date.now(), {
          availRamMb,
          isSlotProtected: (sid) =>
            this.isSlotSpeedOccupied(sid) ||
            this.slotDispatchInFlight.has(sid) ||
            this.slotQuotaProbeInFlight.has(sid) ||
            this.slotApprovalProbeInFlight.has(sid) ||
            this._isSlotReleasing(sid) ||
            this.hasOpenPageOnSlot(sid),
          beforeReapSlot: async (sid) => {
            // 临闲置关闭/安全轮换前最后搭一趟顺风车采样（仅活槽且已到采样周期，绝不唤醒休眠槽），回包同样统一消费绝不吞指令
            const probeRes = await this.maybePiggybackQuotaProbe(sid, { reason: 'before_idle_reap' });
            if (probeRes?.probed && this.running && !this.draining) {
              await this._sendAndConsumeHeartbeat({
                reason: 'before_idle_reap_quota_heartbeat',
                waitForReleasePages,
              }).catch((err) => {
                this.eventLogger?.emit('quota_probe_heartbeat_error', { slot_id: sid, trigger: 'before_idle_reap', error: err?.message || 'unknown' }, 'warn');
              });
            }
          },
        })
        .catch((err) => {
          this.eventLogger?.emit('idle_browser_reap_error', { error: err?.message || 'unknown' }, 'warn');
          return [];
        })
        .finally(() => {
          this.pruneStaleTaskAttachments(Date.now());
          if (this._idleReapPromise === work) {
            this._idleReapPromise = null;
          }
        }),
    );
    this._idleReapPromise = work;
    return work;
  }

  async _runHeartbeatInternal({
    waitForSteers = false,
    waitForApprovalProbes = false,
    waitForSpeedProbes = false,
    waitForReleasePages = true,
    waitForIdleReap = true,
  } = {}) {
    const { admission, response: resp, renewed, releasedAny } = await this._sendAndConsumeHeartbeat({
      reason: 'periodic_heartbeat',
      waitForSteers,
      waitForApprovalProbes,
      waitForSpeedProbes,
      waitForReleasePages,
      confirmDepth: 0,
    });

    if (renewed) {
      return { admission, response: resp, renewed: true };
    }

    if (this.unconfirmedSpeedPages.size > 0) {
      await this.reconcileUnconfirmedSpeedPages().catch(() => {});
    }

    if (!(this.draining && this.config.machineRole === MACHINE_ROLES.DEV_FALLBACK)) {
      const idleReapPromise = this._triggerIdleReapWork({
        availRamMb: admission?.availRamMb ?? null,
        waitForReleasePages,
      });
      if (waitForIdleReap) {
        await idleReapPromise;
      }
    }

    // 对仍活着的空闲槽（如刚早关页空闲或 keep_warm 常驻活槽）异步搭顺风车采样，单拍至多 1 槽、绝不阻塞心跳或唤醒休眠 Chrome
    if (this.running && !this.draining && typeof this.driver?.probeSlotUsage === 'function') {
      const nowMs = Date.now();
      for (const cfgSlot of this.config.slots) {
        const sid = cfgSlot.slotId;
        const slotObj = typeof this.chromePool?.getSlot === 'function' ? this.chromePool.getSlot(sid) : null;
        const aliveOwned = Boolean(
          slotObj && slotObj.ownedProcess && slotObj.handle && typeof slotObj.handle.isAlive === 'function' && slotObj.handle.isAlive(),
        );
        const isAlive = Boolean(slotObj && (aliveOwned || (!slotObj.ownedProcess && slotObj.browserRunning)));
        if (
          isAlive &&
          slotObj.state === SLOT_STATES.READY &&
          !slotObj.manualLoginActive &&
          !this.slotDispatchInFlight.has(sid) &&
          !this.slotQuotaProbeInFlight.has(sid) &&
          !this.slotApprovalProbeInFlight.has(sid) &&
          !this.isSlotSpeedOccupied(sid) &&
          !this.hasOpenPageOnSlot(sid) &&
          this.isQuotaProbeDue(sid, nowMs)
        ) {
          this.trackBackgroundWork(
            this.maybePiggybackQuotaProbe(sid, { reason: 'heartbeat_idle_piggyback', nowMs }).then(async (probeRes) => {
              if (probeRes?.probed && this.running && !this.draining) {
                await this._sendAndConsumeHeartbeat({
                  reason: 'idle_piggyback_quota_heartbeat',
                  waitForReleasePages: false,
                }).catch((err) => {
                  this.eventLogger?.emit('quota_probe_heartbeat_error', { slot_id: sid, trigger: 'heartbeat_idle_piggyback', error: err?.message || 'unknown' }, 'warn');
                });
              }
            }),
          );
          break;
        }
      }
    }

    // dev_fallback 在收到 drain 且全部活跃页与租约排空后：先补发一拍 browser_active_pages=0 确认心跳，再优雅退出
    if (
      this.draining &&
      this.config.machineRole === MACHINE_ROLES.DEV_FALLBACK &&
      this.driver.getActivePageCount() === 0 &&
      this.getSpeedOccupiedSlotCount() === 0 &&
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

  /**
   * 判定指定任务当前是否被允许执行沙箱「运行命令」自动放行（同时受显式开关与单任务累计上限约束）。
   */
  canAutoApproveSandboxForTask(taskId) {
    return this.canAutoApproveForTask(taskId, APPROVAL_KINDS.SANDBOX_RUN_COMMAND);
  }

  /**
   * 判定指定任务当前是否被允许执行自家 Superswarm Mcp 官方 12 工具偶发确认卡自动放行（独立显式开关 + 共享单任务累计上限）。
   */
  canAutoApproveMcpForTask(taskId) {
    return this.canAutoApproveForTask(taskId, APPROVAL_KINDS.SUPERSWARM_MCP_TOOL);
  }

  /**
   * 判定指定任务当前是否被允许执行「黑名单硬护栏 + 仅点一次性允许」自动放行（显式开关 + 共享单任务累计上限）。
   */
  canAutoApproveBlacklistForTask(taskId) {
    return this.canAutoApproveForTask(taskId, APPROVAL_KINDS.CLOUD_TOOL_ACTION);
  }

  canAutoApproveForTask(taskId, kind = APPROVAL_KINDS.SANDBOX_RUN_COMMAND) {
    const blacklistOn = Boolean(this.config.autoApproveBlacklistMode);
    let enabled = false;
    if (kind === APPROVAL_KINDS.CLOUD_TOOL_ACTION) {
      enabled = blacklistOn;
    } else if (kind === APPROVAL_KINDS.SUPERSWARM_MCP_TOOL) {
      enabled = Boolean(this.config.autoApproveSuperswarmMcpTool) || blacklistOn;
    } else if (kind === APPROVAL_KINDS.SANDBOX_RUN_COMMAND) {
      enabled = Boolean(this.config.autoApproveSandboxRunCommand) || blacklistOn;
    }
    const limit = Number(this.config.maxAutoApprovalsPerTask ?? DEFAULTS.MAX_AUTO_APPROVALS_PER_TASK);
    const usedCount = typeof this.ledger?.getAutoApprovalCount === 'function'
      ? this.ledger.getAutoApprovalCount(taskId)
      : 0;
    if (!enabled) {
      return { allowed: false, usedCount, limit, reason: 'switch_disabled' };
    }
    if (limit <= 0 || usedCount >= limit) {
      return { allowed: false, usedCount, limit, reason: 'per_task_limit_reached' };
    }
    return { allowed: true, usedCount, limit, reason: 'ok' };
  }

  /**
   * V2.1.2 单次上报 POST /runner/v1/approval_report（绝不自动重试，防止网络回执不明造成重复计数；
   * 必带 X-Approval-Ref 供核心精确一次消费；若核心回 {ok:true, applied:false} 仅记录不重试不重复动作）。
   */
  async reportApprovalSafe({
    taskId,
    leaseGeneration,
    slotId,
    outcome,
    approvalKind = null,
    clearReason = null,
    approvalRef,
  }) {
    if (typeof this.gateway?.reportApproval !== 'function') {
      return { reported: false, applied: false, reason: 'gateway_no_report_approval' };
    }
    const normalizedClearReason =
      outcome === APPROVAL_OUTCOMES.CLEAR && clearReason === APPROVAL_CLEAR_REASONS.GENERATING
        ? APPROVAL_CLEAR_REASONS.GENERATING
        : null;
    try {
      const resp = await this.gateway.reportApproval({
        sessionGen: this.sessionGen,
        taskId,
        leaseGeneration,
        slotId,
        outcome,
        approvalKind,
        clearReason: normalizedClearReason,
        approvalRef,
      });
      const applied = resp?.applied !== false;
      if (!applied) {
        this.eventLogger?.emit('approval_report_not_applied', {
          task_id: taskId,
          lease_generation: leaseGeneration,
          slot_id: slotId,
          outcome,
          approval_kind: approvalKind,
          clear_reason: normalizedClearReason,
          approval_ref: approvalRef,
        });
      }
      return { reported: true, applied, response: resp };
    } catch (err) {
      this.eventLogger?.emit('approval_report_failed', {
        task_id: taskId,
        lease_generation: leaseGeneration,
        slot_id: slotId,
        outcome,
        approval_kind: approvalKind,
        clear_reason: normalizedClearReason,
        approval_ref: approvalRef,
        status_code: err?.statusCode ?? null,
        error_code: extractGatewayErrorCode(err) || null,
        error: err?.message || 'unknown',
      }, 'warn');
      return { reported: false, applied: false, error: err?.message || 'unknown' };
    }
  }

  /**
   * 处理心跳回包下发的单个 approval_probes 静默巡检指令：
   * - 严守单槽锁、非 draining、内存红线与非手动登录；
   * - 每次心跳派查严格只调用一次 POST /runner/v1/approval_report，附 X-Approval-Ref: probe:<当拍 heartbeat_seq>，网络回执不明绝不重发；
   * - 遇已闲置回收的槽位按需临时拉起，扫完立即关闭标签页并及时回收，严守 0 残留与内存红线。
   */
  async handleApprovalProbe(probe, { heartbeatSeq = null } = {}) {
    const taskId = String(probe?.task_id || '').trim();
    const leaseGeneration = Number(probe?.lease_generation);
    const active = taskId ? this.activeLeases.get(taskId) : null;
    const localTask = taskId ? this.ledger.getTask(taskId) : null;
    const slotId = String(probe?.slot_id || active?.slotId || localTask?.slot_id || '').trim();
    const probeSeq = Number.isInteger(Number(heartbeatSeq)) && Number(heartbeatSeq) >= 0
      ? Number(heartbeatSeq)
      : Number(this.heartbeatSeq);
    const approvalRef = `probe:${probeSeq}`;

    if (!taskId || !slotId || !Number.isInteger(leaseGeneration) || leaseGeneration < 0) {
      return { probed: false, skipped: 'invalid_probe_payload' };
    }
    if (this.draining || this.stopped || typeof this.driver?.probeTaskApproval !== 'function') {
      return { probed: false, skipped: 'unsupported_or_draining' };
    }
    const currentGen = active?.leaseGeneration ?? localTask?.lease_generation ?? 0;
    if (leaseGeneration < Number(currentGen)) {
      return { probed: false, skipped: 'stale_generation' };
    }
    if (this.driver.hasActivePage(taskId)) {
      return { probed: false, skipped: 'active_page_already_open' };
    }
    const chatUrl = this.ledger.getChatUrl(taskId);
    if (!chatUrl) {
      return { probed: false, skipped: 'chat_url_missing' };
    }
    if (
      this.taskApprovalProbeInFlight.has(taskId) ||
      this.slotDispatchInFlight.has(slotId) ||
      this.slotQuotaProbeInFlight.has(slotId) ||
      this.slotApprovalProbeInFlight.has(slotId) ||
      this.isSlotSpeedOccupied(slotId) ||
      this.hasOpenPageOnSlot(slotId)
    ) {
      return { probed: false, skipped: 'slot_or_task_busy' };
    }
    const slotObj = typeof this.chromePool?.getSlot === 'function' ? this.chromePool.getSlot(slotId) : null;
    if (
      !slotObj ||
      slotObj.manualLoginActive ||
      slotObj.state === SLOT_STATES.REAUTH_PAUSED ||
      slotObj.state === SLOT_STATES.CHALLENGE_PAUSED ||
      slotObj.state === SLOT_STATES.COOLDOWN ||
      slotObj.state === SLOT_STATES.DISABLED
    ) {
      return { probed: false, skipped: 'slot_unavailable_or_paused' };
    }
    const admission = this.evaluateAdmission();
    if (!admission.admitNewDispatch) {
      return { probed: false, skipped: admission.reason };
    }

    const sandboxAutoPolicy = this.canAutoApproveSandboxForTask(taskId);
    const mcpAutoPolicy = this.canAutoApproveMcpForTask(taskId);
    const blacklistAutoPolicy = this.canAutoApproveBlacklistForTask(taskId);
    if (
      (this.config.autoApproveSandboxRunCommand && !sandboxAutoPolicy.allowed) ||
      (this.config.autoApproveSuperswarmMcpTool && !mcpAutoPolicy.allowed) ||
      (this.config.autoApproveBlacklistMode && !blacklistAutoPolicy.allowed)
    ) {
      this.eventLogger?.emit('approval_auto_limit_reached', {
        task_id: taskId,
        slot_id: slotId,
        used_count: sandboxAutoPolicy.usedCount,
        limit: sandboxAutoPolicy.limit,
      }, 'warn');
    }

    this.slotApprovalProbeInFlight.add(slotId);
    this.taskApprovalProbeInFlight.add(taskId);
    this._abortActivePullIfContainsSlot(slotId, 'slot_reserved_for_approval_probe');
    try {
      const probeRes = await this.driver.probeTaskApproval({
        slotId,
        taskId,
        chatUrl,
        allowAutoApprove: sandboxAutoPolicy.allowed,
        allowAutoApproveMcp: mcpAutoPolicy.allowed,
        allowAutoApproveBlacklist: blacklistAutoPolicy.allowed,
        allowLaunch: true,
        closeAfterIfLaunched: !slotObj.keepWarm,
      });
      if (!probeRes?.probed || !probeRes.outcome) {
        this.eventLogger?.emit('approval_probe_skipped', {
          task_id: taskId,
          lease_generation: leaseGeneration,
          slot_id: slotId,
          reason: probeRes?.reason || 'probe_incomplete',
        }, 'warn');
        return { probed: false, skipped: probeRes?.reason || 'probe_incomplete' };
      }

      let autoCount = sandboxAutoPolicy.usedCount;
      if (probeRes.outcome === APPROVAL_OUTCOMES.AUTO_APPROVED && typeof this.ledger?.incrementAutoApprovalCount === 'function') {
        autoCount = this.ledger.incrementAutoApprovalCount(taskId);
      }

      const resolvedClearReason =
        probeRes.outcome === APPROVAL_OUTCOMES.CLEAR &&
        probeRes.clearReason === APPROVAL_CLEAR_REASONS.GENERATING
          ? APPROVAL_CLEAR_REASONS.GENERATING
          : null;

      const reportRes = await this.reportApprovalSafe({
        taskId,
        leaseGeneration,
        slotId,
        outcome: probeRes.outcome,
        approvalKind: probeRes.approvalKind ?? null,
        clearReason: resolvedClearReason,
        approvalRef,
      });

      this.eventLogger?.emit('approval_probe_completed', {
        task_id: taskId,
        lease_generation: leaseGeneration,
        slot_id: slotId,
        approval_ref: approvalRef,
        outcome: probeRes.outcome,
        approval_kind: probeRes.approvalKind ?? null,
        clear_reason: resolvedClearReason,
        mcp_tool_name: probeRes.toolName ?? null,
        auto_approval_count: autoCount,
        rpc_settle_reason: probeRes.rpcSettleReason ?? null,
        post_settled_count: Number.isInteger(probeRes.postSettledCount) ? probeRes.postSettledCount : 0,
        post_click_dwell_ms: Number.isFinite(Number(probeRes.postClickDwellMs)) ? probeRes.postClickDwellMs : null,
        reported: Boolean(reportRes.reported),
        applied: Boolean(reportRes.applied),
        reason: probeRes.reason || null,
      }, (
        probeRes.outcome === APPROVAL_OUTCOMES.WAITING_APPROVAL ||
        probeRes.outcome === APPROVAL_OUTCOMES.FINISHED_WITHOUT_COMPLETE ||
        probeRes.outcome === APPROVAL_OUTCOMES.PLATFORM_TRANSIENT_ERROR ||
        probeRes.outcome === APPROVAL_OUTCOMES.POLICY_REFUSAL
      ) ? 'warn' : 'info');

      return {
        probed: true,
        outcome: probeRes.outcome,
        approvalKind: probeRes.approvalKind ?? null,
        clearReason: resolvedClearReason,
        reason: probeRes.reason || null,
        toolName: probeRes.toolName ?? null,
        approvalRef,
        reported: Boolean(reportRes.reported),
        applied: Boolean(reportRes.applied),
        autoApprovalCount: autoCount,
      };
    } finally {
      this.slotApprovalProbeInFlight.delete(slotId);
      this.taskApprovalProbeInFlight.delete(taskId);
      if (this.running && !this.draining && this.isSlotAvailableForPull(slotId)) {
        this.wakePullLoopForSlots([slotId], 'approval_probe_finished');
      }
    }
  }

  /**
   * V2.2 单次上报 POST /runner/v1/sample_report（绝不跨入口重发，必带 X-Sample-Ref: <probe_id>；
   * 若核心回 {ok:true, applied:false} 仅记录审计日志，绝不重跑或重发）。
   */
  async reportSampleSafe(report) {
    if (typeof this.gateway?.reportSample !== 'function') {
      return { reported: false, applied: false, reason: 'gateway_no_report_sample' };
    }
    try {
      const resp = await this.gateway.reportSample(report, { sampleRef: report.probe_id });
      const applied = resp?.applied !== false;
      if (!applied) {
        this.eventLogger?.emit('sample_report_not_applied', {
          probe_id: report.probe_id,
          slot_id: report.slot_id,
          outcome: report.outcome,
          sample_quality: report.sample_quality,
        });
      }
      return { reported: true, applied, response: resp };
    } catch (err) {
      const statusCode = err?.statusCode ?? null;
      const errorCode = extractGatewayErrorCode(err) || null;
      this.eventLogger?.emit('sample_report_failed', {
        probe_id: report?.probe_id || '',
        slot_id: report?.slot_id || '',
        outcome: report?.outcome || '',
        status_code: statusCode,
        error_code: errorCode,
        error: err?.message || 'unknown',
      }, 'warn');
      return {
        reported: false,
        applied: false,
        statusCode,
        errorCode,
        error: err?.message || 'unknown',
      };
    }
  }

  /**
   * 当某槽位进入测速占用且当前挂起的长轮询 pull_lease 仍包含该槽时，主动中止旧长轮询促其立即用不含该槽的最新集合重拉。
   */
  _abortActivePullIfContainsSlot(slotId, reason = 'slot_reserved_for_speed_probe') {
    if (!slotId || !this._activePull || !this._activePull.controller) return false;
    if (this._activePull.controller.signal.aborted) return false;
    if (!this._activePull.availableSlotIds.has(slotId)) return false;
    this._activePull.refreshed = true;
    this._activePull.refreshReason = reason;
    this._activePull.controller.abort();
    return true;
  }

  /**
   * 解析 speed_probes[].expires_at（主口径为正整数 UTC epoch ms，兼容 ISO-8601 字符串）。
   * 若调用方显式提供了该字段但值 <= 0 或无法解析，返回 NaN 走 Fail-Closed 过期拦截。
   */
  _parseSpeedProbeExpiresAtMs(raw) {
    if (raw === null || raw === undefined) return null;
    if (typeof raw === 'number') {
      return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : Number.NaN;
    }
    if (typeof raw === 'string') {
      const trimmed = raw.trim();
      if (!trimmed) return Number.NaN;
      if (/^-?\d+$/.test(trimmed)) {
        const num = Number(trimmed);
        return Number.isFinite(num) && num > 0 ? Math.floor(num) : Number.NaN;
      }
      const parsed = Date.parse(trimmed);
      return Number.isFinite(parsed) && parsed > 0 ? parsed : Number.NaN;
    }
    return Number.NaN;
  }

  /**
   * 处理心跳下发或本机回环手动触发的单次 V2.2 双锚流式测速取样（严守硬准入与零残留）：
   * - 严守：avail_ram_mb >= 4608、queued == 0、全机同刻最多 1 路测速（绝不同时锁双槽）、目标槽严格 ready 且无活跃任务/其他探针；
   * - 任一门槛不满足则一次性上报 outcome="skipped", sample_quality="skipped" 与精确原因码；
   * - 绝不污染业务账本（runner-ledger.json）、绝不落盘原文、finally 必释槽并唤醒拉单循环。
   */
  async handleSpeedProbe(probe, { heartbeatResp = null, reservedSlots = null, reportToGateway = true, allowLaunch = true } = {}) {
    const probeId = String(probe?.probe_id || '').trim();
    const slotId = String(probe?.slot_id || '').trim();
    const rawRequestedModel = String(probe?.requested_model || GEMINI_MODELS.CARBON).trim();
    const resolvedModel = resolveRequestedGeminiModel(rawRequestedModel);
    const requestedModel = resolvedModel.ok ? resolvedModel.model : null;
    const hasRawMode = probe?.mode !== undefined && probe?.mode !== null;
    const mode = hasRawMode ? (normalizeModeRequest(probe.mode) || '') : GEMINI_MODES.TASK;
    const isAllowedSpeedMode = mode === GEMINI_MODES.TASK || mode === GEMINI_MODES.CHAT;
    const hasPrimaryEffort = probe?.requested_effort !== undefined && probe?.requested_effort !== null;
    const hasFallbackEffort = probe?.effort !== undefined && probe?.effort !== null;
    const primaryEffortIsEmptyString = hasPrimaryEffort && typeof probe.requested_effort === 'string' && probe.requested_effort.trim() === '';
    const rawRequestedEffort = (hasPrimaryEffort && !(mode === GEMINI_MODES.CHAT && primaryEffortIsEmptyString && hasFallbackEffort))
      ? probe.requested_effort
      : (hasFallbackEffort ? probe.effort : null);
    const hasRawEffort = hasPrimaryEffort || hasFallbackEffort;
    const requestedEffort = hasRawEffort ? normalizeEffortRequest(rawRequestedEffort) : null;
    const invalidTaskEffort = mode === GEMINI_MODES.TASK && hasRawEffort;
    const rawPromptProfile = probe?.prompt_profile !== undefined && probe?.prompt_profile !== null
      ? String(probe.prompt_profile).trim()
      : '';
    const promptProfile = rawPromptProfile || SPEED_SAMPLE_DEFAULTS.DEFAULT_PROMPT_PROFILE;
    const allowedPromptProfiles = new Set([
      ...Object.values(SPEED_PROMPT_PROFILES),
      ...LEGACY_SPEED_PROMPT_PROFILES,
    ]);
    const isAllowedPromptProfile = allowedPromptProfiles.has(promptProfile);
    const targetTokens = probe?.target_tokens ?? SPEED_SAMPLE_DEFAULTS.DEFAULT_TARGET_TOKENS;
    const maxDurationSec = probe?.max_duration_sec ?? SPEED_SAMPLE_DEFAULTS.DEFAULT_MAX_DURATION_SEC;
    // V2.2.10 向后兼容能力开关：仅核心在 speed_probes[] 显式下发 diagnostics_v2 === true 时开启 10 个可选诊断键
    const diagnosticsV2 = probe?.diagnostics_v2 === true;
    // V2.2.14 本轮短答五重采集自证协商开关：仅核心同时显式下发 short_turn_verify_supported === true && diagnostics_v2 才上报 short_turn_verified；老核心严格省略防 400
    const shortTurnVerifySupported = Boolean(diagnosticsV2 && probe?.short_turn_verify_supported === true);
    // V2.2.11 线协议精确门控：仅核心显式下发 tokenizer_version="tok_est_v2" 才切 v2 公式与 preconnected_stream；缺失默认旧 "tok_est_v1"
    const rawTokVersion = probe?.tokenizer_version !== undefined && probe?.tokenizer_version !== null && String(probe.tokenizer_version).trim() !== ''
      ? String(probe.tokenizer_version).trim()
      : SPEED_TOKENIZER_VERSIONS.TOK_EST_V1;
    const allowedTokVersions = new Set(Object.values(SPEED_TOKENIZER_VERSIONS));
    const tokenizerVersion = allowedTokVersions.has(rawTokVersion) ? rawTokVersion : null;

    if (!probeId || !slotId) {
      return { probed: false, skipped: 'invalid_probe_payload', report: null };
    }
    const resolvedPromptVersion = resolveSpeedPromptVersion(promptProfile);
    const invalidV3Contract =
      resolvedPromptVersion === SPEED_SAMPLE_DEFAULTS.PROMPT_VERSION_V3 &&
      (!diagnosticsV2 || tokenizerVersion !== SPEED_TOKENIZER_VERSIONS.TOK_EST_V2);
    if (!requestedModel || !isAllowedSpeedMode || invalidTaskEffort || (hasRawEffort && !requestedEffort) || !tokenizerVersion || !isAllowedPromptProfile || invalidV3Contract) {
      this.eventLogger?.emit('speed_sample_invalid_payload', {
        probe_id: probeId,
        slot_id: slotId,
        requested_model: rawRequestedModel,
        requested_effort: hasRawEffort ? String(rawRequestedEffort) : null,
        prompt_profile: promptProfile,
        prompt_version: resolvedPromptVersion,
        diagnostics_v2: diagnosticsV2,
        tokenizer_version: rawTokVersion,
        deprecated_model: Boolean(resolvedModel.deprecated),
        mode: mode || (hasRawMode ? String(probe.mode) : ''),
      }, 'warn');
      return { probed: false, skipped: 'invalid_probe_payload', report: null };
    }
    if (this.probeSpeedIdsInFlight.has(probeId)) {
      return { probed: false, skipped: 'duplicate_in_flight', report: null };
    }

    const emitSkip = async (skipReason) => {
      const skipDiag = diagnosticsV2
        ? {
            dispatch_stage: SPEED_DISPATCH_STAGES.BEFORE_SEND,
            stop_check_state: SPEED_STOP_CHECK_STATES.STOPPED_CONFIRMED,
            page_closed_confirmed: true,
            nonce_matched: false,
            short_answer_class: SPEED_SHORT_ANSWER_CLASSES.NONE,
            net_anchor_mode: SPEED_NET_ANCHOR_MODES.NONE,
            steady_points: 0,
            text_regressed: false,
            finish_basis: SPEED_FINISH_BASES.ERROR,
            prompt_version: resolveSpeedPromptVersion(promptProfile),
            ...(shortTurnVerifySupported ? { short_turn_verified: false } : {}),
          }
        : null;
      const skipReport = buildNonCompletedSampleReport({
        sessionGen: this.sessionGen,
        probeId,
        slotId,
        requestedModel,
        requestedEffort,
        mode,
        promptProfile,
        outcome: SAMPLE_OUTCOMES.SKIPPED,
        skipOrErrorReason: skipReason,
        tokenizerVersion,
        diagnosticsV2,
        diagnostics: skipDiag,
      });
      let reportRes = { reported: false, applied: false };
      if (reportToGateway) {
        reportRes = await this.reportSampleSafe(skipReport);
      }
      this.eventLogger?.emit('speed_sample_skipped', {
        probe_id: probeId,
        slot_id: slotId,
        mode,
        requested_model: requestedModel,
        requested_effort: requestedEffort,
        prompt_profile: promptProfile,
        prompt_version: resolveSpeedPromptVersion(promptProfile),
        tokenizer_version: tokenizerVersion,
        reason: skipReason,
        reported: Boolean(reportRes.reported),
        applied: Boolean(reportRes.applied),
      }, 'info');
      return {
        probed: false,
        skipped: skipReason,
        report: skipReport,
        reported: Boolean(reportRes.reported),
        applied: Boolean(reportRes.applied),
      };
    };

    // 1. 过期检查（优先于一切执行；非法/非正数显式 expires_at 按 Fail-Closed 判过期）
    const expiresAtMs = this._parseSpeedProbeExpiresAtMs(probe?.expires_at);
    if (expiresAtMs !== null && (Number.isNaN(expiresAtMs) || Date.now() >= expiresAtMs)) {
      return emitSkip(SAMPLE_SKIP_OR_ERROR_REASONS.PROBE_EXPIRED);
    }

    // 2. 执行器排空/停机或队列非空检查（汇总全部常见 queued 字段，任一 > 0 即拒）
    if (this.draining || this.stopped) {
      return emitSkip(SAMPLE_SKIP_OR_ERROR_REASONS.SLOT_NOT_READY);
    }
    const queuedCandidates = [
      heartbeatResp?.queued,
      heartbeatResp?.queued_count,
      heartbeatResp?.queued_tasks,
      heartbeatResp?.queue_depth,
      heartbeatResp?.counters?.queued,
      probe?.queued,
      probe?.queued_count,
    ];
    const hasQueuedWork = queuedCandidates.some((v) =>
      Array.isArray(v) ? v.length > 0 : (Number.isFinite(Number(v)) && Number(v) > 0),
    );
    if (hasQueuedWork || this.slotDispatchInFlight.size > 0) {
      return emitSkip(SAMPLE_SKIP_OR_ERROR_REASONS.QUEUE_NOT_EMPTY);
    }

    // 3. 内存硬门禁（>= 4608 MiB，比普通业务更保守）
    const admission = this.evaluateAdmission();
    if (!Number.isFinite(admission.availRamMb) || admission.availRamMb < SPEED_SAMPLE_DEFAULTS.MIN_AVAIL_RAM_MB) {
      return emitSkip(SAMPLE_SKIP_OR_ERROR_REASONS.RAM_BELOW_THRESHOLD);
    }

    // 4. 槽位存在性与健康态检查（严格区分不可用暂停态 vs 忙碌态）
    const slotObj = typeof this.chromePool?.getSlot === 'function' ? this.chromePool.getSlot(slotId) : null;
    if (
      !slotObj ||
      slotObj.manualLoginActive ||
      slotObj.state === SLOT_STATES.REAUTH_PAUSED ||
      slotObj.state === SLOT_STATES.CHALLENGE_PAUSED ||
      slotObj.state === SLOT_STATES.COOLDOWN ||
      slotObj.state === SLOT_STATES.DISABLED
    ) {
      return emitSkip(SAMPLE_SKIP_OR_ERROR_REASONS.SLOT_NOT_READY);
    }
    if (slotObj.state === SLOT_STATES.BUSY || Boolean(slotObj.activeTaskId)) {
      return emitSkip(SAMPLE_SKIP_OR_ERROR_REASONS.SLOT_BUSY);
    }

    // 5. 全机严禁同时锁双槽测速 + 目标槽无开页/无未证实关闭隔离页/无异步关页中/无其他探针/未被同拍高优任务预留 + 总开页预算未满
    if (
      this.slotSpeedProbeInFlight.size > 0 ||
      this.unconfirmedSpeedPages.has(slotId) ||
      this._isSlotReleasing(slotId) ||
      this.slotDispatchInFlight.has(slotId) ||
      this.slotQuotaProbeInFlight.has(slotId) ||
      this.slotApprovalProbeInFlight.has(slotId) ||
      (reservedSlots && reservedSlots.has(slotId)) ||
      this.hasOpenPageOnSlot(slotId) ||
      admission.effectiveActivePages >= this.config.maxBrowserPages
    ) {
      return emitSkip(SAMPLE_SKIP_OR_ERROR_REASONS.SLOT_BUSY);
    }

    this.slotSpeedProbeInFlight.add(slotId);
    this.probeSpeedIdsInFlight.add(probeId);
    // 立即中止含该槽的挂起 pull_lease 长轮询，彻底防长轮询 TOCTOU 向测速中槽位派新单
    this._abortActivePullIfContainsSlot(slotId, 'slot_reserved_for_speed_probe');
    // 仅当实际收到 sampleRes 且 pageClosed !== true（或抛错显式携带 pageCloseConfirmed === false）时隔离，
    // 防止开页前参数/状态抛错误锁健康槽；一旦确认 pageClosed === false 立即先于网络上报原子落盘防 15s 崩溃丢失隔离！
    let needIsolateUnconfirmed = false;
    let isolatedPersisted = false;
    let pageCloseConfirmed = true;
    let unconfirmedTargetId = null;
    let lastReportSnapshot = null;
    try {
      const sampleRes = await this.speedSampler.runSpeedSample({
        sessionGen: this.sessionGen,
        probeId,
        slotId,
        requestedModel,
        requestedEffort,
        mode,
        promptProfile,
        targetTokens,
        maxDurationSec,
        allowLaunch: Boolean(allowLaunch),
        closeAfterIfLaunched: !slotObj.keepWarm,
        tokenizerVersion,
        diagnosticsV2,
        shortTurnVerifySupported,
        signal: this.abortController?.signal || null,
      });
      pageCloseConfirmed = sampleRes?.pageClosed === true;
      unconfirmedTargetId = sampleRes?.ownTargetId || null;
      // 若长测速期间经历断线重连刷新了 sessionGen，上报前对齐最新 sessionGen（匹配核心 same_boot 结案）
      const report = {
        ...sampleRes.report,
        session_gen: this.sessionGen,
      };
      if (diagnosticsV2) {
        report.page_closed_confirmed = pageCloseConfirmed;
      }
      if (!pageCloseConfirmed && 'short_turn_verified' in report) {
        report.short_turn_verified = false;
      }
      lastReportSnapshot = { ...report };

      if (!pageCloseConfirmed) {
        // 先于网络 reportSampleSafe（最长 15s）立即持久化单槽隔离，彻底消除崩溃丢隔离窗口
        needIsolateUnconfirmed = true;
        this.unconfirmedSpeedPages.set(slotId, {
          probeId,
          targetId: unconfirmedTargetId,
          reportSnapshot: lastReportSnapshot,
          reportToGateway: Boolean(reportToGateway),
          diagnosticsV2: Boolean(diagnosticsV2),
          sinceAt: Date.now(),
        });
        this._saveUnconfirmedSpeedPages();
        isolatedPersisted = true;
        this.eventLogger?.emit('speed_sample_slot_isolated_close_unconfirmed', {
          probe_id: probeId,
          slot_id: slotId,
          has_target_id: Boolean(unconfirmedTargetId),
          has_report_snapshot: Boolean(lastReportSnapshot),
        }, 'warn');
      }

      let reportRes = { reported: false, applied: false };
      if (reportToGateway) {
        reportRes = await this.reportSampleSafe(report);
      }

      const diag = sampleRes?.diagnostics || null;
      this.eventLogger?.emit('speed_sample_completed', {
        probe_id: probeId,
        slot_id: slotId,
        mode: report.mode,
        requested_model: report.requested_model,
        observed_model: report.observed_model,
        requested_effort: report.requested_effort ?? null,
        observed_effort: report.observed_effort ?? null,
        outcome: report.outcome,
        sample_quality: report.sample_quality,
        skip_or_error_reason: report.skip_or_error_reason,
        steady_est_tps: report.steady_est_tps,
        t_req_to_think_ms: report.t_req_to_think_ms,
        t_req_to_answer_ms: report.t_req_to_answer_ms,
        t_10_90_ms: report.t_10_90_ms,
        t_total_ms: report.t_total_ms,
        render_lag_ms: report.render_lag_ms,
        ols_r2: report.ols_r2,
        chunk_count: report.chunk_count,
        max_chunk_jump_ratio: report.max_chunk_jump_ratio,
        dup_ngram_ratio: report.dup_ngram_ratio,
        tokenizer_version: report.tokenizer_version,
        prompt_profile: report.prompt_profile,
        prompt_version: diag?.prompt_version ?? null,
        est_tokens: report.est_tokens,
        net_anchor_mode: sampleRes.netAnchorMode || diag?.net_anchor_mode || 'none',
        page_closed: pageCloseConfirmed,
        dispatch_stage: diag?.dispatch_stage ?? null,
        stop_check_state: diag?.stop_check_state ?? null,
        nonce_matched: diag?.nonce_matched ?? null,
        short_answer_class: diag?.short_answer_class ?? null,
        steady_points: diag?.steady_points ?? null,
        text_regressed: diag?.text_regressed ?? null,
        finish_basis: diag?.finish_basis ?? null,
        short_turn_verified: shortTurnVerifySupported ? Boolean(report.short_turn_verified) : null,
        diagnostics_v2: diagnosticsV2,
        reported: Boolean(reportRes.reported),
        applied: Boolean(reportRes.applied),
      }, report.outcome === SAMPLE_OUTCOMES.COMPLETED ? 'info' : 'warn');

      return {
        probed: report.outcome === SAMPLE_OUTCOMES.COMPLETED,
        pageClosed: pageCloseConfirmed,
        report,
        reported: Boolean(reportRes.reported),
        applied: Boolean(reportRes.applied),
      };
    } catch (err) {
      if (err && err.pageCloseConfirmed === false) {
        needIsolateUnconfirmed = true;
        pageCloseConfirmed = false;
        unconfirmedTargetId = err.ownTargetId || unconfirmedTargetId;
      }
      throw err;
    } finally {
      this.slotSpeedProbeInFlight.delete(slotId);
      this.probeSpeedIdsInFlight.delete(probeId);
      if (needIsolateUnconfirmed && !isolatedPersisted) {
        this.unconfirmedSpeedPages.set(slotId, {
          probeId,
          targetId: unconfirmedTargetId,
          reportSnapshot: lastReportSnapshot,
          reportToGateway: Boolean(reportToGateway),
          diagnosticsV2: Boolean(diagnosticsV2),
          sinceAt: Date.now(),
        });
        this._saveUnconfirmedSpeedPages();
        this.eventLogger?.emit('speed_sample_slot_isolated_close_unconfirmed', {
          probe_id: probeId,
          slot_id: slotId,
          has_target_id: Boolean(unconfirmedTargetId),
          has_report_snapshot: Boolean(lastReportSnapshot),
        }, 'warn');
      } else if (!needIsolateUnconfirmed && this.running && !this.draining && this.isSlotAvailableForPull(slotId)) {
        this.wakePullLoopForSlots([slotId], 'speed_probe_finished');
      }
    }
  }

  /**
   * 按需手动测速采样（供本地管理桥 POST /slots/:id/probe-speed 与 CLI probe-speed 调用，纳入 inFlightWork 追踪优雅停机）。
   */
  async probeSpeedOnDemand(slotId, {
    model = GEMINI_MODELS.CARBON,
    effort = null,
    mode = GEMINI_MODES.TASK,
    promptProfile = SPEED_SAMPLE_DEFAULTS.DEFAULT_PROMPT_PROFILE,
    targetTokens = SPEED_SAMPLE_DEFAULTS.DEFAULT_TARGET_TOKENS,
    maxDurationSec = SPEED_SAMPLE_DEFAULTS.DEFAULT_MAX_DURATION_SEC,
    tokenizerVersion = SPEED_TOKENIZER_VERSIONS.TOK_EST_V1,
    diagnosticsV2 = false,
    shortTurnVerifySupported = false,
    allowLaunch = true,
    reportToGateway = false,
  } = {}) {
    const resolvedModel = resolveRequestedGeminiModel(model);
    if (!resolvedModel.ok) {
      throw Object.assign(new Error(resolvedModel.message), {
        code: resolvedModel.code || ERROR_CODES.MODEL_UNAVAILABLE,
        statusCode: 400,
      });
    }
    const hasExplicitOnDemandMode = mode !== undefined && mode !== null;
    const normMode = hasExplicitOnDemandMode ? normalizeModeRequest(mode) : GEMINI_MODES.TASK;
    if (normMode !== GEMINI_MODES.TASK && normMode !== GEMINI_MODES.CHAT) {
      throw Object.assign(
        new Error(`渠道 B 流式测速仅支持 task 或 chat 模式，收到非法 mode=${String(mode)}`),
        { code: 'INVALID_ARGUMENT', statusCode: 400 },
      );
    }
    const hasEffort = effort !== null && effort !== undefined;
    const normEffort = hasEffort ? normalizeEffortRequest(effort) : null;
    if (normMode === GEMINI_MODES.TASK && hasEffort) {
      throw Object.assign(
        new Error(`mode=task 不支持思考等级 effort=${String(effort)}`),
        { code: 'INVALID_ARGUMENT', statusCode: 400 },
      );
    }
    if (hasEffort && !normEffort) {
      throw Object.assign(
        new Error(`非法的测速思考等级 effort=${String(effort)}（仅支持 low / medium / high）`),
        { code: 'INVALID_ARGUMENT', statusCode: 400 },
      );
    }
    const rawTokVer = tokenizerVersion !== undefined && tokenizerVersion !== null && String(tokenizerVersion).trim() !== ''
      ? String(tokenizerVersion).trim()
      : SPEED_TOKENIZER_VERSIONS.TOK_EST_V1;
    if (!Object.values(SPEED_TOKENIZER_VERSIONS).includes(rawTokVer)) {
      throw Object.assign(
        new Error(`非法的测速估算器版本 tokenizerVersion=${String(tokenizerVersion)}（仅支持 tok_est_v1 / tok_est_v2）`),
        { code: 'INVALID_ARGUMENT', statusCode: 400 },
      );
    }
    const normalizedOnDemandProfile = String(promptProfile || SPEED_SAMPLE_DEFAULTS.DEFAULT_PROMPT_PROFILE).trim()
      || SPEED_SAMPLE_DEFAULTS.DEFAULT_PROMPT_PROFILE;
    const allowedOnDemandProfiles = new Set([
      ...Object.values(SPEED_PROMPT_PROFILES),
      ...LEGACY_SPEED_PROMPT_PROFILES,
    ]);
    if (!allowedOnDemandProfiles.has(normalizedOnDemandProfile)) {
      throw Object.assign(
        new Error(`非法的测速提示词配置档位 promptProfile=${normalizedOnDemandProfile}（仅支持 ${Object.values(SPEED_PROMPT_PROFILES).join(' / ')}）`),
        { code: 'INVALID_ARGUMENT', statusCode: 400 },
      );
    }
    if (
      resolveSpeedPromptVersion(normalizedOnDemandProfile) === SPEED_SAMPLE_DEFAULTS.PROMPT_VERSION_V3 &&
      (!diagnosticsV2 || rawTokVer !== SPEED_TOKENIZER_VERSIONS.TOK_EST_V2)
    ) {
      throw Object.assign(
        new Error(`promptProfile=${normalizedOnDemandProfile} 必须同时开启 diagnosticsV2=true 且 tokenizerVersion=tok_est_v2`),
        { code: 'INVALID_ARGUMENT', statusCode: 400 },
      );
    }

    const probeId = `local_spd_${crypto.randomBytes(6).toString('hex')}`;
    const res = await this.trackBackgroundWork(
      this.handleSpeedProbe(
        {
          probe_id: probeId,
          slot_id: slotId,
          requested_model: resolvedModel.model,
          ...(normEffort ? { requested_effort: normEffort } : {}),
          mode: normMode,
          prompt_profile: normalizedOnDemandProfile,
          target_tokens: targetTokens,
          max_duration_sec: maxDurationSec,
          tokenizer_version: rawTokVer,
          diagnostics_v2: Boolean(diagnosticsV2),
          ...(shortTurnVerifySupported ? { short_turn_verify_supported: true } : {}),
          expires_at: Date.now() + 60000,
        },
        {
          heartbeatResp: null,
          reportToGateway: Boolean(reportToGateway),
          allowLaunch: Boolean(allowLaunch),
        },
      ),
    );
    return {
      ok: true,
      probe_id: probeId,
      ...res,
    };
  }

  async handleReleasePageDirective(rel) {
    const taskId = rel.task_id;
    const leaseGen = Number(rel.lease_generation);
    if (!taskId || !Number.isInteger(leaseGen) || leaseGen < 0) {
      return false;
    }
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

    const reasonStr = String(rel.reason || 'completed').trim();
    const isEarlyCloseAfterClaim = reasonStr.toLowerCase() === 'early_close_after_claim';
    if (isEarlyCloseAfterClaim && !this.earlyCloseVerified) {
      // 若开发机热切新核心未触发重注册但网关已下发早关指令，本机自动同步早关态标志
      this.earlyCloseVerified = true;
    }

    // 板 #33 反例防线：仅针对 early_close_after_claim，若携带的 message_seq 落后于当前页面的发送序号，
    // 严禁关闭刚为续聊（follow_up / steer）打开的新页；终态释放仍按原 (task_id, lease_generation) 放行。
    if (isEarlyCloseAfterClaim && rel.message_seq !== undefined && rel.message_seq !== null) {
      const relMsgSeq = Number(rel.message_seq);
      const currentMsgSeq = Number(active?.messageSeq ?? 0);
      if (Number.isFinite(relMsgSeq) && relMsgSeq < currentMsgSeq) {
        this.eventLogger?.emit('ignore_stale_early_close_message_seq', {
          task_id: taskId,
          lease_generation: leaseGen,
          stale_message_seq: relMsgSeq,
          current_message_seq: currentMsgSeq,
        }, 'warn');
        return false;
      }
    }

    const hadOpenPage = this.driver.hasActivePage(taskId);
    const preserveAttachments = !isEarlyCloseAfterClaim && shouldPreserveTaskAttachmentsForReason(reasonStr);
    const nextTerminalStatus = normalizeTerminalStatus(rel.reason, 'released');
    const localTerminalStatus = String(localEntry?.status || '').trim().toLowerCase();
    const releaseDedupKey = `${taskId}|${leaseGen}|${nextTerminalStatus}`;

    // 同代终态/释页幂等与防反向降级前置守卫：
    // 1) 同代已关页且无活跃租约时，严禁让非显式终态 'released'（如迟到 stale_generation）反向覆写显式真终态（completed/failed/cancelled/expired）；
    // 2) 命中同代重复释页时提前返回 false，避免反复调用 markSlotIdle 刷新 slot.lastActiveAt 拖延闲置回收，并杜绝刷屏 page_released。
    if (!isEarlyCloseAfterClaim && !hadOpenPage && !active) {
      const sameGenLedgerTerminal = Boolean(
        localEntry &&
        Number(localEntry.lease_generation) === leaseGen &&
        TERMINAL_STATUSES.has(localTerminalStatus),
      );
      const isDowngradeToReleased =
        !isExplicitTaskTerminalStatus(nextTerminalStatus) &&
        (sameGenLedgerTerminal || this._hasAnyReleasedDedupForGen(taskId, leaseGen));
      const isDuplicateExplicitTerminal =
        isExplicitTaskTerminalStatus(nextTerminalStatus) &&
        (
          this._releasedPageDedupKeys.has(releaseDedupKey) ||
          (sameGenLedgerTerminal && localTerminalStatus === nextTerminalStatus)
        );
      if (isDowngradeToReleased || isDuplicateExplicitTerminal) {
        if (!preserveAttachments) {
          this.cleanupTaskAttachments(taskId);
        }
        return false;
      }
    }

    // 关页前最后补抓一次活跃页最新具体会话 URL 并落盘，避免异步路由刚生成即关页导致后续续聊 CHAT_URL_MISSING
    if (!this.ledger.getChatUrl(taskId) && typeof this.driver.captureActiveChatUrl === 'function') {
      const capturedUrl = await this.driver.captureActiveChatUrl(taskId).catch(() => null);
      if (capturedUrl) {
        this.ledger.setChatUrl(taskId, capturedUrl);
      }
    }

    const closedOk = await this.driver.releasePage(taskId).catch(() => false);
    const stillOpen = this.driver.hasActivePage(taskId);
    const slotId = active?.slotId || localEntry?.slot_id || rel.slot_id;

    if (hadOpenPage && (!closedOk || stillOpen)) {
      // 浏览器页未证实关闭成功：严禁释放槽位开页锁或谎报 page_open=false，保留留待下拍重关
      this.eventLogger?.emit('page_release_close_unconfirmed', {
        task_id: taskId,
        lease_generation: leaseGen,
        slot_id: slotId,
        reason: reasonStr,
      }, 'warn');
      return false;
    }

    if (slotId) {
      this.chromePool.markSlotIdle(slotId, taskId);
    }
    if (preserveAttachments) {
      this.cleanupTaskAttachmentPartFiles(taskId);
    } else {
      this.cleanupTaskAttachments(taskId);
    }

    if (isEarlyCloseAfterClaim) {
      // 自动早关页（云端已认领，仅关前端 Chrome 页释放内存与槽位开页名额）：
      // 严禁清账本或移出 activeLeases，保持 page_open=false, has_chat_url=true 直至终态到达
      const existingLease = this.activeLeases.get(taskId);
      const alreadyEarlyClosed = !hadOpenPage && existingLease && existingLease.state === 'early_closed_cloud';
      if (existingLease) {
        existingLease.state = 'early_closed_cloud';
        if (leaseGen > existingLease.leaseGeneration) {
          existingLease.leaseGeneration = leaseGen;
          existingLease.messageSeq = maxNonNegativeIntSeq(
            rel.message_seq,
            getLedgerMaxMessageSeq(localEntry, leaseGen),
          );
        } else if (leaseGen === existingLease.leaseGeneration) {
          existingLease.messageSeq = maxNonNegativeIntSeq(
            existingLease.messageSeq,
            rel.message_seq,
            getLedgerMaxMessageSeq(localEntry, leaseGen),
          );
        }
      } else if (slotId) {
        this.activeLeases.set(taskId, {
          taskId,
          leaseGeneration: leaseGen,
          slotId,
          slotFenceGen: Number(localEntry?.slot_fence_gen || rel.slot_fence_gen || 0),
          messageSeq: maxNonNegativeIntSeq(
            rel.message_seq,
            getLedgerMaxMessageSeq(localEntry, leaseGen),
          ),
          state: 'early_closed_cloud',
        });
      }
      if (alreadyEarlyClosed) {
        // 跨拍重入幂等：上一拍异步关页已完成早关切态，本拍不再重复触发 early_close_confirm 确认风暴
        return false;
      }
      this.eventLogger?.emit('page_early_closed', {
        task_id: taskId,
        lease_generation: leaseGen,
        slot_id: slotId,
        reason: reasonStr,
        has_chat_url: Boolean(this.ledger.getChatUrl(taskId)),
      });
      return true;
    }

    this.activeLeases.delete(taskId);
    this.ledger.markTerminal({
      taskId,
      leaseGeneration: leaseGen,
      terminalStatus: nextTerminalStatus,
    });
    this._recordReleasedPageDedupKey(releaseDedupKey);
    this.eventLogger?.emit('page_released', {
      task_id: taskId,
      lease_generation: leaseGen,
      slot_id: slotId,
      reason: reasonStr || 'completed',
    });
    return true;
  }

  /**
   * 单次长轮询拉单并执行（满足内存红线与非 drain 条件才发 pull_lease）。
   * - asyncDispatch=false（默认，供同步单测）：等待本次 handleLease 完成后返回 outcome；
   * - asyncDispatch=true（供常驻循环）：同步锁定目标槽位后后台派发，使多槽可真并行发单不互相阻塞。
   */
  async pullAndProcessOnce({ waitMs = null, signal = null, asyncDispatch = false } = {}) {
    const admission = this.evaluateAdmission();
    if (!admission.admitNewDispatch) {
      return { pulled: false, skippedReason: admission.reason, admission };
    }
    const availableSlotIds = this.config.slots
      .map((s) => s.slotId)
      .filter((id) => this.isSlotAvailableForPull(id));
    if (availableSlotIds.length === 0) {
      return { pulled: false, skippedReason: 'no_free_slots', admission };
    }

    const requestId = `pull_${this.config.runnerId}_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
    const pullController = new AbortController();
    const onOuterAbort = () => pullController.abort();
    if (signal) {
      if (signal.aborted) {
        const abortErr = new Error('pull aborted');
        abortErr.code = 'ABORT_ERR';
        throw abortErr;
      }
      signal.addEventListener('abort', onOuterAbort, { once: true });
    }
    const pullState = {
      controller: pullController,
      availableSlotIds: new Set(availableSlotIds),
      refreshed: false,
      refreshReason: null,
    };
    this._activePull = pullState;

    let res;
    try {
      res = await this.gateway.pullLease({
        sessionGen: this.sessionGen,
        requestId,
        availableSlotIds,
        waitMs: waitMs ?? this.config.pullLeaseTimeoutMs,
        signal: pullController.signal,
      });
    } catch (err) {
      if (pullState.refreshed && this.running && !signal?.aborted) {
        return { pulled: false, skippedReason: 'slot_ready_refresh', admission };
      }
      throw err;
    } finally {
      if (this._activePull === pullState) {
        this._activePull = null;
      }
      if (signal) {
        signal.removeEventListener('abort', onOuterAbort);
      }
    }

    if (isSessionRenewRequired(res)) {
      this.eventLogger?.emit('pull_session_renew_required', { session_gen: this.sessionGen }, 'warn');
      await this.ensureRegistered();
      return { pulled: false, skippedReason: 'session_renewed', admission };
    }
    if (!res || !res.lease) {
      return { pulled: false, skippedReason: 'empty_lease', admission };
    }

    const leaseSlotId = res.lease.slot_id;
    const runLease = () => this.enqueueTaskWork(res.lease.task_id, () => this.handleLease(res.lease));

    if (asyncDispatch) {
      if (leaseSlotId) {
        this.slotDispatchInFlight.add(leaseSlotId);
      }
      const workPromise = this.trackBackgroundWork(
        Promise.resolve()
          .then(runLease)
          .finally(() => {
            if (leaseSlotId) {
              this.slotDispatchInFlight.delete(leaseSlotId);
              if (this.isSlotAvailableForPull(leaseSlotId)) {
                this.wakePullLoopForSlots([leaseSlotId], 'dispatch_finished_slot_ready');
              }
            }
          }),
      );
      return { pulled: true, lease: res.lease, outcome: { status: 'dispatched_async' }, workPromise, admission };
    }

    if (leaseSlotId) {
      this.slotDispatchInFlight.add(leaseSlotId);
    }
    try {
      const outcome = await runLease();
      return { pulled: true, lease: res.lease, outcome, admission };
    } finally {
      if (leaseSlotId) {
        this.slotDispatchInFlight.delete(leaseSlotId);
      }
    }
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
    const hasRawMode = lease.mode !== undefined && lease.mode !== null;
    const rawMode = hasRawMode ? String(lease.mode) : GEMINI_MODES.TASK;
    const rawModel = lease.model;
    const rawEffort = lease.effort ?? null;
    const prompt = appendDeliveryGuardrailToInitialPrompt(
      lease.claim_prompt || lease.prompt || '',
      actionKind,
    );
    const fallbackAttachments = Array.isArray(lease.fallback_attachments) ? lease.fallback_attachments : [];

    // 0. new_chat 前置模式、模型与对话思考等级严校（4_hydrogen 立即拒单 MODEL_UNAVAILABLE 绝不偷换；空白/非法 mode 或空白 model 与 task+effort 零浏览器开销拒单且 retryable=false）
    let mode = GEMINI_MODES.TASK;
    let model = rawModel;
    let effort = null;
    if (actionKind === ACTION_KINDS.NEW_CHAT) {
      const normMode = normalizeModeLabel(rawMode);
      if (!normMode) {
        await this.reportProgressSafe({
          taskId,
          leaseGeneration,
          messageSeq,
          opId,
          slotId,
          phase: PROGRESS_PHASES.DISPATCH_FAILED,
          reasonCode: ERROR_CODES.DOM_VERIFICATION_FAILED,
          retryable: false,
          pageOpen: this.driver.hasActivePage(taskId),
          detail: `非法的派发模式 mode=${JSON.stringify(lease.mode)}（仅支持 chat / task）`,
        });
        return { status: 'failed', reasonCode: ERROR_CODES.DOM_VERIFICATION_FAILED };
      }
      mode = normMode;

      if (rawModel !== undefined && rawModel !== null) {
        const resolvedModel = resolveRequestedGeminiModel(rawModel);
        if (!resolvedModel.ok) {
          this.eventLogger?.emit('lease_rejected_model_unavailable', {
            task_id: taskId,
            lease_generation: leaseGeneration,
            message_seq: messageSeq,
            slot_id: slotId,
            requested_model: String(rawModel),
            deprecated: Boolean(resolvedModel.deprecated),
            reason_code: resolvedModel.code,
          }, 'warn');
          await this.reportProgressSafe({
            taskId,
            leaseGeneration,
            messageSeq,
            opId,
            slotId,
            phase: PROGRESS_PHASES.DISPATCH_FAILED,
            reasonCode: resolvedModel.code,
            retryable: false,
            pageOpen: this.driver.hasActivePage(taskId),
            detail: resolvedModel.message,
          });
          return { status: 'failed', reasonCode: resolvedModel.code };
        }
        model = resolvedModel.model;
      }
      const hasRawEffort = rawEffort !== undefined && rawEffort !== null && String(rawEffort).trim() !== '';
      if (hasRawEffort) {
        const normEffort = normalizeEffortRequest(rawEffort);
        if (mode !== GEMINI_MODES.CHAT || !normEffort) {
          const detail = mode !== GEMINI_MODES.CHAT
            ? `仅 chat 模式支持思考等级 effort（收到 mode=${mode}, effort=${rawEffort}）`
            : `非法的对话思考等级 effort=${rawEffort}（仅支持 low / medium / high）`;
          await this.reportProgressSafe({
            taskId,
            leaseGeneration,
            messageSeq,
            opId,
            slotId,
            phase: PROGRESS_PHASES.DISPATCH_FAILED,
            reasonCode: ERROR_CODES.DOM_VERIFICATION_FAILED,
            retryable: false,
            pageOpen: this.driver.hasActivePage(taskId),
            detail,
          });
          return { status: 'failed', reasonCode: ERROR_CODES.DOM_VERIFICATION_FAILED };
        }
        effort = normEffort;
      }
    } else {
      mode = normalizeModeLabel(rawMode) || GEMINI_MODES.TASK;
    }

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

    // 2. 防止长轮询 TOCTOU 期间槽位已暂停/忙碌：绝不覆写暂停或被其他任务占用的槽位；
    //    但允许同任务的关页后续聊（follow_up）复用该任务已持有的槽位。
    const slotRec = this.chromePool.getSlot(slotId);
    const allowSameTaskFollowUp = Boolean(
      actionKind === ACTION_KINDS.FOLLOW_UP &&
      slotRec &&
      !slotRec.manualLoginActive &&
      slotRec.state === SLOT_STATES.BUSY &&
      slotRec.activeTaskId === taskId &&
      !this.driver.hasActivePage(taskId),
    );
    const slotProbeBusy = (
      this.isSlotSpeedOccupied(slotId) ||
      this.slotQuotaProbeInFlight.has(slotId) ||
      this.slotApprovalProbeInFlight.has(slotId)
    );
    const busyReasons = [];
    if (this.slotSpeedProbeInFlight.has(slotId)) busyReasons.push('speed_probe_in_flight');
    if (this.unconfirmedSpeedPages.has(slotId)) busyReasons.push('unconfirmed_speed_page');
    if (this.slotQuotaProbeInFlight.has(slotId)) busyReasons.push('quota_probe_in_flight');
    if (this.slotApprovalProbeInFlight.has(slotId)) busyReasons.push('approval_probe_in_flight');
    if (this.hasOpenPageOnSlot(slotId)) busyReasons.push('open_page_on_slot');
    if (!this.chromePool.isSlotAvailable(slotId) && !allowSameTaskFollowUp) {
      busyReasons.push(`slot_state:${slotRec?.state || 'unavailable'}`);
    }
    if (busyReasons.length > 0) {
      this._advanceActiveLeaseMessageSeq(taskId, leaseGeneration, messageSeq);
      const slotState = (slotProbeBusy || this.hasOpenPageOnSlot(slotId)) ? SLOT_STATES.BUSY : (slotRec?.state || 'unavailable');
      this.eventLogger?.emit('lease_rejected_slot_not_available', {
        task_id: taskId,
        lease_generation: leaseGeneration,
        message_seq: messageSeq,
        action_kind: actionKind,
        slot_id: slotId,
        slot_state: slotState,
        busy_reasons: busyReasons,
      }, 'warn');
      await this.reportProgressSafe({
        taskId,
        leaseGeneration,
        messageSeq,
        opId,
        slotId,
        phase: PROGRESS_PHASES.DISPATCH_FAILED,
        reasonCode: 'SLOT_NOT_AVAILABLE',
        retryable: true,
        pageOpen: this.driver.hasActivePage(taskId),
        detail: `派发前复检槽位已不可用（当前状态：${slotState}）`,
      });
      return { status: 'slot_not_available', slotState };
    }

    // 3. follow_up 必须强亲和本机已存 chat_url，缺失直接报 CHAT_URL_MISSING，严禁错开新对话
    let localChatUrl = null;
    if (actionKind === ACTION_KINDS.FOLLOW_UP) {
      localChatUrl = this.ledger.getChatUrl(taskId);
      if (!localChatUrl) {
        this._advanceActiveLeaseMessageSeq(taskId, leaseGeneration, messageSeq);
        await this.reportProgressSafe({
          taskId,
          leaseGeneration,
          messageSeq,
          opId,
          slotId,
          phase: PROGRESS_PHASES.DISPATCH_FAILED,
          reasonCode: ERROR_CODES.CHAT_URL_MISSING,
          retryable: false,
          pageOpen: this.driver.hasActivePage(taskId),
          detail: '执行器本机缺失该任务会话网址，拒绝错开新对话',
        });
        return { status: 'failed', reasonCode: ERROR_CODES.CHAT_URL_MISSING };
      }
    }

    this.chromePool.markSlotBusy(slotId, taskId);
    const prevLease = this.activeLeases.get(taskId);
    const prevLeaseMsgSeq = prevLease && Number(prevLease.leaseGeneration) === leaseGeneration
      ? Number(prevLease.messageSeq ?? 0)
      : null;
    const nextMsgSeq = Math.max(
      prevLeaseMsgSeq ?? 0,
      Number.isFinite(messageSeq) ? messageSeq : 0,
    );
    this.activeLeases.set(taskId, {
      taskId,
      leaseGeneration,
      slotId,
      slotFenceGen,
      messageSeq: nextMsgSeq,
      opId,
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
        pageOpen: this.driver.hasActivePage(taskId),
      });

      const localFiles = await this.downloadFallbackAttachments({
        taskId,
        leaseGeneration,
        attachments: fallbackAttachments,
      });

      const beforeClickSend = async ({ observedRuntime = null } = {}) => this.executeTwoPhaseBeginSend({
        taskId,
        leaseGeneration,
        slotId,
        slotFenceGen,
        messageSeq,
        opId,
        actionKind,
        gateState,
        observedRuntime,
      });

      const sandboxAutoPolicy = actionKind === ACTION_KINDS.FOLLOW_UP
        ? this.canAutoApproveSandboxForTask(taskId)
        : { allowed: false, usedCount: 0, limit: 0 };
      const mcpAutoPolicy = actionKind === ACTION_KINDS.FOLLOW_UP
        ? this.canAutoApproveMcpForTask(taskId)
        : { allowed: false, usedCount: 0, limit: 0 };
      const blacklistAutoPolicy = actionKind === ACTION_KINDS.FOLLOW_UP
        ? this.canAutoApproveBlacklistForTask(taskId)
        : { allowed: false, usedCount: 0, limit: 0 };
      if (
        actionKind === ACTION_KINDS.FOLLOW_UP &&
        ((this.config.autoApproveSandboxRunCommand && !sandboxAutoPolicy.allowed) ||
          (this.config.autoApproveSuperswarmMcpTool && !mcpAutoPolicy.allowed) ||
          (this.config.autoApproveBlacklistMode && !blacklistAutoPolicy.allowed))
      ) {
        this.eventLogger?.emit('approval_auto_limit_reached', {
          task_id: taskId,
          slot_id: slotId,
          used_count: sandboxAutoPolicy.usedCount,
          limit: sandboxAutoPolicy.limit,
        }, 'warn');
      }

      const dispatchRes = await this.driver.executeDispatch({
        slotId,
        taskId,
        leaseGeneration,
        messageSeq,
        actionKind,
        mode,
        model,
        effort,
        prompt,
        chatUrl: localChatUrl,
        fallbackFiles: localFiles,
        allowAutoApprove: sandboxAutoPolicy.allowed,
        allowAutoApproveMcp: mcpAutoPolicy.allowed,
        allowAutoApproveBlacklist: blacklistAutoPolicy.allowed,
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

      // 成功点击发送：先落本机 chat_url，再上报 prompt_sent_unconfirmed（绝不外传 chat_url；同带 observed_runtime 兜底）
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
        pageOpen: this.driver.hasActivePage(taskId),
        observedRuntime: dispatchRes.observedRuntime || null,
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
        actionKind,
        hadPrevLease: Boolean(prevLease),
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
      // 双向闭环：活跃页已不存在时必须实报 pageOpen: false、单调推进 activeLeases.messageSeq 并释放该任务在槽位上的开页锁，
      // 防止核心 hold.page_open 死锁、槽位错锁 BUSY 或核心 runner_last_dispatch_seq 领先导致漏巡检。
      if (active && Number(active.leaseGeneration) === leaseGeneration) {
        active.messageSeq = maxNonNegativeIntSeq(active.messageSeq, messageSeq);
        active.state = 'early_closed_cloud';
      }
      if (slotId) {
        this.chromePool.markSlotIdle(slotId, taskId);
      }
      await this.reportProgressSafe({
        taskId,
        leaseGeneration,
        messageSeq,
        opId,
        slotId: slotId || 'unknown',
        phase: PROGRESS_PHASES.DISPATCH_FAILED,
        reasonCode: 'ACTIVE_PAGE_MISSING',
        retryable: true,
        pageOpen: false,
        detail: '活跃页面已不存在，需改由 follow_up 重开本机已存会话网址',
      });
      return { status: 'active_page_missing' };
    }

    // 校验同代同 message_seq 幂等防重复点击
    const existingMsg = localTask && Number(localTask.lease_generation) === leaseGeneration
      ? localTask.messages?.[String(messageSeq)]
      : null;
    if (existingMsg?.begin_send_permitted_at || existingMsg?.prompt_sent_at) {
      this._advanceActiveLeaseMessageSeq(taskId, leaseGeneration, messageSeq);
      return { status: 'blocked_duplicate_already_permitted' };
    }

    // 校验通过后立即单调推进内存 activeLeases.messageSeq，确保后续任意路径（成功/失败/SlotPaused/RECONCILE_UNKNOWN）不回退序列号
    this._advanceActiveLeaseMessageSeq(taskId, leaseGeneration, messageSeq);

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
      const steerLease = this.activeLeases.get(taskId);
      if (steerLease && Number(steerLease.leaseGeneration) === leaseGeneration) {
        steerLease.messageSeq = Math.max(Number(steerLease.messageSeq ?? 0), Number.isFinite(messageSeq) ? messageSeq : 0);
      }
      await this.reportProgressSafe({
        taskId,
        leaseGeneration,
        messageSeq,
        opId,
        slotId,
        phase: PROGRESS_PHASES.PROMPT_SENT_UNCONFIRMED,
        pageOpen: this.driver.hasActivePage(taskId),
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
        actionKind: 'steer',
        hadPrevLease: Boolean(active),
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
    const pageStillOpen = this.driver.hasActivePage(taskId);
    this._advanceActiveLeaseMessageSeq(taskId, leaseGeneration, messageSeq);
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
        pageOpen: pageStillOpen,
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
    const preserveAttachments = shouldPreserveTaskAttachmentsForReason(deniedReason);
    const handleTaskAttachmentCleanup = () => {
      if (preserveAttachments) {
        this.cleanupTaskAttachmentPartFiles(taskId);
        this.eventLogger?.emit(
          'task_attachments_preserved',
          {
            task_id: taskId,
            lease_generation: leaseGeneration,
            reason: deniedReason || 'retryable_denied',
          },
          'info',
        );
      } else {
        this.cleanupTaskAttachments(taskId);
      }
    };
    if (!keepSlotOnFailure && !hasOtherPermitted) {
      // 严守关页未证实（pageStillOpen===true）时绝不释槽删表谎报空槽
      if (!pageStillOpen) {
        this.chromePool.markSlotIdle(slotId, taskId);
        this.activeLeases.delete(taskId);
        this.ledger.markTerminal({
          taskId,
          leaseGeneration,
          terminalStatus: 'released',
        });
      }
      handleTaskAttachmentCleanup();
    } else if (hasOtherPermitted && !pageStillOpen) {
      // 续聊/steer 未过门控且原页已不在（包含 steer 期间页意外关闭）：保留 activeLeases，释放前端开页锁并单调推进 messageSeq
      if (this.earlyCloseVerified || keepSlotOnFailure) {
        this.chromePool.markSlotIdle(slotId, taskId);
      }
      const existingLease = this.activeLeases.get(taskId);
      if (existingLease && Number(existingLease.leaseGeneration) === leaseGeneration) {
        existingLease.state = 'early_closed_cloud';
        existingLease.messageSeq = maxNonNegativeIntSeq(existingLease.messageSeq, messageSeq);
      }
      handleTaskAttachmentCleanup();
    } else {
      // keepSlotOnFailure 且原页仍在：不关页不释槽，但同样单调推进 messageSeq 防止核心序列号领先漏巡检
      if (keepSlotOnFailure && !pageStillOpen) {
        this.chromePool.markSlotIdle(slotId, taskId);
      }
      const existingLease = this.activeLeases.get(taskId);
      if (existingLease && Number(existingLease.leaseGeneration) === leaseGeneration) {
        existingLease.messageSeq = maxNonNegativeIntSeq(existingLease.messageSeq, messageSeq);
        if (!pageStillOpen) {
          existingLease.state = 'early_closed_cloud';
        }
      }
      handleTaskAttachmentCleanup();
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
      pageOpen: pageStillOpen,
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
    observedRuntime = null,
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
      observedRuntime,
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

  getAttachmentDownloadLimiterStats() {
    return this.attachmentDownloadLimiter.getStats();
  }

  _recordReleasedPageDedupKey(key) {
    if (!key) return;
    if (this._releasedPageDedupKeys.has(key)) {
      this._releasedPageDedupKeys.delete(key);
    }
    this._releasedPageDedupKeys.add(key);
    if (this._releasedPageDedupKeys.size > 256) {
      const oldest = this._releasedPageDedupKeys.values().next().value;
      if (oldest !== undefined) {
        this._releasedPageDedupKeys.delete(oldest);
      }
    }
  }

  _hasAnyReleasedDedupForGen(taskId, leaseGen) {
    for (const status of TERMINAL_STATUSES) {
      if (this._releasedPageDedupKeys.has(`${taskId}|${leaseGen}|${status}`)) {
        return true;
      }
    }
    return false;
  }

  async downloadFallbackAttachments({ taskId, leaseGeneration, attachments }) {
    if (!attachments || attachments.length === 0) return [];
    const safeDir = this.resolveSafeTaskAttachmentDir(taskId);
    const total = attachments.length;
    const results = new Array(total);
    const batchAbort = new AbortController();
    const outerSignal = this.abortController?.signal || null;
    const onOuterAbort = () => batchAbort.abort();
    if (outerSignal) {
      if (outerSignal.aborted) {
        batchAbort.abort();
      } else {
        outerSignal.addEventListener('abort', onOuterAbort, { once: true });
      }
    }

    // 对同批重复附件做 in-flight singleflight 合并（file_id 与 gateway-client 统一 trim），严禁多 worker 并发写同一落盘文件
    const uniqueWork = [];
    const workByKey = new Map();
    for (let idx = 0; idx < total; idx += 1) {
      const att = attachments[idx];
      const fileId = String(att?.file_id || 'unknown').trim() || 'unknown';
      const relPath = String(att?.rel_path || '');
      const shaLower = String(att?.sha256 || '').toLowerCase();
      const dedupeKey = shaLower ? `${fileId}\0${relPath}\0${shaLower}` : `idx:${idx}`;
      const existing = workByKey.get(dedupeKey);
      if (existing) {
        existing.indices.push(idx);
      } else {
        const sizeClass = classifyAttachmentDownloadSizeClass(att, this.attachmentDownloadLargeThresholdBytes);
        const entry = { att, fileId, sizeClass, indices: [idx] };
        workByKey.set(dedupeKey, entry);
        uniqueWork.push(entry);
      }
    }

    this.activeAttachmentDownloadTasks.set(taskId, (this.activeAttachmentDownloadTasks.get(taskId) || 0) + 1);
    const hasCachePrecheck = typeof this.gateway?.tryGetCachedAttachment === 'function';
    let firstError = null;

    const recordFailure = (fileId, err) => {
      if (!firstError) {
        firstError = err;
        batchAbort.abort();
        const attempts = Number.isInteger(err?.downloadAttempts) && err.downloadAttempts >= 0
          ? err.downloadAttempts
          : 0;
        this.eventLogger?.emit(
          'attachment_download_failed',
          {
            task_id: taskId,
            lease_generation: leaseGeneration,
            file_id: fileId,
            download_attempts: attempts,
            error_code: err?.code || null,
            status_code: Number.isInteger(err?.statusCode) ? err.statusCode : null,
          },
          'warn',
        );
      }
    };

    const touchCachedFileMtime = (filePath) => {
      if (!filePath) return;
      try {
        const nowSec = Date.now() / 1000;
        fs.utimesSync(filePath, nowSec, nowSec);
      } catch {
        // 刷新热缓存 mtime 失败不阻断主流程
      }
    };

    try {
      // 第一阶段：本地无锁 SHA-256 缓存全量预检（零占网络槽位；避免同批内 [大未命中, 已缓存] 被迫串行干等）
      const missedWork = [];
      if (hasCachePrecheck) {
        for (const item of uniqueWork) {
          if (firstError) break;
          try {
            const cached = await this.gateway.tryGetCachedAttachment({
              taskId,
              attachment: item.att,
              destDir: safeDir,
              signal: batchAbort.signal,
            });
            if (cached) {
              touchCachedFileMtime(cached.destPath);
              this.eventLogger?.emit(
                'attachment_download_cache_hit',
                {
                  task_id: taskId,
                  lease_generation: leaseGeneration,
                  file_id: item.fileId,
                  total_bytes: Number(cached.totalBytes) || 0,
                },
                'info',
              );
              for (const outIdx of item.indices) {
                results[outIdx] = cached.destPath;
              }
            } else {
              missedWork.push(item);
            }
          } catch (err) {
            recordFailure(item.fileId, err);
            break;
          }
        }
      } else {
        missedWork.push(...uniqueWork);
      }

      if (firstError) {
        throw firstError;
      }
      if (missedWork.length === 0) {
        return results;
      }

      // 第二阶段：对未命中项让小附件优先入 worker 且留出足额 worker（实际跨机网络并发仍由全局 AttachmentDownloadLimiter 硬控），
      // 消除单任务内 [L1, L2, S1] 因 worker 被 L2 排队占用导致 S1 头队阻塞的问题。
      const orderedMissed = [
        ...missedWork.filter((x) => x.sizeClass === 'small'),
        ...missedWork.filter((x) => x.sizeClass !== 'small'),
      ];
      const workerCount = Math.min(
        Math.max(this.attachmentDownloadLimiter.maxTotalConcurrency + 1, 3),
        orderedMissed.length,
      );
      let nextWorkIdx = 0;

      const worker = async () => {
        while (!firstError) {
          const wIdx = nextWorkIdx;
          nextWorkIdx += 1;
          if (wIdx >= orderedMissed.length) return;
          const { att, fileId, sizeClass, indices } = orderedMissed[wIdx];
          try {
            const dl = await this.attachmentDownloadLimiter.run(
              sizeClass,
              () => this.gateway.downloadAttachment({
                taskId,
                leaseGeneration,
                attachment: att,
                destDir: safeDir,
                signal: batchAbort.signal,
                skipCacheCheck: hasCachePrecheck,
              }),
              { signal: batchAbort.signal },
            );
            if (dl?.cacheHit) {
              touchCachedFileMtime(dl.destPath);
              this.eventLogger?.emit(
                'attachment_download_cache_hit',
                {
                  task_id: taskId,
                  lease_generation: leaseGeneration,
                  file_id: fileId,
                  total_bytes: Number(dl.totalBytes) || 0,
                },
                'info',
              );
            } else if (Number(dl?.downloadAttempts) > 1) {
              this.eventLogger?.emit(
                'attachment_download_retried',
                {
                  task_id: taskId,
                  lease_generation: leaseGeneration,
                  file_id: fileId,
                  download_attempts: Number(dl.downloadAttempts),
                  total_bytes: Number(dl.totalBytes) || 0,
                },
                'info',
              );
            }
            for (const outIdx of indices) {
              results[outIdx] = dl.destPath;
            }
          } catch (err) {
            recordFailure(fileId, err);
            return;
          }
        }
      };

      const workers = [];
      for (let w = 0; w < workerCount; w += 1) {
        workers.push(worker());
      }
      await Promise.all(workers);
      if (firstError) {
        throw firstError;
      }
      return results;
    } finally {
      if (outerSignal) {
        outerSignal.removeEventListener('abort', onOuterAbort);
      }
      const nextCount = (this.activeAttachmentDownloadTasks.get(taskId) || 1) - 1;
      if (nextCount <= 0) {
        this.activeAttachmentDownloadTasks.delete(taskId);
      } else {
        this.activeAttachmentDownloadTasks.set(taskId, nextCount);
      }
    }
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
    if (this.activeAttachmentDownloadTasks.has(taskId)) {
      // 保护正在下载中的新代任务目录，防止迟到指令误删
      return;
    }
    try {
      const dir = this.resolveSafeTaskAttachmentDir(taskId);
      let stat;
      try {
        stat = fs.lstatSync(dir);
      } catch {
        return;
      }
      if (stat.isSymbolicLink()) {
        return;
      }
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    } catch (err) {
      // 忽略非法 taskId，但对真实文件占用清理失败记录脱敏告警（不含本地路径）
      if (err && (err.code === 'EBUSY' || err.code === 'EPERM' || err.code === 'ENOTEMPTY')) {
        this.eventLogger?.emit(
          'task_attachments_cleanup_failed',
          {
            task_id: String(taskId || ''),
            error_code: String(err.code),
          },
          'warn',
        );
      }
    }
  }

  /**
   * 仅清理任务缓存目录中残留的未完成 .part. 临时文件，保留已通过 SHA-256 校验落盘的完整文件。
   */
  cleanupTaskAttachmentPartFiles(taskId) {
    if (this.activeAttachmentDownloadTasks.has(taskId)) {
      return 0;
    }
    let removed = 0;
    try {
      const dir = this.resolveSafeTaskAttachmentDir(taskId);
      let stat;
      try {
        stat = fs.lstatSync(dir);
      } catch {
        return 0;
      }
      if (!stat.isDirectory() || stat.isSymbolicLink()) {
        return 0;
      }
      const entries = fs.readdirSync(dir);
      for (const name of entries) {
        if (!name.includes('.part.')) continue;
        const fullPath = path.join(dir, name);
        try {
          const itemStat = fs.lstatSync(fullPath);
          if (itemStat.isFile() && !itemStat.isSymbolicLink()) {
            fs.unlinkSync(fullPath);
            removed += 1;
          }
        } catch {
          // 忽略单个文件清理异常
        }
      }
    } catch {
      // 忽略非法 taskId 或目录异常
    }
    return removed;
  }

  /**
   * 定期 TTL 兜底清理过期且非活跃的任务附件缓存目录及残留 .part. 半成品，
   * 避免因可重试拒发保留的临时大附件在任务最终放弃后长期占盘。
   */
  pruneStaleTaskAttachments(nowMs = Date.now(), { force = false, maxAgeMs = null, partFileMaxAgeMs = null } = {}) {
    const cacheRoot = this.config?.paths?.attachmentsCacheDir;
    if (!cacheRoot) {
      return { pruned: 0, partFilesPruned: 0, skipped: true };
    }
    const effectiveNow = isExplicitNumericOpt(nowMs) && Number.isFinite(Number(nowMs))
      ? Number(nowMs)
      : Date.now();
    if (!force && this.attachmentCachePruneIntervalMs > 0 && effectiveNow - this._lastAttachmentPruneAt < this.attachmentCachePruneIntervalMs) {
      return { pruned: 0, partFilesPruned: 0, skipped: true };
    }
    this._lastAttachmentPruneAt = effectiveNow;

    const effectiveMaxAgeMs = parseStrictPosFiniteOpt(maxAgeMs, this.attachmentCacheTtlMs);
    const effectivePartMaxAgeMs = parseStrictPosFiniteOpt(partFileMaxAgeMs, DEFAULTS.ATTACHMENT_PART_FILE_TTL_MS);

    let pruned = 0;
    let partFilesPruned = 0;
    try {
      const resolvedBase = path.resolve(cacheRoot);
      let rootStat;
      try {
        rootStat = fs.lstatSync(resolvedBase);
      } catch {
        return { pruned: 0, partFilesPruned: 0, skipped: false };
      }
      if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
        return { pruned: 0, partFilesPruned: 0, skipped: false };
      }
      const names = fs.readdirSync(resolvedBase);
      for (const name of names) {
        if (!SAFE_TASK_ID_PATTERN.test(name) || name === '.' || name === '..') continue;
        if (this.activeAttachmentDownloadTasks.has(name) || this.activeLeases.has(name)) continue;

        const dirPath = path.resolve(resolvedBase, name);
        if (!dirPath.startsWith(resolvedBase + path.sep)) continue;
        let dirStat;
        try {
          dirStat = fs.lstatSync(dirPath);
        } catch {
          continue;
        }
        if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) continue;

        let entries = [];
        try {
          entries = fs.readdirSync(dirPath);
        } catch {
          continue;
        }
        let remainingCount = 0;
        let removedPartInDir = 0;
        let maxChildMtimeMs = -Infinity;

        for (const childName of entries) {
          const childPath = path.join(dirPath, childName);
          let childStat;
          try {
            childStat = fs.lstatSync(childPath);
          } catch {
            continue;
          }
          if (childStat.isSymbolicLink()) {
            remainingCount += 1;
            continue;
          }
          if (childStat.isFile() && childName.includes('.part.') && effectiveNow - childStat.mtimeMs >= effectivePartMaxAgeMs) {
            try {
              fs.unlinkSync(childPath);
              partFilesPruned += 1;
              removedPartInDir += 1;
              continue;
            } catch {
              // 删除失败计入剩余项，不丢弃
            }
          }
          remainingCount += 1;
          if (childStat.mtimeMs > maxChildMtimeMs) {
            maxChildMtimeMs = childStat.mtimeMs;
          }
        }

        // 若删完过期 .part. 后目录已清空，立即回收空目录；
        // 若仍有剩余文件，严格按剩余文件最大 mtimeMs 判定 TTL，彻底避免 unlink 刷新父目录 mtimeMs 给过期缓存误续命。
        if (remainingCount === 0) {
          if (removedPartInDir > 0 || effectiveNow - dirStat.mtimeMs >= effectiveMaxAgeMs) {
            try {
              fs.rmSync(dirPath, { recursive: true, force: true, maxRetries: 2, retryDelay: 30 });
              pruned += 1;
            } catch {
              // 忽略空目录清理异常
            }
          }
          continue;
        }

        const effectiveLatestMtimeMs = Number.isFinite(maxChildMtimeMs) ? maxChildMtimeMs : dirStat.mtimeMs;
        if (effectiveNow - effectiveLatestMtimeMs >= effectiveMaxAgeMs) {
          try {
            fs.rmSync(dirPath, { recursive: true, force: true, maxRetries: 2, retryDelay: 30 });
            pruned += 1;
          } catch {
            // 忽略单个过期目录删除异常
          }
        }
      }
    } catch {
      // 忽略扫描异常，绝不拖垮主循环
    }

    if (pruned > 0 || partFilesPruned > 0) {
      this.eventLogger?.emit(
        'stale_attachment_cache_pruned',
        {
          pruned_count: pruned,
          part_files_pruned: partFilesPruned,
          max_age_ms: effectiveMaxAgeMs,
        },
        'info',
      );
    }
    return { pruned, partFilesPruned, skipped: false };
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
    pageOpen = null,
    observedRuntime = null,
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
        pageOpen,
        observedRuntime,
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
    actionKind = null,
    hadPrevLease = false,
  }) {
    const hasOtherPermitted = this.ledger.hasOtherPermittedMessages(taskId, leaseGeneration, messageSeq);
    this._advanceActiveLeaseMessageSeq(taskId, leaseGeneration, messageSeq);
    if (err instanceof SlotPausedError) {
      const hasOpenPage = this.driver.hasActivePage(taskId);
      this.chromePool.pauseSlot(slotId, err.pauseState, err.reason || err.message);
      if (!keepSlotOnFailure && !gateState.beginSendAttempted && !gateState.permitPersisted && !hasOtherPermitted) {
        if (!hasOpenPage) {
          this.chromePool.markSlotIdle(slotId, taskId);
          this.activeLeases.delete(taskId);
        }
        // 槽位暂停后网关将换健康槽重试，保留已通过 SHA-256 校验的本地附件供下代秒命中（由终态/TTL 兜底清理）
        this.cleanupTaskAttachmentPartFiles(taskId);
      } else if (!keepSlotOnFailure && !gateState.beginSendAttempted && !gateState.permitPersisted && hasOtherPermitted && !hasOpenPage) {
        // 清理该任务在暂停槽上残留的 activeTaskId（不覆写暂停态），确保人工补登 resumeSlot 后槽位回到 READY 而非卡 BUSY
        this.chromePool.markSlotIdle(slotId, taskId);
        const existingLease = this.activeLeases.get(taskId);
        if (existingLease) {
          existingLease.state = 'early_closed_cloud';
          existingLease.messageSeq = maxNonNegativeIntSeq(existingLease.messageSeq, messageSeq);
        }
        this.cleanupTaskAttachmentPartFiles(taskId);
      } else if (keepSlotOnFailure && !hasOpenPage) {
        this.chromePool.markSlotIdle(slotId, taskId);
        const existingLease = this.activeLeases.get(taskId);
        if (existingLease && Number(existingLease.leaseGeneration) === leaseGeneration) {
          existingLease.state = 'early_closed_cloud';
        }
        this.cleanupTaskAttachmentPartFiles(taskId);
      }
      this.ledger.markPhase({
        taskId,
        leaseGeneration,
        messageSeq,
        phase: PROGRESS_PHASES.SLOT_PAUSED,
        errorCode: err.code,
      });
      this.eventLogger?.emit('dispatch_slot_paused', {
        task_id: taskId,
        lease_generation: leaseGeneration,
        message_seq: messageSeq,
        slot_id: slotId,
        reason_code: err.code,
        error: err.message,
      }, 'warn');
      await this.reportProgressSafe({
        taskId,
        leaseGeneration,
        messageSeq,
        opId,
        slotId,
        phase: PROGRESS_PHASES.SLOT_PAUSED,
        reasonCode: err.code,
        retryable: false,
        pageOpen: this.driver.hasActivePage(taskId),
        detail: err.message,
      });
      return { status: 'slot_paused', reasonCode: err.code };
    }

    // 确凿命中 Gemini 平台并发任务硬上限拒单（如「上限：15 个」）：
    // 绝不 5m 占页或升 UNKNOWN_NEEDS_RECONCILE——秒关页、冷却该满员槽 60s，并通过核心原生支持的
    // heartbeat(has_chat_url=true, page_open=false, state=cooldown) -> reconcile_confirmed_failed 干净结算为 failed。
    if (err instanceof PlatformTaskLimitError) {
      return this.handlePlatformTaskLimitRejection({
        taskId,
        leaseGeneration,
        messageSeq,
        opId,
        slotId,
        chatUrl: err.chatUrl || null,
        matchedBy: err.matchedBy || null,
        titleMatched: Boolean(err.titleMatched),
        responseLength: Number(err.responseLength) || 0,
        detectedAtStage: err.detectedAtStage || 'post_send',
      });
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
      this.eventLogger?.emit('dispatch_reconcile_unknown', {
        task_id: taskId,
        lease_generation: leaseGeneration,
        message_seq: messageSeq,
        slot_id: slotId,
        reason_code: code,
        error: err?.message || 'unknown',
      }, 'warn');
      await this.reportProgressSafe({
        taskId,
        leaseGeneration,
        messageSeq,
        opId,
        slotId,
        phase: PROGRESS_PHASES.RECONCILE_UNKNOWN,
        reasonCode: code,
        retryable: false,
        pageOpen: this.driver.hasActivePage(taskId),
        detail: `begin_send 已发出或已放行后出现异常，严守 Fail-Closed 转待核查：${err?.message || 'unknown'}`,
      });
      return { status: 'reconcile_unknown', reasonCode: code, error: sanitizeStringValue(err?.message || '') };
    }

    // 明确处于 begin_send 之前的普通失败：安全回收槽位与临时附件；
    // 对 follow_up 命中活跃确认卡（FollowUpApprovalInterceptError）或生成中（PageGeneratingBusyError）：
    // - 严守不删云端在途账本、绝不触发 reconcile_unknown；
    // - 仅当临时探查页已证实关闭（err.pageCloseConfirmed === true 且无活跃页）才报 page_open=false 并释槽；
    // - 对确认卡拦截严格按顺序：第一步调 POST /runner/v1/approval_report，第二步报 dispatch_failed(reason_code="page_generating_busy") 退回心跳队列，绝不颠倒。
    const isApprovalIntercept = Boolean(err instanceof FollowUpApprovalInterceptError);
    const isPageGeneratingBusy = Boolean(
      err instanceof PageGeneratingBusyError || err?.code === ERROR_CODES.PAGE_GENERATING_BUSY,
    );
    const isSoftFollowUpDeferral = isApprovalIntercept || isPageGeneratingBusy;
    const keepCloudLease = hasOtherPermitted || (actionKind === ACTION_KINDS.FOLLOW_UP && hadPrevLease);
    const pageCloseConfirmed = isSoftFollowUpDeferral
      ? (err?.pageCloseConfirmed === true && !this.driver.hasActivePage(taskId))
      : !this.driver.hasActivePage(taskId);
    const pageStillOpen = !pageCloseConfirmed;
    const isCorruptOrOversizeAttachmentErr =
      err?.code === ERROR_CODES.ATTACHMENT_CHECKSUM_MISMATCH ||
      err?.code === ERROR_CODES.ATTACHMENT_TOO_LARGE;
    const handlePreSendErrorAttachments = () => {
      if (isCorruptOrOversizeAttachmentErr) {
        this.cleanupTaskAttachments(taskId);
      } else {
        // begin_send 前的瞬态错误（如下载多附件中第 2 个超时、页面加载瞬错或 follow_up 延后）保留已通过 SHA-256 校验落盘的缓存
        this.cleanupTaskAttachmentPartFiles(taskId);
      }
    };
    if (!keepSlotOnFailure && !keepCloudLease) {
      if (!pageStillOpen) {
        this.chromePool.markSlotIdle(slotId, taskId);
        this.activeLeases.delete(taskId);
      }
      handlePreSendErrorAttachments();
    } else if (!keepSlotOnFailure && keepCloudLease) {
      if (!pageStillOpen && this.earlyCloseVerified) {
        this.chromePool.markSlotIdle(slotId, taskId);
      }
      const existingLease = this.activeLeases.get(taskId);
      if (existingLease) {
        existingLease.state = pageStillOpen ? 'waiting_cloud' : 'early_closed_cloud';
        existingLease.messageSeq = maxNonNegativeIntSeq(existingLease.messageSeq, messageSeq);
      }
      handlePreSendErrorAttachments();
    } else if (keepSlotOnFailure) {
      // steer 活跃页失败双向闭环：若活跃页在异常期间已关闭/失联，必须释放槽位并转 early_closed_cloud，
      // 无论页面是否存活均单调推进同代 activeLeases.messageSeq，防止漏巡检与锁槽死锁。
      if (!pageStillOpen && slotId) {
        this.chromePool.markSlotIdle(slotId, taskId);
      }
      const existingLease = this.activeLeases.get(taskId);
      if (existingLease && Number(existingLease.leaseGeneration) === leaseGeneration) {
        existingLease.messageSeq = maxNonNegativeIntSeq(existingLease.messageSeq, messageSeq);
        if (!pageStillOpen) {
          existingLease.state = 'early_closed_cloud';
        }
      }
      handlePreSendErrorAttachments();
    }

    let approvalReported = false;
    if (isApprovalIntercept) {
      if (err.outcome === APPROVAL_OUTCOMES.AUTO_APPROVED && typeof this.ledger?.incrementAutoApprovalCount === 'function') {
        this.ledger.incrementAutoApprovalCount(taskId);
      }
      // 严守 V2.1.2 时序不变量：先单次上报 POST /runner/v1/approval_report（带 X-Approval-Ref: follow_up:<op_id>），再报 dispatch_failed(page_generating_busy)
      const repRes = await this.reportApprovalSafe({
        taskId,
        leaseGeneration,
        slotId,
        outcome: err.outcome,
        approvalKind: err.approvalKind ?? null,
        approvalRef: `follow_up:${opId}`,
      });
      approvalReported = Boolean(repRes.reported);
    }

    const ledgerErrCode = isApprovalIntercept
      ? (err.outcome === APPROVAL_OUTCOMES.AUTO_APPROVED ? ERROR_CODES.APPROVAL_AUTO_APPROVED : ERROR_CODES.WAITING_APPROVAL)
      : (isPageGeneratingBusy ? ERROR_CODES.PAGE_GENERATING_BUSY : (err?.code || 'DISPATCH_ERROR'));
    const gatewayReasonCode = isSoftFollowUpDeferral
      ? ERROR_CODES.PAGE_GENERATING_BUSY
      : (err?.code || 'DISPATCH_ERROR');

    this.ledger.markPhase({
      taskId,
      leaseGeneration,
      messageSeq,
      phase: PROGRESS_PHASES.DISPATCH_FAILED,
      errorCode: ledgerErrCode,
    });
    this.eventLogger?.emit(
      isApprovalIntercept
        ? 'follow_up_approval_deferred'
        : (isPageGeneratingBusy ? 'follow_up_page_generating_busy' : 'dispatch_failed'),
      {
        task_id: taskId,
        lease_generation: leaseGeneration,
        message_seq: messageSeq,
        slot_id: slotId,
        reason_code: gatewayReasonCode,
        error_name: err?.name || 'Error',
        error: err?.message || 'dispatch_error',
        ...(isApprovalIntercept
          ? {
              approval_outcome: err.outcome,
              approval_kind: err.approvalKind ?? null,
              mcp_tool_name: err.toolName ?? null,
              approval_reported: approvalReported,
              page_open: pageStillOpen,
            }
          : {}),
        ...(isPageGeneratingBusy ? { page_open: pageStillOpen, indicator: err?.indicator || null } : {}),
      },
      'warn',
    );
    await this.reportProgressSafe({
      taskId,
      leaseGeneration,
      messageSeq,
      opId,
      slotId,
      phase: PROGRESS_PHASES.DISPATCH_FAILED,
      reasonCode: gatewayReasonCode,
      retryable: err?.retryable === false || gatewayReasonCode === ERROR_CODES.MODEL_UNAVAILABLE ? false : true,
      pageOpen: pageStillOpen,
      detail: err?.message || 'dispatch_error',
    });
    return {
      status: 'dispatch_failed',
      reasonCode: gatewayReasonCode,
      ...(isSoftFollowUpDeferral ? { retryable: true, pageOpen: pageStillOpen } : {}),
      ...(isApprovalIntercept ? { approvalOutcome: err.outcome, approvalKind: err.approvalKind ?? null, approvalReported } : {}),
      error: sanitizeStringValue(err?.message || ''),
    };
  }

  /**
   * 为单槽轻量冷却挂上到期自动唤醒定时器：冷却到期后自动刷新槽状态、同步心跳并零延迟唤醒拉单循环。
   */
  _scheduleCooldownWake(slotId, cooldownMs) {
    if (!slotId || !Number.isFinite(cooldownMs) || cooldownMs <= 0) return;
    const prev = this._cooldownWakeTimers.get(slotId);
    if (prev) {
      clearTimeout(prev);
      this._cooldownWakeTimers.delete(slotId);
    }
    const timer = setTimeout(() => {
      this._cooldownWakeTimers.delete(slotId);
      if (this.stopped) return;
      this.chromePool?.getSlot?.(slotId);
      if (this.running && !this.draining) {
        if (this.isSlotAvailableForPull(slotId)) {
          this.wakePullLoopForSlots([slotId], 'slot_cooldown_expired');
        }
        this.trackBackgroundWork(
          this._sendAndConsumeHeartbeat({
            reason: 'slot_cooldown_expired_heartbeat',
            waitForReleasePages: false,
          }).catch((err) => {
            this.eventLogger?.emit('cooldown_expired_heartbeat_error', {
              slot_id: slotId,
              error: err?.message || 'unknown',
            }, 'warn');
          }),
        );
      }
    }, cooldownMs + 50);
    if (typeof timer.unref === 'function') {
      timer.unref();
    }
    this._cooldownWakeTimers.set(slotId, timer);
  }

  /**
   * 统一处理 Gemini 平台并发任务硬上限拒单（post_send 秒检与活跃页观察器兜底共用）：
   * 1. 若任务已被认领/早关或终态，安全幂等跳过绝不误杀已领任务；
   * 2. 立即关闭页面释出浏览器名额，并仅将该满员槽位切入轻量冷却（默认 60s），绝不影响其他槽位；
   * 3. 先落盘具体 chat_url 并发送同步心跳（向核心同步 has_chat_url=true、page_open=false 与 state=cooldown），
   *    再调用核心原生支持的 reconcile_confirmed_failed 干净落为 failed（零 UNKNOWN_NEEDS_RECONCILE）；
   * 4. 若极端情况未获具体会话 URL，严守 Fail-Closed 绝不伪造 has_chat_url，报 reconcile_unknown 并仍保留关页与冷却。
   */
  async handlePlatformTaskLimitRejection({
    taskId,
    leaseGeneration,
    messageSeq = 0,
    opId = null,
    slotId,
    chatUrl = null,
    matchedBy = null,
    titleMatched = false,
    responseLength = 0,
    detectedAtStage = 'post_send',
  }) {
    const active = this.activeLeases.get(taskId);
    const localTask = this.ledger.getTask(taskId);
    if (!active || active.state === 'early_closed_cloud') {
      return { status: 'ignored_already_claimed_or_closed', taskId };
    }
    const isLedgerTerminal = typeof this.ledger?.isTerminal === 'function'
      ? this.ledger.isTerminal(taskId)
      : Boolean(localTask && TERMINAL_STATUSES.has(localTask.status));
    if (isLedgerTerminal) {
      return { status: 'ignored_already_terminal', taskId };
    }

    const effSlotId = slotId || active.slotId || localTask?.slot_id;
    const effLeaseGen = Number.isFinite(Number(leaseGeneration))
      ? Number(leaseGeneration)
      : Number(active.leaseGeneration ?? localTask?.lease_generation ?? 1);
    const effMsgSeq = Number.isFinite(Number(messageSeq)) ? Number(messageSeq) : Number(active.messageSeq ?? 0);
    const effOpId =
      opId ||
      active.opId ||
      localTask?.messages?.[String(effMsgSeq)]?.op_id ||
      `op_${taskId}_g${effLeaseGen}_m${effMsgSeq}`;

    // 若活跃页仍未关闭，先补抓一次具体 URL 后立即秒关页
    let resolvedChatUrl = chatUrl || this.ledger.getChatUrl(taskId) || null;
    if (!resolvedChatUrl && typeof this.driver.captureActiveChatUrl === 'function') {
      resolvedChatUrl = await this.driver.captureActiveChatUrl(taskId).catch(() => null);
    }
    if (this.driver.hasActivePage(taskId)) {
      await this.driver.releasePage(taskId).catch(() => false);
    }
    const pageClosed = !this.driver.hasActivePage(taskId);

    if (resolvedChatUrl) {
      this.ledger.markPromptSent({
        taskId,
        leaseGeneration: effLeaseGen,
        messageSeq: effMsgSeq,
        chatUrl: resolvedChatUrl,
      });
    }
    const hasChatUrl = Boolean(this.ledger.getChatUrl(taskId));

    const cooldownMs = Math.max(
      1000,
      Number(this.config.platformTaskLimitCooldownMs ?? DEFAULTS.PLATFORM_TASK_LIMIT_COOLDOWN_MS),
    );
    if (effSlotId) {
      if (pageClosed) {
        this.chromePool.markSlotIdle(effSlotId, taskId);
      }
      this.chromePool.pauseSlot(effSlotId, SLOT_STATES.COOLDOWN, 'platform_task_limit_15', { cooldownMs });
      this._scheduleCooldownWake(effSlotId, cooldownMs);
    }

    active.state = 'prompt_sent_unconfirmed';
    // 先发 1 拍同步心跳：让核心在校验 reconcile_confirmed_failed 前先落盘 hold.has_chat_url=true / page_open=false 与槽位 cooldown；
    // 必须传 waitForReleasePages=false + deferSessionRenew=true，严防当前位于 enqueueTaskWork(taskId) 同步栈内发生永久自死锁！
    let syncHeartbeatRes = null;
    if (typeof this.gateway?.heartbeat === 'function' && this.sessionGen > 0) {
      syncHeartbeatRes = await this._sendAndConsumeHeartbeat({
        reason: 'platform_task_limit_sync',
        waitForReleasePages: false,
        deferSessionRenew: true,
      }).catch((err) => {
        this.eventLogger?.emit('platform_task_limit_sync_heartbeat_error', {
          task_id: taskId,
          slot_id: effSlotId,
          error: err?.message || 'unknown',
        }, 'warn');
        return null;
      });
    }

    // 竞态防线：若同步心跳回包中已下发当前 taskId 的 release_pages（说明云端恰好已领单早关或终态收尾），立即止步绝不误杀
    const syncReleasePages = Array.isArray(syncHeartbeatRes?.response?.release_pages)
      ? syncHeartbeatRes.response.release_pages
      : [];
    const claimedOrReleasedInSync = syncReleasePages.some((rel) => rel && rel.task_id === taskId);
    const afterSync = this.activeLeases.get(taskId);
    if (claimedOrReleasedInSync || !afterSync || afterSync.state === 'early_closed_cloud') {
      return { status: 'ignored_claimed_during_sync', taskId };
    }

    const canFinalizeFailed = Boolean(hasChatUrl && pageClosed);
    const reportedPhase = canFinalizeFailed
      ? PROGRESS_PHASES.RECONCILE_CONFIRMED_FAILED
      : PROGRESS_PHASES.RECONCILE_UNKNOWN;
    const detail = canFinalizeFailed
      ? `platform_task_limit_15: Gemini 平台返回并发任务上限（15 个）拒单，已秒关页并冷却槽位 ${Math.round(cooldownMs / 1000)}s`
      : `platform_task_limit_15: 命中平台并发任务上限拒单但${!hasChatUrl ? '未获具体会话 URL' : '页面关闭未证实'}，严守 Fail-Closed 转待核查并冷却槽位 ${Math.round(cooldownMs / 1000)}s`;

    await this.reportProgressSafe({
      taskId,
      leaseGeneration: effLeaseGen,
      messageSeq: effMsgSeq,
      opId: effOpId,
      slotId: effSlotId,
      phase: reportedPhase,
      reasonCode: ERROR_CODES.PLATFORM_TASK_LIMIT_REACHED,
      retryable: canFinalizeFailed,
      pageOpen: !pageClosed,
      detail,
    });

    this.ledger.markPhase({
      taskId,
      leaseGeneration: effLeaseGen,
      messageSeq: effMsgSeq,
      phase: reportedPhase,
      errorCode: ERROR_CODES.PLATFORM_TASK_LIMIT_REACHED,
    });

    if (canFinalizeFailed) {
      this.ledger.markTerminal({
        taskId,
        leaseGeneration: effLeaseGen,
        terminalStatus: 'failed',
      });
      this.activeLeases.delete(taskId);
      this.cleanupTaskAttachments(taskId);
    }

    this.eventLogger?.emit(
      'platform_task_limit_rejected',
      {
        task_id: taskId,
        lease_generation: effLeaseGen,
        message_seq: effMsgSeq,
        slot_id: effSlotId,
        reason_code: 'platform_task_limit_15',
        error_code: ERROR_CODES.PLATFORM_TASK_LIMIT_REACHED,
        detected_at_stage: detectedAtStage,
        matched_by: matchedBy,
        title_matched: Boolean(titleMatched),
        response_length: Number(responseLength) || 0,
        has_chat_url: hasChatUrl,
        reported_phase: reportedPhase,
        cooldown_ms: cooldownMs,
        page_closed: pageClosed,
      },
      'warn',
    );

    if (canFinalizeFailed && typeof this.gateway?.heartbeat === 'function' && this.sessionGen > 0) {
      // 严禁 waitForReleasePages=true：真实 Rust 核心在终态后必下发同 taskId release_pages，同步等将触发 enqueueTaskWork 永久自死锁
      await this._sendAndConsumeHeartbeat({
        reason: 'platform_task_limit_failed_confirm',
        waitForReleasePages: false,
        deferSessionRenew: true,
      }).catch(() => {});
    }

    return {
      status: canFinalizeFailed ? 'platform_task_limit_failed' : 'reconcile_unknown',
      reasonCode: 'platform_task_limit_15',
      errorCode: ERROR_CODES.PLATFORM_TASK_LIMIT_REACHED,
      reportedPhase,
      cooldownMs,
      pageClosed,
    };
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

    let backoffMs = this.pullBackoffBaseMs;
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
        backoffMs = Math.min(backoffMs * 2, this.pullBackoffMaxMs);
      }
    }

    if (!this.running) return;

    // 启动对账恢复完 activeLeases 后顺手清理上次异常退出遗留的超期临时附件目录
    this.pruneStaleTaskAttachments(Date.now(), { force: true });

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
      await this.runHeartbeatOnce({ waitForReleasePages: false, waitForIdleReap: false });
    } catch (err) {
      this.eventLogger?.emit('immediate_heartbeat_error', {
        trigger,
        error: err?.message || 'unknown',
      }, 'warn');
    }
  }

  /**
   * 计算下一次周期心跳的调度间隔：
   * - 正常态直接返回网关下发的 heartbeatIntervalSec（如 5s / 15s）；
   * - 连续失败时按指数退避封顶至 heartbeatBackoffMaxMs（默认 30s），避免公网长断流期间频繁刷报错日志；
   * - 任意心跳成功后 heartbeatErrorStreak 自动归零，下一拍立刻恢复原间隔。
   */
  getNextHeartbeatDelayMs() {
    const baseMs = Math.max(20, Number(this.heartbeatIntervalSec || DEFAULTS.HEARTBEAT_INTERVAL_SEC) * 1000);
    if (this.heartbeatErrorStreak <= 0) {
      return baseMs;
    }
    const capMs = Math.max(baseMs, this.heartbeatBackoffMaxMs);
    const factor = 2 ** Math.min(this.heartbeatErrorStreak, 6);
    return Math.min(baseMs * factor, capMs);
  }

  scheduleNextHeartbeat() {
    if (!this.running) return;
    if (this.heartbeatTimer) {
      clearTimeout(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    const delayMs = this.getNextHeartbeatDelayMs();
    this.heartbeatTimer = setTimeout(async () => {
      this.heartbeatTimer = null;
      if (!this.running) return;
      try {
        await this.runHeartbeatOnce({ waitForReleasePages: false, waitForIdleReap: false });
      } catch (err) {
        this.heartbeatErrorStreak += 1;
        this.eventLogger?.emit('heartbeat_error', {
          error: err?.message || 'unknown',
          error_streak: this.heartbeatErrorStreak,
          next_delay_ms: this.getNextHeartbeatDelayMs(),
        }, 'warn');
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
    }, delayMs);
    if (this.heartbeatTimer.unref) this.heartbeatTimer.unref();
  }

  async _sleepPullLoop(ms) {
    if (!this.running || this.abortController?.signal?.aborted) return;
    const wakeController = new AbortController();
    this._pullSleepController = wakeController;
    const outerSignal = this.abortController?.signal;
    const onOuterAbort = () => wakeController.abort();
    if (outerSignal) {
      outerSignal.addEventListener('abort', onOuterAbort, { once: true });
    }
    try {
      await sleep(ms, wakeController.signal).catch(() => {});
    } finally {
      if (this._pullSleepController === wakeController) {
        this._pullSleepController = null;
      }
      if (outerSignal) {
        outerSignal.removeEventListener('abort', onOuterAbort);
      }
    }
  }

  async runPullLoop() {
    let backoffMs = this.pullBackoffBaseMs;
    while (this.running) {
      try {
        const pullStartedAt = Date.now();
        const res = await this.pullAndProcessOnce({
          signal: this.abortController.signal,
          asyncDispatch: true,
        });
        const pullElapsedMs = Date.now() - pullStartedAt;
        backoffMs = this.pullBackoffBaseMs;
        if (!res.pulled) {
          if (res.skippedReason === 'slot_ready_refresh') {
            // 新释放槽位主动唤醒：零退避立刻带最新 available_slot_ids 重拉
            continue;
          }
          if (res.skippedReason === 'no_free_slots' || res.skippedReason === 'max_browser_pages_reached') {
            await this._sleepPullLoop(300);
          } else if (res.skippedReason !== 'empty_lease') {
            await this._sleepPullLoop(1500);
          } else if (this.fastEmptyPullBackoffMs > 0 && pullElapsedMs < this.fastEmptyPullThresholdMs) {
            // 网关秒返空租约（如暂未准入、冷却或排空态）时主动退避，避免紧循环刷爆拉单计数
            await this._sleepPullLoop(this.fastEmptyPullBackoffMs);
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
            backoffMs = this.pullBackoffBaseMs;
            await this._runImmediateHeartbeatAfterRegister('pull_reregister');
          } else {
            this.eventLogger?.emit('pull_reregister_backoff', { backoff_ms: backoffMs }, 'warn');
            await this._sleepPullLoop(backoffMs);
            backoffMs = Math.min(backoffMs * 2, this.pullBackoffMaxMs);
          }
          continue;
        }
        this.eventLogger?.emit('pull_lease_error', {
          error: err?.message || 'unknown',
          backoff_ms: backoffMs,
        }, 'warn');
        await this._sleepPullLoop(backoffMs);
        backoffMs = Math.min(backoffMs * 2, this.pullBackoffMaxMs);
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
    for (const timer of this._cooldownWakeTimers.values()) {
      clearTimeout(timer);
    }
    this._cooldownWakeTimers.clear();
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
