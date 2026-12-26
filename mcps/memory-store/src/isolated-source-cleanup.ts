import type { ChildProcess } from "node:child_process";
import { holdManagedWorkerUnverifiedCleanup } from "./managed-worker-activity.js";

export interface WindowsIsolatedSourceJobReceipt {
    readonly kind: "windows-job-empty";
    readonly owner: ChildProcess;
}

export type VerifyWindowsIsolatedSourceJob = (owner: ChildProcess) => Promise<WindowsIsolatedSourceJobReceipt | undefined>;

export function observeWindowsIsolatedSourceCleanup(owner: ChildProcess, verify?: VerifyWindowsIsolatedSourceJob): () => void {
    let release: (() => void) | undefined;
    return () => {
        if (release) return;
        release = holdManagedWorkerUnverifiedCleanup("isolatedSourceTreeUnverified");
        if (!verify) return;
        void Promise.resolve().then(() => verify(owner)).then(receipt => {
            if (receipt?.kind === "windows-job-empty" && receipt.owner === owner) release?.();
        }).catch(() => undefined);
    };
}

export function hasIsolatedSourceExited(child: ChildProcess): boolean {
    return child.exitCode !== null || child.signalCode !== null;
}

export async function waitForIsolatedSourceExit(child: ChildProcess, timeoutMs = 250): Promise<boolean> {
    if (hasIsolatedSourceExited(child)) return true;
    return new Promise<boolean>(resolve => {
        let settled = false;
        const finish = (): void => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            child.removeListener("exit", finish);
            resolve(hasIsolatedSourceExited(child));
        };
        const timer = setTimeout(finish, timeoutMs);
        child.once("exit", finish);
        if (hasIsolatedSourceExited(child)) finish();
    });
}

export function afterIsolatedSourceExitAndStderrDrained(child: ChildProcess, finish: (code: number | null, signal: NodeJS.Signals | null) => void): () => void {
    let disposed = false;
    let stopDraining = () => {};
    const dispose = () => {
        disposed = true;
        child.removeListener("exit", exited);
        stopDraining();
    };
    const exited = (code: number | null, signal: NodeJS.Signals | null): void => {
        if (disposed) return;
        const drained = () => {
            if (disposed) return;
            dispose();
            finish(code, signal);
        };
        const stream = child.stderr;
        if (!stream || stream.destroyed || stream.readableEnded) { drained(); return; }
        const timer = setTimeout(() => { stream.destroy(); drained(); }, 250);
        stopDraining = () => {
            clearTimeout(timer);
            stream.removeListener("close", drained);
        };
        stream.once("close", drained);
    };
    if (hasIsolatedSourceExited(child)) queueMicrotask(() => exited(child.exitCode, child.signalCode));
    else child.once("exit", exited);
    return dispose;
}
