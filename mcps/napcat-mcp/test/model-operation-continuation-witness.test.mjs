import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { acquireInnerColdStart } from "../src/inner-cold-start-state.mjs";
import { seedFailedWorkerRecovery } from "../src/inner-worker-recovery-state.mjs";
import { createModelOperationLedger } from "../src/model-operation-ledger.mjs";
import { createSourceInputProof, deliveredClientContinuationItem } from "../src/source-input-proof.mjs";
import { inspectJsonBodySource } from "../src/source-json-inspection.mjs";

const key = ["witness-thread", "witness-turn", "turn"].join("\u0000");
const model = "witness-model";
const deliveredText = "PRIVATE delivered text 🙂\n";
const message = (text = deliveredText) => ({
  type: "message", role: "assistant", id: "msg_witness", status: "completed", phase: "commentary",
  content: [{ type: "output_text", text, annotations: [], logprobs: [] }, { type: "output_text", text: "second part", annotations: [] }],
});
const reasoning = { type: "reasoning", id: "rs_witness", status: "completed",
  summary: [{ type: "summary_text", text: "PRIVATE reasoning summary" }],
  content: [{ type: "text", text: "PRIVATE deserialized but not serialized by the client" }], encrypted_content: "PRIVATE opaque blob" };
const retainedMessage = (text = deliveredText) => ({ type: "message", role: "assistant", phase: "commentary",
  content: [{ type: "output_text", text }, { type: "output_text", text: "second part" }] });
const retainedReasoning = { type: "reasoning", summary: reasoning.summary, encrypted_content: reasoning.encrypted_content, content: null };
const history = Array.from({ length: 6 }, (_, index) => ({ type: "message", role: "user", content: "PRIVATE original-" + index,
  internal_chat_message_metadata_passthrough: { stable: "kept", turn_id: "original", content_token_count: index } }));
const packet = (input, fields = {}) => ({ model, input, ...fields });
const partial = { type: "function_call", id: "fc_pending", call_id: "never-executed", name: "local_fixture_tool",
  status: "in_progress", arguments: '{"part":' };
const outcome = (fields = {}) => ({
  kind: "failed", requiresReconciliation: false,
  policy: { acceptance: "accepted", category: "temporary", retryable: true, reasonCode: "WS_CONNECTION_CLOSED" },
  clientContinuationItems: [deliveredClientContinuationItem(reasoning), message()], ...fields,
});
const blocked = { code: "MODEL_OPERATION_REPLAY_BLOCKED" };
const invalidWitness = { code: "MODEL_CLIENT_CONTINUATION_PROOF_INVALID" };

async function sourcePayload(payload) {
  const body = Buffer.from(JSON.stringify(payload));
  const { document } = await inspectJsonBodySource({
    bytes: body.length,
    open: () => Readable.from((function* () {
      for (let offset = 0; offset < body.length; offset += 4096) yield body.subarray(offset, offset + 4096);
    })()),
    readRangeSync: (start, end) => body.subarray(start, end),
  });
  try {
    const { input, ...header } = payload;
    const proof = await createSourceInputProof({ model: header.model, previousResponseId: header.previous_response_id,
      records: options => document.inputRecords(options) });
    const wire = proof.register({ ...header, input: {} });
    return { wire, close: () => document.release() };
  } catch (error) {
    await document.release();
    throw error;
  }
}

async function check(ledger, payload, accepted, streamed) {
  const incoming = streamed ? await sourcePayload(payload) : { wire: payload, close() {} };
  try {
    await ledger.prepareSource(key, incoming.wire);
    assert.equal(ledger.canContinue(key, incoming.wire), accepted);
    if (!accepted) assert.throws(() => ledger.begin(key, incoming.wire), blocked);
  } finally {
    await incoming.close();
  }
}

