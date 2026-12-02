import fs from "node:fs/promises";
import path from "node:path";
import zlib from "node:zlib";
import { createHash } from "node:crypto";
import { Readable, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import {
  BUNDLE_CHUNK_BYTES,
  PURE_DATA_MAGIC_V1,
  PURE_DATA_MAGIC_V2,
  createRelayError,
} from "./protocol.mjs";
import { lz4CompressPrependSize, lz4DecompressSizePrepended } from "./crypto.mjs";

const HEADER_V1 = Buffer.from(PURE_DATA_MAGIC_V1, "ascii");
const HEADER_V2 = Buffer.from(PURE_DATA_MAGIC_V2, "ascii");
const TRAILER_BYTES = 4;
const SHA256_RE = /^[a-f0-9]{64}$/u;
const WINDOWS_RESERVED_RE = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\.|$)/iu;
const INVALID_NAME_CHARS_RE = /[\\/:<>"|?*\u0000-\u001f\u007f]/u;
const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

const MAX_LZ4_SINGLE_ENTRY_BYTES = 4 * 1024 * 1024; // >4 MiB falls back to streaming deflate to guarantee constant heap
const MIN_COMPRESS_BYTES = 128;
export const SMART_COMPRESS_PROBE_BYTES = 64 * 1024;
export const SMART_COMPRESS_MAX_RATIO = 0.82;
const MIN_SMART_PROBE_FILE_BYTES = 4 * 1024;

const COMPRESSIBLE_EXTENSIONS = new Set([
  ".txt", ".md", ".markdown", ".json", ".jsonl", ".ndjson",
  ".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx",
  ".rs", ".py", ".go", ".java", ".c", ".cc", ".cpp", ".h", ".hpp", ".cs", ".rb", ".php",
  ".sh", ".bash", ".zsh", ".bat", ".cmd",
  ".yaml", ".yml", ".toml", ".ini", ".cfg", ".conf", ".env",
  ".xml", ".html", ".htm", ".css", ".scss", ".less", ".svg",
  ".csv", ".tsv", ".sql", ".log", ".diff", ".patch", ".lock",
]);

const INCOMPRESSIBLE_EXTENSIONS = new Set([
  ".png", ".jpg", ".jpeg", ".webp", ".gif", ".avif", ".heic", ".ico", ".bmp",
  ".mp3", ".mp4", ".mkv", ".mov", ".avi", ".webm", ".ogg", ".flac", ".aac", ".m4a", ".wav",
  ".zip", ".gz", ".tgz", ".7z", ".rar", ".bz2", ".xz", ".zst", ".lz4", ".br",
  ".pdf", ".docx", ".xlsx", ".pptx", ".woff", ".woff2", ".jar", ".apk", ".wasm",
]);

function integerLimit(value, fallback, ceiling) {
  const limit = value ?? fallback;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > ceiling) {
    throw createRelayError("RELAY_BUNDLE_LIMIT_INVALID", `Invalid bundle limit: ${String(value)}`);
  }
  return limit;
}

export function normalizeBundleLimits(limits = {}) {
  if (!limits || typeof limits !== "object" || Array.isArray(limits)) {
    throw createRelayError("RELAY_BUNDLE_LIMIT_INVALID", "Bundle limits must be a plain object");
  }
  return {
    maxBundleBytes: integerLimit(limits.maxBundleBytes, 512 * 1024 * 1024, 4 * 1024 ** 3),
    maxExtractedBytes: integerLimit(limits.maxExtractedBytes, 1024 * 1024 * 1024, 8 * 1024 ** 3),
    maxManifestBytes: integerLimit(limits.maxManifestBytes, 256 * 1024, 4 * 1024 * 1024),
    maxFiles: integerLimit(limits.maxFiles, 1024, 16384),
  };
}

export function checkSafeBundleFileName(name) {
  if (
    typeof name !== "string" ||
    name.length === 0 ||
    name.trim() !== name ||
    name.endsWith(".") ||
    name === "." ||
    name === ".." ||
    INVALID_NAME_CHARS_RE.test(name) ||
    WINDOWS_RESERVED_RE.test(name) ||
    Buffer.byteLength(name, "utf8") > 255 ||
    Buffer.from(name, "utf8").toString("utf8") !== name
  ) {
    throw createRelayError("RELAY_BUNDLE_NAME_INVALID", `Unsafe or invalid bundle file name: ${JSON.stringify(name)}`);
  }
  return name;
}

