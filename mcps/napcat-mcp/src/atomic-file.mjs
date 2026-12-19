import fs from "node:fs";
import { createHash, randomUUID } from "node:crypto";

const TRANSIENT_RENAME_CODES = new Set(["EACCES", "EBUSY", "EPERM"]);
const SLEEP_BUFFER = new SharedArrayBuffer(4);
const SLEEP_VIEW = new Int32Array(SLEEP_BUFFER);

function sleepSync(milliseconds) {
  Atomics.wait(SLEEP_VIEW, 0, 0, milliseconds);
}

export function renameReplaceSync(sourcePath, destinationPath, options = {}) {
  const renameSync = options.renameSync ?? fs.renameSync;
  const platform = options.platform ?? process.platform;
  const sleep = options.sleep ?? sleepSync;
  const maximumAttempts = options.maximumAttempts ?? 6;
  const initialDelayMs = options.initialDelayMs ?? 10;
  let attempt = 0;
  while (true) {
    attempt += 1;
    try {
      renameSync(sourcePath, destinationPath);
      return;
    } catch (error) {
      const retryable = platform === "win32"
        && TRANSIENT_RENAME_CODES.has(error?.code)
        && attempt < maximumAttempts;
      if (!retryable) throw error;
      sleep(initialDelayMs * (2 ** (attempt - 1)));
    }
  }
}

function publishedIdentity(filename) {
  const stat = fs.lstatSync(filename, { bigint: true });
  if (!stat.isFile() || stat.nlink !== 1n || stat.ino === 0n || stat.birthtimeNs <= 0n) {
    throw new Error("ATOMIC_MIRROR_IDENTITY_REQUIRED");
  }
  return [stat.dev, stat.ino, stat.birthtimeNs, stat.size].join(":");
}

const mirrorTag = "published-file-v1:";
const mirrorDigest = (identity, data) => createHash("sha256").update(identity + "\n").update(data).digest("hex");

export function verifiedMirrorBytes(filename, bytes) {
  const split = bytes.indexOf(10);
  const stat = fs.lstatSync(filename, { bigint: true });
  if (split !== mirrorTag.length + 64 || BigInt(bytes.length - split - 1) !== stat.size) return null;
  const payload = bytes.subarray(split + 1);
  const expected = mirrorTag + mirrorDigest(publishedIdentity(filename), payload);
  return bytes.subarray(0, split).equals(Buffer.from(expected)) ? payload : null;
}

export function createPublishedFileMirror(filename, onError) {
  const target = filename + ".mirror-v1";
  const report = error => {
    try { onError(error); } catch {}
  };
  let latest;
  let running;
  async function write({ identity, data }) {
    const temporary = `${target}.${randomUUID()}.pending`;
    const handle = await fs.promises.open(temporary, "wx", 0o600);
    let renamed = false;
    try {
      try {
        await handle.writeFile(mirrorTag + mirrorDigest(identity, data) + "\n" + data);
        await handle.sync();
      } finally { await handle.close(); }
      if (latest || publishedIdentity(filename) !== identity) return;
      const existing = fs.lstatSync(target, { throwIfNoEntry: false });
      if (existing) {
        if (!existing.isFile() || existing.nlink !== 1) throw new Error("ATOMIC_MIRROR_TARGET_INVALID");
        const prefix = Buffer.alloc(mirrorTag.length);
        const descriptor = fs.openSync(target, "r");
        try {
          if (fs.readSync(descriptor, prefix) !== prefix.length || prefix.toString() !== mirrorTag) {
            throw new Error("ATOMIC_MIRROR_TARGET_INVALID");
          }
        } finally { fs.closeSync(descriptor); }
      }
      fs.renameSync(temporary, target);
      renamed = true;
    } finally {
      if (!renamed) await fs.promises.unlink(temporary);
    }
  }
  async function drain() {
    try {
      while (latest) {
        const snapshot = latest;
        latest = undefined;
        try { await write(snapshot); }
        catch (error) { report(error); }
      }
    } finally { running = undefined; }
  }
  return data => {
    try { latest = { identity: publishedIdentity(filename), data }; }
    catch (error) { report(error); return; }
    running ??= drain();
    return running;
  };
}
