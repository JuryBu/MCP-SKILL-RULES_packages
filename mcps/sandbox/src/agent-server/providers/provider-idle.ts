import { ProviderFault } from './types.js';

export const DEFAULT_PROVIDER_SEMANTIC_IDLE_MS = 600_000;

export function watchProviderContent(requestTimeoutMs: number, parent?: AbortSignal,
    idleMs = DEFAULT_PROVIDER_SEMANTIC_IDLE_MS) {
    if (!Number.isSafeInteger(idleMs) || idleMs < 1 || idleMs > 2_147_483_647) {
        throw new ProviderFault('E_NETWORK_CONFIGURATION', '模型内容等待时限必须为有效的正整数毫秒数', { acceptance: 'not_sent' });
    }
    const own = new AbortController();
    const signal = parent ? AbortSignal.any([parent, own.signal]) : own.signal;
    const requestDeadline = performance.now() + requestTimeoutMs;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let seenContent = false;
    let timedOut = false;
    const clear = (): void => {
        if (timer !== undefined) clearTimeout(timer);
        timer = undefined;
    };
    const arm = (): void => {
        clear();
        if (signal.aborted || !(performance.now() + idleMs < requestDeadline)) return;
        timer = setTimeout(() => {
            timer = undefined;
            if (signal.aborted || performance.now() >= requestDeadline) return;
            timedOut = true;
            own.abort();
        }, idleMs);
    };
    signal.addEventListener('abort', clear, { once: true });
    arm();
    return {
        signal,
        observeContent(): void {
            if (signal.aborted) return;
            seenContent = true;
            arm();
        },
        get timeoutCode(): 'E_PROVIDER_FIRST_CONTENT_TIMEOUT' | 'E_PROVIDER_SEMANTIC_IDLE' | undefined {
            return timedOut && !parent?.aborted
                ? seenContent ? 'E_PROVIDER_SEMANTIC_IDLE' : 'E_PROVIDER_FIRST_CONTENT_TIMEOUT'
                : undefined;
        },
        close(): void {
            clear();
            signal.removeEventListener('abort', clear);
        },
    };
}
