import { setTimeout as delay } from "node:timers/promises";
import { canKeepIdleService } from "../resource-admission-runtime.js";
import { OpenCodeFault } from "./contract.js";
import { startServer, type Boot, type OpenCodeProcess } from "./native.js";

interface Slot {
    pending: Promise<OpenCodeProcess>;
    startup: AbortController;
    child?: OpenCodeProcess;
    clients: number;
    stopping?: Promise<void>;
    timer?: NodeJS.Timeout;
    idleGeneration?: symbol;
    idleMs: number;
}

export class OpenCodePool {
    private slots = new Map<string, Slot>();
    private readonly draining = new Map<Slot, string>();
    private readonly retirements = new Set<Promise<void>>();
    private closing = false;

    constructor(private readonly boot: (options: Boot) => Promise<OpenCodeProcess> = startServer,
        private readonly idleMs = 60_000,
        private readonly keepIdle: () => boolean = canKeepIdleService) {}

    private stopSlot(key: string, slot: Slot): Promise<void> {
        if (slot.stopping) return slot.stopping;
        if (this.slots.get(key) === slot) this.slots.delete(key);
        this.draining.delete(slot);
        clearTimeout(slot.timer);
        slot.idleGeneration = undefined;
        const stopped: Promise<void> = slot.pending.then(child => child.stop(), () => {}).finally(() => {
            this.retirements.delete(stopped);
        });
        slot.stopping = stopped;
        this.retirements.add(stopped);
        if (!slot.child) slot.startup.abort();
        return stopped;
    }

    private async dropIdle(except?: Slot): Promise<void> {
        const retiring = [];
        for (const [key, slot] of this.slots) {
            if (slot === except || slot.clients || !slot.child) continue;
            retiring.push(this.stopSlot(key, slot));
        }
        await Promise.all(retiring);
    }

    private async bootWithRetry(input: Boot) {
        for (let attempts = 0; ; attempts++) {
            input.signal.throwIfAborted();
            try { return await this.boot(input); }
            catch (error) {
                const code = (error as { code?: string })?.code;
                const retryable = error instanceof OpenCodeFault && error.retryable
                    || code === "admission_timeout" || code === "admission_queue_full";
                if (!retryable || attempts >= 1 || input.signal.aborted || this.closing) throw error;
                const retryAfterMs = Math.max(Number((error as { retryAfterMs?: number })?.retryAfterMs) || 0, 800 + Math.floor(Math.random() * 400));
                if (retryAfterMs > 30_000) throw error;
                input.retry({ reason: "服务尚未启动，再试一次", retryAfterMs, retryNumber: 1 });
                await delay(retryAfterMs, undefined, { signal: input.signal });
            }
        }
    }

    async use<Result>(key: string, standalone: boolean, options: Boot, work: (server: OpenCodeProcess, reused: boolean) => Promise<Result>) {
        if (this.closing) throw new OpenCodeFault("OPENCODE_STOPPING", "OpenCode 入口正在关闭。", "稍后再试，本次没有发送。");
        let slot = this.slots.get(key);
        let reused = true;
        if (!slot || slot.child && !slot.child.alive) {
            await this.dropIdle();
            options.signal.throwIfAborted();
            slot = this.slots.get(key);
            if (!slot || slot.child && !slot.child.alive) {
                if (this.closing) throw new OpenCodeFault("OPENCODE_STOPPING", "OpenCode 入口正在关闭。", "请稍后再试。", true);
                const startup = new AbortController();
                let booting = true;
                const duringBoot = <Value>(report: (value: Value) => void) => (value: Value) => {
                    if (booting && !options.signal.aborted && !startup.signal.aborted && !this.closing) report(value);
                };
                const pending = Promise.resolve().then(() => this.bootWithRetry({ ...options, signal: startup.signal,
                    retry: duringBoot(options.retry), onPhase: duringBoot(options.onPhase),
                })).finally(() => { booting = false; });
                slot = { startup, pending, clients: 0, idleMs: standalone ? 0 : this.idleMs };
                this.slots.set(key, slot);
                void pending.catch(() => {
                    if (this.slots.get(key)?.pending === pending) this.slots.delete(key);
                });
                reused = false;
            }
        }
        clearTimeout(slot.timer);
        slot.idleGeneration = undefined;
        slot.clients++;
        const current = slot;
        try {
            let aborted: (() => void) | undefined;
            const cancelled = new Promise<never>((_, reject) => {
                aborted = () => reject(options.signal.reason);
                options.signal.addEventListener("abort", aborted, { once: true });
                if (options.signal.aborted) aborted();
            });
            const server = await Promise.race([current.pending, cancelled]).finally(() => {
                if (aborted) options.signal.removeEventListener("abort", aborted);
            });
            current.child = server;
            options.signal.throwIfAborted();
            if (this.closing || !server.alive) throw new OpenCodeFault("OPENCODE_OFFLINE", "专属服务已经退出。", "这条提问没有发送。");
            return await work(server, reused);
        } catch (error) {
            if (error instanceof OpenCodeFault && (error.code === "OPENCODE_TOOL_POLICY" || error.code === "OPENCODE_POLICY_CHANGED")) {
                if (this.slots.get(key) === current) this.slots.delete(key);
                current.idleMs = 0;
                if (current.clients > 1 && !current.stopping) this.draining.set(current, key);
            }
            throw error;
        } finally {
            current.clients--;
            if (!current.clients) {
                const retire = async () => {
                    if (current.clients) return;
                    await this.stopSlot(key, current);
                };
                if (this.closing || !current.child?.alive || current.idleMs === 0 || !this.keepIdle()) await retire();
                else {
                    const until = performance.now() + current.idleMs;
                    const generation = Symbol();
                    current.idleGeneration = generation;
                    const stillIdle = () => !current.clients && current.idleGeneration === generation && this.slots.get(key) === current;
                    const check = async () => {
                        if (!stillIdle()) return;
                        const allowed = !current.child?.probeIdle || await current.child.probeIdle().catch(() => false);
                        if (!stillIdle()) return;
                        const remaining = until - performance.now();
                        if (!allowed || remaining <= 0 || !this.keepIdle()) return retire();
                        current.timer = setTimeout(schedule, Math.min(5_000, Math.ceil(remaining))).unref();
                    };
                    const schedule = () => { void check().catch(() => {}); };
                    schedule();
                    await this.dropIdle(current);
                }
            }
        }
    }

    get size() { return this.slots.size; }

    async close(): Promise<void> {
        this.closing = true;
        for (const [key, slot] of this.slots) this.stopSlot(key, slot);
        for (const [slot, key] of this.draining) this.stopSlot(key, slot);
        await Promise.allSettled(this.retirements);
    }
}