export function sameFile(left, right) {
  return (
    Boolean(right?.isFile?.()) &&
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.size === right.size &&
    left.mtimeMs === right.mtimeMs &&
    left.ctimeMs === right.ctimeMs
  );
}

function validateCompressOption(compressOption) {
  if (
    compressOption === false ||
    compressOption === undefined ||
    compressOption === null ||
    compressOption === "none"
  ) {
    return "none";
  }
  if (compressOption === true || compressOption === "deflate") return "deflate";
  if (compressOption === "lz4") return "lz4";
  throw createRelayError("RELAY_BUNDLE_COMPRESSION_INVALID", `Unsupported bundle compression: ${String(compressOption)}`);
}

export function shouldCompressEntry(name, rawBytes, compressOption) {
  const normalized = validateCompressOption(compressOption);
  if (normalized === "none" || rawBytes < MIN_COMPRESS_BYTES) return "none";
  const ext = path.extname(name).toLowerCase();
  if (INCOMPRESSIBLE_EXTENSIONS.has(ext)) return "none";
  if (!COMPRESSIBLE_EXTENSIONS.has(ext)) return "none";
  if (normalized === "lz4") {
    return rawBytes <= MAX_LZ4_SINGLE_ENTRY_BYTES ? "lz4" : "deflate";
  }
  return "deflate";
}

/**
 * Extension check + fast 64 KiB entropy/compressibility probe for unknown binary extensions
 * (e.g. .tar, .sqlite, .db, .exe, .dll, .msi, .dmp, .bin). Keeps PURE-DATA-V2 wire-compatible
 * while skipping already-compressed files (like .zip.part01 or encrypted blobs) in <1ms.
 */
export async function detectEntryCompression(handle, name, rawBytes, compressOption, signal = undefined) {
  const normalized = validateCompressOption(compressOption);
  const byExt = shouldCompressEntry(name, rawBytes, normalized);
  if (byExt !== "none") return byExt;
  if (normalized === "none" || rawBytes < MIN_SMART_PROBE_FILE_BYTES) {
    return "none";
  }
  const ext = path.extname(name).toLowerCase();
  if (INCOMPRESSIBLE_EXTENSIONS.has(ext)) return "none";
  const sampleLen = Math.min(SMART_COMPRESS_PROBE_BYTES, rawBytes);
  const sample = Buffer.allocUnsafe(sampleLen);
  await readExactly(handle, sample, sampleLen, 0, signal);
  const deflated = zlib.deflateRawSync(sample, { level: zlib.constants.Z_BEST_SPEED });
  if (deflated.length < sampleLen * SMART_COMPRESS_MAX_RATIO) {
    return "deflate";
  }
  return "none";
}

async function openRegularFile(filePath) {
  if (typeof filePath !== "string" || !path.isAbsolute(filePath)) {
    throw createRelayError("RELAY_BUNDLE_FILE_INVALID", "Bundle file path must be an absolute path");
  }
  const original = await fs.lstat(filePath);
  if (!original.isFile() || !Number.isSafeInteger(original.size)) {
    throw createRelayError("RELAY_BUNDLE_FILE_INVALID", `Only regular files are supported: ${filePath}`);
  }
  const handle = await fs.open(filePath, "r");
  try {
    const current = await handle.stat();
    if (!sameFile(original, current)) {
      throw createRelayError("RELAY_BUNDLE_FILE_CHANGED", `File changed before reading: ${filePath}`);
    }
    return { handle, original };
  } catch (err) {
    await handle.close();
    throw err;
  }
}

async function ensureWorkDir(workDir) {
  if (typeof workDir !== "string" || !path.isAbsolute(workDir)) {
    throw createRelayError("RELAY_BUNDLE_DIR_INVALID", "Directory must be an absolute path");
  }
  await fs.mkdir(workDir, { recursive: true });
  const realDir = await fs.realpath(workDir);
  if (!(await fs.stat(realDir)).isDirectory()) {
    throw createRelayError("RELAY_BUNDLE_DIR_INVALID", `Not a directory: ${workDir}`);
  }
  return realDir;
}

async function discardPaths(createdPaths, removeDir = null) {
  await Promise.allSettled(createdPaths.map((p) => fs.unlink(p)));
  if (removeDir) {
    await fs.rmdir(removeDir).catch(() => {});
  }
}

