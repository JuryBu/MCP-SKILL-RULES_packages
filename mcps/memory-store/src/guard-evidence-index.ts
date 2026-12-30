import crypto from "crypto";
import { sliceUnicodeSafe } from "./unicode-text.js";
import fs from "fs";
import path from "path";
import { spawn, execFile } from "child_process";
import { promisify } from "util";
import { TEMP_DIR, ensureTempDir } from "./temp-store.js";
import { StringDecoder } from "string_decoder";
import { readGuardVisualReview } from "./guard-visual-review.js";

export const GUARD_EVIDENCE_INDEX_START = "<<<GUARD_EVIDENCE_INDEX>>>";
export const GUARD_EVIDENCE_INDEX_END = "<<<END_GUARD_EVIDENCE_INDEX>>>";
const GUARD_EVIDENCE_INDEX_VERSION = 4;
const DEFAULT_PER_FILE_CHARS = Number(process.env.MEMORY_STORE_GUARD_EVIDENCE_FILE_CHARS || 24_000);
const DEFAULT_TOTAL_CHARS = Number(process.env.MEMORY_STORE_GUARD_EVIDENCE_TOTAL_CHARS || 80_000);
const DIRECT_TEXT_MAX_BYTES = Number(process.env.MEMORY_STORE_GUARD_EVIDENCE_DIRECT_TEXT_BYTES || 2 * 1024 * 1024);
const ARTIFACT_MAX_BYTES = Number(process.env.MEMORY_STORE_GUARD_EVIDENCE_ARTIFACT_MAX_BYTES || 768 * 1024);
const CLI_TIMEOUT_MS = Number(process.env.MEMORY_STORE_GUARD_EVIDENCE_CLI_TIMEOUT_MS || 120_000);
const PYTHON_TIMEOUT_MS = Number(process.env.MEMORY_STORE_GUARD_EVIDENCE_PYTHON_TIMEOUT_MS || 90_000);
const CLI_ATTEMPTS_PER_MODEL = Math.max(1, Number(process.env.MEMORY_STORE_GUARD_EVIDENCE_CLI_RETRIES || 0) + 1);

export type GuardEvidenceKind = "text" | "csv" | "image" | "pdf" | "doc" | "sheet" | "epub" | "video" | "binary";
export type GuardEvidenceIngestMode =
    | "direct_text"
    | "image_metadata"
    | "visual_review"
    | "agentic_index"
    | "structured_extract"
    | "unreadable_stub";
export type GuardEvidenceIndexMode = "auto" | "reuse" | "rebuild" | "off";
export type GuardEvidenceReadStatus = "complete" | "partial" | "unread";

export interface GuardEvidenceCoverage {
    requestedAssets: number;
    completeAssets: number;
    partialAssets: number;
    unreadAssets: number;
    sourceChars: number;
    includedChars: number;
    truncated: boolean;
    coverageGaps: string[];
}

export interface GuardEvidenceAssetInput {
    path: string;
    visualReview?: string;
    label?: string;
    type?: string;
    role?: string;
    range?: string;
    maxChars?: number;
}

export interface GuardEvidenceBudget {
    sourceBodyChars: number;
    sourceMetadataChars: number;
    requiredChars: number;
    grantedChars: number;
    shortfallChars: number;
    completeSourceKnown: boolean;
}

export interface GuardEvidenceIndexItem {
    path: string;
    label?: string;
    role?: string;
    kind: GuardEvidenceKind;
    ingestMode: GuardEvidenceIngestMode;
    parser: string;
    ok: boolean;
    artifactPath?: string;
    cachePath?: string;
    sizeBytes?: number;
    sourceSha256?: string;
    prefixSha256?: string;
    reviewSha256?: string;
    mtimeMs?: number;
    text: string;
    warnings: string[];
    requestedRange?: string;
    sourceReadStatus: GuardEvidenceReadStatus;
    readStatus: GuardEvidenceReadStatus;
    sourceChars: number;
    includedChars: number;
    truncated: boolean;
    coverageGaps: string[];
    includedStart?: number;
    includedEnd?: number;
    budget?: GuardEvidenceBudget;
}

type GuardEvidenceSourceItem = Omit<GuardEvidenceIndexItem, "sourceChars" | "includedChars">;

export interface GuardEvidenceIndexResult {
    text: string;
    items: GuardEvidenceIndexItem[];
    manifestPath: string;
    coverage: GuardEvidenceCoverage;
}

interface BuildGuardEvidenceIndexOptions {
    preview?: boolean;
    indexMode?: GuardEvidenceIndexMode;
    maxTotalChars?: number;
    maxFileChars?: number;
}

interface CliIndexResult {
    cli: "gemini" | "codex";
    text: string;
    artifactPath: string;
    notes: string[];
}

interface SpawnResult {
    exitCode: number | null;
    timedOut: boolean;
    stdoutPath: string;
    stderrPath: string;
}

