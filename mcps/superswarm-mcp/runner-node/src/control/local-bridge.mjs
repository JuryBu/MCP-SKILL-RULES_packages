/**
 * SuperSwarm MCP Runner 本机回环管理与健康检查桥（127.0.0.1 专用）。
 * 严格死守本机回环地址，绝不允许暴露至公网或局域网网卡。
 */

import http from 'node:http';
import {
  DEFAULTS,
  PORT_RANGES,
  PROTOCOL_VERSION,
} from '../constants.mjs';

const ALLOWED_LOOPBACK_HOSTS = new Set(['127.0.0.1']);
const MAX_REQUEST_BODY_BYTES = 64 * 1024;

function writeJsonResponse(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'content-length': Buffer.byteLength(body, 'utf8'),
  });
  res.end(body);
}

function drainRequestBody(req, maxBytes = MAX_REQUEST_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    let totalBytes = 0;
    req.on('data', (chunk) => {
      totalBytes += chunk.length;
      if (totalBytes > maxBytes) {
        const err = new Error('请求体超过本地管理桥允许上限');
        err.statusCode = 413;
        err.code = 'payload_too_large';
        req.destroy(err);
        reject(err);
      }
    });
    req.on('end', () => resolve());
    req.on('error', (err) => reject(err));
  });
}

export class LocalBridgeServer {
  constructor({
    host = DEFAULTS.LOCAL_BRIDGE_HOST,
    port = DEFAULTS.LOCAL_BRIDGE_PORT,
    getStatus,
    getSlots,
    onLoginSlot,
    onResumeSlot,
    onTriggerDrain,
    onProbeUsage,
    onProbeSpeed,
    allowCustomPorts = false,
    eventLogger = null,
  } = {}) {
    const normalizedHost = String(host ?? '').trim().toLowerCase();
    if (!ALLOWED_LOOPBACK_HOSTS.has(normalizedHost)) {
      throw new Error(`本地管理桥仅允许绑定回环地址 127.0.0.1，拒绝：${host}`);
    }

    const numericPort = Number(port);
    if (!Number.isInteger(numericPort) || numericPort < 0 || numericPort > 65535) {
      throw new Error(`本地管理桥端口非法：${port}`);
    }
    if (numericPort !== 0 && PORT_RANGES.FORBIDDEN_PORTS.includes(numericPort)) {
      throw new Error(`本地管理桥端口 ${numericPort} 命中禁止避让端口表`);
    }
    if (
      numericPort !== 0 &&
      !allowCustomPorts &&
      (numericPort < PORT_RANGES.LOCAL_BRIDGE_MIN || numericPort > PORT_RANGES.LOCAL_BRIDGE_MAX)
    ) {
      throw new Error(`本地管理桥端口 ${numericPort} 超出契约允许区间 [${PORT_RANGES.LOCAL_BRIDGE_MIN}, ${PORT_RANGES.LOCAL_BRIDGE_MAX}]`);
    }

    this.host = normalizedHost;
    this.port = numericPort;
    this.getStatus = getStatus;
    this.getSlots = getSlots;
    this.onLoginSlot = onLoginSlot;
    this.onResumeSlot = onResumeSlot;
    this.onTriggerDrain = onTriggerDrain;
    this.onProbeUsage = onProbeUsage;
    this.onProbeSpeed = onProbeSpeed;
    this.eventLogger = eventLogger;

    this.server = null;
    this.boundHost = null;
    this.boundPort = null;
  }

  _emitEvent(eventName, payload) {
    if (!this.eventLogger) return;
    try {
      if (typeof this.eventLogger.emit === 'function') {
        this.eventLogger.emit(eventName, payload);
      }
    } catch {
      // 审计日志异常不阻断本地回环接口响应
    }
  }

