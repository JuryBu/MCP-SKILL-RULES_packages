import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createCodexCommunicationAttachment } from "../src/codex-communication-attachment.mjs";
import { CodexAppServerProxy } from "../src/codex-app-server-proxy.mjs";

const THREAD_A = "a1111111-2222-4333-8444-555555555555";
const THREAD_B = "b2222222-3333-4444-8555-666666666666";
const TURN_ID = "c3333333-4444-4555-8666-777777777777";
const INSTANCE_ID = "native-summary-fixture";
const MANIFEST_SHA = "11".repeat(32);
const READ_TOKEN = "native-summary-fixture-read-token-0123456789";
const RECEIVE_TOKEN = "native-summary-fixture-receive-token-0123456789";
const SNAPSHOT = "/v1/threads/snapshot";
const LIST = "/v1/threads/list";
const VIEW_HEADER = "X-Codex-Snapshot-View";
const NATIVE_VIEW = [VIEW_HEADER, "native_summary"];
const ACCOUNT_SCOPE = { list: true, list_scope: "current_account", snapshot_scope: "current_account", thread_ids: [] };
const LEGACY_SCOPE = { list: true, list_scope: "allowed_threads", thread_ids: [THREAD_A] };
const SNAPSHOT_INPUT = { thread_id: THREAD_A, last_rounds: 1 };
const STARTED_AT = 1_790_000_000;
const COMPLETED_AT = STARTED_AT + 20;
const OPENING = {
  id: "fixture-opening",
  clientId: "d4444444-5555-4666-8777-888888888888",
  type: "userMessage",
  content: [{ type: "text", text: "合成开场内容：native-summary-opening" }],
  startedAtMs: STARTED_AT * 1000,
  completedAtMs: STARTED_AT * 1000 + 100,
};
const ANSWER = {
  id: "fixture-final",
  type: "agentMessage",
  phase: "final_answer",
  text: "合成最终答复：native-summary-final",
  startedAtMs: COMPLETED_AT * 1000 - 100,
  completedAtMs: COMPLETED_AT * 1000,
};
const TURN = { id: TURN_ID, rootTurnId: TURN_ID, threadId: THREAD_A, status: "completed", error: null,
  startedAt: STARTED_AT, completedAt: COMPLETED_AT };
const ROW_A = { id: THREAD_A, name: "Synthetic current account thread", updatedAt: COMPLETED_AT,
  status: { type: "idle" }, source: "vscode", ephemeral: false,
  attachedToThreadId: null, forkedFromId: null, parentThreadId: null };
const ROW_B = { ...ROW_A, id: THREAD_B, name: "Synthetic other account thread" };

function post(endpoint, route, input, view = [], token = READ_TOKEN) {
  return new Promise((resolve, reject) => {
    const body = Buffer.from(JSON.stringify(input));
    const url = new URL(route, endpoint);
    const request = http.request(url, {
      method: "POST",
      agent: false,
      signal: AbortSignal.timeout(8000),
      headers: ["Host", url.host, "Authorization", `Bearer ${token}`, "Content-Type", "application/json",
        "Content-Length", String(body.length), "Connection", "close", ...view],
    }, response => {
      const chunks = [];
      response.on("data", chunk => chunks.push(chunk));
      response.once("error", reject);
      response.once("end", () => {
        const raw = Buffer.concat(chunks).toString("utf8");
        try { resolve({ status: response.statusCode, body: JSON.parse(raw), raw }); }
        catch (error) { reject(new Error(`Expected JSON from ${route}, got HTTP ${response.statusCode}`, { cause: error })); }
      });
    });
    request.once("error", reject);
    request.end(body);
  });
}

