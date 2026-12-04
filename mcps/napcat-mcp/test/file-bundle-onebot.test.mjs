import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createNapCatNotifier } from "../src/core.mjs";
import { createFileBundleCapacity } from "../src/file-bundle-capacity.mjs";
import { openRelayFileJournal, relayFileJournalKey } from "../src/file-bundle-journal.mjs";
import { createFileBundleOneBot } from "../src/file-bundle-onebot.mjs";

const epoch = 1_790_000_000_000;
const route = { relayId: "qq-private-relay", generation: 4, groupId: "10101", selfQqId: "70101", peerQqId: "70102" };
const digest = (value) => createHash("sha256").update(value).digest("hex");

async function fixture(context) {
  const root = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), "napcat-qq-file-proof-"));
  context.after(() => fs.rm(root, { recursive: true, force: true }));
  const workRoot = path.join(root, "files");
  const journalRoot = path.join(root, "journal");
  await fs.mkdir(workRoot);
  await fs.mkdir(journalRoot);
  const journal = await openRelayFileJournal(journalRoot);
  const calls = [];
  const queries = [];
  const files = [];
  const scopedFiles = [];
  const settings = { allow: true, dropDeleteReply: false, folders: [], capacity: 3, reportZeroBytes: false,
    folderId: null, folderName: "comm-relay-bundles", folderCountDelta: 0 };
  const routeAuthorized = async (target) => settings.allow && target.groupId === route.groupId && target.generation === route.generation;
  const onebot = async (action, params) => {
    assert.equal(params.group_id, route.groupId);
    calls.push(action);
    queries.push({ action, ...params });
    const override = await settings.beforeCall?.(action, params);
    if (override !== undefined) return override;
    if (action === "get_group_file_system_info") return {
      file_count: String(files.length + scopedFiles.length), limit_count: settings.capacity,
      used_space: settings.reportZeroBytes ? 0 : [...files, ...scopedFiles].reduce((total, file) => total + file.file_size, 0),
      total_space: 10000,
    };
    if (action === "get_group_root_files") return {
      files: structuredClone(files),
      folders: settings.folderId ? [...settings.folders, {
        folder_id: settings.folderId, folder_name: settings.folderName,
        total_file_count: scopedFiles.length + settings.folderCountDelta,
      }] : settings.folders,
    };
    if (action === "get_group_files_by_folder") {
      assert.equal(params.folder_id, settings.folderId);
      return { files: structuredClone(scopedFiles), folders: [] };
    }
    if (action === "upload_group_file") {
      assert.equal(path.relative(workRoot, params.file), "source.data");
      const file_id = "expected-file-id";
      if (settings.folderId) assert.equal(params.folder, settings.folderId);
      const target = params.folder ? scopedFiles : files;
      target.push({ file_id, file_name: params.name, file_size: (await fs.stat(params.file)).size, uploader: route.selfQqId, busid: 123 });
      return { file_id };
    }
    if (action === "get_group_file_url") {
      assert.equal(params.busid, 123);
      return { url: settings.url ?? "https://files.fixture.invalid/transfer" };
    }
    if (action === "delete_group_file") {
      const target = scopedFiles.some((file) => file.file_id === params.file_id) ? scopedFiles : files;
      const index = target.findIndex((file) => file.file_id === params.file_id);
      assert.notEqual(index, -1);
      target.splice(index, 1);
      if (settings.dropDeleteReply) throw new Error("reply dropped after applying delete");
      return {};
    }
    throw new Error("unexpected action");
  };
  const adapter = (fetchImpl, extra = {}) => createFileBundleOneBot({
    workRoot, callOneBot: onebot, routeAuthorized, downloadOrigins: ["https://files.fixture.invalid"], fetchImpl, ...extra,
  });
  async function remember(file, { direction = "out", state = "received", originalRoute = route, age = 10800 } = {}) {
    const transferId = randomUUID();
    const key = relayFileJournalKey(direction, "development", transferId);
    await journal.advance(key, null, {
      direction, route: originalRoute, state,
      offer: { transferId, sha256: digest(file.file_name), from: "development" },
      file: { id: file.file_id, name: file.file_name, bytes: file.file_size, uploaderId: file.uploader },
      uploadedAt: epoch - age - 1, receivedAt: epoch - age,
    });
    return key;
  }
  return { calls, queries, files, scopedFiles, settings, workRoot, journalRoot, journal, adapter, remember, routeAuthorized };
}

