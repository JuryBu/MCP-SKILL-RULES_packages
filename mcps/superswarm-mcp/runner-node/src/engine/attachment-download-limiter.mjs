/**
 * SuperSwarm MCP Runner 全机回退附件网络下载并发节流器。
 *
 * 设计目标：
 * - 防止多槽同时派发携带大体积附件（如 10+ MiB 扫描 PDF）的任务时，并发冲满跨机隧道
 *   拖垮心跳（/runner/v1/heartbeat）与门控（/runner/v1/begin_send）引发连锁超时；
 * - 区分大附件（> largeThresholdBytes 或未知体积，Fail-Safe 按大附件限流）与小附件（已知体积 <= 阈值）：
 *   全机总并发 <= maxTotalConcurrency（默认 2），其中大附件并发 <= maxLargeConcurrency（默认 1）；
 * - 单队列 FIFO 扫描放行：既保证大附件不会被连续小附件饥饿，又保证 1 条大附件在飞时小附件可利用
 *   剩余总并发槽位快速放行；支持 AbortSignal 立即退队（含同源 signal 同步 release 交错防护）与幂等释放。
 */

import { DEFAULTS } from '../constants.mjs';

function isExplicitNumericValue(v) {
  return v !== null && v !== undefined && v !== '' && typeof v !== 'boolean';
}

function createAbortError() {
  const abortErr = new Error('附件下载排队已被主动中止');
  abortErr.code = 'ABORT_ERR';
  abortErr.downloadAttempts = 0;
  return abortErr;
}

/**
 * 依据附件声明的字节数划分网络下载规格：
 * 仅当存在明确有限非负整数（排除 null / 空串 / boolean）且 <= largeThresholdBytes 时归为 'small'，
 * 其余（含未知体积）一律保守归为 'large'。
 */
export function classifyAttachmentDownloadSizeClass(
  attachment,
  largeThresholdBytes = DEFAULTS.ATTACHMENT_DOWNLOAD_LARGE_THRESHOLD_BYTES,
) {
  const threshold = isExplicitNumericValue(largeThresholdBytes) &&
    Number.isFinite(Number(largeThresholdBytes)) &&
    Number(largeThresholdBytes) >= 0
    ? Number(largeThresholdBytes)
    : DEFAULTS.ATTACHMENT_DOWNLOAD_LARGE_THRESHOLD_BYTES;
  const rawSize = attachment?.total_bytes ?? attachment?.size_bytes ?? attachment?.size ?? null;
  if (!isExplicitNumericValue(rawSize)) {
    return 'large';
  }
  const parsed = Number(rawSize);
  if (!Number.isInteger(parsed) || parsed < 0) {
    return 'large';
  }
  return parsed <= threshold ? 'small' : 'large';
}

export class AttachmentDownloadLimiter {
  constructor({
    maxTotalConcurrency = DEFAULTS.ATTACHMENT_DOWNLOAD_MAX_GLOBAL_CONCURRENCY,
    maxLargeConcurrency = DEFAULTS.ATTACHMENT_DOWNLOAD_MAX_LARGE_CONCURRENCY,
  } = {}) {
    const parsedTotal = isExplicitNumericValue(maxTotalConcurrency) ? Number(maxTotalConcurrency) : NaN;
    const parsedLarge = isExplicitNumericValue(maxLargeConcurrency) ? Number(maxLargeConcurrency) : NaN;
    this.maxTotalConcurrency = Number.isInteger(parsedTotal) && parsedTotal >= 1
      ? Math.min(parsedTotal, 16)
      : DEFAULTS.ATTACHMENT_DOWNLOAD_MAX_GLOBAL_CONCURRENCY;
    const boundedLarge = Number.isInteger(parsedLarge) && parsedLarge >= 1
      ? parsedLarge
      : DEFAULTS.ATTACHMENT_DOWNLOAD_MAX_LARGE_CONCURRENCY;
    this.maxLargeConcurrency = Math.min(this.maxTotalConcurrency, boundedLarge);

    this.totalInFlight = 0;
    this.largeInFlight = 0;
    this.waitQueue = [];
  }

