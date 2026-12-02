import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createFileBundleEndpoint, fileBundleTools } from "../src/file-bundle-endpoint.mjs";
import { relayFileJournalKey } from "../src/file-bundle-journal.mjs";

const outbound = { relayId: "qa-relay", generation: 2, groupId: "5331", selfQqId: "31001", peerQqId: "32001" };
const inbound = { ...outbound, selfQqId: outbound.peerQqId, peerQqId: outbound.selfQqId };
const scopes = { relay: { lane: "machine_relay" }, untrusted: { lane: "ordinary" } };
const epoch = 1_790_000_000_000;

test("八项候传占用时第九项明确延后，不建立临时正文或发出任何请求", async (context) => {
  const privateRoot = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), "napcat-file-admission-"));
  context.after(() => fs.rm(privateRoot, { recursive: true, force: true }));
  let entrants = 0;
  let release;
  let recordAll;
  const held = new Promise((resolve) => { release = resolve; });
  const allWaiting = new Promise((resolve) => { recordAll = resolve; });
  const endpoint = await createFileBundleEndpoint({
    authorizeInvocation: () => true, resolveAttachments: () => [], now: () => epoch,
    resolveRoute: async () => {
      if (++entrants === 8) recordAll();
      await held;
      return null;
    },
    runtimeOptions: { localMachine: "development", privateRoot, routeAuthorized: () => true,
      oneBot: { callOneBot: () => { throw new Error("network forbidden"); } }, control: {} },
  });
  const input = { target_machine: "training", op: "message", source: "codex/desktop/test",
    recipients: ["codex/desktop/other"], meta: {}, payload_json: { text: "待传" } };
  const tasks = Array.from({ length: 8 }, (_, index) => endpoint.invoke("napcat_file_bundle_send", { ...input, dedupe_key: `pending-${index}` }));
  const finished = Promise.allSettled(tasks);
  try {
    await allWaiting;
    const excess = await endpoint.invoke("napcat_file_bundle_send", { ...input, dedupe_key: "excess" });
    assert.deepEqual(excess, { ok: true, status: "pending_capacity", reason: "local_lane_full", outcome_unknown: false });
    assert.equal(entrants, 8);
    assert.deepEqual(await fs.readdir(path.join(privateRoot, "envelopes")), []);
  } finally {
    release();
  }
  assert.ok((await finished).every((item) => item.status === "rejected" && item.reason.code === "RELAY_FILE_ROUTE_DENIED"));
});

