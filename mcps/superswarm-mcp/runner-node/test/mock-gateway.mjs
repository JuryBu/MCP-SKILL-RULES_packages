/**
 * SuperSwarm MCP 控制面本地 Mock 网关（严格对齐 PROTOCOL_CONTRACT_V02.md §4.2）。
 * 用于在无真实公网隧道/真实账号前提下，验证 Runner 的：
 * - register / session_gen / boot_instance_id 回收未发 begin_send 租约；
 * - heartbeat 递增序忽略旧序、drain 排空、release_pages、steer_dispatches；
 * - pull_lease 按 request_id 幂等去重与 slot_fence_gen 防双活排他；
 * - begin_send 持久化门控、重试返 already_permitted 防二次点击、丢回执故障注入；
 * - reconcile_query 权威处置、云端 claim_task / complete_task 模拟与不可变结果冲突；
 * - 流式附件下载（含 X-Lease-Generation 校验与篡改反例注入）；
 * - 全量入站载荷隐私扫描（验证 Runner 绝未外传 chat_url / profileDir / 敏感键）。
 */

import crypto from 'node:crypto';
import http from 'node:http';
import {
  ACTION_KINDS,
  PERMIT_DENY_REASONS,
  RECONCILE_ACTIONS,
} from '../src/constants.mjs';

export class MockGatewayServer {
  constructor({
    expectedToken = 'test-runner-token',
    heartbeatIntervalSec = 15,
    offlineThresholdSec = 60,
    earlyCloseVerified = false,
  } = {}) {
    this.expectedToken = expectedToken;
    this.heartbeatIntervalSec = heartbeatIntervalSec;
    this.offlineThresholdSec = offlineThresholdSec;
    this.earlyCloseVerified = earlyCloseVerified;

    this.server = null;
    this.port = 0;
    this.baseUrl = '';

    // 网关权威状态
    this.runners = new Map(); // runnerId -> { sessionGen, bootInstanceId, lastHeartbeatSeq, lastHeartbeat, drain, role }
    this.slotOwners = new Map(); // slotId -> { runnerId, fenceGen }
    this.tasks = new Map(); // taskId -> taskRecord
    this.queue = []; // 待拉取租约队列（taskId）
    this.pullIdempotency = new Map(); // requestId -> lease
    this.attachments = new Map(); // `${taskId}:${fileId}` -> { buffer, sha256, corruptOnce }
    this.pendingReleases = new Map(); // runnerId -> release[]
    this.pendingSteers = new Map(); // runnerId -> steer[]
    this.pendingApprovalProbes = new Map(); // runnerId -> probe[]
    this.pendingSpeedProbes = new Map(); // runnerId -> speedProbe[]
    this.heartbeatQueuedCount = 0;

    // 审计与故障注入
    this.requests = [];
    this.heartbeatHistory = [];
    this.beginSendRequests = [];
    this.progressReports = [];
    this.approvalReports = [];
    this.sampleReports = [];
    this.nextSampleReportNotAppliedOnce = false;
    this.legacyRejectDiagnosticsV2 = false;
    this.privacyViolations = [];
    this.failNextRequestCount = 0;
    this.dropNextBeginSendResponseOnce = false;
    this.requireSessionRenewOnce = false;
  }

