import http from "node:http";
import https from "node:https";
import { serialize } from "node:v8";
import type { IsolatedSourceOperation, SourcePatch } from "./conversation-isolated-source.js";
import { isIsolatedSourceJobWorker, readIsolatedSourceFrames, reserveIsolatedSourceProtocolOutput } from "./isolated-source-job-protocol.js";

const jobMode = isIsolatedSourceJobWorker();
const jobSend = jobMode ? reserveIsolatedSourceProtocolOutput(process.stdout, process.stderr) : undefined;

const send = jobSend ?? ((message: unknown): Promise<void> => new Promise((resolve, reject) => {
    if (!process.send || !process.connected) return reject(new Error("Source worker parent disconnected"));
    process.send(message, error => error ? reject(error) : resolve());
}));

async function publish(value: any, location: (string | number)[] = [], channel: "patch" | "checkpoint-patch" = "patch"): Promise<void> {
    const patch = (type: SourcePatch["type"], value: unknown, path = location) => send({ type: channel, patch: { type, path, value } });
    if (typeof value === "string" && value.length > 65536) {
        await patch("set", "");
        for (let offset = 0; offset < value.length; offset += 65536) await patch("text", value.slice(offset, offset + 65536));
    } else if (Array.isArray(value)) {
        await patch("set", []);
        let batch: any[] = [];
        let bytes = 0;
        for (const [index, item] of value.entries()) {
            const size = serialize(item).byteLength;
            if (batch.length && (bytes + size > 512 * 1024 || batch.length >= 64)) {
                await patch("append", batch); batch = []; bytes = 0;
            }
            if (size > 512 * 1024) {
                await publish(item, [...location, index], channel);
            } else { batch.push(item); bytes += size; }
        }
        if (batch.length) await patch("append", batch);
    } else if (value && typeof value === "object") {
        await patch("set", {});
        for (const [key, item] of Object.entries(value)) await publish(item, [...location, key], channel);
    } else await patch("set", value);
}

async function execute(operation: IsolatedSourceOperation, payload: any, deadlineAt: number, signal: AbortSignal, isCancelled: () => boolean): Promise<unknown> {
    if (operation === "corpus-action") {
        const params = payload?.params;
        if (params?.action !== "read_hit" && params?.action !== "read_fast") throw new Error("Isolated corpus-action only supports read_hit/read_fast");
        const { runCorpusAction } = await import("./tools/conversation-corpus-tool.js");
        return runCorpusAction(params, undefined, true);
    }
    if (operation === "conversation-export") {
        const { executeConversationSourceExport } = await import("./conversation-scoped-export.js");
        return executeConversationSourceExport(payload, { deadlineAt, isCancelled,
            onProgress: progress => { void send({ type: "progress", progress }).catch(() => undefined); } });
    }
    if (operation === "guard-record") {
        const { getConversationExecutionRecord } = await import("./guard-engine.js");
        return getConversationExecutionRecord(payload.conversationId, payload.startRound, payload.charBudget, payload.dataChain, { deadlineAt, isCancelled, allowUnavailable: payload.allowUnavailable, cacheOnly: payload.cacheOnly });
    }
    if (operation === "candidates") {
        const { listConversationCandidates } = await import("./conversation-filter.js");
        let pending = Promise.resolve();
        const result = await listConversationCandidates({ ...payload, deadlineAt, isCancelled, signal,
            onCheckpoint: (value: unknown) => {
                if (isCancelled()) return pending;
                const snapshot = structuredClone(value);
                pending = pending.then(async () => {
                    if (isCancelled()) return;
                    await publish(snapshot, [], "checkpoint-patch");
                    await send({ type: "checkpoint-complete" });
                }).catch(() => undefined);
                return pending;
            },
        });
        await pending.catch(() => undefined);
        return result;
    }
    if (operation.startsWith("devin-")) {
        const options = { ...payload.options, deadlineMs: deadlineAt, isCancelled, signal };
        const sqlite = await import("./devin-sqlite.js");
        if (operation === "devin-discover") return sqlite.discoverDevinConversations(options);
        if (operation === "devin-list") return sqlite.listDevinConversations(options);
        if (operation === "devin-identities") return sqlite.listDevinConversationIdentities(options);
        if (operation === "devin-resolve") return sqlite.resolveDevinConversation(payload.id, options);
        if (operation === "devin-raw") return sqlite.readDevinRawConversation(payload.id, options);
        if (operation === "devin-fingerprint") return sqlite.fingerprintDevinConversation(payload.id, options);
        const { readDevinConversation } = await import("./devin-conversation.js");
        return readDevinConversation(payload.id, options);
    }
    const { createHostCorpusProvider } = await import("./conversation-corpus-reader-hosts.js");
    const provider = createHostCorpusProvider(payload.source, payload.options);
    const control = { deadlineAt, isCancelled, signal, messageRoles: payload.messageRoles, forceRefresh: payload.forceRefresh,
        onProgress: (progress: unknown) => { void send({ type: "progress", progress }).catch(() => undefined); } };
    if (operation === "host-list") return { candidates: await provider.list(payload.request, control), statuses: provider.sourceStatuses?.() };
    const projection = operation === "host-cached" ? await provider.readCached?.(payload.conversation, control) ?? null
        : payload.request ? await provider.readFast(payload.conversation, payload.request, control)
        : await provider.read(payload.conversation, control);
    const { verifiedCorpusIdentity } = await import("./conversation-host-binary.js");
    return { projection, identity: projection ? verifiedCorpusIdentity(projection.conversation) : undefined };
}

