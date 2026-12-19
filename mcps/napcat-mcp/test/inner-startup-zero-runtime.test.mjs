import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { createPublishedFileMirror, verifiedMirrorBytes } from "../src/atomic-file.mjs";
import { applyInnerStartupRecovery, planInnerStartupRecovery } from "../src/inner-startup-residual-recovery.mjs";
import { createResidualFixture } from "./inner-startup-residual-native.mjs";

const readJson = target => JSON.parse(fs.readFileSync(target, "utf8"));
const writeJson = (target, value) => fs.writeFileSync(target, JSON.stringify(value));
const emptyHost = () => ({ complete: true, processes: [], listeners: [] });
const mustNotInspectHost = () => assert.fail("invalid evidence must be refused before checking process occupancy");

for (const recoverWithMirror of [true, false]) test(recoverWithMirror
  ? "cold startup only recovers all-NUL state from the matching published generation"
  : "cold startup refuses an all-NUL managed snapshot without touching the old lease or work",
{ timeout: 60000, skip: process.platform !== "win32" }, async context => {
  const temporaryRoot = fs.realpathSync(os.tmpdir());
  const fixtureRoot = fs.mkdtempSync(path.join(temporaryRoot, "napcat-zero-runtime-"));
  context.after(() => {
    const resolved = fs.realpathSync(fixtureRoot);
    assert.equal(path.dirname(resolved), temporaryRoot);
    assert.ok(path.basename(resolved).startsWith("napcat-zero-runtime-"));
    fs.rmSync(resolved, { recursive: true, force: true });
  });
  const { input: fixtureInput, profile, options } = await createResidualFixture(fixtureRoot);
  const input = { ...fixtureInput, historyPolicy: "preserve", allowInterruptedSnapshot: true };
  profile.managedStatePath = path.join(profile.stateRoot, "managed-runtime.json");
  writeJson(input.profilePath, profile);
  input.profileSha256 = crypto.createHash("sha256").update(fs.readFileSync(input.profilePath)).digest("hex");
  writeJson(input.configurationPath, { ...readJson(input.configurationPath), innerManagedProfileSha256: input.profileSha256 });

  const { runtimeStatePath, lockPath, journalPath, stopFilePath } = profile.outerPaths;
  const { instanceToken } = options;
  const startedAt = new Date().toISOString();
  const parentPid = 1900000000;
  const workerPid = 1900000010;
  const workerId = crypto.randomUUID() + "-worker-1";
  const workerToken = crypto.randomUUID();
  const workerRoot = path.join(profile.stateRoot, workerId);
  fs.mkdirSync(workerRoot);
  writeJson(runtimeStatePath, { schemaVersion: 1, instanceToken, pid: parentPid, appServerPid: 1900000001,
    startedAt, livenessAt: startedAt, state: "running", proxy: {
      clients: [{ id: "fixture-desktop" }], clientCount: 1, journal: { wakeCount: 2, unknownWakeCount: 2 },
      outerRuntime: { instanceId: instanceToken, busy: false, activeOperationCount: 0, trackedRequestCount: 0, pendingToolCount: 0 },
    } });
  writeJson(lockPath, { token: instanceToken, pid: parentPid, startedAt });
  writeJson(profile.managedStatePath, { schemaVersion: 1, ownerId: profile.ownerId, nativeSourceId: profile.nativeSourceId,
    pid: parentPid, instanceToken, stopFilePath, state: "running", livenessAt: startedAt,
    controlBusy: false, controlOperations: [], nativeSource: { delivered: 3 }, coordinator: {
      transactionActive: false, workerMaintenance: false, activeHttp: 0, pendingControl: 0, activation: null,
      defaultWorkerId: workerId, workers: [{ workerId, pid: workerPid, sourceHashes: profile.initial.expectedHashes }],
      threads: [{ threadId: "retained", phase: "terminal", workerId, activeHttp: 0 }, { threadId: "current", phase: "active", workerId, activeHttp: 0 }],
    } });
  writeJson(path.join(workerRoot, "codex-model-stream-proxy-runtime.json"), {
    pid: workerPid, instanceToken: workerToken, startedAt, endpoint: "http://127.0.0.1:" + profile.ports.inner,
    upstreamOrigin: profile.upstreamOrigin, activeRequests: 0, counters: { total: 0 },
  });
  writeJson(path.join(workerRoot, "codex-model-stream-proxy.lock.json"), { pid: workerPid, instanceToken: workerToken, startedAt });
  writeJson(path.join(workerRoot, "codex-model-stream-proxy.jsonl"), { type: "runner_started", pid: workerPid });
  writeJson(journalPath, { schemaVersion: 2, subscriptions: {}, wakes: {
    "old-unknown": { status: "unknown" }, "new-unknown": { status: "unknown" },
  } });
  const checkpointBefore = fs.readdirSync(profile.checkpointRoot).sort();
  const protectedPaths = [runtimeStatePath, lockPath, journalPath];
  const protectedBefore = protectedPaths.map(target => fs.readFileSync(target));
  const managedBefore = fs.readFileSync(profile.managedStatePath);
  const priorPlan = planInnerStartupRecovery(input, emptyHost);
  assert.equal(priorPlan.preservedHistory.unknownWakeCount, 2);
  assert.equal(priorPlan.preservedHistory.threadCount, 2);

  function assertPreserved(expected) {
    assert.deepEqual(fs.readFileSync(profile.managedStatePath), expected);
    assert.deepEqual(protectedPaths.map(target => fs.readFileSync(target)), protectedBefore);
    assert.deepEqual(fs.readdirSync(profile.checkpointRoot).sort(), checkpointBefore);
    assert.equal(fs.existsSync(lockPath + ".recovery"), false);
  }

  const allNul = Buffer.alloc(13610);
  const expectNulRefusal = { code: "STARTUP_RECOVERY_MANAGED_RUNTIME_ALL_NUL" };
  function launcherPlan() {
    const powershell = path.join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    const launcher = fileURLToPath(new URL("../ops/start-codex-app-server-proxy.ps1", import.meta.url));
    return spawnSync(powershell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-File", launcher,
      "-DataRoot", input.dataRoot, "-DownstreamPort", String(input.ports.downstream),
      "-ControlPort", String(input.ports.control), "-UpstreamPort", String(input.ports.upstream),
      "-ProbePort", String(input.ports.probe), "-StartupRecoveryMode", "Plan"], {
      encoding: "utf8", windowsHide: true, timeout: 20000, env: { ...process.env, CODEX_TOOLKIT_NODE_EXE: process.execPath },
    });
  }
  function recoveryApply() {
    const recover = fileURLToPath(new URL("../ops/recover-inner-startup.mjs", import.meta.url));
    return spawnSync(process.execPath, [recover, "Apply", input.dataRoot, input.configurationPath, input.profilePath, input.profileSha256,
      ...["downstream", "control", "upstream", "probe"].map(name => String(input.ports[name]))], {
      encoding: "utf8", windowsHide: true, timeout: 35000,
    });
  }
  if (recoverWithMirror) {
    const filename = profile.managedStatePath;
    const backup = filename + ".mirror-v1";
    const errors = [];
    const publish = createPublishedFileMirror(filename, error => errors.push(error.message));
    const serialized = managedBefore.toString("utf8");
    const zeros = Buffer.alloc(managedBefore.length);
    const mismatch = { code: "STARTUP_RECOVERY_MANAGED_MIRROR_MISMATCH" };
    fs.writeFileSync(backup, "unowned");
    await publish(serialized);
    assert.deepEqual(errors, ["ATOMIC_MIRROR_TARGET_INVALID"]);
    assert.equal(fs.readFileSync(backup, "utf8"), "unowned");
    fs.unlinkSync(backup);
    await publish(serialized);
    const stale = fs.readFileSync(backup);
    assert.deepEqual(verifiedMirrorBytes(filename, stale), managedBefore);
    fs.writeFileSync(filename + ".other", zeros);
    fs.renameSync(filename + ".other", filename);
    assert.throws(() => planInnerStartupRecovery(input, mustNotInspectHost), mismatch);
    assertPreserved(zeros);
    fs.writeFileSync(filename, managedBefore);
    const started = publish(serialized);
    fs.writeFileSync(filename + ".new", managedBefore);
    fs.renameSync(filename + ".new", filename);
    await Promise.all([started, publish(serialized)]);
    const valid = fs.readFileSync(backup);
    assert.notDeepEqual(valid, stale);
    assert.deepEqual(verifiedMirrorBytes(filename, valid), managedBefore);
    fs.writeFileSync(filename, zeros);
    assert.throws(() => planInnerStartupRecovery(input, () => ({
      complete: true, processes: [], listeners: [{ LocalPort: input.ports.control, OwningProcess: 12345 }],
    })), { code: "STARTUP_RECOVERY_LISTENER_STILL_PRESENT" });
    const plan = planInnerStartupRecovery(input, emptyHost);
    assert.equal(plan.preservedHistory.unknownWakeCount, 2);
    const corrupt = Buffer.from(valid);
    corrupt[corrupt.length - 1] ^= 1;
    fs.writeFileSync(backup, corrupt);
    assert.throws(() => applyInnerStartupRecovery(input, plan, mustNotInspectHost), mismatch);
    assertPreserved(zeros);
    fs.writeFileSync(backup, valid);
    const command = launcherPlan();
    assert.equal(command.status, 0, command.error?.message ?? command.stderr);
    const readback = JSON.parse(command.stdout);
    assert.equal(readback.preservedHistory.unknownWakeCount, 2);
    assert.equal(readback.managedMirrorPath, backup);
    assertPreserved(zeros);
    const applied = recoveryApply();
    assert.equal(applied.status, 0, applied.error?.message ?? applied.stderr);
    const result = JSON.parse(applied.stdout);
    assert.equal(result.recovered, true);
    const originals = readJson(path.join(result.evidenceRoot, "manifest.json")).originals;
    for (const [target, bytes] of [[filename, zeros], [backup, valid]]) {
      assert.deepEqual(fs.readFileSync(originals.find(entry => entry.path === target).backupPath), bytes);
    }
    assert.deepEqual(readJson(filename).coordinator, JSON.parse(managedBefore).coordinator);
    assert.equal(readJson(filename).state, "closed");
    assert.deepEqual(fs.readFileSync(journalPath), protectedBefore[2]);
    assert.equal(fs.existsSync(lockPath), false);
    assert.deepEqual(errors, ["ATOMIC_MIRROR_TARGET_INVALID"]);
    return;
  }
  await context.test("plan and apply distinguish the archived failure shape and cannot create an empty state", () => {
    fs.writeFileSync(profile.managedStatePath, allNul);
    assert.throws(() => planInnerStartupRecovery(input, mustNotInspectHost), expectNulRefusal);
    assert.throws(() => applyInnerStartupRecovery(input, priorPlan, mustNotInspectHost), expectNulRefusal);
    assertPreserved(allNul);
  });

  await context.test("the official launcher Plan and recovery CLI Apply refuse instead of writing state", () => {
    const plan = launcherPlan();
    assert.equal(plan.status, 1, plan.error?.message ?? plan.stderr);
    assert.match(plan.stderr, /INNER_STARTUP_RECOVERY_REFUSED:\s+STARTUP_RECOVERY_MANAGED_RUNTIME_ALL_NUL/u);
    const apply = recoveryApply();
    assert.equal(apply.status, 1, apply.error?.message ?? apply.stderr);
    assert.equal(apply.stderr.trim(), expectNulRefusal.code);
    assertPreserved(allNul);
  });

  await context.test("other damage and genuine zero-byte files retain the original invalid-JSON result", () => {
    const mixed = Buffer.from(allNul);
    mixed[mixed.length - 1] = 1;
    for (const corrupt of [Buffer.alloc(0), Buffer.from("{\"state\":"), mixed]) {
      fs.writeFileSync(profile.managedStatePath, corrupt);
      assert.throws(() => planInnerStartupRecovery(input, mustNotInspectHost), { code: "STARTUP_RECOVERY_INVALID_JSON" });
      assertPreserved(corrupt);
    }
  });

  await context.test("stop markers, hard links and reparse points are not eligible for NUL classification", () => {
    fs.writeFileSync(profile.managedStatePath, allNul);
    fs.writeFileSync(stopFilePath, Buffer.alloc(3), { flag: "wx" });
    try {
      assert.throws(() => planInnerStartupRecovery(input, mustNotInspectHost), { code: "STARTUP_RECOVERY_STOP_OR_RECOVERY_REQUIREMENT_PRESENT" });
      assert.deepEqual(fs.readFileSync(stopFilePath), Buffer.alloc(3));
    } finally {
      fs.unlinkSync(stopFilePath);
    }
    const hardLink = path.join(fixtureRoot, "managed-hard-link");
    fs.linkSync(profile.managedStatePath, hardLink);
    try {
      assert.throws(() => planInnerStartupRecovery(input, mustNotInspectHost), { code: "STARTUP_RECOVERY_ORIGINAL_IDENTITY_REQUIRED" });
      assert.deepEqual(fs.readFileSync(hardLink), allNul);
    } finally {
      fs.unlinkSync(hardLink);
    }
    assertPreserved(allNul);
    const junctionTarget = path.join(fixtureRoot, "junction-target");
    fs.mkdirSync(junctionTarget);
    fs.unlinkSync(profile.managedStatePath);
    fs.symlinkSync(junctionTarget, profile.managedStatePath, "junction");
    try {
      assert.throws(() => planInnerStartupRecovery(input, mustNotInspectHost), { code: "INNER_PROFILE_REPARSE_FORBIDDEN" });
      assert.deepEqual(fs.readdirSync(junctionTarget), []);
    } finally {
      fs.rmdirSync(profile.managedStatePath);
    }
    fs.writeFileSync(profile.managedStatePath, allNul);
    assertPreserved(allNul);
  });

  await context.test("an intact snapshot still requires a vacant host and produces byte-exact recovery backups", () => {
    fs.writeFileSync(profile.managedStatePath, managedBefore);
    assert.throws(() => planInnerStartupRecovery(input, () => ({
      complete: true, processes: [], listeners: [{ LocalPort: input.ports.control, OwningProcess: 12345 }],
    })), { code: "STARTUP_RECOVERY_LISTENER_STILL_PRESENT" });
    assertPreserved(managedBefore);
    const plan = planInnerStartupRecovery(input, emptyHost);
    const result = applyInnerStartupRecovery(input, plan, emptyHost);
    assert.equal(result.recovered, true);
    const manifest = readJson(path.join(result.evidenceRoot, "manifest.json"));
    for (const [index, originalPath] of [...protectedPaths, profile.managedStatePath].entries()) {
      const entry = manifest.originals.find(original => original.path === originalPath);
      assert.ok(entry);
      assert.deepEqual(fs.readFileSync(entry.backupPath), [...protectedBefore, managedBefore][index]);
    }
    assert.equal(readJson(profile.managedStatePath).state, "closed");
    assert.deepEqual(readJson(profile.managedStatePath).coordinator, JSON.parse(managedBefore).coordinator);
    assert.deepEqual(fs.readFileSync(journalPath), protectedBefore[2]);
    assert.equal(fs.existsSync(lockPath), false);
    assert.equal(fs.existsSync(lockPath + ".recovery"), false);
  });
});
