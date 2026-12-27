import crypto from "crypto";
import fs from "fs";
import path from "path";
import { fileURLToPath, pathToFileURL } from "url";
import { DATA_ROOT, writeJsonAtomic, writeTextAtomic } from "./store.js";
import {
    formatOverview,
    formatRound,
    formatRoundForMessageRoles,
    getRoundSubagentSummaries,
    normalizeMessageRoles,
    searchInRounds,
    type CompactionMode,
    type ConversationMessageRole,
    type ConversationRound,
    type Depth,
    type ExtraType,
} from "./trajectory.js";
import { filterRoundAttachmentsForRoles, materializeRoundAttachments, type ConversationAttachment } from "./conversation-attachments.js";
import { iterateCachedConversationSourceCacheRounds, type ConversationSourceCacheKey } from "./conversation-source-cache.js";
import { renderConversationPdf } from "./conversation-pdf.js";
import type { BackgroundTaskContext } from "./background-tasks.js";
import { conversationSourceIsPartial, type ConversationLoadResult, type ResolvedConversationChain } from "./conversation-bridge.js";
import type { SearchMode } from "./search-engine.js";
import { isExplicitSubagent } from "./codex-child-view.js";

export type ConversationExportFormat = "markdown" | "pdf" | "both";
export type ConversationExportScope = "full" | "rounds" | "search";
export type PdfEmbedAttachmentsMode = "off" | "auto" | "force";

export interface ConversationExportSourceMetadata {
    partial: boolean;
    coverage?: ConversationLoadResult["sourceCoverage"];
    revision?: ConversationLoadResult["sourceRevision"];
    mode?: ConversationLoadResult["sourceMode"];
    cacheReadPolicy?: ConversationLoadResult["cacheReadPolicy"];
    diagnostics: string[];
    isSubagent?: boolean;
    codexChildThreadId?: string;
    progressive?: { taskId: string; fullSourceComplete: boolean; sourceRangeVerified: boolean; ranges: unknown };
}

export function conversationExportSourceMetadata(loaded: ConversationLoadResult): ConversationExportSourceMetadata {
    const thread = (loaded.codexData?.thread || loaded.claudeCodeData?.thread || loaded.windsurfData?.thread) as
        { isChildThread?: boolean; parentConversationId?: string | null; agentRole?: string | null; agentNickname?: string | null } | undefined;
    const header = loaded.dshData?.header;
    const codex = loaded.chainUsed === "codex" ? loaded.codexData : undefined;
    const segments = codex?.historySource?.segments;
    const childSource = codex && (codex.thread.isChildThread || codex.thread.parentConversationId || codex.parentThread
        || segments?.at(-1)?.isChildThread || isExplicitSubagent({ source: codex.thread.source }));
    const ownThread = childSource && segments?.length && codex.thread.id.toLowerCase() === loaded.conversationId.toLowerCase()
        && segments.every(segment => segment.threadId.toLowerCase() === codex.thread.id.toLowerCase());
    return {
        partial: conversationSourceIsPartial(loaded) || loaded.sourceCoverage?.complete === false,
        coverage: loaded.sourceCoverage,
        revision: loaded.sourceRevision,
        mode: loaded.sourceMode,
        cacheReadPolicy: loaded.cacheReadPolicy,
        diagnostics: loaded.sourceDiagnostics || [],
        ...(ownThread ? { codexChildThreadId: loaded.conversationId } : {}),
        isSubagent: Boolean(childSource || thread?.isChildThread || thread?.parentConversationId || thread?.agentRole
            || (loaded.chainUsed === "codex" && thread?.agentNickname)
            || header?.parentSession || header?.origin === "subagent"),
    };
}

export interface ConversationExportOptions {
    conversationId: string;
    chainUsed: ResolvedConversationChain;
    rounds: ConversationRound[];
    totalSteps: number;
    cacheKey?: ConversationSourceCacheKey;
    cacheGeneration?: string;
    expandedChildren?: Array<{ thread: { id: string; title: string }; rounds: ConversationRound[] }>;
    childDiagnostics?: Array<{ threadId: string; nickname?: string; reason: string; detail: string }>;
    partialWarning?: string;
    sourceMetadata?: ConversationExportSourceMetadata;
    totalRounds?: number;
    totalRoundsKnown?: boolean;
    totalStepsKnown?: boolean;
    scope?: ConversationExportScope;
    query?: string;
    startRound?: number;
    endRound?: number;
    contextRounds?: number;
    limit?: number;
    mode?: SearchMode;
    depth?: Depth;
    extraTypes?: ExtraType[];
    messageRoles?: ConversationMessageRole[];
    compactionMode?: CompactionMode;
    outputDir?: string;
    overwrite?: boolean;
    format?: ConversationExportFormat;
    includeAssets?: boolean;
    pdfEmbedAttachments?: PdfEmbedAttachmentsMode;
    isCancelled?: BackgroundTaskContext["isCancelled"];
    isSettled?: BackgroundTaskContext["isSettled"];
}

export interface ConversationExportAsset {
    roundIndex: number;
    kind: "image" | "file";
    source: string;
    displayName: string;
    originalPath?: string;
    exportPath?: string;
    relativePath?: string;
    sizeBytes?: number;
    sha256?: string;
    warning?: string;
    stepIndex?: number;   // 新增：图片归属 step，写入 manifest.json 供核验
}

export interface ConversationExportResult {
    success: boolean;
    conversationId: string;
    chainUsed: ResolvedConversationChain;
    exportDir: string;
    markdownPath?: string;
    pdfPath?: string;
    htmlPath?: string;
    manifestPath: string;
    warnings: string[];
    stats: {
        roundsExported: number;
        totalRounds: number;
        totalSteps: number;
        totalRoundsKnown?: boolean;
        totalStepsKnown?: boolean;
        markdownChars: number;
        markdownBytes?: number;
        assetsCopied: number;
        assetsSkipped: number;
        embeddedPdfAttachments: number;
    };
}

