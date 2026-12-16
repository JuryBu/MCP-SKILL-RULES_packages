/**
 * SuperSwarm MCP 控制面 Runner 主动出站协议客户端（/runner/v1/*）。
 * 严格对齐 docs/PROTOCOL_CONTRACT_V02.md 第 4.2 节全部 7 个出站接口，
 * 并在发送前执行隐私不离机断言（严禁任何 chat_url、profileDir 或账号邮箱出站）。
 */

import path from 'node:path';
import {
  ADMIT_REASONS,
  GEMINI_MODELS,
  GEMINI_MODES,
  PROTOCOL_VERSION,
} from '../constants.mjs';
import { assertQuotaObservationContract } from '../browser/quota-parser.mjs';
import { LogicalIngressHttpClient } from './ipv4-client.mjs';

const ALLOWED_ADMIT_REASONS = new Set(Object.values(ADMIT_REASONS));
const ALLOWED_OBSERVED_MODELS = new Set(Object.values(GEMINI_MODELS));
const ALLOWED_OBSERVED_MODES = new Set(Object.values(GEMINI_MODES));
const ALLOWED_OBSERVED_RUNTIME_KEYS = new Set(['model', 'mode']);

/**
 * 严格校验心跳顶层 admit_reason 枚举白名单（零自由文本）。
 */
export function assertAdmitReasonContract(val, currentPath = '$.admit_reason') {
  if (typeof val !== 'string' || !ALLOWED_ADMIT_REASONS.has(val)) {
    throw new Error(`协议契约拦截：字段 ${currentPath} 必须为合法 admit_reason 枚举，收到：${String(val)}`);
  }
}

/**
 * 严格校验 observed_runtime 2 键白名单契约（仅限 3 模型 + 2 模式，严禁自由文本与多余键）。
 */
export function assertObservedRuntimeContract(val, currentPath = '$.observed_runtime') {
  if (!val || typeof val !== 'object' || Array.isArray(val)) {
    throw new Error(`协议契约拦截：字段 ${currentPath} 必须为纯对象`);
  }
  const keys = Object.keys(val);
  for (const key of keys) {
    if (!ALLOWED_OBSERVED_RUNTIME_KEYS.has(key)) {
      throw new Error(`协议契约拦截：字段 ${currentPath}.${key} 属于未授权字段`);
    }
  }
  if (typeof val.model !== 'string' || !ALLOWED_OBSERVED_MODELS.has(val.model)) {
    throw new Error(`协议契约拦截：字段 ${currentPath}.model 必须为白名单模型枚举，收到：${String(val.model)}`);
  }
  if (typeof val.mode !== 'string' || !ALLOWED_OBSERVED_MODES.has(val.mode)) {
    throw new Error(`协议契约拦截：字段 ${currentPath}.mode 必须为白名单模式枚举，收到：${String(val.mode)}`);
  }
}

const FORBIDDEN_OUTBOUND_KEYS = new Set([
  'chat_url',
  'chatUrl',
  'profile_dir',
  'profileDir',
  'user_data_dir',
  'userDataDir',
  'cookie',
  'cookies',
  'email',
]);

/**
 * 出站载荷隐私护栏：递归检查载荷中不含严禁外传的本地敏感键。
 */
