import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { acquireInnerColdStart } from "../src/inner-cold-start-state.mjs";
import { seedFailedWorkerRecovery } from "../src/inner-worker-recovery-state.mjs";
import { createModelOperationLedger } from "../src/model-operation-ledger.mjs";

const digest = value => createHash("sha256").update(value).digest("hex");
const ledgerName = "codex-model-operation-state.json";
const key = "fixture-thread\u0000prior\u0000turn";
const other = "fixture-thread\u0000next\u0000turn";
const original = { model: "fixture", input: [{ type: "message", role: "user", content: "prior" }] };
const tool = { type: "function_call", id: "item", call_id: "call", name: "local", arguments: "{}", status: "completed" };
const follow = { ...original, input: [...original.input, tool, { type: "function_call_output", call_id: "call", output: "done" }] };
const blocked = { code: "MODEL_OPERATION_REPLAY_BLOCKED" };

function receipt() {
  return { phase: "unresolved", acceptance: "accepted", reason: "client_continuation_consumed",
    threadHash: digest("fixture-thread"), updatedAt: Date.now() - 7200000, receiptOnly: true,
    spentInputs: [digest("prior"), digest("reasoning"), digest("result"), digest("message")] };
}

function reopen(context, shards, approvalFor) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "bootstrap-receipt-")));
  const binding = { stateRoot: root, ownerId: "bootstrap", nativeSourceId: "fixture" };
  const sessionId = randomUUID();
  const guardians = [];
  context.after(() => {
    for (const guard of guardians) guard.release();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const initial = acquireInnerColdStart({ ...binding, sessionId });
  guardians.push(initial);
  const originals = shards.map((state, index) => {
    const workerId = sessionId + "-worker-" + (index + 1);
    const directory = path.join(root, workerId);
    initial.seed(directory, workerId);
    const marker = path.join(directory, ".inner-worker-owner.json");
    fs.writeFileSync(marker, JSON.stringify({ ...JSON.parse(fs.readFileSync(marker, "utf8")), phase: "started", pid: 2000000000 + index }));
    const file = path.join(directory, ledgerName);
    const body = JSON.stringify(state);
    fs.writeFileSync(file, body);
    return { file, body };
  });
  initial.release();
  const approval = approvalFor?.(originals.map(({ file, body }) => ({
    workerId: path.basename(path.dirname(file)), sha256: digest(body),
  })));
  return () => {
    const next = acquireInnerColdStart({ ...binding, sessionId: randomUUID() }, approval);
    guardians.push(next);
    const states = [1, 2].map(number => {
      const workerId = next.status.sessionId + "-worker-" + number;
      const directory = path.join(root, workerId);
      next.seed(directory, workerId);
      const marker = path.join(directory, ".inner-worker-owner.json");
      fs.writeFileSync(marker, JSON.stringify({ ...JSON.parse(fs.readFileSync(marker, "utf8")), phase: "started", pid: 2000000010 + number }));
      return JSON.parse(fs.readFileSync(path.join(directory, ledgerName), "utf8"));
    });
    next.release();
    for (const { file, body } of originals) assert.equal(fs.readFileSync(file, "utf8"), body);
    return states;
  };
}

const stateOf = entry => ({ schemaVersion: 1, entries: [[digest(key), entry]] });

test("both bootstrapped workers retain spent evidence after another same-thread turn and a second restart", context => {
  const prior = receipt();
  const start = reopen(context, [stateOf(prior)]);
  for (const snapshot of [...start(), ...start()]) {
    const writes = [];
    const ledger = createModelOperationLedger({ state: snapshot, onStateChange: state => writes.push(state) });
    ledger.begin(other, original);
    ledger.settle(other, { kind: "completed" });
    assert.equal(writes.length, 2);
    for (const state of writes) assert.deepEqual(new Map(state.entries).get(digest(key)), prior);
    const entry = new Map(ledger.snapshot().entries).get(digest(key));
    assert.equal(entry?.receiptOnly, true);
    assert.deepEqual(entry.spentInputs, prior.spentInputs);
    assert.equal(entry.updatedAt, prior.updatedAt);
    assert.equal(ledger.hasProtectedThread("fixture-thread"), false);
  }
});

for (const reverse of [false, true]) {
  test("failed worker recovery retains the spent evidence and a real stop in either order, reverse=" + reverse, context => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "recovered-receipt-")));
    context.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const prior = receipt();
    const blockedEntry = { phase: "unresolved", acceptance: "accepted", threadHash: prior.threadHash,
      updatedAt: prior.updatedAt, reason: "pending_review", requiresReconciliation: true };
    const file = path.join(root, ledgerName);
    const shards = [stateOf(prior), stateOf(blockedEntry)];
    if (reverse) shards.reverse();
    fs.writeFileSync(file, JSON.stringify(shards[0]));
    seedFailedWorkerRecovery(root, { operationState: shards[1], recoveryState: { schemaVersion: 1,
      policyKey: "{}", capturedAt: Date.now(), state: { attempts: [], emptyIdleTurns: [], businessProgress: [], waitTerminals: [] } } });
    const ledger = createModelOperationLedger({ state: JSON.parse(fs.readFileSync(file, "utf8")) });
    assert.throws(() => ledger.begin(key, original), blocked);
    const locked = ledger.get(key);
    assert.equal(locked.requiresReconciliation, true);
    assert.deepEqual(locked.spentInputs, prior.spentInputs);
    assert.equal(locked.updatedAt, prior.updatedAt);
  });

  test("a damaged shard cannot erase a receipt or undo a hard stop, reverse=" + reverse, context => {
    const prior = receipt();
    const partial = { ...prior, reason: "previous_proxy_interrupted" };
    delete partial.receiptOnly;
    delete partial.spentInputs;
    const shards = [stateOf(prior), stateOf(partial)];
    if (reverse) shards.reverse();
    for (const snapshot of reopen(context, shards)()) {
      const ledger = createModelOperationLedger({ state: snapshot });
      ledger.begin(other, original);
      ledger.settle(other, { kind: "completed" });
      const entry = ledger.get(key);
      assert.deepEqual(entry?.spentInputs, prior.spentInputs);
      assert.equal(entry?.requiresReconciliation, true);
      assert.throws(() => ledger.begin(key, original), blocked);
    }
  });
}