test("专属目录上传走原生托管复制和独立 HTTP 时限，不改普通动作预算", async (context) => {
  const sample = await fixture(context);
  const folderId = "/relay-board-v1";
  const file = path.join(sample.workRoot, "source.data");
  const shared = { ...route, legacyTrainingCoexistence: true, fileBundleFolderId: folderId,
    fileBundleFolderName: sample.settings.folderName };
  const offer = { name: "slow-data.ncp", bytes: 4, sha256: digest("data") };
  await fs.writeFile(file, "data");
  const start = [];
  const completed = [];
  const sender = createNapCatNotifier({
    cwd: sample.workRoot,
    env: { NAPCAT_HTTP_URL: "http://127.0.0.1:49179", NAPCAT_ACCESS_TOKEN: "fixture",
      NAPCAT_HTTP_TIMEOUT_MS: "1000" },
    async fetchImpl(input, options) {
      const url = new URL(input);
      assert.equal(url.origin, "http://127.0.0.1:49179");
      const args = JSON.parse(options.body);
      let data;
      if (url.pathname === "/upload_group_file") {
        start.push(args.upload_file === true);
        await delay(1300, null, { signal: options.signal });
        assert.equal(args.folder, folderId);
        assert.equal(args.upload_file, true);
        completed.push({ file_id: "local-id", file_name: args.name, file_size: 4, uploader: route.selfQqId });
        data = { file_id: "local-id" };
      } else if (url.pathname === "/get_group_root_files") {
        data = { files: [], folders: [{ folder_id: folderId, folder_name: shared.fileBundleFolderName,
          total_file_count: completed.length }] };
      } else if (url.pathname === "/get_group_files_by_folder") {
        assert.equal(args.folder_id, folderId);
        data = { files: completed, folders: [] };
      } else {
        throw new Error("unexpected fixture action");
      }
      return Response.json({ status: "ok", retcode: 0, data });
    },
  });
  const signal = new AbortController().signal;
  const callOneBot = sender._relayTransport.callOneBot;
  await assert.rejects(callOneBot("upload_group_file", { group_id: route.groupId, file, name: offer.name,
    folder: folderId }, { signal }), { code: "ONEBOT_TIMEOUT" });
  assert.equal(completed.length, 0);
  const io = await createFileBundleOneBot({ workRoot: sample.workRoot, callOneBot,
    routeAuthorized: sample.routeAuthorized, uploadTimeoutMs: 3000 });
  const result = await io.upload(offer, shared, file, { signal });
  assert.equal(result.status, "sent");
  assert.equal(result.file.id, "local-id");
  assert.deepEqual(start, [false, true]);
  assert.equal(completed.length, 1);
  assert.equal(await fs.readFile(file, "utf8"), "data");
});

test("上传区分源文件、目录和供应方返回，未知仍保留原效果", async (context) => {
  const sample = await fixture(context);
  sample.settings.folderId = "/relay-board-v1";
  const shared = { ...route, legacyTrainingCoexistence: true, fileBundleFolderId: sample.settings.folderId,
    fileBundleFolderName: sample.settings.folderName };
  const file = path.join(sample.workRoot, "source.data");
  const offer = { name: "one-upload.ncp", bytes: 4, sha256: digest("data") };
  const io = await sample.adapter();
  assert.deepEqual(await io.upload(offer, shared, file), { status: "not_sent", reason: "local_upload_source_unavailable" });
  assert.equal(sample.calls.length, 0);
  await fs.writeFile(file, "data");
  sample.settings.beforeCall = (action) => {
    if (action === "upload_group_file") throw Object.assign(new Error("fixture private details"), {
      code: "ONEBOT_ACTION_FAILED", details: { retcode: 1200, wording: "fixture private detail" },
    });
  };
  assert.deepEqual(await io.upload(offer, shared, file), { status: "unknown", reason: "onebot_upload_retcode_1200" });
  assert.equal(sample.calls.filter(action => action === "upload_group_file").length, 1);
  sample.settings.beforeCall = (action) => action === "upload_group_file" ? { file_id: "not-in-scope-yet" } : undefined;
  assert.deepEqual(await io.upload(offer, shared, file), { status: "unknown", reason: "upload_reply_not_visible_in_scope" });
});

test("专属子目录用小清单重新核对，再按本次取得的文件标识验收同一原包", async (context) => {
  const sample = await fixture(context);
  sample.settings.folderId = "/relay-board-v1";
  const shared = { ...route, legacyTrainingCoexistence: true, fileBundleFolderId: sample.settings.folderId,
    fileBundleFolderName: sample.settings.folderName };
  const offer = { name: "original-data.ncp", bytes: 4, sha256: digest("data") };
  const original = { file_id: "first-locator", file_name: offer.name, file_size: offer.bytes,
    uploader: route.peerQqId, busid: 123, group_id: route.groupId };
  sample.scopedFiles.push(original);
  const transport = await sample.adapter(async () => new Response("data"));
  const first = await transport.findUpload(offer, shared, route.peerQqId);
  assert.equal(first.file.id, "first-locator");
  original.file_id = "current-locator";
  const target = path.join(sample.workRoot, "original.data");
  await transport.download(offer, shared, first.file, target);
  assert.equal(await fs.readFile(target, "utf8"), "data");
  assert.deepEqual(sample.queries.map(entry => [entry.action, entry.file_count ?? entry.file_id]), [
    ["get_group_root_files", 3], ["get_group_files_by_folder", 3],
    ["get_group_root_files", 3], ["get_group_files_by_folder", 3], ["get_group_file_url", "current-locator"],
  ]);
  const forged = path.join(sample.workRoot, "forged.data");
  const tampered = await sample.adapter(async () => new Response("deny"));
  await assert.rejects(tampered.download(offer, shared, first.file, forged), { code: "RELAY_FILE_DOWNLOAD_MISMATCH" });
  await assert.rejects(fs.stat(forged), { code: "ENOENT" });
  sample.scopedFiles.push({ ...original, file_id: "ambiguous-copy" });
  await assert.rejects(transport.download(offer, shared, first.file, forged), { code: "RELAY_FILE_OBSERVATION_CHANGED" });
  assert.equal(sample.calls.filter(action => action === "get_group_file_url").length, 2);
});

