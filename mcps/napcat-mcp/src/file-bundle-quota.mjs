import { fileBundleRouteScope, sameFileBundleRouteScope } from "./file-bundle-route-scope.mjs";

const shaPattern = /^[a-f0-9]{64}$/u;

function nonnegative(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

export function relayFileQuotaPolicy(limits) {
  const largeGroup = Number.isSafeInteger(limits?.maxUploads) && limits.maxUploads >= 200;
  const result = {
    maxUploads: limits.maxUploads,
    maxUploadBytes: limits.maxUploadBytes,
    reserveFiles: limits.reserveFiles ?? (largeGroup ? 150 : 2),
    reserveBytes: limits.reserveBytes ?? 0,
    retentionMs: limits.retentionMs ?? 2 * 60 * 1000,
    cleanupBatch: limits.cleanupBatch ?? (largeGroup ? 180 : 4),
  };
  if (Object.values(result).some((value) => !nonnegative(value))
    || result.maxUploads < 1 || result.maxUploadBytes < 1
    || result.cleanupBatch < 1 || result.cleanupBatch > 250) {
    throw Object.assign(new Error("群文件容量配置无效"), { code: "RELAY_FILE_QUOTA_POLICY_INVALID" });
  }
  return result;
}

function measureSpace(quota, policy, incomingBytes) {
  if (!quota || !nonnegative(quota.fileCount) || !nonnegative(quota.fileCapacity)
    || !nonnegative(quota.usedBytes) || !nonnegative(quota.totalBytes)
    || quota.fileCapacity < 1 || quota.totalBytes < 1) return { status: "quota_unknown" };
  if (incomingBytes > quota.totalBytes || incomingBytes > policy.maxUploadBytes) {
    return { status: "too_large" };
  }
  const fileCapacity = Math.min(quota.fileCapacity, policy.maxUploads);
  const freeFiles = fileCapacity - quota.fileCount;
  const freeBytes = quota.totalBytes - quota.usedBytes;
  return {
    status: freeFiles >= 1 && freeBytes >= incomingBytes ? "ready" : "pending_capacity",
    headroom: freeFiles >= Math.min(fileCapacity, 1 + policy.reserveFiles)
      && freeBytes >= incomingBytes + Math.min(policy.reserveBytes, quota.totalBytes - incomingBytes),
  };
}

function sameRoute(record, route) {
  return record.relayId === route.relayId && record.generation === route.generation
    && record.groupId === route.groupId && sameFileBundleRouteScope(record, route);
}

function eligible(record, route, policy, now) {
  return record?.origin === "relay-data-bundle" && sameRoute(record, route)
    && record.state === "received" && record.cleanupState == null
    && record.uploaderId === route.selfQqId
    && typeof record.nativeFileId === "string" && record.nativeFileId.length > 0
    && typeof record.name === "string" && record.name.length > 0
    && typeof record.bundleSha256 === "string" && shaPattern.test(record.bundleSha256)
    && nonnegative(record.bytes) && nonnegative(record.uploadedAt)
    && nonnegative(record.receivedAt) && record.receivedAt >= record.uploadedAt
    && record.receivedAt <= now - policy.retentionMs;
}

function exactFile(file, candidate, scoped = false) {
  return typeof file?.id === "string" && file.id.length > 0
    && (scoped || file.id === candidate.nativeFileId)
    && file?.uploaderId === candidate.uploaderId
    && file?.name === candidate.name && file?.bytes === candidate.bytes;
}

function scopedMetaKey(record) {
  if (typeof record?.uploaderId !== "string" || typeof record?.name !== "string" || !nonnegative(record?.bytes)) return null;
  return `${record.uploaderId}\0${record.bytes}\0${record.name}`;
}

export async function ensureRelayFileSpace({ route, incomingBytes, limits, io, now = Date.now(), signal }) {
  if (!nonnegative(incomingBytes) || incomingBytes < 1 || !nonnegative(now)) {
    throw Object.assign(new Error("待传文件大小或时间无效"), { code: "RELAY_FILE_QUOTA_INPUT_INVALID" });
  }
  const policy = relayFileQuotaPolicy(limits);
  if (incomingBytes > policy.maxUploadBytes) return { status: "too_large", headroom: false, reclaimed: [] };
  const binding = Object.freeze({
    relayId: route.relayId,
    generation: route.generation,
    groupId: route.groupId,
    selfQqId: route.selfQqId,
    ...fileBundleRouteScope(route),
  });
  const reclaimed = [];
  const result = (status, headroom = false) => ({ status, headroom, reclaimed });
  signal?.throwIfAborted();
  if (!(await io.routeStillAuthorized(binding, { signal }))) return result("route_changed");
  let rawQuota = await io.readQuota(binding, { signal });
  let space = measureSpace(rawQuota, policy, incomingBytes);
  if (space.status === "too_large" || space.status === "quota_unknown" || space.headroom) {
    return result(space.status, space.headroom);
  }
  const scoped = binding.fileBundleFolderId != null;
  const records = await io.readFileRecords(binding, { signal });
  const nativeReferences = new Map();
  const scopedReferences = new Map();
  for (const record of records) {
    if (record?.groupId !== binding.groupId || typeof record.nativeFileId !== "string") continue;
    nativeReferences.set(record.nativeFileId, (nativeReferences.get(record.nativeFileId) ?? 0) + 1);
    const meta = scoped ? scopedMetaKey(record) : null;
    if (meta !== null) scopedReferences.set(meta, (scopedReferences.get(meta) ?? 0) + 1);
  }
  const candidates = records
    .filter((record) => eligible(record, binding, policy, now)
      && nativeReferences.get(record.nativeFileId) === 1
      && (!scoped || scopedReferences.get(scopedMetaKey(record)) === 1))
    .sort((left, right) => left.uploadedAt - right.uploadedAt
      || left.nativeFileId.localeCompare(right.nativeFileId));
  const cleanupBatch = candidates.length > 0 && typeof io.beginCleanupBatch === "function"
    ? await io.beginCleanupBatch(binding, { signal })
    : null;
  let estimatedQuota = { ...rawQuota };
  let batchFinished = false;
  let deferredCount = 0;
  const finalizeBatch = async (settleSignal) => {
    if (!cleanupBatch || batchFinished || typeof io.finishCleanupBatch !== "function") return { status: "ok", settledIds: [] };
    batchFinished = true;
    const settled = await io.finishCleanupBatch(binding, cleanupBatch, { signal: settleSignal });
    if (Array.isArray(settled?.settledIds)) {
      for (const settledId of settled.settledIds) reclaimed.push(settledId);
    }
    return settled;
  };
  const considered = new Set();
  let earlyReturn = null;
  try {
    for (const candidate of candidates) {
      if (considered.size >= policy.cleanupBatch || space.headroom) break;
      if (considered.has(candidate.nativeFileId)) continue;
      considered.add(candidate.nativeFileId);
      signal?.throwIfAborted();
      if (!(await io.routeStillAuthorized(binding, { signal }))) {
        earlyReturn = "route_changed";
        break;
      }
      const file = await io.inspectFile(binding, candidate.nativeFileId, { signal, candidate, cleanupBatch });
      if (!exactFile(file, candidate, scoped)) continue;
      if (!(await io.routeStillAuthorized(binding, { signal }))) {
        earlyReturn = "route_changed";
        break;
      }
      signal?.throwIfAborted();
      const outcome = await io.removeOwnedOnce(binding, candidate, file, { signal, cleanupBatch });
      if (outcome?.status === "unknown") {
        earlyReturn = "cleanup_unknown";
        break;
      }
      if (outcome?.status !== "removed" && outcome?.status !== "removed_deferred") continue;
      if (outcome.status === "removed") {
        reclaimed.push(candidate.nativeFileId);
      } else {
        deferredCount += 1;
      }
      estimatedQuota = {
        ...estimatedQuota,
        fileCount: Math.max(0, estimatedQuota.fileCount - 1),
        usedBytes: Math.max(0, estimatedQuota.usedBytes - (nonnegative(file.bytes) ? file.bytes : 0)),
      };
      space = measureSpace(estimatedQuota, policy, incomingBytes);
    }
  } finally {
    if (cleanupBatch && !batchFinished && deferredCount > 0) {
      if (signal?.aborted) {
        const settleController = new AbortController();
        const settleTimer = setTimeout(() => settleController.abort(), 10_000);
        settleTimer.unref?.();
        try {
          await finalizeBatch(settleController.signal);
        } catch {
        } finally {
          clearTimeout(settleTimer);
        }
      } else {
        await finalizeBatch(signal).catch(() => {});
      }
    }
  }
  signal?.throwIfAborted();
  const settled = await finalizeBatch(signal);
  if (earlyReturn === "route_changed") return result("route_changed");
  if (earlyReturn === "cleanup_unknown" || settled?.status === "unknown") return result("cleanup_unknown");
  if (reclaimed.length > 0) {
    rawQuota = await io.readQuota(binding, { signal });
    space = measureSpace(rawQuota, policy, incomingBytes);
    if (space.status === "quota_unknown" || space.status === "too_large") return result(space.status);
  }
  signal?.throwIfAborted();
  if (!(await io.routeStillAuthorized(binding, { signal }))) return result("route_changed");
  return result(space.status, space.headroom);
}
