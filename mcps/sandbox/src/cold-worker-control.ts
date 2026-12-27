import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { getBackgroundTaskStats } from "./background-tasks.js";
import { getActiveColdWorkerCalls } from "./cold-worker-mode.js";
import { activeOpenCodeTasks } from "./tools/opencode.js";
import { ResourceAdmissionError, type ResourceAdmissionRequest } from "./resource-admission.js";
import { bindColdResourceAdmission, withParentPressure, type ManagedResourceLease } from "./resource-admission-runtime.js";

function normalizeDecisionUnits(value: unknown): unknown {
    if (!value || typeof value !== "object" || Array.isArray(value)) return value;
    const decision: Record<string, unknown> = { ...value };
    for (const field of ["startupReserved", "reserved", "protectedReservation", "projectedPhysicalAvailable", "projectedCommitAvailable"]) {
        const legacy = field + "Mb";
        const current = field + "MB";
        if (!Object.hasOwn(decision, legacy)) continue;
        if (Object.hasOwn(decision, current) && decision[current] !== decision[legacy]) return null;
        decision[current] = decision[legacy];
    }
    return decision;
}

const leaseReply = z.discriminatedUnion("ok", [
    z.object({
        ok: z.literal(true),
        leaseId: z.string().min(1),
        reservedMB: z.number().nonnegative(),
        acquiredAt: z.number().nonnegative(),
        queueWaitMs: z.number().nonnegative(),
        control: z.boolean(),
        pressureProbe: z.boolean().optional(),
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
        admissionDecision: z.preprocess(normalizeDecisionUnits, z.object({
            admissionMode: z.enum(["watermark", "fixed"]),
            startupReservedMB: z.number(),
            reservedMB: z.number(),
            protectedReservationMB: z.number(),
            physicalReservationWeight: z.number(),
            projectedPhysicalAvailableMB: z.number().nullable(),
            projectedCommitAvailableMB: z.number().nullable(),
            pressureSampleAgeMs: z.number().nullable(),
            blockedBy: z.array(z.string()),
        })).optional(),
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
    const releasedLeaseIds = new Set<string>();
    connection.setRequestHandler(z.object({ method: z.literal("sandbox/cold/status") }), () => {
        const activeCalls = getActiveColdWorkerCalls();
        const runningTasks = getBackgroundTaskStats().running + activeOpenCodeTasks();
        return {
            coldProtocol: 1, activeCalls, runningTasks, heldLeases: held.size,
            canRetire: activeCalls === 0 && runningTasks === 0 && held.size === 0,
            releasedLeaseIds: [...releasedLeaseIds],
        };
    });
    bindColdResourceAdmission(async (request: ResourceAdmissionRequest): Promise<ManagedResourceLease> => {
        const { ownerId, reservationMB, admissionBudgetMs, retryAttempt, control } = request;
        if (reservationMB !== undefined && (!Number.isFinite(reservationMB) || reservationMB <= 0 || reservationMB > Number.MAX_SAFE_INTEGER)) {
            throw new RangeError("reservationMB 必须是正的有限内存估计。");
        }
        let result: unknown;
        try {
            const timeout = Math.max(15_000, Math.min(120_000, (admissionBudgetMs ?? 10_000) + 5_000));
            result = await connection.request({
                method: "sandbox/cold/acquire",
                params: { ownerId, reservationMB: reservationMB === undefined ? undefined : Math.ceil(reservationMB), admissionBudgetMs, retryAttempt, control },
            }, z.unknown(), { signal: request.signal, timeout });
        } catch {
            if (!request.signal?.aborted) throw new ResourceAdmissionError("admission_transport_failed", "未收到主进程的资源许可回复，任务未启动。");
            throw new ResourceAdmissionError("admission_aborted", "冷工作进程未收到资源许可，任务未启动。");
        }
        const checked = leaseReply.safeParse(result);
        if (!checked.success) throw new ResourceAdmissionError("admission_invalid_reply", "收到的资源许可回复格式不匹配，任务未启动。");
        const reply = checked.data;
        if (!reply.ok) {
            const error = new ResourceAdmissionError(reply.code, reply.message, reply.queueWaitMs, reply.retryAfterMs, reply.admissionDecision);
            throw withParentPressure(error, reply.memoryPressure);
        }

        const { leaseId } = reply;
        held.add(leaseId);
        let released = false;
        const notify = async (action: "accepted" | "started" | "observe" | "release", memoryMB?: number) => connection.notification({
            method: "notifications/sandbox/cold/lease",
            params: { leaseId, action, memoryMB },
        });
        const release = (): boolean => {
            if (released) return false;
            released = true;
            held.delete(leaseId);
            releasedLeaseIds.add(leaseId);
            void notify("release").then(() => releasedLeaseIds.delete(leaseId), () => {});
            return true;
        };
        const deadline = AbortSignal.timeout(8_000);
        const signal = request.signal ? AbortSignal.any([deadline, request.signal]) : deadline;
        let interrupt: (() => void) | undefined;
        try {
            signal.throwIfAborted();
            const cancelled = new Promise<never>((_resolve, reject) => {
                interrupt = () => reject(signal.reason);
                signal.addEventListener("abort", interrupt, { once: true });
            });
            await Promise.race([notify("accepted"), cancelled]);
            signal.throwIfAborted();
        } catch {
            release();
            if (request.signal?.aborted) throw new ResourceAdmissionError("admission_aborted", "等待资源许可确认时已取消，任务未启动。");
            throw new ResourceAdmissionError("admission_transport_failed", "未能向主进程确认资源许可，任务未启动。");
        } finally {
            if (interrupt) signal.removeEventListener("abort", interrupt);
        }
        const probeIdle = reply.pressureProbe ? async () => {
            if (released) return false;
            const response = await connection.request({ method: "sandbox/cold/pressure" },
                z.object({ keepIdle: z.boolean() }), { timeout: 1_500 });
            return response.keepIdle;
        } : undefined;
        const observe = (memoryMB: number): void => {
            if (released || reply.control) return;
            if (!Number.isFinite(memoryMB) || memoryMB < 0) throw new RangeError("memoryMB must be a finite non-negative number");
            void notify("observe", memoryMB).catch(() => {});
        };
        return Object.freeze({
            reservedMB: reply.reservedMB,
            acquiredAt: reply.acquiredAt,
            control: reply.control,
            queueWaitMs: reply.queueWaitMs,
            markStarted(): void { if (!released) void notify("started").catch(() => {}); },
            observeMemoryMB: observe,
            updateObservedMemoryMB: observe,
            probeIdle,
            release,
        });
    });
}