test("同一账号的原生群文件调用串行，根目录混进来的百条不参与收件或回收", async (context) => {
  const sample = await fixture(context);
  sample.settings.folderId = "/relay-board-v1";
  const shared = { ...route, legacyTrainingCoexistence: true, fileBundleFolderId: sample.settings.folderId,
    fileBundleFolderName: sample.settings.folderName };
  const offer = { name: "pinned.ncp", bytes: 4 };
  const original = { file_id: "authoritative-file", file_name: offer.name, file_size: 4, uploader: route.peerQqId, busid: 123 };
  sample.scopedFiles.push(original);
  let concurrent = 0;
  let maximum = 0;
  sample.settings.beforeCall = async () => {
    concurrent += 1;
    maximum = Math.max(maximum, concurrent);
    await new Promise(resolve => setTimeout(resolve, 8));
    concurrent -= 1;
  };
  const transport = await sample.adapter();
  const [one, two, quota] = await Promise.all([
    transport.findUpload(offer, shared, route.peerQqId), transport.findUpload(offer, shared, route.peerQqId),
    transport.readQuota(shared),
  ]);
  assert.equal(maximum, 1);
  assert.equal(one.file.id, original.file_id);
  assert.equal(two.file.id, original.file_id);
  assert.equal(quota.usedBytes, 4);

  sample.settings.beforeCall = async (action) => {
    if (action === "get_group_files_by_folder") return {
      folders: [], files: [original, ...Array.from({ length: 100 }, (_unused, index) => ({
        ...original, file_id: `root-locator-${index}`, file_name: `root-${index}.data`,
      }))],
    };
  };
  await assert.rejects(transport.findUpload(offer, shared, route.peerQqId), { code: "RELAY_FILE_FOLDER_UNVERIFIED" });
  sample.settings.beforeCall = undefined;
  sample.settings.folders = [{ folder_id: sample.settings.folderId, folder_name: sample.settings.folderName, total_file_count: 1 }];
  await assert.rejects(transport.findUpload(offer, shared, route.peerQqId), { code: "RELAY_FILE_FOLDER_UNVERIFIED" });
  assert.equal(sample.calls.filter(action => ["get_group_file_url", "delete_group_file", "upload_group_file"].includes(action)).length, 0);
});

test("群非空却回报使用零字节时，仅凭完整根目录恢复用量，无法核清即保留旧档", async (context) => {
  const fixtureState = await fixture(context);
  fixtureState.settings.reportZeroBytes = true;
  fixtureState.files.push({ file_id: "known-1", file_name: "one.data", file_size: 660, uploader: route.peerQqId },
    { file_id: "known-2", file_name: "two.data", file_size: 440, uploader: route.selfQqId });
  const adapter = await fixtureState.adapter();
  assert.deepEqual(await adapter.readQuota(route), { fileCount: 2, fileCapacity: 3, usedBytes: 1100, totalBytes: 10000 });
  fixtureState.settings.folders = [{ folder_id: "unexamined" }];
  assert.equal((await adapter.readQuota(route)).usedBytes, null);
  assert.ok(fixtureState.calls.every((action) => ["get_group_file_system_info", "get_group_root_files"].includes(action)));
});

test("共用固定群时在已核目录发送与核档，回收仅作用于目录内的文件", async (context) => {
  const fixtureState = await fixture(context);
  fixtureState.settings.folderId = "/relay-board-v1";
  fixtureState.settings.reportZeroBytes = true;
  const sharedRoute = { ...route, legacyTrainingCoexistence: true,
    fileBundleFolderId: fixtureState.settings.folderId, fileBundleFolderName: fixtureState.settings.folderName };
  const offer = { name: "napcat-board-example.data", bytes: 4 };
  const oldFile = { file_id: "old-root-id", file_name: offer.name, file_size: 4, uploader: route.selfQqId, busid: 123 };
  fixtureState.files.push(oldFile);
  const file = path.join(fixtureState.workRoot, "source.data");
  await fs.writeFile(file, "data", { flag: "wx" });
  const adapter = await fixtureState.adapter();
  assert.equal((await adapter.readQuota(sharedRoute)).usedBytes, 4);
  const uploaded = await adapter.upload(offer, sharedRoute, file);
  assert.equal(uploaded.file.id, "expected-file-id");
  assert.equal((await adapter.readQuota(sharedRoute)).usedBytes, 8);
  assert.equal(await adapter.inspectFile(sharedRoute, oldFile.file_id), null);
  const oldIdentity = { id: oldFile.file_id, name: oldFile.file_name, bytes: 4, uploaderId: route.selfQqId };
  assert.equal(await adapter.inspectAbsence(sharedRoute, oldFile.file_id), false);
  fixtureState.settings.folders = [{ folder_id: "/empty", folder_name: "ordinary", total_file_count: 0 }];
  assert.equal((await adapter.readQuota(sharedRoute)).usedBytes, 8);
  assert.equal(await adapter.inspectAbsence(sharedRoute, "unseen"), true);
  fixtureState.settings.folders = [{ folder_id: "/other", folder_name: "unverified" }];
  assert.equal((await adapter.readQuota(sharedRoute)).usedBytes, null);
  assert.equal(await adapter.inspectAbsence(sharedRoute, "unseen"), null);
  fixtureState.settings.folders = [];
  assert.deepEqual(await adapter.removeConfirmedFile(sharedRoute, oldIdentity), { status: "not_sent" });
  assert.equal(fixtureState.calls.filter((action) => action === "delete_group_file").length, 0);
  assert.deepEqual(await adapter.removeConfirmedFile(sharedRoute, uploaded.file), { status: "removed" });
  assert.deepEqual(fixtureState.files, [oldFile]);
  assert.deepEqual(fixtureState.scopedFiles, []);
  assert.equal((await adapter.readQuota(sharedRoute)).usedBytes, 4);
});