export function assertOutboundPrivacy(payload, currentPath = '$') {
  if (!payload || typeof payload !== 'object') return;
  if (Array.isArray(payload)) {
    for (let i = 0; i < payload.length; i += 1) {
      assertOutboundPrivacy(payload[i], `${currentPath}[${i}]`);
    }
    return;
  }
  for (const [key, val] of Object.entries(payload)) {
    if (FORBIDDEN_OUTBOUND_KEYS.has(key)) {
      throw new Error(`隐私不离机拦截：禁止将敏感字段 ${currentPath}.${key} 发送至远程网关`);
    }
    if (key === 'quota_observation' && val !== null && val !== undefined) {
      assertQuotaObservationContract(val, `${currentPath}.${key}`);
    }
    if (key === 'admit_reason' && val !== null && val !== undefined) {
      assertAdmitReasonContract(val, `${currentPath}.${key}`);
    }
    if (key === 'observed_runtime' && val !== null && val !== undefined) {
      assertObservedRuntimeContract(val, `${currentPath}.${key}`);
    }
    if (typeof val === 'string') {
      if (/https?:\/\/gemini\.google\.com\/(?:u\/\d+\/)?app\/[A-Za-z0-9_-]{6,}/i.test(val)) {
        throw new Error(`隐私不离机拦截：字段 ${currentPath}.${key} 包含本机专属会话网址`);
      }
      if (/[A-Za-z]:[/\\]Users[/\\][A-Za-z0-9._-]+/i.test(val) || /\/(?:home|Users)\/[A-Za-z0-9._-]+\//.test(val) || /^file:\/\//i.test(val)) {
        throw new Error(`隐私不离机拦截：字段 ${currentPath}.${key} 包含本机私有路径`);
      }
      if (/\b[A-Za-z0-9._%+-]+@(?!example\.com\b|google\.com\b)[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/.test(val)) {
        throw new Error(`隐私不离机拦截：字段 ${currentPath}.${key} 包含邮箱地址`);
      }
    }
    assertOutboundPrivacy(val, `${currentPath}.${key}`);
  }
}

export class GatewayHttpError extends Error {
  constructor(message, { statusCode, path: routePath, payload } = {}) {
    super(message);
    this.name = 'GatewayHttpError';
    this.statusCode = statusCode;
    this.routePath = routePath;
    this.payload = payload;
  }
}

export class GatewayClient {
  constructor({ config, httpClient = null }) {
    this.config = config;
    this.http = httpClient || new LogicalIngressHttpClient({
      ingressUrls: config.logicalIngressUrls,
      proxyUrl: config.proxyUrl,
      preferIpv4: config.preferIpv4,
      defaultTimeoutMs: config.httpRequestTimeoutMs,
    });
  }

  destroy() {
    this.http.destroy();
  }

  buildAuthHeaders(extra = {}) {
    const headers = {
      'X-Runner-Id': this.config.runnerId,
      ...extra,
    };
    if (this.config.runnerToken) {
      headers.Authorization = `Bearer ${this.config.runnerToken}`;
    }
    return headers;
  }

  async postJson(routePath, payload, { timeoutMs, signal, failoverOnError = true } = {}) {
    assertOutboundPrivacy(payload);
    const res = await this.http.requestJson(routePath, {
      method: 'POST',
      headers: this.buildAuthHeaders(),
      body: payload,
      timeoutMs: timeoutMs ?? this.config.httpRequestTimeoutMs,
      signal,
      failoverOnError,
    });
    if (res.statusCode < 200 || res.statusCode >= 300) {
      throw new GatewayHttpError(
        `网关接口 ${routePath} 返回异常 HTTP ${res.statusCode}`,
        { statusCode: res.statusCode, path: routePath, payload: res.json || res.text },
      );
    }
    return res.json ?? {};
  }

  /**
   * 1. POST /runner/v1/register
   */
  async register({ bootInstanceId, capabilities, slots }) {
    return this.postJson('/runner/v1/register', {
      runner_id: this.config.runnerId,
      machine_role: this.config.machineRole,
      protocol_version: PROTOCOL_VERSION,
      boot_instance_id: bootInstanceId,
      max_browser_pages: this.config.maxBrowserPages,
      capabilities,
      slots,
    });
  }

  /**
   * 2. POST /runner/v1/heartbeat
   */
  async heartbeat({
    sessionGen,
    heartbeatSeq,
    availRamMb,
    memLoadPct,
    admitNewDispatch,
    admitReason = null,
    browserActivePages,
    slots,
    activeLeases,
  }) {
    const payload = {
      runner_id: this.config.runnerId,
      session_gen: sessionGen,
      heartbeat_seq: heartbeatSeq,
      avail_ram_mb: availRamMb,
      mem_load_pct: memLoadPct,
      admit_new_dispatch: Boolean(admitNewDispatch),
      counters: {
        browser_active_pages: browserActivePages,
      },
      slots,
      active_leases: activeLeases,
    };
    if (admitReason !== null && admitReason !== undefined) {
      payload.admit_reason = admitReason;
    }
    return this.postJson('/runner/v1/heartbeat', payload);
  }

  /**
   * 3. POST /runner/v1/pull_lease（长轮询 <= 25s，按 request_id 幂等去重）
   */
  async pullLease({ sessionGen, requestId, availableSlotIds, waitMs, signal }) {
    const boundedWaitMs = Math.min(Math.max(Number(waitMs ?? this.config.pullLeaseTimeoutMs), 500), 25000);
    return this.postJson(
      '/runner/v1/pull_lease',
      {
        runner_id: this.config.runnerId,
        session_gen: sessionGen,
        request_id: requestId,
        available_slot_ids: availableSlotIds,
        wait_ms: boundedWaitMs,
      },
      {
        timeoutMs: boundedWaitMs + 5000,
        signal,
      },
    );
  }

  /**
   * 4. GET /runner/v1/tasks/{task_id}/attachments/{file_id}
   * 携带认证头、X-Runner-Id 与 X-Lease-Generation 流式下载并强制校验 SHA-256。
   * 严防 file_id / taskId / rel_path 路径穿越。
   */
  async downloadAttachment({ taskId, leaseGeneration, attachment, destDir, signal }) {
    const rawFileId = String(attachment.file_id || '').trim();
    if (!/^[a-zA-Z0-9._-]{1,128}$/.test(rawFileId) || rawFileId === '.' || rawFileId === '..') {
      throw new Error(`附件 file_id 非法（拒绝路径穿越风险）：${rawFileId}`);
    }
    const rawTaskId = String(taskId || '').trim();
    if (!/^[a-zA-Z0-9._-]{1,128}$/.test(rawTaskId) || rawTaskId === '.' || rawTaskId === '..') {
      throw new Error(`任务 task_id 非法（拒绝路径穿越风险）：${rawTaskId}`);
    }
    if (!attachment.sha256 || !/^[0-9a-f]{64}$/i.test(String(attachment.sha256))) {
      const err = new Error(`附件 ${rawFileId} 缺少合法 64 位 SHA-256，拒绝下载`);
      err.code = 'ATTACHMENT_CHECKSUM_MISMATCH';
      throw err;
    }
    const fileId = encodeURIComponent(rawFileId);
    const defaultRoute = `/runner/v1/tasks/${encodeURIComponent(rawTaskId)}/attachments/${fileId}`;
    const routePath = attachment.download_path ? String(attachment.download_path) : defaultRoute;
    if (!/^\/runner\/v1\/tasks\/[^/]+\/attachments\/[^/]+$/.test(routePath)) {
      throw new Error(`附件 download_path 超出允许路由前缀，已拒绝：${routePath}`);
    }
    const safeBaseName = path.basename(String(attachment.rel_path || rawFileId)).replace(/[<>:"/\\|?*]/g, '_');
    const resolvedDir = path.resolve(destDir);
    const destPath = path.resolve(resolvedDir, `${rawFileId}_${safeBaseName}`);
    if (!destPath.startsWith(resolvedDir + path.sep)) {
      throw new Error('附件目标落盘路径越界，已拒绝写入');
    }
    return this.http.downloadStreamToFile(routePath, {
      destPath,
      expectedSha256: attachment.sha256,
      headers: this.buildAuthHeaders({
        'X-Lease-Generation': String(leaseGeneration),
      }),
      signal,
    });
  }

  /**
   * 5. POST /runner/v1/begin_send（点击发送按钮前一瞬的两阶段持久防双投门控）
   * 严禁跨入口自动 failover 重发（failoverOnError: false），防止入口 1 落盘后断流引发跨入口隐蔽双投。
   * 同步主路径携带 DOM 二次核验后的严格 2 键 observed_runtime，避免极速模型先认领交卷导致未核实。
   */
  async beginSend({
    sessionGen,
    taskId,
    leaseGeneration,
    messageSeq,
    slotId,
    slotFenceGen,
    opId,
    observedRuntime = null,
  }) {
    const payload = {
      runner_id: this.config.runnerId,
      session_gen: sessionGen,
      task_id: taskId,
      lease_generation: leaseGeneration,
      message_seq: messageSeq,
      slot_id: slotId,
      slot_fence_gen: slotFenceGen,
      op_id: opId,
    };
    if (observedRuntime !== null && observedRuntime !== undefined) {
      payload.observed_runtime = observedRuntime;
    }
    return this.postJson(
      '/runner/v1/begin_send',
      payload,
      { failoverOnError: false },
    );
  }

  /**
   * 6. POST /runner/v1/report_progress（完整 6 枚举幂等进度上报）
   */
  async reportProgress({
    sessionGen,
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
    const payload = {
      runner_id: this.config.runnerId,
      session_gen: sessionGen,
      task_id: taskId,
      lease_generation: leaseGeneration,
      message_seq: messageSeq,
      op_id: opId,
      slot_id: slotId,
      phase,
    };
    if (reasonCode !== null && reasonCode !== undefined) payload.reason_code = reasonCode;
    if (retryable !== undefined) payload.retryable = Boolean(retryable);
    if (detail !== null && detail !== undefined) payload.detail = String(detail).slice(0, 500);
    if (pageOpen !== null && pageOpen !== undefined) payload.page_open = Boolean(pageOpen);
    if (observedRuntime !== null && observedRuntime !== undefined) payload.observed_runtime = observedRuntime;
    return this.postJson('/runner/v1/report_progress', payload);
  }

  /**
   * 7. POST /runner/v1/reconcile_query（启动/重连首拍批量送审非终态账本）
   */
  async reconcileQuery({ sessionGen, items }) {
    return this.postJson('/runner/v1/reconcile_query', {
      runner_id: this.config.runnerId,
      session_gen: sessionGen,
      items,
    });
  }
}