function killProcessTree(pid?: number): void {
    if (!pid) return;
    if (process.platform === "win32") {
        execFile("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true }, () => {});
        return;
    }
    try {
        process.kill(-pid, "SIGKILL");
    } catch {
        try {
            process.kill(pid, "SIGKILL");
        } catch {
            // best effort cleanup
        }
    }
}

function killProcessesMatching(needle: string): void {
    if (!needle || process.platform !== "win32") return;
    const script = [
        `$needle = ${psSingleQuoted(needle)}`,
        "$current = $PID",
        "Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -ne $current -and $_.CommandLine -like ('*' + $needle + '*') } | ForEach-Object {",
        "  Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue",
        "}",
    ].join("\n");
    execFile("powershell.exe", ["-NoProfile", "-Command", script], { windowsHide: true }, () => {});
}

const execFileAsync = promisify(execFile);

const TEXT_EXTENSIONS = new Set([
    ".txt", ".md", ".markdown", ".json", ".jsonl", ".yaml", ".yml", ".toml", ".ini", ".cfg", ".conf",
    ".xml", ".html", ".htm", ".log", ".sql", ".py", ".js", ".jsx", ".mjs", ".cjs", ".ts", ".tsx", ".mts", ".cts", ".c", ".cc", ".cpp",
    ".h", ".hpp", ".java", ".go", ".rs", ".sh", ".ps1", ".bat", ".cmd",
]);
const CHECKSUM_MANIFEST_EXTENSIONS = new Set([
    ".sha256", ".sha256sum", ".sha256sums",
    ".sha384", ".sha384sum", ".sha384sums",
    ".sha512", ".sha512sum", ".sha512sums",
    ".sha1", ".sha1sum", ".sha1sums",
    ".md5", ".md5sum", ".md5sums",
]);
const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp", ".tif", ".tiff", ".svg"]);
const PDF_EXTENSIONS = new Set([".pdf"]);
const DOC_EXTENSIONS = new Set([".docx", ".doc"]);
const SHEET_EXTENSIONS = new Set([".xlsx", ".xls", ".ods"]);
const EPUB_EXTENSIONS = new Set([".epub"]);
const VIDEO_EXTENSIONS = new Set([".mp4", ".mov", ".mkv", ".avi", ".webm"]);

function clip(text: string, maxChars: number): string {
    const budget = normalizeBudget(maxChars, 0);
    if (text.length <= budget) return text;
    const fenceLength = (text.match(/`+/gu) || []).reduce((longest, run) => Math.max(longest, run.length + 1), 3);
    const fence = "`".repeat(fenceLength);
    const opening = `...[truncated ${text.length} chars; full index in artifactPath]\n${fence}text\n`;
    const closing = `\n${fence}`;
    if (opening.length + closing.length >= budget) return "";
    return `${opening}${sliceUnicodeSafe(text, 0, budget - opening.length - closing.length)}${closing}`;
}

function normalizeBudget(value: number | undefined, fallback: number): number {
    const candidate = value === undefined ? fallback : value;
    return typeof candidate === "number" && Number.isFinite(candidate)
        ? Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, Math.floor(candidate)))
        : 0;
}

function sha256Text(text: string): string {
    return crypto.createHash("sha256").update(text, "utf8").digest("hex");
}

function safeName(input: string): string {
    return input.replace(/[^\w.-]+/gu, "_").slice(0, 80) || "index";
}

function nowStamp(): string {
    const now = new Date();
    const random = Math.random().toString(36).slice(2, 8);
    return `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, "0")}${String(now.getDate()).padStart(2, "0")}-${String(now.getHours()).padStart(2, "0")}${String(now.getMinutes()).padStart(2, "0")}${String(now.getSeconds()).padStart(2, "0")}${String(now.getMilliseconds()).padStart(3, "0")}-${process.pid}-${random}`;
}

export function guardEvidenceIndexDir(preview = false): string {
    const directory = path.join(TEMP_DIR, "stage-guard-evidence-indexes");
    if (preview) return directory;
    ensureTempDir();
    fs.mkdirSync(directory, { recursive: true });
    return directory;
}

function isChecksumManifestPath(filePath: string): boolean {
    let baseName = path.basename(filePath);
    if (process.platform === "win32") {
        const streamIndex = baseName.indexOf(":");
        if (streamIndex >= 0) baseName = baseName.slice(0, streamIndex);
    }
    return CHECKSUM_MANIFEST_EXTENSIONS.has(path.extname(baseName).toLowerCase());
}

class ChecksumManifestInvalidError extends Error {
    constructor(readonly classifiedKind: GuardEvidenceKind, message: string) {
        super(message);
        this.name = "ChecksumManifestInvalidError";
    }
}

function classifyEvidencePath(filePath: string, explicitType?: string): GuardEvidenceKind {
    const rawType = explicitType?.toLowerCase().trim();
    if (rawType && ["text", "csv", "image", "pdf", "doc", "sheet", "epub", "video", "binary"].includes(rawType)) {
        return rawType as GuardEvidenceKind;
    }
    const extension = path.extname(filePath).toLowerCase();
    if (IMAGE_EXTENSIONS.has(extension)) return "image";
    if (PDF_EXTENSIONS.has(extension)) return "pdf";
    if (DOC_EXTENSIONS.has(extension)) return "doc";
    if (SHEET_EXTENSIONS.has(extension)) return "sheet";
    if (EPUB_EXTENSIONS.has(extension)) return "epub";
    if (VIDEO_EXTENSIONS.has(extension)) return "video";
    if (extension === ".csv" || extension === ".tsv") return "csv";
    if (TEXT_EXTENSIONS.has(extension) || CHECKSUM_MANIFEST_EXTENSIONS.has(extension)) return "text";
    return "binary";
}

function parseRange(range: string | undefined, lines: string[], prefixTruncated: boolean): { text: string; complete: boolean; gaps: string[] } {
    const result = (text: string, complete: boolean) => ({ text, complete, gaps: complete ? [] : [prefixTruncated
        ? "requested_range_incomplete: 请求范围超出已读取前缀，剩余源文本字符数未知"
        : "requested_range_incomplete: 请求行超出文件末尾"] });
    if (!range) return result(lines.join("\n"), !prefixTruncated);
    const completeLines = prefixTruncated ? Math.max(0, lines.length - 1) : lines.length;
    const lineRange = range.match(/^#?(\d+)-(\d+)$/u);
    if (lineRange) {
        const start = Number(lineRange[1]);
        const end = Number(lineRange[2]);
        if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || end < start) throw new Error(`无效文本范围: ${range}`);
        return result(lines.slice(start - 1, end).join("\n"), end <= completeLines);
    }
    const first = range.match(/^first(\d+)$/iu);
    const last = range.match(/^last(\d+)$/iu);
    if (first || last) {
        const count = Number((first || last)![1]);
        if (!Number.isSafeInteger(count) || count < 1) throw new Error(`无效文本范围: ${range}`);
        if (last && prefixTruncated) return {
            text: "", complete: false,
            gaps: ["requested_range_unreached: lastN 请求的文件尾部超出直接读取前缀，未取得请求范围，源文本字符数未知"],
        };
        return result((first ? lines.slice(0, count) : lines.slice(-count)).join("\n"), !prefixTruncated || count <= completeLines);
    }
    throw new Error(`不支持的文本范围: ${range}`);
}

interface Utf8PrefixReadResult {
    text: string;
    truncated: boolean;
    sha256?: string;
    prefixSha256?: string;
    sizeBytes?: number;
    mtimeMs?: number;
}

function sameRegularFileIdentity(before: fs.BigIntStats, after: fs.BigIntStats): boolean {
    return before.isFile() && after.isFile()
        && before.dev === after.dev
        && before.ino === after.ino
        && before.size === after.size
        && before.mtimeNs === after.mtimeNs
        && before.ctimeNs === after.ctimeNs;
}

function trimIncompleteUtf8Tail(bytes: Buffer): Buffer {
    let index = bytes.length - 1;
    let continuations = 0;
    while (index >= 0 && continuations < 3 && (bytes[index] & 0xc0) === 0x80) {
        index--;
        continuations++;
    }
    if (index < 0) return bytes;
    const lead = bytes[index];
    if (lead === 0xc0 || lead === 0xc1 || lead > 0xf4) return bytes;
    let expected = 0;
    if ((lead & 0xe0) === 0xc0) expected = 2;
    else if ((lead & 0xf0) === 0xe0) expected = 3;
    else if ((lead & 0xf8) === 0xf0) expected = 4;
    else return bytes;
    if (bytes.length - index >= expected) return bytes;
    if (continuations > 0) {
        const second = bytes[index + 1];
        if (lead === 0xe0 && second < 0xa0) return bytes;
        if (lead === 0xed && second > 0x9f) return bytes;
        if (lead === 0xf0 && second < 0x90) return bytes;
        if (lead === 0xf4 && second > 0x8f) return bytes;
    }
    return bytes.subarray(0, index);
}

function hasDisallowedControlChars(text: string): boolean {
    for (let position = 0; position < text.length; position++) {
        const code = text.charCodeAt(position);
        if ((code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) || (code >= 0x7f && code <= 0x9f)) {
            return true;
        }
    }
    return false;
}

function readStrictChecksumTextPrefix(filePath: string, maxBytes: number): Utf8PrefixReadResult {
    const lstatBefore = fs.lstatSync(filePath, { bigint: true });
    if (lstatBefore.isSymbolicLink()) {
        throw new ChecksumManifestInvalidError("binary", "checksum_manifest_symlink: 校验清单为符号链接，拒绝作为可读文本");
    }
    if (!lstatBefore.isFile()) {
        throw new ChecksumManifestInvalidError("binary", "需要常规文件");
    }
    const openFlags = (fs.constants.O_RDONLY || 0) | (fs.constants.O_NOFOLLOW || 0);
    let descriptor: number;
    try {
        descriptor = fs.openSync(filePath, openFlags);
    } catch (error) {
        const code = (error as NodeJS.ErrnoException)?.code;
        if (code === "ELOOP") {
            throw new ChecksumManifestInvalidError("binary", "checksum_manifest_symlink: 校验清单为符号链接，拒绝作为可读文本");
        }
        if (code === "ENOENT") {
            throw new ChecksumManifestInvalidError("binary", "checksum_manifest_changed: 校验清单读取期间被替换或删除，拒绝采信");
        }
        throw error;
    }
    try {
        const fdBefore = fs.fstatSync(descriptor, { bigint: true });
        if (!sameRegularFileIdentity(lstatBefore, fdBefore)) {
            throw new ChecksumManifestInvalidError("binary", "checksum_manifest_changed: 校验清单读取期间被替换或修改，拒绝采信");
        }
        if (fdBefore.size === 0n) {
            throw new ChecksumManifestInvalidError("text", "checksum_manifest_empty: 校验清单为空文件，未作为可读文本");
        }
        const byteCount = Math.min(Number(fdBefore.size), maxBytes);
        const buffer = Buffer.allocUnsafe(byteCount);
        let filled = 0;
        while (filled < byteCount) {
            const count = fs.readSync(descriptor, buffer, filled, byteCount - filled, filled);
            if (!count) break;
            filled += count;
        }
        const fdAfter = fs.fstatSync(descriptor, { bigint: true });
        let namedAfter: fs.BigIntStats;
        try {
            namedAfter = fs.lstatSync(filePath, { bigint: true });
        } catch {
            throw new ChecksumManifestInvalidError("binary", "checksum_manifest_changed: 校验清单读取期间被替换或删除，拒绝采信");
        }
        if (filled !== byteCount || !sameRegularFileIdentity(fdBefore, fdAfter) || !sameRegularFileIdentity(fdBefore, namedAfter)) {
            throw new ChecksumManifestInvalidError("binary", "checksum_manifest_changed: 校验清单读取期间被替换或修改，拒绝采信");
        }
        const bytes = buffer.subarray(0, filled);
        const truncated = BigInt(filled) < fdBefore.size;
        if (bytes.includes(0)) {
            throw new ChecksumManifestInvalidError("binary", "checksum_manifest_binary: 校验清单包含 NUL 字节，疑似二进制文件，拒绝作为可读文本");
        }
        const decodeSlice = truncated ? trimIncompleteUtf8Tail(bytes) : bytes;
        let text: string;
        try {
            text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(decodeSlice);
        } catch {
            throw new ChecksumManifestInvalidError("binary", "checksum_manifest_binary: 校验清单不是有效 UTF-8 文本，拒绝作为可读文本");
        }
        if (hasDisallowedControlChars(text)) {
            throw new ChecksumManifestInvalidError("binary", "checksum_manifest_binary: 校验清单包含非法控制字符，疑似二进制文件，拒绝作为可读文本");
        }
        if (!text.trim().length) {
            throw new ChecksumManifestInvalidError("text", "checksum_manifest_empty: 校验清单为空或仅含空白，未作为可读文本");
        }
        const digest = crypto.createHash("sha256").update(bytes).digest("hex");
        return {
            text,
            truncated,
            ...(truncated ? { prefixSha256: digest } : { sha256: digest }),
            sizeBytes: Number(fdBefore.size),
            mtimeMs: Number(fdBefore.mtimeMs),
        };
    } finally {
        fs.closeSync(descriptor);
    }
}

function readUtf8Prefix(filePath: string, maxBytes: number): Utf8PrefixReadResult {
    const stat = fs.statSync(filePath);
    const byteCount = Math.min(stat.size, maxBytes);
    const descriptor = fs.openSync(filePath, "r");
    try {
        const buffer = Buffer.alloc(byteCount);
        const bytesRead = fs.readSync(descriptor, buffer, 0, byteCount, 0);
        const truncated = bytesRead < stat.size;
        const decoder = new StringDecoder("utf8");
        const bytes = buffer.subarray(0, bytesRead);
        const digest = crypto.createHash("sha256").update(bytes).digest("hex");
        return { text: decoder.write(bytes) + (truncated ? "" : decoder.end()), truncated,
            ...(truncated ? { prefixSha256: digest } : { sha256: digest }) };
    } finally {
        fs.closeSync(descriptor);
    }
}

function buildArtifactPath(filePath: string, suffix: string, preview = false): string {
    return path.join(guardEvidenceIndexDir(preview), `${safeName(path.basename(filePath))}_${safeName(suffix)}_${nowStamp()}.md`);
}

function wrapIndexMarkdown(markdown: string): string {
    return `${GUARD_EVIDENCE_INDEX_START}\n${markdown.trim()}\n${GUARD_EVIDENCE_INDEX_END}\n`;
}

function extractMarkedIndex(text: string, artifactPath: string): string {
    const end = text.lastIndexOf(GUARD_EVIDENCE_INDEX_END);
    const start = end >= 0 ? text.lastIndexOf(GUARD_EVIDENCE_INDEX_START, end) : -1;
    if (start >= 0 && end > start) {
        return text.slice(start + GUARD_EVIDENCE_INDEX_START.length, end).trim();
    }
    throw new Error(`${artifactPath} 未找到 ${GUARD_EVIDENCE_INDEX_START}/${GUARD_EVIDENCE_INDEX_END} 标记`);
}

function readMarkedArtifact(artifactPath: string, maxBytes = ARTIFACT_MAX_BYTES, storeFramed = false): string {
    const stat = fs.statSync(artifactPath);
    if (stat.size > maxBytes) {
        throw new Error(`${artifactPath} 过大 (${stat.size} bytes > ${maxBytes} bytes)，拒绝读入 Guard prompt`);
    }
    const raw = fs.readFileSync(artifactPath, "utf-8");
    if (storeFramed && (!raw.startsWith(`${GUARD_EVIDENCE_INDEX_START}\n`) || !raw.endsWith(`${GUARD_EVIDENCE_INDEX_END}\n`))) {
        throw new Error(`${artifactPath} 缺少完整索引外层标记`);
    }
    const text = storeFramed
        ? raw.slice(GUARD_EVIDENCE_INDEX_START.length + 1, raw.length - GUARD_EVIDENCE_INDEX_END.length - 1).trim()
        : extractMarkedIndex(raw, artifactPath);
    if (text.length < 40) {
        throw new Error(`Guard 证据索引过短 (${text.length} chars): ${artifactPath}`);
    }
    return text;
}

function metadataFor(filePath: string): { sizeBytes: number; mtimeMs: number } {
    const stat = fs.statSync(filePath);
    return { sizeBytes: stat.size, mtimeMs: stat.mtimeMs };
}

function cacheKey(
    input: GuardEvidenceAssetInput,
    resolvedPath: string,
    kind: GuardEvidenceKind,
    metadataOverride?: { sizeBytes: number; mtimeMs: number },
): string {
    const metadata = metadataOverride ?? metadataFor(resolvedPath);
    return sha256Text(JSON.stringify({
        version: GUARD_EVIDENCE_INDEX_VERSION,
        path: resolvedPath,
        kind,
        label: input.label || "",
        type: input.type || "",
        role: input.role || "",
        range: input.range || "",
        sizeBytes: metadata.sizeBytes,
        mtimeMs: Math.round(metadata.mtimeMs),
    }));
}

function cachePathFor(key: string, preview = false): string {
    return path.join(guardEvidenceIndexDir(preview), `${key}.json`);
}

function readCachedIndex(cachePath: string): GuardEvidenceSourceItem | null {
    try {
        if (!fs.existsSync(cachePath)) return null;
        const cached = JSON.parse(fs.readFileSync(cachePath, "utf-8")) as GuardEvidenceSourceItem & { version?: number };
        if (cached.version !== GUARD_EVIDENCE_INDEX_VERSION) return null;
        if (!["complete", "partial", "unread"].includes(cached.sourceReadStatus)
            || cached.readStatus !== cached.sourceReadStatus || typeof cached.truncated !== "boolean"
            || !Array.isArray(cached.coverageGaps) || !Array.isArray(cached.warnings)) return null;
        if (!cached.artifactPath || !fs.existsSync(cached.artifactPath)) return null;
        const maxBytes = cached.ingestMode === "direct_text" ? Math.max(ARTIFACT_MAX_BYTES, DIRECT_TEXT_MAX_BYTES + 64 * 1024) : ARTIFACT_MAX_BYTES;
        const text = readMarkedArtifact(cached.artifactPath, maxBytes, cached.ingestMode !== "agentic_index");
        return { ...cached, text };
    } catch {
        return null;
    }
}

function writeCachedIndex(cachePath: string, item: GuardEvidenceSourceItem): void {
    const tmpPath = `${cachePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify({ version: GUARD_EVIDENCE_INDEX_VERSION, ...item, text: undefined }, null, 2), "utf-8");
    try {
        fs.renameSync(tmpPath, cachePath);
    } catch (error) {
        try { fs.unlinkSync(tmpPath); } catch {}
        throw error;
    }
}

function writeIndexArtifact(filePath: string, suffix: string, markdown: string, preview = false): string {
    const artifactPath = buildArtifactPath(filePath, suffix, preview);
    if (!preview) fs.writeFileSync(artifactPath, wrapIndexMarkdown(markdown), "utf-8");
    return artifactPath;
}

function formatBaseHeader(
    input: GuardEvidenceAssetInput,
    resolvedPath: string,
    kind: GuardEvidenceKind,
    metadataOverride?: { sizeBytes: number; mtimeMs: number },
): string[] {
    let metadata = metadataOverride;
    if (!metadata) {
        try {
            const linkStat = fs.lstatSync(resolvedPath);
            if (!linkStat.isSymbolicLink()) metadata = { sizeBytes: linkStat.size, mtimeMs: linkStat.mtimeMs };
        } catch {
            metadata = undefined;
        }
    }
    return [
        `# Guard 外部证据索引：${input.label || path.basename(resolvedPath)}`,
        "",
        `- 路径：${resolvedPath}`,
        `- 类型：${kind}`,
        input.role ? `- 证据角色：${input.role}` : undefined,
        input.range ? `- 范围提示：${input.range}` : undefined,
        metadata ? `- 大小：${metadata.sizeBytes} bytes` : undefined,
        metadata ? `- 修改时间：${new Date(metadata.mtimeMs).toISOString()}` : undefined,
        "",
    ].filter((line): line is string => Boolean(line));
}