for (const streamed of [false, true]) {
  test((streamed ? "streamed" : "in-memory") + " settlement and restart require exact original plus delivered items", async () => {
    const ledger = createModelOperationLedger();
    const original = streamed ? await sourcePayload(packet(history)) : { wire: packet(history), close() {} };
    try {
      ledger.begin(key, original.wire);
    } finally {
      await original.close();
    }
    ledger.settle(key, outcome());
    assert.equal(ledger.get(key).phase, "unresolved");
    const snapshot = JSON.stringify(ledger.snapshot());
    assert.doesNotMatch(snapshot, /PRIVATE|msg_witness|rs_witness|never-executed/u);
    const restored = createModelOperationLedger({ state: JSON.parse(snapshot) });
    const expected = [retainedReasoning, retainedMessage()];
    const oldMetadata = history[0].internal_chat_message_metadata_passthrough;
    const normalized = [{ ...history[0], internal_chat_message_metadata_passthrough: { stable: oldMetadata.stable,
      turn_id: "changed transient value" } }, ...history.slice(1)];
    await check(ledger, packet([...normalized, ...expected]), true, streamed);
    await check(restored, packet([...history, { ...retainedReasoning, id: reasoning.id, status: "completed" }, message()]), true, streamed);
    const changed = [{ ...history[0], content: "tampered before the four-item tail" }, ...history.slice(1)];
    for (const candidate of [
      packet(history), packet([...history, retainedReasoning]), packet([...history, retainedMessage()]),
      packet([...history, retainedReasoning, retainedMessage("invented fresh text")]),
      packet([...history, ...expected, retainedMessage("extra text")]), packet([...history, ...expected, partial]),
      packet([...history, partial, ...expected]), packet([partial, ...history, ...expected]),
      packet([...history, ...expected.slice().reverse()]), packet([...changed, ...expected]),
      packet([...history, { ...retainedReasoning, encrypted_content: "fake encrypted reasoning" }, retainedMessage()]),
      packet([...history, retainedReasoning, { ...retainedMessage(), id: "msg_fake" }]),
      packet([...history, { ...retainedReasoning, id: "rs_fake" }, retainedMessage()]),
      packet([...history, retainedReasoning, { ...retainedMessage(), status: "in_progress" }]),
      packet([...history, retainedReasoning, { ...retainedMessage(), content: [{ type: "output_text", text: deliveredText, arguments: partial.arguments },
        retainedMessage().content[1]] }]),
      packet([...history, ...expected], { previous_response_id: "resp_fake_anchor" }),
      packet([...history, ...expected], { model: "different-model" }),
    ]) await check(restored, candidate, false, streamed);
  });

  test((streamed ? "streamed" : "in-memory") + " rebuild binds earlier history and only one contender can begin", async () => {
    const accumulated = [retainedMessage("earlier completed message"), ...history];
    const ledger = createModelOperationLedger();
    ledger.begin(key, packet(history, { previous_response_id: "resp_previous" }));
    ledger.settle(key, outcome({ clientContinuationInput: accumulated }));
    const renewed = createModelOperationLedger({ state: ledger.snapshot() });
    const accepted = packet([...accumulated, retainedReasoning, retainedMessage()]);
    await check(renewed, packet([...history, retainedReasoning, retainedMessage()]), false, streamed);
    await check(renewed, packet([retainedMessage("forged earlier message"), ...accepted.input.slice(1)]), false, streamed);
    await check(renewed, packet([partial, ...accepted.input.slice(1)]), false, streamed);
    const contenders = [];
    try {
      for (let count = 0; count < 2; count += 1) {
        const incoming = streamed ? await sourcePayload(accepted) : { wire: accepted, close() {} };
        contenders.push(incoming);
        await renewed.prepareSource(key, incoming.wire);
        assert.equal(renewed.canContinue(key, incoming.wire), true);
      }
      renewed.begin(key, contenders[0].wire);
      assert.equal(renewed.get(key).phase, "submitting");
      assert.throws(() => renewed.begin(key, contenders[1].wire), blocked);
      assert.throws(() => renewed.begin(key, packet(history)), blocked);
    } finally {
      await Promise.all(contenders.map(candidate => candidate.close()));
    }
  });

  test((streamed ? "streamed" : "in-memory") + " prior completed reasoning survives rebuild; consumed input cannot start twice", async () => {
    const original = { ...retainedReasoning, id: "history-reasoning", status: "completed" };
    delete original.content;
    const retained = { ...original, content: null };
    delete retained.status;
    const ledger = createModelOperationLedger();
    const first = packet(history, { previous_response_id: "previous-complete" });
    ledger.begin(key, first);
    ledger.settle(key, outcome({ clientContinuationInput: [original, ...history] }));
    const successor = packet([retained, ...history, retainedReasoning, retainedMessage()]);
    await check(ledger, packet([{ ...retained, status: "in_progress" }, ...successor.input.slice(1)]), false, streamed);
    await check(ledger, packet([{ ...retained, encrypted_content: "changed" }, ...successor.input.slice(1)]), false, streamed);
    await check(ledger, successor, true, streamed);
    const incoming = streamed ? await sourcePayload(successor) : { wire: successor, close() {} };
    try {
      await ledger.prepareSource(key, incoming.wire);
      ledger.begin(key, incoming.wire);
      ledger.settle(key, { kind: "completed", responseId: "next-response" });
      const transferred = createModelOperationLedger();
      transferred.importThread("witness-thread", ledger.exportThread("witness-thread"));
      for (const current of [ledger, createModelOperationLedger({ state: ledger.snapshot() }), transferred]) {
        assert.equal(current.status().protectedOperations, 0);
        assert.equal(current.get(key), null);
        assert.throws(() => current.begin(key, first), blocked);
        assert.throws(() => current.begin(key, incoming.wire), blocked);
        const next = packet([{ type: "function_call_output", call_id: "new_call", output: "OK" }],
          { previous_response_id: "next-response" });
        current.begin(key, next);
        current.settle(key, { kind: "completed" });
        assert.throws(() => current.begin(key, successor), blocked);
      }
    } finally { await incoming.close(); }
  });
}