function makeFixture(context, scope = ACCOUNT_SCOPE) {
  const calls = [];
  const state = { accountRows: [ROW_A], opening: OPENING, summaryOpening: OPENING, answer: ANSWER,
    journalRevision: "fixture-journal-revision", unregistered: true, switchAfterItems: false, recheck: reply => reply };
  const client = { upstream: { kind: "synthetic" }, metadataUpstreamGeneration: 1, metadataDownstreamGeneration: 1 };
  let checkedFirst = false;
  const proxy = {
    closed: false,
    writerEpoch: "fixture-writer-epoch",
    liveCodeRuntime: { status: () => ({ instanceId: INSTANCE_ID, busy: false, failed: false, selected: { manifestSha256: MANIFEST_SHA } }) },
    journal: { readVisibilityRevision: () => state.journalRevision },
    displayPolicy: {
      readUnregisteredNativeInput(threadId, item) {
        return state.unregistered && threadId === THREAD_A && item.id === OPENING.id;
      },
    },
    subscribeThread() {},
    _liveReadyClients: () => [client],
    _liveMaintenanceStatus: () => ({ active: false }),
    async _liveInjectRequest(selected, method, params, options) {
      calls.push({ method, params, mutating: options?.mutating });
      assert.equal(selected, client);
      if (method === "thread/list") {
        if (state.readError) throw Object.assign(new Error("private-native-failure"), { code: state.readError });
        state.onList?.();
        const ids = params.includedThreadIds;
        const rows = ids ? state.accountRows.filter(row => ids.includes(row.id)) : state.accountRows;
        return { data: rows.slice(0, params.limit), nextCursor: null };
      }
      if (method === "thread/turns/list") {
        const isSummary = params.itemsView === "summary";
        const reply = { threadId: THREAD_A, itemsRevision: "fixture-history-revision", nextCursor: null,
          data: [{ ...TURN, itemsView: params.itemsView, items: isSummary ? [state.summaryOpening, state.answer] : [] }] };
        if (!checkedFirst) return reply;
        checkedFirst = false;
        return state.recheck(reply);
      }
      if (method === "thread/items/list" && params.sortDirection === "asc") {
        checkedFirst = true;
        if (state.switchAfterItems) state.accountRows = [ROW_B];
        return { threadId: THREAD_A, nextCursor: "fixture-next-item", data: [
          { threadId: THREAD_A, turnId: TURN_ID, item: structuredClone(state.opening) },
        ] };
      }
      throw new Error(`Unexpected fixture RPC: ${method}`);
    },
  };
  const attachment = createCodexCommunicationAttachment(proxy);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-native-summary-test-"));
  const configPath = path.join(dir, "control.json");
  const receiveTokenFile = path.join(dir, "receive-token.txt");
  const readTokenFile = path.join(dir, "read-token.txt");
  const ledgerPath = path.join(dir, "ledger.json");
  context.after(async () => {
    const closed = await attachment.close();
    assert.equal(closed.enabled, false);
    assert.equal(closed.endpoint, null);
    for (const file of [configPath, receiveTokenFile, readTokenFile, ledgerPath]) fs.rmSync(file, { force: true });
    fs.rmdirSync(dir);
  });
  fs.writeFileSync(receiveTokenFile, RECEIVE_TOKEN, { mode: 0o600 });
  fs.writeFileSync(readTokenFile, READ_TOKEN, { mode: 0o600 });
  const config = JSON.stringify({
    host: "127.0.0.1", port: 0, token_file: receiveTokenFile, ledger_path: ledgerPath,
    principal_id: "fixture-native-summary-principal",
    allowed_origins: [{ host: "codex", conversation_id: "fixture-origin" }],
    allowed_targets: [{ conversation_id: THREAD_A, binding_generation: 1 }],
    thread_read: { token_file: readTokenFile, ...scope },
  });
  fs.writeFileSync(configPath, config);
  const configurationSha = createHash("sha256").update(config).digest("hex");
  const attachInput = {
    config_path: configPath, expected_instance_id: INSTANCE_ID, expected_manifest_sha256: MANIFEST_SHA,
    expected_configuration_sha256: configurationSha,
  };
  return {
    attachment, attachInput, calls, state, ledgerPath, proxy, client,
    async start() {
      const attached = await attachment.attach(attachInput);
      assert.equal(attached.enabled, true);
      assert.deepEqual(attached.binding, { instance_id: INSTANCE_ID, manifest_sha256: MANIFEST_SHA, configuration_sha256: configurationSha });
      if (scope.snapshot_scope) assert.equal(typeof attachment.threadReadObservation().revision, "function");
      else assert.equal(attachment.threadReadObservation(), null);
      return attached.endpoint;
    },
  };
}

function assertExactListCall(call, threadId) {
  assert.equal(call.method, "thread/list");
  assert.equal(call.mutating, false);
  assert.equal(call.params.limit, 1);
  assert.deepEqual(call.params.includedThreadIds, [threadId]);
  assert.equal(call.params.currentAccountOnly, true);
  assert.equal(call.params.useStateDbOnly, true);
}

function assertNoBody(response) {
  const serialized = JSON.stringify(response.body);
  assert.equal(serialized.includes("native-summary-opening"), false, "opening text must not escape");
  assert.equal(serialized.includes("native-summary-final"), false, "final answer must not escape");
  for (const turn of response.body.turns ?? []) {
    assert.equal(turn.body_visibility, "unavailable");
    assert.deepEqual(turn.messages, []);
  }
}

function assertReadError(response, expectedStatus) {
  assert.equal(response.status, expectedStatus, response.raw);
  assert.equal(typeof response.body.error?.code, "string");
  assertNoBody(response);
}

function assertSummaryReads(calls) {
  assert.deepEqual(calls.map(({ method }) => method), [
    "thread/list", "thread/turns/list", "thread/items/list", "thread/turns/list", "thread/list",
  ]);
  assert.ok(calls.every(({ mutating }) => mutating === false));
  assertExactListCall(calls[0], THREAD_A);
  assertExactListCall(calls[4], THREAD_A);
  assert.equal(calls[1].params.itemsView, "summary");
  assert.equal(calls[3].params.itemsView, "summary");
  for (const { params } of calls.slice(1, 4)) assert.equal(params.threadId, THREAD_A);
  assert.equal(calls[2].params.turnId, TURN_ID);
  assert.equal(calls[2].params.sortDirection, "asc");
  assert.equal(calls[2].params.limit, 1);
}

