import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { McpError, ErrorCode } from "@modelcontextprotocol/sdk/types.js";
import type { Server } from "@modelcontextprotocol/sdk/server/index.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { retireIdleReaders, sampleManagedWorkerActivity } from "./managed-worker-activity.js";

const WorkerStatus = z.object({ method: z.literal("memory-store/workerStatus") });
const OwnerParams = z.object({ expectedOwnerGeneration: z.string().min(1).optional() });
const WorkerDrain = z.object({
    method: z.literal("memory-store/workerDrain"),
    params: OwnerParams.extend({
        reason: z.string().max(1024).optional(),
        drainTimeoutMs: z.number().int().min(0).max(120_000).optional(),
    }).optional(),
});
const WorkerResume = z.object({
    method: z.literal("memory-store/workerResume"),
    params: OwnerParams.optional(),
});

export interface ManagedWorkerToolGate {
    acquire(): (() => void) | undefined;
    denied(): CallToolResult;
}

interface WorkerReadiness {
    providerReady: boolean;
    recordReady: boolean;
    closing: boolean;
}

async function verifyProviderIdle(): Promise<string[]> {
    try {
        const { readProviderControlStore } = await import("./provider-control-store.js");
        const stored = await readProviderControlStore();
        if (stored.kind !== "current") return ["providerControlUnverified"];
        const pools = Object.values(stored.state.pools);
        const reasons: string[] = [];
        if (pools.some(pool => pool.activeLeases.length > 0 || pool.breaker.probeLease !== null)) {
            reasons.push("providerActiveLease");
        }
        if (pools.some(pool => pool.uncertainLeases.length > 0)) reasons.push("providerUnknownOutcome");
        return reasons;
    } catch {
        return ["providerControlUnverified"];
    }
}

export function registerManagedWorkerControl(
    server: Server,
    readReadiness: () => WorkerReadiness,
): ManagedWorkerToolGate {
    const ownerPid = process.pid;
    const ownerGeneration = randomUUID();
    let acceptingNewWork = true;
    let inFlight = 0;
    let controlRevision = 0;

    function snapshot() {
        const readiness = readReadiness();
        const activity = sampleManagedWorkerActivity();
        const blockingReasons = [...activity.blockingReasons];
        if (inFlight > 0) blockingReasons.push("inFlight");
        if (!readiness.providerReady) blockingReasons.push("providerNotReady");
        if (!readiness.recordReady) blockingReasons.push("recordNotReady");
        if (readiness.closing) blockingReasons.push("closing");
        return {
            ownerPid, ownerGeneration,
            acceptingNewWork: acceptingNewWork && !readiness.closing,
            providerReady: readiness.providerReady,
            recordReady: readiness.recordReady,
            inFlight,
            ...activity.counts,
            nextWakeAtMs: activity.nextWakeAtMs,
            canDrain: blockingReasons.length === 0,
            blockingReasons,
            pendingTaskIds: activity.pendingTaskIds,
            unknownOutcomeTaskIds: activity.unknownOutcomeTaskIds,
        };
    }

    function assertOwner(expected?: string) {
        if (expected !== undefined && expected !== ownerGeneration) {
            throw new McpError(ErrorCode.InvalidParams, "WORKER_GENERATION_MISMATCH", { ownerPid, ownerGeneration });
        }
    }

    server.setRequestHandler(WorkerStatus, async () => snapshot());
    server.setRequestHandler(WorkerResume, async request => {
        assertOwner(request.params?.expectedOwnerGeneration);
        if (readReadiness().closing) throw new McpError(ErrorCode.InvalidRequest, "WORKER_CLOSING");
        ++controlRevision;
        acceptingNewWork = true;
        return snapshot();
    });
    server.setRequestHandler(WorkerDrain, async request => {
        assertOwner(request.params?.expectedOwnerGeneration);
        const revision = ++controlRevision;
        acceptingNewWork = false;
        void retireIdleReaders().catch(error => console.error("[memory-store] idle reader retirement failed", error));
        const deadline = performance.now() + (request.params?.drainTimeoutMs ?? 5_000);
        let status = snapshot();
        while (!status.canDrain && revision === controlRevision && performance.now() < deadline) {
            await delay(Math.min(50, Math.max(1, deadline - performance.now())));
            status = snapshot();
        }
        const providerReasons = status.canDrain && revision === controlRevision ? await verifyProviderIdle() : [];
        status = snapshot();
        const current = revision === controlRevision && !acceptingNewWork;
        const blockingReasons = [...status.blockingReasons, ...providerReasons];
        if (!current) blockingReasons.push("drainSuperseded");
        const canShutdown = current && blockingReasons.length === 0 && status.canDrain;
        return {
            ownerPid, ownerGeneration, drained: canShutdown, canShutdown,
            blockingReasons,
            pendingTaskIds: status.pendingTaskIds,
            unknownOutcomeTaskIds: status.unknownOutcomeTaskIds,
            nextWakeAtMs: status.nextWakeAtMs,
            wakeOwner: status.nextWakeAtMs === null ? null : "node",
        };
    });

    return {
        acquire() {
            if (!acceptingNewWork || readReadiness().closing) return undefined;
            inFlight++;
            return () => { inFlight--; };
        },
        denied() {
            return {
                isError: true,
                content: [{ type: "text", text: "WORKER_DRAINING：Node 正在排空，本次调用尚未受理。" }],
                _meta: { "memory-store/worker": { code: "WORKER_DRAINING", accepted: false, ownerPid, ownerGeneration } },
            };
        },
    };
}
