/**
 * SuperSwarm MCP 控制面 Runner 主动出站协议客户端（/runner/v1/*）。
 * 严格对齐 docs/PROTOCOL_CONTRACT_V02.md 第 4.2 节全部 7 个出站接口，
 * 并在发送前执行隐私不离机断言（严禁任何 chat_url、profileDir 或账号邮箱出站）。
 */

import path from 'node:path';
import { PROTOCOL_VERSION } from '../constants.mjs';
import { assertQuotaObservationContract } from '../browser/quota-parser.mjs';
import { LogicalIngressHttpClient } from './ipv4-client.mjs';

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
    browserActivePages,
    slots,
    activeLeases,
  }) {
    return this.postJson('/runner/v1/heartbeat', {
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
    });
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
   */
  async beginSend({
    sessionGen,
    taskId,
    leaseGeneration,
    messageSeq,
    slotId,
    slotFenceGen,
    opId,
  }) {
    return this.postJson(
      '/runner/v1/begin_send',
      {
        runner_id: this.config.runnerId,
        session_gen: sessionGen,
        task_id: taskId,
        lease_generation: leaseGeneration,
        message_seq: messageSeq,
        slot_id: slotId,
        slot_fence_gen: slotFenceGen,
        op_id: opId,
      },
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
