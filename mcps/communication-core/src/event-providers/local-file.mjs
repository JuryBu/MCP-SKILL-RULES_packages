import { createHash } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { CoreError } from "../contracts.mjs";

const ALLOWED_FORMATS = Object.freeze(["jsonl", "json", "text_lines", "dir_new_files"]);
const ALLOWED_SOURCE_KEYS = Object.freeze(["path", "format", "encoding", "topic"]);
const ALLOWED_ENCODINGS = Object.freeze(["utf8", "utf-8"]);

const MIN_POLL_INTERVAL_MS = 2_000;
const DEFAULT_POLL_INTERVAL_MS = 5_000;
const DEFAULT_DEBOUNCE_MS = 150;
const DEFAULT_MAX_READ_BYTES_PER_POLL = 512 * 1024;
const DEFAULT_MAX_EVENTS_PER_POLL = 200;
const DEFAULT_MAX_JSONL_LINE_BYTES = 32 * 1024;
const DEFAULT_MAX_JSON_FILE_BYTES = 256 * 1024;
const MAX_SUMMARY_CHARS = 1200;
const MAX_DIR_SEEN_ENTRIES = 300;
const MAX_DIR_SEEN_BYTES = 12 * 1024;
const MAX_SYMLINK_DEPTH = 16;
const IS_WIN = process.platform === "win32";
const SENSITIVE_BASENAME_RE = /^(?:\.env(?:\..+)?|mcp_config\.json|config\.toml|id_(?:rsa|ed25519|ecdsa)(?:\.pub)?|.*\.(?:sqlite|sqlite-wal|sqlite-shm|db|pem|key|p12|pfx|kdbx))$/i;

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function truncateText(value, maxChars = MAX_SUMMARY_CHARS) {
  const text = String(value ?? "").trim();
  if (text.length <= maxChars) return text;
  return `${text.slice(0, Math.max(0, maxChars - 3))}...`;
}

function sha256Hex(bufferOrText) {
  return createHash("sha256").update(bufferOrText).digest("hex");
}

function stripBom(text) {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

function normalizeForComparison(filePath) {
  let normalized = path.resolve(filePath);
  const parsedRoot = path.parse(normalized).root;
  while (normalized.length > parsedRoot.length && (normalized.endsWith(path.sep) || normalized.endsWith("/"))) {
    normalized = normalized.slice(0, -1);
  }
  return IS_WIN ? normalized.toLowerCase() : normalized;
}

function isPathWithinRoot(candidateCanonicalPath, rootCanonicalPath) {
  const candidate = normalizeForComparison(candidateCanonicalPath);
  const root = normalizeForComparison(rootCanonicalPath);
  if (candidate === root) return true;
  const rootPrefix = root.endsWith(path.sep) ? root : `${root}${path.sep}`;
  return candidate.startsWith(rootPrefix);
}

function resolveCanonicalPath(rawTargetPath, depth = 0) {
  if (depth > MAX_SYMLINK_DEPTH) {
    throw new CoreError("forbidden", "目标路径包含过深或循环符号链接");
  }
  let current = path.resolve(rawTargetPath);
  const trailing = [];

  while (true) {
    try {
      const realExisting = fs.realpathSync.native(current);
      return trailing.length > 0 ? path.join(realExisting, ...trailing.reverse()) : realExisting;
    } catch (error) {
      if (error?.code === "ENOENT") {
        let linkStat = null;
        try {
          linkStat = fs.lstatSync(current);
        } catch {
          linkStat = null;
        }
        if (linkStat?.isSymbolicLink()) {
          let linkTarget;
          try {
            linkTarget = fs.readlinkSync(current);
          } catch {
            throw new CoreError("forbidden", "无法解析符号链接目标");
          }
          const resolvedLinkTarget = path.resolve(path.dirname(current), linkTarget);
          const resolvedChain = resolveCanonicalPath(resolvedLinkTarget, depth + 1);
          return trailing.length > 0 ? path.join(resolvedChain, ...trailing.reverse()) : resolvedChain;
        }

        const parent = path.dirname(current);
        if (parent === current) {
          throw new CoreError("forbidden", "目标路径不在允许监听的白名单根目录内");
        }
        trailing.push(path.basename(current));
        current = parent;
        continue;
      }

      if (error?.code === "ELOOP") {
        throw new CoreError("forbidden", "目标路径包含循环符号链接");
      }
      throw new CoreError("forbidden", "目标路径不在允许监听的白名单根目录内");
    }
  }
}

function isTransientFileLockError(error) {
  const code = error?.code;
  return code === "EBUSY" || code === "EACCES" || code === "EPERM" || code === "EMFILE" || code === "ENFILE";
}

function parseObject(raw) {
  if (isPlainObject(raw)) return { ...raw };
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw);
      return isPlainObject(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }
  return {};
}