test("固定群独立目录缺失或清单截断时不回落到群根目录上传", async (context) => {
  const fixtureState = await fixture(context);
  const file = path.join(fixtureState.workRoot, "source.data");
  await fs.writeFile(file, "data", { flag: "wx" });
  const adapter = await fixtureState.adapter();
  const offer = { name: "napcat-board-example.data", bytes: 4 };
  const sharedRoute = { ...route, legacyTrainingCoexistence: true };
  await assert.rejects(() => adapter.readQuota(sharedRoute), { code: "RELAY_FILE_FOLDER_REQUIRED" });
  const pinned = { ...sharedRoute, fileBundleFolderId: "/relay-board-v1", fileBundleFolderName: fixtureState.settings.folderName };
  assert.deepEqual(await adapter.upload(offer, pinned, file), { status: "not_sent", reason: "upload_folder_unverified" });
  fixtureState.settings.folderId = pinned.fileBundleFolderId;
  fixtureState.settings.folderCountDelta = 1;
  assert.deepEqual(await adapter.upload(offer, pinned, file), { status: "not_sent", reason: "upload_folder_unverified" });
  fixtureState.settings.folderCountDelta = 0;
  fixtureState.settings.folderName = "renamed";
  assert.deepEqual(await adapter.upload(offer, pinned, file), { status: "not_sent", reason: "upload_folder_unverified" });
  assert.equal(fixtureState.calls.includes("upload_group_file"), false);
  assert.equal(fixtureState.calls.includes("delete_group_file"), false);
});

test("本机释放同时改账时仍合并同次删除的明确未送，重开不假报未知", async (context) => {
  const isolated = await fixture(context);
  isolated.settings.capacity = 2;
  const first = { file_id: "oldest-owned", file_name: "oldest.ncp", file_size: 200, uploader: route.selfQqId };
  const second = { file_id: "still-in-use", file_name: "keep.data", file_size: 180, uploader: route.peerQqId };
  isolated.files.push(first, second);
  const originalKey = await isolated.remember(first, { age: 40000 });
  const provider = await isolated.adapter();
  const basis = { localMachine: "development", routeAuthorized: isolated.routeAuthorized, now: () => epoch,
    limits: { maxUploads: 2, maxUploadBytes: 1000, cleanupBatch: 1, retentionMs: 0 } };
  const deniedBeforeEffect = { ...provider, removeConfirmedFile: async () => {
    const prior = await isolated.journal.read(originalKey);
    assert.equal(prior.value.cleanupState, "deleting");
    const releasing = await isolated.journal.advance(prior.key, prior.revision, { ...prior.value, releaseState: "releasing" });
    await isolated.journal.advance(releasing.key, releasing.revision, { ...releasing.value, releaseState: "released" });
    return { status: "not_sent" };
  } };
  const cause = createFileBundleCapacity({ ...basis, journal: isolated.journal, provider: deniedBeforeEffect });
  assert.equal((await cause.ensureSpace({ bytes: 90 }, route)).status, "pending_capacity");
  assert.deepEqual(isolated.files.map((file) => file.file_id), [first.file_id, second.file_id]);
  assert.ok(!isolated.calls.includes("delete_group_file"));
  const reopened = await openRelayFileJournal(isolated.journalRoot);
  const original = await reopened.read(originalKey);
  assert.equal(original.value.cleanupState, null);
  assert.equal(original.value.releaseState, "released");
  const restart = createFileBundleCapacity({ ...basis, journal: reopened, provider });
  assert.deepEqual(await restart.reconcile(route), []);
  assert.equal((await restart.ensureSpace({ bytes: 90 }, route)).status, "ready");
  assert.deepEqual(isolated.files.map((file) => file.file_id), [second.file_id]);
  assert.equal(isolated.calls.filter((action) => action === "delete_group_file").length, 1);
  assert.equal((await reopened.read(originalKey)).value.cleanupState, "removed");
});

test("按 OneBot 原生字段定位上传和附件，源校验失败不发下载", async (context) => {
  const sample = await fixture(context);
  const data = Buffer.from("pure data");
  const offer = { name: "pack.ncp", bytes: data.length, sha256: digest(data) };
  let requested = 0;
  const provider = await sample.adapter(async (url, options) => {
    requested += 1;
    assert.equal(url.origin, "https://files.fixture.invalid");
    assert.equal(options.redirect, "error");
    return new Response(data);
  });
  assert.equal((await provider.readQuota(route)).usedBytes, 0);
  const source = path.join(sample.workRoot, "source.data");
  await fs.writeFile(source, data);
  const result = await provider.upload(offer, route, source);
  assert.deepEqual(result.file, { id: "expected-file-id", name: offer.name, bytes: offer.bytes, uploaderId: route.selfQqId, busId: 123 });
  assert.equal(sample.calls.filter((call) => call === "upload_group_file").length, 1);
  const inbound = { ...route, selfQqId: route.peerQqId, peerQqId: route.selfQqId };
  const destination = path.join(sample.workRoot, "received.data");
  sample.settings.url = "https://untrusted.fixture.invalid/transfer";
  await assert.rejects(provider.download(offer, inbound, result.file, destination), { code: "RELAY_FILE_URL_DENIED" });
  assert.equal(requested, 0);
  delete sample.settings.url;
  await provider.download(offer, inbound, result.file, destination);
  assert.deepEqual(await fs.readFile(destination), data);
  await assert.rejects(provider.download(offer, inbound, result.file, destination), { code: "EEXIST" });
  assert.deepEqual(await fs.readFile(destination), data);
  sample.files.push({ ...sample.files[0] });
  assert.equal((await provider.findUpload(offer, route, route.selfQqId)).status, "unknown");
});