function buildUnreadableItem(input: GuardEvidenceAssetInput, resolvedPath: string, kind: GuardEvidenceKind, reason: string, preview = false): GuardEvidenceSourceItem {
    const markdown = [
        ...formatBaseHeader(input, resolvedPath, kind),
        "## 读取状态",
        `- 状态：未能读取`,
        `- 原因：${reason}`,
        "",
        "## Guard 使用提示",
        "- 该证据文件不能作为已验证事实，只能作为缺失证据或需人工补证的提示。",
    ].join("\n");
    const artifactPath = writeIndexArtifact(resolvedPath, "unreadable", markdown, preview);
    return {
        path: resolvedPath,
        label: input.label,
        role: input.role,
        kind,
        ingestMode: "unreadable_stub",
        parser: "stub",
        ok: false,
        artifactPath,
        text: markdown,
        warnings: [reason],
        requestedRange: input.range,
        sourceReadStatus: "unread",
        readStatus: "unread",
        truncated: false,
        coverageGaps: [reason, "source_text_unknown: 未读取源内容，源文本字符数未知"],
    };
}

function indexTextFile(
    input: GuardEvidenceAssetInput,
    resolvedPath: string,
    kind: GuardEvidenceKind,
    preview = false,
    preloaded?: Utf8PrefixReadResult,
    checksumManifest = false,
): GuardEvidenceSourceItem {
    const prefix = preloaded ?? readUtf8Prefix(resolvedPath, DIRECT_TEXT_MAX_BYTES);
    const jsonSelection = input.range?.startsWith("json:");
    const scoped = jsonSelection
        ? selectGuardJsonFields(prefix.text, input.range!.slice(5), prefix.truncated)
        : parseRange(input.range, prefix.text.split(/\r?\n/u), prefix.truncated);
    const checksumTruncated = checksumManifest && prefix.truncated;
    const effectiveComplete = scoped.complete && !checksumTruncated;
    const gaps = checksumTruncated
        ? [...scoped.gaps, "checksum_manifest_truncated: 校验清单超过直接读取上限，尾部字节未核验，不能标记为完整"]
        : scoped.gaps;
    const readModeText = jsonSelection
        ? "指定JSON Pointer原字段；未选择字段不进入审查输入"
        : checksumManifest
            ? "UTF-8 校验清单纯文本前缀读取（仅作为可读文本读入，未自动核对清单内所列文件的实际摘要）"
            : "UTF-8 前缀读取";
    const fileMeta = prefix.sizeBytes !== undefined && prefix.mtimeMs !== undefined
        ? { sizeBytes: prefix.sizeBytes, mtimeMs: prefix.mtimeMs }
        : metadataFor(resolvedPath);
    const markdown = [
        ...formatBaseHeader(input, resolvedPath, kind, fileMeta),
        "## 类型与读取方式",
        `- 读取方式：${readModeText}${prefix.truncated ? "（源文件过大，已按字节预算截断）" : ""}`,
        ...(jsonSelection && prefix.sha256 ? [`- 源文件SHA256：${prefix.sha256}`] : []),
        "",
        "## 文本摘录",
        "```text",
        scoped.text,
        "```",
        "",
        "## 不确定性与盲点",
        effectiveComplete ? "- 已读取请求范围内文本。" : "- 请求范围或源文件未全量读取；剩余源文本字符数未知。",
        ...(checksumManifest ? ["- 仅核实该清单文件本身为可读 UTF-8 文本，未自动重新计算或核验清单内引用的目标文件摘要。"] : []),
    ].join("\n");
    const artifactPath = writeIndexArtifact(resolvedPath, "text", markdown, preview);
    return {
        path: resolvedPath,
        label: input.label,
        role: input.role,
        kind,
        ingestMode: "direct_text",
        parser: jsonSelection ? "json-pointer-fields" : checksumManifest ? "utf8-checksum-text" : kind === "csv" ? "csv/text-prefix" : "utf8-prefix",
        sourceSha256: prefix.sha256,
        prefixSha256: prefix.prefixSha256,
        ok: true,
        artifactPath,
        text: markdown,
        warnings: gaps,
        requestedRange: input.range,
        sourceReadStatus: effectiveComplete ? "complete" : scoped.text ? "partial" : "unread",
        readStatus: effectiveComplete ? "complete" : scoped.text ? "partial" : "unread",
        truncated: !effectiveComplete,
        coverageGaps: gaps,
        ...fileMeta,
    };
}

