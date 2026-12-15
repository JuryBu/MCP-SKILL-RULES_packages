/**
 * 优先 IPv4 的认证 HTTPS 客户端与流式附件下载器。
 * - 显式优先 IPv4 DNS 解析（避免无 IPv6 出口主机触发 ~16s 双栈回退延迟）；
 * - 支持逻辑入口数组 logical_ingress_urls[] 自动轮转故障切换与指数退避；
 * - 支持显式 HTTP CONNECT 代理访问 https:// 目标；
 * - 流式附件下载边落盘边算 SHA-256，防止大附件撑爆执行机物理内存。
 */

import crypto from 'node:crypto';
import dns from 'node:dns';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import tls from 'node:tls';
import { DEFAULTS, ERROR_CODES } from '../constants.mjs';

/**
 * 优先 IPv4 的自定义 DNS lookup。
 * 兼容 Node.js http/https Agent 的单地址与 { all: true } 两种回调契约。
 */
export function ipv4FirstLookup(hostname, options, callback) {
  let opts = options;
  let cb = callback;
  if (typeof opts === 'function') {
    cb = opts;
    opts = {};
  }
  const wantAll = Boolean(opts && opts.all);

  dns.lookup(hostname, { all: true, verbatim: false }, (err, addresses) => {
    if (err) {
      cb(err);
      return;
    }
    if (!Array.isArray(addresses) || addresses.length === 0) {
      cb(new Error(`DNS 未解析到可用地址：${hostname}`));
      return;
    }
    const sorted = [...addresses].sort((a, b) => {
      if (a.family === b.family) return 0;
      return a.family === 4 ? -1 : 1;
    });
    if (wantAll) {
      cb(null, sorted);
    } else {
      cb(null, sorted[0].address, sorted[0].family);
    }
  });
}

/**
 * 经由 HTTP CONNECT 代理建立直达目标 TLS 套接字（全程覆盖 CONNECT + TLS 握手总超时与 AbortSignal）。
 */
function connectViaHttpProxy(proxyUrlStr, targetUrl, { timeoutMs, preferIpv4, signal = null }) {
  const proxyUrl = new URL(proxyUrlStr);
  const targetPort = Number(targetUrl.port || (targetUrl.protocol === 'https:' ? 443 : 80));
  const proxyPort = Number(proxyUrl.port || (proxyUrl.protocol === 'https:' ? 443 : 80));
  const authority = `${targetUrl.hostname}:${targetPort}`;

  const proxyHeaders = {
    Host: authority,
    'Proxy-Connection': 'Keep-Alive',
  };
  if (proxyUrl.username || proxyUrl.password) {
    const auth = Buffer.from(
      `${decodeURIComponent(proxyUrl.username)}:${decodeURIComponent(proxyUrl.password)}`,
      'utf8',
    ).toString('base64');
    proxyHeaders['Proxy-Authorization'] = `Basic ${auth}`;
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    let activeSocket = null;
    let activeReq = null;

    const finish = (err, sock) => {
      if (settled) return;
      settled = true;
      clearTimeout(totalTimer);
      if (signal && onAbort) {
        signal.removeEventListener('abort', onAbort);
      }
      if (err) {
        if (activeSocket) activeSocket.destroy();
        if (activeReq) activeReq.destroy();
        reject(err);
      } else {
        resolve(sock);
      }
    };

    const onAbort = () => {
      const abortErr = new Error('代理建连已被主动中止');
      abortErr.code = 'ABORT_ERR';
      finish(abortErr);
    };

    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    const totalTimer = setTimeout(() => {
      const err = new Error(`代理 CONNECT/TLS 握手总超时（${timeoutMs}ms）`);
      err.code = 'ETIMEDOUT';
      finish(err);
    }, timeoutMs);
    if (typeof totalTimer.unref === 'function') totalTimer.unref();

    const proxyMod = proxyUrl.protocol === 'https:' ? https : http;
    activeReq = proxyMod.request({
      host: proxyUrl.hostname,
      port: proxyPort,
      method: 'CONNECT',
      path: authority,
      headers: proxyHeaders,
      lookup: preferIpv4 ? ipv4FirstLookup : undefined,
      timeout: timeoutMs,
    });

    activeReq.once('connect', (res, socket) => {
      activeSocket = socket;
      if (res.statusCode !== 200) {
        finish(new Error(`代理 CONNECT 握手失败：HTTP ${res.statusCode}`));
        return;
      }
      if (targetUrl.protocol === 'https:') {
        const tlsSocket = tls.connect({
          socket,
          servername: targetUrl.hostname,
          rejectUnauthorized: true,
        });
        activeSocket = tlsSocket;
        tlsSocket.once('secureConnect', () => finish(null, tlsSocket));
        tlsSocket.once('error', (err) => finish(err));
      } else {
        finish(null, socket);
      }
    });

    activeReq.once('timeout', () => {
      const err = new Error(`代理 CONNECT 超时（${timeoutMs}ms）`);
      err.code = 'ETIMEDOUT';
      finish(err);
    });
    activeReq.once('error', (err) => finish(err));
    activeReq.end();
  });
}