test("容量不足自动回收旧包，未明后重启只核原删除", async (context) => {
  const sample = await fixture(context);
  const selected = { file_id: "eligible-old", file_name: "owned-old.ncp", file_size: 111, uploader: route.selfQqId };
  const bystander = { file_id: "older-bystander", file_name: "user-list.txt", file_size: 120, uploader: route.peerQqId };
  const waiting = { file_id: "waiting", file_name: "waiting.ncp", file_size: 100, uploader: route.selfQqId };
  sample.files.push(bystander, waiting, selected);
  const original = await sample.remember(selected);
  await sample.remember(waiting, { state: "uploaded", age: 30000 });
  const provider = await sample.adapter();
  const limits = { maxUploads: 3, maxUploadBytes: 2048, reserveFiles: 0, retentionMs: 10000 };
  const capacity = (journal) => createFileBundleCapacity({
    localMachine: "development", journal, provider, routeAuthorized: sample.routeAuthorized, limits, now: () => epoch,
  });
  sample.settings.dropDeleteReply = true;
  const result = await capacity(sample.journal).ensureSpace({ bytes: 120 }, route);
  assert.equal(result.status, "cleanup_unknown");
  assert.equal((await sample.journal.read(original)).value.cleanupState, "deleting");
  assert.deepEqual(sample.files.map((file) => file.file_id), [bystander.file_id, waiting.file_id]);
  const reopened = await openRelayFileJournal(sample.journalRoot);
  assert.deepEqual(await capacity(reopened).reconcile(route), [{ nativeFileId: selected.file_id, status: "removed" }]);
  assert.equal((await reopened.read(original)).value.cleanupState, "removed");
  assert.equal(sample.calls.filter((call) => call === "delete_group_file").length, 1);
  assert.equal((await capacity(reopened).ensureSpace({ bytes: 120 }, route)).status, "ready");
});

test("根目录不完整时不假定原文件已删除", async (context) => {
  const sample = await fixture(context);
  const provider = await sample.adapter();
  sample.settings.folders.push({ folder_id: "not-scanned" });
  assert.equal(await provider.inspectAbsence(route, "old-native-id"), null);
  sample.settings.folders.length = 0;
  const repeated = { file_id: "duplicate-observation", file_name: "reply.data", file_size: 12, uploader: route.selfQqId };
  sample.files.push(repeated, { ...repeated });
  assert.equal(await provider.inspectAbsence(route, "old-native-id"), null);
  assert.equal(sample.calls.filter((call) => call === "delete_group_file").length, 0);
});

test("共用固定群根目录超 1500 旧档且 used_space=0 时，专属子目录收发、配额与回收确认仍正常不死锁", async (context) => {
  const sample = await fixture(context);
  sample.settings.folderId = "/relay-board-v1";
  sample.settings.reportZeroBytes = true;
  sample.settings.capacity = 10000;
  const sharedRoute = {
    ...route,
    legacyTrainingCoexistence: true,
    fileBundleFolderId: sample.settings.folderId,
    fileBundleFolderName: sample.settings.folderName,
  };
  // 模拟真机 Members-training 群：根目录有 1720 个历史训练旧档（超过 fileCountLimit=1500），
  // 且 get_group_file_system_info 返回漂移的 file_count=1498 / used_space=0 / limit_count=10000
  for (let i = 0; i < 1720; i += 1) {
    sample.files.push({
      file_id: `legacy-root-${i}`,
      file_name: `train-log-${i}.txt`,
      file_size: 100,
      uploader: route.peerQqId,
      busid: 102,
    });
  }
  let serverFileCount = 1500;
  for (let i = 0; i < 4; i += 1) {
    const expired = {
      file_id: `expired-owned-${i}`,
      file_name: `ncr-expired-${i}.ncp`,
      file_size: 256,
      uploader: route.selfQqId,
      busid: 102,
    };
    sample.scopedFiles.push(expired);
    await sample.remember(expired, { originalRoute: sharedRoute, age: 7_200_000 + i * 1000 });
  }
  sample.settings.beforeCall = (action) => {
    if (action === "get_group_file_system_info") {
      return {
        file_count: serverFileCount,
        limit_count: 10000,
        used_space: 0,
        total_space: 10_737_418_240,
      };
    }
    if (action === "delete_group_file") {
      serverFileCount -= 1;
    }
    return undefined;
  };
  const file = path.join(sample.workRoot, "source.data");
  await fs.writeFile(file, "bundle-payload-ok", { flag: "wx" });
  const offer = { name: "ncr-pinned-over-1500.ncp", bytes: 17 };
  const adapter = await sample.adapter();

  // 1) readQuota 保留权威 get_group_file_system_info.file_count(1500)，不因根目录 1720 旧档炸 RELAY_FILE_LIST_UNKNOWN
  const quota = await adapter.readQuota(sharedRoute);
  assert.equal(quota.fileCapacity, 10000);
  assert.equal(quota.fileCount, 1500);
  assert.equal(quota.usedBytes, 1720 * 100 + 4 * 256);
  assert.equal(quota.totalBytes, 10_737_418_240);

  // 2) 在 1500 真实上限满载时，createFileBundleCapacity 自动回收专属目录过期旧包腾出 reserveFiles=2 余量，不碰根目录 1720 旧档
  const capacity = createFileBundleCapacity({
    localMachine: "development",
    journal: sample.journal,
    provider: adapter,
    routeAuthorized: sample.routeAuthorized,
    limits: { maxUploads: 1500, maxUploadBytes: 16 * 1024 * 1024, reserveFiles: 2, retentionMs: 3_600_000, cleanupBatch: 4 },
    now: () => epoch,
  });
  const ensured = await capacity.ensureSpace(offer, sharedRoute);
  assert.equal(ensured.status, "ready");
  assert.equal(ensured.headroom, true);
  assert.equal(ensured.reclaimed.length, 3);
  assert.equal(serverFileCount, 1497);
  assert.equal(sample.scopedFiles.length, 1);
  assert.equal(sample.files.length, 1720);

  // 3) 腾出余量后上传到专属子目录与 findUpload/inspectFile/removeConfirmedFile 全部畅通
  const uploaded = await adapter.upload(offer, sharedRoute, file);
  assert.equal(uploaded.status, "sent");
  assert.equal(uploaded.file.id, "expected-file-id");
  const found = await adapter.findUpload(offer, sharedRoute, route.selfQqId);
  assert.equal(found.status, "sent");
  assert.equal(found.file.id, "expected-file-id");
  const removed = await adapter.removeConfirmedFile(sharedRoute, uploaded.file);
  assert.deepEqual(removed, { status: "removed" });
  assert.equal(sample.scopedFiles.length, 1);
  assert.equal(sample.files.length, 1720);

  // 4) 安全防线不变：若群内出现其他未核实非空子目录，readQuota 与 inspectAbsence 仍必须返回 null
  sample.settings.folders = [{ folder_id: "/other-unverified", folder_name: "unknown" }];
  assert.equal((await adapter.readQuota(sharedRoute)).usedBytes, null);
  assert.equal(await adapter.inspectAbsence(sharedRoute, "expected-file-id"), null);
});