async function readExactly(handle, buffer, length, position, signal) {
  let received = 0;
  while (received < length) {
    signal?.throwIfAborted();
    const { bytesRead } = await handle.read(buffer, received, length - received, position + received);
    if (!bytesRead) {
      throw createRelayError("RELAY_BUNDLE_TRUNCATED", "Unexpected EOF while reading bundle");
    }
    received += bytesRead;
  }
}

async function writeExactly(handle, buffer, signal) {
  let written = 0;
  while (written < buffer.length) {
    signal?.throwIfAborted();
    const { bytesWritten } = await handle.write(buffer, written, buffer.length - written, null);
    if (!bytesWritten) {
      throw createRelayError("RELAY_BUNDLE_WRITE_FAILED", "Write to bundle made no progress");
    }
    written += bytesWritten;
  }
}

async function copyRange({ input, output, start, bytes, buffer, bundleHash, entryHash, signal }) {
  let copied = 0;
  while (copied < bytes) {
    const size = Math.min(buffer.length, bytes - copied);
    await readExactly(input, buffer, size, start + copied, signal);
    const chunk = buffer.subarray(0, size);
    await writeExactly(output, chunk, signal);
    if (bundleHash) bundleHash.update(chunk);
    if (entryHash) entryHash.update(chunk);
    copied += size;
  }
}

function createFileRangeReadable({ handle, start, length, chunkSize = BUNDLE_CHUNK_BYTES, onChunk, signal }) {
  let offset = 0;
  const scratch = Buffer.allocUnsafe(chunkSize);
  return new Readable({
    highWaterMark: chunkSize,
    read() {
      if (signal?.aborted) {
        this.destroy(signal.reason ?? createRelayError("ABORT_ERR", "Bundle stream aborted"));
        return;
      }
      if (offset >= length) {
        this.push(null);
        return;
      }
      const toRead = Math.min(chunkSize, length - offset);
      readExactly(handle, scratch, toRead, start + offset, signal).then(
        () => {
          offset += toRead;
          const copy = Buffer.from(scratch.subarray(0, toRead));
          if (onChunk) onChunk(copy);
          this.push(copy);
        },
        (err) => {
          this.destroy(err);
        }
      );
    },
  });
}

function createBoundedHandleWritable({ handle, maxBytes, onChunk, signal }) {
  let writtenBytes = 0;
  const writable = new Writable({
    highWaterMark: BUNDLE_CHUNK_BYTES,
    write(chunk, _encoding, callback) {
      if (signal?.aborted) {
        callback(signal.reason ?? createRelayError("ABORT_ERR", "Bundle write aborted"));
        return;
      }
      if (writtenBytes + chunk.length > maxBytes) {
        callback(
          createRelayError(
            "RELAY_BUNDLE_TOO_LARGE",
            `Stream output exceeds limit: ${writtenBytes + chunk.length} > ${maxBytes}`
          )
        );
        return;
      }
      writeExactly(handle, chunk, signal).then(
        () => {
          writtenBytes += chunk.length;
          if (onChunk) onChunk(chunk);
          callback();
        },
        (err) => callback(err)
      );
    },
  });
  writable.getWrittenBytes = () => writtenBytes;
  return writable;
}

function buildV2ManifestBuffer(entries) {
  return Buffer.from(JSON.stringify({ version: 2, entries }), "utf8");
}