  async _handleRequest(req, res) {
    const method = String(req.method || 'GET').toUpperCase();
    let pathname = '/';
    let searchParams = new URLSearchParams();
    try {
      const parsed = new URL(req.url || '/', `http://${this.host}`);
      pathname = parsed.pathname;
      searchParams = parsed.searchParams;
    } catch {
      writeJsonResponse(res, 400, { ok: false, error: 'invalid_url' });
      return;
    }

    try {
      if (method === 'GET' && pathname === '/health') {
        writeJsonResponse(res, 200, {
          ok: true,
          service: 'superswarm-runner-node',
          protocol_version: PROTOCOL_VERSION,
          timestamp: new Date().toISOString(),
        });
        return;
      }

      if (method === 'GET' && pathname === '/status') {
        const status = typeof this.getStatus === 'function' ? await this.getStatus() : {};
        const payload = status && typeof status === 'object' && !Array.isArray(status)
          ? { ok: true, ...status }
          : { ok: true, status };
        writeJsonResponse(res, 200, payload);
        return;
      }

      if (method === 'GET' && pathname === '/slots') {
        const slots = typeof this.getSlots === 'function' ? await this.getSlots() : [];
        writeJsonResponse(res, 200, {
          ok: true,
          slots,
        });
        return;
      }

      const loginMatch = method === 'POST' ? pathname.match(/^\/slots\/([^/]+)\/login$/) : null;
      if (loginMatch) {
        await drainRequestBody(req);
        let slotId;
        try {
          slotId = decodeURIComponent(loginMatch[1]);
        } catch {
          writeJsonResponse(res, 400, { ok: false, error: 'invalid_slot_id' });
          return;
        }
        if (typeof this.onLoginSlot !== 'function') {
          writeJsonResponse(res, 501, { ok: false, error: 'not_implemented' });
          return;
        }
        const result = await this.onLoginSlot(slotId);
        this._emitEvent('local_bridge_slot_login', { slot_id: slotId });
        const payload = result && typeof result === 'object' && !Array.isArray(result)
          ? { ok: true, ...result }
          : { ok: true, slot_id: slotId };
        writeJsonResponse(res, 200, payload);
        return;
      }

      const resumeMatch = method === 'POST' ? pathname.match(/^\/slots\/([^/]+)\/resume$/) : null;
      if (resumeMatch) {
        await drainRequestBody(req);
        let slotId;
        try {
          slotId = decodeURIComponent(resumeMatch[1]);
        } catch {
          writeJsonResponse(res, 400, { ok: false, error: 'invalid_slot_id' });
          return;
        }
        if (typeof this.onResumeSlot !== 'function') {
          writeJsonResponse(res, 501, { ok: false, error: 'not_implemented' });
          return;
        }
        const result = await this.onResumeSlot(slotId);
        this._emitEvent('local_bridge_slot_resume', { slot_id: slotId });
        const payload = result && typeof result === 'object' && !Array.isArray(result)
          ? { ok: true, ...result }
          : { ok: true, slot_id: slotId };
        writeJsonResponse(res, 200, payload);
        return;
      }

      const probeSlotMatch = method === 'POST' ? pathname.match(/^\/slots\/([^/]+)\/probe-usage$/) : null;
      if (probeSlotMatch) {
        await drainRequestBody(req);
        let slotId;
        try {
          slotId = decodeURIComponent(probeSlotMatch[1]);
        } catch {
          writeJsonResponse(res, 400, { ok: false, error: 'invalid_slot_id' });
          return;
        }
        if (typeof this.onProbeUsage !== 'function') {
          writeJsonResponse(res, 501, { ok: false, error: 'not_implemented' });
          return;
        }
        const allowLaunch = searchParams.get('allowLaunch') !== 'false';
        const result = await this.onProbeUsage(slotId, { allowLaunch });
        this._emitEvent('local_bridge_probe_usage', { slot_id: slotId, allow_launch: allowLaunch });
        const payload = result && typeof result === 'object' && !Array.isArray(result)
          ? { ok: true, ...result }
          : { ok: true, slot_id: slotId };
        writeJsonResponse(res, 200, payload);
        return;
      }

      if (method === 'POST' && pathname === '/probe-usage') {
        await drainRequestBody(req);
        if (typeof this.onProbeUsage !== 'function') {
          writeJsonResponse(res, 501, { ok: false, error: 'not_implemented' });
          return;
        }
        const allowLaunch = searchParams.get('allowLaunch') !== 'false';
        const result = await this.onProbeUsage(null, { allowLaunch });
        this._emitEvent('local_bridge_probe_usage', { slot_id: 'all', allow_launch: allowLaunch });
        const payload = result && typeof result === 'object' && !Array.isArray(result)
          ? { ok: true, ...result }
          : { ok: true };
        writeJsonResponse(res, 200, payload);
        return;
      }

      const probeSpeedMatch = method === 'POST' ? pathname.match(/^\/slots\/([^/]+)\/probe-speed$/) : null;
      if (probeSpeedMatch) {
        await drainRequestBody(req);
        let slotId;
        try {
          slotId = decodeURIComponent(probeSpeedMatch[1]);
        } catch {
          writeJsonResponse(res, 400, { ok: false, error: 'invalid_slot_id' });
          return;
        }
        if (typeof this.onProbeSpeed !== 'function') {
          writeJsonResponse(res, 501, { ok: false, error: 'not_implemented' });
          return;
        }
        const hasEffortParam = searchParams.has('effort');
        const hasRequestedEffortParam = searchParams.has('requestedEffort');
        const rawEffParam = hasEffortParam ? searchParams.get('effort') : undefined;
        const rawReqEffParam = hasRequestedEffortParam ? searchParams.get('requestedEffort') : undefined;
        let resolvedEffortOpt = undefined;
        if (hasEffortParam && hasRequestedEffortParam) {
          const trimA = String(rawEffParam ?? '').trim().toLowerCase();
          const trimB = String(rawReqEffParam ?? '').trim().toLowerCase();
          if (trimA !== trimB) {
            writeJsonResponse(res, 400, {
              ok: false,
              error: 'INVALID_ARGUMENT',
              message: '参数 effort 与 requestedEffort 同时传入且取值冲突',
            });
            return;
          }
          resolvedEffortOpt = rawEffParam;
        } else if (hasEffortParam) {
          resolvedEffortOpt = rawEffParam;
        } else if (hasRequestedEffortParam) {
          resolvedEffortOpt = rawReqEffParam;
        }
        const opts = {
          model: searchParams.has('model') ? searchParams.get('model') : undefined,
          effort: resolvedEffortOpt,
          mode: searchParams.has('mode') ? searchParams.get('mode') : undefined,
          promptProfile: searchParams.get('promptProfile') || undefined,
          targetTokens: searchParams.get('targetTokens') ? Number(searchParams.get('targetTokens')) : undefined,
          maxDurationSec: searchParams.get('maxDurationSec') ? Number(searchParams.get('maxDurationSec')) : undefined,
          tokenizerVersion: searchParams.get('tokenizerVersion') || undefined,
          diagnosticsV2: searchParams.get('diagnosticsV2') === 'true',
          shortTurnVerifySupported: searchParams.get('shortTurnVerifySupported') === 'true',
          allowLaunch: searchParams.get('allowLaunch') !== 'false',
          reportToGateway: searchParams.get('reportToGateway') === 'true',
        };
        const result = await this.onProbeSpeed(slotId, opts);
        this._emitEvent('local_bridge_probe_speed', {
          slot_id: slotId,
          model: String(opts.model || 'carbon').trim() || 'carbon',
          mode: String(opts.mode || 'task').trim().toLowerCase() || 'task',
          effort: opts.effort !== undefined && String(opts.effort).trim() ? String(opts.effort).trim().toLowerCase() : null,
          allow_launch: opts.allowLaunch,
        });
        const payload = result && typeof result === 'object' && !Array.isArray(result)
          ? { ok: true, ...result }
          : { ok: true, slot_id: slotId };
        writeJsonResponse(res, 200, payload);
        return;
      }

      if (method === 'POST' && pathname === '/drain') {
        await drainRequestBody(req);
        if (typeof this.onTriggerDrain !== 'function') {
          writeJsonResponse(res, 501, { ok: false, error: 'not_implemented' });
          return;
        }
        const result = await this.onTriggerDrain();
        this._emitEvent('local_bridge_drain_triggered', {});
        const payload = result && typeof result === 'object' && !Array.isArray(result)
          ? { ok: true, ...result }
          : { ok: true, draining: true };
        writeJsonResponse(res, 200, payload);
        return;
      }

      writeJsonResponse(res, 404, { ok: false, error: 'not_found' });
    } catch (err) {
      if (res.writableEnded) return;
      const statusCode = Number.isInteger(err?.statusCode) ? err.statusCode : 500;
      writeJsonResponse(res, statusCode, {
        ok: false,
        error: err?.code || 'internal_error',
        message: err?.message || '内部处理异常',
      });
    }
  }