export function selectGuardJsonFields(text: string, selection: string, prefixTruncated = false): { text: string; complete: boolean; gaps: string[] } {
    if (prefixTruncated) return { text: "", complete: false, gaps: ["json_source_incomplete: JSON源文件超过读取预算，未解析不完整原件"] };
    const pointers: unknown = selection.startsWith("[") ? JSON.parse(selection) : [selection];
    if (!Array.isArray(pointers) || !pointers.length || pointers.length > 64 || pointers.some(pointer => typeof pointer !== "string" || (pointer !== "" && !pointer.startsWith("/")))) throw new Error("json range requires 1-64 JSON Pointers");
    const source = JSON.parse(text.replace(/^\uFEFF/u, ""));
    const fields: Array<{ pointer: string; value: unknown }> = [];
    const gaps: string[] = [];
    for (const pointer of pointers as string[]) {
        if (/~(?:[^01]|$)/u.test(pointer)) throw new Error(`invalid JSON Pointer escape: ${pointer}`);
        let value: unknown = source;
        let found = true;
        for (const segment of pointer === "" ? [] : pointer.slice(1).split("/")) {
            const key = segment.replace(/~1/gu, "/").replace(/~0/gu, "~");
            if (Array.isArray(value) && (!/^(?:0|[1-9]\d*)$/u.test(key) || !Number.isSafeInteger(Number(key)) || Number(key) >= value.length)) { found = false; break; }
            if (value === null || typeof value !== "object" || !Object.prototype.hasOwnProperty.call(value, key)) { found = false; break; }
            value = (value as Record<string, unknown>)[key];
        }
        if (found) fields.push({ pointer, value });
        else gaps.push(`json_pointer_missing: ${pointer}`);
    }
    return { text: JSON.stringify({ fields }, null, 2), complete: gaps.length === 0, gaps };
}

function indexImageMetadata(input: GuardEvidenceAssetInput, resolvedPath: string, preview = false): GuardEvidenceSourceItem {
    const fileMeta = metadataFor(resolvedPath);
    const markdown = [
        ...formatBaseHeader(input, resolvedPath, "image", fileMeta),
        "## 类型与读取方式",
        "- 读取方式：图片元信息索引。当前 Guard 模型输入仍为纯文本；若未启用 CLI/视觉预处理，不能声称已看见图片内容。",
        "",
        "## Guard 使用提示",
        "- 可用于证明图片文件存在、路径可访问、作为待视觉审查证据。",
        "- 需要判断画面时，可用 visualReview 附上与原图逐张对应的独立读图记录。",
        "",
        "## 不确定性与盲点",
        "- 未做 OCR、布局识别或视觉理解。",
    ].join("\n");
    const artifactPath = writeIndexArtifact(resolvedPath, "image", markdown, preview);
    return {
        path: resolvedPath,
        label: input.label,
        role: input.role,
        kind: "image",
        ingestMode: "image_metadata",
        parser: "image-metadata",
        ok: true,
        artifactPath,
        text: markdown,
        warnings: ["图片未做 OCR/视觉理解，仅记录元信息"],
        requestedRange: input.range,
        sourceReadStatus: "partial",
        readStatus: "partial",
        truncated: false,
        coverageGaps: ["image_metadata_only: 图片内容未读取，源文本字符数未知"],
        ...fileMeta,
    };
}

function psSingleQuoted(text: string): string {
    return `'${text.replace(/'/gu, "''")}'`;
}

function splitCsvEnv(name: string, fallback: string[]): string[] {
    const value = process.env[name];
    if (!value) return fallback;
    const items = value.split(",").map((item) => item.trim()).filter(Boolean);
    return items.length > 0 ? items : fallback;
}

function geminiAttempts(filePath: string): Array<{ model: string; approvalMode: string }> {
    const extension = path.extname(filePath).toLowerCase();
    const defaultModels = extension === ".pdf" || VIDEO_EXTENSIONS.has(extension)
        ? ["gemini-3.1-pro-preview", "auto-gemini-3", "gemini-2.5-pro", "gemini-3.1-flash-lite-preview", "gemini-2.5-flash-lite", "gemini-2.5-flash"]
        : ["auto-gemini-3", "gemini-3.1-pro-preview", "gemini-2.5-pro", "gemini-3.1-flash-lite-preview", "gemini-2.5-flash-lite", "gemini-2.5-flash"];
    const models = splitCsvEnv("MEMORY_STORE_GUARD_EVIDENCE_GEMINI_MODELS", defaultModels);
    const approvalModes = splitCsvEnv("MEMORY_STORE_GUARD_EVIDENCE_GEMINI_APPROVAL_MODES", ["auto_edit", "yolo"]);
    return models.flatMap((model) => approvalModes.map((approvalMode) => ({ model, approvalMode })));
}

function codexAttempts(): Array<{ model: string; reasoning: string }> {
    return splitCsvEnv("MEMORY_STORE_GUARD_EVIDENCE_CODEX_MODELS", [
        "gpt-5.4:medium",
        "gpt-5.4:low",
        "gpt-5.4-mini:medium",
        "gpt-5.4-mini:low",
    ]).map((item) => {
        const [model, reasoning] = item.split(":");
        return {
            model: model || "gpt-5.4",
            reasoning: reasoning || "medium",
        };
    });
}

function buildCliIndexPrompt(input: {
    filePath: string;
    label?: string;
    range?: string;
    kind: GuardEvidenceKind;
    artifactPath: string;
    cli: "gemini" | "codex";
}): string {
    const fileName = path.basename(input.filePath);
    const rangeText = input.range ? `用户额外要求的范围提示：${input.range}` : "用户没有给定范围；请自行选择最有价值的结构化读取方式。";
    const cliNote = input.cli === "gemini"
        ? "你可以使用 Gemini CLI 的文件读取、多模态和工具能力。PDF/视频/图片优先用原生多模态理解；Word/Excel/EPUB/其它复杂格式应主动用工具、脚本、解包、库解析或目录探查，不要只说无法读取。"
        : "你可以使用 Codex CLI 的本地工具、MCP、shell 和子代理能力。复杂文件应先做结构化抽取或分块读取，最终只写高密度索引。";
    return [
        "你在为 Stage Guard 准备外部证据文件索引。",
        "目标：只读分析一个证据文件，产出可供纯文本 Guard 审查的结构化索引。",
        cliNote,
        "源文件只读，禁止修改、移动或删除源文件。",
        "你必须把最终索引写入指定临时文件；不要把完整索引打印到 stdout。",
        `临时输出文件：${input.artifactPath}`,
        "stdout/stderr 只允许短状态、错误或诊断。",
        "临时输出文件必须包含以下两个标记，宿主只读取标记之间的 Markdown：",
        GUARD_EVIDENCE_INDEX_START,
        "... Markdown index ...",
        GUARD_EVIDENCE_INDEX_END,
        "",
        "索引必须包含：类型与读取方式、结构索引、关键证据、可引用短摘录、不确定性与盲点。",
        "如果文件很长，建立目录/分块索引，不要全文抄录。",
        "",
        GUARD_EVIDENCE_INDEX_START,
        `# Guard 外部证据索引：${input.label || fileName}`,
        "",
        `- 路径：${input.filePath}`,
        `- 文件名：${fileName}`,
        `- 类型：${input.kind}`,
        `- 范围提示：${rangeText}`,
        "",
        "## 类型与读取方式",
        "- 说明实际采用的读取路径、工具、失败兜底和覆盖范围",
        "",
        "## 结构索引",
        "- 按页码、章节、工作表、段落群、图片或媒体片段列出结构",
        "",
        "## 关键证据",
        "- 提炼与 Guard 验收最相关的事实、数据、命令、结果、图表/表格结论",
        "",
        "## 可引用摘录",
        "- 给出短摘录和来源位置；没有可引用文字时说明原因",
        "",
        "## 不确定性与盲点",
        "- 明确 OCR、版式、图片、视频、附件、公式或读取范围的不确定性",
        GUARD_EVIDENCE_INDEX_END,
        "",
        `现在开始处理文件：${fileName}`,
        `源文件绝对路径：${input.filePath}`,
    ].join("\n");
}

