import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { getBackgroundTaskStats } from "./background-tasks.js";
import { getActiveColdWorkerCalls } from "./cold-worker-mode.js";
import { ResourceAdmissionError, type ResourceAdmissionRequest } from "./resource-admission.js";
import { bindColdResourceAdmission, withParentPressure, type ManagedResourceLease } from "./resource-admission-runtime.js";

const leaseReply = z.discriminatedUnion("ok", [
    z.object({
        ok: z.literal(true),
        leaseId: z.string().min(1),
        reservedMB: z.number().nonnegative(),
        acquiredAt: z.number().nonnegative(),
        queueWaitMs: z.number().nonnegative(),
        control: z.boolean(),
    }),
    z.object({
        ok: z.literal(false),
        code: z.enum([
            "admission_timeout", "admission_aborted", "admission_queue_full",
            "reservation_exceeds_admission_limit", "reservation_exceeds_hard_limit",
        ]),
        message: z.string(),
        queueWaitMs: z.number().nonnegative(),
        retryAfterMs: z.number().nonnegative(),
        admissionDecision: z.object({
            admissionMode: z.enum(["watermark", "fixed"]),
            startupReservedMB: z.number(),
            reservedMB: z.number(),
            protectedReservationMB: z.number(),
            physicalReservationWeight: z.number(),
            projectedPhysicalAvailableMB: z.number().nullable(),
            projectedCommitAvailableMB: z.number().nullable(),
            pressureSampleAgeMs: z.number().nullable(),
            blockedBy: z.array(z.string()),
        }).optional(),
        memoryPressure: z.object({
            activeReservedMB: z.number(),
            admissionLimitMB: z.number(),
            observedMemoryMB: z.number(),
            hardLimitMB: z.number(),
            systemAvailableMemoryMB: z.number().nullable(),
            systemHeadroomMB: z.number(),
            commitAvailableMemoryMB: z.number().nullable(),
            commitHeadroomMB: z.number(),
            commitCriticalFloorMB: z.number(),
            pressureLevel: z.enum(["green", "yellow", "red"]),
            queued: z.number(),
        }).optional(),
    }),
]);

export function registerColdWorkerControl(server: McpServer): void {
    const connection = server.server;
    const held = new Set<string>();
    let failedLeaseUpdates = false;
    connection.setRequestHandler(z.object({ method: z.literal("sandbox/cold/status") }), () => {
        const activeCalls = getActiveColdWorkerCalls();
        const runningTasks = getBackgroundTaskStats().running;
        return {
            coldProtocol: 1, activeCalls, runningTasks, heldLeases: held.size,
            canRetire: activeCalls === 0 && runningTasks === 0 && held.size === 0 && !failedLeaseUpdates,
        };
    });
    bindColdResourceAdmission(async (request: ResourceAdmissionRequest): Promise<ManagedResourceLease> => {
        const { ownerId, reservationMB, admissionBudgetMs, retryAttempt, control } = request;
        let reply: z.infer<typeof leaseReply>;
        try {
            const timeout = Math.max(15_000, Math.min(120_000, (admissionBudgetMs ?? 10_000) + 5_000));
            reply = await connection.request({
                method: "sandbox/cold/acquire",
                params: { ownerId, reservationMB, admissionBudgetMs, retryAttempt, control },
            }, leaseReply, { signal: request.signal, timeout });
        } catch {
            throw new ResourceAdmissionError("admission_aborted", "冷工作进程未收到资源许可，任务未启动。");
        }
        if (!reply.ok) {
            const error = new ResourceAdmissionError(reply.code, reply.message, reply.queueWaitMs, reply.retryAfterMs, reply.admissionDecision);
            throw withParentPressure(error, reply.memoryPressure);
        }

        const { leaseId } = reply;
        held.add(leaseId);
        let released = false;
        const notify = (action: "accepted" | "started" | "observe" | "release", memoryMB?: number): void => {
            void connection.notification({
                method: "notifications/sandbox/cold/lease",
                params: { leaseId, action, memoryMB },
            }).catch(() => { failedLeaseUpdates = true; });
        };
        notify("accepted");
        const observe = (memoryMB: number): void => {
            if (released || reply.control) return;
            if (!Number.isFinite(memoryMB) || memoryMB < 0) throw new RangeError("memoryMB must be a finite non-negative number");
            notify("observe", memoryMB);
        };
        return Object.freeze({
            reservedMB: reply.reservedMB,
            acquiredAt: reply.acquiredAt,
            control: reply.control,
            queueWaitMs: reply.queueWaitMs,
            markStarted(): void { if (!released) notify("started"); },
            observeMemoryMB: observe,
            updateObservedMemoryMB: observe,
            release(): boolean {
                if (released) return false;
                released = true;
                held.delete(leaseId);
                notify("release");
                return true;
            },
        });
    });
}