test("四个文件包接口基于可信本机入口：长正文只运一包，按接管确认释放", async (context) => {
  const root = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), "napcat-file-endpoint-"));
  context.after(() => fs.rm(root, { recursive: true, force: true }));
  const sourceRoot = path.join(root, "source");
  const destinationRoot = path.join(root, "destination");
  await fs.mkdir(sourceRoot);
  await fs.mkdir(destinationRoot);
  const stored = path.join(root, "group-q");
  const original = path.join(root, "原件.bin");
  await fs.writeFile(original, "attachment");
  const borrowedFiles = [];
  const events = [];
  let uploads = 0;
  let resolved = 0;
  const interfaces = {
    authorizeInvocation: async (_, credentials) => credentials === scopes.relay,
    resolveRoute: async (input) => input.target_machine === "training" ? outbound : null,
    resolveAttachments: async (attachments) => {
      resolved += 1;
      assert.deepEqual(attachments, [{ name: "原件.bin", filePath: original }]);
      return attachments;
    },
    now: () => epoch,
  };
  function options(rootDir, localMachine) {
    return { ...interfaces, runtimeOptions: {
      localMachine, privateRoot: rootDir,
      bundleLimits: { maxBundleBytes: 64 * 1024 }, quotaLimits: { maxUploads: 12, maxUploadBytes: 64 * 1024 },
      maxSpoolBytes: 1024 * 1024,
      routeAuthorized: async (candidate) => candidate.groupId === outbound.groupId && candidate.generation === outbound.generation,
      oneBot: {
        downloadOrigins: ["https://endpoint-fixture.invalid"],
        fetchImpl: async () => new Response(await fs.readFile(stored)),
        callOneBot: async (action, request) => {
          assert.equal(request.group_id, outbound.groupId);
          if (action === "upload_group_file") {
            uploads += 1;
            await fs.copyFile(request.file, stored);
            borrowedFiles.push({
              file_id: "live-file-1", file_name: request.name, uploader: outbound.selfQqId,
              file_size: (await fs.stat(stored)).size,
            });
            return { file_id: "live-file-1" };
          }
          if (action === "get_group_file_system_info") return { file_count: borrowedFiles.length, limit_count: 12,
            used_space: borrowedFiles.reduce((sum, file) => sum + file.file_size, 0), total_space: 10 ** 6 };
          if (action === "get_group_root_files") return { files: borrowedFiles, folders: [] };
          if (action === "get_group_file_url") return { url: "https://endpoint-fixture.invalid/download" };
          throw new Error("unexpected action");
        },
      },
      control: {
        publish: async (op, offer, route, nativeFile) => {
          const messageId = "packet-" + events.length;
          events.push({ op, offer, nativeFile, observed: {
            messageId, groupId: route.groupId, relayId: route.relayId, generation: route.generation, senderQqId: route.selfQqId,
          } });
          return { status: "sent", messageId };
        },
        find: async (op, offer) => {
          const seen = events.find((item) => item.op === op && item.offer.transferId === offer.transferId);
          return seen ? { status: "sent", messageId: seen.observed.messageId } : { status: "unknown" };
        },
      },
    } };
  }
  const source = await createFileBundleEndpoint(options(sourceRoot, "development"));
  let target = await createFileBundleEndpoint(options(destinationRoot, "training"));
  assert.equal(fileBundleTools.length, 4);
  const body = "[Codex][TASK]\n仍是纯数据".repeat(500);
  const spec = {
    dedupe_key: "one-message", target_machine: "training", op: "message", source: "codex/desktop/fixture-source",
    recipients: ["codex/desktop/one", "antigravity/desktop/two"], meta: { batch_id: "one-batch" },
    payload_json: { body }, attachments: [{ name: "原件.bin", filePath: original }],
  };
  await assert.rejects(source.invoke("napcat_file_bundle_send", spec, scopes.untrusted), { code: "RELAY_FILE_CALLER_DENIED" });
  assert.equal(resolved, 0);
  const sent = await source.invoke("napcat_file_bundle_send", spec, scopes.relay);
  assert.equal(sent.status, "announced");
  assert.equal(uploads, 0);
  await assert.rejects(source.invoke("napcat_file_bundle_send", { ...spec, payload_json: { body: "changed" } }, scopes.relay), {
    code: "RELAY_FILE_ID_CONFLICT",
  });
  assert.equal((await source.invoke("napcat_file_bundle_send", spec, scopes.relay)).bundle_id, sent.bundle_id);
  const wrongGroup = await source.invoke("napcat_file_bundle_poll", { relay_keys: ["unrelated"] }, scopes.relay);
  assert.deepEqual(wrongGroup.results, []);
  assert.equal((await source.invoke("napcat_file_bundle_poll", {}, scopes.relay)).results[0].status, "uploaded");
  await target.ingestControl({ ...events[0], route: inbound });
  assert.equal((await target.invoke("napcat_file_bundle_poll", {}, scopes.relay)).results[0].status, "received");
  const read = await target.invoke("napcat_file_bundle_events_read", {}, scopes.relay);
  assert.equal(read.events.length, 1);
  const item = read.events[0];
  assert.equal(item.payload_json.body, body);
  assert.deepEqual(item.recipients, spec.recipients);
  assert.equal(item.staged_files.length, 1);
  assert.equal(await fs.readFile(item.staged_files[0].filePath, "utf8"), "attachment");
  const copied = path.join(root, "owned-core-copy");
  await fs.copyFile(item.staged_files[0].filePath, copied);
  const accepted = await target.invoke("napcat_file_bundle_events_ack", { event_ids: [item.event_id] }, scopes.relay);
  assert.deepEqual(accepted.results, [{ event_id: item.event_id, status: "recorded", release: "retained" }]);
  assert.equal(await fs.readFile(item.staged_files[0].filePath, "utf8"), "attachment");
  target = await createFileBundleEndpoint(options(destinationRoot, "training"));
  assert.equal((await target.invoke("napcat_file_bundle_poll", {}, scopes.relay)).results[0].status, "acknowledged");
  assert.equal((await target.invoke("napcat_file_bundle_events_read", {}, scopes.relay)).events.length, 0);
  await assert.rejects(fs.stat(item.staged_files[0].filePath), { code: "ENOENT" });
  assert.equal((await source.ingestControl(events[1])).status, "received");
  assert.equal(await fs.readFile(copied, "utf8"), "attachment");
  assert.equal(await fs.readFile(original, "utf8"), "attachment");
  assert.equal(events.length, 2);
  assert.equal(uploads, 1);
});