async function spawnPowerShellScript(script: string, cwd: string, logBasePath: string, timeoutMs = CLI_TIMEOUT_MS): Promise<SpawnResult> {
    const scriptPath = `${logBasePath}.ps1`;
    const stdoutPath = `${logBasePath}.stdout.txt`;
    const stderrPath = `${logBasePath}.stderr.txt`;
    fs.writeFileSync(scriptPath, `\uFEFF${script}`, "utf-8");
    fs.writeFileSync(stdoutPath, "", "utf-8");
    fs.writeFileSync(stderrPath, "", "utf-8");
    return await new Promise<SpawnResult>((resolve, reject) => {
        const stdoutDescriptor = fs.openSync(stdoutPath, "a");
        const stderrDescriptor = fs.openSync(stderrPath, "a");
        let settled = false;
        let timedOut = false;
        const child = spawn("powershell.exe", [
            "-NoProfile",
            "-ExecutionPolicy",
            "Bypass",
            "-File",
            scriptPath,
        ], {
            cwd,
            windowsHide: true,
            stdio: ["ignore", stdoutDescriptor, stderrDescriptor],
        });
        const timer = setTimeout(() => {
            timedOut = true;
            killProcessTree(child.pid);
            killProcessesMatching(path.basename(logBasePath).replace(/\.run$/u, ""));
            child.kill();
        }, timeoutMs);
        child.on("error", (error) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            fs.closeSync(stdoutDescriptor);
            fs.closeSync(stderrDescriptor);
            reject(error);
        });
        child.on("close", (exitCode) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            fs.closeSync(stdoutDescriptor);
            fs.closeSync(stderrDescriptor);
            resolve({ exitCode, timedOut, stdoutPath, stderrPath });
        });
    });
}

function readLogClip(filePath: string, maxChars: number): string {
    try {
        if (!fs.existsSync(filePath)) return "";
        const prefix = readUtf8Prefix(filePath, Math.max(4096, maxChars * 4));
        return clip(prefix.text, maxChars);
    } catch {
        return "";
    }
}

function buildGeminiScript(promptPath: string, artifactPath: string, model: string, approvalMode: string): string {
    const indexDir = path.dirname(artifactPath);
    return [
        "$ErrorActionPreference = 'Continue'",
        `$prompt = Get-Content -LiteralPath ${psSingleQuoted(promptPath)} -Raw -Encoding UTF8`,
        `& gemini --skip-trust --include-directories ${psSingleQuoted(indexDir)} --approval-mode ${psSingleQuoted(approvalMode)} -m ${psSingleQuoted(model)} -p $prompt --output-format text`,
        "exit $LASTEXITCODE",
    ].join("\n");
}

function buildCodexScript(promptPath: string, artifactPath: string, model: string, reasoning: string, cwd: string): string {
    const prompt = `Read and follow the full UTF-8 instructions in ${promptPath}. You must write the final Stage Guard evidence index to ${artifactPath}. Do not print the full index to stdout.`;
    return [
        "$ErrorActionPreference = 'Continue'",
        `$prompt = ${psSingleQuoted(prompt)}`,
        `& codex exec --dangerously-bypass-approvals-and-sandbox --ephemeral --skip-git-repo-check -C ${psSingleQuoted(cwd)} -m ${psSingleQuoted(model)} -c ${psSingleQuoted(`model_reasoning_effort=${reasoning}`)} $prompt`,
        "exit $LASTEXITCODE",
    ].join("\n");
}

async function runGeminiCliIndex(filePath: string, kind: GuardEvidenceKind, label?: string, range?: string): Promise<CliIndexResult> {
    const cwd = path.dirname(filePath);
    const notes: string[] = [];
    for (const attempt of geminiAttempts(filePath)) {
        for (let retry = 1; retry <= CLI_ATTEMPTS_PER_MODEL; retry += 1) {
            const artifactPath = buildArtifactPath(filePath, `gemini_${attempt.model}_${attempt.approvalMode}_try${retry}`);
            const promptPath = `${artifactPath}.prompt.txt`;
            fs.writeFileSync(promptPath, buildCliIndexPrompt({ filePath, label, range, kind, artifactPath, cli: "gemini" }), "utf-8");
            const logBase = `${artifactPath}.run`;
            try {
                const result = await spawnPowerShellScript(buildGeminiScript(promptPath, artifactPath, attempt.model, attempt.approvalMode), cwd, logBase);
                const text = readMarkedArtifact(artifactPath);
                return {
                    cli: "gemini",
                    text,
                    artifactPath,
                    notes: [
                        `Gemini CLI index ok: model=${attempt.model}, approvalMode=${attempt.approvalMode}, attempt=${retry}, timedOut=${result.timedOut}`,
                        `stdout=${result.stdoutPath}`,
                        `stderr=${result.stderrPath}`,
                    ],
                };
            } catch (error) {
                const stderr = readLogClip(`${logBase}.stderr.txt`, 900).trim();
                notes.push(`gemini model=${attempt.model} approval=${attempt.approvalMode} attempt=${retry} failed: ${error instanceof Error ? error.message : String(error)}${stderr ? ` | stderr: ${stderr}` : ""}`);
            }
        }
    }
    throw new Error(notes.join("\n") || "Gemini CLI 索引失败");
}

async function runCodexCliIndex(filePath: string, kind: GuardEvidenceKind, label?: string, range?: string): Promise<CliIndexResult> {
    const cwd = path.dirname(filePath);
    const notes: string[] = [];
    for (const attempt of codexAttempts()) {
        for (let retry = 1; retry <= CLI_ATTEMPTS_PER_MODEL; retry += 1) {
            const artifactPath = buildArtifactPath(filePath, `codex_${attempt.model}_${attempt.reasoning}_try${retry}`);
            const promptPath = `${artifactPath}.prompt.txt`;
            fs.writeFileSync(promptPath, buildCliIndexPrompt({ filePath, label, range, kind, artifactPath, cli: "codex" }), "utf-8");
            const logBase = `${artifactPath}.run`;
            try {
                const result = await spawnPowerShellScript(buildCodexScript(promptPath, artifactPath, attempt.model, attempt.reasoning, cwd), cwd, logBase);
                const text = readMarkedArtifact(artifactPath);
                return {
                    cli: "codex",
                    text,
                    artifactPath,
                    notes: [
                        `Codex CLI index ok: model=${attempt.model}, reasoning=${attempt.reasoning}, attempt=${retry}, timedOut=${result.timedOut}`,
                        `stdout=${result.stdoutPath}`,
                        `stderr=${result.stderrPath}`,
                    ],
                };
            } catch (error) {
                const stderr = readLogClip(`${logBase}.stderr.txt`, 900).trim();
                notes.push(`codex model=${attempt.model} reasoning=${attempt.reasoning} attempt=${retry} failed: ${error instanceof Error ? error.message : String(error)}${stderr ? ` | stderr: ${stderr}` : ""}`);
            }
        }
    }
    throw new Error(notes.join("\n") || "Codex CLI 索引失败");
}

function shouldTryCli(kind: GuardEvidenceKind): boolean {
    const mode = (process.env.MEMORY_STORE_GUARD_EVIDENCE_CLI_MODE || "auto").toLowerCase();
    if (mode === "off" || mode === "0" || mode === "false") return false;
    if (mode === "force" || mode === "always" || mode === "1" || mode === "true") return true;
    return kind === "pdf" || kind === "video";
}

async function runCliIndex(filePath: string, kind: GuardEvidenceKind, label?: string, range?: string): Promise<CliIndexResult> {
    const failures: string[] = [];
    try {
        return await runGeminiCliIndex(filePath, kind, label, range);
    } catch (error) {
        failures.push(`gemini: ${error instanceof Error ? error.message : String(error)}`);
    }
    try {
        return await runCodexCliIndex(filePath, kind, label, range);
    } catch (error) {
        failures.push(`codex: ${error instanceof Error ? error.message : String(error)}`);
    }
    throw new Error(failures.join("\n"));
}

