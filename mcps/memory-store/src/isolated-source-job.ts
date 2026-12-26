import path from "node:path";
import { createIsolatedSourceFrameWriter, isolatedSourceJobMarker, readIsolatedSourceFrames } from "./isolated-source-job-protocol.js";
import { spawnWindowsJobProcess, WindowsJobIncompleteError, WindowsJobLaunchInterruptedError, type WindowsJobProcess } from "./windows-job-process.js";

interface IsolatedSourceJobControl {
    signal?: AbortSignal;
    stopped(): Error | undefined;
    aborted(): Error;
    shutdown(): Error;
    hold(close: () => Promise<void>): () => void;
    onMessage(message: unknown): void;
}

function jobError(code: string, message: string, cause?: unknown): Error {
    return Object.assign(new Error(message, { cause }), { code });
}

function cleanupError(error: unknown, originalFailure?: Error): Error {
    const detail = (error instanceof Error ? error.message : String(error)).slice(-1500);
    return Object.assign(jobError("SOURCE_WORKER_CLEANUP", `History source Windows Job failed: ${detail}`, error), { originalFailure });
}

export async function runWindowsIsolatedSourceJob(entry: string, execArgv: string[], request: () => unknown,
    control: IsolatedSourceJobControl): Promise<{ exitCode: number | null; stderr: string }> {
    const cancellation = new AbortController();
    let failure: Error | undefined;
    let stderr = "";
    let finish!: () => void;
    const finished = new Promise<void>(resolve => { finish = resolve; });
    const stop = (reason: Error): void => {
        if (failure) return;
        failure = reason;
        cancellation.abort(reason);
    };
    const interrupt = (): void => {
        try { const reason = control.stopped(); if (reason) stop(reason); }
        catch (error) { stop(error instanceof Error ? error : new Error(String(error))); }
    };
    const abort = () => stop(control.aborted());
    const release = control.hold(async () => { stop(control.shutdown()); await finished; });
    const timer = setInterval(interrupt, 25);
    timer.unref();
    control.signal?.addEventListener("abort", abort, { once: true });
    try {
        interrupt();
        if (failure) throw failure;
        let job: WindowsJobProcess;
        try {
            job = await spawnWindowsJobProcess(process.execPath, [...execArgv, entry, isolatedSourceJobMarker], {
                cwd: path.dirname(entry), env: process.env, signal: cancellation.signal,
            });
        } catch (error) {
            if (error instanceof WindowsJobLaunchInterruptedError && !error.cleanupVerified) throw cleanupError(error, failure);
            throw failure ?? cleanupError(error);
        }
        const protocolFailure = (error: Error): void => stop(jobError("SOURCE_WORKER_PROTOCOL", error.message, error));
        job.stderr.on("data", chunk => { stderr = (stderr + String(chunk)).slice(-4000); });
        job.stderr.on("error", protocolFailure);
        job.stdin.on("error", protocolFailure);
        readIsolatedSourceFrames(job.stdout, message => { if (!failure) control.onMessage(message); }, protocolFailure);
        const stopInput = () => { job.stdin.destroy(); };
        cancellation.signal.addEventListener("abort", stopInput, { once: true });
        let sent = false;
        try {
            interrupt();
            if (cancellation.signal.aborted) stopInput();
            const send = async () => {
                if (failure) return;
                await createIsolatedSourceFrameWriter(job.stdin)(request());
                sent = true;
                if (!job.stdin.destroyed && !job.stdin.writableEnded) job.stdin.end();
            };
            void send().catch(error => protocolFailure(error instanceof Error ? error : new Error(String(error))));
            const result = await job.completion.catch(error => {
                if (error instanceof WindowsJobIncompleteError) {
                    throw failure ?? jobError("SOURCE_WORKER_EXIT", `History source output was incomplete: ${error.message}`, error);
                }
                throw cleanupError(error, failure);
            });
            interrupt();
            if (failure) throw failure;
            if (result.cancelled) throw jobError("SOURCE_WORKER_EXIT", "History source Windows Job was cancelled before completion");
            if (!sent) throw jobError("SOURCE_WORKER_PROTOCOL", "History source exited before its request frame was written");
            return { exitCode: result.exitCode, stderr };
        } finally {
            cancellation.signal.removeEventListener("abort", stopInput);
        }
    } finally {
        clearInterval(timer);
        control.signal?.removeEventListener("abort", abort);
        release();
        finish();
    }
}