const DEFAULT_MAX_EXPORT_CHARS = 5_000_000;
const DEFAULT_MAX_ASSETS = 200;
const DEFAULT_MAX_ASSET_BYTES = 50 * 1024 * 1024;
const DEFAULT_MAX_TOTAL_ASSET_BYTES = 250 * 1024 * 1024;

function timestamp(): string {
    const now = new Date();
    return `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, "0")}${String(now.getDate()).padStart(2, "0")}-${String(now.getHours()).padStart(2, "0")}${String(now.getMinutes()).padStart(2, "0")}${String(now.getSeconds()).padStart(2, "0")}`;
}

function safeSegment(input: string): string {
    const cleaned = input.replace(/[^a-zA-Z0-9\u4e00-\u9fff_.-]/gu, "_").replace(/_+/gu, "_").slice(0, 96);
    return cleaned || "conversation";
}

function atomicWriteText(filePath: string, content: string): void {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    writeTextAtomic(filePath, content);
}

function readCachedRounds(
    options: Pick<ConversationExportOptions, "cacheKey" | "cacheGeneration">,
    startRound?: number,
    endRound?: number,
) {
    if (!options.cacheKey || !options.cacheGeneration) return null;
    const cached = iterateCachedConversationSourceCacheRounds<ConversationRound>({
        key: options.cacheKey,
        generation: options.cacheGeneration,
        startRound,
        endRound,
    });
    if (!cached) throw new Error("export fetch 缓存轮次文件缺失或损坏");
    return cached;
}

function throwIfExportAborted(
    options: Pick<ConversationExportOptions, "isCancelled" | "isSettled">,
    stage: string,
): void {
    if (options.isCancelled?.()) {
        throw new Error(`conversation export cancelled before ${stage}`);
    }
    if (options.isSettled?.()) {
        throw new Error(`conversation export settled before ${stage}`);
    }
}

function resolveExportDirectory(options: ConversationExportOptions): string {
    const folder = `conversation_${safeSegment(options.conversationId.slice(0, 8))}_${timestamp()}`;
    if (options.outputDir?.trim()) {
        const base = path.resolve(options.outputDir.trim());
        fs.mkdirSync(base, { recursive: true });
        if (options.overwrite) return base;
        const target = path.join(base, folder);
        fs.mkdirSync(target, { recursive: true });
        return target;
    }
    const base = path.join(DATA_ROOT, "exports", "conversations", options.chainUsed, safeSegment(options.conversationId));
    const target = path.join(base, folder);
    fs.mkdirSync(target, { recursive: true });
    return target;
}

function cloneRound(round: ConversationRound): ConversationRound {
    return {
        ...round,
        mediaAttachments: [...(round.mediaAttachments || [])],
        attachments: round.attachments ? round.attachments.map(item => ({ ...item })) : undefined,
        userMessages: round.userMessages?.map(message => ({
            ...message,
            mediaAttachments: message.mediaAttachments ? [...message.mediaAttachments] : undefined,
            attachments: message.attachments?.map(attachment => ({ ...attachment })),
        })),
        aiResponses: round.aiResponses.map(item => ({
            ...item,
            toolCalls: item.toolCalls.map(tc => ({ ...tc })),
        })),
        toolCalls: round.toolCalls.map(item => ({ ...item })),
        taskBoundaries: round.taskBoundaries.map(item => ({ ...item })),
        codeActions: round.codeActions.map(item => ({
            ...item,
            diffs: item.diffs.map(diff => ({ ...diff })),
        })),
        subagentSummaries: round.subagentSummaries.map(item => ({ ...item })),
        fileViews: round.fileViews?.map(item => ({ ...item })),
        compactionSummaries: round.compactionSummaries?.map(item => ({ ...item })),
    };
}

function buildSearchBlockContent(round: ConversationRound, options?: ConversationExportOptions): string {
    const roleFilter = normalizeMessageRoles(options?.messageRoles);
    if (roleFilter.size > 0 && options) {
        return formatRoundForExport(
            round,
            options.depth || "normal",
            options.extraTypes || [],
            roleFilter,
            options.compactionMode || ((options.depth || "normal") === "full" ? "full" : "folded"),
            exportSource(options),
        );
    }
    return [
        round.userMessage,
        ...round.aiResponses.map(item => item.response),
    ].filter(Boolean).join("\n");
}

async function selectRounds(options: ConversationExportOptions): Promise<{ rounds: ConversationRound[]; warnings: string[]; rangeLabel: string }> {
    const scope = options.scope || "full";
    const warnings: string[] = [];
    const lastRound = options.rounds.reduce((last, round) => Math.max(last, round.roundIndex), 0);
    const firstRound = options.rounds.reduce((first, round) => Math.min(first, round.roundIndex), Number.POSITIVE_INFINITY);
    if (scope === "search") {
        if (!options.query?.trim()) {
            warnings.push("scope=search 未提供 query，已导出空范围");
            return { rounds: [], warnings, rangeLabel: "search(empty)" };
        }
        const roleFilter = normalizeMessageRoles(options.messageRoles);
        let roundIndices: number[];
        if (roleFilter.size > 0) {
            const { search } = await import("./search-engine.js");
            const blocks = options.rounds.map(round => ({
                id: String(round.roundIndex),
                title: `轮次 ${round.roundIndex}`,
                content: buildSearchBlockContent(round, options),
                tags: [] as string[],
            }));
            const requestedMode = options.mode === "smart" ? "fuzzy" : (options.mode === "auto" ? "fuzzy" : options.mode || "fuzzy");
            if (options.mode === "smart") warnings.push("export scope=search 不默认调用模型，smart 已降级为 fuzzy");
            const fuzzy = await search(blocks, options.query, { mode: requestedMode, limit: options.limit || 8 });
            roundIndices = fuzzy.map(item => Number(item.id)).filter(Number.isFinite);
        } else {
            const exactMatches = searchInRounds(options.rounds, options.query, options.limit || 8);
            roundIndices = exactMatches.map(item => item.roundIndex);
            if (roundIndices.length === 0 && options.mode !== "exact") {
                const { search } = await import("./search-engine.js");
                const blocks = options.rounds.map(round => ({
                    id: String(round.roundIndex),
                    title: `轮次 ${round.roundIndex}`,
                    content: buildSearchBlockContent(round),
                    tags: [] as string[],
                }));
                const requestedMode = options.mode === "smart" ? "fuzzy" : (options.mode === "auto" ? "fuzzy" : options.mode || "fuzzy");
                if (options.mode === "smart") warnings.push("export scope=search 不默认调用模型，smart 已降级为 fuzzy");
                const fuzzy = await search(blocks, options.query, { mode: requestedMode, limit: options.limit || 8 });
                roundIndices = fuzzy.map(item => Number(item.id)).filter(Number.isFinite);
            }
        }
        const context = Math.max(0, options.contextRounds ?? 2);
        const rounds = options.rounds.filter(round => roundIndices.some(index => Math.abs(round.roundIndex - index) <= context))
            .sort((left, right) => left.roundIndex - right.roundIndex);
        return { rounds, warnings, rangeLabel: `search(${options.query})` };
    }
    if (scope === "rounds") {
        const start = Math.max(1, options.startRound || 1);
        const end = Math.min(lastRound, options.endRound || lastRound);
        if (start > end) return { rounds: [], warnings: [`轮次范围 ${start}-${end} 为空`], rangeLabel: `${start}-${end}` };
        return { rounds: options.rounds.filter(round => round.roundIndex >= start && round.roundIndex <= end), warnings, rangeLabel: `${start}-${end}` };
    }
    return { rounds: options.rounds, warnings, rangeLabel: `${Number.isFinite(firstRound) ? firstRound : 1}-${lastRound}` };
}