function formatStructuredFallbackMarkdown(input: {
    title: string;
    filePath: string;
    method: string;
    structure: string[];
    keyPoints: string[];
    excerpts: string[];
    warnings: string[];
}): string {
    return [
        `# Guard 外部证据索引：${input.title}`,
        "",
        `- 路径：${input.filePath}`,
        "",
        "## 类型与读取方式",
        `- 读取方法：${input.method}`,
        "",
        "## 结构索引",
        ...(input.structure.length > 0 ? input.structure : ["- 未能提取结构信息"]),
        "",
        "## 关键证据",
        ...(input.keyPoints.length > 0 ? input.keyPoints : ["- 未提取到关键证据"]),
        "",
        "## 可引用摘录",
        ...(input.excerpts.length > 0 ? input.excerpts.map((line) => `- ${line}`) : ["- 无可直接引用摘录"]),
        "",
        "## 不确定性与盲点",
        ...(input.warnings.length > 0 ? input.warnings.map((line) => `- ${line}`) : ["- 当前结构化提取未覆盖复杂版式、图片和视觉细节"]),
    ].join("\n");
}

async function runPythonStructuredFallback(kind: GuardEvidenceKind, resolvedPath: string, label?: string): Promise<{ text: string; parser: string; warnings: string[]; artifactPath: string }> {
    const outputPath = buildArtifactPath(resolvedPath, "python-output").replace(/\.md$/u, ".json");
    const artifactPath = buildArtifactPath(resolvedPath, "python");
    const script = `
import json, os, re
from pathlib import Path
kind = os.environ["MEMORY_STORE_GUARD_EVIDENCE_KIND"]
file_path = Path(os.environ["MEMORY_STORE_GUARD_EVIDENCE_FILE"])
title = os.environ.get("MEMORY_STORE_GUARD_EVIDENCE_LABEL") or file_path.name
output_path = Path(os.environ["MEMORY_STORE_GUARD_EVIDENCE_OUTPUT"])
out = {"title": title, "method": "", "structure": [], "keyPoints": [], "excerpts": [], "warnings": []}

def clean_lines(lines, limit=10):
    cleaned = []
    for line in lines:
        text = re.sub(r"\\s+", " ", str(line)).strip()
        if text:
            cleaned.append(text)
    return cleaned[:limit]

if kind == "pdf":
    from pypdf import PdfReader
    reader = PdfReader(str(file_path))
    texts = []
    for idx, page in enumerate(reader.pages[:10], start=1):
        text = (page.extract_text() or "").strip()
        if text:
            texts.append((idx, text))
    out["method"] = "python+pypdf"
    out["structure"] = [f"- PDF 共 {len(reader.pages)} 页"] + [f"- 第 {idx} 页有可提取文本" for idx, _ in texts]
    all_text = "\\n".join(text for _, text in texts)
    out["keyPoints"] = [f"- {line}" for line in clean_lines(all_text.splitlines(), 12)]
    out["excerpts"] = clean_lines(all_text.splitlines(), 6)
    out["warnings"] = ["仅提取前 10 页可读文本；扫描件/OCR/复杂版式可能遗漏"]
elif kind == "doc":
    from docx import Document
    doc = Document(str(file_path))
    paragraphs = [p.text for p in doc.paragraphs if p.text.strip()]
    out["method"] = "python-docx"
    out["structure"] = [f"- 段落数: {len(paragraphs)}", f"- 表格数: {len(doc.tables)}"]
    out["keyPoints"] = [f"- {line}" for line in clean_lines(paragraphs, 12)]
    out["excerpts"] = clean_lines(paragraphs, 6)
    out["warnings"] = ["复杂排版、嵌入图片、批注和样式不会完整保留"]
elif kind == "sheet":
    from openpyxl import load_workbook
    wb = load_workbook(str(file_path), read_only=True, data_only=True)
    out["method"] = "openpyxl"
    for ws in wb.worksheets[:8]:
        out["structure"].append(f"- 工作表: {ws.title}")
        rows = []
        for row in ws.iter_rows(min_row=1, max_row=8, values_only=True):
            values = ["" if value is None else str(value) for value in row]
            if any(values):
                rows.append(" | ".join(values))
        for row in rows[:5]:
            out["keyPoints"].append(f"- [{ws.title}] {row}")
        if rows:
            out["excerpts"].append(f"[{ws.title}] " + rows[0])
    out["warnings"] = ["公式只读取 data_only 结果；复杂样式、图表和批注未覆盖"]
elif kind == "epub":
    from ebooklib import epub, ITEM_DOCUMENT
    from bs4 import BeautifulSoup
    book = epub.read_epub(str(file_path))
    docs = [item for item in book.get_items() if item.get_type() == ITEM_DOCUMENT]
    out["method"] = "ebooklib+BeautifulSoup"
    out["structure"] = [f"- 文档片段数: {len(docs)}"]
    texts = []
    for item in docs[:10]:
        soup = BeautifulSoup(item.get_body_content(), "html.parser")
        text = " ".join(soup.get_text("\\n").split())
        if text:
            out["structure"].append(f"- 片段: {item.get_name()}")
            texts.append(text)
    out["keyPoints"] = [f"- {line}" for line in clean_lines(texts, 12)]
    out["excerpts"] = clean_lines(texts, 6)
    out["warnings"] = ["图片、封面和复杂样式未做视觉级理解"]
else:
    raise RuntimeError(f"unsupported kind: {kind}")

output_path.write_text(json.dumps(out, ensure_ascii=False), encoding="utf-8")
`;
    await execFileAsync("python", ["-c", script], {
        windowsHide: true,
        timeout: PYTHON_TIMEOUT_MS,
        maxBuffer: 1024 * 1024,
        encoding: "utf-8",
        env: {
            ...process.env,
            MEMORY_STORE_GUARD_EVIDENCE_KIND: kind,
            MEMORY_STORE_GUARD_EVIDENCE_FILE: resolvedPath,
            MEMORY_STORE_GUARD_EVIDENCE_LABEL: label || "",
            MEMORY_STORE_GUARD_EVIDENCE_OUTPUT: outputPath,
        },
    });
    const payload = JSON.parse(fs.readFileSync(outputPath, "utf-8")) as {
        title: string;
        method: string;
        structure: string[];
        keyPoints: string[];
        excerpts: string[];
        warnings: string[];
    };
    const text = formatStructuredFallbackMarkdown({
        title: payload.title,
        filePath: resolvedPath,
        method: payload.method,
        structure: payload.structure,
        keyPoints: payload.keyPoints,
        excerpts: payload.excerpts,
        warnings: payload.warnings,
    });
    fs.writeFileSync(artifactPath, wrapIndexMarkdown(text), "utf-8");
    return { text, parser: payload.method, warnings: payload.warnings, artifactPath };
}

function imageDigest(filePath: string): string | undefined {
    try {
        const info = fs.lstatSync(filePath);
        if (!info.isFile() || info.size > 64 * 1024 * 1024) return undefined;
        const descriptor = fs.openSync(filePath, "r");
        try {
            const digest = crypto.createHash("sha256");
            const buffer = Buffer.alloc(64 * 1024);
            let offset = 0;
            while (offset < info.size) {
                const count = fs.readSync(descriptor, buffer, 0, Math.min(info.size - offset, buffer.length), offset);
                if (!count) return undefined;
                digest.update(buffer.subarray(0, count));
                offset += count;
            }
            const after = fs.fstatSync(descriptor);
            return after.size === info.size && after.ino === info.ino && after.ctimeMs === info.ctimeMs ? digest.digest("hex") : undefined;
        } finally {
            fs.closeSync(descriptor);
        }
    } catch {
        return undefined;
    }
}

