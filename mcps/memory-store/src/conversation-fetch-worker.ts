import http from "node:http";
import https from "node:https";
import process from "node:process";
import { loadConversationData } from "./conversation-bridge.js";
import { assertCodexSourceVersion, captureCodexSourceVersionAsync } from "./codex-client.js";
import { writeFetchedConversationArtifact } from "./conversation-fetch-artifact.js";
import {
    createCodexFetchWorkerLinkDiagnostics,
    isCodexFetchWorkerPayload,
    resolveCodexFetchWorkerLink,
    type CodexFetchWorkerCommand,
    type CodexFetchWorkerMessage,
    type CodexFetchWorkerPayload,
    type CodexFetchWorkerResult,
} from "./conversation-fetch-worker-types.js";

function send(message: CodexFetchWorkerMessage): Promise<void> {
    return new Promise((resolve, reject) => {
        if (!process.send || !process.connected) {
            reject(new Error("conversation fetch worker IPC channel is closed"));
            return;
        }
        process.send(message, error => error ? reject(error) : resolve());
    });
}

async function execute(payload: CodexFetchWorkerPayload): Promise<CodexFetchWorkerResult> {
    const startedAt = Date.now();
    if (cancellationRequested) throw new Error("conversation fetch worker cancelled");
    await send({ type: "progress", stage: "source:verify", detail: "正在捕获并完整校验 Codex 历史来源前缀" });
    const expectedSource = payload.version === 2
        ? await captureCodexSourceVersionAsync(payload.sourcePath, () => cancellationRequested)
        : payload;
    const assertSourceCurrent = async (stage: string): Promise<void> => {
        await assertCodexSourceVersion(expectedSource.sourcePath, expectedSource, stage, () => cancellationRequested);
    };
    if (cancellationRequested) throw new Error("conversation fetch worker cancelled");
    if (payload.version === 1) await assertSourceCurrent("before cache build");
    const allowExpandedChildren = payload.version === 2 && payload.expansionLimitBytes !== undefined
        && (expectedSource.historySource?.totalBytes ?? expectedSource.sourceSize) < payload.expansionLimitBytes;
    const linkResolution = resolveCodexFetchWorkerLink(payload.link, allowExpandedChildren);
    await send({ type: "progress", stage: "cache", detail: "独立进程正在构建或复用 Codex fetch 缓存" });
    const cacheStartedAt = Date.now();
    const loaded = await loadConversationData("codex", payload.conversationId, {
        refresh: true,
        forceRawCacheRebuild: payload.forceRawCacheRebuild === true,
        link: linkResolution.effectiveLink,
        source: payload.source,
        includeRounds: false,
        requestClass: "background",
        isCancelled: () => cancellationRequested,
        expectedCodexSource: expectedSource,
        codexExpansionBudgetBytes: payload.expansionLimitBytes,
    });
    if (cancellationRequested) throw new Error("conversation fetch worker cancelled");
    await assertSourceCurrent("after cache build");
    if (!loaded || loaded.chainUsed !== "codex" || !loaded.codexData) {
        throw new Error("Codex fetch worker 无法读取目标对话");
    }
    if (loaded.cacheState === "stale" && loaded.cacheBuildFailure) {
        throw new Error(`fetch cache rebuild failed: ${loaded.cacheBuildFailure.name}: ${loaded.cacheBuildFailure.message}`);
    }
    const cacheMs = Date.now() - cacheStartedAt;
    await send({ type: "progress", stage: "artifact", detail: "fetch 缓存已就绪，正在生成可读 Markdown 文件" });
    const artifactStartedAt = Date.now();
    const artifact = await writeFetchedConversationArtifact(
        loaded,
        loaded.codexData.expandedChildren || [],
        loaded.codexData.childDiagnostics || [],
        {
            isCancelled: () => cancellationRequested,
            onArtifactPath: path => send({ type: "artifact_path", path }),
        },
    );
    const artifactMs = Date.now() - artifactStartedAt;
    const thread = loaded.codexData.thread;
    const linkDiagnostics = createCodexFetchWorkerLinkDiagnostics(linkResolution, loaded.codexData.childThreads);
    return {
        artifact,
        chainUsed: "codex",
        conversationId: loaded.conversationId,
        totalSteps: loaded.totalSteps,
        roundCount: loaded.roundCount ?? artifact.roundCount,
        requestedLink: linkResolution.requestedLink,
        effectiveLink: linkResolution.effectiveLink,
        linkDiagnostics,
        cacheKey: loaded.cacheKey,
        cacheGeneration: loaded.cacheGeneration,
        cacheCreatedAt: loaded.cacheCreatedAt,
        cacheReadPolicy: loaded.cacheReadPolicy,
        sourceCoverageBytes: loaded.codexData.historySource?.totalBytes ?? loaded.cacheFingerprint?.size,
        sourceFileCount: loaded.codexData.historySource?.segments.length,
        sourceEndByte: loaded.codexData.historySource?.segments.at(-1)?.endByte,
        sourceEndOrdinalExclusive: loaded.codexData.historySource?.segments.at(-1)?.endOrdinalExclusive,
        cacheState: loaded.cacheState,
        cacheBuildFailure: loaded.cacheBuildFailure,
        cacheFingerprint: loaded.cacheFingerprint,
        sourceMode: loaded.sourceMode,
        sourceDiagnostics: [
            ...(loaded.sourceDiagnostics || []),
            ...linkDiagnostics.map(diagnostic => `Codex 后台 fetch: ${diagnostic.message}`),
        ],
        thread: {
            id: thread.id,
            title: thread.title || "",
            cwd: thread.cwd || "",
            parentConversationId: thread.parentConversationId || undefined,
            agentRole: thread.agentRole || undefined,
            agentNickname: thread.agentNickname || undefined,
        },
        parentThread: loaded.codexData.parentThread
            ? { id: loaded.codexData.parentThread.id, title: loaded.codexData.parentThread.title }
            : null,
        timings: {
            cacheMs,
            artifactMs,
            totalMs: Date.now() - startedAt,
        },
    };
}