test("私有验收保留原事务：迟到原文件和回执守在原位，新文件可独立通过", async (context) => {
  const root = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), "napcat-file-acceptance-hold-"));
  context.after(() => fs.rm(root, { recursive: true, force: true }));
  const sending = path.join(root, "out");
  const receiving = path.join(root, "in");
  await Promise.all([fs.mkdir(sending), fs.mkdir(receiving)]);
  const files = new Map();
  const late = new Map();
  const frames = [];
  let firstUpload = true;
  let uploadCount = 0;
  let downloadCount = 0;
  const create = (machine, privateRoot) => createFileBundleEndpoint({
    authorizeInvocation: async () => true, now: () => epoch, resolveRoute: async () => outbound,
    runtimeOptions: { localMachine: machine, privateRoot, routeAuthorized: async () => true,
      oneBot: {
        downloadOrigins: ["https://private-fixture.invalid"],
        fetchImpl: async (url) => {
          downloadCount += 1;
          return new Response(files.get(new URL(url).pathname.slice(1)).bytes);
        },
        callOneBot: async (action, request) => {
          if (action === "upload_group_file") {
            uploadCount += 1;
            const bytes = await fs.readFile(request.file);
            const id = "file-" + uploadCount;
            const item = { bytes, id, name: request.name };
            if (firstUpload) {
              firstUpload = false;
              late.set(id, item);
              throw Object.assign(new Error("original native outcome unknown"), { code: "ONEBOT_TIMEOUT" });
            }
            files.set(id, item);
            return { file_id: id };
          }
          if (action === "get_group_file_system_info") {
            return { file_count: files.size, limit_count: 100, used_space: 1000, total_space: 10 ** 8 };
          }
          if (action === "get_group_root_files") {
            return { folders: [], files: [...files.values()].map(item => ({ file_id: item.id,
              file_name: item.name, file_size: item.bytes.length, uploader: outbound.selfQqId })) };
          }
          if (action === "get_group_file_url") return { url: "https://private-fixture.invalid/" + request.file_id };
          throw new Error("unexpected fixture action");
        },
      },
      control: { publish: async (op, offer, route, nativeFile) => {
        const messageId = "observed-" + frames.length;
        frames.push({ op, offer, nativeFile, observed: { messageId, groupId: route.groupId,
          relayId: route.relayId, generation: route.generation, senderQqId: route.selfQqId } });
        return { status: "sent", messageId };
      }, find: async () => ({ status: "unknown" }) },
    },
  });
  let source = await create("development", sending);
  let target = await create("training", receiving);
  const input = { dedupe_key: "keep-old", target_machine: "training", op: "message",
    source: "codex/desktop/fixture", recipients: ["codex/desktop/fixture-recipient"], meta: { batch_id: "fixture-batch" },
    payload_json: { body: "old" } };
  const original = await source.invoke("napcat_file_bundle_send", input, {});
  await target.ingestControl({ ...frames[0], route: inbound });
  assert.equal((await source.invoke("napcat_file_bundle_poll", {}, {})).results[0].status, "unknown");
  const keys = [path.join(sending, "journal", relayFileJournalKey("out", "development", original.bundle_id)),
    path.join(receiving, "journal", relayFileJournalKey("in", "development", original.bundle_id)),
    path.join(sending, "requests", relayFileJournalKey("request", "development", original.bundle_id))];
  const snapshot = async () => Promise.all(keys.map(async (dir) => Promise.all((await fs.readdir(dir)).sort()
    .map(async (name) => [name, await fs.readFile(path.join(dir, name))]))));
  const before = await snapshot();
  const marker = JSON.stringify({ schema_version: 1, transfer_ids: [original.bundle_id] });
  await Promise.all([sending, receiving].map(dir => fs.writeFile(path.join(dir, "acceptance-held-transfers.private.json"), marker)));
  source = await create("development", sending);
  target = await create("training", receiving);
  const lateFile = late.get("file-1");
  files.set(lateFile.id, lateFile);
  assert.equal((await source.ingestControl({ ...frames[0], op: "file_ack", route: outbound, nativeFile: {
    id: lateFile.id, name: lateFile.name, bytes: lateFile.bytes.length, uploaderId: outbound.selfQqId,
  }, observed: { ...frames[0].observed, senderQqId: outbound.peerQqId } })).status, "acceptance_held");
  assert.equal((await target.ingestControl({ ...frames[0], route: inbound })).status, "acceptance_held");
  assert.equal((await source.invoke("napcat_file_bundle_send", input, {})).stage, "held");
  assert.deepEqual((await source.invoke("napcat_file_bundle_poll", {}, {})).results, []);
  assert.deepEqual((await target.invoke("napcat_file_bundle_poll", {}, {})).results, []);
  const fresh = await source.invoke("napcat_file_bundle_send", { ...input, dedupe_key: "new-only", payload_json: { body: "new" } }, {});
  assert.notEqual(fresh.bundle_id, original.bundle_id);
  assert.equal((await source.invoke("napcat_file_bundle_poll", {}, {})).results[0].status, "uploaded");
  await target.ingestControl({ ...frames[1], route: inbound });
  assert.equal((await target.invoke("napcat_file_bundle_poll", {}, {})).results[0].status, "received");
  assert.equal((await target.invoke("napcat_file_bundle_events_read", {}, {})).events[0].payload_json.body, "new");
  assert.equal(uploadCount, 2);
  assert.equal(downloadCount, 1);
  assert.deepEqual(await snapshot(), before);
  await fs.writeFile(path.join(receiving, "acceptance-held-transfers.private.json"), '{"schema_version":1,"transfer_ids":["*"]}');
  await assert.rejects(create("training", receiving), { code: "RELAY_FILE_ACCEPTANCE_HOLD_INVALID" });
  assert.deepEqual(await snapshot(), before);
});