function pathFromUriOrPath(input: string): string | null {
    const value = input.trim();
    if (!value) return null;
    if (/^file:\/\//iu.test(value)) {
        try {
            return fileURLToPath(value);
        } catch {
            return null;
        }
    }
    if (/^data:/iu.test(value)) return null;
    if (/^[a-zA-Z]:[\\/]/u.test(value) || /^\\\\/u.test(value)) return path.normalize(value);
    if (/^[a-z]+:\/\//iu.test(value)) return null;
    return path.resolve(value);
}

function extensionForAsset(filePath: string, kind: "image" | "file", mimeType?: string): string {
    const ext = path.extname(filePath).toLowerCase();
    if (ext) return ext;
    if (mimeType?.includes("jpeg")) return ".jpg";
    if (mimeType?.includes("png")) return ".png";
    if (mimeType?.includes("webp")) return ".webp";
    if (mimeType?.includes("gif")) return ".gif";
    return kind === "image" ? ".png" : ".bin";
}

function parseInlineImage(input: string): { mimeType: string; bytes: Buffer } | null {
    const match = /^data:(image\/[a-z0-9.+-]+);base64,(.+)$/isu.exec(input.trim());
    if (!match) return null;
    const base64 = match[2].replace(/\s+/gu, "");
    try {
        return { mimeType: match[1].toLowerCase(), bytes: Buffer.from(base64, "base64") };
    } catch {
        return null;
    }
}

function hashFile(filePath: string): { sha256: string; sizeBytes: number } {
    const hash = crypto.createHash("sha256");
    const data = fs.readFileSync(filePath);
    hash.update(data);
    return { sha256: hash.digest("hex"), sizeBytes: data.length };
}

function writeInlineImageAsset(
    uri: string,
    asset: Omit<ConversationExportAsset, "exportPath" | "relativePath" | "sizeBytes" | "sha256">,
    exportDir: string,
    budget: { remainingCount: number; remainingBytes: number; maxBytes: number; copiedByKey: Map<string, ConversationExportAsset> },
    shouldAbort?: () => boolean,
): ConversationExportAsset {
    if (shouldAbort?.()) throw new Error("conversation export cancelled during inline asset copy");
    const parsed = parseInlineImage(uri);
    if (!parsed) return { ...asset, warning: "内联图片不是可识别的 base64 image data URL，未复制" };
    const sizeBytes = parsed.bytes.length;
    if (sizeBytes > budget.maxBytes) return { ...asset, sizeBytes, warning: `超过单附件大小预算 ${budget.maxBytes} bytes，未复制` };
    const sha256 = crypto.createHash("sha256").update(parsed.bytes).digest("hex");
    const key = `sha256:${sha256}`;
    const cached = budget.copiedByKey.get(key);
    if (cached) return { ...cached, ...asset };
    if (budget.remainingCount <= 0) return { ...asset, sizeBytes, warning: "超过导出附件数量预算，未复制" };
    if (sizeBytes > budget.remainingBytes) return { ...asset, sizeBytes, warning: "超过导出附件总大小预算，未复制" };

    const directory = path.join(exportDir, "assets", "images");
    fs.mkdirSync(directory, { recursive: true });
    const ext = extensionForAsset("", "image", parsed.mimeType);
    const filename = `round-${String(asset.roundIndex).padStart(6, "0")}_${sha256.slice(0, 12)}${ext}`;
    const targetPath = path.join(directory, filename);
    if (shouldAbort?.()) throw new Error("conversation export cancelled during inline asset write");
    if (!fs.existsSync(targetPath) || fs.statSync(targetPath).size !== sizeBytes) {
        const tmpPath = `${targetPath}.${process.pid}.tmp`;
        fs.writeFileSync(tmpPath, parsed.bytes);
        fs.renameSync(tmpPath, targetPath);
    }
    budget.remainingCount -= 1;
    budget.remainingBytes -= sizeBytes;
    const result: ConversationExportAsset = {
        ...asset,
        exportPath: targetPath,
        relativePath: path.relative(exportDir, targetPath).replace(/\\/gu, "/"),
        sizeBytes,
        sha256,
    };
    budget.copiedByKey.set(key, result);
    return result;
}

function copyAsset(
    sourcePath: string | null,
    asset: Omit<ConversationExportAsset, "exportPath" | "relativePath" | "sizeBytes" | "sha256">,
    exportDir: string,
    budget: { remainingCount: number; remainingBytes: number; maxBytes: number; copiedByKey: Map<string, ConversationExportAsset> },
    shouldAbort?: () => boolean,
): ConversationExportAsset {
    if (shouldAbort?.()) throw new Error("conversation export cancelled during asset copy");
    if (!sourcePath) return { ...asset, warning: "附件不是本地文件路径，未复制" };
    let stat: fs.Stats;
    try {
        stat = fs.statSync(sourcePath);
        if (!stat.isFile()) return { ...asset, originalPath: sourcePath, warning: "附件路径不是文件，未复制" };
    } catch {
        return { ...asset, originalPath: sourcePath, warning: "附件路径不存在或不可访问，未复制" };
    }
    if (stat.size > budget.maxBytes) return { ...asset, originalPath: sourcePath, sizeBytes: stat.size, warning: `超过单附件大小预算 ${budget.maxBytes} bytes，未复制` };
    const { sha256, sizeBytes } = hashFile(sourcePath);
    const key = `sha256:${sha256}`;
    const cached = budget.copiedByKey.get(key);
    if (cached) return { ...cached, ...asset, originalPath: sourcePath };
    if (budget.remainingCount <= 0) return { ...asset, originalPath: sourcePath, sizeBytes, warning: "超过导出附件数量预算，未复制" };
    if (sizeBytes > budget.remainingBytes) return { ...asset, originalPath: sourcePath, sizeBytes, warning: "超过导出附件总大小预算，未复制" };
    const directory = asset.kind === "image" ? path.join(exportDir, "assets", "images") : path.join(exportDir, "assets", "files");
    fs.mkdirSync(directory, { recursive: true });
    const ext = extensionForAsset(sourcePath, asset.kind);
    const filename = `round-${String(asset.roundIndex).padStart(6, "0")}_${sha256.slice(0, 12)}${ext}`;
    const targetPath = path.join(directory, filename);
    if (shouldAbort?.()) throw new Error("conversation export cancelled during asset write");
    if (!fs.existsSync(targetPath) || fs.statSync(targetPath).size !== sizeBytes) {
        const tmpPath = `${targetPath}.${process.pid}.tmp`;
        fs.copyFileSync(sourcePath, tmpPath);
        fs.renameSync(tmpPath, targetPath);
    }
    budget.remainingCount -= 1;
    budget.remainingBytes -= sizeBytes;
    const result: ConversationExportAsset = {
        ...asset,
        originalPath: sourcePath,
        exportPath: targetPath,
        relativePath: path.relative(exportDir, targetPath).replace(/\\/gu, "/"),
        sizeBytes,
        sha256,
    };
    budget.copiedByKey.set(key, result);
    return result;
}

interface AssetCopyBudget {
    remainingCount: number;
    remainingBytes: number;
    maxBytes: number;
    copiedByKey: Map<string, ConversationExportAsset>;
}

function createAssetCopyBudget(): AssetCopyBudget {
    return {
        remainingCount: Math.max(0, Number(process.env.MEMORY_STORE_CONVERSATION_EXPORT_MAX_ASSETS || DEFAULT_MAX_ASSETS)),
        remainingBytes: Math.max(1, Number(process.env.MEMORY_STORE_CONVERSATION_EXPORT_MAX_TOTAL_ASSET_BYTES || DEFAULT_MAX_TOTAL_ASSET_BYTES)),
        maxBytes: Math.max(1, Number(process.env.MEMORY_STORE_CONVERSATION_EXPORT_MAX_ASSET_BYTES || DEFAULT_MAX_ASSET_BYTES)),
        copiedByKey: new Map<string, ConversationExportAsset>(),
    };
}

function collectAndRewriteAssets(
    rounds: ConversationRound[],
    exportDir: string,
    includeAssets: boolean,
    shouldAbort?: () => boolean,
    budget: AssetCopyBudget = createAssetCopyBudget(),
): { rounds: ConversationRound[]; assets: ConversationExportAsset[]; warnings: string[] } {
    const warnings: string[] = [];
    const cloned = rounds.map(cloneRound);
    if (!includeAssets) return { rounds: cloned, assets: [], warnings };
    const assets: ConversationExportAsset[] = [];

    for (const round of cloned) {
        if (shouldAbort?.()) throw new Error("conversation export cancelled during asset collection");
        const rewrittenPaths = new Map<string, string>();
        round.mediaAttachments = round.mediaAttachments.map((uri, index) => {
            if (shouldAbort?.()) throw new Error("conversation export cancelled during media asset collection");
            const sourcePath = pathFromUriOrPath(uri);
            const descriptor = {
                roundIndex: round.roundIndex,
                kind: "image",
                source: "mediaAttachments",
                displayName: `round-${round.roundIndex}-media-${index + 1}`,
                originalPath: sourcePath || uri,
                stepIndex: round.startStep,
            } satisfies Omit<ConversationExportAsset, "exportPath" | "relativePath" | "sizeBytes" | "sha256">;
            const copied = sourcePath
                ? copyAsset(sourcePath, descriptor, exportDir, budget, shouldAbort)
                : writeInlineImageAsset(uri, descriptor, exportDir, budget, shouldAbort);
            assets.push(copied);
            if (copied.relativePath) {
                rewrittenPaths.set(uri, copied.relativePath);
                if (sourcePath) rewrittenPaths.set(sourcePath, copied.relativePath);
            }
            if (copied.warning) warnings.push(`R${round.roundIndex} 图片附件：${copied.warning}`);
            return copied.relativePath || uri;
        });

        for (const attachment of round.attachments || []) {
            if (shouldAbort?.()) throw new Error("conversation export cancelled during attachment collection");
            const sourcePath = pathFromUriOrPath(attachment.tempPath || attachment.originalPath || "");
            const copied = copyAsset(sourcePath, {
                roundIndex: round.roundIndex,
                kind: attachment.kind,
                source: attachment.source,
                displayName: attachment.name || path.basename(sourcePath || attachment.tempPath || attachment.originalPath || "attachment"),
                originalPath: sourcePath || attachment.originalPath || attachment.tempPath,
                stepIndex: attachment.stepIndex,
            }, exportDir, budget, shouldAbort);
            assets.push(copied);
            if (copied.relativePath) {
                if (attachment.originalPath) rewrittenPaths.set(attachment.originalPath, copied.relativePath);
                if (attachment.tempPath) rewrittenPaths.set(attachment.tempPath, copied.relativePath);
            }
            if (copied.warning) warnings.push(`R${round.roundIndex} ${attachment.kind === "image" ? "图片" : "文件"}附件：${copied.warning}`);
            if (copied.relativePath) {
                if (attachment.tempPath) attachment.tempPath = copied.relativePath;
                else attachment.originalPath = copied.relativePath;
                attachment.exists = true;
            }
        }
        const rewriteText = (text: string): string => {
            for (const [original, relative] of rewrittenPaths) {
                const variants = new Set([original, original.replace(/\\/gu, "/"), original.replace(/\//gu, "\\")]);
                if (path.isAbsolute(original)) variants.add(pathToFileURL(original).href);
                for (const variant of [...variants].sort((left, right) => right.length - left.length)) text = text.split(variant).join(relative);
            }
            return text;
        };
        round.userMessage = rewriteText(round.userMessage);
        for (const message of round.userMessages || []) {
            message.text = rewriteText(message.text);
            message.mediaAttachments = message.mediaAttachments?.map(uri => rewrittenPaths.get(uri) || rewriteText(uri));
            message.attachments = message.attachments?.map(attachment => ({
                ...attachment,
                originalPath: attachment.originalPath ? rewriteText(attachment.originalPath) : undefined,
                tempPath: attachment.tempPath ? rewriteText(attachment.tempPath) : undefined,
            }));
        }
    }

    return { rounds: cloned, assets, warnings };
}

function formatAssetAppendix(assets: ConversationExportAsset[]): string {
    const lines = ["", "# 附件清单", ""];
    if (assets.length === 0) {
        lines.push("本次导出未包含附件。");
        return lines.join("\n");
    }
    for (const asset of assets) {
        const status = asset.relativePath
            ? asset.kind === "image"
                ? `![${asset.displayName}](${asset.relativePath})`
                : `[${asset.displayName}](${asset.relativePath})`
            : asset.warning || "未复制";
        lines.push(`- R${asset.roundIndex} ${asset.kind === "image" ? "图片" : "文件"} ${asset.displayName}: ${status}`);
    }
    return lines.join("\n");
}

function exportSource(options: ConversationExportOptions): boolean | "codex-reply" {
    if (!options.sourceMetadata?.isSubagent) return false;
    const direct = options.sourceMetadata.progressive || options.sourceMetadata.codexChildThreadId?.toLowerCase() === options.conversationId.toLowerCase();
    const roles = normalizeMessageRoles(options.messageRoles);
    return options.chainUsed === "codex" && direct && roles.has("assistant") && !roles.has("subagent") ? "codex-reply" : true;
}

function filterExportRound(round: ConversationRound, roles: ReadonlySet<string>, options: ConversationExportOptions): ConversationRound {
    const source = exportSource(options);
    if (source !== "codex-reply") return filterRoundAttachmentsForRoles(round, roles, source);
    const selected = new Set(roles);
    selected.delete("user");
    const result = filterRoundAttachmentsForRoles(round, selected);
    const tools = selected.has("tool");
    return {
        ...result, userMessages: [], userMessage: "", compactionSummaries: undefined, subagentSummaries: [],
        attachments: tools ? result.attachments : undefined, mediaAttachments: [],
        aiResponses: result.aiResponses.map(reply => tools ? reply : { ...reply, toolCalls: [] }),
        semanticEvents: result.semanticEvents?.filter(event => event.semanticRole === "assistant" || event.semanticRole === "model"
            || (tools && event.semanticRole === "tool")).map(event => tools ? event : { ...event, attachments: undefined }),
        toolSummary: tools ? result.toolSummary : undefined, toolCalls: tools ? result.toolCalls : [],
        taskBoundaries: tools ? result.taskBoundaries : [], codeActions: tools ? result.codeActions : [],
        fileViews: tools ? result.fileViews : undefined,
    };
}

function formatRoundForExport(
    round: ConversationRound,
    depth: Depth,
    extraTypes: ExtraType[],
    roleFilter: Set<ConversationMessageRole>,
    compactionMode: CompactionMode,
    subagentSource: boolean | "codex-reply" = false,
): string {
    if (subagentSource) {
        const selected = new Set(roleFilter);
        selected.delete("user");
        selected.delete("assistant");
        selected.delete("model");
        if (subagentSource === "codex-reply") selected.add("assistant");
        else if (!roleFilter.size || roleFilter.has("subagent")) {
            selected.add("user");
            selected.add("assistant");
        }
        if (!selected.size) return "";
        return formatRoundForMessageRoles(round, depth, extraTypes, selected, compactionMode, { subagentSource: true }).text;
    }
    const subagents = getRoundSubagentSummaries(round);
    if (subagents.length && (!roleFilter.size || roleFilter.has("subagent"))) {
        const selected = new Set<ConversationMessageRole>(roleFilter.size ? roleFilter : ["user", "system", "assistant", "tool"]);
        selected.delete("subagent");
        const body = selected.size ? formatRoundForMessageRoles(round, depth, extraTypes, selected, compactionMode) : `## 轮次 ${round.roundIndex}`;
        const replies = subagents.map(subagent => [
            `##### ${subagent.nickname || "subagent"} · ${subagent.threadId || "unknown"}`,
            subagent.status ? `状态：${subagent.status}` : "",
            subagent.summary || "",
            depth === "full" ? subagent.prompt || "" : "",
        ].filter(Boolean).join("\n\n"));
        return `${body}\n\n#### 🤝 子代理线程\n\n${replies.join("\n\n")}`;
    }
    return roleFilter.size > 0
        ? formatRoundForMessageRoles(round, depth, extraTypes, roleFilter, compactionMode)
        : formatRound(round, depth, extraTypes, {
            compactionMode,
            attachmentMode: "markdown",
        });
}

function buildMarkdownHeader(
    options: ConversationExportOptions,
    warnings: string[],
    rangeLabel: string,
    totalRounds: number = options.rounds.length,
    streamed = false,
): string {
    const lines: string[] = [];
    const depth = options.depth || "normal";
    const extraTypes = options.extraTypes || [];
    const compactionMode = options.compactionMode || (depth === "full" ? "full" : "folded");
    lines.push("# Conversation Export");
    lines.push("");
    lines.push("## Export Metadata");
    lines.push("");
    lines.push(`- conversationId: ${options.conversationId}`);
    lines.push(`- dataChain: ${options.chainUsed}`);
    lines.push(`- exportedAt: ${new Date().toISOString()}`);
    lines.push(`- scope: ${options.scope || "full"}`);
    lines.push(`- rounds: ${rangeLabel} / total ${options.totalRoundsKnown === false ? "unknown" : totalRounds}`);
    lines.push(`- totalSteps: ${options.totalStepsKnown === false ? "unknown" : options.totalSteps}`);
    lines.push(`- depth: ${depth}`);
    lines.push(`- extraTypes: ${extraTypes.join(", ") || "(none)"}`);
    lines.push(`- messageRoles: ${(options.messageRoles || []).join(", ") || "(all)"}`);
    lines.push(`- compactionMode: ${compactionMode}`);
    if (options.sourceMetadata) {
        lines.push(`- sourcePartial: ${options.sourceMetadata.partial}`);
        if (options.sourceMetadata.revision) lines.push(`- sourceRevision: ${options.sourceMetadata.revision.revision}`);
        if (options.sourceMetadata.coverage) lines.push(`- sourceCoverage: ${JSON.stringify(options.sourceMetadata.coverage)}`);
    }
    lines.push("");
    if (warnings.length || options.partialWarning) {
        lines.push("## Warnings");
        lines.push("");
        if (options.partialWarning) lines.push(`- ${options.partialWarning.replace(/\n/gu, " ")}`);
        for (const warning of warnings) lines.push(`- ${warning}`);
        lines.push("");
    }
    lines.push("## Conversation");
    lines.push("");
    lines.push(streamed
        ? `📂 对话: ${options.conversationId}\n📊 统计: ${totalRounds} 轮对话 | ${options.totalSteps} 步骤 | 按缓存逐轮流式导出`
        : formatOverview(options.conversationId, options.rounds, options.totalSteps));
    lines.push(`🔗 数据链路: ${options.chainUsed}`);
    lines.push("");
    return lines.join("\n");
}

function buildMarkdownTail(options: ConversationExportOptions, assets: ConversationExportAsset[]): string {
    const lines: string[] = [];
    const depth = options.depth || "normal";
    const extraTypes = options.extraTypes || [];
    const compactionMode = options.compactionMode || (depth === "full" ? "full" : "folded");
    const roleFilter = normalizeMessageRoles(options.messageRoles);
    if (options.expandedChildren?.length) {
        lines.push("# 子代理线程展开");
        lines.push("");
        for (const child of options.expandedChildren) {
            lines.push(`## 子线程 ${child.thread.id.slice(0, 8)}... ${child.thread.title ? `| ${child.thread.title}` : ""}`);
            for (const round of child.rounds) {
                const formatted = formatRoundForExport(round, depth, extraTypes, roleFilter, compactionMode, true);
                if (!formatted) continue;
                lines.push(formatted);
                lines.push("");
            }
        }
    }
    if (options.childDiagnostics?.length) {
        lines.push("# 子代理线程诊断");
        lines.push("");
        for (const item of options.childDiagnostics) {
            const label = item.nickname ? `${item.nickname} (${item.threadId.slice(0, 8)}...)` : item.threadId;
            lines.push(`- ${label}: ${item.reason} — ${item.detail}`);
        }
        lines.push("");
    }
    lines.push(formatAssetAppendix(assets));
    return lines.join("\n");
}

function buildMarkdown(
    options: ConversationExportOptions,
    rounds: ConversationRound[],
    assets: ConversationExportAsset[],
    warnings: string[],
    rangeLabel: string,
    totalRounds: number = options.rounds.length,
): string {
    const depth = options.depth || "normal";
    const extraTypes = options.extraTypes || [];
    const compactionMode = options.compactionMode || (depth === "full" ? "full" : "folded");
    const roleFilter = normalizeMessageRoles(options.messageRoles);
    const lines = [buildMarkdownHeader({ ...options, rounds }, warnings, rangeLabel, totalRounds)];
    for (const round of rounds) {
        const formatted = formatRoundForExport(round, depth, extraTypes, roleFilter, compactionMode, exportSource(options));
        if (!formatted) continue;
        lines.push(formatted, "");
    }
    lines.push(buildMarkdownTail(options, assets));
    return lines.join("\n");
}

interface StreamedMarkdownResult {
    markdownPath: string;
    markdownChars: number;
    roundsExported: number;
    totalRounds: number;
    startRound: number | null;
    endRound: number | null;
    assets: ConversationExportAsset[];
}

async function streamCachedFullMarkdown(
    options: ConversationExportOptions,
    cached: NonNullable<ReturnType<typeof readCachedRounds>>,
    exportDir: string,
    warnings: string[],
): Promise<StreamedMarkdownResult> {
    const markdownPath = path.join(exportDir, "conversation.md");
    const temporaryPath = `${markdownPath}.${process.pid}.tmp`;
    const maxChars = Math.max(10_000, Number(process.env.MEMORY_STORE_CONVERSATION_EXPORT_MAX_CHARS || DEFAULT_MAX_EXPORT_CHARS));
    const depth = options.depth || "normal";
    const extraTypes = options.extraTypes || [];
    const compactionMode = options.compactionMode || (depth === "full" ? "full" : "folded");
    const roleFilter = normalizeMessageRoles(options.messageRoles);
    const assetBudget = createAssetCopyBudget();
    const assets: ConversationExportAsset[] = [];
    const handle = await fs.promises.open(temporaryPath, "w");
    let markdownChars = 0;
    let roundsExported = 0;
    let startRound: number | null = null;
    let endRound: number | null = null;
    let closed = false;
    const write = async (content: string): Promise<void> => {
        if (markdownChars + content.length > maxChars) {
            throw new Error(`conversation export exceeds MEMORY_STORE_CONVERSATION_EXPORT_MAX_CHARS=${maxChars} (${markdownChars + content.length} chars); narrow the export scope or raise the explicit limit`);
        }
        await handle.write(content);
        markdownChars += content.length;
    };
    try {
        await write(`${buildMarkdownHeader(options, warnings, `${cached.roundIndexBounds?.first || 1}-${cached.roundIndexBounds?.last ?? cached.roundCount}`, cached.roundCount, true)}\n`);
        for (const round of cached.rounds) {
            throwIfExportAborted(options, `cache round ${round.roundIndex}`);
            const materialized = await materializeRoundAttachments([filterExportRound(round, roleFilter, options)], options.conversationId, {
                shouldAbort: () => Boolean(options.isCancelled?.() || options.isSettled?.()),
            });
            if (materialized.truncated > 0) warnings.push(`${materialized.truncated} 个内联图片超过 materialize 预算，未生成导出图片`);
            const rewritten = collectAndRewriteAssets(
                materialized.rounds,
                exportDir,
                options.includeAssets !== false,
                () => Boolean(options.isCancelled?.() || options.isSettled?.()),
                assetBudget,
            );
            warnings.push(...rewritten.warnings);
            assets.push(...rewritten.assets);
            const exportedRound = rewritten.rounds[0];
            if (exportedRound) {
                const formatted = formatRoundForExport(exportedRound, depth, extraTypes, roleFilter, compactionMode, exportSource(options));
                if (formatted) await write(`${formatted}\n\n`);
            }
            roundsExported += 1;
            startRound ??= round.roundIndex;
            endRound = round.roundIndex;
        }
        if (warnings.length > 0) {
            await write(`## Export Warnings\n\n${warnings.map(warning => `- ${warning}`).join("\n")}\n\n`);
        }
        await write(buildMarkdownTail(options, assets));
        await handle.close();
        closed = true;
        fs.renameSync(temporaryPath, markdownPath);
        return { markdownPath, markdownChars, roundsExported, totalRounds: cached.roundCount, startRound, endRound, assets };
    } catch (error) {
        if (!closed) await handle.close();
        fs.rmSync(temporaryPath, { force: true });
        throw error;
    }
}

export async function exportConversation(options: ConversationExportOptions): Promise<ConversationExportResult> {
    const format = options.format || "markdown";
    const includeAssets = options.includeAssets !== false;
    const warnings: string[] = [];
    if (options.sourceMetadata?.partial) warnings.push("原文来源尚有未覆盖内容，具体来源范围与诊断保存在manifest.source中。");
    throwIfExportAborted(options, "export directory setup");
    const exportDir = resolveExportDirectory(options);
    const scope = options.scope || "full";
    let markdownPath: string;
    let markdownChars: number;
    let assets: ConversationExportAsset[];
    let totalRounds: number;
    let roundsExported: number;
    let exportedStartRound: number | null;
    let exportedEndRound: number | null;

    const cachedFull = scope === "full" ? readCachedRounds(options) : null;
    if (cachedFull) {
        throwIfExportAborted(options, "cached full export");
        const streamed = await streamCachedFullMarkdown(options, cachedFull, exportDir, warnings);
        markdownPath = streamed.markdownPath;
        markdownChars = streamed.markdownChars;
        assets = streamed.assets;
        totalRounds = streamed.totalRounds;
        roundsExported = streamed.roundsExported;
        exportedStartRound = streamed.startRound;
        exportedEndRound = streamed.endRound;
    } else {
        throwIfExportAborted(options, "round selection");
        let selected: Awaited<ReturnType<typeof selectRounds>>;
        let markdownOptions = options;
        totalRounds = options.totalRounds ?? options.rounds.length;
        if (scope === "rounds") {
            const startRound = Math.max(1, options.startRound || 1);
            const endRound = options.endRound || undefined;
            if (endRound !== undefined && endRound < startRound) {
                selected = { rounds: [], warnings: [`轮次范围 ${startRound}-${endRound} 为空`], rangeLabel: `${startRound}-${endRound}` };
            } else {
                const cachedRange = readCachedRounds(options, startRound, endRound);
                if (cachedRange) {
                    const lastRound = cachedRange.roundIndexBounds?.last ?? cachedRange.roundCount;
                    const effectiveEnd = Math.min(lastRound, endRound || lastRound);
                    selected = startRound > effectiveEnd
                        ? { rounds: [], warnings: [`轮次范围 ${startRound}-${effectiveEnd} 为空`], rangeLabel: `${startRound}-${effectiveEnd}` }
                        : { rounds: Array.from(cachedRange.rounds), warnings: [], rangeLabel: `${startRound}-${effectiveEnd}` };
                    totalRounds = cachedRange.roundCount;
                } else {
                    selected = await selectRounds(options);
                }
            }
        } else if (scope === "search") {
            const cachedSearch = readCachedRounds(options);
            if (cachedSearch) {
                markdownOptions = { ...options, rounds: Array.from(cachedSearch.rounds) };
                totalRounds = cachedSearch.roundCount;
            }
            selected = await selectRounds(markdownOptions);
        } else {
            selected = await selectRounds(options);
        }
        warnings.push(...selected.warnings);

        throwIfExportAborted(options, "attachment materialization");
        const materialized = await materializeRoundAttachments(selected.rounds.map(round => filterExportRound(round, normalizeMessageRoles(options.messageRoles), options)), options.conversationId, {
            shouldAbort: () => Boolean(options.isCancelled?.() || options.isSettled?.()),
        });
        if (materialized.truncated > 0) warnings.push(`${materialized.truncated} 个内联图片超过 materialize 预算，未生成导出图片`);
        throwIfExportAborted(options, "asset rewrite");
        const assetResult = collectAndRewriteAssets(
            materialized.rounds,
            exportDir,
            includeAssets,
            () => Boolean(options.isCancelled?.() || options.isSettled?.()),
        );
        warnings.push(...assetResult.warnings);

        const markdown = buildMarkdown(markdownOptions, assetResult.rounds, assetResult.assets, warnings, selected.rangeLabel, totalRounds);
        const maxChars = Math.max(10_000, Number(process.env.MEMORY_STORE_CONVERSATION_EXPORT_MAX_CHARS || DEFAULT_MAX_EXPORT_CHARS));
        if (markdown.length > maxChars) {
            throw new Error(`conversation export exceeds MEMORY_STORE_CONVERSATION_EXPORT_MAX_CHARS=${maxChars} (${markdown.length} chars); narrow the export scope or raise the explicit limit`);
        }

        markdownPath = path.join(exportDir, "conversation.md");
        throwIfExportAborted(options, "markdown write");
        atomicWriteText(markdownPath, markdown);
        markdownChars = markdown.length;
        assets = assetResult.assets;
        roundsExported = selected.rounds.length;
        exportedStartRound = selected.rounds[0]?.roundIndex || null;
        exportedEndRound = selected.rounds[selected.rounds.length - 1]?.roundIndex || null;
    }

    let pdfPath: string | undefined;
    let htmlPath: string | undefined;
    let embeddedPdfAttachments = 0;
    if (format === "pdf" || format === "both") {
        throwIfExportAborted(options, "pdf render");
        const targetPdfPath = path.join(exportDir, "conversation.pdf");
        const pdf = await renderConversationPdf({
            title: `Conversation ${options.conversationId}`,
            exportDir,
            markdownPath,
            pdfPath: targetPdfPath,
            embedAttachments: options.pdfEmbedAttachments || "auto",
            attachmentFiles: assets
                .filter(asset => asset.kind === "file" && asset.exportPath)
                .map(asset => ({ path: asset.exportPath || "", name: asset.displayName, sizeBytes: asset.sizeBytes })),
        });
        warnings.push(...pdf.warnings);
        htmlPath = pdf.htmlPath;
        embeddedPdfAttachments = pdf.embeddedAttachments;
        if (pdf.ok && pdf.pdfPath) pdfPath = pdf.pdfPath;
    }

    const manifestPath = path.join(exportDir, "manifest.json");
    const manifest = {
        conversationId: options.conversationId,
        dataChain: options.chainUsed,
        exportedAt: new Date().toISOString(),
        format,
        scope: options.scope || "full",
        depth: options.depth || "normal",
        extraTypes: options.extraTypes || [],
        messageRoles: options.messageRoles || [],
        compactionMode: options.compactionMode || ((options.depth || "normal") === "full" ? "full" : "folded"),
        startRound: exportedStartRound,
        endRound: exportedEndRound,
        totalRounds: options.totalRoundsKnown === false ? null : totalRounds,
        totalSteps: options.totalStepsKnown === false ? null : options.totalSteps,
        roundsExported,
        partial: Boolean(options.partialWarning) || options.sourceMetadata?.partial === true || warnings.length > 0,
        partialWarning: options.partialWarning || null,
        source: options.sourceMetadata || null,
        warnings,
        files: {
            markdown: markdownPath,
            pdf: pdfPath || null,
            html: htmlPath || null,
        },
        assets,
        stats: {
            markdownChars,
            markdownBytes: fs.statSync(markdownPath).size,
            assetsCopied: new Set(assets.flatMap(asset => asset.exportPath ? [asset.exportPath] : [])).size,
            assetsSkipped: assets.filter(asset => asset.warning && !asset.exportPath).length,
            embeddedPdfAttachments,
        },
    };
    throwIfExportAborted(options, "manifest write");
    writeJsonAtomic(manifestPath, manifest);

    return {
        success: format === "pdf" ? Boolean(pdfPath) : true,
        conversationId: options.conversationId,
        chainUsed: options.chainUsed,
        exportDir,
        markdownPath,
        pdfPath,
        htmlPath,
        manifestPath,
        warnings,
        stats: {
            roundsExported,
            totalRounds,
            totalSteps: options.totalSteps,
            totalRoundsKnown: options.totalRoundsKnown,
            totalStepsKnown: options.totalStepsKnown,
            markdownChars,
            markdownBytes: fs.statSync(markdownPath).size,
            assetsCopied: new Set(assets.flatMap(asset => asset.exportPath ? [asset.exportPath] : [])).size,
            assetsSkipped: assets.filter(asset => asset.warning && !asset.exportPath).length,
            embeddedPdfAttachments,
        },
    };
}

export function formatConversationExportResult(result: ConversationExportResult): string {
    const lines = [
        `${result.success ? "✅" : "⚠️"} Conversation exported`,
        `📂 对话: ${result.conversationId}`,
        `🔗 数据链路: ${result.chainUsed}`,
        `📁 导出目录: ${result.exportDir}`,
        result.markdownPath ? `📄 Markdown: ${result.markdownPath}` : "",
        result.pdfPath ? `📕 PDF: ${result.pdfPath}` : "📕 PDF: 未生成",
        result.htmlPath ? `🌐 HTML: ${result.htmlPath}` : "",
        `📋 Manifest: ${result.manifestPath}`,
        `📊 轮次: ${result.stats.roundsExported}/${result.stats.totalRoundsKnown === false ? "总数未核实" : result.stats.totalRounds} | Markdown ${result.stats.markdownBytes === undefined ? result.stats.markdownChars + "字符" : (result.stats.markdownBytes / 1024).toFixed(1) + "KiB"} | assets ${result.stats.assetsCopied} copied / ${result.stats.assetsSkipped} skipped`,
        result.stats.embeddedPdfAttachments > 0 ? `🧷 PDF 原生附件嵌入: ${result.stats.embeddedPdfAttachments}` : "",
    ].filter(Boolean);
    if (result.warnings.length) {
        lines.push("");
        lines.push("⚠️ Warnings:");
        for (const warning of result.warnings.slice(0, 12)) lines.push(`- ${warning}`);
        if (result.warnings.length > 12) lines.push(`- ... 还有 ${result.warnings.length - 12} 条 warning，详见 manifest.json`);
    }
    return lines.join("\n");
}