/**
 * 单次底层 HTTP/HTTPS 请求（严禁自动跟随重定向，防止 SSRF 与凭据泄漏）。
 */
function performRawRequest(urlStr, {
  method = 'GET',
  headers = {},
  bodyBuffer = null,
  timeoutMs = DEFAULTS.HTTP_REQUEST_TIMEOUT_MS,
  proxyUrl = null,
  preferIpv4 = true,
  agent = null,
  signal = null,
  responseHandler = null,
}) {
  const url = new URL(urlStr);
  const isHttps = url.protocol === 'https:';
  const mod = isHttps ? https : http;
  const isLoopback = url.hostname === '127.0.0.1' || url.hostname === 'localhost';
  const useProxy = Boolean(proxyUrl) && !isLoopback;

  return new Promise((resolve, reject) => {
    let settled = false;
    let activeReq = null;

    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      if (signal && onAbort) {
        signal.removeEventListener('abort', onAbort);
      }
      if (err) reject(err);
      else resolve(value);
    };

    const onAbort = () => {
      const abortErr = new Error('请求已被主动中止');
      abortErr.code = 'ABORT_ERR';
      if (activeReq) activeReq.destroy(abortErr);
      finish(abortErr);
    };

    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    const reqOptions = {
      protocol: url.protocol,
      hostname: url.hostname,
      port: url.port || (isHttps ? 443 : 80),
      path: `${url.pathname}${url.search}`,
      method,
      headers: { ...headers },
      timeout: timeoutMs,
      lookup: preferIpv4 ? ipv4FirstLookup : undefined,
    };

    if (useProxy) {
      reqOptions.agent = false;
      reqOptions.createConnection = (_opts, cb) => {
        connectViaHttpProxy(proxyUrl, url, { timeoutMs, preferIpv4, signal })
          .then((sock) => cb(null, sock))
          .catch((err) => cb(err));
      };
    } else if (agent) {
      reqOptions.agent = agent;
    }

    if (bodyBuffer) {
      reqOptions.headers['Content-Length'] = String(bodyBuffer.length);
    }

    activeReq = mod.request(reqOptions, (res) => {
      if (responseHandler) {
        Promise.resolve(responseHandler(res))
          .then((val) => finish(null, val))
          .catch((err) => {
            res.destroy();
            finish(err);
          });
        return;
      }

      const chunks = [];
      let totalBytes = 0;
      const maxJsonBytes = 2 * 1024 * 1024;
      res.on('data', (chunk) => {
        totalBytes += chunk.length;
        if (totalBytes > maxJsonBytes) {
          res.destroy();
          finish(new Error(`响应体超过上限（${maxJsonBytes} 字节）`));
          return;
        }
        chunks.push(chunk);
      });
      res.on('end', () => {
        const rawText = Buffer.concat(chunks).toString('utf8');
        let json = null;
        if (rawText.trim()) {
          try {
            json = JSON.parse(rawText);
          } catch {
            json = null;
          }
        }
        finish(null, {
          statusCode: res.statusCode || 0,
          headers: res.headers,
          text: rawText,
          json,
        });
      });
      res.on('error', (err) => finish(err));
    });

    activeReq.once('timeout', () => {
      const err = new Error(`请求超时（${timeoutMs}ms）：${method} ${url.pathname}`);
      err.code = 'ETIMEDOUT';
      activeReq.destroy(err);
      finish(err);
    });
    activeReq.once('error', (err) => finish(err));

    if (bodyBuffer) {
      activeReq.write(bodyBuffer);
    }
    activeReq.end();
  });
}

/**
 * 逻辑入口数组多活切换客户端。
 */
