import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { acquireInstanceLock, createProxyLogWriter, runCodexAppServerProxyService } from "../src/codex-app-server-proxy-runner.mjs";

const clock = () => new Date("2026-12-19T07:30:00.000Z");
const maxBytes = 1024;
const fixtureError = code => Object.assign(new Error(code), { code });
const event = (type, details = {}) => ({ at: clock().toISOString(), type, pid: 17, ...details });
const encode = value => `${JSON.stringify(value)}\n`;

function fixture(testContext, longPath = false) {
  const temporary = path.resolve(os.tmpdir());
  const root = fs.mkdtempSync(path.join(temporary, "proxy-runner-log-test-"));
  assert.equal(path.dirname(path.resolve(root)), temporary);
  testContext.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const directory = longPath
    ? path.join(root, ...Array.from({ length: 5 }, (_, index) => `日志-${index}-${"long".repeat(16)}`))
    : root;
  fs.mkdirSync(directory, { recursive: true });
  return { directory, filePath: path.join(directory, "codex-app-server-proxy.jsonl") };
}

function archivedLogs(filePath) {
  const directory = path.dirname(filePath);
  return fs.readdirSync(directory)
    .filter(name => name.startsWith("proxy-log-archive-"))
    .map(name => path.join(directory, name, path.basename(filePath)));
}

test("a long-path 170 MiB legacy log is untouched until append and archived byte for byte", async testContext => {
  const { filePath } = fixture(testContext, true);
  assert.ok(filePath.length > 300);
  const line = encode(event("legacy", { text: "x".repeat(1024 - Buffer.byteLength(encode(event("legacy", { text: "" })))) }));
  assert.equal(Buffer.byteLength(line), 1024);
  const block = Buffer.from(line.repeat(256));
  const legacyBytes = 170 * 1024 * 1024;
  const digest = createHash("sha256");
  const descriptor = fs.openSync(filePath, "wx");
  try {
    for (let offset = 0; offset < legacyBytes; offset += block.length) {
      assert.equal(fs.writeSync(descriptor, block), block.length);
      digest.update(block);
    }
  } finally { fs.closeSync(descriptor); }
  const oldDate = new Date("2026-10-01T00:00:00Z");
  fs.utimesSync(filePath, oldDate, oldDate);
  const writer = createProxyLogWriter({ filePath, now: clock });
  assert.deepEqual(archivedLogs(filePath), []);
  assert.equal(fs.statSync(filePath).size, legacyBytes);
  assert.equal(fs.statSync(filePath).mtimeMs, oldDate.getTime());

  const next = event("proxy_started", { id: "工具-真实字段" });
  writer.append(next);
  const archive = archivedLogs(filePath);
  assert.equal(archive.length, 1);
  assert.equal(fs.statSync(archive[0]).size, legacyBytes);
  assert.equal(fs.statSync(archive[0]).mtimeMs, oldDate.getTime());
  const archivedDigest = createHash("sha256");
  for await (const chunk of fs.createReadStream(archive[0])) archivedDigest.update(chunk);
  assert.equal(archivedDigest.digest("hex"), digest.digest("hex"));
  assert.equal(fs.readFileSync(filePath, "utf8"), encode(next));
});

test("rotation accounts for UTF-8 bytes and preserves each sealed segment across restarts", testContext => {
  const { filePath } = fixture(testContext);
  const options = { filePath, now: clock, maxBytes };
  const previous = event("previous", { details: "中".repeat(234) });
  const next = event("next", { details: "中".repeat(234) });
  const last = event("last", { details: "中".repeat(234) });
  createProxyLogWriter(options).append(previous);
  const writer = createProxyLogWriter(options);
  assert.deepEqual(archivedLogs(filePath), []);
  writer.append(next);
  writer.append(last);
  assert.equal(fs.readFileSync(filePath, "utf8"), encode(last));
  assert.ok(fs.statSync(filePath).size <= maxBytes);
  const archived = archivedLogs(filePath).map(entry => fs.readFileSync(entry, "utf8")).sort();
  assert.deepEqual(archived, [encode(previous), encode(next)].sort());
});

test("a rolled-back direct appender and the next bounded writer share the same primary path", testContext => {
  const { filePath } = fixture(testContext);
  const options = { filePath, now: clock, maxBytes };
  const upgraded = event("first_upgrade");
  const rollback = event("rollback", { text: "旧".repeat(380) });
  const resumed = event("after_reupgrade");
  createProxyLogWriter(options).append(upgraded);
  fs.appendFileSync(filePath, encode(rollback), "utf8");
  const writer = createProxyLogWriter(options);
  assert.deepEqual(archivedLogs(filePath), []);
  writer.append(resumed);
  assert.equal(fs.readFileSync(archivedLogs(filePath)[0], "utf8"), encode(upgraded) + encode(rollback));
  assert.equal(fs.readFileSync(filePath, "utf8"), encode(resumed));
});