test("explicit native summary returns only the witnessed opening and final answer after rechecking the turn and account", async context => {
  const fixture = makeFixture(context);
  const endpoint = await fixture.start();
  const response = await post(endpoint, SNAPSHOT, SNAPSHOT_INPUT, NATIVE_VIEW);
  assert.equal(response.status, 200, response.raw);
  assert.equal(response.body.thread_id, THREAD_A);
  assert.equal(response.body.turns.length, 1);
  const [turn] = response.body.turns;
  assert.equal(turn.turn_id, TURN_ID);
  assert.equal(turn.status, "completed");
  assert.equal(turn.started_at, STARTED_AT);
  assert.equal(turn.completed_at, COMPLETED_AT);
  assert.equal(turn.body_visibility, "native_summary");
  assert.deepEqual(turn.messages.map(({ role, text }) => ({ role, text })), [
    { role: "user", text: OPENING.content[0].text }, { role: "assistant", text: ANSWER.text },
  ]);
  assert.equal(response.body.coverage.partial, true);
  assert.ok(response.body.coverage.reasons.includes("native_display_summary"));
  assertSummaryReads(fixture.calls);
});

test("status-only snapshot omits bodies; duplicate, incorrect, or unauthorized view headers never reach native reads", async context => {
  const fixture = makeFixture(context);
  const endpoint = await fixture.start();
  const status = await post(endpoint, SNAPSHOT, SNAPSHOT_INPUT);
  assert.equal(status.status, 200, status.raw);
  assert.deepEqual(status.body.turns.map(({ turn_id, status }) => [turn_id, status]), [[TURN_ID, "completed"]]);
  assertNoBody(status);
  assert.deepEqual(fixture.calls.map(({ method, params }) => [method, params.itemsView]), [
    ["thread/list", undefined], ["thread/turns/list", "notLoaded"], ["thread/list", undefined],
  ]);
  fixture.calls.length = 0;
  assertReadError(await post(endpoint, SNAPSHOT, SNAPSHOT_INPUT, [VIEW_HEADER, "unknown"]), 400);
  assertReadError(await post(endpoint, SNAPSHOT, SNAPSHOT_INPUT, [...NATIVE_VIEW, VIEW_HEADER.toLowerCase(), "native_summary"]), 400);
  assertReadError(await post(endpoint, SNAPSHOT, SNAPSHOT_INPUT, NATIVE_VIEW, RECEIVE_TOKEN), 401);
  assertReadError(await post(endpoint, LIST, { limit: 1, thread_id: THREAD_A }, NATIVE_VIEW), 400);
  assert.deepEqual(fixture.calls, []);
});

test("exact current-account list lookup uses a targeted state-DB query and reveals no unrelated rows", async context => {
  const fixture = makeFixture(context, { ...LEGACY_SCOPE, list_scope: "current_account", thread_ids: [] });
  const endpoint = await fixture.start();
  const present = await post(endpoint, LIST, { limit: 1, thread_id: THREAD_A });
  assert.equal(present.status, 200, present.raw);
  assert.deepEqual(present.body.threads.map(({ thread_id, title }) => [thread_id, title]), [[THREAD_A, ROW_A.name]]);
  const absent = await post(endpoint, LIST, { limit: 1, thread_id: THREAD_B });
  assert.ok(absent.status === 200 || absent.status === 403, absent.raw);
  if (absent.status === 200) assert.deepEqual(absent.body.threads, []);
  else assertReadError(absent, 403);
  assert.equal(absent.raw.includes(ROW_A.name), false);
  assert.equal(absent.raw.includes(THREAD_A), false);
  assertReadError(await post(endpoint, LIST, { limit: 1, thread_id: THREAD_A.toUpperCase() }), 400);
  assert.equal(fixture.calls.length, 2);
  assertExactListCall(fixture.calls[0], THREAD_A);
  assertExactListCall(fixture.calls[1], THREAD_B);
});

test("native summary policy requires the full attachment binding", async context => {
  const fixture = makeFixture(context);
  const { config_path: configPath } = fixture.attachInput;
  await assert.rejects(() => fixture.attachment.attach({ config_path: configPath }));
  for (const field of ["expected_instance_id", "expected_manifest_sha256", "expected_configuration_sha256"]) {
    const incomplete = { ...fixture.attachInput };
    delete incomplete[field];
    await assert.rejects(() => fixture.attachment.attach(incomplete));
  }
  assert.equal(fixture.attachment.status().enabled, false);
  assert.deepEqual(fixture.calls, []);
  await fixture.start();
});