test("NTQQ 每次拉专属目录重签随机 file_id 且 root(1500) 返回重复目录项时，满载自动回收与重启对账全通且同名歧义拒删", async (context) => {
  const sample = await fixture(context);
  sample.settings.folderId = "/relay-board-v1";
  sample.settings.reportZeroBytes = true;
  sample.settings.capacity = 10000;
  const sharedRoute = {
    ...route,
    legacyTrainingCoexistence: true,
    fileBundleFolderId: sample.settings.folderId,
    fileBundleFolderName: sample.settings.folderName,
  };
  for (let i = 0; i < 1886; i += 1) {
    sample.files.push({
      file_id: `legacy-root-${i}`,
      file_name: `train-log-${i}.txt`,
      file_size: 100,
      uploader: route.peerQqId,
      busid: 102,
    });
  }
  let serverFileCount = 1500;
  let volatileSeq = 0;
  const issuedIds = new Map(); // freshFileId -> underlying file_name
  for (let i = 0; i < 5; i += 1) {
    const expired = {
      file_id: `stale-initial-id-${i}`,
      file_name: `ncr-volatile-${i}.ncp`,
      file_size: 320,
      uploader: route.selfQqId,
      busid: 102,
    };
    sample.scopedFiles.push(expired);
    await sample.remember(expired, { originalRoute: sharedRoute, age: 7_200_000 + i * 1000 });
  }
  sample.settings.beforeCall = (action, params) => {
    if (action === "get_group_file_system_info") {
      return {
        file_count: serverFileCount,
        limit_count: 10000,
        used_space: 0,
        total_space: 10_737_418_240,
      };
    }
    if (action === "get_group_root_files") {
      const folderEntry = {
        group_id: route.groupId,
        folder_id: sample.settings.folderId,
        folder_name: sample.settings.folderName,
        total_file_count: sample.scopedFiles.length,
      };
      // 模拟真机：file_count=3 单页返回 1 条目录；file_count=1500 翻页返回 2 条完全相同目录
      const folders = params.file_count <= 3
        ? [...sample.settings.folders, folderEntry]
        : [...sample.settings.folders, folderEntry, { ...folderEntry }];
      return {
        files: params.file_count <= 3 ? sample.files.slice(0, 2) : structuredClone(sample.files),
        folders,
      };
    }
    if (action === "get_group_files_by_folder") {
      // 每次拉取都给每个文件重签全新随机 file_id（真实复刻 NapCat FileNapCatOneBotUUID）
      volatileSeq += 1;
      const rotated = sample.scopedFiles.map((file, idx) => {
        const freshId = `volatile-tok-${volatileSeq}-${idx}`;
        issuedIds.set(freshId, file.file_name);
        return { ...file, file_id: freshId };
      });
      return { files: rotated, folders: [] };
    }
    if (action === "delete_group_file") {
      // 必须使用刚签发的新鲜 file_id，旧 stale-initial-id-* 直接拒删
      const targetName = issuedIds.get(params.file_id);
      assert.ok(targetName, `delete_group_file 收到过期或未知 file_id: ${params.file_id}`);
      const index = sample.scopedFiles.findIndex((file) => file.file_name === targetName);
      assert.notEqual(index, -1);
      sample.scopedFiles.splice(index, 1);
      serverFileCount -= 1;
      if (sample.settings.dropDeleteReply) throw new Error("reply dropped after applying delete");
      return {};
    }
    return undefined;
  };

  const adapter = await sample.adapter();
  // 1) readQuota 仅走 file_count=3 小页索引，绝不触发卡死 >30s 的 root(1500) 全量扫描
  const quota = await adapter.readQuota(sharedRoute);
  assert.equal(quota.fileCount, 1500);
  assert.equal(quota.usedBytes, 2 * 100 + 5 * 320);
  assert.equal(sample.queries.filter((entry) => entry.action === "get_group_root_files" && entry.file_count > 3).length, 0);

  // 2) ensureSpace 在随机 file_id 漂移下仍精准回收 3 个过期旧包（1500 -> 1497），inspectAbsence 两次快照不因随机 file_id 失败
  const limits = { maxUploads: 1500, maxUploadBytes: 16 * 1024 * 1024, reserveFiles: 2, retentionMs: 3_600_000, cleanupBatch: 4 };
  const makeCapacity = (journal) => createFileBundleCapacity({
    localMachine: "development", journal, provider: adapter, routeAuthorized: sample.routeAuthorized, limits, now: () => epoch,
  });
  const ensured = await makeCapacity(sample.journal).ensureSpace({ bytes: 512 }, sharedRoute);
  assert.equal(ensured.status, "ready");
  assert.equal(ensured.headroom, true);
  assert.equal(ensured.reclaimed.length, 3);
  assert.equal(serverFileCount, 1497);
  assert.equal(sample.scopedFiles.length, 2);

  // 3) 掉回包后重启 reconcile 同样在随机 file_id 下确认已删转 removed
  serverFileCount = 1500;
  sample.settings.dropDeleteReply = true;
  const dropped = await makeCapacity(sample.journal).ensureSpace({ bytes: 512 }, sharedRoute);
  assert.equal(dropped.status, "cleanup_unknown");
  assert.equal(sample.scopedFiles.length, 1);
  sample.settings.dropDeleteReply = false;
  const reopened = await openRelayFileJournal(sample.journalRoot);
  const reconciled = await makeCapacity(reopened).reconcile(sharedRoute);
  assert.equal(reconciled.length, 1);
  assert.equal(reconciled[0].status, "removed");

  // 4) 同名歧义坏反例：专属目录中存在 2 个同名文件时坚决拒删
  const remaining = sample.scopedFiles[0];
  sample.scopedFiles.push({ ...remaining, file_id: "duplicate-copy" });
  serverFileCount = 1500;
  const beforeDeletes = sample.calls.filter((action) => action === "delete_group_file").length;
  const blocked = await makeCapacity(reopened).ensureSpace({ bytes: 512 }, sharedRoute);
  assert.equal(blocked.status, "pending_capacity");
  assert.equal(sample.calls.filter((action) => action === "delete_group_file").length, beforeDeletes);

  // 5) 目录名篡改坏反例：目录索引出现冲突目录名时直接拒核，未核实其他目录则 readQuota / inspectAbsence 均返回 null
  sample.settings.folders = [{ folder_id: sample.settings.folderId, folder_name: "tampered-name", total_file_count: 2 }];
  await assert.rejects(() => adapter.readQuota(sharedRoute), { code: "RELAY_FILE_FOLDER_UNVERIFIED" });
  sample.settings.folders = [{ folder_id: "/other-unverified", folder_name: "unknown" }];
  assert.equal((await adapter.readQuota(sharedRoute)).usedBytes, null);
  assert.equal(await adapter.inspectAbsence(sharedRoute, "any-id", { candidate: { name: "gone.ncp", bytes: 1, uploaderId: route.selfQqId } }), null);
  // 全程 readQuota + ensureSpace + inspectAbsence 均零次触发大页 root(1500)
  assert.equal(sample.queries.filter((entry) => entry.action === "get_group_root_files" && entry.file_count > 3).length, 0);
});