test("invalid trusted output or rebuild first persists protection and reports failure", () => {
  const proofToken = deliveredClientContinuationItem(reasoning);
  assert.deepEqual(proofToken, {});
  assert.ok(Object.isFrozen(proofToken));
  assert.equal(deliveredClientContinuationItem(partial), null);
  assert.equal(deliveredClientContinuationItem({ ...reasoning, status: "incomplete" }), null);
  const incremental = packet(history, { previous_response_id: "resp_previous" });
  for (const [original, failure] of [
    [incremental, outcome()],
    [incremental, outcome({ clientContinuationInput: [undefined, ...history] })],
    [incremental, outcome({ clientContinuationInput: [retainedMessage("earlier"), ...history.slice(1)] })],
    [packet(history), outcome({ clientContinuationItems: [message(), structuredClone(proofToken)] })],
    [packet(history), outcome({ clientContinuationItems: [message(), partial] })],
    [packet(history), outcome({ clientContinuationItems: [proofToken] })],
    [packet(history), outcome({ requiresReconciliation: true })],
  ]) {
    let disk;
    const ledger = createModelOperationLedger({ onStateChange: state => { disk = JSON.parse(JSON.stringify(state)); } });
    ledger.begin(key, original);
    assert.throws(() => ledger.settle(key, failure), invalidWitness);
    assert.equal(ledger.get(key).requiresReconciliation, true);
    const restored = createModelOperationLedger({ state: disk });
    assert.equal(restored.get(key).requiresReconciliation, true);
    assert.throws(() => restored.begin(key, packet([...history, retainedReasoning, retainedMessage()])), blocked);
  }
});

test("streamed completion fingerprints long text without interpreting a partial part as proof", async () => {
  const text = deliveredText + "A🙂↵".repeat(18000);
  const ledger = createModelOperationLedger();
  ledger.begin(key, packet(history));
  ledger.settle(key, outcome({ clientContinuationItems: [message(text)] }));
  await check(ledger, packet([...history, retainedMessage(text)]), true, true);
  await check(ledger, packet([...history, retainedMessage(text.slice(0, -1))]), false, true);
});

test("a failed witness write cannot authorize continuation in the current instance", () => {
  let writable = true;
  const ledger = createModelOperationLedger({ onStateChange: () => {
    if (!writable) throw new Error("fixture storage failure");
  } });
  ledger.begin(key, packet(history));
  writable = false;
  assert.throws(() => ledger.settle(key, outcome()), { code: "MODEL_OPERATION_STATE_PERSISTENCE_FAILED" });
  assert.equal(ledger.get(key).requiresReconciliation, true);
  assert.throws(() => ledger.begin(key, packet([...history, retainedReasoning, retainedMessage()])), blocked);
});