  /**
   * 启动本机回环 HTTP 服务并返回实际绑定地址（支持 port: 0 自动分配）。
   */
  async start() {
    if (this.server) {
      return {
        host: this.boundHost,
        port: this.boundPort,
      };
    }

    const server = http.createServer((req, res) => {
      void this._handleRequest(req, res);
    });

    await new Promise((resolve, reject) => {
      const onError = (err) => {
        server.off('listening', onListening);
        reject(err);
      };
      const onListening = () => {
        server.off('error', onError);
        resolve();
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(this.port, this.host);
    });

    const addr = server.address();
    this.server = server;
    this.boundHost = this.host;
    this.boundPort = typeof addr === 'object' && addr ? addr.port : this.port;

    this._emitEvent('local_bridge_started', {
      host: this.boundHost,
      port: this.boundPort,
    });

    return {
      host: this.boundHost,
      port: this.boundPort,
    };
  }

  /**
   * 优雅关闭本地管理桥服务。
   */
  async stop() {
    if (!this.server) {
      return;
    }
    const server = this.server;
    this.server = null;

    await new Promise((resolve, reject) => {
      server.close((err) => {
        if (err) reject(err);
        else resolve();
      });
      if (typeof server.closeAllConnections === 'function') {
        server.closeAllConnections();
      }
    });

    this._emitEvent('local_bridge_stopped', {
      host: this.boundHost,
      port: this.boundPort,
    });
    this.boundHost = null;
    this.boundPort = null;
  }
}