test("legacy allowlist denies outside snapshots before native RPC and the opt-in header cannot expand legacy access", async context => {
  const fixture = makeFixture(context, LEGACY_SCOPE);
  const endpoint = await fixture.start();
  const outside = { ...SNAPSHOT_INPUT, thread_id: THREAD_B };
  assertReadError(await post(endpoint, SNAPSHOT, outside), 403);
  assertReadError(await post(endpoint, SNAPSHOT, outside, NATIVE_VIEW), 403);
  assert.deepEqual(fixture.calls, []);
  const legacy = await post(endpoint, SNAPSHOT, SNAPSHOT_INPUT);
  assert.equal(legacy.status, 200, legacy.raw);
  assert.equal(legacy.body.turns.length, 1);
  assertNoBody(legacy);
  assert.deepEqual(fixture.calls.map(({ method, params }) => [method, params.itemsView]), [["thread/turns/list", "notLoaded"]]);
  fixture.calls.length = 0;
  const withHeader = await post(endpoint, SNAPSHOT, SNAPSHOT_INPUT, NATIVE_VIEW);
  assert.equal(withHeader.status, 200);
  assertNoBody(withHeader);
  assert.deepEqual(fixture.calls.map(({ method, params }) => [method, params.itemsView]), [["thread/turns/list", "notLoaded"]]);
});

test("an account switch after the opening is checked invalidates the response without disclosing either account", async context => {
  const fixture = makeFixture(context);
  fixture.state.switchAfterItems = true;
  const endpoint = await fixture.start();
  const response = await post(endpoint, SNAPSHOT, SNAPSHOT_INPUT, NATIVE_VIEW);
  assertReadError(response, 403);
  for (const row of [ROW_A, ROW_B]) {
    assert.equal(response.raw.includes(row.id), false);
    assert.equal(response.raw.includes(row.name), false);
  }
  assertSummaryReads(fixture.calls);
});

test("an ascending first-item response with different opening text cannot validate the summary", async context => {
  const fixture = makeFixture(context);
  const otherText = "synthetic-mismatched-opening";
  fixture.state.opening = { ...OPENING, content: [{ type: "text", text: otherText }] };
  const endpoint = await fixture.start();
  const response = await post(endpoint, SNAPSHOT, SNAPSHOT_INPUT, NATIVE_VIEW);
  assert.equal(response.status, 200, response.raw);
  assert.equal(response.body.turns.length, 1);
  assert.equal(response.body.coverage.partial, true);
  assertNoBody(response);
  assert.equal(response.raw.includes(otherText), false);
  const itemCalls = fixture.calls.filter(({ method }) => method === "thread/items/list");
  assert.equal(itemCalls.length, 1);
  assert.equal(itemCalls[0].params.sortDirection, "asc");
});

test("a changed final metadata read suppresses the previously fetched summary", async context => {
  const fixture = makeFixture(context);
  const endpoint = await fixture.start();
  const changes = [
    ["revision", reply => ({ ...reply, itemsRevision: "other-revision" })],
    ["row count", reply => ({ ...reply, data: [] })],
    ["turn id", reply => ({ ...reply, data: [{ ...reply.data[0], id: "other-turn" }] })],
    ["status", reply => ({ ...reply, data: [{ ...reply.data[0], status: "interrupted" }] })],
    ["completion time", reply => ({ ...reply, data: [{ ...reply.data[0], completedAt: COMPLETED_AT + 1 }] })],
    ["answer", reply => ({ ...reply, data: [{ ...reply.data[0], items: [OPENING, { ...ANSWER, text: "different" }] }] })],
  ];
  for (const [field, change] of changes) {
    fixture.state.recheck = change;
    fixture.calls.length = 0;
    const response = await post(endpoint, SNAPSHOT, SNAPSHOT_INPUT, NATIVE_VIEW);
    assert.equal(response.body.error?.code, "native_history_changed", field);
    assertReadError(response, 503);
    assert.equal(fixture.calls.filter(({ method, params }) => method === "thread/turns/list" && params.itemsView === "summary").length, 2, field);
  }
});

const digest = value => createHash("sha256").update(value).digest("hex");

function confirmedDelivery(method, turnId, bound = true) {
  const message = {
    delivery_id: "fixture-delivery", message_id: "fixture-message", binding_generation: 1,
    origin: { kind: "agent", host: "codex", conversation_id: "fixture-origin" },
    target: { host: "codex", conversation_id: THREAD_A }, text: "test-agent-opening",
    delivery_policy: "next_model_boundary", message_visibility: "hidden",
  };
  return { ...message, principal_id: "fixture-native-summary-principal", digest: digest(JSON.stringify(message)),
    status: "confirmed", outcome: "accepted", request_sent: true, injection_method: method, thread_id: THREAD_A,
    turn_id: turnId, attempt_count: 1, created_at: "2025-01-01T00:00:00Z", updated_at: "2025-01-01T00:00:00Z",
    evidence: { adapter_accepted: "observed", model_observed: "unknown", ui_observed: "unknown", processing: "unknown" },
    ...(bound ? { visibility_item_key: JSON.stringify([THREAD_A, turnId, OPENING.id]) } : {}) };
}