function parseManifest(version, encoded, dataBytes, maxFiles) {
  let parsed;
  try {
    parsed = JSON.parse(UTF8_DECODER.decode(encoded));
  } catch {
    throw createRelayError("RELAY_BUNDLE_MANIFEST_INVALID", "Bundle manifest is not valid UTF-8 JSON");
  }
  if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.entries)) {
    throw createRelayError("RELAY_BUNDLE_MANIFEST_INVALID", "Bundle manifest missing entries array");
  }
  if (parsed.entries.length === 0 || parsed.entries.length > maxFiles) {
    throw createRelayError("RELAY_BUNDLE_MANIFEST_INVALID", `Bundle entry count invalid: ${parsed.entries.length}`);
  }

  const seenNamesLower = new Set();
  let remaining = dataBytes;

  if (version === 1) {
    const entries = parsed.entries.map((entry) => {
      const name = checkSafeBundleFileName(entry?.name);
      const lower = name.toLowerCase();
      if (seenNamesLower.has(lower)) {
        throw createRelayError("RELAY_BUNDLE_DUPLICATE_NAME", `Duplicate bundle entry name: ${name}`);
      }
      seenNamesLower.add(lower);
      const bytes = entry?.bytes;
      const sha256 = entry?.sha256;
      if (
        !Number.isSafeInteger(bytes) ||
        bytes < 0 ||
        bytes > remaining ||
        typeof sha256 !== "string" ||
        !SHA256_RE.test(sha256)
      ) {
        throw createRelayError("RELAY_BUNDLE_MANIFEST_INVALID", `Invalid V1 entry metadata for ${name}`);
      }
      remaining -= bytes;
      return {
        name,
        raw_bytes: bytes,
        stored_bytes: bytes,
        compression: "none",
        sha256,
      };
    });
    if (remaining !== 0) {
      throw createRelayError("RELAY_BUNDLE_MANIFEST_INVALID", "V1 manifest data length mismatch");
    }
    const canonicalV1 = Buffer.from(
      JSON.stringify({ entries: entries.map((e) => ({ name: e.name, bytes: e.raw_bytes, sha256: e.sha256 })) }),
      "utf8"
    );
    if (!encoded.equals(canonicalV1)) {
      throw createRelayError("RELAY_BUNDLE_MANIFEST_INVALID", "V1 manifest is not canonical");
    }
    return entries;
  }

  if (parsed.version !== 2) {
    throw createRelayError("RELAY_BUNDLE_MANIFEST_INVALID", `Unsupported manifest version: ${String(parsed.version)}`);
  }

  const entries = parsed.entries.map((entry) => {
    const name = checkSafeBundleFileName(entry?.name);
    const lower = name.toLowerCase();
    if (seenNamesLower.has(lower)) {
      throw createRelayError("RELAY_BUNDLE_DUPLICATE_NAME", `Duplicate bundle entry name: ${name}`);
    }
    seenNamesLower.add(lower);
    const { raw_bytes, stored_bytes, compression = "none", sha256 } = entry;
    if (
      !Number.isSafeInteger(raw_bytes) ||
      raw_bytes < 0 ||
      !Number.isSafeInteger(stored_bytes) ||
      stored_bytes < 0 ||
      stored_bytes > remaining ||
      !["none", "deflate", "lz4"].includes(compression) ||
      typeof sha256 !== "string" ||
      !SHA256_RE.test(sha256)
    ) {
      throw createRelayError("RELAY_BUNDLE_MANIFEST_INVALID", `Invalid V2 entry metadata for ${name}`);
    }
    if (compression === "none" && stored_bytes !== raw_bytes) {
      throw createRelayError("RELAY_BUNDLE_MANIFEST_INVALID", `Uncompressed entry size mismatch for ${name}`);
    }
    remaining -= stored_bytes;
    return { name, raw_bytes, stored_bytes, compression, sha256 };
  });

  if (remaining !== 0) {
    throw createRelayError("RELAY_BUNDLE_MANIFEST_INVALID", "V2 manifest stored bytes sum mismatch");
  }
  if (!encoded.equals(buildV2ManifestBuffer(entries))) {
    throw createRelayError("RELAY_BUNDLE_MANIFEST_INVALID", "V2 manifest is not canonical");
  }
  return entries;
}

/**
 * Streaming 64 KiB packer for PURE-DATA-V2 archive format.
 * Never buffers large files into V8 heap.
 */
