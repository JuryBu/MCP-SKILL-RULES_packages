import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import test from "node:test";
import { bindRetryHistory, completedRetryHistory, createModelOperationLedger } from "../src/model-operation-ledger.mjs";
import { createSourceInputProof } from "../src/source-input-proof.mjs";
import { inspectJsonBodySource } from "../src/source-json-inspection.mjs";

const key = ["fixture-thread", "fixture-turn", "turn"].join("\u0000");
const packet = input => ({ model: "fixture-model", store: false, input });
const start = { type: "message", role: "user", content: "fixture history" };
const call = number => ({ type: "custom_tool_call", id: "tool-" + number, call_id: "call-" + number,
  name: "local_fixture", status: "completed", input: "fixture value " + number });
const result = number => ({ type: "custom_tool_call_output", id: "result-" + number, call_id: "call-" + number, output: "result " + number });
const reasoning = id => ({ type: "reasoning", id, status: "completed", summary: [], encrypted_content: "opaque-" + id });
const early = reasoning("early");
const earlierWithoutCiphertext = { type: "reasoning", id: "summary", status: "completed", summary: [] };
const late = reasoning("late");
const accepted = reasoning("accepted");
const reminder = { type: "message", role: "developer", content: [
  { type: "input_text", text: "<current_time_reminder>It is 2026-12-25 05:57:00 UTC.</current_time_reminder>" },
] };
const blocked = { code: "MODEL_OPERATION_REPLAY_BLOCKED" };
const project = ({ status, ...item }) => ({ ...item, content: null, encrypted_content: item.encrypted_content ?? null });
const replaceAt = (items, index, value) => {
  const copy = items.slice();
  copy.splice(index, 1, value);
  return copy;
};

function issue({ first = [early, earlierWithoutCiphertext], second = [late], normal = accepted } = {}) {
  const prefix = [start, normal, call(1), result(1)];
  bindRetryHistory(prefix, completedRetryHistory([start], first, [normal, call(1)]));
  const full = [...prefix, call(2), result(2)];
  bindRetryHistory(full, completedRetryHistory(prefix, second, [call(2)]));
  const ledger = createModelOperationLedger();
  ledger.begin(key, { ...packet([result(2)]), previous_response_id: "resp-two" });
  assert.equal(ledger.recordTool(key, call(3)), true);
  ledger.settle(key, {
    kind: "failed", requiresReconciliation: true, deliveredExecutableToolDone: true,
    policy: { category: "acceptance_unknown", acceptance: "accepted", retryable: false, reasonCode: "WS_CONNECTION_CLOSED" },
    toolHandoff: { items: [call(3)], responseId: "resp-three", fullInput: full },
  });
  const state = ledger.snapshot();
  assert.doesNotMatch(JSON.stringify(state), /opaque-|fixture value|fixture history/u);
  const base = [...full, call(3), result(3)];
  const client = [start, ...first.map(project), project(normal), call(1), result(1), ...second.map(project),
    call(2), result(2), call(3), result(3)];
  return { state, base, client };
}

async function receive(ledger, input, streamed, expected) {
  const payload = packet(input);
  let document;
  try {
    let incoming = payload;
    if (streamed) {
      const bytes = Buffer.from(JSON.stringify(payload));
      ({ document } = await inspectJsonBodySource({ bytes: bytes.length, open: () => Readable.from([bytes]),
        readRangeSync: (start, end) => bytes.subarray(start, end) }));
      const proof = await createSourceInputProof({ model: payload.model, records: options => document.inputRecords(options) });
      incoming = proof.register({ ...payload, input: {} });
    }
    await ledger.prepareSource(key, incoming);
    if (expected) return ledger.begin(key, incoming);
    else assert.throws(() => ledger.begin(key, incoming), blocked);
  } finally {
    await document?.release();
  }
}