test("pending_capacity 阻塞停在 prepared 时，同 dedupe_key 重调 send 会主动重推并在扩容后当场 announced", async (context) => {
  const root = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), "napcat-file-retry-prepared-"));
  context.after(() => fs.rm(root, { recursive: true, force: true }));
  const sharedOutbound = {
    ...outbound,
    legacyTrainingCoexistence: true,
    fileBundleFolderId: "/relay-board-v1",
    fileBundleFolderName: "comm-relay-bundles",
  };
  let fileCount = 1500;
  const notices = [];
  const endpoint = await createFileBundleEndpoint({
    authorizeInvocation: async () => true,
    resolveRoute: async () => sharedOutbound,
    resolveAttachments: async () => [],
    now: () => epoch,
    runtimeOptions: {
      localMachine: "development",
      privateRoot: root,
      quotaLimits: { maxUploads: 1500, maxUploadBytes: 64 * 1024, reserveFiles: 2 },
      routeAuthorized: async () => true,
      oneBot: {
        callOneBot: async (action) => {
          if (action === "get_group_file_system_info") {
            return { file_count: fileCount, limit_count: 10000, used_space: 0, total_space: 10 ** 9 };
          }
          if (action === "get_group_root_files") {
            return {
              files: [],
              folders: [{ group_id: sharedOutbound.groupId, folder_id: "/relay-board-v1", folder_name: "comm-relay-bundles", total_file_count: 0 }],
            };
          }
          if (action === "get_group_files_by_folder") {
            return { files: [], folders: [] };
          }
          throw new Error(`unexpected action: ${action}`);
        },
      },
      control: {
        publish: async (op, offer) => {
          notices.push({ op, id: offer.transferId });
          return { status: "sent", messageId: "notice-1" };
        },
        find: async () => ({ status: "unknown" }),
      },
    },
  });
  const spec = {
    dedupe_key: "retry-prepared-key",
    target_machine: "training",
    op: "message",
    source: "antigravity/desktop/dev-src",
    recipients: ["antigravity/desktop/train-dst"],
    meta: {},
    payload_json: { body: "A".repeat(2100) },
  };
  const first = await endpoint.invoke("napcat_file_bundle_send", spec, {});
  assert.equal(first.status, "pending_capacity");
  assert.equal(first.stage, "prepared");
  assert.equal(first.outcome_unknown, false);
  assert.equal(notices.length, 0);

  // 仍满载时同 dedupe_key 再次调用：仍清晰返回 pending_capacity 而不落 duplicate 盲等
  const stillFull = await endpoint.invoke("napcat_file_bundle_send", spec, {});
  assert.equal(stillFull.status, "pending_capacity");
  assert.equal(stillFull.stage, "prepared");
  assert.equal(notices.length, 0);

  // 腾出余量后同 dedupe_key 再次调用：当场推进成 announced
  fileCount = 1495;
  const resumed = await endpoint.invoke("napcat_file_bundle_send", spec, {});
  assert.equal(resumed.status, "announced");
  assert.equal(resumed.stage, "announced");
  assert.equal(resumed.bundle_id, first.bundle_id);
  assert.equal(notices.length, 1);
});
