export const coldWorkerMode = process.env.SANDBOX_COLD_WORKER_MODE === "1"
    && process.argv[2] === "--sandbox-cold-worker";

let activeCalls = 0;

export function getActiveColdWorkerCalls(): number {
    return activeCalls;
}

export function trackColdWorkerCall<Arguments extends unknown[], Result>(
    handler: (...args: Arguments) => Promise<Result>,
): (...args: Arguments) => Promise<Result> {
    if (!coldWorkerMode) return handler;
    return async (...args) => {
        activeCalls++;
        try {
            return await handler(...args);
        } finally {
            activeCalls--;
        }
    };
}