test("earlier snapshots and executable tool protection keep their own admission rules", () => {
  const ledger = createModelOperationLedger();
  ledger.begin(key, packet(history));
  const legacy = createModelOperationLedger({ state: ledger.snapshot() });
  assert.equal(legacy.canContinue(key, packet([...history, retainedMessage()])), true);
  const completedTool = { ...partial, status: "completed", arguments: "{}" };
  assert.equal(ledger.recordTool(key, completedTool), true);
  assert.throws(() => ledger.settle(key, outcome()), invalidWitness);
  assert.equal(ledger.get(key).requiresReconciliation, true);
  assert.equal(ledger.get(key).reconciliationProof.tools.length, 1);
  const toolLedger = createModelOperationLedger();
  toolLedger.begin(key, packet(history));
  toolLedger.recordTool(key, completedTool);
  const oldToolSnapshot = toolLedger.snapshot();
  const proof = oldToolSnapshot.entries[0][1].continuation;
  for (const field of ["inputHash", "inputLength", "inputComparison", "inputIsIncremental"]) delete proof[field];
  const oldTools = createModelOperationLedger({ state: oldToolSnapshot });
  assert.equal(oldTools.canContinue(key, packet([...history, completedTool,
    { type: "function_call_output", call_id: completedTool.call_id, output: "owned result" }])), true);
});

test("witness stays blocking if a reader ignores it or a stale handoff tries to replace it", () => {
  const ledger = createModelOperationLedger();
  ledger.begin(key, packet(history));
  const stale = ledger.exportThread("witness-thread");
  ledger.settle(key, outcome());
  const exact = packet([...history, retainedReasoning, retainedMessage()]);
  const oldView = ledger.snapshot();
  delete oldView.entries[0][1].clientContinuation;
  assert.throws(() => createModelOperationLedger({ state: oldView }).begin(key, exact), blocked);
  ledger.importThread("witness-thread", stale);
  assert.equal(ledger.get(key).requiresReconciliation, true);
  assert.throws(() => ledger.begin(key, exact), blocked);
});

function continuationChain() {
  const ledger = createModelOperationLedger();
  const first = packet(history);
  const second = packet([...history, retainedReasoning, retainedMessage()]);
  const third = packet([...second.input, retainedMessage("second output")]);
  ledger.begin(key, first);
  ledger.settle(key, outcome());
  const early = ledger.exportThread("witness-thread");
  ledger.begin(key, second);
  ledger.settle(key, outcome({ clientContinuationItems: [message("second output")] }));
  const late = ledger.exportThread("witness-thread");
  ledger.begin(key, third);
  ledger.settle(key, { kind: "completed" });
  return { early, late, receipt: ledger.exportThread("witness-thread"), first, second, third };
}

test("two consecutive resumptions stay usable through every order of three shards", () => {
  const { early, late, receipt, first, second, third } = continuationChain();
  for (const order of [[early, late, receipt], [late, early, receipt], [receipt, early, late],
    [receipt, late, early], [late, receipt, early], [early, receipt, late]]) {
    let merged = createModelOperationLedger();
    for (const shard of order) {
      merged.importThread("witness-thread", shard);
      merged = createModelOperationLedger({ state: merged.snapshot() });
    }
    assert.equal(merged.get(key), null);
    for (const used of [first, second, third]) assert.throws(() => merged.begin(key, used), blocked);
    merged.begin(key, packet([{ role: "user", content: "subsequent input" }]));
  }
  for (const pair of [[early, late], [late, early]]) {
    const ledger = createModelOperationLedger({ state: pair[0] });
    ledger.importThread("witness-thread", pair[1]);
    assert.throws(() => ledger.begin(key, second), blocked);
    ledger.begin(key, third);
  }
});

test("consumption of one branch cannot clear unrelated protection for the same input", () => {
  const { early, late, receipt } = continuationChain();
  const other = createModelOperationLedger();
  other.begin(key, packet(history));
  other.settle(key, outcome({ clientContinuationItems: [message("different output")] }));
  const protectedState = structuredClone(early);
  protectedState.entries[0][1].requiresReconciliation = true;
  delete protectedState.entries[0][1].clientContinuation;
  for (const alternate of [protectedState, other.exportThread("witness-thread")]) {
    for (const target of [late, receipt]) {
      for (const pair of [[alternate, target], [target, alternate]]) {
        const ledger = createModelOperationLedger({ state: pair[0] });
        ledger.importThread("witness-thread", pair[1]);
        assert.equal(ledger.get(key)?.requiresReconciliation, true);
      }
    }
  }
});