  getStats() {
    return {
      totalInFlight: this.totalInFlight,
      largeInFlight: this.largeInFlight,
      queued: this.waitQueue.length,
      maxTotalConcurrency: this.maxTotalConcurrency,
      maxLargeConcurrency: this.maxLargeConcurrency,
    };
  }

  _createRelease(isLarge) {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.totalInFlight = Math.max(0, this.totalInFlight - 1);
      if (isLarge) {
        this.largeInFlight = Math.max(0, this.largeInFlight - 1);
      }
      this._drain();
    };
  }

  _canAcquireImmediately(isLarge) {
    if (this.totalInFlight >= this.maxTotalConcurrency) {
      return false;
    }
    if (isLarge) {
      if (this.largeInFlight >= this.maxLargeConcurrency) {
        return false;
      }
      return !this.waitQueue.some((w) => !w.settled && !w.signal?.aborted && w.isLarge);
    }
    for (const w of this.waitQueue) {
      if (w.settled || w.signal?.aborted) continue;
      if (!w.isLarge) return false;
      if (w.isLarge && this.largeInFlight < this.maxLargeConcurrency) return false;
    }
    return true;
  }

  _drain() {
    if (this.waitQueue.length === 0 || this.totalInFlight >= this.maxTotalConcurrency) {
      return;
    }
    let idx = 0;
    while (idx < this.waitQueue.length && this.totalInFlight < this.maxTotalConcurrency) {
      const waiter = this.waitQueue[idx];
      if (waiter.settled) {
        this.waitQueue.splice(idx, 1);
        continue;
      }
      if (waiter.signal?.aborted) {
        // 同源 AbortSignal 触发且前序监听同步 release() 时，严禁向已中止 waiter 授予槽位造成泄露
        this.waitQueue.splice(idx, 1);
        waiter.settled = true;
        if (waiter.onAbort) {
          waiter.signal.removeEventListener('abort', waiter.onAbort);
        }
        waiter.reject(createAbortError());
        continue;
      }
      if (waiter.isLarge) {
        if (this.largeInFlight < this.maxLargeConcurrency) {
          this.waitQueue.splice(idx, 1);
          this._grantWaiter(waiter);
          continue;
        }
        // 大附件槽已满时允许后续小附件使用剩余总并发槽位，绝不互相死等
        idx += 1;
        continue;
      }
      this.waitQueue.splice(idx, 1);
      this._grantWaiter(waiter);
    }
  }

  _grantWaiter(waiter) {
    waiter.settled = true;
    if (waiter.signal && waiter.onAbort) {
      waiter.signal.removeEventListener('abort', waiter.onAbort);
    }
    this.totalInFlight += 1;
    if (waiter.isLarge) {
      this.largeInFlight += 1;
    }
    waiter.resolve(this._createRelease(waiter.isLarge));
  }

  acquire(sizeClass = 'large', { signal = null } = {}) {
    const isLarge = sizeClass !== 'small';
    if (signal?.aborted) {
      return Promise.reject(createAbortError());
    }
    if (this._canAcquireImmediately(isLarge)) {
      this.totalInFlight += 1;
      if (isLarge) {
        this.largeInFlight += 1;
      }
      return Promise.resolve(this._createRelease(isLarge));
    }

    return new Promise((resolve, reject) => {
      const waiter = {
        isLarge,
        signal,
        settled: false,
        resolve,
        reject,
        onAbort: null,
      };
      if (signal) {
        waiter.onAbort = () => {
          if (waiter.settled) return;
          waiter.settled = true;
          const pos = this.waitQueue.indexOf(waiter);
          if (pos !== -1) {
            this.waitQueue.splice(pos, 1);
          }
          reject(createAbortError());
          this._drain();
        };
        signal.addEventListener('abort', waiter.onAbort, { once: true });
      }
      this.waitQueue.push(waiter);
    });
  }

  async run(sizeClass, fn, { signal = null } = {}) {
    const release = await this.acquire(sizeClass, { signal });
    try {
      if (signal?.aborted) {
        throw createAbortError();
      }
      return await fn();
    } finally {
      release();
    }
  }
}