async function buildOneIndex(input: GuardEvidenceAssetInput, options: Required<BuildGuardEvidenceIndexOptions>, deferExtraction = false): Promise<GuardEvidenceSourceItem> {
    const resolvedPath = path.resolve(input.path);
    const kind = classifyEvidencePath(resolvedPath, input.type);
    const unavailable = (reason: string) => buildUnreadableItem(input, resolvedPath, kind, reason, options.preview);
    if (options.indexMode === "off") {
        return unavailable("evidenceIndexMode=off，未读取外部证据文件");
    }
    if (input.visualReview !== undefined) {
        if (kind !== "image" || input.range) return unavailable("visualReview 仅适用于整张图片，不能与文本范围合用");
        try {
            const report = readGuardVisualReview(resolvedPath, input.visualReview);
            return {
                ...report, path: resolvedPath, label: input.label, role: input.role, kind, ok: true,
                ingestMode: "visual_review", parser: "bound-visual-report-v1", artifactPath: input.visualReview,
                sourceReadStatus: "complete", readStatus: "complete", truncated: false, warnings: [], coverageGaps: [],
            };
        } catch (error) {
            return unavailable(`visual_review_invalid: ${error instanceof Error ? error.message : String(error)}`);
        }
    }
    const checksumManifest = isChecksumManifestPath(resolvedPath) && (kind === "text" || kind === "csv");
    let strictChecksumPrefix: Utf8PrefixReadResult | undefined;
    if (checksumManifest) {
        try {
            strictChecksumPrefix = readStrictChecksumTextPrefix(resolvedPath, DIRECT_TEXT_MAX_BYTES);
        } catch (error) {
            if (error instanceof ChecksumManifestInvalidError) {
                return buildUnreadableItem(input, resolvedPath, error.classifiedKind, error.message, options.preview);
            }
            if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
                return unavailable("文件不存在");
            }
            return buildUnreadableItem(input, resolvedPath, "binary", error instanceof Error ? error.message : String(error), options.preview);
        }
    } else if (!fs.existsSync(resolvedPath)) {
        return unavailable("文件不存在");
    }
    const metadata = strictChecksumPrefix?.sizeBytes !== undefined && strictChecksumPrefix.mtimeMs !== undefined
        ? { sizeBytes: strictChecksumPrefix.sizeBytes, mtimeMs: strictChecksumPrefix.mtimeMs }
        : metadataFor(resolvedPath);
    if (!checksumManifest && !fs.statSync(resolvedPath).isFile()) return unavailable("需要常规文件");
    const cachePath = cachePathFor(cacheKey(input, resolvedPath, kind, metadata), options.preview);
    const imageHash = kind === "image" ? imageDigest(resolvedPath) : undefined;
    if (options.indexMode === "reuse" || options.indexMode === "auto") {
        const cached = readCachedIndex(cachePath);
        if (cached && kind === "image") {
            if (imageHash && imageHash === cached.sourceSha256 && cached.kind === kind && cached.ingestMode !== "visual_review") return { ...cached, cachePath };
            if (options.indexMode === "reuse") return unavailable("原图摘要变化或无法复核，不能复用旧图片索引");
        } else if (cached) {
            if (kind !== "text" && kind !== "csv") return { ...cached, cachePath };
            const expectedChecksumParser = input.range?.startsWith("json:") ? "json-pointer-fields" : "utf8-checksum-text";
            const parserMatches = !checksumManifest || cached.parser === expectedChecksumParser;
            const current = strictChecksumPrefix ?? readUtf8Prefix(resolvedPath, DIRECT_TEXT_MAX_BYTES);
            if (parserMatches && current.sha256 && current.sha256 === cached.sourceSha256) return { ...cached, cachePath };
            const truncatedCacheSafe = checksumManifest
                ? (!cached.sourceSha256 && cached.sourceReadStatus !== "complete" && cached.readStatus !== "complete" && cached.truncated === true)
                : (!cached.sourceSha256 || cached.sourceReadStatus !== "complete");
            if (parserMatches && current.prefixSha256 && current.prefixSha256 === cached.prefixSha256 && truncatedCacheSafe) return { ...cached, cachePath };
            if (options.indexMode === "reuse") return unavailable(parserMatches ? "原件SHA已变化或来源不完整，旧索引未复用；使用auto重新读取原件" : "旧缓存解析器已升级，未复用旧索引；使用auto重新读取原件");
        }
        if (options.indexMode === "reuse") {
            return unavailable("未找到可复用索引缓存，请改用 auto 读取原件");
        }
    }
    let item: GuardEvidenceSourceItem;
    try {
        if (kind === "text" || kind === "csv") {
            item = indexTextFile(input, resolvedPath, kind, options.preview, strictChecksumPrefix, checksumManifest);
        } else if (kind === "image" && !shouldTryCli(kind)) {
            item = indexImageMetadata(input, resolvedPath, options.preview);
        } else if (kind === "binary" && !shouldTryCli(kind)) {
            return unavailable("复杂文件无本地兜底且 CLI 失败：当前类型 binary 未启用 CLI agentic 索引");
        } else if (options.preview) {
            return unavailable("preview_only: 此项需要额外索引，预检不启动模型或子进程，实际用量待定");
        } else if (deferExtraction) {
            return unavailable("deferred_extraction: 另有必需材料确定缺失，本次未启动额外索引");
        } else {
            try {
                if (!shouldTryCli(kind)) throw new Error(`当前类型 ${kind} 未启用 CLI agentic 索引`);
                const cliResult = await runCliIndex(resolvedPath, kind, input.label, input.range);
                item = {
                    path: resolvedPath,
                    label: input.label,
                    role: input.role,
                    kind,
                    ingestMode: "agentic_index",
                    parser: `${cliResult.cli}-cli`,
                    ok: true,
                    artifactPath: cliResult.artifactPath,
                    text: cliResult.text,
                    warnings: cliResult.notes,
                    requestedRange: input.range,
                    sourceReadStatus: "partial",
                    readStatus: "partial",
                    truncated: false,
                    coverageGaps: ["agentic_index_coverage_unknown: CLI 索引未提供可校验的逐段覆盖，原材料完整读取状态与源文本字符数未知"],
                    ...metadata,
                };
            } catch (cliError) {
                if (kind === "pdf" || kind === "doc" || kind === "sheet" || kind === "epub") {
                    try {
                        const fallback = await runPythonStructuredFallback(kind, resolvedPath, input.label);
                        item = {
                            path: resolvedPath,
                            label: input.label,
                            role: input.role,
                            kind,
                            ingestMode: "structured_extract",
                            parser: fallback.parser,
                            ok: true,
                            artifactPath: fallback.artifactPath,
                            text: fallback.text,
                            warnings: [`CLI 索引降级: ${cliError instanceof Error ? cliError.message : String(cliError)}`, ...fallback.warnings],
                            requestedRange: input.range,
                            sourceReadStatus: "partial",
                            readStatus: "partial",
                            truncated: true,
                            coverageGaps: ["structured_extract_sample: 结构化索引只包含抽样段落、页面或单元格，未覆盖内容与源文本字符数未知", ...(input.range ? ["requested_range_unverified: 结构化兜底未核验请求范围"] : [])],
                            ...metadata,
                        };
                    } catch (fallbackError) {
                        item = buildUnreadableItem(input, resolvedPath, kind, `CLI 与本地结构化兜底均失败：${cliError instanceof Error ? cliError.message : String(cliError)} | ${fallbackError instanceof Error ? fallbackError.message : String(fallbackError)}`);
                    }
                } else if (kind === "image") {
                    item = {
                        ...indexImageMetadata(input, resolvedPath),
                        warnings: [`CLI 视觉索引失败，退回图片元信息：${cliError instanceof Error ? cliError.message : String(cliError)}`],
                    };
                } else {
                    item = buildUnreadableItem(input, resolvedPath, kind, `复杂文件无本地兜底且 CLI 失败：${cliError instanceof Error ? cliError.message : String(cliError)}`);
                }
            }
        }
    } catch (error) {
        item = unavailable(error instanceof Error ? error.message : String(error));
    }

    item.cachePath = cachePath;
    const stableImageHash = kind === "image" && imageHash && imageDigest(resolvedPath) === imageHash ? imageHash : undefined;
    if (stableImageHash) item.sourceSha256 = stableImageHash;
    if (!options.preview && item.ok && item.artifactPath && (kind !== "image" || Boolean(stableImageHash))) {
        try { writeCachedIndex(cachePath, item); } catch {}
    }
    return item;
}

const ITEM_SEPARATOR = "\n\n---\n\n";

function serializeItem(item: GuardEvidenceSourceItem, index: number, compact = false): string {
    if (compact && item.ok && item.sourceReadStatus === "complete"
        && (item.ingestMode === "direct_text" || item.ingestMode === "visual_review")) {
        const visual = item.ingestMode === "visual_review";
        return [
            `### 证据 #${index + 1} · ${item.role || "required"} · ${item.readStatus}`,
            visual ? `${item.label || path.basename(item.path)} · visual_review · SHA256 ${item.sourceSha256}` : undefined,
            ...item.warnings, ...item.coverageGaps, item.text,
        ].filter(line => line !== undefined).join("\n");
    }
    return [
        `### 证据文件 ${index + 1}: ${item.label || path.basename(item.path)}`,
        `- path: ${item.path}`,
        `- role: ${item.role || "required"}`,
        `- kind: ${item.kind}`,
        `- ingestMode: ${item.ingestMode}`,
        `- parser: ${item.parser}`,
        `- ok: ${item.ok}`,
        `- readStatus: ${item.readStatus}`,
        `- sourceReadStatus: ${item.sourceReadStatus}`,
        `- truncated: ${item.truncated}`,
        item.requestedRange ? `- requestedRange: ${item.requestedRange}` : undefined,
        item.artifactPath ? `- artifactPath: ${item.artifactPath}` : undefined,
        item.warnings.length ? `- warnings: ${item.warnings.join(" | ")}` : undefined,
        item.coverageGaps.length ? `- coverageGaps: ${item.coverageGaps.join(" | ")}` : undefined,
        "",
        item.text,
    ].filter((line): line is string => line !== undefined).join("\n");
}

function fitItem(source: GuardEvidenceSourceItem, index: number, maxChars: number, fileLimited: boolean, compact: boolean): { item: GuardEvidenceIndexItem; block: string } {
    const sourceChars = serializeItem(source, index, compact).length;
    const item: GuardEvidenceIndexItem = {
        ...source,
        warnings: [...source.warnings],
        coverageGaps: [...source.coverageGaps],
        sourceChars,
        includedChars: 0,
        budget: {
            sourceBodyChars: source.text.length,
            sourceMetadataChars: sourceChars - source.text.length,
            requiredChars: sourceChars,
            grantedChars: Math.min(sourceChars, maxChars),
            shortfallChars: Math.max(0, sourceChars - maxChars),
            completeSourceKnown: source.sourceReadStatus === "complete",
        },
    };
    if (sourceChars <= maxChars) {
        const block = serializeItem(item, index, compact);
        item.includedChars = block.length;
        return { item, block };
    }
    const gap = fileLimited ? "per_file_budget_truncated: 单文件序列化预算不足" : "total_budget_truncated: 总序列化预算不足";
    item.truncated = true;
    item.coverageGaps.push(gap);
    item.warnings.push(gap);
    item.readStatus = source.sourceReadStatus === "unread" ? "unread" : "partial";
    item.text = "";
    const overhead = serializeItem(item, index, compact).length;
    item.text = clip(source.text, Math.max(0, maxChars - overhead));
    if (!item.text) item.readStatus = "unread";
    const block = serializeItem(item, index, compact);
    if (block.length > maxChars) {
        item.readStatus = "unread";
        item.text = "";
        item.coverageGaps.push("budget_skipped: 完整元数据块无法放入预算，未注入该材料");
        return { item, block: "" };
    }
    item.includedChars = block.length;
    return { item, block };
}

