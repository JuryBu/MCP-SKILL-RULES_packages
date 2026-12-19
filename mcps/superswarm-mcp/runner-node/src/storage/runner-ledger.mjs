/**
 * SuperSwarm MCP Runner 本地原子意图账本（runner-ledger.json）。
 * 承担两阶段防双投（begin_send）本地持久化、代次单调防污染、本机 chat_url 留存
 * 以及脱敏 reconcile_query 批量构建。
 */

import fs from 'node:fs';
import path from 'node:path';
import { DEFAULTS, PROGRESS_PHASES } from '../constants.mjs';
import { sanitizeQuotaObservation } from '../browser/quota-parser.mjs';

const LEDGER_SCHEMA_VERSION = 2;
const RENAME_MAX_RETRIES = 5;
const RENAME_RETRY_BACKOFF_MS = 15;

export const TERMINAL_STATUSES = Object.freeze(
  new Set(['completed', 'failed', 'released', 'cancelled', 'expired']),
);

const SLEEP_BUFFER = typeof SharedArrayBuffer === 'function'
  ? new Int32Array(new SharedArrayBuffer(4))
  : null;

function nowIso() {
  return new Date().toISOString();
}

function sleepSync(ms) {
  if (ms <= 0) return;
  if (SLEEP_BUFFER) {
    Atomics.wait(SLEEP_BUFFER, 0, 0, ms);
    return;
  }
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    // 无 SharedArrayBuffer 环境时的短时退避兜底
  }
}

/**
 * 执行带 Windows 文件锁重试的原子重命名。
 */
function renameWithRetrySync(srcPath, dstPath) {
  for (let attempt = 0; attempt <= RENAME_MAX_RETRIES; attempt += 1) {
    try {
      fs.renameSync(srcPath, dstPath);
      return;
    } catch (err) {
      const retryable = err && (err.code === 'EPERM' || err.code === 'EBUSY');
      if (retryable && attempt < RENAME_MAX_RETRIES) {
        sleepSync(RENAME_RETRY_BACKOFF_MS);
        continue;
      }
      throw err;
    }
  }
}

function normalizeTaskId(taskId) {
  const tid = String(taskId ?? '').trim();
  if (!tid) {
    throw new Error('taskId 不能为空');
  }
  return tid;
}

function normalizeLeaseGeneration(leaseGeneration) {
  const gen = Number(leaseGeneration);
  if (!Number.isInteger(gen) || gen < 0) {
    throw new Error(`leaseGeneration 必须为非负整数，收到：${leaseGeneration}`);
  }
  return gen;
}

function normalizeMessageSeq(messageSeq) {
  const seq = Number(messageSeq);
  if (!Number.isInteger(seq) || seq < 0) {
    throw new Error(`messageSeq 必须为非负整数，收到：${messageSeq}`);
  }
  return seq;
}