test("bootstrapped handoff accepts one complete result then rejects duplicate delivery on restart", context => {
  const ledger = createModelOperationLedger();
  ledger.begin(key, original);
  ledger.recordTool(key, tool);
  ledger.settle(key, { kind: "failed", requiresReconciliation: true,
    policy: { category: "temporary", acceptance: "accepted" }, toolHandoff: { items: [tool], responseId: "pending" } });
  const restored = createModelOperationLedger({ state: reopen(context, [ledger.snapshot()])()[1] });
  assert.throws(() => restored.begin(key, original), blocked);
  restored.begin(key, follow);
  restored.settle(key, { kind: "completed", responseId: "done" });
  const consumed = restored.snapshot();
  for (const snapshot of reopen(context, [consumed])()) {
    const previous = consumed.entries[0][1];
    assert.deepEqual(snapshot.entries[0][1].toolCheckpoint, previous.toolCheckpoint);
    assert.deepEqual(snapshot.entries[0][1].spentInputs, previous.spentInputs);
    assert.throws(() => createModelOperationLedger({ state: snapshot }).begin(key, follow), blocked);
  }
});

test("an unsupported protection field cannot silently disappear during cold start", context => {
  const start = reopen(context, [stateOf({ ...receipt(), futureReplayProof: { version: 2 } })]);
  assert.throws(start, { code: "COLD_START_OPERATION_PROOF_UNSUPPORTED" });
});

test("a handoff followed by another delivered tool keeps the pending receipt for the tool lifetime only", context => {
  const hour = 3600000;
  const now = Date.now() - 25 * hour;
  const ledger = createModelOperationLedger({ now: () => now });
  ledger.begin(key, original);
  ledger.recordTool(key, tool);
  ledger.settle(key, { kind: "failed", requiresReconciliation: true,
    policy: { category: "temporary", acceptance: "accepted" }, toolHandoff: { items: [tool], responseId: "initial" } });
  ledger.begin(key, follow);
  const nextTool = { ...tool, id: "new-item", call_id: "new-call" };
  ledger.recordTool(key, nextTool);
  ledger.settle(key, { kind: "completed", responseId: "second" });
  const pending = ledger.snapshot();
  assert.equal(pending.entries[0][1].toolCheckpoint.pendingCount, 1);
  const restore = (state, elapsed) => createModelOperationLedger({ state, now: () => now + elapsed });
  const restart = reopen(context, [pending]);
  for (const state of [...restart(), ...restart()]) {
    assert.deepEqual(state.entries, pending.entries);
    assert.throws(() => restore(state, 25 * hour).begin(key, follow), blocked);
  }
  for (const elapsed of [25 * hour, 167 * hour, 168 * hour]) {
    const resumed = restore(pending, elapsed);
    assert.throws(() => resumed.begin(key, follow), blocked);
    resumed.begin(key, { model: original.model, previous_response_id: "second",
      input: [{ type: "function_call_output", call_id: nextTool.call_id, output: "finished" }] });
    resumed.settle(key, { kind: "completed", responseId: "last" });
    const complete = resumed.snapshot();
    assert.equal(complete.entries[0][1].toolCheckpoint.pendingCount, 0);
    assert.equal(restore(complete, elapsed + 24 * hour).snapshot().entries.length, 1);
    assert.equal(restore(complete, elapsed + 24 * hour + 1).snapshot().entries.length, 0);
  }
  assert.equal(restore(pending, 168 * hour + 1).snapshot().entries.length, 0);
});

for (const scenario of ["original-first", "copy-first", "drift", "missing", "different-time", "locked", "conflict"]) {
  test("only a byte-verified legacy receipt projection is redundant: " + scenario, context => {
    const prior = receipt();
    const bare = { phase: prior.phase, acceptance: prior.acceptance, reason: "previous_proxy_interrupted",
      threadHash: prior.threadHash, updatedAt: prior.updatedAt };
    if (scenario === "different-time") bare.updatedAt++;
    if (scenario === "locked") bare.requiresReconciliation = true;
    const rows = [stateOf(prior), stateOf(bare)];
    if (scenario === "copy-first") rows.reverse();
    if (scenario === "conflict") rows.push(stateOf({ ...bare, requiresReconciliation: true }));
    const start = reopen(context, rows, files => {
      const [original, projection] = scenario === "copy-first" ? files.reverse() : files;
      if (scenario === "drift") projection.sha256 = digest("altered");
      if (scenario === "missing") original.workerId += "-other";
      return { original, projection, key: digest(key) };
    });
    for (const snapshot of start()) {
      const restored = new Map(snapshot.entries).get(digest(key));
      assert.deepEqual(restored.spentInputs, prior.spentInputs);
      if (scenario.endsWith("-first")) {
        assert.equal(restored.receiptOnly, true);
        assert.equal(restored.updatedAt, prior.updatedAt);
      } else {
        assert.equal(restored.requiresReconciliation, true);
        assert.throws(() => createModelOperationLedger({ state: snapshot }).begin(key, original), blocked);
      }
    }
  });
}
