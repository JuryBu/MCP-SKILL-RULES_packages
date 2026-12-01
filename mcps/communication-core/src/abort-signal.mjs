const noop = () => {};
const MAX_TIMER_MS = 2147483647;

function defaultTimeoutReason() {
  if (typeof DOMException === "function") {
    return new DOMException("The operation was aborted due to timeout", "TimeoutError");
  }
  const error = new Error("The operation was aborted due to timeout");
  error.name = "TimeoutError";
  return error;
}

function resolveReason(reason) {
  return typeof reason === "function" ? reason() : reason;
}

/**
 * 确定性零泄漏 AbortSignal 组合器。
 * 规避 Node v24 中 AbortSignal.any 在长生命周期 AbortSignal 上滞留
 * WeakRef 依赖表导致线性堆泄漏与 O(N^2) GC 退化的问题；
 * 所有源信号监听与内部超时定时器在 cleanup() 或触发 abort 时同步摘除。
 * 当单源信号需交给可能不清理监听的第三方 SDK（如 MCP Client）时，传 isolate: true 隔离为短命子信号。
 */
export function createLinkedAbortSignal({
  signals = [],
  timeoutMs,
  timeoutReason,
  fallbackReason,
  isolate = false,
} = {}) {
  const unique = [];
  for (const sig of signals) {
    if (sig && !unique.includes(sig)) unique.push(sig);
  }

  let hasTimeout = false;
  let boundedTimeoutMs;
  if (timeoutMs !== undefined && timeoutMs !== null && timeoutMs !== Infinity) {
    if (typeof timeoutMs !== "number" || Number.isNaN(timeoutMs)) {
      throw new RangeError("timeoutMs 必须是数字");
    }
    hasTimeout = true;
    boundedTimeoutMs = Math.min(timeoutMs, MAX_TIMER_MS);
  }

  if (unique.length === 0 && !hasTimeout) {
    return { signal: undefined, cleanup: noop, timedOut: () => false };
  }
  if (unique.length === 1 && !hasTimeout && !isolate) {
    const lone = unique[0];
    if (!lone.aborted || lone.reason !== undefined || fallbackReason === undefined) {
      return { signal: lone, cleanup: noop, timedOut: () => false };
    }
  }

  const controller = new AbortController();
  let didTimeout = false;

  for (const sig of unique) {
    if (sig.aborted) {
      const reason = sig.reason !== undefined ? sig.reason : resolveReason(fallbackReason);
      controller.abort(reason);
      return { signal: controller.signal, cleanup: noop, timedOut: () => false };
    }
  }

  if (hasTimeout && boundedTimeoutMs <= 0) {
    didTimeout = true;
    controller.abort(timeoutReason !== undefined ? resolveReason(timeoutReason) : defaultTimeoutReason());
    return { signal: controller.signal, cleanup: noop, timedOut: () => didTimeout };
  }

  let cleaned = false;
  let timer = null;
  const listeners = [];

  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    while (listeners.length > 0) {
      const entry = listeners.pop();
      entry.sig.removeEventListener("abort", entry.handler);
    }
  };

  try {
    for (const sig of unique) {
      const handler = () => {
        cleanup();
        if (!controller.signal.aborted) {
          const reason = sig.reason !== undefined ? sig.reason : resolveReason(fallbackReason);
          controller.abort(reason);
        }
      };
      sig.addEventListener("abort", handler, { once: true });
      listeners.push({ sig, handler });
    }
  } catch (error) {
    cleanup();
    throw error;
  }

  if (hasTimeout) {
    timer = setTimeout(() => {
      if (cleaned) return;
      timer = null;
      didTimeout = true;
      cleanup();
      if (!controller.signal.aborted) {
        controller.abort(timeoutReason !== undefined ? resolveReason(timeoutReason) : defaultTimeoutReason());
      }
    }, boundedTimeoutMs);
    timer.unref?.();
  }

  return {
    signal: controller.signal,
    cleanup,
    timedOut: () => didTimeout,
  };
}

export async function withLinkedAbortSignal(options, fn) {
  const linked = createLinkedAbortSignal(options);
  try {
    return await fn(linked);
  } finally {
    linked.cleanup();
  }
}