export async function packPureDataBundle({
  workDir,
  files,
  compress = true,
  limits,
  signal,
  bundleFileName = "bundle.v2.data",
}) {
  const bounds = normalizeBundleLimits(limits);
  if (!Array.isArray(files) || files.length === 0 || files.length > bounds.maxFiles) {
    throw createRelayError("RELAY_BUNDLE_FILE_COUNT", `Invalid file count: ${Array.isArray(files) ? files.length : 0}`);
  }
  checkSafeBundleFileName(bundleFileName);

  const seenLower = new Set();
  const sources = files.map((file) => {
    const filePath = typeof file === "string" ? file : file?.filePath ?? file?.path;
    const rawName = typeof file === "string" ? path.basename(file) : file?.name ?? path.basename(String(filePath ?? ""));
    const name = checkSafeBundleFileName(rawName);
    const lower = name.toLowerCase();
    if (seenLower.has(lower)) {
      throw createRelayError("RELAY_BUNDLE_DUPLICATE_NAME", `Duplicate entry name in bundle: ${name}`);
    }
    seenLower.add(lower);
    return { name, filePath };
  });

  signal?.throwIfAborted();
  const realParent = await ensureWorkDir(workDir);
  const directory = await fs.mkdtemp(path.join(realParent, "pack-"));
  const bundlePath = path.join(directory, bundleFileName);
  const created = [];
  let complete = false;

  try {
    const output = await fs.open(bundlePath, "wx", 0o600);
    created.push(bundlePath);
    const bundleHash = createHash("sha256");
    const buffer = Buffer.allocUnsafe(BUNDLE_CHUNK_BYTES);
    const entries = [];
    let bytesWrittenTotal = HEADER_V2.length + TRAILER_BYTES;

    try {
      await writeExactly(output, HEADER_V2, signal);
      bundleHash.update(HEADER_V2);

      for (const source of sources) {
        signal?.throwIfAborted();
        const { handle, original } = await openRegularFile(source.filePath);
        let entrySha256;
        let storedBytes = 0;
        let compression = "none";

        try {
          compression = await detectEntryCompression(handle, source.name, original.size, compress, signal);
          const entryHash = createHash("sha256");
          const budget = bounds.maxBundleBytes - bytesWrittenTotal;

          if (compression === "none") {
            if (original.size > budget) {
              throw createRelayError("RELAY_BUNDLE_TOO_LARGE", "Bundle exceeds maxBundleBytes");
            }
            await copyRange({
              input: handle,
              output,
              start: 0,
              bytes: original.size,
              buffer,
              bundleHash,
              entryHash,
              signal,
            });
            storedBytes = original.size;
          } else if (compression === "deflate") {
            const readable = createFileRangeReadable({
              handle,
              start: 0,
              length: original.size,
              onChunk: (chunk) => entryHash.update(chunk),
              signal,
            });
            const deflater = zlib.createDeflateRaw({ level: zlib.constants.Z_BEST_SPEED });
            const writable = createBoundedHandleWritable({
              handle: output,
              maxBytes: budget,
              onChunk: (chunk) => bundleHash.update(chunk),
              signal,
            });
            await pipeline(readable, deflater, writable, { signal });
            storedBytes = writable.getWrittenBytes();
          } else if (compression === "lz4") {
            // Bounded by MAX_LZ4_SINGLE_ENTRY_BYTES (<= 4 MiB); read in 64 KiB chunks to keep I/O uniform.
            const rawChunks = [];
            let readOff = 0;
            while (readOff < original.size) {
              const size = Math.min(BUNDLE_CHUNK_BYTES, original.size - readOff);
              const chunk = Buffer.allocUnsafe(size);
              await readExactly(handle, chunk, size, readOff, signal);
              entryHash.update(chunk);
              rawChunks.push(chunk);
              readOff += size;
            }
            const compressed = lz4CompressPrependSize(Buffer.concat(rawChunks, original.size));
            if (compressed.length > budget) {
              throw createRelayError("RELAY_BUNDLE_TOO_LARGE", "Bundle exceeds maxBundleBytes");
            }
            await writeExactly(output, compressed, signal);
            bundleHash.update(compressed);
            storedBytes = compressed.length;
          }

          if (!sameFile(original, await handle.stat())) {
            throw createRelayError("RELAY_BUNDLE_FILE_CHANGED", `File modified during packing: ${source.filePath}`);
          }
          entrySha256 = entryHash.digest("hex");
        } finally {
          await handle.close();
        }

        bytesWrittenTotal += storedBytes;
        entries.push({
          name: source.name,
          raw_bytes: original.size,
          stored_bytes: storedBytes,
          compression,
          sha256: entrySha256,
        });
      }

      const manifestBuf = buildV2ManifestBuffer(entries);
      if (manifestBuf.length > bounds.maxManifestBytes || manifestBuf.length > bounds.maxBundleBytes - bytesWrittenTotal) {
        throw createRelayError("RELAY_BUNDLE_TOO_LARGE", "Bundle manifest exceeds size limit");
      }
      const trailer = Buffer.alloc(TRAILER_BYTES);
      trailer.writeUInt32BE(manifestBuf.length, 0);

      await writeExactly(output, manifestBuf, signal);
      await writeExactly(output, trailer, signal);
      bundleHash.update(manifestBuf).update(trailer);
      bytesWrittenTotal += manifestBuf.length;

      await output.sync();
      signal?.throwIfAborted();
    } finally {
      await output.close();
    }

    const bundleSha256 = bundleHash.digest("hex");
    complete = true;
    return {
      version: 2,
      directory,
      bundlePath,
      entries,
      totalBytes: bytesWrittenTotal,
      bytes: bytesWrittenTotal,
      bundleSha256,
      sha256: bundleSha256,
    };
  } finally {
    if (!complete) {
      await discardPaths(created, directory);
    }
  }
}