test("a sharing lock or rename exception cannot delete or extend the original log", testContext => {
  const { filePath } = fixture(testContext, true);
  const original = encode(event("legacy", { text: "x".repeat(1536) }));
  fs.writeFileSync(filePath, original);
  let failureCode = "EBUSY";
  let appendCalls = 0;
  const fsImpl = {
    ...fs,
    renameSync(source, destination) {
      if (failureCode) throw fixtureError(failureCode);
      return fs.renameSync(source, destination);
    },
    appendFileSync(...args) { appendCalls++; return fs.appendFileSync(...args); },
  };
  const writer = createProxyLogWriter({ filePath, fsImpl, now: clock, maxBytes });
  const next = event("after_share_unlock");
  assert.throws(() => writer.append(next), { code: "EBUSY" });
  failureCode = "EIO";
  assert.throws(() => writer.append(next), { code: "EIO" });
  failureCode = "ENOENT";
  assert.throws(() => writer.append(next), { code: "PROXY_LOG_ARCHIVE_PATH_UNAVAILABLE" });
  assert.equal(appendCalls, 0);
  assert.equal(fs.readFileSync(filePath, "utf8"), original);
  assert.deepEqual(archivedLogs(filePath), []);
  failureCode = null;
  writer.append(next);
  assert.equal(appendCalls, 1);
  assert.equal(fs.readFileSync(archivedLogs(filePath)[0], "utf8"), original);
  assert.equal(fs.readFileSync(filePath, "utf8"), encode(next));
});

test("a partial append is archived without joining an incomplete line to the next event", testContext => {
  const { filePath } = fixture(testContext);
  const initial = event("legacy_complete");
  const next = event("after_disk_recovery");
  let interrupt = false;
  const fragment = '{"type":"partial';
  const fsImpl = {
    ...fs,
    appendFileSync(...args) {
      if (!interrupt) return fs.appendFileSync(...args);
      fs.appendFileSync(args[0], fragment, "utf8");
      throw fixtureError("ENOSPC");
    },
  };
  const writer = createProxyLogWriter({ filePath, fsImpl, now: clock, maxBytes });
  writer.append(initial);
  interrupt = true;
  assert.throws(() => writer.append(event("interrupted")), { code: "ENOSPC" });
  interrupt = false;
  writer.append(next);
  assert.equal(fs.readFileSync(archivedLogs(filePath)[0], "utf8"), encode(initial) + fragment);
  assert.equal(fs.readFileSync(filePath, "utf8"), encode(next));
});

function serviceOptions(directory, logPath) {
  return {
    logPath, now: clock,
    runtimeStatePath: path.join(directory, "runtime.json"),
    stopFilePath: path.join(directory, "stop"),
    lockPath: path.join(directory, "lock"),
    tokenFilePath: path.join(directory, "token"),
    maintenanceFilePath: path.join(directory, "maintenance"),
    alertFilePath: path.join(directory, "alert"),
    fallbackFilePath: path.join(directory, "fallback"),
  };
}

test("existing instance and stop requirement never touch the legacy log", async testContext => {
  const { directory, filePath } = fixture(testContext);
  const options = serviceOptions(directory, filePath);
  const original = encode(event("archive_me", { text: "x".repeat(4 * 1024 * 1024) }));
  fs.writeFileSync(filePath, original);
  const owner = acquireInstanceLock(options.lockPath, { startedAt: clock().toISOString() });
  assert.equal(owner.acquired, true);
  try {
    const fsImpl = { ...fs, lstatSync(target, ...args) {
      assert.notEqual(target, filePath);
      return fs.lstatSync(target, ...args);
    } };
    const processCommandLine = () => `codex-app-server-proxy-runner.mjs "${options.runtimeStatePath}" "${options.lockPath}"`;
    assert.equal((await runCodexAppServerProxyService({ ...options, fsImpl, processCommandLine })).state, "duplicate");
    fs.writeFileSync(options.stopFilePath, "stop");
    assert.equal((await runCodexAppServerProxyService({ ...options, fsImpl })).error.code, "STOP_REQUIREMENT_STILL_PRESENT");
    assert.deepEqual(archivedLogs(filePath), []);
    assert.equal(fs.readFileSync(filePath, "utf8"), original);
    assert.equal(owner.isOwner(), true);
  } finally { owner.release(); }
});

test("the service continues processing events when rotation is locked and resumes logging on unlock", async testContext => {
  const { directory, filePath } = fixture(testContext);
  const options = serviceOptions(directory, filePath);
  const original = encode(event("legacy", { text: "x".repeat(4 * 1024 * 1024) }));
  fs.writeFileSync(filePath, original);
  const failures = [];
  let locked = true;
  let closed = false;
  const fsImpl = { ...fs, renameSync(source, destination) {
    if (locked && source === filePath) throw fixtureError("EPERM");
    return fs.renameSync(source, destination);
  } };
  const result = await runCodexAppServerProxyService({
    ...options, fsImpl, journal: {},
    onDiagnosticStorageFailure: failure => failures.push(failure),
    writeDiagnosticWarning() {},
    createProxy: ({ onEvent }) => ({
      async start() {
        onEvent({ type: "blocked_log" });
        await Promise.resolve();
        assert.equal(failures[0]?.code, "EPERM");
        assert.equal(failures[0]?.target, "diagnostic_log");
        assert.deepEqual(archivedLogs(filePath), []);
        assert.equal(fs.readFileSync(filePath, "utf8"), original);
        locked = false;
        onEvent({ type: "after_unlock", value: "message" });
        fs.writeFileSync(options.stopFilePath, "stop");
      },
      status: () => ({ clientCount: 1 }),
      async close() { closed = true; },
    }),
  });
  assert.equal(result.state, "stopped");
  assert.equal(closed, true);
  const archive = archivedLogs(filePath);
  assert.equal(archive.length, 1);
  assert.equal(fs.readFileSync(archive[0], "utf8"), original);
  const rows = fs.readFileSync(filePath, "utf8").trim().split("\n").map(JSON.parse);
  assert.deepEqual(rows.map(row => row.type), ["after_unlock", "proxy_service_stopped"]);
  assert.equal(rows[0].value, "message");
  assert.equal(JSON.parse(fs.readFileSync(options.runtimeStatePath)).diagnosticStorageDegraded, false);
});