export class LogicalIngressHttpClient {
  constructor({
    ingressUrls = [],
    proxyUrl = null,
    preferIpv4 = true,
    defaultTimeoutMs = DEFAULTS.HTTP_REQUEST_TIMEOUT_MS,
  } = {}) {
    this.ingressUrls = [...ingressUrls];
    this.proxyUrl = proxyUrl;
    this.preferIpv4 = preferIpv4;
    this.defaultTimeoutMs = defaultTimeoutMs;
    this.activeIndex = 0;

    const agentOpts = {
      keepAlive: true,
      maxSockets: 16,
      lookup: preferIpv4 ? ipv4FirstLookup : undefined,
    };
    this.httpAgent = new http.Agent(agentOpts);
    this.httpsAgent = new https.Agent(agentOpts);
  }

  getActiveIngressUrl() {
    if (this.ingressUrls.length === 0) return null;
    return this.ingressUrls[this.activeIndex % this.ingressUrls.length];
  }

  rotateIngress() {
    if (this.ingressUrls.length > 1) {
      this.activeIndex = (this.activeIndex + 1) % this.ingressUrls.length;
    }
    return this.getActiveIngressUrl();
  }

  destroy() {
    this.httpAgent.destroy();
    this.httpsAgent.destroy();
  }

  /**
   * 向当前逻辑入口发送 JSON 请求；遇网络/5xx 错误时自动轮转到下一个入口尝试。
   */
  async requestJson(routePath, {
    method = 'POST',
    headers = {},
    body = undefined,
    timeoutMs = this.defaultTimeoutMs,
    signal = null,
    failoverOnError = true,
  } = {}) {
    if (this.ingressUrls.length === 0) {
      const err = new Error('未配置任何 logical_ingress_urls 逻辑入口');
      err.code = ERROR_CODES.NETWORK_UNREACHABLE;
      throw err;
    }

    const normalizedPath = routePath.startsWith('/') ? routePath : `/${routePath}`;
    const bodyBuffer = body === undefined ? null : Buffer.from(JSON.stringify(body), 'utf8');
    const reqHeaders = {
      Accept: 'application/json',
      ...headers,
    };
    if (bodyBuffer) {
      reqHeaders['Content-Type'] = 'application/json; charset=utf-8';
    }

    const maxAttempts = failoverOnError ? this.ingressUrls.length : 1;
    let lastError = null;

    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      const baseUrl = this.getActiveIngressUrl();
      const targetUrl = `${baseUrl}${normalizedPath}`;
      const isHttps = targetUrl.startsWith('https:');
      const t0 = Date.now();
      try {
        const res = await performRawRequest(targetUrl, {
          method,
          headers: reqHeaders,
          bodyBuffer,
          timeoutMs,
          proxyUrl: this.proxyUrl,
          preferIpv4: this.preferIpv4,
          agent: isHttps ? this.httpsAgent : this.httpAgent,
          signal,
        });
        const latencyMs = Date.now() - t0;

        if (res.statusCode >= 500 && attempt + 1 < maxAttempts) {
          lastError = new Error(`逻辑入口返回 HTTP ${res.statusCode}：${normalizedPath}`);
          lastError.statusCode = res.statusCode;
          this.rotateIngress();
          continue;
        }
        return { ...res, ingressUrl: baseUrl, latencyMs };
      } catch (err) {
        if (err && err.code === 'ABORT_ERR') {
          throw err;
        }
        lastError = err;
        if (attempt + 1 < maxAttempts) {
          this.rotateIngress();
        }
      }
    }