function parseLineCursor(raw) {
  const obj = parseObject(raw);
  const ino = typeof obj.ino === "string"
    ? obj.ino
    : (Number.isFinite(obj.ino) && obj.ino > 0 ? String(obj.ino) : "");
  return {
    offset: Number.isSafeInteger(obj.offset) && obj.offset >= 0 ? obj.offset : 0,
    generation: Number.isSafeInteger(obj.generation) && obj.generation >= 1 ? obj.generation : 1,
    mtime_ms: Number.isFinite(obj.mtime_ms) ? obj.mtime_ms : 0,
    size: Number.isSafeInteger(obj.size) && obj.size >= 0 ? obj.size : 0,
    ino,
    partial_bytes: Number.isSafeInteger(obj.partial_bytes) && obj.partial_bytes >= 0 ? obj.partial_bytes : 0,
    ...(obj.skipping_oversized_line === true ? { skipping_oversized_line: true } : {}),
    ...(typeof obj.last_skipped_line_error === "string" ? { last_skipped_line_error: obj.last_skipped_line_error } : {}),
  };
}

function statToMetadata(bigStat) {
  return {
    isFile: () => bigStat.isFile(),
    size: Number(bigStat.size),
    mtimeMs: Number(bigStat.mtimeMs),
    ino: bigStat.ino ? String(bigStat.ino) : "",
  };
}

function parseJsonCursor(raw) {
  const obj = parseObject(raw);
  return {
    content_hash: typeof obj.content_hash === "string" ? obj.content_hash : null,
    generation: Number.isSafeInteger(obj.generation) && obj.generation >= 0 ? obj.generation : 0,
    mtime_ms: Number.isFinite(obj.mtime_ms) ? obj.mtime_ms : 0,
    size: Number.isSafeInteger(obj.size) && obj.size >= 0 ? obj.size : 0,
  };
}

function parseDirCursor(raw) {
  const obj = parseObject(raw);
  const seenFiles = isPlainObject(obj.seen_files) ? { ...obj.seen_files } : {};
  return {
    seen_files: seenFiles,
  };
}

function pruneSeenFiles(seenFiles) {
  const keys = Object.keys(seenFiles);
  let sliceKeys = keys.length > MAX_DIR_SEEN_ENTRIES ? keys.slice(-MAX_DIR_SEEN_ENTRIES) : keys;
  const build = list => {
    const out = {};
    for (const key of list) out[key] = seenFiles[key];
    return out;
  };
  let trimmed = build(sliceKeys);
  while (sliceKeys.length > 1 && Buffer.byteLength(JSON.stringify({ seen_files: trimmed }), "utf8") > MAX_DIR_SEEN_BYTES) {
    sliceKeys = sliceKeys.slice(Math.max(1, Math.floor(sliceKeys.length / 4)));
    trimmed = build(sliceKeys);
  }
  return trimmed;
}

function parsePollState(raw) {
  const obj = parseObject(raw);
  return {
    backoff_until: Number.isFinite(obj.backoff_until) ? Math.max(0, Math.trunc(obj.backoff_until)) : 0,
    lock_retries: Number.isSafeInteger(obj.lock_retries) && obj.lock_retries >= 0 ? obj.lock_retries : 0,
    last_polled_at: Number.isFinite(obj.last_polled_at) ? Math.max(0, Math.trunc(obj.last_polled_at)) : 0,
  };
}

function extractOccurredAt(parsed, stat, nowMs) {
  if (isPlainObject(parsed)) {
    for (const key of ["occurred_at", "timestamp", "time"]) {
      const candidate = parsed[key];
      if (typeof candidate === "string" && Number.isFinite(Date.parse(candidate))) {
        return new Date(candidate).toISOString();
      }
      if (typeof candidate === "number" && Number.isFinite(candidate) && candidate > 0) {
        const ms = candidate < 1e12 ? candidate * 1000 : candidate;
        return new Date(ms).toISOString();
      }
    }
  }
  return new Date(Number.isFinite(stat?.mtimeMs) && stat.mtimeMs > 0 ? stat.mtimeMs : nowMs).toISOString();
}