/**
 * Streaming 64 KiB extractor for PURE-DATA-V2 (and backwards-compatible with NAPCAT-PURE-DATA-V1).
 */
export async function extractPureDataBundle({
  bundlePath,
  outDir,
  expected = undefined,
  limits,
  signal,
}) {
  const bounds = normalizeBundleLimits(limits);
  if (expected !== undefined) {
    if (
      !expected ||
      typeof expected !== "object" ||
      (expected.bytes !== undefined && (!Number.isSafeInteger(expected.bytes) || expected.bytes <= HEADER_V1.length + TRAILER_BYTES)) ||
      (expected.sha256 !== undefined && (typeof expected.sha256 !== "string" || !SHA256_RE.test(expected.sha256)))
    ) {
      throw createRelayError("RELAY_BUNDLE_EXPECTATION_INVALID", "Invalid expected bundle bytes or sha256");
    }
  }

  signal?.throwIfAborted();
  const { handle, original } = await openRegularFile(bundlePath);
  const created = [];
  let complete = false;

  try {
    if (original.size > bounds.maxBundleBytes) {
      throw createRelayError("RELAY_BUNDLE_TOO_LARGE", `Bundle exceeds maxBundleBytes: ${original.size}`);
    }
    if (expected?.bytes !== undefined && original.size !== expected.bytes) {
      throw createRelayError("RELAY_BUNDLE_SIZE_MISMATCH", `Bundle size mismatch: ${original.size} !== ${expected.bytes}`);
    }
    if (original.size <= HEADER_V1.length + TRAILER_BYTES) {
      throw createRelayError("RELAY_BUNDLE_FORMAT_INVALID", "Bundle file too small");
    }

    const probeLen = Math.min(HEADER_V2.length, original.size);
    const probe = Buffer.alloc(probeLen);
    await readExactly(handle, probe, probeLen, 0, signal);

    let version;
    let magic;
    if (probe.length >= HEADER_V2.length && probe.subarray(0, HEADER_V2.length).equals(HEADER_V2)) {
      version = 2;
      magic = HEADER_V2;
    } else if (probe.length >= HEADER_V1.length && probe.subarray(0, HEADER_V1.length).equals(HEADER_V1)) {
      version = 1;
      magic = HEADER_V1;
    } else {
      throw createRelayError("RELAY_BUNDLE_FORMAT_INVALID", "Unsupported bundle magic header");
    }

    const trailerAt = original.size - TRAILER_BYTES;
    const trailer = Buffer.alloc(TRAILER_BYTES);
    await readExactly(handle, trailer, TRAILER_BYTES, trailerAt, signal);
    const manifestLen = trailer.readUInt32BE(0);
    const manifestAt = trailerAt - manifestLen;
    if (manifestLen < 1 || manifestLen > bounds.maxManifestBytes || manifestAt < magic.length) {
      throw createRelayError("RELAY_BUNDLE_MANIFEST_INVALID", "Bundle manifest length out of range");
    }

    const manifestBuf = Buffer.alloc(manifestLen);
    await readExactly(handle, manifestBuf, manifestLen, manifestAt, signal);
    const entries = parseManifest(version, manifestBuf, manifestAt - magic.length, bounds.maxFiles);

    const totalRawBytes = entries.reduce((sum, e) => sum + e.raw_bytes, 0);
    if (totalRawBytes > bounds.maxExtractedBytes) {
      throw createRelayError(
        "RELAY_BUNDLE_EXTRACTED_TOO_LARGE",
        `Total extracted size (${totalRawBytes}) exceeds limit (${bounds.maxExtractedBytes})`
      );
    }

    const realOutDir = await ensureWorkDir(outDir);
    const bundleHash = createHash("sha256").update(magic);
    const buffer = Buffer.allocUnsafe(BUNDLE_CHUNK_BYTES);
    let offset = magic.length;
    const files = [];

    for (const entry of entries) {
      signal?.throwIfAborted();
      const destPath = path.resolve(realOutDir, entry.name);
      if (path.dirname(destPath) !== realOutDir) {
        throw createRelayError("RELAY_BUNDLE_PATH_TRAVERSAL", `Entry escapes outDir: ${entry.name}`);
      }
      const output = await fs.open(destPath, "wx", 0o600);
      created.push(destPath);

      try {
        const entryHash = createHash("sha256");

        if (entry.compression === "none") {
          await copyRange({
            input: handle,
            output,
            start: offset,
            bytes: entry.stored_bytes,
            buffer,
            bundleHash,
            entryHash,
            signal,
          });
        } else if (entry.compression === "deflate") {
          const readable = createFileRangeReadable({
            handle,
            start: offset,
            length: entry.stored_bytes,
            onChunk: (chunk) => bundleHash.update(chunk),
            signal,
          });
          const inflater = zlib.createInflateRaw();
          const writable = createBoundedHandleWritable({
            handle: output,
            maxBytes: entry.raw_bytes,
            onChunk: (chunk) => entryHash.update(chunk),
            signal,
          });
          await pipeline(readable, inflater, writable, { signal });
          if (writable.getWrittenBytes() !== entry.raw_bytes) {
            throw createRelayError(
              "RELAY_BUNDLE_ENTRY_SIZE_MISMATCH",
              `Decompressed size mismatch for ${entry.name}: ${writable.getWrittenBytes()} !== ${entry.raw_bytes}`
            );
          }
        } else if (entry.compression === "lz4") {
          if (entry.stored_bytes > MAX_LZ4_SINGLE_ENTRY_BYTES * 2 || entry.raw_bytes > MAX_LZ4_SINGLE_ENTRY_BYTES * 2) {
            throw createRelayError(
              "RELAY_BUNDLE_TOO_LARGE",
              `LZ4 entry exceeds in-memory safety bound: stored=${entry.stored_bytes}, raw=${entry.raw_bytes}`,
            );
          }
          const storedBuf = Buffer.allocUnsafe(entry.stored_bytes);
          await readExactly(handle, storedBuf, entry.stored_bytes, offset, signal);
          bundleHash.update(storedBuf);
          const rawBuf = lz4DecompressSizePrepended(storedBuf, entry.raw_bytes);
          if (rawBuf.length !== entry.raw_bytes) {
            throw createRelayError("RELAY_BUNDLE_ENTRY_SIZE_MISMATCH", `LZ4 decoded size mismatch for ${entry.name}`);
          }
          entryHash.update(rawBuf);
          await writeExactly(output, rawBuf, signal);
        }

        const actualSha256 = entryHash.digest("hex");
        if (actualSha256 !== entry.sha256) {
          throw createRelayError(
            "RELAY_BUNDLE_ENTRY_HASH_MISMATCH",
            `Entry SHA-256 mismatch for ${entry.name}: expected ${entry.sha256}, got ${actualSha256}`
          );
        }
        await output.sync();
      } finally {
        await output.close();
      }

      files.push({ ...entry, bytes: entry.raw_bytes, filePath: destPath });
      offset += entry.stored_bytes;
    }

    const bundleSha256 = bundleHash.update(manifestBuf).update(trailer).digest("hex");
    if (expected?.sha256 && bundleSha256 !== expected.sha256.toLowerCase()) {
      throw createRelayError(
        "RELAY_BUNDLE_HASH_MISMATCH",
        `Bundle SHA-256 mismatch: expected ${expected.sha256}, got ${bundleSha256}`
      );
    }
    if (!sameFile(original, await handle.stat())) {
      throw createRelayError("RELAY_BUNDLE_FILE_CHANGED", "Bundle file modified during extraction");
    }

    complete = true;
    return {
      version,
      outDir: realOutDir,
      files,
      totalBytes: original.size,
      bytes: original.size,
      bundleSha256,
      sha256: bundleSha256,
    };
  } finally {
    await handle.close();
    if (!complete && created.length > 0) {
      await discardPaths(created);
    }
  }
}