let running = false;
let completed = false;
let cancellationRequested = false;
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
        process.stderr.write(`[conversation-fetch-worker] forced exit fallback (${reason})\n`);
        process.exit(resolvedExitCode(code));
    }, delayMs);
    forcedExitTimer.unref?.();
}

process.on("message", message => {
    if (!message || typeof message !== "object") return;
    const command = message as Partial<CodexFetchWorkerCommand>;
    if (command.type === "cancel") {
        cancellationRequested = true;
        if (!running) {
            const code = resolvedExitCode(0) || 1;
            process.exitCode = code;
            if (process.connected) process.disconnect();
            scheduleNaturalExitFallback(code, "cancel-before-run", 1000);
        }
        return;
    }
    if (running || command.type !== "run") return;
    const payload = command.payload;
    running = true;
    void (async () => {
        try {
            if (!isCodexFetchWorkerPayload(payload)) throw new Error("conversation fetch worker payload is invalid");
            const result = await execute(payload);
            await send({ type: "result", result });
            completed = true;
        } catch (error) {
            const normalized = error instanceof Error ? error : new Error(String(error));
            await send({
                type: "error",
                name: normalized.name,
                message: normalized.message,
                stack: normalized.stack,
            }).catch(() => undefined);
            process.exitCode = 1;
        } finally {
            http.globalAgent.destroy();
            https.globalAgent.destroy();
            if (process.connected) process.disconnect();
            scheduleNaturalExitFallback(resolvedExitCode(0), "after-run", 1000);
        }
    })();
});

process.on("disconnect", () => {
    cancellationRequested = true;
    if (!completed) {
        const code = resolvedExitCode(0) || 1;
        process.exitCode = code;
        scheduleNaturalExitFallback(code, running ? "disconnect-while-running" : "disconnect-before-run", running ? 2500 : 1000);
    }
});
if (!process.connected) {
    cancellationRequested = true;
    const code = resolvedExitCode(0) || 1;
    process.exitCode = code;
    scheduleNaturalExitFallback(code, "disconnected-before-startup", 1000);
}
