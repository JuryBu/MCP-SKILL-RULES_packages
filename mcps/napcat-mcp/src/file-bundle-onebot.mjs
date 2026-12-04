import fs from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import { pinnedFileBundleFolderId as pinnedFolderId } from "./file-bundle-route-scope.mjs";

const decimal = /^[0-9]+$/u;
const positiveId = /^[1-9][0-9]{0,31}$/u;
const folderIndexPageSize = 3;

function issue(code, message) {
  throw Object.assign(new Error(message), { code });
}

function unsigned(value) {
  if (typeof value === "string" && decimal.test(value)) value = Number(value);
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function id(value) {
  if (typeof value === "number" && (!Number.isSafeInteger(value) || value < 1)) return "";
  return (typeof value === "number" || typeof value === "string") && positiveId.test(String(value)) ? String(value) : "";
}

function groupFile(raw) {
  const fileId = typeof raw?.file_id === "string" ? raw.file_id : "";
  const name = typeof raw?.file_name === "string" ? raw.file_name : "";
  const uploaderId = id(raw?.uploader ?? raw?.uploader_id);
  const bytes = unsigned(raw?.file_size ?? raw?.size);
  if (!fileId || fileId.length > 512 || /[\s\u0000-\u001f]/u.test(fileId)
    || !name || Buffer.byteLength(name) > 255 || !uploaderId || bytes === null) return null;
  return { id: fileId, name, uploaderId, bytes, busId: unsigned(raw.busid) };
}

function sameFile(file, expected, ignoreId = false) {
  return typeof file?.id === "string" && file.id.length > 0
    && (ignoreId || file.id === expected.id)
    && file?.name === expected.name
    && file?.bytes === expected.bytes
    && file?.uploaderId === expected.uploaderId;
}

function dedupeIdenticalFolders(folders) {
  if (!Array.isArray(folders)) return folders;
  const seen = new Set();
  const result = [];
  for (const folder of folders) {
    const key = typeof folder?.folder_id === "string"
      ? JSON.stringify([folder.folder_id, folder.folder_name ?? null, unsigned(folder.total_file_count), folder.group_id == null ? null : id(folder.group_id)])
      : null;
    if (key !== null) {
      if (seen.has(key)) continue;
      seen.add(key);
    }
    result.push(folder);
  }
  return result;
}

function uploadUnconfirmedReason(error) {
  if (error?.code === "ONEBOT_TIMEOUT") return "onebot_upload_timeout";
  if (error?.code === "ONEBOT_NETWORK_ERROR") return "onebot_upload_network_error";
  if (error?.code === "ONEBOT_INVALID_JSON") return "onebot_upload_invalid_response";
  if (error?.code === "ONEBOT_HTTP_ERROR") {
    const status = error.details?.status;
    return Number.isInteger(status) && status >= 100 && status <= 599
      ? `onebot_upload_http_${status}` : "onebot_upload_http_error";
  }
  if (error?.code === "ONEBOT_ACTION_FAILED") {
    const retcode = error.details?.retcode;
    return (typeof retcode === "number" || typeof retcode === "string") && /^-?[0-9]{1,6}$/u.test(String(retcode))
      ? `onebot_upload_retcode_${retcode}` : "onebot_upload_action_failed";
  }
  return "onebot_upload_unconfirmed";
}

function isCompleteFileList(listed, expectedCount) {
  return expectedCount === listed.all.length
    && listed.identities.length === listed.all.length
    && new Set(listed.identities.map((file) => file.id)).size === listed.all.length;
}

function isCompleteRoot(listed, expectedCount) {
  return isCompleteFileList(listed, expectedCount) && Array.isArray(listed.folders) && !listed.folders.length;
}

function completeScopedInventory(root, scoped, fileCount) {
  if (!Array.isArray(root.folders) || root.folders.some((folder) => folder?.folder_id !== scoped.folderId
    && (typeof folder?.folder_id !== "string" || !folder.folder_id || unsigned(folder.total_file_count) !== 0))
    || !isCompleteFileList(root, fileCount - scoped.expectedFileCount)) {
    return null;
  }
  const combined = [...root.identities, ...scoped.identities];
  return new Set(combined.map((file) => file.id)).size === fileCount ? combined : null;
}

function withDeadline(parent, timeoutMs) {
  const controller = new AbortController();
  const cancel = () => controller.abort(parent.reason);
  if (parent?.aborted) cancel();
  else parent?.addEventListener("abort", cancel, { once: true });
  const timer = setTimeout(() => controller.abort(Object.assign(new Error("群文件下载超时"), {
    code: "RELAY_FILE_DOWNLOAD_TIMEOUT",
  })), timeoutMs);
  timer.unref();
  return {
    signal: controller.signal,
    close() {
      clearTimeout(timer);
      parent?.removeEventListener("abort", cancel);
    },
  };
}

async function writeChunk(output, chunk, signal) {
  let offset = 0;
  while (offset < chunk.length) {
    signal?.throwIfAborted();
    const { bytesWritten } = await output.write(chunk, offset, chunk.length - offset, null);
    if (!bytesWritten) issue("RELAY_FILE_DOWNLOAD_WRITE_FAILED", "写入临时文件未推进");
    offset += bytesWritten;
  }
}

async function confirmLocalChild(root, localPath, allowMissing) {
  if (typeof localPath !== "string" || !path.isAbsolute(localPath)) {
    issue("RELAY_FILE_LOCAL_PATH_DENIED", "文件路径须位于本机私有运输目录");
  }
  const parent = await fs.realpath(path.dirname(localPath));
  const relative = path.relative(root, parent);
  if (relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative)) {
    issue("RELAY_FILE_LOCAL_PATH_DENIED", "文件路径不在本机私有运输目录");
  }
  const exact = path.join(parent, path.basename(localPath));
  if (!allowMissing && !(await fs.lstat(exact)).isFile()) {
    issue("RELAY_FILE_LOCAL_PATH_DENIED", "上传只接受本机封存的普通文件");
  }
  return exact;
}