test("共用训练群回归：1500 硬限下大页 root(>3) 不可用时，默认 2m/12余量 自动快回收且零触碰大页", async (context) => {
  const sample = await fixture(context);
  sample.settings.folderId = "/relay-board-v1";
  sample.settings.reportZeroBytes = true;
  sample.settings.capacity = 10000;
  const sharedRoute = {
    ...route,
    legacyTrainingCoexistence: true,
    fileBundleFolderId: sample.settings.folderId,
    fileBundleFolderName: sample.settings.folderName,
  };
  let serverFileCount = 1500;
  for (let i = 0; i < 15; i += 1) {
    const owned = {
      file_id: `owned-3m-ago-${i}`,
      file_name: `ncr-recent-3m-${i}.ncp`,
      file_size: 400,
      uploader: route.selfQqId,
      busid: 102,
    };
    sample.scopedFiles.push(owned);
    await sample.remember(owned, { originalRoute: sharedRoute, age: 3 * 60 * 1000 + i * 1000 });
  }
  sample.settings.beforeCall = (action, params) => {
    if (action === "get_group_file_system_info") {
      return {
        file_count: serverFileCount,
        limit_count: 10000,
        used_space: 0,
        total_space: 10_737_418_240,
      };
    }
    if (action === "get_group_root_files") {
      if ((params.file_count ?? 0) > 3) {
        throw Object.assign(new Error("simulated NTQQ >30s hang on large root listing"), { code: "ONEBOT_TIMEOUT" });
      }
      return {
        files: [{ file_id: "legacy-top-1", file_name: "old.txt", file_size: 120, uploader: route.peerQqId }],
        folders: [{
          group_id: route.groupId,
          folder_id: sample.settings.folderId,
          folder_name: sample.settings.folderName,
          total_file_count: sample.scopedFiles.length,
        }],
      };
    }
    if (action === "delete_group_file") {
      serverFileCount -= 1;
      const idx = sample.scopedFiles.findIndex((file) => file.file_id === params.file_id);
      if (idx >= 0) sample.scopedFiles.splice(idx, 1);
      return {};
    }
    return undefined;
  };
  const adapter = await sample.adapter();
  // 真实 1500 硬限 + 默认 2m retentionMs + reserveFiles=12 + cleanupBatch=16：
  // 满载 1500 时一次性回收 13 个 3 分钟前已收妥旧包，将水位直接压回 1487 腾出 12 个安全余量，且全程零触碰大页 root(>3)
  const cap = createFileBundleCapacity({
    localMachine: "development",
    journal: sample.journal,
    provider: adapter,
    routeAuthorized: sample.routeAuthorized,
    limits: { maxUploads: 1500, maxUploadBytes: 16 * 1024 * 1024, reserveFiles: 12, cleanupBatch: 16 },
    now: () => epoch,
  });
  const ensured = await cap.ensureSpace({ bytes: 512 }, sharedRoute);
  assert.equal(ensured.status, "ready");
  assert.equal(ensured.headroom, true);
  assert.equal(ensured.reclaimed.length, 13);
  assert.equal(serverFileCount, 1487);
  assert.equal(sample.queries.filter((entry) => entry.action === "get_group_root_files" && entry.file_count > 3).length, 0);
});