test("a confirmed opening is visible, an inline delivery is hidden, and neither read updates the ledger", async context => {
  for (const method of ["turn/start", "turn/steer"]) {
    const { state, ledgerPath, start } = makeFixture(context);
    const record = confirmedDelivery(method, TURN_ID);
    const ledger = JSON.stringify({ version: 1, deliveries: [record] });
    fs.writeFileSync(ledgerPath, ledger);
    const text = "【外部代理协作，来源：codex】\n\ntest-agent-opening\n\n消息 ID：fixture-message";
    state.summaryOpening = state.opening = { ...OPENING, content: [{ type: "text", text }],
      clientId: `communication-${digest(record.delivery_id)}` };
    const endpoint = await start();
    const response = await post(endpoint, SNAPSHOT, SNAPSHOT_INPUT, NATIVE_VIEW);
    assert.equal(response.status, 200);
    if (method === "turn/start") assert.equal(response.body.turns[0].messages[0].text, text);
    else {
      assertNoBody(response);
      assert.ok(!response.raw.includes("test-agent-opening"));
    }
    state.summaryOpening = state.opening = { ...state.opening, content: [{ type: "text", text: text + " altered" }] };
    assertNoBody(await post(endpoint, SNAPSHOT, SNAPSHOT_INPUT, NATIVE_VIEW));
    assert.equal(fs.readFileSync(ledgerPath, "utf8"), ledger);
  }
});

test("an unbound hidden insertion suppresses its own turn or an unknown turn, not a different identified turn", async context => {
  for (const turnId of [TURN_ID, null, THREAD_B]) {
    const { ledgerPath, start } = makeFixture(context);
    fs.writeFileSync(ledgerPath, JSON.stringify({ version: 1, deliveries: [confirmedDelivery("turn/steer", turnId, false)] }));
    const response = await post(await start(), SNAPSHOT, SNAPSHOT_INPUT, NATIVE_VIEW);
    assert.equal(response.status, 200);
    if (turnId === THREAD_B) assert.equal(response.body.turns[0].messages[0].text, OPENING.content[0].text);
    else assertNoBody(response);
  }
});

test("reminder suppression, missing evidence and revocation before response never reveal the turn", async context => {
  const { state, start, proxy } = makeFixture(context);
  const endpoint = await start();
  state.unregistered = false;
  assertNoBody(await post(endpoint, SNAPSHOT, SNAPSHOT_INPUT, NATIVE_VIEW));
  state.unregistered = true;
  state.journalRevision = null;
  assertNoBody(await post(endpoint, SNAPSHOT, SNAPSHOT_INPUT, NATIVE_VIEW));
  state.journalRevision = "before";
  state.recheck = reply => { state.journalRevision = "after"; return reply; };
  assertNoBody(await post(endpoint, SNAPSHOT, SNAPSHOT_INPUT, NATIVE_VIEW));
  proxy.writerEpoch = "other-writer";
  assertReadError(await post(endpoint, SNAPSHOT, SNAPSHOT_INPUT, NATIVE_VIEW), 403);
});

test("summary previews omit proxy notices, moderated or ambiguous answers, and respect the UTF-8 ceiling", async context => {
  const { state, start } = makeFixture(context);
  const endpoint = await start();
  for (const change of [{ id: "msg_proxy_root_" + "b1".repeat(16) }, { phase: null }, { phase: "commentary" },
    { moderation: { moderated: true } }]) {
    state.answer = { ...ANSWER, ...change };
    const result = await post(endpoint, SNAPSHOT, SNAPSHOT_INPUT, NATIVE_VIEW);
    assert.equal(result.status, 200);
    assert.deepEqual(result.body.turns[0].messages.map(message => message.role), ["user"]);
    assert.ok(!result.raw.includes(ANSWER.text));
  }
  state.answer = { ...ANSWER, text: "音".repeat(3000) };
  const result = await post(endpoint, SNAPSHOT, SNAPSHOT_INPUT, NATIVE_VIEW);
  const final = result.body.turns[0].messages[1];
  assert.equal(final.truncated, true);
  assert.equal(final.original_bytes, 9000);
  assert.equal(final.text, "音".repeat(2730));
  assert.ok(result.body.coverage.reasons.includes("text_limited"));
});