function normalizeChatUrl(chatUrl) {
  if (typeof chatUrl !== 'string') return null;
  const trimmed = chatUrl.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function createEmptyLedger() {
  return {
    schema_version: LEDGER_SCHEMA_VERSION,
    updated_at: nowIso(),
    entries: {},
    slot_quotas: {},
  };
}

function makeCodedError(message, code) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function parseNonNegNumberOpt(raw, fallback) {
  if (raw === undefined || raw === null || raw === '' || typeof raw === 'boolean') {
    return fallback;
  }
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

function parsePosIntOpt(raw, fallback) {
  if (raw === undefined || raw === null || raw === '' || typeof raw === 'boolean') {
    return fallback;
  }
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

/**
 * Runner 本地原子意图账本。
 */
export class RunnerLedger {
  constructor({
    ledgerPath,
    terminalRetentionMs = DEFAULTS.LEDGER_TERMINAL_RETENTION_MS,
    maxTerminalEntries = DEFAULTS.LEDGER_MAX_TERMINAL_ENTRIES,
    pruneIntervalMs = DEFAULTS.LEDGER_PRUNE_INTERVAL_MS,
  } = {}) {
    if (!ledgerPath || !String(ledgerPath).trim()) {
      throw new Error('RunnerLedger 初始化失败：必须提供有效的 ledgerPath');
    }
    this.ledgerPath = path.resolve(String(ledgerPath).trim());
    this.terminalRetentionMs = parseNonNegNumberOpt(terminalRetentionMs, DEFAULTS.LEDGER_TERMINAL_RETENTION_MS);
    this.maxTerminalEntries = parsePosIntOpt(maxTerminalEntries, DEFAULTS.LEDGER_MAX_TERMINAL_ENTRIES);
    this.pruneIntervalMs = parseNonNegNumberOpt(pruneIntervalMs, DEFAULTS.LEDGER_PRUNE_INTERVAL_MS);
    this._lastPrunedAtMs = 0;
    this.data = createEmptyLedger();
  }

  /**
   * 惰性裁剪已超留存期（含非法/缺失时间戳）或超数量上限的终态条目（绝不裁剪任何非终态条目）。
   * 返回本次实际裁剪的条数。
   */
  pruneExpiredTerminalEntries(nowMs = Date.now()) {
    const entries = this.data?.entries;
    if (!entries || typeof entries !== 'object') {
      return 0;
    }
    const safeNow = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
    let pruned = 0;
    const remainingTerminals = [];

    for (const [tid, entry] of Object.entries(entries)) {
      if (!entry || !TERMINAL_STATUSES.has(entry.status)) {
        continue;
      }
      const updatedMs = Date.parse(entry.updated_at || '');
      const hasValidTs = Number.isFinite(updatedMs);
      if (this.terminalRetentionMs > 0 && (!hasValidTs || safeNow - updatedMs > this.terminalRetentionMs)) {
        delete entries[tid];
        pruned += 1;
        continue;
      }
      remainingTerminals.push({ tid, updatedMs: hasValidTs ? updatedMs : -Infinity });
    }

    if (remainingTerminals.length > this.maxTerminalEntries) {
      remainingTerminals.sort((a, b) => a.updatedMs - b.updatedMs);
      const excess = remainingTerminals.length - this.maxTerminalEntries;
      for (let i = 0; i < excess; i += 1) {
        delete entries[remainingTerminals[i].tid];
        pruned += 1;
      }
    }

    this._lastPrunedAtMs = safeNow;
    return pruned;
  }

  _maybeLazyPrune(nowMs = Date.now()) {
    const entries = this.data?.entries;
    if (!entries || typeof entries !== 'object') return 0;
    let terminalCount = 0;
    for (const entry of Object.values(entries)) {
      if (entry && TERMINAL_STATUSES.has(entry.status)) {
        terminalCount += 1;
      }
    }
    if (terminalCount === 0) return 0;
    const dueByInterval = this._lastPrunedAtMs === 0 || (nowMs - this._lastPrunedAtMs) >= this.pruneIntervalMs;
    const dueByCap = terminalCount > this.maxTerminalEntries;
    if (!dueByInterval && !dueByCap) return 0;
    return this.pruneExpiredTerminalEntries(nowMs);
  }

  /**
   * 清理同目录中遗留的本账本过期临时文件（绝不触碰主文件或其他无关文件）。
   */
  _cleanupStaleTempFiles() {
    const dir = path.dirname(this.ledgerPath);
    const tmpPrefix = `${path.basename(this.ledgerPath)}.tmp.`;
    let names;
    try {
      names = fs.readdirSync(dir);
    } catch {
      return;
    }
    for (const name of names) {
      if (!name.startsWith(tmpPrefix)) continue;
      const fullPath = path.join(dir, name);
      try {
        const st = fs.lstatSync(fullPath);
        if (st.isFile()) {
          fs.rmSync(fullPath, { force: true });
        }
      } catch {
        // 忽略并发占用或已消失的临时文件，绝不破坏主文件
      }
    }
  }

  /**
   * 加载持久化账本；文件不存在时初始化空结构，并自动清理过期 .tmp.* 残留。
   */
  load() {
    this._cleanupStaleTempFiles();

    if (!fs.existsSync(this.ledgerPath)) {
      this.data = createEmptyLedger();
      return structuredClone(this.data);
    }

    const raw = fs.readFileSync(this.ledgerPath, 'utf8');
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      throw makeCodedError(`账本 JSON 解析失败：${err.message}`, 'LEDGER_CORRUPTED');
    }

    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw makeCodedError('账本根节点必须为 JSON 对象', 'LEDGER_CORRUPTED');
    }

    const rawEntries = parsed.entries && typeof parsed.entries === 'object' && !Array.isArray(parsed.entries)
      ? parsed.entries
      : {};

    const normalizedEntries = {};
    for (const [key, entry] of Object.entries(rawEntries)) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
      const tid = String(entry.task_id || key).trim();
      if (!tid) continue;
      const messages = entry.messages && typeof entry.messages === 'object' && !Array.isArray(entry.messages)
        ? entry.messages
        : {};
      const statusStr = String(entry.status || PROGRESS_PHASES.DISPATCHING);
      const rawUpdatedAt = typeof entry.updated_at === 'string' ? entry.updated_at : '';
      const validUpdatedAt = rawUpdatedAt && Number.isFinite(Date.parse(rawUpdatedAt));
      normalizedEntries[tid] = {
        task_id: tid,
        lease_generation: Number.isInteger(Number(entry.lease_generation)) ? Number(entry.lease_generation) : 0,
        slot_id: entry.slot_id ?? null,
        slot_fence_gen: entry.slot_fence_gen ?? null,
        status: statusStr,
        chat_url: normalizeChatUrl(entry.chat_url),
        auto_approval_count: Number.isInteger(Number(entry.auto_approval_count)) && Number(entry.auto_approval_count) >= 0
          ? Number(entry.auto_approval_count)
          : 0,
        messages,
        // 终态条目若缺失/非法时间戳，绝不续命为 nowIso()（留空由 pruneExpiredTerminalEntries 清理）；非终态保底给 nowIso()
        updated_at: validUpdatedAt ? rawUpdatedAt : (TERMINAL_STATUSES.has(statusStr) ? '' : nowIso()),
      };
    }

    const rawQuotas = parsed.slot_quotas && typeof parsed.slot_quotas === 'object' && !Array.isArray(parsed.slot_quotas)
      ? parsed.slot_quotas
      : {};
    const normalizedQuotas = {};
    for (const [slotId, rawQuota] of Object.entries(rawQuotas)) {
      const sid = String(slotId ?? '').trim();
      if (!sid) continue;
      const clean = sanitizeQuotaObservation(rawQuota);
      if (clean) {
        normalizedQuotas[sid] = clean;
      }
    }

    this.data = {
      schema_version: LEDGER_SCHEMA_VERSION,
      updated_at: typeof parsed.updated_at === 'string' ? parsed.updated_at : nowIso(),
      entries: normalizedEntries,
      slot_quotas: normalizedQuotas,
    };

    // 仅在内存执行启动期惰性裁剪，不在只读 load() 阶段主动覆盖写盘（防与常驻写端竞争）
    this.pruneExpiredTerminalEntries(Date.now());

    return structuredClone(this.data);
  }

  /**
   * 通过同目录临时文件 + fsync + 原子重命名安全落盘（落盘前按间隔/封顶惰性裁剪超期终态条目）。
   */
  save() {
    this._maybeLazyPrune(Date.now());
    const dir = path.dirname(this.ledgerPath);
    fs.mkdirSync(dir, { recursive: true });

    this.data.schema_version = LEDGER_SCHEMA_VERSION;
    this.data.updated_at = nowIso();

    const suffix = `${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}`;
    const tmpPath = `${this.ledgerPath}.tmp.${suffix}`;
    const payload = `${JSON.stringify(this.data, null, 2)}\n`;

    let fd = null;
    try {
      fd = fs.openSync(tmpPath, 'w', 0o600);
      const buf = Buffer.from(payload, 'utf8');
      let written = 0;
      while (written < buf.length) {
        written += fs.writeSync(fd, buf, written, buf.length - written);
      }
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = null;

      renameWithRetrySync(tmpPath, this.ledgerPath);
    } catch (err) {
      if (fd !== null) {
        try {
          fs.closeSync(fd);
        } catch {
          // 忽略关闭失败
        }
      }
      try {
        fs.rmSync(tmpPath, { force: true });
      } catch {
        // 忽略清理失败
      }
      throw err;
    }
  }

  getTask(taskId) {
    const tid = normalizeTaskId(taskId);
    const entry = this.data.entries[tid];
    return entry ? structuredClone(entry) : null;
  }

  /**
   * 判断指定任务在本地账本中是否已落入终态（completed / failed / released / cancelled / expired）。
   */
  isTerminal(taskId) {
    if (!taskId || !String(taskId).trim()) return false;
    const tid = String(taskId).trim();
    if (!Object.prototype.hasOwnProperty.call(this.data.entries, tid)) return false;
    const entry = this.data.entries[tid];
    return Boolean(entry && TERMINAL_STATUSES.has(entry.status));
  }

  /**
   * 读取指定槽位持久化的纯数值用量观测快照（严格脱敏 6 字段，无则返回 null）。
   */
  getSlotQuota(slotId) {
    const sid = String(slotId ?? '').trim();
    if (!sid) return null;
    const item = this.data.slot_quotas?.[sid];
    return item ? structuredClone(item) : null;
  }

  /**
   * 原子持久化指定槽位的纯数值用量观测快照（经白名单净化，绝不落盘自由文本）。
   */
  setSlotQuota(slotId, observation) {
    const sid = String(slotId ?? '').trim();
    if (!sid) {
      throw new Error('slotId 不能为空');
    }
    const clean = sanitizeQuotaObservation(observation);
    if (!clean) {
      throw new Error('quota_observation 非法，拒绝落盘');
    }
    if (!this.data.slot_quotas || typeof this.data.slot_quotas !== 'object') {
      this.data.slot_quotas = {};
    }
    // 严格按 observed_at 单调更新（同时间戳幂等，迟到旧观测不覆盖较新观测，绝不脑补归零）
    const existing = sanitizeQuotaObservation(this.data.slot_quotas[sid]);
    if (existing && clean.observed_at < existing.observed_at) {
      return structuredClone(existing);
    }
    this.data.slot_quotas[sid] = clean;
    this.save();
    return structuredClone(clean);
  }

  getAllSlotQuotas() {
    const map = {};
    for (const [sid, item] of Object.entries(this.data.slot_quotas || {})) {
      const clean = sanitizeQuotaObservation(item);
      if (clean) map[sid] = clean;
    }
    return map;
  }

  getChatUrl(taskId) {
    const tid = normalizeTaskId(taskId);
    const entry = this.data.entries[tid];
    return entry ? (entry.chat_url ?? null) : null;
  }

  /**
   * 读取指定任务已执行的沙箱「运行命令」自动放行累计次数（仅存本机账本防重启绕过上限）。
   */
  getAutoApprovalCount(taskId) {
    const tid = normalizeTaskId(taskId);
    const entry = this.data.entries[tid];
    if (!entry) return 0;
    const n = Number(entry.auto_approval_count ?? 0);
    return Number.isInteger(n) && n >= 0 ? n : 0;
  }

  /**
   * 原子递增指定任务的沙箱「运行命令」自动放行次数。
   */
  incrementAutoApprovalCount(taskId) {
    const tid = normalizeTaskId(taskId);
    const now = nowIso();
    let entry = this.data.entries[tid];
    if (!entry) {
      entry = {
        task_id: tid,
        lease_generation: 0,
        slot_id: null,
        slot_fence_gen: null,
        status: PROGRESS_PHASES.DISPATCHING,
        chat_url: null,
        auto_approval_count: 1,
        messages: {},
        updated_at: now,
      };
      this.data.entries[tid] = entry;
    } else {
      entry.auto_approval_count = this.getAutoApprovalCount(tid) + 1;
      entry.updated_at = now;
    }
    this.save();
    return entry.auto_approval_count;
  }

  setChatUrl(taskId, chatUrl) {
    const tid = normalizeTaskId(taskId);
    const normalizedUrl = normalizeChatUrl(chatUrl);
    const now = nowIso();
    let entry = this.data.entries[tid];
    if (!entry) {
      entry = {
        task_id: tid,
        lease_generation: 0,
        slot_id: null,
        slot_fence_gen: null,
        status: PROGRESS_PHASES.DISPATCHING,
        chat_url: normalizedUrl,
        messages: {},
        updated_at: now,
      };
      this.data.entries[tid] = entry;
    } else {
      entry.chat_url = normalizedUrl;
      entry.updated_at = now;
    }
    this.save();
    return structuredClone(entry);
  }

  purgeChatUrl(taskId) {
    const tid = normalizeTaskId(taskId);
    const entry = this.data.entries[tid];
    if (!entry) {
      return false;
    }
    entry.chat_url = null;
    entry.updated_at = nowIso();
    this.save();
    return true;
  }

  /**
   * 点击发送前预写发送意图，并严格守住代次单调与已授权记录不可覆写红线。
   */
  recordIntent({
    taskId,
    leaseGeneration,
    slotId = null,
    slotFenceGen = null,
    messageSeq = 0,
    opId = null,
    actionKind = null,
  }) {
    const tid = normalizeTaskId(taskId);
    const gen = normalizeLeaseGeneration(leaseGeneration);
    const seq = normalizeMessageSeq(messageSeq);
    const seqKey = String(seq);
    const now = nowIso();

    let entry = this.data.entries[tid];
    if (entry) {
      if (gen < entry.lease_generation) {
        throw makeCodedError(
          `拒绝写入迟到旧代意图：task=${tid}, incoming_gen=${gen}, current_gen=${entry.lease_generation}`,
          'STALE_LEASE_GENERATION',
        );
      }

      if (gen > entry.lease_generation) {
        // 新代次接管：保留原 chat_url，重置本代消息映射以避免旧代消息串入新代对账
        entry.lease_generation = gen;
        entry.slot_id = slotId ?? entry.slot_id ?? null;
        entry.slot_fence_gen = slotFenceGen ?? entry.slot_fence_gen ?? null;
        if (!this.hasOtherPermittedMessages(tid, gen, seq)) {
        entry.status = PROGRESS_PHASES.DISPATCHING;
      }
        entry.messages = {};
      } else {
        if (slotId !== undefined && slotId !== null) {
          entry.slot_id = slotId;
        }
        if (slotFenceGen !== undefined && slotFenceGen !== null) {
          entry.slot_fence_gen = slotFenceGen;
        }
      }
    } else {
      entry = {
        task_id: tid,
        lease_generation: gen,
        slot_id: slotId ?? null,
        slot_fence_gen: slotFenceGen ?? null,
        status: PROGRESS_PHASES.DISPATCHING,
        chat_url: null,
        messages: {},
        updated_at: now,
      };
      this.data.entries[tid] = entry;
    }

    const existingMsg = entry.messages[seqKey];
    if (existingMsg) {
      const alreadyPermitted = Boolean(existingMsg.begin_send_permitted_at);
      const alreadySent = Boolean(existingMsg.prompt_sent_at);

      if (alreadyPermitted || alreadySent) {
        // 绝不清空或覆写已存在的 begin_send_permitted_at 与 prompt_sent_at
        if (!existingMsg.op_id && opId) {
          existingMsg.op_id = opId;
        }
        if (!existingMsg.action_kind && actionKind) {
          existingMsg.action_kind = actionKind;
        }
      } else {
        existingMsg.op_id = opId ?? existingMsg.op_id ?? null;
        existingMsg.action_kind = actionKind ?? existingMsg.action_kind ?? null;
        existingMsg.intent_recorded_at = existingMsg.intent_recorded_at || now;
        existingMsg.phase = PROGRESS_PHASES.DISPATCHING;
        existingMsg.error_code = null;
        if (!TERMINAL_STATUSES.has(entry.status)) {
          if (!this.hasOtherPermittedMessages(tid, gen, seq)) {
        entry.status = PROGRESS_PHASES.DISPATCHING;
      }
        }
      }
    } else {
      entry.messages[seqKey] = {
        message_seq: seq,
        op_id: opId ?? null,
        action_kind: actionKind ?? null,
        intent_recorded_at: now,
        begin_send_permitted_at: null,
        prompt_sent_at: null,
        phase: PROGRESS_PHASES.DISPATCHING,
        error_code: null,
      };
      if (!this.hasOtherPermittedMessages(tid, gen, seq)) {
        entry.status = PROGRESS_PHASES.DISPATCHING;
      }
    }

    entry.updated_at = now;
    this.save();
    return structuredClone(entry);
  }

  /**
   * 核对代次后幂等写入 begin_send_permitted_at，已写入则保持原时间戳不变。
   */
  markBeginSendPermitted({ taskId, leaseGeneration, messageSeq = 0, opId = null }) {
    const tid = normalizeTaskId(taskId);
    const gen = normalizeLeaseGeneration(leaseGeneration);
    const seq = normalizeMessageSeq(messageSeq);
    const seqKey = String(seq);

    const entry = this.data.entries[tid];
    if (!entry) {
      throw makeCodedError(`账本中不存在任务 ${tid}，无法写入 begin_send 许可`, 'TASK_NOT_FOUND');
    }
    if (gen !== entry.lease_generation) {
      throw makeCodedError(
        `代次不匹配，拒绝写入 begin_send 许可：task=${tid}, incoming_gen=${gen}, current_gen=${entry.lease_generation}`,
        'STALE_LEASE_GENERATION',
      );
    }

    const now = nowIso();
    let msg = entry.messages[seqKey];
    if (!msg) {
      msg = {
        message_seq: seq,
        op_id: opId ?? null,
        action_kind: null,
        intent_recorded_at: now,
        begin_send_permitted_at: now,
        prompt_sent_at: null,
        phase: PROGRESS_PHASES.DISPATCHING,
        error_code: null,
      };
      entry.messages[seqKey] = msg;
    } else {
      if (!msg.begin_send_permitted_at) {
        msg.begin_send_permitted_at = now;
      }
      if (!msg.op_id && opId) {
        msg.op_id = opId;
      }
    }

    entry.updated_at = now;
    this.save();
    return structuredClone(entry);
  }

  /**
   * 标记消息已送出网页端，持久化 prompt_sent_at 与可选的新 chat_url。
   */
  markPromptSent({ taskId, leaseGeneration, messageSeq = 0, chatUrl = null }) {
    const tid = normalizeTaskId(taskId);
    const gen = normalizeLeaseGeneration(leaseGeneration);
    const seq = normalizeMessageSeq(messageSeq);
    const seqKey = String(seq);

    const entry = this.data.entries[tid];
    if (!entry) {
      throw makeCodedError(`账本中不存在任务 ${tid}，无法标记 prompt_sent`, 'TASK_NOT_FOUND');
    }
    if (gen !== entry.lease_generation) {
      throw makeCodedError(
        `代次不匹配，拒绝标记 prompt_sent：task=${tid}, incoming_gen=${gen}, current_gen=${entry.lease_generation}`,
        'STALE_LEASE_GENERATION',
      );
    }

    const now = nowIso();
    let msg = entry.messages[seqKey];
    if (!msg) {
      msg = {
        message_seq: seq,
        op_id: null,
        action_kind: null,
        intent_recorded_at: now,
        begin_send_permitted_at: null,
        prompt_sent_at: now,
        phase: PROGRESS_PHASES.PROMPT_SENT_UNCONFIRMED,
        error_code: null,
      };
      entry.messages[seqKey] = msg;
    } else {
      if (!msg.prompt_sent_at) {
        msg.prompt_sent_at = now;
      }
      msg.phase = PROGRESS_PHASES.PROMPT_SENT_UNCONFIRMED;
      msg.error_code = null;
    }

    entry.status = PROGRESS_PHASES.PROMPT_SENT_UNCONFIRMED;
    const normalizedUrl = normalizeChatUrl(chatUrl);
    if (normalizedUrl) {
      entry.chat_url = normalizedUrl;
    }
    entry.updated_at = now;
    this.save();
    return structuredClone(entry);
  }

  /**
   * 更新消息与任务阶段；迟到旧代或不匹配代次直接忽略并返回 false，防止污染新代。
   */
  markPhase({ taskId, leaseGeneration, messageSeq, phase, errorCode = null }) {
    const tid = normalizeTaskId(taskId);
    const entry = this.data.entries[tid];
    if (!entry) {
      return false;
    }
    if (leaseGeneration !== undefined && leaseGeneration !== null) {
      const gen = normalizeLeaseGeneration(leaseGeneration);
      if (gen !== entry.lease_generation) {
        return false;
      }
    }

    const normalizedPhase = String(phase || '').trim();
    if (!normalizedPhase) {
      throw new Error('phase 不能为空');
    }

    const now = nowIso();
    if (messageSeq !== undefined && messageSeq !== null) {
      const seq = normalizeMessageSeq(messageSeq);
      const seqKey = String(seq);
      const msg = entry.messages[seqKey];
      if (msg) {
        msg.phase = normalizedPhase;
        msg.error_code = errorCode ?? null;
      } else {
        entry.messages[seqKey] = {
          message_seq: seq,
          op_id: null,
          action_kind: null,
          intent_recorded_at: now,
          begin_send_permitted_at: null,
          prompt_sent_at: null,
          phase: normalizedPhase,
          error_code: errorCode ?? null,
        };
      }
    }

    // 若当前消息未获放行且失败，而任务存在更早已放行的活跃消息，绝不覆写任务顶层状态
    const targetMsg = messageSeq !== undefined && messageSeq !== null
      ? entry.messages[String(normalizeMessageSeq(messageSeq))]
      : null;
    const preserveParentStatus = Boolean(
      targetMsg &&
      !targetMsg.begin_send_permitted_at &&
      normalizedPhase === PROGRESS_PHASES.DISPATCH_FAILED &&
      this.hasOtherPermittedMessages(tid, entry.lease_generation, targetMsg.message_seq),
    );
    if (!preserveParentStatus) {
      entry.status = normalizedPhase;
    }
    entry.updated_at = now;
    this.save();
    return true;
  }

  /**
   * 判断任务在当前代次下是否仍存在除 excludeMessageSeq 外已获 begin_send 放行的其他消息。
   */
  hasOtherPermittedMessages(taskId, leaseGeneration, excludeMessageSeq = null) {
    const tid = normalizeTaskId(taskId);
    const entry = this.data.entries[tid];
    if (!entry || Number(entry.lease_generation) !== Number(leaseGeneration)) {
      return false;
    }
    for (const msg of Object.values(entry.messages || {})) {
      if (excludeMessageSeq !== null && Number(msg.message_seq) === Number(excludeMessageSeq)) {
        continue;
      }
      if (msg.begin_send_permitted_at && msg.phase !== PROGRESS_PHASES.RECONCILE_CONFIRMED_FAILED) {
        return true;
      }
    }
    return false;
  }

  /**
   * 将任务置为终态，同时保留 chat_url 以支持后续同一 task_id 的 follow_up 续聊。
   */
  markTerminal({ taskId, leaseGeneration, terminalStatus }) {
    const tid = normalizeTaskId(taskId);
    const status = String(terminalStatus || '').trim();
    if (!TERMINAL_STATUSES.has(status)) {
      throw new Error(`非法终态 status：${terminalStatus}`);
    }

    const entry = this.data.entries[tid];
    if (!entry) {
      return false;
    }
    if (leaseGeneration !== undefined && leaseGeneration !== null) {
      const gen = normalizeLeaseGeneration(leaseGeneration);
      if (gen !== entry.lease_generation) {
        return false;
      }
    }

    entry.status = status;
    entry.updated_at = nowIso();
    this.save();
    return true;
  }

  /**
   * 判断同消息操作是否已越过不可回退发送边界或已完成处理，用于幂等去重。
   */
  hasOpProcessed({ taskId, leaseGeneration, messageSeq = 0, opId = null }) {
    const tid = normalizeTaskId(taskId);
    const entry = this.data.entries[tid];
    if (!entry) {
      return false;
    }
    if (leaseGeneration !== undefined && leaseGeneration !== null) {
      const gen = normalizeLeaseGeneration(leaseGeneration);
      if (gen !== entry.lease_generation) {
        return false;
      }
    }

    const seq = normalizeMessageSeq(messageSeq);
    const msg = entry.messages[String(seq)];
    if (!msg) {
      return false;
    }
    if (opId !== undefined && opId !== null && msg.op_id !== opId) {
      return false;
    }

    return Boolean(
      msg.begin_send_permitted_at ||
      msg.prompt_sent_at ||
      TERMINAL_STATUSES.has(entry.status) ||
      msg.phase === PROGRESS_PHASES.RECONCILE_CONFIRMED_FAILED ||
      msg.phase === PROGRESS_PHASES.RECONCILE_UNKNOWN,
    );
  }

  /**
   * 返回全部非终态任务条目副本数组。
   */
  listNonTerminalEntries() {
    const result = [];
    for (const entry of Object.values(this.data.entries)) {
      if (!TERMINAL_STATUSES.has(entry.status)) {
        result.push(structuredClone(entry));
      }
    }
    return result;
  }

  /**
   * 基于非终态条目构建严格脱敏的 reconcile_query 批量查询数组。
   * 仅允许输出固定白名单字段，绝不包含 chat_url 或任何本机路径。
   */
  buildReconcileItems() {
    const nonTerminal = this.listNonTerminalEntries();
    const items = [];

    for (const entry of nonTerminal) {
      const hasLocalChatUrl = Boolean(normalizeChatUrl(entry.chat_url));
      const messages = Object.values(entry.messages || {}).sort(
        (a, b) => Number(a.message_seq ?? 0) - Number(b.message_seq ?? 0),
      );

      if (messages.length === 0) {
        items.push({
          task_id: entry.task_id,
          lease_generation: entry.lease_generation,
          slot_id: entry.slot_id,
          message_seq: 0,
          op_id: null,
          send_permitted: false,
          has_local_chat_url: hasLocalChatUrl,
          phase: entry.status,
        });
        continue;
      }

      // 过滤已明确失败且未获 begin_send 放行的单条续聊，防止多轮重启对账误杀已在途首轮任务
      const actionable = messages.filter((m) => !(
        !m.begin_send_permitted_at &&
        (m.phase === PROGRESS_PHASES.DISPATCH_FAILED || m.phase === PROGRESS_PHASES.RECONCILE_CONFIRMED_FAILED)
      ));
      const targets = actionable.length > 0 ? actionable : [messages[messages.length - 1]];

      for (const msg of targets) {
        items.push({
          task_id: entry.task_id,
          lease_generation: entry.lease_generation,
          slot_id: entry.slot_id,
          message_seq: Number(msg.message_seq ?? 0),
          op_id: msg.op_id ?? null,
          send_permitted: Boolean(msg.begin_send_permitted_at),
          has_local_chat_url: hasLocalChatUrl,
          phase: msg.phase || entry.status,
        });
      }
    }

    return items;
  }
}