  async start() {
    this.server = http.createServer((req, res) => {
      this.handleHttp(req, res).catch((err) => {
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: err.message }));
      });
    });
    await new Promise((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    const addr = this.server.address();
    this.port = addr.port;
    this.baseUrl = `http://127.0.0.1:${this.port}`;
    return { port: this.port, baseUrl: this.baseUrl };
  }

  async stop() {
    if (!this.server) return;
    await new Promise((resolve) => this.server.close(resolve));
    this.server = null;
  }

  /**
   * 压入一条待执行任务（默认 new_chat，可设 follow_up + pinnedRunnerId）。
   */
  enqueueTask({
    taskId,
    slotId = 'gemini-1',
    actionKind = ACTION_KINDS.NEW_CHAT,
    messageSeq = 0,
    mode = 'task',
    model = 'neon',
    effort = null,
    claimPrompt = '请领取任务并交卷',
    opId = null,
    pinnedRunnerId = null,
    fallbackAttachments = [],
    leaseTtlSec = 600,
    leaseGeneration = 1,
  }) {
    const existing = this.tasks.get(taskId);
    const rec = existing || {
      taskId,
      slotId,
      leaseGeneration,
      status: 'queued',
      internalPhase: 'queued',
      assignedRunnerId: null,
      slotFenceGen: 0,
      pinnedRunnerId,
      messages: new Map(), // `${leaseGen}:${messageSeq}` -> { permitAt, opId, sendCount }
      claimedByModel: false,
      resultId: null,
      resultHash: null,
      cancelled: false,
      actionKind,
      messageSeq,
      opId,
      mode,
      model,
      effort,
      claimPrompt,
      fallbackAttachments,
      leaseTtlSec,
    };
    if (existing) {
      rec.actionKind = actionKind;
      rec.messageSeq = messageSeq;
      rec.opId = opId;
      rec.claimPrompt = claimPrompt;
      rec.fallbackAttachments = fallbackAttachments;
      rec.status = 'queued';
      rec.internalPhase = 'queued';
      rec.pinnedRunnerId = pinnedRunnerId ?? rec.pinnedRunnerId;
    }
    this.tasks.set(taskId, rec);
    this.queue.push(taskId);
    return rec;
  }

  addAttachment({ taskId, fileId, relPath, content, corruptOnce = false }) {
    const buffer = Buffer.isBuffer(content) ? content : Buffer.from(String(content), 'utf8');
    const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');
    this.attachments.set(`${taskId}:${fileId}`, { buffer, sha256, corruptOnce });
    return {
      file_id: fileId,
      rel_path: relPath || `${fileId}.bin`,
      sha256,
      download_path: `/runner/v1/tasks/${encodeURIComponent(taskId)}/attachments/${encodeURIComponent(fileId)}`,
    };
  }

  /**
   * 模拟云端模型凭本任务本代权限成功调用 claim_task。
   */
  simulateCloudClaim(taskId, leaseGeneration) {
    const task = this.tasks.get(taskId);
    if (!task) throw new Error(`任务不存在：${taskId}`);
    if (task.leaseGeneration !== leaseGeneration) {
      throw new Error(`代次不匹配：期望 ${task.leaseGeneration}，收到 ${leaseGeneration}`);
    }
    task.claimedByModel = true;
    task.status = 'running';
    task.internalPhase = 'claimed_by_model';
    return task;
  }

  /**
   * 模拟云端模型交卷 complete_task（支持同内容幂等返回原 result_id，异内容报 RESULT_CONFLICT）。
   */
  simulateCloudComplete(taskId, leaseGeneration, resultText) {
    const task = this.tasks.get(taskId);
    if (!task) throw new Error(`任务不存在：${taskId}`);
    if (task.leaseGeneration !== leaseGeneration) {
      throw new Error(`迟到旧代禁止提交：${leaseGeneration} < ${task.leaseGeneration}`);
    }
    const hash = crypto.createHash('sha256').update(String(resultText)).digest('hex');
    if (task.resultId) {
      if (task.resultHash === hash) {
        return { ok: true, idempotent: true, result_id: task.resultId };
      }
      const err = new Error('异内容重复交卷拒绝覆盖');
      err.code = 'RESULT_CONFLICT';
      throw err;
    }
    task.resultId = `res_${taskId}_g${leaseGeneration}`;
    task.resultHash = hash;
    task.status = 'completed';
    task.internalPhase = 'completed';

    if (task.assignedRunnerId) {
      const list = this.pendingReleases.get(task.assignedRunnerId) || [];
      list.push({
        task_id: taskId,
        lease_generation: leaseGeneration,
        slot_id: task.slotId,
        reason: 'completed',
      });
      this.pendingReleases.set(task.assignedRunnerId, list);
    }
    return { ok: true, idempotent: false, result_id: task.resultId };
  }

  /**
   * 模拟租约到期回收检查：仅当未发放过 begin_send 许可时才允许回收并递增 lease_generation！
   */
  tryExpireLease(taskId) {
    const task = this.tasks.get(taskId);
    if (!task) return { reclaimed: false, reason: 'not_found' };
    const msgKey = `${task.leaseGeneration}:${task.messageSeq}`;
    const msgState = task.messages.get(msgKey);
    if (msgState && msgState.permitAt) {
      // 硬不变量：一旦发放过 begin_send 许可，永不因超时自动换号或重发，转为 unknown_needs_reconcile
      if (!task.claimedByModel && task.status !== 'completed') {
        task.status = 'failed';
        task.internalPhase = 'unknown_needs_reconcile';
      }
      return { reclaimed: false, reason: 'begin_send_already_permitted_upgraded_to_unknown' };
    }
    task.leaseGeneration += 1;
    task.status = 'queued';
    task.internalPhase = 'queued';
    task.assignedRunnerId = null;
    this.queue.push(taskId);
    return { reclaimed: true, newLeaseGeneration: task.leaseGeneration };
  }

  /**
   * 分配或切换 slot_id 的排他归属（防双活互斥）。
   */
  assignSlotOwner(slotId, runnerId) {
    const prev = this.slotOwners.get(slotId);
    if (prev && prev.runnerId === runnerId) {
      return prev;
    }
    const next = { runnerId, fenceGen: (prev?.fenceGen || 0) + 1 };
    this.slotOwners.set(slotId, next);
    return next;
  }

  setRunnerDrain(runnerId, drain = true) {
    const rec = this.runners.get(runnerId);
    if (rec) rec.drain = Boolean(drain);
  }

  queueSteer(runnerId, steer) {
    const list = this.pendingSteers.get(runnerId) || [];
    list.push(steer);
    this.pendingSteers.set(runnerId, list);
  }

  queueReleasePage(runnerId, rel) {
    const list = this.pendingReleases.get(runnerId) || [];
    list.push(rel);
    this.pendingReleases.set(runnerId, list);
  }

  queueApprovalProbe(runnerId, probe) {
    const list = this.pendingApprovalProbes.get(runnerId) || [];
    list.push(probe);
    this.pendingApprovalProbes.set(runnerId, list);
  }

  queueSpeedProbe(runnerId, probe) {
    const list = this.pendingSpeedProbes.get(runnerId) || [];
    list.push(probe);
    this.pendingSpeedProbes.set(runnerId, list);
  }

  scanPrivacy(bodyObj, rawText, routePath) {
    const forbiddenKeys = new Set([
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
    const walk = (node, p) => {
      if (!node || typeof node !== 'object') return;
      if (Array.isArray(node)) {
        node.forEach((v, i) => walk(v, `${p}[${i}]`));
        return;
      }
      for (const [k, v] of Object.entries(node)) {
        if (forbiddenKeys.has(k)) {
          this.privacyViolations.push({ routePath, field: `${p}.${k}`, reason: 'forbidden_key' });
        }
        if (typeof v === 'string' && /https?:\/\/gemini\.google\.com\/(?:u\/\d+\/)?app\//i.test(v)) {
          this.privacyViolations.push({ routePath, field: `${p}.${k}`, reason: 'leaked_chat_url_value' });
        }
        walk(v, `${p}.${k}`);
      }
    };
    walk(bodyObj, '$');
    if (/[A-Za-z]:[/\\]Users[/\\]/i.test(rawText)) {
      this.privacyViolations.push({ routePath, reason: 'leaked_user_path' });
    }
  }

  async handleHttp(req, res) {
    const urlObj = new URL(req.url, this.baseUrl);
    const routePath = urlObj.pathname;

    if (this.failNextRequestCount > 0) {
      this.failNextRequestCount -= 1;
      res.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: 'injected_503' }));
      return;
    }

    const auth = req.headers.authorization || '';
    const runnerIdHeader = req.headers['x-runner-id'] || '';
    if (this.expectedToken && auth !== `Bearer ${this.expectedToken}`) {
      res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: 'unauthorized' }));
      return;
    }

    // 附件流式下载 GET /runner/v1/tasks/{task_id}/attachments/{file_id}
    const attMatch = /^\/runner\/v1\/tasks\/([^/]+)\/attachments\/([^/]+)$/.exec(routePath);
    if (req.method === 'GET' && attMatch) {
      const taskId = decodeURIComponent(attMatch[1]);
      const fileId = decodeURIComponent(attMatch[2]);
      const leaseGenHdr = Number(req.headers['x-lease-generation'] || '0');
      const task = this.tasks.get(taskId);
      const att = this.attachments.get(`${taskId}:${fileId}`);
      if (!task || !att || task.assignedRunnerId !== runnerIdHeader || task.leaseGeneration !== leaseGenHdr) {
        res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: 'attachment_lease_forbidden' }));
        return;
      }
      let buf = att.buffer;
      if (att.corruptOnce) {
        att.corruptOnce = false;
        buf = Buffer.concat([buf, Buffer.from('CORRUPT')]);
      }
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': String(buf.length) });
      res.end(buf);
      return;
    }

    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const rawBody = Buffer.concat(chunks).toString('utf8');
    const body = rawBody.trim() ? JSON.parse(rawBody) : {};
    this.scanPrivacy(body, rawBody, routePath);
    this.requests.push({ method: req.method, path: routePath, runnerId: runnerIdHeader, body });

    if (routePath === '/runner/v1/register') {
      return this.onRegister(body, res);
    }
    if (routePath === '/runner/v1/heartbeat') {
      return this.onHeartbeat(body, res);
    }
    if (routePath === '/runner/v1/pull_lease') {
      return this.onPullLease(body, res);
    }
    if (routePath === '/runner/v1/begin_send') {
      return this.onBeginSend(body, req, res);
    }
    if (routePath === '/runner/v1/report_progress') {
      return this.onReportProgress(body, res);
    }
    if (routePath === '/runner/v1/reconcile_query') {
      return this.onReconcileQuery(body, res);
    }
    if (routePath === '/runner/v1/approval_report') {
      return this.onApprovalReport(body, runnerIdHeader, req, res);
    }
    if (routePath === '/runner/v1/sample_report') {
      return this.onSampleReport(body, runnerIdHeader, req, res);
    }

    res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: false, error: 'not_found' }));
  }

  sendJson(res, status, data) {
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(JSON.stringify(data));
  }

  onRegister(body, res) {
    const runnerId = body.runner_id;
    const prev = this.runners.get(runnerId);
    const sessionGen = (prev?.sessionGen || 0) + 1;
    const bootChanged = Boolean(prev && prev.bootInstanceId !== body.boot_instance_id);

    // 若 boot_instance_id 变更，自动回收该 Runner 上未发放 begin_send 许可的租约
    if (bootChanged) {
      for (const task of this.tasks.values()) {
        if (task.assignedRunnerId === runnerId && task.internalPhase === 'lease_reserved') {
          this.tryExpireLease(task.taskId);
        }
      }
    }

    this.runners.set(runnerId, {
      runnerId,
      role: body.machine_role,
      sessionGen,
      bootInstanceId: body.boot_instance_id,
      capabilities: body.capabilities || {},
      lastHeartbeatSeq: 0,
      lastHeartbeat: null,
      drain: prev?.drain || false,
      slots: body.slots || [],
    });

    // 若槽位尚无归属，自动登记给首个注册的 training Runner（或按顺序归属）
    for (const s of body.slots || []) {
      if (!this.slotOwners.has(s.slot_id)) {
        this.assignSlotOwner(s.slot_id, runnerId);
      }
    }

    this.sendJson(res, 200, {
      session_gen: sessionGen,
      heartbeat_interval_sec: this.heartbeatIntervalSec,
      offline_threshold_sec: this.offlineThresholdSec,
      early_close_verified: this.earlyCloseVerified,
    });
  }

  onHeartbeat(body, res) {
    const rec = this.runners.get(body.runner_id);
    if (!rec || Number(body.session_gen) !== rec.sessionGen) {
      return this.sendJson(res, 409, { ok: false, code: 'SESSION_RENEW_REQUIRED', reason: PERMIT_DENY_REASONS.SESSION_SUPERSEDED });
    }
    if (this.requireSessionRenewOnce) {
      this.requireSessionRenewOnce = false;
      return this.sendJson(res, 200, { ok: false, code: 'SESSION_RENEW_REQUIRED', reason: 'SESSION_RENEW_REQUIRED' });
    }
    const seq = Number(body.heartbeat_seq || 0);
    if (seq > rec.lastHeartbeatSeq) {
      rec.lastHeartbeatSeq = seq;
      rec.lastHeartbeat = body;
      this.heartbeatHistory.push(body);
    }

    const releasePages = this.pendingReleases.get(body.runner_id) || [];
    this.pendingReleases.set(body.runner_id, []);
    const steers = this.pendingSteers.get(body.runner_id) || [];
    this.pendingSteers.set(body.runner_id, []);
    const approvalProbes = this.pendingApprovalProbes.get(body.runner_id) || [];
    this.pendingApprovalProbes.set(body.runner_id, []);
    const speedProbes = this.pendingSpeedProbes.get(body.runner_id) || [];
    this.pendingSpeedProbes.set(body.runner_id, []);

    const hbResp = {
      ok: true,
      drain: Boolean(rec.drain),
      release_pages: releasePages,
      steer_dispatches: steers,
      approval_probes: approvalProbes,
    };
    if (speedProbes.length > 0) {
      hbResp.speed_probes = speedProbes;
    }
    if (this.heartbeatQueuedCount > 0) {
      hbResp.queued_count = this.heartbeatQueuedCount;
    }
    this.sendJson(res, 200, hbResp);
  }

  onPullLease(body, res) {
    const rec = this.runners.get(body.runner_id);
    if (!rec || Number(body.session_gen) !== rec.sessionGen) {
      return this.sendJson(res, 409, { ok: false, reason: PERMIT_DENY_REASONS.SESSION_SUPERSEDED });
    }
    if (rec.drain) {
      return this.sendJson(res, 200, { lease: null });
    }
    if (body.request_id && this.pullIdempotency.has(body.request_id)) {
      return this.sendJson(res, 200, { lease: this.pullIdempotency.get(body.request_id) });
    }

    const availSet = new Set(body.available_slot_ids || []);
    let pickedIdx = -1;
    let pickedTask = null;

    for (let i = 0; i < this.queue.length; i += 1) {
      const tid = this.queue[i];
      const task = this.tasks.get(tid);
      if (!task || task.cancelled || task.status !== 'queued') continue;
      if (task.pinnedRunnerId && task.pinnedRunnerId !== body.runner_id) continue;
      if (!availSet.has(task.slotId)) continue;
      const owner = this.slotOwners.get(task.slotId);
      if (owner && owner.runnerId !== body.runner_id) continue;
      pickedIdx = i;
      pickedTask = task;
      break;
    }

    if (!pickedTask) {
      return this.sendJson(res, 200, { lease: null });
    }

    this.queue.splice(pickedIdx, 1);
    const owner = this.assignSlotOwner(pickedTask.slotId, body.runner_id);
    pickedTask.assignedRunnerId = body.runner_id;
    pickedTask.slotFenceGen = owner.fenceGen;
    pickedTask.internalPhase = 'lease_reserved';
    if (!pickedTask.pinnedRunnerId) {
      pickedTask.pinnedRunnerId = body.runner_id;
    }

    const lease = {
      task_id: pickedTask.taskId,
      lease_generation: pickedTask.leaseGeneration,
      slot_id: pickedTask.slotId,
      slot_fence_gen: owner.fenceGen,
      action_kind: pickedTask.actionKind,
      message_seq: pickedTask.messageSeq,
      op_id: pickedTask.opId || undefined,
      mode: pickedTask.mode,
      model: pickedTask.model,
      ...(pickedTask.effort ? { effort: pickedTask.effort } : {}),
      claim_prompt: pickedTask.claimPrompt,
      claim_token_hint: `claim_${pickedTask.taskId}_g${pickedTask.leaseGeneration}`,
      fallback_attachments: pickedTask.fallbackAttachments,
      lease_ttl_sec: pickedTask.leaseTtlSec,
    };
    if (body.request_id) {
      this.pullIdempotency.set(body.request_id, lease);
    }
    this.sendJson(res, 200, { lease });
  }

  onBeginSend(body, req, res) {
    this.beginSendRequests.push(body);
    const rec = this.runners.get(body.runner_id);
    if (!rec || Number(body.session_gen) !== rec.sessionGen) {
      return this.sendJson(res, 200, { permit_granted: false, reason: PERMIT_DENY_REASONS.SESSION_SUPERSEDED });
    }
    const task = this.tasks.get(body.task_id);
    if (!task || task.cancelled) {
      return this.sendJson(res, 200, { permit_granted: false, reason: PERMIT_DENY_REASONS.TASK_CANCELLED });
    }
    if (task.assignedRunnerId !== body.runner_id) {
      return this.sendJson(res, 200, { permit_granted: false, reason: PERMIT_DENY_REASONS.RUNNER_MISMATCH });
    }
    if (Number(body.lease_generation) !== task.leaseGeneration) {
      return this.sendJson(res, 200, { permit_granted: false, reason: PERMIT_DENY_REASONS.STALE_GENERATION });
    }
    const owner = this.slotOwners.get(body.slot_id);
    if (!owner || owner.runnerId !== body.runner_id || owner.fenceGen !== Number(body.slot_fence_gen)) {
      return this.sendJson(res, 200, { permit_granted: false, reason: PERMIT_DENY_REASONS.SLOT_FENCED });
    }

    const msgKey = `${body.lease_generation}:${body.message_seq}`;
    const existing = task.messages.get(msgKey);
    if (existing) {
      // 网络重试相同 begin_send 返回既有结果并明确标记 already_permitted
      return this.sendJson(res, 200, {
        permit_granted: true,
        already_permitted: true,
        idempotent_replay: true,
        send_permitted_at: existing.permitAt,
      });
    }

    // 持久化写入 send_permitted_at
    const permitAt = new Date().toISOString();
    task.messages.set(msgKey, { permitAt, opId: body.op_id, messageSeq: body.message_seq });
    task.status = 'running';
    if (!task.claimedByModel) {
      task.internalPhase = 'send_permitted_unclaimed';
    }

    // 故障注入：持久化写入后立刻强行断流模拟丢回执
    if (this.dropNextBeginSendResponseOnce) {
      this.dropNextBeginSendResponseOnce = false;
      req.socket.destroy();
      return;
    }

    this.sendJson(res, 200, {
      permit_granted: true,
      already_permitted: false,
      send_permitted_at: permitAt,
    });
  }

  onReportProgress(body, res) {
    this.progressReports.push(body);
    const task = this.tasks.get(body.task_id);
    if (task && Number(body.lease_generation) === task.leaseGeneration) {
      if (body.phase === 'reconcile_confirmed_failed') {
        task.status = 'failed';
        task.internalPhase = 'failed';
      } else if (body.phase === 'reconcile_unknown') {
        task.status = 'failed';
        task.internalPhase = 'unknown_needs_reconcile';
      }
    }
    this.sendJson(res, 200, { ok: true });
  }

  onApprovalReport(body, runnerIdHeader, req, res) {
    const requiredKeys = new Set(['session_gen', 'task_id', 'lease_generation', 'slot_id', 'outcome', 'approval_kind']);
    const allowedKeys = new Set([...requiredKeys, 'clear_reason']);
    const keys = Object.keys(body || {});
    if (keys.some((k) => !allowedKeys.has(k)) || Array.from(requiredKeys).some((k) => !(k in (body || {})))) {
      return this.sendJson(res, 400, { ok: false, error: 'invalid_approval_report_keys' });
    }
    const outcome = body.outcome;
    const kind = body.approval_kind;
    const clearReason = body.clear_reason;
    const validCombo =
      ((outcome === 'clear' ||
        outcome === 'finished_without_complete' ||
        outcome === 'platform_transient_error' ||
        outcome === 'policy_refusal') &&
        kind === null) ||
      (outcome === 'auto_approved' &&
        (kind === 'sandbox_run_command' || kind === 'superswarm_mcp_tool' || kind === 'cloud_tool_action')) ||
      (outcome === 'waiting_approval' &&
        (kind === 'sandbox_run_command' ||
          kind === 'superswarm_mcp_tool' ||
          kind === 'cloud_tool_action' ||
          kind === 'other_confirmation'));
    const validClearReason =
      clearReason === undefined ||
      clearReason === null ||
      (outcome === 'clear' && clearReason === 'generating');
    if (!validCombo || !validClearReason) {
      return this.sendJson(res, 400, { ok: false, error: 'invalid_approval_report_enum' });
    }
    const approvalRef = String(req.headers['x-approval-ref'] || '').trim();
    if (!approvalRef || approvalRef.length > 110) {
      return this.sendJson(res, 400, { ok: false, error: 'missing_or_invalid_x_approval_ref' });
    }
    const rec = this.runners.get(runnerIdHeader);
    if (!rec || Number(body.session_gen) !== rec.sessionGen) {
      return this.sendJson(res, 409, { ok: false, code: 'SESSION_RENEW_REQUIRED' });
    }
    const applied = this.nextApprovalReportNotAppliedOnce ? false : true;
    this.nextApprovalReportNotAppliedOnce = false;
    this.approvalReports.push({ runnerId: runnerIdHeader, approvalRef, applied, body, receivedAt: Date.now() });
    this.sendJson(res, 200, { ok: true, applied });
  }

  onSampleReport(body, runnerIdHeader, req, res) {
    const requiredKeys = new Set([
      'session_gen',
      'probe_id',
      'slot_id',
      'requested_model',
      'observed_model',
      'mode',
      'prompt_profile',
      'outcome',
      'sample_quality',
      'skip_or_error_reason',
      't_req_to_think_ms',
      't_req_to_answer_ms',
      't_10_90_ms',
      't_total_ms',
      'render_lag_ms',
      'first_chunk_chars',
      'chunk_count',
      'max_chunk_jump_ratio',
      'ols_r2',
      'answer_chars',
      'chars_cjk',
      'chars_ascii',
      'utf8_bytes',
      'tokenizer_version',
      'est_tokens',
      'steady_cps',
      'steady_est_tps',
      'dup_ngram_ratio',
      'observed_at',
    ]);
    const v2Keys = new Set([
      'dispatch_stage',
      'stop_check_state',
      'page_closed_confirmed',
      'nonce_matched',
      'short_answer_class',
      'net_anchor_mode',
      'steady_points',
      'text_regressed',
      'finish_basis',
      'prompt_version',
      'short_turn_verified',
    ]);
    const allowedKeys = new Set([
      ...requiredKeys,
      'requested_effort',
      'observed_effort',
      ...(this.legacyRejectDiagnosticsV2 ? [] : Array.from(v2Keys)),
    ]);
    const keys = Object.keys(body || {});
    if (keys.some((k) => !allowedKeys.has(k)) || Array.from(requiredKeys).some((k) => !(k in (body || {})))) {
      return this.sendJson(res, 400, { ok: false, error: 'invalid_sample_report_keys' });
    }
    const allowedTokVersions = this.legacyRejectSpeedV2
      ? new Set(['tok_est_v1'])
      : new Set(['tok_est_v1', 'tok_est_v2']);
    if (!allowedTokVersions.has(body?.tokenizer_version)) {
      return this.sendJson(res, 400, { ok: false, error: 'invalid_tokenizer_version' });
    }
    const allowedNetModes = this.legacyRejectSpeedV2
      ? new Set(['primary_stream', 'fallback_stream', 'none'])
      : new Set(['primary_stream', 'fallback_stream', 'preconnected_stream', 'none']);
    if (body?.net_anchor_mode !== undefined && body?.net_anchor_mode !== null && !allowedNetModes.has(body.net_anchor_mode)) {
      return this.sendJson(res, 400, { ok: false, error: 'invalid_net_anchor_mode' });
    }
    if (body?.mode !== 'chat') {
      if (
        (body?.requested_effort !== undefined && body?.requested_effort !== null) ||
        (body?.observed_effort !== undefined && body?.observed_effort !== null)
      ) {
        return this.sendJson(res, 400, { ok: false, error: 'effort_forbidden_for_non_chat_mode' });
      }
    }
    // 复刻 wire.rs 核心 completed / 时间单调性校验（让单测能当场拦截 400 隐患）
    if (body?.outcome === 'completed') {
      if (
        body.t_req_to_answer_ms === null ||
        body.t_total_ms === null ||
        body.first_chunk_chars === null ||
        body.answer_chars === null ||
        body.answer_chars <= 0 ||
        body.first_chunk_chars > body.answer_chars ||
        (body.t_req_to_think_ms !== null && body.t_req_to_think_ms > body.t_req_to_answer_ms) ||
        body.t_req_to_answer_ms > body.t_total_ms ||
        (body.t_10_90_ms !== null && body.t_10_90_ms > body.t_total_ms)
      ) {
        return this.sendJson(res, 400, { ok: false, error: 'invalid_completed_sample_invariants' });
      }
    }
    const sampleRef = String(req.headers['x-sample-ref'] || '').trim();
    if (!sampleRef || sampleRef !== body.probe_id) {
      return this.sendJson(res, 400, { ok: false, error: 'missing_or_mismatch_x_sample_ref' });
    }
    const rec = this.runners.get(runnerIdHeader);
    if (!rec || Number(body.session_gen) !== rec.sessionGen) {
      return this.sendJson(res, 409, { ok: false, code: 'SESSION_RENEW_REQUIRED' });
    }
    const applied = this.nextSampleReportNotAppliedOnce ? false : true;
    this.nextSampleReportNotAppliedOnce = false;
    this.sampleReports.push({ runnerId: runnerIdHeader, sampleRef, applied, body, receivedAt: Date.now() });
    this.sendJson(res, 200, { ok: true, applied });
  }

  onReconcileQuery(body, res) {
    const directives = [];
    for (const item of body.items || []) {
      const task = this.tasks.get(item.task_id);
      if (!task) {
        directives.push({
          task_id: item.task_id,
          lease_generation: item.lease_generation,
          message_seq: item.message_seq ?? 0,
          action: RECONCILE_ACTIONS.RELEASE_PAGE,
          terminal_status: 'cancelled',
        });
        continue;
      }
      if (task.status === 'completed' || task.cancelled) {
        directives.push({
          task_id: item.task_id,
          lease_generation: item.lease_generation,
          message_seq: item.message_seq ?? 0,
          action: RECONCILE_ACTIONS.RELEASE_PAGE,
          terminal_status: task.status,
        });
        continue;
      }
      if (task.claimedByModel) {
        directives.push({
          task_id: item.task_id,
          lease_generation: item.lease_generation,
          message_seq: item.message_seq ?? 0,
          action: RECONCILE_ACTIONS.WAIT_OR_HOLD_PAGE,
        });
        continue;
      }
      const msgKey = `${item.lease_generation}:${item.message_seq ?? 0}`;
      const permitted = task.messages.has(msgKey);
      if (permitted && item.has_local_chat_url) {
        directives.push({
          task_id: item.task_id,
          lease_generation: item.lease_generation,
          message_seq: item.message_seq ?? 0,
          action: RECONCILE_ACTIONS.INSPECT_READONLY_CHAT_URL,
          prompt_snippet: task.claimPrompt.slice(0, 20),
        });
      } else if (permitted && !item.has_local_chat_url) {
        directives.push({
          task_id: item.task_id,
          lease_generation: item.lease_generation,
          message_seq: item.message_seq ?? 0,
          action: RECONCILE_ACTIONS.MARK_UNKNOWN_NEEDS_RECONCILE,
        });
      } else {
        directives.push({
          task_id: item.task_id,
          lease_generation: item.lease_generation,
          message_seq: item.message_seq ?? 0,
          action: RECONCILE_ACTIONS.RELEASE_PAGE,
          terminal_status: 'released',
        });
      }
    }
    this.sendJson(res, 200, { ok: true, directives });
  }
}