test("long summaries keep the newest complete previews within the shared response budget", async context => {
  const { proxy, start } = makeFixture(context);
  const endpoint = await start();
  const turns = Array.from({ length: 5 }, (_, index) => {
    const id = "turn-" + (5 - index);
    const opening = { ...OPENING, id: "opening-" + id, content: [{ type: "text", text: "问".repeat(3000) }] };
    const answer = { ...ANSWER, id: "answer-" + id, text: "🟡".repeat(2049) };
    return { ...TURN, id, rootTurnId: id, itemsView: "summary", items: [opening, answer] };
  });
  const inject = proxy._liveInjectRequest.bind(proxy);
  proxy.displayPolicy.readUnregisteredNativeInput = (threadId, item) =>
    threadId === THREAD_A && turns.some(turn => item.id === turn.items[0].id);
  proxy._liveInjectRequest = async (client, method, params, options) => {
    if (method === "thread/turns/list") return { itemsRevision: "long", data: structuredClone(turns), nextCursor: null };
    if (method === "thread/items/list") {
      const turn = turns.find(entry => entry.id === params.turnId);
      return { data: [{ threadId: THREAD_A, turnId: turn.id, item: turn.items[0] }], nextCursor: "next" };
    }
    return inject(client, method, params, options);
  };
  const result = await post(endpoint, SNAPSHOT, { thread_id: THREAD_A, last_rounds: 5 }, NATIVE_VIEW);
  assert.equal(result.status, 200);
  assert.ok(Buffer.byteLength(result.raw) <= 64 * 1024);
  assert.ok(result.body.coverage.reasons.includes("result_limited"));
  assert.deepEqual(result.body.turns.map(turn => [turn.turn_id, turn.messages.length]),
    [["turn-1", 0], ["turn-2", 0], ["turn-3", 2], ["turn-4", 2], ["turn-5", 2]]);
  const newest = result.body.turns.at(-1).messages;
  assert.equal(newest[0].text, "问".repeat(2730));
  assert.equal(newest[1].text, "🟡".repeat(2048));
  assert.equal(newest[1].original_bytes, 8196);
  assert.equal(newest[1].truncated, true);
  assert.equal((await post(endpoint, LIST, { limit: 1, thread_id: THREAD_A })).status, 200);
});

test("a native read deadline is never returned as an empty successful directory", async context => {
  const { state, start } = makeFixture(context);
  const endpoint = await start();
  state.readError = "APP_SERVER_TIMEOUT";
  for (const args of [{ limit: 20 }, { limit: 1, thread_id: THREAD_A }]) {
    const response = await post(endpoint, LIST, args);
    assertReadError(response, 504);
    assert.equal(response.body.error.code, "read_deadline");
    assert.ok(!response.raw.includes("private-native-failure"));
  }
});

test("a second ready client does not disable directory reads or direct status checks", async context => {
  const { proxy, client, start } = makeFixture(context);
  const endpoint = await start();
  proxy._liveReadyClients = () => [client, { upstream: {} }];
  for (const args of [{ limit: 20 }, { limit: 1, thread_id: THREAD_A }]) {
    const response = await post(endpoint, LIST, args);
    assert.equal(response.status, 200);
    assert.equal(response.body.threads[0].thread_id, THREAD_A);
  }
  assertReadError(await post(endpoint, SNAPSHOT, SNAPSHOT_INPUT, NATIVE_VIEW), 503);
});

test("a pre-existing proxy gains the same account monitor before and after mounting the read attachment", async context => {
  const { proxy, client, attachment, start } = makeFixture(context);
  Object.setPrototypeOf(proxy, CodexAppServerProxy.prototype);
  proxy.communicationAttachment = attachment;
  proxy._liveSendOrClose = () => true;
  client.turnObserver = { markForwarded() {} };
  const tracking = { method: "accountSession/add" };
  client.desktopRequestIds = new Map([[17, tracking]]);
  proxy._liveForwardDesktopMessage(client, client.upstream, {
    data: "{}", isBinary: false, observation: { method: tracking.method, id: 17 },
  });
  const monitor = proxy.accountReadMonitor;
  assert.ok(monitor);
  monitor.reply(client, proxy.writerEpoch, tracking, { result: { loginId: "pre-mount" } });
  client.desktopRequestIds.clear();
  const endpoint = await start();
  assert.equal(attachment.threadReadObservation(), monitor);
  assertReadError(await post(endpoint, SNAPSHOT, SNAPSHOT_INPUT, NATIVE_VIEW), 403);
  monitor.notify(client, proxy.writerEpoch, {
    method: "account/login/completed", params: { success: true, loginId: "pre-mount" },
  });
  assert.equal((await post(endpoint, SNAPSHOT, SNAPSHOT_INPUT, NATIVE_VIEW)).status, 200);
});

test("an uninitialized second desktop cannot race a single ready desktop for a snapshot", async context => {
  const { proxy, client, state, start } = makeFixture(context);
  const endpoint = await start();
  const pending = { initialized: false, desktopRequestIds: new Map([[7, { method: "account/logout" }]]) };
  proxy.clients = new Set([client, pending]);
  assertReadError(await post(endpoint, SNAPSHOT, SNAPSHOT_INPUT, NATIVE_VIEW), 503);
  assert.equal((await post(endpoint, LIST, { limit: 1, thread_id: THREAD_A })).status, 200);
  proxy.clients.delete(pending);
  state.onList = () => proxy.clients.add(pending);
  assertReadError(await post(endpoint, SNAPSHOT, SNAPSHOT_INPUT, NATIVE_VIEW), 503);
  state.onList = undefined;
  proxy.clients.delete(pending);
  assert.equal((await post(endpoint, SNAPSHOT, SNAPSHOT_INPUT, NATIVE_VIEW)).status, 200);
});