function summarizeParsedJson(parsed, fallbackText) {
  if (isPlainObject(parsed)) {
    for (const key of ["summary", "message", "msg", "status", "detail"]) {
      if (typeof parsed[key] === "string" && parsed[key].trim()) {
        return truncateText(parsed[key], MAX_SUMMARY_CHARS);
      }
    }
  }
  return truncateText(fallbackText, MAX_SUMMARY_CHARS);
}

function titleFromParsedJson(parsed, fallbackTitle) {
  if (isPlainObject(parsed)) {
    for (const key of ["title", "event", "type", "stage", "phase"]) {
      if (typeof parsed[key] === "string" && parsed[key].trim()) {
        return truncateText(parsed[key], 256);
      }
    }
  }
  return fallbackTitle;
}

export function createLocalFileProvider({
  allowedRoots = [],
  now = () => Date.now(),
  debounceMs = DEFAULT_DEBOUNCE_MS,
  maxReadBytesPerPoll = DEFAULT_MAX_READ_BYTES_PER_POLL,
  maxEventsPerPoll = DEFAULT_MAX_EVENTS_PER_POLL,
  maxJsonlLineBytes = DEFAULT_MAX_JSONL_LINE_BYTES,
  maxJsonFileBytes = DEFAULT_MAX_JSON_FILE_BYTES,
  persistentWatch = false,
  watchImpl = fs.watch,
  fsPromises = fsp,
} = {}) {
  const effectiveMaxEvents = Math.max(1, Math.min(256, Math.trunc(maxEventsPerPoll)));
  const canonicalRoots = [];
  if (Array.isArray(allowedRoots)) {
    for (const root of allowedRoots) {
      if (typeof root !== "string" || !root.trim() || root.includes("\0")) continue;
      try {
        canonicalRoots.push(resolveCanonicalPath(root.trim()));
      } catch {
        // ignore unresolvable root entries
      }
    }
  }

  let closed = false;
  let watchGeneration = 0;
  const activeWatchers = new Map();
  const debounceTimers = new Map();
  let signalCleanup = null;

  function assertPathAllowed(rawPath, { checkSensitive = true } = {}) {
    if (canonicalRoots.length === 0) {
      throw new CoreError("forbidden", "目标路径不在允许监听的白名单根目录内");
    }
    if (typeof rawPath !== "string" || !rawPath.trim() || rawPath.includes("\0")) {
      throw new CoreError("invalid_input", "本地文件路径必须是非空且不含空字节的文本");
    }
    const trimmed = rawPath.trim();
    if (/^(?:\\\\|\/\/)/u.test(trimmed)) {
      throw new CoreError("forbidden", "禁止监听 UNC 网络路径或设备命名空间路径");
    }
    const canonicalPath = resolveCanonicalPath(trimmed);
    const allowed = canonicalRoots.some(root => isPathWithinRoot(canonicalPath, root));
    if (!allowed) {
      throw new CoreError("forbidden", "目标路径不在允许监听的白名单根目录内");
    }
    if (checkSensitive) {
      const base = path.basename(canonicalPath);
      if (SENSITIVE_BASENAME_RE.test(base)) {
        throw new CoreError("forbidden", "禁止监听凭据、密钥、核心配置或数据库敏感文件");
      }
    }
    return canonicalPath;
  }

  function validateSource(source) {
    if (!isPlainObject(source)) {
      throw new CoreError("invalid_input", "local_file 事件源配置必须是对象");
    }
    for (const key of Object.keys(source)) {
      if (!ALLOWED_SOURCE_KEYS.includes(key)) {
        throw new CoreError("invalid_input", `local_file 事件源包含不支持的字段: ${key}`);
      }
    }
    if (typeof source.format !== "string" || !ALLOWED_FORMATS.includes(source.format)) {
      throw new CoreError("invalid_input", `format 必须是 ${ALLOWED_FORMATS.join(" / ")} 之一`);
    }
    const canonicalPath = assertPathAllowed(source.path);

    let encoding = "utf8";
    if (source.encoding !== undefined) {
      if (typeof source.encoding !== "string" || !ALLOWED_ENCODINGS.includes(source.encoding.toLowerCase())) {
        throw new CoreError("invalid_input", "encoding 仅支持 utf8");
      }
      encoding = "utf8";
    }

    let topic = `local_file.${source.format}`;
    if (source.topic !== undefined && source.topic !== null && source.topic !== "") {
      if (typeof source.topic !== "string" || !source.topic.trim() || Buffer.byteLength(source.topic, "utf8") > 128) {
        throw new CoreError("invalid_input", "topic 必须是非空且不超过 128 字节的字符串");
      }
      topic = source.topic.trim();
    }

    const normalizedSource = {
      path: canonicalPath,
      format: source.format,
      encoding,
      topic,
    };

    const sourceKey = `local_file:${source.format}:${encoding}:${normalizeForComparison(canonicalPath)}`;
    return {
      normalizedSource,
      sourceKey,
      defaultPollIntervalMs: DEFAULT_POLL_INTERVAL_MS,
      minPollIntervalMs: MIN_POLL_INTERVAL_MS,
    };
  }

  async function seed(source, { pollState, nowMs = now() } = {}) {
    const { normalizedSource } = validateSource(source);
    const canonicalPath = assertPathAllowed(normalizedSource.path);
    const nextPollState = parsePollState(pollState);
    nextPollState.last_polled_at = nowMs;

    if (normalizedSource.format === "jsonl" || normalizedSource.format === "text_lines") {
      let cursor = parseLineCursor({});
      try {
        const stat = statToMetadata(await fsPromises.stat(canonicalPath, { bigint: true }));
        if (stat.isFile()) {
          cursor = {
            offset: stat.size,
            generation: 1,
            mtime_ms: stat.mtimeMs,
            size: stat.size,
            ino: stat.ino,
            partial_bytes: 0,
          };
        }
      } catch (error) {
        if (error?.code !== "ENOENT") throw error;
      }
      return { cursor, pollState: nextPollState };
    }

    if (normalizedSource.format === "json") {
      let cursor = parseJsonCursor({});
      try {
        const stat = statToMetadata(await fsPromises.stat(canonicalPath, { bigint: true }));
        if (stat.isFile()) {
          if (stat.size > maxJsonFileBytes) {
            throw new CoreError("file_too_large", `JSON 文件超过 ${maxJsonFileBytes} 字节硬限`);
          }
          const buf = await fsPromises.readFile(canonicalPath);
          cursor = {
            content_hash: sha256Hex(buf),
            generation: 0,
            mtime_ms: stat.mtimeMs,
            size: stat.size,
          };
        }
      } catch (error) {
        if (error?.code !== "ENOENT") throw error;
      }
      return { cursor, pollState: nextPollState };
    }

    if (normalizedSource.format === "dir_new_files") {
      const seenFiles = {};
      try {
        const entries = await fsPromises.readdir(canonicalPath, { withFileTypes: true });
        for (const entry of entries) {
          const fullPath = path.join(canonicalPath, entry.name);
          try {
            assertPathAllowed(fullPath);
            const entryStat = statToMetadata(await fsPromises.stat(fullPath, { bigint: true }));
            if (!entryStat.isFile()) continue;
            seenFiles[entry.name] = `${entryStat.size}:${Math.trunc(entryStat.mtimeMs)}`;
          } catch {
            // skip disappearing or disallowed entries during seed
          }
        }
      } catch (error) {
        if (error?.code !== "ENOENT") throw error;
      }
      return {
        cursor: { seen_files: pruneSeenFiles(seenFiles) },
        pollState: nextPollState,
      };
    }

    return { cursor: {}, pollState: nextPollState };
  }

  async function readLineOrientedDelta(canonicalPath, normalizedSource, cursor, stat, nowMs) {
    let offset = cursor.offset;
    let generation = cursor.generation;
    let skippingOversized = cursor.skipping_oversized_line === true;
    const truncatedOrRotated =
      stat.size < offset || (offset > 0 && cursor.ino && stat.ino && stat.ino !== cursor.ino);

    if (truncatedOrRotated) {
      generation += 1;
      offset = 0;
      skippingOversized = false;
    }

    const available = stat.size - offset;
    if (available <= 0) {
      return {
        events: [],
        nextCursor: {
          ...cursor,
          offset,
          generation,
          mtime_ms: stat.mtimeMs,
          size: stat.size,
          ino: stat.ino,
          partial_bytes: 0,
          ...(skippingOversized ? { skipping_oversized_line: true } : {}),
        },
        hasMore: false,
      };
    }

    const toRead = Math.min(available, maxReadBytesPerPoll);
    const buffer = Buffer.allocUnsafe(toRead);
    let bytesRead = 0;
    const handle = await fsPromises.open(canonicalPath, "r");
    try {
      const readResult = await handle.read(buffer, 0, toRead, offset);
      bytesRead = readResult.bytesRead;
    } finally {
      await handle.close();
    }

    const slice = bytesRead < toRead ? buffer.subarray(0, bytesRead) : buffer;
    const events = [];
    let pos = 0;
    let committedOffset = offset;
    let partialBytes = 0;
    let lastSkippedLineError = cursor.last_skipped_line_error;
    const isJsonl = normalizedSource.format === "jsonl";
    const baseName = path.basename(canonicalPath);

    while (pos < slice.byteLength) {
      const nlIndex = slice.indexOf(0x0a, pos);

      if (skippingOversized) {
        if (nlIndex === -1) {
          committedOffset = offset + slice.byteLength;
          partialBytes = 0;
          break;
        }
        pos = nlIndex + 1;
        committedOffset = offset + pos;
        skippingOversized = false;
        continue;
      }

      if (nlIndex === -1) {
        const remainingBytes = slice.byteLength - pos;
        if (remainingBytes > maxJsonlLineBytes) {
          const absLineOffset = offset + pos;
          committedOffset = offset + slice.byteLength;
          partialBytes = 0;
          skippingOversized = true;
          lastSkippedLineError = `${normalizedSource.format} 未换行单行超过 ${maxJsonlLineBytes} 字节已跳过 (offset=${absLineOffset})`;
          break;
        }
        partialBytes = remainingBytes;
        break;
      }

      const absLineOffset = offset + pos;
      let lineEnd = nlIndex;
      if (lineEnd > pos && slice[lineEnd - 1] === 0x0d) {
        lineEnd -= 1;
      }
      const lineBuf = slice.subarray(pos, lineEnd);

      if (lineBuf.byteLength > maxJsonlLineBytes) {
        lastSkippedLineError = `${normalizedSource.format} 单行超过 ${maxJsonlLineBytes} 字节已跳过 (offset=${absLineOffset}, bytes=${lineBuf.byteLength})`;
        pos = nlIndex + 1;
        committedOffset = offset + pos;
        continue;
      }

      const rawText = stripBom(lineBuf.toString(normalizedSource.encoding));
      const trimmed = rawText.trim();

      if (!trimmed) {
        pos = nlIndex + 1;
        committedOffset = offset + pos;
        continue;
      }

      if (isJsonl) {
        let parsed;
        try {
          parsed = JSON.parse(trimmed);
        } catch {
          partialBytes = slice.byteLength - pos;
          break;
        }

        const payload = isPlainObject(parsed) ? parsed : { value: parsed };
        events.push({
          external_event_id: `jsonl:g${generation}:${absLineOffset}`,
          topic: normalizedSource.topic,
          title: titleFromParsedJson(parsed, `${baseName}@${absLineOffset}`),
          summary: summarizeParsedJson(parsed, trimmed),
          author: isPlainObject(parsed) && typeof parsed.author === "string" ? parsed.author : "local_file",
          occurred_at: extractOccurredAt(parsed, stat, nowMs),
          payload,
        });
      } else {
        events.push({
          external_event_id: `text:g${generation}:${absLineOffset}`,
          topic: normalizedSource.topic,
          title: `${baseName}@${absLineOffset}`,
          summary: truncateText(trimmed, MAX_SUMMARY_CHARS),
          author: "local_file",
          occurred_at: new Date(stat.mtimeMs || nowMs).toISOString(),
          payload: {
            line: truncateText(rawText, 4096),
            text: truncateText(trimmed, 4096),
            path: canonicalPath,
            offset: absLineOffset,
            generation,
          },
        });
      }

      pos = nlIndex + 1;
      committedOffset = offset + pos;
      if (events.length >= effectiveMaxEvents) {
        break;
      }
    }

    const nextCursor = {
      offset: committedOffset,
      generation,
      mtime_ms: stat.mtimeMs,
      size: stat.size,
      ino: stat.ino,
      partial_bytes: partialBytes,
      ...(skippingOversized ? { skipping_oversized_line: true } : {}),
      ...(lastSkippedLineError ? { last_skipped_line_error: lastSkippedLineError } : {}),
    };

    const hasMore = (available > maxReadBytesPerPoll || pos < slice.byteLength) && committedOffset > offset;
    return { events, nextCursor, hasMore };
  }

  async function poll({ source, subscriptions = [], pollState, nowMs = now() } = {}) {
    const rawSource = source ?? subscriptions[0]?.source;
    const { normalizedSource } = validateSource(rawSource);
    const canonicalPath = assertPathAllowed(normalizedSource.path);
    const nextPollState = parsePollState(pollState);

    const eventsBySubId = new Map();
    const nextCursorBySubId = new Map();
    const nextPollAtBySubId = new Map();

    const preserveCursors = (nextAt = undefined) => {
      for (const sub of subscriptions) {
        const subId = sub.subscription_id ?? sub.id;
        if (!subId) continue;
        eventsBySubId.set(subId, []);
        nextCursorBySubId.set(subId, parseObject(sub.cursor));
        if (nextAt !== undefined) nextPollAtBySubId.set(subId, nextAt);
      }
    };

    if (nowMs < nextPollState.backoff_until) {
      const waitMs = Math.max(1, nextPollState.backoff_until - nowMs);
      preserveCursors(nowMs + waitMs);
      return {
        eventsBySubId,
        nextCursorBySubId,
        nextPollAtBySubId,
        nextPollState,
        retryAfterMs: waitMs,
      };
    }

    try {
      if (normalizedSource.format === "jsonl" || normalizedSource.format === "text_lines") {
        let stat;
        try {
          stat = statToMetadata(await fsPromises.stat(canonicalPath, { bigint: true }));
        } catch (error) {
          if (error?.code === "ENOENT") {
            preserveCursors();
            nextPollState.lock_retries = 0;
            nextPollState.last_polled_at = nowMs;
            return { eventsBySubId, nextCursorBySubId, nextPollState };
          }
          throw error;
        }
        if (!stat.isFile()) {
          throw new CoreError("invalid_input", "目标路径不是普通文件");
        }

        let anyHasMore = false;
        for (const sub of subscriptions) {
          const subId = sub.subscription_id ?? sub.id;
          if (!subId) continue;
          const subSource = sub.source ? validateSource(sub.source).normalizedSource : normalizedSource;
          const cursor = parseLineCursor(sub.cursor);
          const { events, nextCursor, hasMore } = await readLineOrientedDelta(
            canonicalPath,
            subSource,
            cursor,
            stat,
            nowMs,
          );
          if (hasMore) {
            anyHasMore = true;
            nextPollAtBySubId.set(subId, nowMs + 200);
          }
          eventsBySubId.set(subId, events);
          nextCursorBySubId.set(subId, nextCursor);
        }

        nextPollState.lock_retries = 0;
        nextPollState.backoff_until = 0;
        nextPollState.last_polled_at = nowMs;
        const output = { eventsBySubId, nextCursorBySubId, nextPollState };
        if (anyHasMore) {
          output.nextPollAtBySubId = nextPollAtBySubId;
          output.retryAfterMs = 200;
        }
        return output;
      }

      if (normalizedSource.format === "json") {
        let stat;
        try {
          stat = statToMetadata(await fsPromises.stat(canonicalPath, { bigint: true }));
        } catch (error) {
          if (error?.code === "ENOENT") {
            preserveCursors();
            nextPollState.lock_retries = 0;
            nextPollState.last_polled_at = nowMs;
            return { eventsBySubId, nextCursorBySubId, nextPollState };
          }
          throw error;
        }
        if (!stat.isFile()) {
          throw new CoreError("invalid_input", "目标路径不是普通文件");
        }
        if (stat.size > maxJsonFileBytes) {
          throw new CoreError("file_too_large", `JSON 文件超过 ${maxJsonFileBytes} 字节硬限`, {
            max_bytes: maxJsonFileBytes,
            actual_bytes: stat.size,
          });
        }

        const buf = await fsPromises.readFile(canonicalPath);
        const contentHash = sha256Hex(buf);
        const rawText = stripBom(buf.toString(normalizedSource.encoding)).trim();

        let parsed;
        let parseOk = false;
        if (rawText) {
          try {
            parsed = JSON.parse(rawText);
            parseOk = true;
          } catch {
            parseOk = false;
          }
        }

        if (!parseOk) {
          const retries = nextPollState.lock_retries + 1;
          const retryAfterMs = Math.min(5_000, 300 * (2 ** Math.min(retries - 1, 4)));
          preserveCursors(nowMs + retryAfterMs);
          nextPollState.lock_retries = retries;
          nextPollState.backoff_until = nowMs + retryAfterMs;
          nextPollState.last_polled_at = nowMs;
          return { eventsBySubId, nextCursorBySubId, nextPollAtBySubId, nextPollState, retryAfterMs };
        }

        const baseName = path.basename(canonicalPath);
        const occurredAt = extractOccurredAt(parsed, stat, nowMs);
        const payload = isPlainObject(parsed) ? parsed : { value: parsed };
        const title = titleFromParsedJson(parsed, baseName);
        const summary = summarizeParsedJson(parsed, rawText);
        const author = isPlainObject(parsed) && typeof parsed.author === "string" ? parsed.author : "local_file";

        for (const sub of subscriptions) {
          const subId = sub.subscription_id ?? sub.id;
          if (!subId) continue;
          const subSource = sub.source ? validateSource(sub.source).normalizedSource : normalizedSource;
          const cursor = parseJsonCursor(sub.cursor);
          if (cursor.content_hash === contentHash) {
            eventsBySubId.set(subId, []);
            nextCursorBySubId.set(subId, { ...cursor, mtime_ms: stat.mtimeMs, size: stat.size });
            continue;
          }
          const nextGeneration = cursor.generation + 1;
          eventsBySubId.set(subId, [{
            external_event_id: `json:g${nextGeneration}:${contentHash.slice(0, 16)}`,
            topic: subSource.topic,
            title,
            summary,
            author,
            occurred_at: occurredAt,
            payload,
          }]);
          nextCursorBySubId.set(subId, {
            content_hash: contentHash,
            generation: nextGeneration,
            mtime_ms: stat.mtimeMs,
            size: stat.size,
          });
        }

        nextPollState.lock_retries = 0;
        nextPollState.backoff_until = 0;
        nextPollState.last_polled_at = nowMs;
        return { eventsBySubId, nextCursorBySubId, nextPollState };
      }

      if (normalizedSource.format === "dir_new_files") {
        let entries;
        try {
          entries = await fsPromises.readdir(canonicalPath, { withFileTypes: true });
        } catch (error) {
          if (error?.code === "ENOENT") {
            preserveCursors();
            nextPollState.lock_retries = 0;
            nextPollState.last_polled_at = nowMs;
            return { eventsBySubId, nextCursorBySubId, nextPollState };
          }
          throw error;
        }

        const scannedFiles = [];
        for (const entry of entries) {
          const entryFullPath = path.join(canonicalPath, entry.name);
          let safePath;
          try {
            safePath = assertPathAllowed(entryFullPath);
          } catch {
            continue;
          }
          try {
            const entryStat = statToMetadata(await fsPromises.stat(safePath, { bigint: true }));
            if (!entryStat.isFile()) continue;
            scannedFiles.push({
              filename: entry.name,
              full_path: safePath,
              size: entryStat.size,
              mtime_ms: entryStat.mtimeMs,
              signature: `${entryStat.size}:${Math.trunc(entryStat.mtimeMs)}`,
            });
          } catch (error) {
            if (error?.code === "ENOENT") continue;
            if (isTransientFileLockError(error)) throw error;
          }
        }
        scannedFiles.sort((a, b) => a.mtime_ms - b.mtime_ms || a.filename.localeCompare(b.filename));

        let anyHasMore = false;
        for (const sub of subscriptions) {
          const subId = sub.subscription_id ?? sub.id;
          if (!subId) continue;
          const subSource = sub.source ? validateSource(sub.source).normalizedSource : normalizedSource;
          const cursor = parseDirCursor(sub.cursor);
          const nextSeenFiles = { ...cursor.seen_files };
          const events = [];
          let hasMore = false;

          for (const item of scannedFiles) {
            if (nextSeenFiles[item.filename] === item.signature) continue;
            if (events.length >= effectiveMaxEvents) {
              hasMore = true;
              break;
            }
            nextSeenFiles[item.filename] = item.signature;
            events.push({
              external_event_id: `dir:${item.filename}:${item.signature}`,
              topic: subSource.topic,
              title: `新增文件 ${item.filename}`,
              summary: `${item.filename} (${item.size} bytes)`,
              author: "local_file",
              occurred_at: new Date(item.mtime_ms || nowMs).toISOString(),
              payload: {
                filename: item.filename,
                full_path: item.full_path,
                size: item.size,
                mtime_ms: item.mtime_ms,
              },
            });
          }

          if (hasMore) {
            anyHasMore = true;
            nextPollAtBySubId.set(subId, nowMs + 200);
          }
          eventsBySubId.set(subId, events);
          nextCursorBySubId.set(subId, { seen_files: pruneSeenFiles(nextSeenFiles) });
        }

        nextPollState.lock_retries = 0;
        nextPollState.backoff_until = 0;
        nextPollState.last_polled_at = nowMs;
        const dirOut = { eventsBySubId, nextCursorBySubId, nextPollState };
        if (anyHasMore) {
          dirOut.nextPollAtBySubId = nextPollAtBySubId;
          dirOut.retryAfterMs = 200;
        }
        return dirOut;
      }

      preserveCursors();
      return { eventsBySubId, nextCursorBySubId, nextPollState };
    } catch (error) {
      if (error instanceof CoreError) throw error;
      if (isTransientFileLockError(error)) {
        const retries = nextPollState.lock_retries + 1;
        const retryAfterMs = Math.min(30_000, 500 * (2 ** Math.min(retries - 1, 6)));
        preserveCursors(nowMs + retryAfterMs);
        nextPollState.lock_retries = retries;
        nextPollState.backoff_until = nowMs + retryAfterMs;
        nextPollState.last_polled_at = nowMs;
        return {
          eventsBySubId,
          nextCursorBySubId,
          nextPollAtBySubId,
          nextPollState,
          retryAfterMs,
        };
      }
      throw error;
    }
  }

  function clearWatchResources() {
    watchGeneration += 1;
    if (signalCleanup) {
      try {
        signalCleanup();
      } catch {
        // ignore listener cleanup errors
      }
      signalCleanup = null;
    }
    for (const timer of debounceTimers.values()) {
      clearTimeout(timer);
    }
    debounceTimers.clear();

    for (const entry of activeWatchers.values()) {
      try {
        entry.watcher.close();
      } catch {
        // ignore close failures
      }
    }
    activeWatchers.clear();
  }

  function scheduleHint(sourceKey, onHint, gen) {
    if (closed || gen !== watchGeneration || typeof onHint !== "function") return;
    const prev = debounceTimers.get(sourceKey);
    if (prev) clearTimeout(prev);

    const timer = setTimeout(() => {
      debounceTimers.delete(sourceKey);
      if (closed || gen !== watchGeneration) return;
      try {
        onHint(sourceKey);
      } catch {
        // hint callback errors must not crash watcher loop
      }
    }, debounceMs);
    timer.unref?.();
    debounceTimers.set(sourceKey, timer);
  }

  function watch(subscriptions = [], { onHint, signal } = {}) {
    clearWatchResources();
    if (closed || signal?.aborted) {
      return () => clearWatchResources();
    }

    const gen = watchGeneration;
    if (signal) {
      const onAbort = () => clearWatchResources();
      signal.addEventListener("abort", onAbort, { once: true });
      signalCleanup = () => signal.removeEventListener("abort", onAbort);
    }

    const targetsByDir = new Map();
    for (const sub of subscriptions) {
      if (!sub?.source) continue;
      let validated;
      try {
        validated = validateSource(sub.source);
      } catch {
        continue;
      }
      const sourceKey = sub.source_key ?? sub.sourceKey ?? validated.sourceKey;
      const targetPath = validated.normalizedSource.path;
      const watchDir = validated.normalizedSource.format === "dir_new_files"
        ? targetPath
        : path.dirname(targetPath);
      const watchDirKey = normalizeForComparison(watchDir);
      const matchFileName = validated.normalizedSource.format === "dir_new_files"
        ? null
        : (IS_WIN ? path.basename(targetPath).toLowerCase() : path.basename(targetPath));

      let dirGroup = targetsByDir.get(watchDirKey);
      if (!dirGroup) {
        dirGroup = { watchDir, bindings: new Map() };
        targetsByDir.set(watchDirKey, dirGroup);
      }
      dirGroup.bindings.set(sourceKey, matchFileName);
    }

    for (const [dirKey, { watchDir, bindings }] of targetsByDir.entries()) {
      if (!fs.existsSync(watchDir)) continue;
      try {
        const watcher = watchImpl(watchDir, { persistent: persistentWatch }, (_eventType, filename) => {
          if (closed || gen !== watchGeneration) return;
          const changedName = typeof filename === "string"
            ? (IS_WIN ? path.basename(filename).toLowerCase() : path.basename(filename))
            : null;
          for (const [sourceKey, expectedName] of bindings.entries()) {
            if (expectedName === null || changedName === null || changedName === expectedName) {
              scheduleHint(sourceKey, onHint, gen);
            }
          }
        });
        watcher.on?.("error", () => {
          const current = activeWatchers.get(dirKey);
          if (current?.watcher === watcher) {
            activeWatchers.delete(dirKey);
          }
          try {
            watcher.close();
          } catch {
            // ignore watcher close errors
          }
        });
        activeWatchers.set(dirKey, { watcher, watchDir });
      } catch {
        // fs.watch may fail on transient directories or platform limits; periodic polling remains fallback
      }
    }

    return () => {
      if (gen === watchGeneration) {
        clearWatchResources();
      }
    };
  }

  function close() {
    closed = true;
    clearWatchResources();
  }

  function getActiveHandleCounts() {
    return {
      watchers: activeWatchers.size,
      timers: debounceTimers.size,
    };
  }

  return {
    name: "local_file",
    validateSource,
    seed,
    poll,
    watch,
    close,
    getActiveHandleCounts,
  };
}
