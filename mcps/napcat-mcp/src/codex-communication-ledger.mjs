import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";

function ledgerError(code) {
  return Object.assign(new Error(code), { code });
}

export function estimateDeliveryLedgerBootEpochMs(nowMs = Date.now()) {
  const uptimeMs = Math.floor(os.uptime() * 1000);
  const bootEpochMs = nowMs - uptimeMs;
  return Number.isSafeInteger(uptimeMs) && uptimeMs >= 0 && Number.isSafeInteger(bootEpochMs) && bootEpochMs > 0
    ? bootEpochMs : undefined;
}

export function decodeDeliveryLedgerLockTimes(owner) {
  const stamps = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}-t1-(\d{1,16})-(\d{1,16})$/u.exec(owner);
  if (!stamps) return {};
  const bootEpochMs = Number(stamps[1]);
  const createdAtMs = Number(stamps[2]);
  if (!Number.isSafeInteger(bootEpochMs) || !Number.isSafeInteger(createdAtMs) || createdAtMs <= 0 || bootEpochMs > createdAtMs) return null;
  return { ...(bootEpochMs > 0 ? { bootEpochMs } : {}), createdAtMs };
}

function syncDirectory(directory) {
  let descriptor;
  try {
    descriptor = fs.openSync(directory, "r");
    fs.fsyncSync(descriptor);
  } catch (error) {
    if (process.platform !== "win32" || !["EISDIR", "EACCES", "EPERM", "EINVAL", "ENOTSUP"].includes(error.code)) throw error;
  } finally {
    if (descriptor !== undefined) fs.closeSync(descriptor);
  }
}

export function createCodexCommunicationLedger({ ledgerPath, validateRecord, recoverRecord, uncertainRecord }) {
  const filename = path.resolve(ledgerPath);
  const lockPath = `${filename}.lock`;
  const records = new Map();
  const encoded = new WeakMap();
  const pending = new Map();
  let scheduled;
  let lockContent;
  let lockDescriptor;
  let lockWritten = false;
  let faulted = false;

  function snapshot() {
    const parts = [Buffer.from('{"version":1,"deliveries":[')];
    const comma = Buffer.from(",");
    for (const record of records.values()) {
      if (parts.length > 1) parts.push(comma);
      let bytes = encoded.get(record);
      if (!bytes) {
        bytes = Buffer.from(JSON.stringify(record));
        encoded.set(record, bytes);
      }
      parts.push(bytes);
    }
    parts.push(Buffer.from("]}"));
    return Buffer.concat(parts);
  }

  function persist() {
    const temporary = `${filename}.${process.pid}.${randomUUID()}.tmp`;
    let descriptor;
    try {
      descriptor = fs.openSync(temporary, "wx", 0o600);
      fs.writeFileSync(descriptor, snapshot());
      fs.fsyncSync(descriptor);
      fs.closeSync(descriptor);
      descriptor = undefined;
      fs.renameSync(temporary, filename);
      syncDirectory(path.dirname(filename));
    } finally {
      if (descriptor !== undefined) fs.closeSync(descriptor);
      try { fs.unlinkSync(temporary); } catch (error) { if (error.code !== "ENOENT") throw error; }
    }
  }

  function writeBatch(batch) {
    if (faulted || lockDescriptor === undefined) throw ledgerError("ledger_unavailable");
    for (const record of batch) {
      encoded.delete(record);
      records.set(record.delivery_id, record);
    }
    try {
      persist();
      return true;
    } catch {
      faulted = true;
      for (const record of batch) records.set(record.delivery_id, uncertainRecord(record, "ledger_write_failed"));
      try { persist(); } catch {}
      return false;
    }
  }

  function flush() {
    if (!pending.size) return;
    clearImmediate(scheduled);
    scheduled = undefined;
    const group = Array.from(pending.values());
    pending.clear();
    try {
      const written = writeBatch(group.map(entry => entry.record));
      for (const entry of group) entry.resolve(written);
    } catch (error) {
      for (const entry of group) entry.reject(error);
    }
  }

  function commit(record) {
    if (pending.has(record.delivery_id)) flush();
    if (faulted || lockDescriptor === undefined) return Promise.reject(ledgerError("ledger_unavailable"));
    return new Promise((resolve, reject) => {
      pending.set(record.delivery_id, { record, resolve, reject });
      scheduled ??= setImmediate(flush);
    });
  }

  function close() {
    flush();
    if (lockDescriptor === undefined) return;
    try {
      const held = fs.fstatSync(lockDescriptor, { bigint: true });
      const current = fs.lstatSync(lockPath, { bigint: true });
      if (current.isFile() && held.dev === current.dev && held.ino === current.ino
        && (!lockWritten || fs.readFileSync(lockPath, "utf8") === lockContent)) fs.unlinkSync(lockPath);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    } finally {
      fs.closeSync(lockDescriptor);
      lockDescriptor = undefined;
    }
  }

  function open() {
    fs.mkdirSync(path.dirname(filename), { recursive: true });
    try {
      lockDescriptor = fs.openSync(lockPath, "wx", 0o600);
    } catch (error) {
      throw ledgerError(error.code === "EEXIST" ? "ledger_locked" : "ledger_lock_failed");
    }
    try {
      lockWritten = false;
      const createdAtMs = Date.now();
      const bootEpochMs = estimateDeliveryLedgerBootEpochMs(createdAtMs) ?? 0;
      const owner = `${randomUUID()}-t1-${bootEpochMs}-${createdAtMs}`;
      lockContent = JSON.stringify({ version: 1, pid: process.pid, owner });
      fs.writeFileSync(lockDescriptor, lockContent, "utf8");
      fs.fsyncSync(lockDescriptor);
      lockWritten = true;
      let serialized;
      try {
        if (!fs.lstatSync(filename).isFile()) throw ledgerError("ledger_invalid");
        serialized = fs.readFileSync(filename, "utf8");
      } catch (error) {
        if (error.code !== "ENOENT") throw ledgerError("ledger_invalid");
      }
      if (serialized !== undefined) {
        let data;
        try {
          data = JSON.parse(serialized, (key, value) => {
            if (["__proto__", "constructor", "prototype"].includes(key)) throw ledgerError("ledger_invalid");
            return value;
          });
          if (!data || data.version !== 1 || !Array.isArray(data.deliveries)
            || Object.keys(data).some(key => !["version", "deliveries"].includes(key))) throw ledgerError("ledger_invalid");
          for (const record of data.deliveries) {
            if (!validateRecord(record) || records.has(record.delivery_id)) throw ledgerError("ledger_invalid");
            records.set(record.delivery_id, record);
          }
        } catch {
          throw ledgerError("ledger_invalid");
        }
      }
      let recovered = false;
      for (const [deliveryId, record] of records) {
        if (["prepared", "dispatching"].includes(record.status)) {
          records.set(deliveryId, recoverRecord(record));
          recovered = true;
        }
      }
      if (serialized === undefined || recovered) persist();
    } catch (error) {
      close();
      throw error;
    }
  }

  return {
    open,
    close,
    get(deliveryId) {
      if (pending.has(deliveryId)) flush();
      return records.get(deliveryId);
    },
    values: () => records.values(),
    get writable() { return !faulted && lockDescriptor !== undefined; },
    commit,
    put(record) {
      flush();
      return writeBatch([record]);
    },
  };
}