    const wrapped = new Error(`全部逻辑入口请求失败（${normalizedPath}）：${lastError?.message || '未知错误'}`);
    wrapped.code = ERROR_CODES.NETWORK_UNREACHABLE;
    wrapped.cause = lastError;
    throw wrapped;
  }

  /**
   * 流式下载附件至本地临时文件，边写盘边计算 SHA-256 并强制校验上限与哈希。
   */
  async downloadStreamToFile(routePath, {
    destPath,
    expectedSha256,
    maxBytes = DEFAULTS.ATTACHMENT_MAX_BYTES,
    headers = {},
    timeoutMs = 60000,
    signal = null,
  }) {
    if (this.ingressUrls.length === 0) {
      const err = new Error('未配置任何 logical_ingress_urls 逻辑入口');
      err.code = ERROR_CODES.NETWORK_UNREACHABLE;
      throw err;
    }

    const normalizedPath = routePath.startsWith('/') ? routePath : `/${routePath}`;
    fs.mkdirSync(path.dirname(destPath), { recursive: true });

    let lastError = null;
    for (let attempt = 0; attempt < this.ingressUrls.length; attempt += 1) {
      const baseUrl = this.getActiveIngressUrl();
      const targetUrl = `${baseUrl}${normalizedPath}`;
      const isHttps = targetUrl.startsWith('https:');
      const tmpPath = `${destPath}.part.${process.pid}.${Date.now()}`;

      try {
        const result = await performRawRequest(targetUrl, {
          method: 'GET',
          headers,
          timeoutMs,
          proxyUrl: this.proxyUrl,
          preferIpv4: this.preferIpv4,
          agent: isHttps ? this.httpsAgent : this.httpAgent,
          signal,
          responseHandler: (res) => new Promise((resolve, reject) => {
            if ((res.statusCode || 0) < 200 || (res.statusCode || 0) >= 300) {
              const chunks = [];
              let errBytes = 0;
              const maxErrBytes = 8192;
              res.on('data', (c) => {
                if (errBytes < maxErrBytes) {
                  chunks.push(c.subarray(0, maxErrBytes - errBytes));
                  errBytes += c.length;
                }
              });
              res.on('end', () => {
                const err = new Error(`附件下载失败：HTTP ${res.statusCode}`);
                err.statusCode = res.statusCode;
                err.body = Buffer.concat(chunks).toString('utf8').slice(0, 500);
                reject(err);
              });
              res.on('error', reject);
              return;
            }

            const hash = crypto.createHash('sha256');
            const out = fs.createWriteStream(tmpPath);
            let totalBytes = 0;
            let failed = false;

            const fail = (err) => {
              if (failed) return;
              failed = true;
              res.destroy();
              out.destroy();
              try {
                if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
              } catch {
                // 忽略临时文件清理异常
              }
              reject(err);
            };

            res.on('data', (chunk) => {
              if (failed) return;
              totalBytes += chunk.length;
              if (totalBytes > maxBytes) {
                const err = new Error(`附件超过单文件硬上限 ${maxBytes} 字节`);
                err.code = ERROR_CODES.ATTACHMENT_TOO_LARGE;
                fail(err);
                return;
              }
              hash.update(chunk);
              if (!out.write(chunk)) {
                res.pause();
                out.once('drain', () => res.resume());
              }
            });

            res.on('end', () => {
              if (failed) return;
              out.end(() => {
                const actualSha256 = hash.digest('hex');
                if (!expectedSha256 || !/^[0-9a-f]{64}$/i.test(String(expectedSha256))) {
                  try {
                    if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
                  } catch {
                    // 忽略临时文件清理异常
                  }
                  const err = new Error('附件缺少合法 64 位 SHA-256 预期哈希，拒绝落盘');
                  err.code = ERROR_CODES.ATTACHMENT_CHECKSUM_MISMATCH;
                  reject(err);
                  return;
                }
                if (actualSha256.toLowerCase() !== String(expectedSha256).toLowerCase()) {
                  try {
                    if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
                  } catch {
                    // 忽略临时文件清理异常
                  }
                  const err = new Error(`附件 SHA-256 校验不匹配（期望 ${expectedSha256}，实际 ${actualSha256}）`);
                  err.code = ERROR_CODES.ATTACHMENT_CHECKSUM_MISMATCH;
                  reject(err);
                  return;
                }
                replaceFileSafeSync(tmpPath, destPath);
                resolve({
                  destPath,
                  totalBytes,
                  sha256: actualSha256,
                  ingressUrl: baseUrl,
                });
              });
            });

            res.on('error', fail);
            out.on('error', fail);
          }),
        });
        return result;
      } catch (err) {
        try {
          if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
        } catch {
          // 忽略临时文件清理异常
        }
        if (
          err?.code === ERROR_CODES.ATTACHMENT_CHECKSUM_MISMATCH ||
          err?.code === ERROR_CODES.ATTACHMENT_TOO_LARGE ||
          err?.code === 'ABORT_ERR' ||
          (err?.statusCode && err.statusCode >= 400 && err.statusCode < 500)
        ) {
          throw err;
        }
        lastError = err;
        if (attempt + 1 < this.ingressUrls.length) {
          this.rotateIngress();
        }
      }
    }

    throw lastError || new Error('附件下载失败');
  }
}

/**
 * 在 Windows 及通用文件系统上带短暂重试的安全替换文件。
 */
function replaceFileSafeSync(srcPath, dstPath) {
  for (let attempt = 0; attempt <= 5; attempt += 1) {
    try {
      if (fs.existsSync(dstPath)) {
        fs.rmSync(dstPath, { force: true });
      }
      fs.renameSync(srcPath, dstPath);
      return;
    } catch (err) {
      if ((err?.code === 'EPERM' || err?.code === 'EBUSY') && attempt < 5) {
        const buf = new Int32Array(new SharedArrayBuffer(4));
        Atomics.wait(buf, 0, 0, 20);
        continue;
      }
      throw err;
    }
  }
}