test("same-connection account changes invalidate the whole read even if membership later matches", async context => {
  const { state, client, attachment, start } = makeFixture(context);
  const endpoint = await start();
  const monitor = attachment.threadReadObservation();
  state.recheck = reply => {
    monitor.notify(client, "epoch", { method: "account/updated" });
    monitor.notify(client, "epoch", { method: "account/updated" });
    return reply;
  };
  assertReadError(await post(endpoint, SNAPSHOT, SNAPSHOT_INPUT, NATIVE_VIEW), 403);
  state.recheck = reply => reply;
  let lookups = 0;
  state.onList = () => {
    if (++lookups === 2) monitor.forwarded(client, "epoch", "account/logout");
  };
  assertReadError(await post(endpoint, SNAPSHOT, SNAPSHOT_INPUT, NATIVE_VIEW), 403);
  client.desktopRequestIds = new Map([[1, { method: "account/login/start" }]]);
  assertReadError(await post(endpoint, SNAPSHOT, SNAPSHOT_INPUT, NATIVE_VIEW), 403);
  client.desktopRequestIds.clear();
  monitor.notify(client, "epoch", { method: "account/rateLimits/updated" });
  assert.equal((await post(endpoint, SNAPSHOT, SNAPSHOT_INPUT, NATIVE_VIEW)).status, 200);
});

test("asynchronous login holds snapshot access across connections until the matching completion", async context => {
  const { attachment, start, calls } = makeFixture(context);
  const endpoint = await start();
  const monitor = attachment.threadReadObservation();
  const request = () => post(endpoint, SNAPSHOT, SNAPSHOT_INPUT, NATIVE_VIEW);
  const tracking = { method: "account/login/start" };
  const other = {};
  monitor.forwarded(other, "epoch", tracking.method, undefined, tracking);
  assertReadError(await request(), 403);
  monitor.reply(other, "epoch", tracking, { result: { type: "chatgpt", loginId: "pending" } });
  monitor.notify(other, "epoch", { method: "account/updated" });
  monitor.notify(other, "epoch", { method: "account/login/completed", params: { loginId: "unrelated", success: true } });
  assertReadError(await request(), 403);
  assert.equal(calls.length, 0);
  monitor.notify(other, "epoch", { method: "account/login/completed", params: { loginId: "pending", success: false } });
  assert.equal((await request()).status, 200);
  const gateway = { method: "account/gatewayOAuth/login" };
  monitor.forwarded(other, "epoch", gateway.method, undefined, gateway);
  monitor.reply(other, "epoch", gateway, { result: { prompt: { loginId: "device" } } });
  monitor.notify(other, "epoch", { method: "account/gatewayOAuth/changed", params: { loginId: "device", status: "started" } });
  assertReadError(await request(), 403);
  monitor.notify(other, "epoch", { method: "account/gatewayOAuth/changed", params: { loginId: "device", status: "succeeded" } });
  assert.equal((await request()).status, 200);
});

test("account sessions, abandoned starts and early completions never leave stale read locks", async context => {
  const { attachment, start } = makeFixture(context);
  const endpoint = await start();
  const monitor = attachment.threadReadObservation();
  const request = () => post(endpoint, SNAPSHOT, SNAPSHOT_INPUT, NATIVE_VIEW);
  const source = {};
  const other = {};
  const begin = (client, method) => {
    const tracking = { method };
    monitor.forwarded(client, "epoch", method, undefined, tracking);
    return tracking;
  };
  const finish = loginId => monitor.notify(other, "epoch", {
    method: "account/login/completed", params: { success: true, loginId },
  });
  begin(source, "account/login/start");
  assertReadError(await request(), 403);
  monitor.disconnected(source);
  assert.equal((await request()).status, 200);
  const switchRequest = begin(other, "accountSession/switch");
  finish("early");
  assertReadError(await request(), 403);
  monitor.reply(other, "epoch", switchRequest, { result: { login_id: "early" } });
  assert.equal((await request()).status, 200);
  const login = begin(other, "accountSession/add");
  monitor.reply(other, "epoch", login, { result: { loginId: "known" } });
  monitor.disconnected(other);
  assertReadError(await request(), 403);
  const next = {};
  for (const loginId of ["unrelated", "known"]) {
    const cancel = begin(next, "account/login/cancel");
    monitor.rememberCancel(cancel, loginId);
    monitor.reply(next, "epoch", cancel, { result: { status: "canceled" } });
    assert.equal((await request()).status, loginId === "known" ? 200 : 403);
  }
  const change = begin(next, "accountSession/switch");
  monitor.reply(next, "epoch", change, { result: { login_id: "switch" } });
  assertReadError(await request(), 403);
  finish("switch");
  assert.equal((await request()).status, 200);
});