function coveragePreamble(coverage: GuardEvidenceCoverage, manifestPath: string): string {
    const width = String(coverage.requestedAssets).length;
    const count = (value: number) => String(value).padStart(width, "0");
    return [
        "## 外部证据文件索引",
        `- coverage: requested=${count(coverage.requestedAssets)}, complete=${count(coverage.completeAssets)}, partial=${count(coverage.partialAssets)}, unread=${count(coverage.unreadAssets)}`,
        `- 完整覆盖状态、缺失与未注入材料记录: ${manifestPath}`,
        "",
        "",
    ].join("\n");
}

export function guardIndexLimits() {
    return { total: normalizeBudget(undefined, DEFAULT_TOTAL_CHARS), file: normalizeBudget(undefined, DEFAULT_PER_FILE_CHARS) };
}

export async function buildGuardEvidenceIndexes(
    inputs: GuardEvidenceAssetInput[] | undefined,
    options: BuildGuardEvidenceIndexOptions = {},
): Promise<GuardEvidenceIndexResult> {
    const normalizedOptions: Required<BuildGuardEvidenceIndexOptions> = {
        preview: options.preview === true,
        indexMode: options.indexMode || "auto",
        maxTotalChars: normalizeBudget(options.maxTotalChars, DEFAULT_TOTAL_CHARS),
        maxFileChars: normalizeBudget(options.maxFileChars, DEFAULT_PER_FILE_CHARS),
    };
    const requestedInputs: GuardEvidenceAssetInput[] = Array.isArray(inputs) ? inputs : inputs == null ? [] : [{ path: "" }];
    let deferExtraction = false;
    if (!normalizedOptions.preview && requestedInputs.length > 1
        && ["auto", "rebuild"].includes(normalizedOptions.indexMode)
        && requestedInputs.some(input => typeof input?.path === "string" && shouldTryCli(classifyEvidencePath(input.path, input.type)) && !input.visualReview)) {
        const local = await buildGuardEvidenceIndexes(requestedInputs, { ...options, preview: true });
        deferExtraction = local.items.some(item => !["reference", "context", "optional"].includes((item.role || "").trim().toLowerCase())
            && item.readStatus !== "complete" && !item.coverageGaps.some(gap => gap.startsWith("preview_only:"))
            && (!item.ok || item.sourceReadStatus !== "complete" || item.coverageGaps.some(gap => gap.startsWith("per_file_budget_"))));
    }
    const manifestPath = path.join(guardEvidenceIndexDir(normalizedOptions.preview), `guard_evidence_manifest_${nowStamp()}.json`);
    const coverage: GuardEvidenceCoverage = {
        requestedAssets: requestedInputs.length, completeAssets: 0, partialAssets: 0, unreadAssets: 0,
        sourceChars: 0, includedChars: 0, truncated: false, coverageGaps: [],
    };
    const items: GuardEvidenceIndexItem[] = new Array(requestedInputs.length);
    const blocks: string[] = [];
    const compact = requestedInputs.some(input => Boolean(input?.visualReview));
    const preambleChars = requestedInputs.length ? coveragePreamble(coverage, manifestPath).length : 0;
    let usedChars = preambleChars;
    const prioritizedInputs = requestedInputs.map((rawInput, index) => {
        const input: GuardEvidenceAssetInput = {
            path: typeof rawInput?.path === "string" ? rawInput.path : "",
            label: typeof rawInput?.label === "string" ? rawInput.label : undefined,
            role: typeof rawInput?.role === "string" ? rawInput.role : undefined,
            type: typeof rawInput?.type === "string" ? rawInput.type : undefined,
            range: typeof rawInput?.range === "string" ? rawInput.range : undefined,
            visualReview: rawInput?.visualReview,
            maxChars: rawInput?.maxChars,
        };
        let estimatedChars = Number.MAX_SAFE_INTEGER;
        if (input.path.trim() && !input.path.includes("\0")) {
            try {
                const estimatedBody = classifyEvidencePath(input.path, input.type) === "image"
                    ? 900 : fs.lstatSync(path.resolve(input.path)).size;
                estimatedChars = estimatedBody + input.path.length + (input.label?.length || 0);
            } catch {
                estimatedChars = Number.MAX_SAFE_INTEGER;
            }
        }
        const reference = ["reference", "context", "optional"].includes((input.role || "").trim().toLowerCase());
        return { index, input, estimatedChars, reference };
    }).sort((left, right) => Number(left.reference) - Number(right.reference)
        || (left.reference && right.reference ? Number(Boolean(right.input.visualReview)) - Number(Boolean(left.input.visualReview)) : 0)
        || left.estimatedChars - right.estimatedChars
        || left.index - right.index);
    for (const { index, input } of prioritizedInputs) {
        const validPath = Boolean(input.path.trim()) && !input.path.includes("\0");
        const resolvedPath = validPath ? path.resolve(input.path) : "[invalid evidence path]";
        const kind = classifyEvidencePath(resolvedPath, input.type);
        const remainingChars = Math.max(0, normalizedOptions.maxTotalChars - usedChars - (blocks.length ? ITEM_SEPARATOR.length : 0));
        const fileChars = normalizeBudget(input.maxChars, normalizedOptions.maxFileChars);
        const minimumHeaderChars = serializeItem({
            path: resolvedPath, label: input.label, role: input.role, kind, ingestMode: "unreadable_stub", parser: "stub", ok: false,
            text: "", warnings: [], requestedRange: input.range, sourceReadStatus: "unread", readStatus: "unread", truncated: true, coverageGaps: [],
        }, index).length;
        let source: GuardEvidenceSourceItem;
        if (!validPath) {
            source = buildUnreadableItem(input, resolvedPath, kind, "invalid_path: 证据路径无效，未读取源文件", normalizedOptions.preview);
        } else if (normalizedOptions.indexMode === "off") {
            source = await buildOneIndex(input, normalizedOptions);
        } else if (!normalizedOptions.preview && Math.min(remainingChars, fileChars) < (compact && (input.visualReview || kind === "text" || kind === "csv")
            ? `### 证据 #${index + 1} · ${input.role || "required"} · complete\n`.length : minimumHeaderChars)) {
            source = buildUnreadableItem(input, resolvedPath, kind, fileChars <= remainingChars
                ? "per_file_budget_skipped: 单文件预算无法容纳元数据，未读取源文件"
                : "total_budget_skipped: 总预算无法容纳元数据，未读取源文件");
            source.truncated = true;
        } else {
            source = await buildOneIndex(input, normalizedOptions, deferExtraction);
        }
        const { item, block } = fitItem(source, index, Math.min(fileChars, remainingChars), fileChars <= remainingChars, compact);
        items[index] = item;
        if (block) {
            item.includedStart = usedChars + (blocks.length ? ITEM_SEPARATOR.length : 0);
            item.includedEnd = item.includedStart + block.length;
            usedChars += (blocks.length ? ITEM_SEPARATOR.length : 0) + block.length;
            blocks.push(block);
        }
        coverage.sourceChars += item.sourceChars;
        if (item.readStatus === "complete") coverage.completeAssets += 1;
        else if (item.readStatus === "partial") coverage.partialAssets += 1;
        else coverage.unreadAssets += 1;
        coverage.truncated ||= item.truncated;
        coverage.coverageGaps.push(...item.coverageGaps.map((gap) => `asset ${index + 1}: ${gap}`));
    }

    coverage.sourceChars += preambleChars + Math.max(0, items.length - 1) * ITEM_SEPARATOR.length;
    let text = items.length ? coveragePreamble(coverage, manifestPath) + blocks.join(ITEM_SEPARATOR) : "";
    if (preambleChars > normalizedOptions.maxTotalChars) {
        text = [
            `Guard evidence unread; manifestPath: ${manifestPath}`,
            "Guard evidence unread; see manifest",
            "证据未读",
            "!",
            "",
        ].find((hint) => hint.length <= normalizedOptions.maxTotalChars)!;
    }
    coverage.includedChars = text.length;

    if (!normalizedOptions.preview) fs.writeFileSync(manifestPath, JSON.stringify({
        version: GUARD_EVIDENCE_INDEX_VERSION,
        createdAt: new Date().toISOString(),
        indexMode: normalizedOptions.indexMode,
        maxTotalChars: normalizedOptions.maxTotalChars,
        maxFileChars: normalizedOptions.maxFileChars,
        charUnit: "UTF-16 code units; acquired index text and serialized metadata only; unknown source content is recorded in coverageGaps",
        coverage,
        items: items.map((item) => ({ ...item, text: undefined })),
    }, null, 2), "utf-8");

    return { text, items, manifestPath, coverage };
}