const abort = new AbortController();
let running = false;
let completed = false;
let disconnected = false;
let forcedExitTimer: NodeJS.Timeout | undefined;

function resolvedExitCode(fallback: number): number {
    if (typeof process.exitCode === "number" && Number.isSafeInteger(process.exitCode)) return process.exitCode;
    if (typeof process.exitCode === "string") {
        const parsed = Number(process.exitCode);
        if (Number.isSafeInteger(parsed)) return parsed;
    }
    return fallback;
}

function scheduleNaturalExitFallback(code: number, reason: string, fallbackMs = 1000): void {
    if (forcedExitTimer) return;
    const configured = Number(process.env.MEMORY_STORE_WORKER_EXIT_FALLBACK_MS);
    const delayMs = Number.isSafeInteger(configured) && configured > 0 ? configured : fallbackMs;
    forcedExitTimer = setTimeout(() => {
        process.stderr.write(`[isolated-source-worker] forced exit fallback (${reason})\n`);
        process.exit(resolvedExitCode(code));
    }, delayMs);
    forcedExitTimer.unref?.();
}

async function run(message: any): Promise<void> {
    if (running || message?.type !== "run") return;
    running = true;
    const isCancelled = () => disconnected || completed || (!jobMode && !process.connected);
    try {
        if (message.identityHints?.length) {
            const { seedVerifiedDevinAliasHints } = await import("./devin-sqlite.js");
            seedVerifiedDevinAliasHints(message.identityHints);
        }
        const result = await execute(message.operation, message.payload, message.deadlineAt, abort.signal, isCancelled);
        abort.abort();
        await publish(result);
        const { verifiedDevinAliasHints } = await import("./devin-sqlite.js");
        await send({ type: "identity-hints", summaries: verifiedDevinAliasHints() });
        await send({ type: "complete" });
        completed = true;
    } catch (error) {
        const detail = error as Error & { code?: string };
        await send({ type: "error", name: detail.name, code: detail.code, message: detail.message || String(error) }).catch(() => undefined);
        process.exitCode = 1;
    } finally {
        abort.abort();
        http.globalAgent.destroy();
        https.globalAgent.destroy();
        if (jobMode) process.stdin.pause();
        else if (process.connected) process.disconnect();
        scheduleNaturalExitFallback(resolvedExitCode(0), "after-run", 1000);
    }
}

function onDisconnect(): void {
    disconnected = true;
    abort.abort();
    if (!running || !completed) {
        const code = resolvedExitCode(0) || 1;
        process.exitCode = code;
        scheduleNaturalExitFallback(code, running ? "disconnect-while-running" : "disconnect-before-run", running ? 2500 : 1000);
    }
}

if (jobMode) {
    const protocolFailure = (error: Error): void => {
        process.stderr.write(`[isolated-source-worker] ${error.message}\n`);
        onDisconnect();
        process.stdin.pause();
    };
    process.stdout.on("error", protocolFailure);
    readIsolatedSourceFrames(process.stdin, message => {
        if (running || !message || typeof message !== "object" || (message as { type?: unknown }).type !== "run") {
            throw new Error("Isolated source Job expects exactly one run frame");
        }
        void run(message);
    }, protocolFailure, () => { if (!running) onDisconnect(); });
} else {
    process.on("message", run);
    process.on("disconnect", onDisconnect);
}

if (!jobMode && !process.connected) {
    disconnected = true;
    const code = resolvedExitCode(0) || 1;
    process.exitCode = code;
    scheduleNaturalExitFallback(code, "disconnected-before-startup", 1000);
}