for (const streamed of [false, true]) {
  test("preserve only exact retry items in their original positions, streamed=" + streamed, async () => {
    const { state, client } = issue();
    const restored = createModelOperationLedger({ state });
    const changed = (offset, values) => replaceAt(client, offset, { ...client.at(offset), ...values });
    for (const invalid of [
      changed(1, { id: late.id }), changed(1, { encrypted_content: "different" }), changed(1, { type: "message" }),
      replaceAt(replaceAt(client, 1, client[6]), 6, client[1]), [start, ...client.slice(2)], [start, client[1], ...client.slice(1)],
      changed(5, { output: "changed previous result" }), changed(-2, { input: "wrong call" }),
      client.slice(0, -1), changed(-1, { call_id: "wrong" }), [...client, result(3)], [...client, reminder, reminder],
    ]) await receive(restored, invalid, streamed, false);
    await receive(restored, [...client, reminder], streamed, true);
    assert.throws(() => restored.recordTool(key, call(3)), { code: "MODEL_TOOL_REPLAY_BLOCKED" });
  });

  test("the two history shapes share a single claim across disconnects, streamed=" + streamed, async () => {
    const { state, base, client } = issue();
    for (const [first, other] of [[base, client], [client, base]]) {
      for (const end of ["submitted", "unknown", "completed", "unsent", "later-unsent"]) {
        const ledger = createModelOperationLedger({ state });
        const claim = await receive(ledger, first, streamed, true);
        await receive(ledger, other, !streamed, false);
        if (end === "later-unsent") claim.noteGenerationStarted();
        if (end === "unsent" || end === "later-unsent") ledger.settle(key, { kind: "failed", policy: { acceptance: "not_sent" } });
        if (end === "unknown") ledger.settle(key, { kind: "failed", requiresReconciliation: true, policy: { acceptance: "unknown" } });
        if (end === "completed") ledger.settle(key, { kind: "completed" });
        const restored = createModelOperationLedger({ state: ledger.snapshot() });
        if (end === "later-unsent") assert.equal(restored.snapshot().entries[0][1].requiresReconciliation, true);
        await receive(restored, [...other, reminder], !streamed, end === "unsent");
        await receive(restored, first, streamed, false);
      }
    }
  });

  test("normal summary-only history projects null without changing ordinary fields, streamed=" + streamed, async () => {
    const { status, ...withoutStatus } = earlierWithoutCiphertext;
    for (const normal of [earlierWithoutCiphertext, withoutStatus]) {
      const { state, client } = issue({ normal, first: [], second: [] });
      const ledger = createModelOperationLedger({ state });
      await receive(ledger, replaceAt(client, 1, { ...client[1], encrypted_content: "" }), streamed, false);
      await receive(ledger, client, streamed, true);
    }
  });
}

test("unfinished, unknown and duplicate reasoning cannot grant extra history", async () => {
  assert.equal(completedRetryHistory([start], [{ ...early, status: "in_progress" }], [accepted]), null);
  assert.equal(completedRetryHistory([start], [{ ...early, extra: true }], [accepted]), null);
  assert.equal(completedRetryHistory([start], [call(1)], [accepted]), null);
  assert.equal(completedRetryHistory([start], [early], [early])[0].repeatedAt, 1);
  assert.equal(completedRetryHistory([start], [early], [{ ...early, encrypted_content: "conflict" }]), null);
  const { state } = issue();
  const published = state.entries[0][1].clientContinuation.published;
  for (const bad of [{ inputLength: -1 }, { inputLength: 1025 + published.inputLength }, { inputHash: "invalid" }]) {
    const modified = structuredClone(state);
    Object.assign(modified.entries[0][1].clientContinuation.published, bad);
    assert.throws(() => createModelOperationLedger({ state: modified }), /INVALID_MODEL_OPERATION_STATE/u);
  }
});

test("reasoning repeated in the terminal output keeps the earlier delivery order", async () => {
  const { state, client } = issue({ first: [early, late, accepted], second: [], normal: early });
  const ledger = createModelOperationLedger({ state });
  await receive(ledger, client, false, false);
  const expected = [start, project(early), project(late), project(accepted), ...client.slice(5)];
  await receive(ledger, expected, false, true);
});

test("another verified prefix does not spend the last legacy ledger slot", async () => {
  const { state, client } = issue();
  const record = state.entries[0][1];
  const hash = value => createHash("sha256").update(value).digest("hex");
  record.spentInputs = [hash("client-tool-handoff:v1"), ...Array.from({ length: 121 }, (_, index) => hash("prior-" + index))];
  const ledger = createModelOperationLedger({ state });
  await receive(ledger, client, false, true);
  ledger.settle(key, { kind: "completed" });
  const saved = ledger.snapshot().entries[0][1];
  assert.equal(saved.spentInputs.length, 128);
  assert.ok(record.spentInputs.every(value => saved.spentInputs.includes(value)));
  const restored = createModelOperationLedger({ state: ledger.snapshot() });
  await receive(restored, client, false, false);
  await receive(restored, [...client, reminder], false, false);
});