export async function createFileBundleOneBot({
  workRoot, callOneBot, routeAuthorized, downloadOrigins = [], fileCountLimit = 1500, fetchImpl = fetch,
  downloadTimeoutMs = 60_000, uploadTimeoutMs = 45_000, deleteBatchPaceMs = 60,
}) {
  if (!Number.isSafeInteger(fileCountLimit) || fileCountLimit < 1 || fileCountLimit > 4096) {
    issue("RELAY_FILE_SCAN_LIMIT_INVALID", "群文件扫描上限无效");
  }
  if (!Number.isSafeInteger(downloadTimeoutMs) || downloadTimeoutMs < 1 || downloadTimeoutMs > 600_000) {
    issue("RELAY_FILE_DOWNLOAD_LIMIT_INVALID", "群文件下载期限无效");
  }
  if (!Number.isSafeInteger(uploadTimeoutMs) || uploadTimeoutMs < 1 || uploadTimeoutMs > 600_000) {
    issue("RELAY_FILE_UPLOAD_LIMIT_INVALID", "群文件上传期限无效");
  }
  if (!Number.isSafeInteger(deleteBatchPaceMs) || deleteBatchPaceMs < 0 || deleteBatchPaceMs > 5000) {
    issue("RELAY_FILE_DELETE_PACE_INVALID", "群文件批量清理间隔无效");
  }
  const root = await fs.realpath(workRoot);
  const origins = new Set(downloadOrigins);

  async function checked(route, purpose, signal) {
    signal?.throwIfAborted();
    pinnedFolderId(route);
    const allowed = id(route?.groupId) && await routeAuthorized(route, purpose, { signal }) === true;
    signal?.throwIfAborted();
    if (!allowed) issue("RELAY_FILE_ROUTE_DENIED", "原群文件路线当前未获准");
  }

  function parseFileList(result) {
    if (!Array.isArray(result?.files) || result.files.length > fileCountLimit) {
      issue("RELAY_FILE_LIST_UNKNOWN", "群文件列表缺失或超出扫描上限");
    }
    return { all: result.files, identities: result.files.map(groupFile).filter(Boolean), folders: result.folders };
  }

  let groupFileTail = Promise.resolve();

  function callGroupFiles(route, operation, action, params, signal, timeoutMs) {
    const result = groupFileTail.then(async () => {
      signal?.throwIfAborted();
      await checked(route, operation, signal);
      return callOneBot(action, params, { signal, ...(timeoutMs === undefined ? {} : { timeoutMs }) });
    });
    groupFileTail = result.then(() => undefined, () => undefined);
    return result;
  }

  function hasUnverifiedOtherFolders(folders, scopedFolderId) {
    return !Array.isArray(folders) || folders.some((folder) => folder?.folder_id !== scopedFolderId
      && (typeof folder?.folder_id !== "string" || !folder.folder_id || unsigned(folder.total_file_count) !== 0));
  }

  function hasConsistentScopedFolder(folders, route, scopedFolderId) {
    if (!Array.isArray(folders)) return false;
    const matched = folders.filter((folder) => folder?.folder_id === scopedFolderId);
    return matched.length > 0 && matched.every((folder) => folder?.folder_name === route.fileBundleFolderName
      && (folder?.group_id == null || id(folder.group_id) === route.groupId));
  }

  function parseLooseRootInventory(raw) {
    if (!Array.isArray(raw?.files)) return null;
    const byId = new Map();
    for (const item of raw.files) {
      const parsed = groupFile(item);
      if (!parsed) continue;
      if (!byId.has(parsed.id)) byId.set(parsed.id, parsed);
    }
    return { all: raw.files, byId };
  }

  async function rootFilesRaw(route, signal, count = fileCountLimit) {
    return callGroupFiles(route, "list", "get_group_root_files", {
      group_id: route.groupId, file_count: count,
    }, signal);
  }

  async function rootFiles(route, signal, count = fileCountLimit) {
    return parseFileList(await rootFilesRaw(route, signal, count));
  }

  async function fetchScopedFolderIndex(route, signal, folderId) {
    const indexCount = Math.min(fileCountLimit, folderIndexPageSize);
    const rawIndex = await rootFilesRaw(route, signal, indexCount);
    if (!Array.isArray(rawIndex?.folders) || rawIndex.folders.length > fileCountLimit) {
      issue("RELAY_FILE_FOLDER_UNVERIFIED", "群文件目录索引的单页范围异常");
    }
    let folders = rawIndex.folders;
    let rawRoot = rawIndex;
    if (indexCount < fileCountLimit && !folders.some((folder) => folder?.folder_id === folderId)) {
      const rawFull = await rootFilesRaw(route, signal, fileCountLimit);
      if (!Array.isArray(rawFull?.folders) || rawFull.folders.length > fileCountLimit) {
        issue("RELAY_FILE_FOLDER_UNVERIFIED", "群文件目录索引异常");
      }
      folders = Array.isArray(rawFull.files) && rawFull.files.length > folderIndexPageSize
        ? dedupeIdenticalFolders(rawFull.folders) : rawFull.folders;
      rawRoot = rawFull;
    }
    return { rawRoot, folders };
  }

  async function scopedFiles(route, signal, rootListing) {
    const folderId = pinnedFolderId(route);
    if (!folderId) return rootListing ?? await rootFiles(route, signal);
    let folders = rootListing?.folders;
    if (!Array.isArray(folders)) {
      ({ folders } = await fetchScopedFolderIndex(route, signal, folderId));
    }
    const matches = Array.isArray(folders) ? folders.filter((folder) => folder?.folder_id === folderId) : [];
    const expectedFileCount = unsigned(matches[0]?.total_file_count);
    if (matches.length !== 1 || matches[0].folder_name !== route.fileBundleFolderName
      || (matches[0].group_id != null && id(matches[0].group_id) !== route.groupId)
      || expectedFileCount === null || expectedFileCount > fileCountLimit) {
      issue("RELAY_FILE_FOLDER_UNVERIFIED", "未能核实本次群文件目录及文件数");
    }
    const scoped = parseFileList(await callGroupFiles(route, "list", "get_group_files_by_folder", {
      group_id: route.groupId, folder_id: folderId,
      file_count: Math.min(fileCountLimit, Math.max(folderIndexPageSize, expectedFileCount + 1)),
    }, signal));
    if (!isCompleteRoot(scoped, expectedFileCount)
      || scoped.all.some((file) => file?.group_id != null && id(file.group_id) !== route.groupId)) {
      issue("RELAY_FILE_FOLDER_UNVERIFIED", "本次群文件目录清单不完整");
    }
    return { ...scoped, expectedFileCount, folderId };
  }

  async function readQuota(route, { signal } = {}) {
    const raw = await callGroupFiles(route, "quota", "get_group_file_system_info", { group_id: route.groupId }, signal);
    const fileCount = unsigned(raw?.file_count);
    let usedBytes = unsigned(raw?.used_space);
    const folderId = pinnedFolderId(route);
    if (!(usedBytes > 0) && (fileCount > 0 || folderId)) {
      if (!folderId) {
        const rootListing = await rootFiles(route, signal);
        usedBytes = isCompleteRoot(rootListing, fileCount)
          ? unsigned(rootListing.identities.reduce((sum, file) => sum + file.bytes, 0)) : null;
      } else {
        const { rawRoot, folders } = await fetchScopedFolderIndex(route, signal, folderId);
        const scoped = await scopedFiles(route, signal, { folders });
        if (hasUnverifiedOtherFolders(folders, scoped.folderId)
          || !hasConsistentScopedFolder(folders, route, scoped.folderId)) {
          usedBytes = null;
        } else {
          const loose = parseLooseRootInventory(rawRoot);
          if (!loose) {
            usedBytes = null;
          } else {
            const merged = new Map(loose.byId);
            for (const f of scoped.identities) merged.set(f.id, f);
            usedBytes = unsigned([...merged.values()].reduce((sum, file) => sum + file.bytes, 0));
          }
        }
      }
    }
    return {
      fileCount,
      fileCapacity: unsigned(raw?.limit_count),
      usedBytes,
      totalBytes: unsigned(raw?.total_space),
    };
  }

  async function findUpload(offer, route, uploaderId, { signal, fileId } = {}) {
    const { all, identities } = await scopedFiles(route, signal);
    const matches = identities.filter((file) => file.uploaderId === uploaderId
      && file.bytes === offer.bytes && file.name === offer.name && (fileId === undefined || file.id === fileId));
    return matches.length === 1 && all.filter((raw) => raw?.file_id === matches[0].id).length === 1
      ? { status: "sent", file: matches[0] } : { status: "unknown" };
  }

  async function upload(offer, route, localBundle, { signal } = {}) {
    let file;
    try {
      file = await confirmLocalChild(root, localBundle, false);
      if ((await fs.stat(file)).size !== offer.bytes) return { status: "not_sent", reason: "local_size_changed" };
    } catch {
      return { status: "not_sent", reason: "local_upload_source_unavailable" };
    }
    let folderId;
    try {
      await checked(route, "upload", signal);
      folderId = pinnedFolderId(route);
      if (folderId) {
        await scopedFiles(route, signal);
        await checked(route, "upload", signal);
      }
    } catch (error) {
      return { status: "not_sent", reason: error?.code === "RELAY_FILE_FOLDER_UNVERIFIED"
        ? "upload_folder_unverified" : "route_changed" };
    }
    let result;
    try {
      result = await callGroupFiles(route, "upload", "upload_group_file", {
        group_id: route.groupId, file, name: offer.name,
        ...(folderId ? { folder: folderId, upload_file: true } : {}),
      }, signal, uploadTimeoutMs);
    } catch (error) {
      if (error?.code === "RELAY_FILE_ROUTE_DENIED") return { status: "not_sent", reason: "route_changed" };
      return { status: "unknown", reason: uploadUnconfirmedReason(error) };
    }
    const fileId = typeof result?.file_id === "string" && result.file_id ? result.file_id : undefined;
    try {
      const located = await findUpload(offer, route, route.selfQqId, { signal, fileId });
      return located.status === "sent" ? located : { status: "unknown", reason: "upload_reply_not_visible_in_scope" };
    } catch {
      return { status: "unknown", reason: "upload_reply_scope_unverified" };
    }
  }

  function matchFileInListing(listing, route, fileId, candidate) {
    const { all, identities } = listing;
    const matches = identities.filter((file) => file.id === fileId);
    if (matches.length === 1 && all.filter((raw) => raw?.file_id === fileId).length === 1) {
      return matches[0];
    }
    if (pinnedFolderId(route) && candidate
      && typeof candidate.name === "string" && candidate.name
      && typeof candidate.uploaderId === "string" && candidate.uploaderId
      && Number.isSafeInteger(candidate.bytes) && candidate.bytes >= 0) {
      const byMeta = identities.filter((file) => file.uploaderId === candidate.uploaderId
        && file.name === candidate.name && file.bytes === candidate.bytes);
      if (byMeta.length === 1
        && all.filter((raw) => raw?.file_name === candidate.name).length === 1) {
        return byMeta[0];
      }
    }
    return null;
  }

  async function listScopeSnapshot(route, { signal } = {}) {
    const listing = await scopedFiles(route, signal);
    return { ...listing, folderId: pinnedFolderId(route) };
  }

  async function inspectFile(route, fileId, { signal, candidate, snapshot } = {}) {
    const listing = snapshot ?? await scopedFiles(route, signal);
    return matchFileInListing(listing, route, fileId, candidate);
  }

  async function downloadToPrivateFile(offer, route, expected, localDestination, signal) {
    const destination = await confirmLocalChild(root, localDestination, true);
    const scoped = pinnedFolderId(route) !== null;
    if (expected?.uploaderId !== route.peerQqId || expected.name !== offer.name || expected.bytes !== offer.bytes) {
      issue("RELAY_FILE_OBSERVATION_CHANGED", "原群内文件观察与可信预告不符");
    }
    const live = scoped ? (await findUpload(offer, route, route.peerQqId, { signal })).file
      : await inspectFile(route, expected.id, { signal });
    if (!live || (!scoped && !sameFile(live, expected))) {
      issue("RELAY_FILE_OBSERVATION_CHANGED", "群内文件身份在下载前变化");
    }
    const data = await callGroupFiles(route, "download", "get_group_file_url", {
      group_id: route.groupId, file_id: live.id, ...(live.busId === null ? {} : { busid: live.busId }),
    }, signal);
    let url;
    try {
      url = new URL(data?.url ?? "");
    } catch {
      issue("RELAY_FILE_URL_INVALID", "群文件未返回有效下载地址");
    }
    if (!["https:", "http:"].includes(url.protocol) || url.username || url.password || !origins.has(url.origin)) {
      issue("RELAY_FILE_URL_DENIED", "群文件下载地址未列入本机许可来源");
    }
    await checked(route, "download", signal);
    const response = await fetchImpl(url, { redirect: "error", signal });
    if (!response.ok || !response.body) {
      await response.body?.cancel().catch(() => {});
      issue("RELAY_FILE_DOWNLOAD_FAILED", "群文件下载未返回有效数据");
    }
    const stream = Readable.fromWeb(response.body);
    let output;
    let written = 0;
    let saved = false;
    const digest = createHash("sha256");
    try {
      output = await fs.open(destination, "wx", 0o600);
      try {
        for await (const chunk of stream) {
          written += chunk.length;
          if (written > offer.bytes) issue("RELAY_FILE_SIZE_LIMIT", "下载字节超过可信预告");
          await writeChunk(output, chunk, signal);
          digest.update(chunk);
        }
        if (written !== offer.bytes || digest.digest("hex") !== offer.sha256) {
          issue("RELAY_FILE_DOWNLOAD_MISMATCH", "群文件内容与可信预告不符");
        }
        await output.sync();
      } finally {
        await output.close();
      }
      saved = true;
    } finally {
      stream.destroy();
      if (output && !saved) await fs.unlink(destination).catch(() => {});
    }
  }

  async function download(offer, route, expected, localDestination, { signal } = {}) {
    const pending = withDeadline(signal, downloadTimeoutMs);
    try {
      await downloadToPrivateFile(offer, route, expected, localDestination, pending.signal);
    } finally {
      pending.close();
    }
  }

  async function inspectAbsence(route, fileId, { signal, candidate } = {}) {
    function identity(identities, ignoreVolatileId = false) {
      return JSON.stringify(identities.map((file) => JSON.stringify(ignoreVolatileId
        ? { name: file.name, uploaderId: file.uploaderId, bytes: file.bytes, busId: file.busId }
        : file)).sort());
    }
    const scopedFolderId = pinnedFolderId(route);
    if (scopedFolderId) {
      async function inspectSharedInventory() {
        const { rawRoot, folders } = await fetchScopedFolderIndex(route, signal, scopedFolderId);
        if (!Array.isArray(rawRoot?.files) || !Array.isArray(folders)) return null;
        if (rawRoot.files.some((raw) => raw?.file_id === fileId)) return false;
        const scoped = await scopedFiles(route, signal, { folders });
        if (hasUnverifiedOtherFolders(folders, scoped.folderId)
          || !hasConsistentScopedFolder(folders, route, scoped.folderId)) return null;
        if (scoped.all.some((raw) => raw?.file_id === fileId)) return false;
        if (candidate && (scoped.identities.some((file) => file.uploaderId === candidate.uploaderId
          && file.name === candidate.name && file.bytes === candidate.bytes)
          || scoped.all.some((raw) => raw?.file_name === candidate.name))) return false;
        await checked(route, "quota", signal);
        const raw = await callGroupFiles(route, "quota", "get_group_file_system_info", { group_id: route.groupId }, signal);
        if (rawRoot.files.length <= fileCountLimit) {
          const rootListing = parseFileList({ ...rawRoot, folders });
          const complete = completeScopedInventory(rootListing, scoped, unsigned(raw?.file_count));
          if (complete) return complete;
        }
        return scoped.identities;
      }
      const first = await inspectSharedInventory();
      if (!first) return first;
      const second = await inspectSharedInventory();
      if (!second) return second;
      return identity(first, true) === identity(second, true) ? true : null;
    }
    const first = await rootFiles(route, signal);
    if (first.all.some((raw) => raw?.file_id === fileId)) return false;
    const firstQuota = await readQuota(route, { signal });
    if (!isCompleteRoot(first, firstQuota.fileCount)) return null;
    const second = await rootFiles(route, signal);
    if (second.all.some((raw) => raw?.file_id === fileId)) return false;
    const secondQuota = await readQuota(route, { signal });
    return isCompleteRoot(second, secondQuota.fileCount) && JSON.stringify(firstQuota) === JSON.stringify(secondQuota)
      && identity(first.identities) === identity(second.identities) ? true : null;
  }

  async function removeConfirmedFile(route, proven, { signal, allowVolatileId = false } = {}) {
    if (proven?.uploaderId !== route.selfQqId) return { status: "not_sent" };
    const scoped = pinnedFolderId(route) !== null;
    const relocate = scoped && allowVolatileId === true;
    let current;
    try {
      current = await inspectFile(route, proven.id, { signal, candidate: relocate ? proven : undefined });
      if (!sameFile(current, proven, relocate)) return { status: "not_sent" };
      await checked(route, "delete", signal);
    } catch {
      return { status: "not_sent" };
    }
    try {
      await callGroupFiles(route, "delete", "delete_group_file", { group_id: route.groupId, file_id: current.id }, signal);
      return await inspectAbsence(route, current.id, { signal, candidate: scoped ? proven : undefined }) === true
        ? { status: "removed" } : { status: "unknown" };
    } catch {
      return { status: "unknown" };
    }
  }

  async function paceDelete(paceIndex, signal) {
    if (!(paceIndex > 0 && deleteBatchPaceMs > 0)) return;
    signal?.throwIfAborted();
    await new Promise((resolve, reject) => {
      const onAbort = () => {
        clearTimeout(timer);
        reject(signal.reason);
      };
      const timer = setTimeout(() => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      }, deleteBatchPaceMs);
      timer.unref?.();
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  async function deleteConfirmedFromSnapshot(route, proven, liveFile, { signal, allowVolatileId = false, paceIndex = 0 } = {}) {
    if (proven?.uploaderId !== route.selfQqId) return { status: "not_sent" };
    const scoped = pinnedFolderId(route) !== null;
    const relocate = scoped && allowVolatileId === true;
    try {
      if (!sameFile(liveFile, proven, relocate)) return { status: "not_sent" };
      await checked(route, "delete", signal);
      await paceDelete(paceIndex, signal);
    } catch (error) {
      if (signal?.aborted) throw error;
      return { status: "not_sent" };
    }
    try {
      await callGroupFiles(route, "delete", "delete_group_file", { group_id: route.groupId, file_id: liveFile.id }, signal);
      return { status: "removed_deferred", deletedId: liveFile.id };
    } catch (error) {
      if (signal?.aborted) throw error;
      return { status: "unknown" };
    }
  }

  async function verifyBatchAbsence(route, entries, { signal } = {}) {
    const results = new Map();
    if (!Array.isArray(entries) || entries.length === 0) return { verified: true, results };
    const scopedFolderId = pinnedFolderId(route);
    const snapIdentity = (identities, ignoreVolatileId = false) => JSON.stringify(
      identities.map((file) => JSON.stringify(ignoreVolatileId
        ? { name: file.name, uploaderId: file.uploaderId, bytes: file.bytes, busId: file.busId }
        : file)).sort(),
    );
    if (scopedFolderId) {
      const readScopedSnap = async () => {
        const { rawRoot, folders } = await fetchScopedFolderIndex(route, signal, scopedFolderId);
        if (!Array.isArray(rawRoot?.files) || !Array.isArray(folders)) return null;
        const scoped = await scopedFiles(route, signal, { folders });
        if (hasUnverifiedOtherFolders(folders, scoped.folderId)
          || !hasConsistentScopedFolder(folders, route, scoped.folderId)) return null;
        return { rawRoot, scoped };
      };
      const first = await readScopedSnap();
      if (!first) return { verified: false, results };
      const second = await readScopedSnap();
      if (!second || snapIdentity(first.scoped.identities, true) !== snapIdentity(second.scoped.identities, true)) {
        return { verified: false, results };
      }
      for (const entry of entries) {
        const presentInRoot = second.rawRoot.files.some((raw) => raw?.file_id === entry.id);
        const presentInScoped = second.scoped.all.some((raw) => raw?.file_id === entry.id)
          || (entry.candidate && (second.scoped.identities.some((file) => file.uploaderId === entry.candidate.uploaderId
            && file.name === entry.candidate.name && file.bytes === entry.candidate.bytes)
            || second.scoped.all.some((raw) => raw?.file_name === entry.candidate.name)));
        results.set(entry.id, !presentInRoot && !presentInScoped);
      }
      return { verified: true, results };
    }
    const first = await rootFiles(route, signal);
    const firstQuota = await readQuota(route, { signal });
    if (!isCompleteRoot(first, firstQuota.fileCount)) return { verified: false, results };
    const second = await rootFiles(route, signal);
    const secondQuota = await readQuota(route, { signal });
    if (!isCompleteRoot(second, secondQuota.fileCount)
      || JSON.stringify(firstQuota) !== JSON.stringify(secondQuota)
      || snapIdentity(first.identities) !== snapIdentity(second.identities)) {
      return { verified: false, results };
    }
    for (const entry of entries) {
      const present = second.all.some((raw) => raw?.file_id === entry.id);
      results.set(entry.id, !present);
    }
    return { verified: true, results };
  }

  return {
    readQuota, findUpload, upload, inspectFile, download, inspectAbsence, removeConfirmedFile,
    listScopeSnapshot, deleteConfirmedFromSnapshot, verifyBatchAbsence,
    _defaultRemoveConfirmedFile: removeConfirmedFile,
  };
}