function shardPair() {
  const strong = createModelOperationLedger();
  const weak = createModelOperationLedger();
  const exact = packet([...history, retainedReasoning, retainedMessage()]);
  for (const ledger of [strong, weak]) {
    for (const name of ["once", "protected", "tools", "unrelated", "spent", "legacy"]) {
      ledger.begin(key + name, packet(history));
    }
    ledger.recordTool(key + "tools", { ...partial, status: "completed", arguments: "{}" });
    for (const name of ["unrelated", "spent"]) ledger.settle(key + name, outcome());
  }
  strong.recordTool(key + "tools", { ...partial, status: "completed", arguments: "{}", call_id: "second", id: "second-item" });
  strong.settle(key + "once", outcome());
  strong.settle(key + "protected", { kind: "failed", requiresReconciliation: true });
  strong.settle(key + "legacy", outcome());
  for (const name of ["spent", "legacy"]) {
    strong.begin(key + name, exact);
    strong.settle(key + name, { kind: "completed" });
  }
  return [strong.snapshot(), weak.snapshot()];
}

function verifyMerged(state) {
  const ledger = createModelOperationLedger({ state });
  const exact = packet([...history, retainedReasoning, retainedMessage()]);
  for (const name of ["once", "protected", "tools", "spent", "legacy"]) {
    assert.throws(() => ledger.begin(key + name, exact), blocked, name);
  }
  assert.equal(ledger.get(key + "protected").requiresReconciliation, true);
  assert.equal(ledger.get(key + "tools").reconciliationProof.tools.length, 2);
  assert.equal(ledger.get(key + "spent"), null);
  ledger.begin(key + "spent", packet([...exact.input, { role: "user", content: "new work" }]));
  ledger.begin(key + "unrelated", exact);
}

for (const reversed of [true, false]) test("cold start, crash recovery and thread import preserve stronger evidence, reverse=" + reversed, context => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "continuation-shards-")));
  context.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const binding = { stateRoot: root, ownerId: "recovery-test", nativeSourceId: "source-test" };
  const original = acquireInnerColdStart({ ...binding, sessionId: randomUUID() });
  const shards = shardPair();
  if (reversed) shards.reverse();
  const ledgerFile = "codex-model-operation-state.json";
  try {
    for (const [index, shard] of shards.entries()) {
      const workerId = original.status.sessionId + "-worker-" + (index + 1);
      const directory = path.join(root, workerId);
      original.seed(directory, workerId);
      const marker = path.join(directory, ".inner-worker-owner.json");
      fs.writeFileSync(marker, JSON.stringify({ ...JSON.parse(fs.readFileSync(marker, "utf8")),
        phase: "started", pid: 2000000000 + index }));
      fs.writeFileSync(path.join(directory, ledgerFile), JSON.stringify(shard));
    }
  } finally { original.release(); }
  const next = acquireInnerColdStart({ ...binding, sessionId: randomUUID() });
  try {
    const workerId = next.status.sessionId + "-worker-1";
    const directory = path.join(root, workerId);
    next.seed(directory, workerId);
    const file = path.join(directory, ledgerFile);
    verifyMerged(JSON.parse(fs.readFileSync(file, "utf8")));
    fs.writeFileSync(file, JSON.stringify(shards[0]));
    seedFailedWorkerRecovery(directory, { operationState: shards[1], recoveryState: { schemaVersion: 1,
      capturedAt: Date.now(), policyKey: "test", state: { attempts: [], emptyIdleTurns: [], businessProgress: [], waitTerminals: [] } } });
    verifyMerged(JSON.parse(fs.readFileSync(file, "utf8")));
    const ledger = createModelOperationLedger({ state: shards[0] });
    ledger.importThread("witness-thread", createModelOperationLedger({ state: shards[1] }).exportThread("witness-thread"));
    verifyMerged(ledger.snapshot());
  } finally { next.release(); }
});
