import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createCodexCommunicationLedger } from "../src/codex-communication-ledger.mjs";

function fixture(context, initial = []) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "delivery-group-"));
  const ledgerPath = path.join(directory, "deliveries.json");
  const uncertain = record => ({ ...record, status: "unknown" });
  const create = () => createCodexCommunicationLedger({ ledgerPath, validateRecord: () => true,
    recoverRecord: uncertain, uncertainRecord: uncertain });
  fs.writeFileSync(ledgerPath, JSON.stringify({ version: 1, deliveries: initial }));
  const ledger = create();
  ledger.open();
  const read = () => JSON.parse(fs.readFileSync(ledgerPath, "utf8"));
  const snapshots = [];
  const originalRename = fs.renameSync;
  let failNext = false;
  context.mock.method(fs, "renameSync", (from, to) => {
    if (to === ledgerPath && failNext) {
      failNext = false;
      throw Object.assign(new Error("fixture failure"), { code: "EIO" });
    }
    const result = originalRename(from, to);
    if (to === ledgerPath) snapshots.push(read());
    return result;
  });
  context.after(() => {
    ledger.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  return { ledger, read, snapshots, create, fail: () => { failNext = true; } };
}

test("independent transitions share a snapshot but each barrier stays durable and v1 readable", async context => {
  const history = Array.from({ length: 420 }, (_, index) => ({ delivery_id: "prior-" + index, status: "confirmed", text: "样本\n" + index }));
  const { ledger, read, snapshots, create } = fixture(context, history);
  const inputs = ["one", "two", "three"].map(delivery_id => ({ delivery_id, text: "  保留\\\n🧩  " }));
  for (const status of ["prepared", "dispatching", "confirmed"]) {
    const latest = inputs.map(record => ({ ...record, status }));
    const results = await Promise.all(latest.map(record => ledger.commit(record)));
    assert.deepEqual(results, [true, true, true]);
    assert.deepEqual(read(), { version: 1, deliveries: [...history, ...latest] });
  }
  assert.equal(snapshots.length, 3);
  assert.equal(ledger.put({ ...history[1], text: "updated", status: "confirmed" }), true);
  assert.equal(read().deliveries[1].text, "updated");
  ledger.close();
  const reopened = create();
  reopened.open();
  try { assert.deepEqual(Array.from(reopened.values()), read().deliveries); }
  finally { reopened.close(); }
});

test("a failed shared commit makes every member uncertain and prevents further dispatch", async context => {
  const { ledger, read, fail } = fixture(context);
  fail();
  const results = await Promise.all(["one", "two"].map(delivery_id => ledger.commit({ delivery_id, status: "dispatching" })));
  assert.deepEqual(results, [false, false]);
  assert.equal(ledger.writable, false);
  assert.deepEqual(read().deliveries.map(item => item.status), ["unknown", "unknown"]);
});

test("an immediate binding or close drains older queued states in order", async context => {
  const { ledger, snapshots, create } = fixture(context);
  const record = { delivery_id: "bound", status: "dispatching" };
  const pending = ledger.commit(record);
  assert.equal(ledger.put({ ...record, item: "visible-on-disk" }), true);
  assert.equal(await pending, true);
  assert.equal(snapshots.at(-1).deliveries[0].item, "visible-on-disk");
  const final = ledger.commit({ ...record, status: "confirmed", item: "visible-on-disk" });
  ledger.close();
  assert.equal(await final, true);
  const instance = create();
  instance.open();
  try { assert.equal(instance.get("bound").status, "confirmed"); }
  finally { instance.close(); }
});