test("gateway cancel acknowledges only the single identified flow present when sent", async context => {
  const { attachment, client, start } = makeFixture(context);
  const endpoint = await start();
  const monitor = attachment.threadReadObservation();
  const read = () => post(endpoint, SNAPSHOT, SNAPSHOT_INPUT, NATIVE_VIEW);
  function forward(method) {
    const tracking = { method };
    monitor.forwarded(client, "epoch", method, undefined, tracking);
    return tracking;
  }
  function reply(tracking, result) { monitor.reply(client, "epoch", tracking, { result }); }
  function login(loginId) { reply(forward("account/gatewayOAuth/login"), { prompt: { loginId } }); }
  function finish(loginId) {
    monitor.notify(client, "epoch", { method: "account/gatewayOAuth/changed", params: { loginId, status: "failed" } });
  }
  login("first");
  assertReadError(await read(), 403);
  reply(forward("account/gatewayOAuth/cancel"), {});
  assert.equal((await read()).status, 200);
  login("same-id");
  reply(forward("account/login/start"), { type: "chatgpt", loginId: "same-id" });
  reply(forward("account/gatewayOAuth/cancel"), {});
  assertReadError(await read(), 403);
  monitor.notify(client, "epoch", { method: "account/login/completed", params: { loginId: "same-id", success: false } });
  assert.equal((await read()).status, 200);
  login("old");
  const stale = forward("account/gatewayOAuth/cancel");
  finish("old");
  login("old");
  reply(stale, {});
  assertReadError(await read(), 403);
  login("another");
  reply(forward("account/gatewayOAuth/cancel"), {});
  finish("another");
  assertReadError(await read(), 403);
  const rejected = forward("account/gatewayOAuth/cancel");
  monitor.reply(client, "epoch", rejected, { error: { code: -1 } });
  assertReadError(await read(), 403);
  finish("old");
  assert.equal((await read()).status, 200);
});

test("server refresh replies bind to their own connection and invalidate reads even after completion", async context => {
  const { attachment, state, client, start } = makeFixture(context);
  const endpoint = await start();
  const monitor = attachment.threadReadObservation();
  const request = () => post(endpoint, SNAPSHOT, SNAPSHOT_INPUT, NATIVE_VIEW);
  const other = {};
  monitor.refreshRequested(client, 8);
  monitor.refreshReplied(other, 8);
  monitor.refreshReplied(client, "8");
  assertReadError(await request(), 403);
  monitor.refreshReplied(client, 8);
  assert.equal((await request()).status, 200);
  state.recheck = response => {
    monitor.refreshRequested(other, 9);
    monitor.refreshReplied(other, 9);
    return response;
  };
  assertReadError(await request(), 403);
  state.recheck = response => response;
  monitor.refreshRequested(other, "lost");
  monitor.disconnected(other);
  assert.equal((await request()).status, 200);
});

test("a saved opening without an item key requires an exact client identity and exact registered text", async context => {
  const { state, ledgerPath, start } = makeFixture(context);
  const delivery = confirmedDelivery("turn/start", TURN_ID, false);
  fs.writeFileSync(ledgerPath, JSON.stringify({ version: 1, deliveries: [delivery] }));
  const endpoint = await start();
  const text = "【外部代理协作，来源：codex】\n\ntest-agent-opening\n\n消息 ID：fixture-message";
  const exact = `communication-${digest(delivery.delivery_id)}`;
  for (const clientId of [null, "communication-" + "b".repeat(64), exact]) {
    state.summaryOpening = state.opening = { ...OPENING, clientId, content: [{ type: "text", text }] };
    const result = await post(endpoint, SNAPSHOT, SNAPSHOT_INPUT, NATIVE_VIEW);
    if (clientId === exact) assert.equal(result.body.turns[0].messages[0].text, text);
    else assertNoBody(result);
  }
});

test("revoking thread access during the last summary read discards the body and leaves the reader usable", async context => {
  const { state, calls, start } = makeFixture(context);
  const endpoint = await start();
  const read = () => post(endpoint, SNAPSHOT, SNAPSHOT_INPUT, NATIVE_VIEW);
  const before = await read();
  assert.equal(before.status, 200);
  assert.equal(before.body.turns[0].messages.length, 2);
  calls.length = 0;
  state.recheck = reply => {
    state.accountRows = [];
    return reply;
  };
  const revoked = await read();
  assertSummaryReads(calls);
  assertReadError(revoked, 403);
  assert.deepEqual(revoked.body, { error: { code: "thread_read_not_allowed" } });
  calls.length = 0;
  assertReadError(await read(), 403);
  assert.equal(calls.length, 1);
  assertExactListCall(calls[0], THREAD_A);
  state.recheck = reply => reply;
  state.accountRows = [ROW_A];
  const restored = await read();
  assert.deepEqual(restored.body, before.body);
});