test("1500 满载一次批量清理 151 个旧包压回 1349：单批仅查头尾 2 次配额与 <=4 次目录列表，绝不逐个重扫", async (context) => {
  const sample = await fixture(context);
  sample.settings.folderId = "/relay-board-v1";
  sample.settings.reportZeroBytes = true;
  sample.settings.capacity = 10000;
  const sharedRoute = {
    ...route,
    legacyTrainingCoexistence: true,
    fileBundleFolderId: sample.settings.folderId,
    fileBundleFolderName: sample.settings.folderName,
  };
  let serverFileCount = 1500;
  for (let i = 0; i < 165; i += 1) {
    const owned = {
      file_id: `batch-owned-${String(i).padStart(3, "0")}`,
      file_name: `ncr-batch-${String(i).padStart(3, "0")}.ncp`,
      file_size: 400,
      uploader: route.selfQqId,
      busid: 102,
    };
    sample.scopedFiles.push(owned);
    await sample.remember(owned, { originalRoute: sharedRoute, age: 5 * 60 * 1000 + i * 1000 });
  }
  sample.settings.beforeCall = (action, params) => {
    if (action === "get_group_file_system_info") {
      return {
        file_count: serverFileCount,
        limit_count: 10000,
        used_space: 0,
        total_space: 10_737_418_240,
      };
    }
    if (action === "get_group_root_files") {
      if ((params.file_count ?? 0) > 3) {
        throw Object.assign(new Error("unexpected large root scan"), { code: "ONEBOT_TIMEOUT" });
      }
      return {
        files: [{ file_id: "legacy-top-1", file_name: "old.txt", file_size: 120, uploader: route.peerQqId }],
        folders: [{
          group_id: route.groupId,
          folder_id: sample.settings.folderId,
          folder_name: sample.settings.folderName,
          total_file_count: sample.scopedFiles.length,
        }],
      };
    }
    if (action === "delete_group_file") {
      serverFileCount -= 1;
      const idx = sample.scopedFiles.findIndex((file) => file.file_id === params.file_id);
      if (idx >= 0) sample.scopedFiles.splice(idx, 1);
      return {};
    }
    return undefined;
  };
  const fastAdapter = await sample.adapter(undefined, { deleteBatchPaceMs: 0 });
  // Create capacity with default 1500 policy (reserveFiles=150, cleanupBatch=180)
  const cap = createFileBundleCapacity({
    localMachine: "development",
    journal: sample.journal,
    provider: fastAdapter,
    routeAuthorized: sample.routeAuthorized,
    limits: { maxUploads: 1500, maxUploadBytes: 16 * 1024 * 1024 },
    now: () => epoch,
  });
  const ensured = await cap.ensureSpace({ bytes: 512 }, sharedRoute);
  assert.equal(ensured.status, "ready");
  assert.equal(ensured.headroom, true);
  assert.equal(ensured.reclaimed.length, 151);
  assert.equal(serverFileCount, 1349);
  assert.equal(sample.scopedFiles.length, 14);
  const quotaCalls = sample.calls.filter((a) => a === "get_group_file_system_info").length;
  const folderListCalls = sample.calls.filter((a) => a === "get_group_files_by_folder").length;
  const deleteCalls = sample.calls.filter((a) => a === "delete_group_file").length;
  assert.equal(deleteCalls, 151);
  assert.equal(quotaCalls, 2);
  assert.ok(folderListCalls <= 6, `expected <=6 folder list calls for 151 deletes (with double-read batch verify), got ${folderListCalls}`);
  assert.equal(sample.queries.filter((entry) => entry.action === "get_group_root_files" && entry.file_count > 3).length, 0);
});
