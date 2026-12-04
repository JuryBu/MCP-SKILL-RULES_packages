import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { canonicalMachineRole } from "./machine-role.mjs";
import { renameReplaceSync } from "./atomic-file.mjs";
import { readOfflineRecoveryBarrier } from "./napcat-offline-recovery.mjs";
import { OWNER_REPLY_EVENT_LIMITS } from "./owner-reply-events.mjs";
import { createConfiguredFileAccess } from "./configured-files.mjs";

const DEFAULT_ALLOWED_EVENTS = [
  "started",
  "heartbeat",
  "paused",
  "resumed",
  "stopped",
  "recovery",
  "completed",
  "test",
];
const STALE_LOCK_MINUTES = 15;
const DEFAULT_GROUP_FILE_COUNT_LIMIT = 1500;
const DEFAULT_GROUP_FILE_CLEANUP_BATCH = 150;
const DEFAULT_GROUP_FILE_CLEANUP_PACE_MS = 60;
const DEFAULT_GROUP_FILE_SCAN_COUNT = 2000;
const RELAY_FILE_BUNDLE_NAME_RE = /^ncr-[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}-[a-f0-9]{16}\.ncp$/u;
const RECONCILIATION_CLOCK_SKEW_MS = 60 * 60 * 1000;
const SUPERVISOR_RUNTIME_MAX_AGE_MS = 150_000;
const SUPERVISOR_RUNTIME_MAX_BYTES = 256 * 1024;
const FILE_TRANSPORT_GROUP_UPLOAD = "group_file_upload";
const FILE_TRANSPORT_CHAT_ATTACHMENT = "chat_attachment";

export class NapCatNotifierError extends Error {
  constructor(code, message, options = {}) {
    super(message, options.cause ? { cause: options.cause } : undefined);
    this.name = "NapCatNotifierError";
    this.code = code;
    this.outcomeUnknown = Boolean(options.outcomeUnknown);
    this.details = options.details ?? null;
  }
}

function expandEnvironmentVariables(value, env) {
  return String(value).replace(/%([^%]+)%/g, (match, name) => env[name] ?? match);
}

function resolveConfiguredPath(value, fallback, cwd, env) {
  const expanded = expandEnvironmentVariables(value || fallback, env);
  return path.isAbsolute(expanded) ? expanded : path.resolve(cwd, expanded);
}

function readJsonFile(filePath, missingCode) {
  if (!fs.existsSync(filePath)) {
    throw new NapCatNotifierError(missingCode, `配置文件不存在：${filePath}`);
  }
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, ""));
  } catch (error) {
    throw new NapCatNotifierError("INVALID_JSON", `无法解析 JSON：${filePath}`, { cause: error });
  }
}

function directLoopbackConnectionAttempts(error, target, depth = 0) {
  if (!error || depth >= 6) return null;
  if (error instanceof AggregateError) {
    const parts = error.errors.map(failure => directLoopbackConnectionAttempts(failure, target, depth + 1));
    return parts.length > 0 && parts.every(Boolean) ? parts.flat() : null;
  }
  if (typeof error.code === "string") {
    if (error.syscall !== "connect" || error.port !== target.port || !target.addresses.includes(error.address)) return null;
    return [{ code: error.code, address: error.address }];
  }
  return directLoopbackConnectionAttempts(error.cause, target, depth + 1);
}

function oneBotLoopbackProbe(error, baseUrl) {
  if (error?.code !== "ONEBOT_NETWORK_ERROR") return null;
  try {
    const target = new URL(baseUrl);
    if (target.protocol !== "http:" && target.protocol !== "https:") return null;
    const hostname = target.hostname;
    if (!["127.0.0.1", "localhost", "[::1]"].includes(hostname)) return null;
    const attempts = directLoopbackConnectionAttempts(error.cause, {
      port: target.port ? Number(target.port) : target.protocol === "https:" ? 443 : 80,
      addresses: hostname === "localhost" ? ["127.0.0.1", "::1"] : [hostname.replace(/^\[|\]$/gu, "")],
    });
    if (!attempts) return null;
    if (attempts.every(attempt => attempt.code === "ECONNREFUSED")) return "connection_refused";
    if (hostname === "localhost" && new Set(attempts.map(attempt => attempt.address)).size > 1
      && attempts.some(attempt => attempt.code === "ECONNREFUSED")
      && attempts.every(attempt => ["ECONNREFUSED", "EACCES", "EAFNOSUPPORT", "EADDRNOTAVAIL"].includes(attempt.code))) {
      return "loopback_family_unverified";
    }
  } catch {}
  return null;
}

function readManualLoginStatus(runtimeStatus, runtimeStatePath, now, refused = false) {
  const definitelyOffline = runtimeStatus?.online === false;
  if (!definitelyOffline && !(runtimeStatus === undefined && refused)) return {};
  try {
    const metadata = fs.lstatSync(runtimeStatePath);
    if (!metadata.isFile() || metadata.size <= 0 || metadata.size > SUPERVISOR_RUNTIME_MAX_BYTES) return {};
    const snapshot = readJsonFile(runtimeStatePath, "SUPERVISOR_RUNTIME_MISSING");
    if (snapshot?.autoOfflineRecovery?.needsManual !== true || typeof snapshot.updatedAt !== "string") return {};
    const nowMs = now().getTime();
    const updatedAtMs = Date.parse(snapshot.updatedAt);
    const ageMs = nowMs - updatedAtMs;
    if (!Number.isFinite(ageMs) || ageMs < 0 || ageMs > SUPERVISOR_RUNTIME_MAX_AGE_MS
      || new Date(updatedAtMs).toISOString() !== snapshot.updatedAt) return {};
    if (!definitelyOffline) {
      const stoppedAt = snapshot.autoOfflineRecovery.manualAfterVerifiedStopAt;
      if (!(snapshot.state === "running" && snapshot.login?.blocked === true
        && Number.isSafeInteger(stoppedAt) && stoppedAt > 0 && stoppedAt <= updatedAtMs)) return {};
      const hold = readOfflineRecoveryBarrier(path.join(path.dirname(runtimeStatePath), "napcat-offline-recovery.json"));
      if (hold?.needsManual !== true || hold.manualAfterVerifiedStopAt !== stoppedAt) return {};
    }
    return {
      manualLoginRequired: true,
      offlineReason: "manual_quick_login_required",
      localRecoveryEntry: "restart-napcat-qr-login.ps1",
    };
  } catch {
    return {};
  }
}

function atomicWriteJson(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const temporaryPath = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(temporaryPath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  renameReplaceSync(temporaryPath, filePath);
}

function boundedString(value, name, maximum, required = false) {
  const normalized = value === undefined || value === null ? "" : String(value).trim();
  if (required && !normalized) {
    throw new NapCatNotifierError("INVALID_ARGUMENT", `${name} 不能为空`);
  }
  if (normalized.length > maximum) {
    throw new NapCatNotifierError("INVALID_ARGUMENT", `${name} 不能超过 ${maximum} 个字符`);
  }
  return normalized;
}

function outboundMachineRole(value, name, required = false) {
  const role = boundedString(value, name, 64, required);
  if (!role) return "";
  const canonical = canonicalMachineRole(role);
  if (!canonical) {
    throw new NapCatNotifierError(
      "INVALID_MACHINE_ROLE",
      `${name} 只允许标准值 development 或 training；收到 ${role}`,
    );
  }
  if (canonical !== role) {
    throw new NapCatNotifierError(
      "MACHINE_ROLE_ALIAS_NOT_CANONICAL",
      `${name} 使用了兼容别名 ${role}；请改为标准值 ${canonical} 后再发送`,
    );
  }
  return canonical;
}

function positiveInteger(value, fallback, minimum, maximum) {
  const parsed = Number(value ?? fallback);
  if (!Number.isFinite(parsed)) {
    return fallback;
  }
  return Math.min(maximum, Math.max(minimum, Math.trunc(parsed)));
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function positiveNumberOrNull(value) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

function groupFileTimestamp(file) {
  const raw = positiveNumberOrNull(file?.upload_time)
    || positiveNumberOrNull(file?.modify_time)
    || positiveNumberOrNull(file?.create_time)
    || positiveNumberOrNull(file?.time);
  return raw && raw > 0 ? raw : null;
}

function summarizeGroupFileForCleanup(file) {
  return {
    fileId: String(file?.file_id ?? ""),
    fileName: String(file?.file_name ?? ""),
    fileBytes: positiveNumberOrNull(file?.file_size ?? file?.size),
    busId: positiveNumberOrNull(file?.busid ?? file?.bus_id),
    modifyTime: positiveNumberOrNull(file?.modify_time),
    uploadTime: positiveNumberOrNull(file?.upload_time),
    uploader: file?.uploader === undefined || file?.uploader === null ? "" : String(file.uploader),
    uploaderName: String(file?.uploader_name ?? ""),
  };
}

function normalizeControlPlane(rawControlPlane) {
  if (rawControlPlane === undefined || rawControlPlane === null) {
    return {
      enabled: false,
      machineIngressEnabled: false,
      localMachine: "",
      trustedPeerQq: "",
      defaultTargetKey: "",
      targets: {},
    };
  }
  if (!isPlainObject(rawControlPlane)) {
    throw new NapCatNotifierError("UNSUPPORTED_BINDING", "controlPlane 必须是对象");
  }
  const targets = {};
  const rawTargets = isPlainObject(rawControlPlane.targets) ? rawControlPlane.targets : {};
  for (const [key, rawTarget] of Object.entries(rawTargets)) {
    const targetKey = boundedString(key, "controlPlane target key", 64, true);
    if (!isPlainObject(rawTarget)) {
      throw new NapCatNotifierError("UNSUPPORTED_BINDING", `controlPlane.targets.${targetKey} 必须是对象`);
    }
    const type = boundedString(rawTarget.type, `controlPlane.targets.${targetKey}.type`, 16, true).toLowerCase();
    if (!["private", "group"].includes(type)) {
      throw new NapCatNotifierError("UNSUPPORTED_BINDING", `controlPlane.targets.${targetKey}.type 只支持 private 或 group`);
    }
    targets[targetKey] = {
      type,
      id: boundedString(rawTarget.id, `controlPlane.targets.${targetKey}.id`, 64, true),
      name: boundedString(rawTarget.name, `controlPlane.targets.${targetKey}.name`, 128),
      mentionUserId: boundedString(rawTarget.mentionUserId, `controlPlane.targets.${targetKey}.mentionUserId`, 64),
      expectedMemberCount: type === "group"
        ? positiveInteger(rawTarget.expectedMemberCount, 0, 0, 1000000)
        : null,
    };
  }
  const defaultTargetKey = boundedString(rawControlPlane.defaultTargetKey, "controlPlane.defaultTargetKey", 64);
  if (defaultTargetKey && !targets[defaultTargetKey]) {
    throw new NapCatNotifierError("UNSUPPORTED_BINDING", `controlPlane.defaultTargetKey 未定义：${defaultTargetKey}`);
  }
  return {
    enabled: rawControlPlane.enabled === true,
    machineIngressEnabled: rawControlPlane.machineIngressEnabled === true,
    localMachine: boundedString(rawControlPlane.localMachine, "controlPlane.localMachine", 64),
    trustedPeerQq: boundedString(rawControlPlane.trustedPeerQq, "controlPlane.trustedPeerQq", 64),
    defaultTargetKey,
    targets,
  };
}

function normalizeBinding(raw) {
  if (raw.requireGroupIdentityCheckBeforeSend === false) {
    throw new NapCatNotifierError(
      "UNSAFE_BINDING",
      "固定 ExampleGroup 群的身份校验不能关闭",
    );
  }
  const allowedEvents = Array.isArray(raw.allowedEvents) && raw.allowedEvents.length
    ? raw.allowedEvents.map((event) => String(event))
    : DEFAULT_ALLOWED_EVENTS;
  const codexWakeMessageVisibility = boundedString(
    raw.codexWakeMessageVisibility ?? "visible",
    "codexWakeMessageVisibility",
    16,
    true,
  ).toLowerCase();
  if (!["visible", "hidden"].includes(codexWakeMessageVisibility)) {
    throw new NapCatNotifierError(
      "UNSUPPORTED_BINDING",
      "codexWakeMessageVisibility 只支持 visible 或 hidden",
    );
  }
  const binding = {
    schemaVersion: Number(raw.schemaVersion ?? 1),
    bindingName: boundedString(raw.bindingName ?? "example-group-notify", "bindingName", 128, true),
    expectedSelfId: boundedString(raw.expectedSelfId, "expectedSelfId", 64),
    expectedNickname: boundedString(raw.expectedNickname, "expectedNickname", 128),
    groupId: boundedString(raw.groupId, "groupId", 64),
    groupName: boundedString(raw.groupName ?? "ExampleGroup", "groupName", 128, true),
    expectedMemberCount: positiveInteger(raw.expectedMemberCount, 4, 1, 1000000),
    allowedEvents,
    minimumHeartbeatMinutes: positiveInteger(raw.minimumHeartbeatMinutes, 5, 1, 1440),
    dedupeRetentionDays: positiveInteger(raw.dedupeRetentionDays, 30, 1, 3650),
    requireGroupIdentityCheckBeforeSend: true,
    requireMessageVerification: raw.requireMessageVerification !== false,
    codexWakeMessageVisibility,
    controlPlane: normalizeControlPlane(raw.controlPlane),
  };
  if (![1, 2].includes(binding.schemaVersion)) {
    throw new NapCatNotifierError("UNSUPPORTED_BINDING", `不支持 binding schemaVersion=${binding.schemaVersion}`);
  }
  if (binding.schemaVersion === 1 && binding.controlPlane.enabled) {
    throw new NapCatNotifierError("UNSUPPORTED_BINDING", "启用 controlPlane 时 binding schemaVersion 必须为 2");
  }
  return binding;
}

function loadState(filePath) {
  if (!fs.existsSync(filePath)) {
    return { schemaVersion: 1, entries: {} };
  }
  const state = readJsonFile(filePath, "STATE_MISSING");
  if (state.schemaVersion !== 1 || !state.entries || typeof state.entries !== "object") {
    throw new NapCatNotifierError("INVALID_STATE", `去重状态格式无效：${filePath}`);
  }
  return state;
}

function pruneState(state, retentionDays, nowDate) {
  const oldest = nowDate.getTime() - retentionDays * 86400000;
  for (const [key, entry] of Object.entries(state.entries)) {
    const timestamp = Date.parse(entry.updatedAt || entry.createdAt || "");
    if (Number.isFinite(timestamp) && timestamp < oldest) {
      delete state.entries[key];
    }
  }
}

function dedupeLockPath(statePath, dedupeKey) {
  const digest = createHash("sha256").update(dedupeKey, "utf8").digest("hex");
  return path.join(path.dirname(statePath), ".locks", `${digest}.lock`);
}

function acquireDedupeLock(statePath, dedupeKey, nowDate) {
  const lockPath = dedupeLockPath(statePath, dedupeKey);
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  let descriptor;
  try {
    descriptor = fs.openSync(lockPath, "wx");
    fs.writeFileSync(descriptor, `${JSON.stringify({ pid: process.pid, dedupeKey, createdAt: nowDate.toISOString() })}\n`, "utf8");
    fs.closeSync(descriptor);
  } catch (error) {
    if (descriptor !== undefined) fs.closeSync(descriptor);
    if (error?.code === "EEXIST") {
      let metadata = null;
      try {
        metadata = JSON.parse(fs.readFileSync(lockPath, "utf8").replace(/^\uFEFF/, ""));
      } catch {
        metadata = null;
      }
      let createdAtMs = Date.parse(metadata?.createdAt || "");
      if (!Number.isFinite(createdAtMs)) {
        try {
          createdAtMs = fs.statSync(lockPath).mtimeMs;
        } catch {
          createdAtMs = nowDate.getTime();
        }
      }
      const ageMinutes = Math.max(0, (nowDate.getTime() - createdAtMs) / 60000);
      return {
        release: null,
        existingLock: {
          lockPath,
          pid: metadata?.pid ?? null,
          createdAt: metadata?.createdAt ?? new Date(createdAtMs).toISOString(),
          ageMinutes,
          stale: ageMinutes >= STALE_LOCK_MINUTES,
        },
      };
    }
    throw error;
  }
  return {
    existingLock: null,
    release: () => {
      try {
        fs.unlinkSync(lockPath);
      } catch (error) {
        if (error?.code !== "ENOENT") throw error;
      }
    },
  };
}

function normalizeComparableText(value) {
  return String(value ?? "")
    .replace(/&#91;/g, "[")
    .replace(/&#93;/g, "]")
    .replace(/&#44;/g, ",")
    .replace(/&amp;/g, "&")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .trimEnd();
}

function oneBotMessageText(message) {
  if (typeof message?.raw_message === "string") {
    return message.raw_message;
  }
  if (typeof message?.message === "string") {
    return message.message;
  }
  if (Array.isArray(message?.message)) {
    return message.message.map((segment) => {
      if (typeof segment === "string") return segment;
      if (segment?.type === "text") return String(segment?.data?.text ?? "");
      return "";
    }).join("");
  }
  return "";
}

function oneBotReadableText(message) {
  if (typeof message?.raw_message === "string" && message.raw_message) {
    return message.raw_message.slice(0, 2000);
  }
  if (typeof message?.message === "string") {
    return message.message.slice(0, 2000);
  }
  if (Array.isArray(message?.message)) {
    return message.message.map((segment) => {
      if (typeof segment === "string") return segment;
      if (segment?.type === "text") return String(segment?.data?.text ?? "");
      return segment?.type ? `[${segment.type}]` : "[unknown]";
    }).join("").slice(0, 2000);
  }
  return "";
}

function oneBotOwnerEventContent(message) {
  const parts = typeof message?.raw_message === "string" && message.raw_message
    ? [message.raw_message]
    : typeof message?.message === "string" ? [message.message] : message?.message;
  if (!Array.isArray(parts)) return { unavailable: "native_content_unavailable" };
  const chunks = [];
  let bytes = 0;
  for (const segment of parts) {
    const text = typeof segment === "string" ? segment
      : segment?.type === "text" ? String(segment?.data?.text ?? "")
        : segment?.type ? `[${segment.type}]` : "[unknown]";
    bytes += Buffer.byteLength(text, "utf8");
    if (bytes > OWNER_REPLY_EVENT_LIMITS.cacheBytes) return { unavailable: "content_exceeds_retention" };
    chunks.push(text);
  }
  return { text: chunks.join("") };
}

function decodeCqValue(value) {
  return String(value ?? "")
    .replace(/&#91;/g, "[")
    .replace(/&#93;/g, "]")
    .replace(/&#44;/g, ",")
    .replace(/&amp;/g, "&");
}

function encodeCqValue(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/\[/g, "&#91;")
    .replace(/\]/g, "&#93;")
    .replace(/,/g, "&#44;");
}

function stripCqSegments(value) {
  return String(value ?? "").replace(/\[CQ:[^\]]+\]/g, "");
}

function comparableTextWithoutMedia(value) {
  return normalizeComparableText(stripCqSegments(value)
    .replace(/\[(?:file|image|record|video|forward|node|face|mface|json|xml)\]/g, ""));
}

function normalizedFileId(value) {
  return String(value ?? "").trim().replace(/^\/+/, "");
}

function fileIdEquivalent(left, right) {
  const leftRaw = String(left ?? "").trim();
  const rightRaw = String(right ?? "").trim();
  if (!leftRaw || !rightRaw) return false;
  return leftRaw === rightRaw || normalizedFileId(leftRaw) === normalizedFileId(rightRaw);
}

function summarizeFileAttachment(data = {}) {
  const fileId = String(data.file_id ?? data.fileId ?? data.file_uuid ?? data.fileUuid ?? "");
  const fileName = decodeCqValue(data.file_name ?? data.name ?? data.file ?? "");
  const rawSize = Number(data.file_size ?? data.size ?? 0);
  const rawBusId = Number(data.busid ?? data.bus_id ?? data.file_biz_id ?? data.fileBizId ?? Number.NaN);
  return {
    type: "file",
    fileId,
    fileName,
    fileBytes: Number.isFinite(rawSize) && rawSize > 0 ? rawSize : null,
    busId: Number.isSafeInteger(rawBusId) && rawBusId >= 0 ? rawBusId : null,
    downloadable: Boolean(fileId),
  };
}

function summarizeImageAttachment(data = {}) {
  const rawId = decodeCqValue(data.file ?? data.file_id ?? data.fileId ?? data.file_uuid ?? data.fileUuid ?? "").trim().slice(0, 1000);
  const fileId = rawId && rawId !== "*" && !/[\u0000-\u001f\u007f]/.test(rawId) ? rawId : "";
  const rawName = decodeCqValue(data.file_name ?? data.name ?? data.file ?? "").trim().slice(0, 1000);
  const fileName = !/[\u0000-\u001f\u007f]/.test(rawName) ? rawName : "";
  const rawSize = Number(data.file_size ?? data.size ?? 0);
  return {
    type: "image",
    fileId,
    fileName,
    fileBytes: Number.isFinite(rawSize) && rawSize > 0 ? rawSize : null,
    busId: null,
    downloadable: Boolean(fileId),
  };
}

const DEFERRED_ATTACHMENT_TYPES = new Set([
  "file",
  "image",
  "record",
  "video",
  "forward",
  "node",
  "face",
  "mface",
  "json",
  "xml",
]);

const DEFERRED_ATTACHMENT_FIELDS = [
  "id",
  "file",
  "file_id",
  "file_uuid",
  "file_name",
  "name",
  "url",
  "summary",
  "sub_type",
  "size",
  "key",
  "resid",
];

function summarizeDeferredAttachment(type, data = {}) {
  if (type === "file") return summarizeFileAttachment(data);
  if (type === "image") return summarizeImageAttachment(data);
  const attachment = { type };
  for (const field of DEFERRED_ATTACHMENT_FIELDS) {
    const value = data?.[field];
    if (value === undefined || value === null || value === "") continue;
    attachment[field] = typeof value === "string" ? decodeCqValue(value).slice(0, 1000) : value;
  }
  return attachment;
}

function oneBotDeferredAttachments(message) {
  const attachments = [];
  if (Array.isArray(message?.message)) {
    for (const segment of message.message) {
      if (DEFERRED_ATTACHMENT_TYPES.has(segment?.type)) {
        attachments.push(summarizeDeferredAttachment(segment.type, segment.data));
      }
    }
  }
  const rawMessage = typeof message?.raw_message === "string" ? message.raw_message : "";
  for (const match of rawMessage.matchAll(/\[CQ:([^,\]]+),([^\]]+)\]/g)) {
    const type = match[1];
    if (!DEFERRED_ATTACHMENT_TYPES.has(type)) continue;
    const attributes = {};
    for (const part of match[2].split(",")) {
      const separator = part.indexOf("=");
      if (separator > 0) attributes[part.slice(0, separator)] = part.slice(separator + 1);
    }
    attachments.push(summarizeDeferredAttachment(type, attributes));
  }
  const unique = new Map();
  for (const attachment of attachments) {
    const key = JSON.stringify(attachment);
    if (!unique.has(key)) unique.set(key, attachment);
  }
  return [...unique.values()];
}

function attachmentMatchesExpected(attachment, expected) {
  if (!attachment || !expected || attachment.type !== expected.type) return false;
  if (expected.type === "file") {
    return (!expected.fileId || fileIdEquivalent(attachment.fileId, expected.fileId))
      && (!expected.fileName || attachment.fileName === expected.fileName)
      && (expected.fileBytes === null || expected.fileBytes === undefined || attachment.fileBytes === expected.fileBytes);
  }
  return JSON.stringify(attachment) === JSON.stringify(expected);
}

function attachmentsContainExpected(actualAttachments = [], expectedAttachments = []) {
  if (!expectedAttachments.length) return true;
  return expectedAttachments.every((expected) =>
    actualAttachments.some((attachment) => attachmentMatchesExpected(attachment, expected))
  );
}

function messageHasExpectedAttachments(message, expectedAttachments = []) {
  return attachmentsContainExpected(oneBotDeferredAttachments(message), expectedAttachments);
}

function summarizedMessageHasExpectedAttachments(message, expectedAttachments = []) {
  return attachmentsContainExpected(message?.attachments ?? [], expectedAttachments);
}

function expectedAttachmentsFromMessageText(text) {
  return oneBotDeferredAttachments({ raw_message: text });
}

function expectedMessageComparableText(message, expectedAttachments = []) {
  return expectedAttachments.length
    ? comparableTextWithoutMedia(message)
    : normalizeComparableText(message);
}

function oneBotContentSummary(message) {
  const contentTypes = [];
  let explicitText = "";
  if (Array.isArray(message?.message)) {
    for (const segment of message.message) {
      if (typeof segment === "string") explicitText += segment;
      else if (segment?.type === "text") explicitText += String(segment?.data?.text ?? "");
      else if (segment?.type && segment.type !== "reply" && segment.type !== "at") contentTypes.push(String(segment.type));
    }
  } else {
    const raw = String(message?.raw_message ?? message?.message ?? "");
    explicitText = raw.replace(/\[CQ:[^\]]+\]/g, "");
    for (const match of raw.matchAll(/\[CQ:([^,\]]+)/g)) {
      if (match[1] !== "reply" && match[1] !== "at") contentTypes.push(match[1]);
    }
  }
  return {
    hasExplicitText: Boolean(explicitText.trim()),
    contentTypes: [...new Set(contentTypes)],
  };
}

function structuredTaskMetadata(text) {
  const metadata = {
    taskId: "",
    sourceMachine: "",
    targetMachine: "",
    deliveryId: "",
    messageType: "business",
    requestId: "",
    sourceConversationId: "",
    targetConversationId: "",
    receiptStage: "",
    deliveryMessageSeq: "",
    proposedTaskId: "",
    previousTaskId: "",
    routeKey: "",
    replyRequired: false,
    expectedReply: "",
    replyDeadlineAt: "",
    nextCheckAt: "",
  };
  const normalizedText = normalizeComparableText(text);
  const lines = normalizedText.split("\n");
  const firstLine = lines.find((line) => line.trim())?.trim() ?? "";
  if (firstLine === "[COMM_RELAY_V1]") return metadata;
  if (firstLine === "[Codex][CONNECTION_REQUEST]") metadata.messageType = "connection_request";
  else if (firstLine === "[Codex][DELIVERY_RECEIPT]") metadata.messageType = "delivery_receipt";
  else if (firstLine === "[Codex][OWNER_REPLY]") metadata.messageType = "owner_reply";
  let replyRequiredSeen = false;
  for (const line of lines) {
    if (/^(?:正文|摘要)\s*[：:]/.test(line)) break;
    if (metadata.messageType === "connection_request" && /^说明\s*[：:]/.test(line)) break;
    if (metadata.messageType === "delivery_receipt" && /^兼容提醒\s*[：:]/.test(line)) break;
    const taskMatch = line.match(/^(?:任务|task_id)\s*[：:]\s*(.+)$/i);
    if (taskMatch && !metadata.taskId) metadata.taskId = taskMatch[1].trim().slice(0, 128);
    const sourceMatch = line.match(/^(?:来源机器|source_machine)\s*[：:]\s*(.+)$/i);
    if (sourceMatch && !metadata.sourceMachine) metadata.sourceMachine = sourceMatch[1].trim().slice(0, 64);
    const targetMatch = line.match(/^(?:目标机器|target_machine)\s*[：:]\s*(.+)$/i);
    if (targetMatch && !metadata.targetMachine) metadata.targetMachine = targetMatch[1].trim().slice(0, 64);
    const deliveryMatch = line.match(/^delivery_id\s*[：:]\s*(.+)$/i);
    if (deliveryMatch && !metadata.deliveryId) metadata.deliveryId = deliveryMatch[1].trim().slice(0, 128);
    const requestMatch = line.match(/^request_id\s*[：:]\s*(.+)$/i);
    if (requestMatch && !metadata.requestId) metadata.requestId = requestMatch[1].trim().slice(0, 128);
    const sourceConversationMatch = line.match(/^source_conversation_id\s*[：:]\s*(.+)$/i);
    if (sourceConversationMatch && !metadata.sourceConversationId) metadata.sourceConversationId = sourceConversationMatch[1].trim().slice(0, 256);
    const conversationMatch = line.match(/^target_conversation_id\s*[：:]\s*(.+)$/i);
    if (conversationMatch && !metadata.targetConversationId) metadata.targetConversationId = conversationMatch[1].trim().slice(0, 256);
    const receiptMatch = line.match(/^receipt_stage\s*[：:]\s*(.+)$/i);
    if (receiptMatch && !metadata.receiptStage) metadata.receiptStage = receiptMatch[1].trim().slice(0, 64);
    const deliverySequenceMatch = line.match(/^delivery_message_seq\s*[：:]\s*(.+)$/i);
    if (deliverySequenceMatch && !metadata.deliveryMessageSeq) metadata.deliveryMessageSeq = deliverySequenceMatch[1].trim().slice(0, 64);
    const proposedTaskMatch = line.match(/^proposed_task_id\s*[：:]\s*(.+)$/i);
    if (proposedTaskMatch && !metadata.proposedTaskId) metadata.proposedTaskId = proposedTaskMatch[1].trim().slice(0, 128);
    const previousTaskMatch = line.match(/^previous_task_id\s*[：:]\s*(.+)$/i);
    if (previousTaskMatch && !metadata.previousTaskId) metadata.previousTaskId = previousTaskMatch[1].trim().slice(0, 128);
    const routeMatch = line.match(/^(?:route_key|路由)\s*[：:]\s*(.+)$/i);
    if (routeMatch && !metadata.routeKey) metadata.routeKey = routeMatch[1].trim().slice(0, 256);
    const replyRequiredMatch = line.match(/^reply_required\s*[：:]\s*(true|false)$/i);
    if (replyRequiredMatch && !replyRequiredSeen) {
      replyRequiredSeen = true;
      metadata.replyRequired = replyRequiredMatch[1].toLowerCase() === "true";
    }
    const expectedReplyMatch = line.match(/^expected_reply\s*[：:]\s*(.+)$/i);
    if (expectedReplyMatch && !metadata.expectedReply) metadata.expectedReply = expectedReplyMatch[1].trim().slice(0, 240);
    const replyDeadlineMatch = line.match(/^reply_deadline_at\s*[：:]\s*(.+)$/i);
    if (replyDeadlineMatch && !metadata.replyDeadlineAt) metadata.replyDeadlineAt = replyDeadlineMatch[1].trim().slice(0, 64);
    const nextCheckMatch = line.match(/^next_check_at\s*[：:]\s*(.+)$/i);
    if (nextCheckMatch && !metadata.nextCheckAt) metadata.nextCheckAt = nextCheckMatch[1].trim().slice(0, 64);
  }
  return metadata;
}

function oneBotControlSegments(message) {
  const mentionedUserIds = [];
  let replyMessageId = "";
  if (Array.isArray(message?.message)) {
    for (const segment of message.message) {
      if (segment?.type === "at") {
        const userId = String(segment?.data?.qq ?? segment?.data?.user_id ?? "");
        if (userId) mentionedUserIds.push(userId);
      }
      if (segment?.type === "reply" && !replyMessageId) {
        replyMessageId = String(segment?.data?.id ?? segment?.data?.message_id ?? "");
      }
    }
  }
  const rawMessage = typeof message?.raw_message === "string"
    ? message.raw_message
    : typeof message?.message === "string"
      ? message.message
      : "";
  for (const match of rawMessage.matchAll(/\[CQ:(at|reply)(?:,([^\]]*))?\]/g)) {
    const attributes = {};
    for (const part of String(match[2] ?? "").split(",")) {
      const separator = part.indexOf("=");
      if (separator <= 0) continue;
      attributes[part.slice(0, separator)] = decodeCqValue(part.slice(separator + 1));
    }
    if (match[1] === "at") {
      const userId = String(attributes.qq ?? attributes.user_id ?? "");
      if (userId) mentionedUserIds.push(userId);
    }
    if (match[1] === "reply" && !replyMessageId) {
      replyMessageId = String(attributes.id ?? attributes.message_id ?? "");
    }
  }
  return {
    mentionedUserIds: [...new Set(mentionedUserIds)],
    replyMessageId,
  };
}

function taskFileIndexMetadata(text) {
  const normalizedText = normalizeComparableText(text);
  const firstLine = normalizedText.split("\n").find((line) => line.trim())?.trim() ?? "";
  if (firstLine === "[COMM_RELAY_V1]") return null;
  if (!normalizedText.includes("[Codex][TASK_FILE_INDEX]")) return null;
  const metadata = {
    fileId: "",
    fileMessageSeq: "",
    fileTransport: "",
    busId: null,
    fileName: "",
    fileBytes: null,
    indexedAt: "",
  };
  for (const line of normalizedText.split("\n")) {
    const fileIdMatch = line.match(/^file_id\s*[：:]\s*(.+)$/i);
    if (fileIdMatch) metadata.fileId = fileIdMatch[1].trim();
    const messageSeqMatch = line.match(/^file_message_seq\s*[：:]\s*(.+)$/i);
    if (messageSeqMatch) metadata.fileMessageSeq = messageSeqMatch[1].trim();
    const transportMatch = line.match(/^file_transport\s*[：:]\s*(.+)$/i);
    if (transportMatch) metadata.fileTransport = transportMatch[1].trim();
    const busIdMatch = line.match(/^busid\s*[：:]\s*(.+)$/i);
    if (busIdMatch) {
      const parsedBusId = Number(busIdMatch[1].trim());
      if (Number.isSafeInteger(parsedBusId) && parsedBusId >= 0) metadata.busId = parsedBusId;
    }
    const fileNameMatch = line.match(/^文件名\s*[：:]\s*(.+)$/);
    if (fileNameMatch) metadata.fileName = fileNameMatch[1].trim();
    const fileBytesMatch = line.match(/^字节数\s*[：:]\s*(.+)$/);
    if (fileBytesMatch) {
      const parsedFileBytes = Number(fileBytesMatch[1].trim());
      if (Number.isSafeInteger(parsedFileBytes) && parsedFileBytes > 0) metadata.fileBytes = parsedFileBytes;
    }
    const timeMatch = line.match(/^时间\s*[：:]\s*(.+)$/);
    if (timeMatch) metadata.indexedAt = timeMatch[1].trim();
  }
  return metadata.fileId ? metadata : null;
}

function summarizeGroupMessage(message, expectedSelfId, includeOwnerEventContent = false) {
  const timestamp = Number(message?.time ?? 0);
  const text = oneBotReadableText(message);
  const taskMetadata = structuredTaskMetadata(text);
  const controlSegments = oneBotControlSegments(message);
  const contentSummary = oneBotContentSummary(message);
  const senderId = String(message?.sender?.user_id ?? message?.user_id ?? "");
  const explicitSelfHistory = String(message?.post_type ?? "").trim() === "message_sent"
    || String(message?.message_sent_type ?? "").trim() === "self";
  return {
    messageId: String(message?.message_id ?? ""),
    messageSeq: String(message?.message_seq ?? message?.message_id ?? ""),
    time: Number.isFinite(timestamp) && timestamp > 0 ? new Date(timestamp * 1000).toISOString() : null,
    senderId,
    senderName: String(message?.sender?.card ?? message?.sender?.nickname ?? ""),
    isSelf: senderId === expectedSelfId || explicitSelfHistory,
    text,
    ...(includeOwnerEventContent ? { ownerEventContent: oneBotOwnerEventContent(message) } : {}),
    taskId: taskMetadata.taskId,
    sourceMachine: taskMetadata.sourceMachine,
    targetMachine: taskMetadata.targetMachine,
    deliveryId: taskMetadata.deliveryId,
    messageType: taskMetadata.messageType,
    requestId: taskMetadata.requestId,
    sourceConversationId: taskMetadata.sourceConversationId,
    targetConversationId: taskMetadata.targetConversationId,
    receiptStage: taskMetadata.receiptStage,
    deliveryMessageSeq: taskMetadata.deliveryMessageSeq,
    proposedTaskId: taskMetadata.proposedTaskId,
    previousTaskId: taskMetadata.previousTaskId,
    routeKey: taskMetadata.routeKey,
    replyRequired: taskMetadata.replyRequired,
    expectedReply: taskMetadata.expectedReply,
    replyDeadlineAt: taskMetadata.replyDeadlineAt,
    nextCheckAt: taskMetadata.nextCheckAt,
    mentionedUserIds: controlSegments.mentionedUserIds,
    replyMessageId: controlSegments.replyMessageId,
    attachments: oneBotDeferredAttachments(message),
    hasExplicitText: contentSummary.hasExplicitText,
    contentTypes: contentSummary.contentTypes,
  };
}

function numericRealSeq(value) {
  const normalized = String(value ?? "").trim();
  if (!/^\d+$/.test(normalized)) return null;
  const parsed = Number(normalized);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

function comparableTextSha256(value) {
  return createHash("sha256").update(normalizeComparableText(value), "utf8").digest("hex");
}

function comparableDeliveryTextSha256(value, expectedAttachments = []) {
  return createHash("sha256").update(expectedMessageComparableText(value, expectedAttachments), "utf8").digest("hex");
}

function summarizeGroupHistory(messages, expectedSelfId) {
  const records = messages.map((message, index) => ({
    index,
    raw: message,
    summary: summarizeGroupMessage(message, expectedSelfId),
  }));
  const evidenceByIndex = new Map();
  const seenRealSeq = new Set();
  const chronological = [...records].sort((left, right) => {
    const leftTime = Number(left.raw?.time ?? 0);
    const rightTime = Number(right.raw?.time ?? 0);
    if (leftTime !== rightTime) return leftTime - rightTime;
    return left.index - right.index;
  });

  for (const record of chronological) {
    const realSeq = String(record.raw?.real_seq ?? "").trim();
    const postType = String(record.raw?.post_type ?? "").trim();
    const messageSentType = String(record.raw?.message_sent_type ?? "").trim();
    const selfHistoryRecord = record.summary.isSelf;
    const realSeqRepeated = Boolean(realSeq && seenRealSeq.has(realSeq));
    if (realSeq) seenRealSeq.add(realSeq);
    evidenceByIndex.set(record.index, {
      realSeq,
      postType,
      messageSentType,
      historyEvidence: selfHistoryRecord
        ? (realSeqRepeated ? "self_history_reused_sequence" : "self_history_record")
        : (postType === "message" ? "peer_group_message" : "legacy_history_record"),
      userVisibilityVerified: false,
      safeForTaskRead: !selfHistoryRecord,
    });
  }

  return records.map((record) => ({
    ...record.summary,
    ...evidenceByIndex.get(record.index),
  }));
}

function stableDeliveryId(kind, dedupeKey) {
  return createHash("sha256").update(`delivery:${kind}\0${dedupeKey}`, "utf8").digest("hex");
}

function publicError(error) {
  const result = {
    code: error instanceof NapCatNotifierError ? error.code : "UNEXPECTED_ERROR",
    message: error?.message || String(error),
    outcomeUnknown: Boolean(error?.outcomeUnknown),
  };
  if (isPlainObject(error?.details)) {
    result.details = Object.fromEntries(Object.entries(error.details)
      .filter(([, value]) => value === null || ["string", "number", "boolean"].includes(typeof value))
      .map(([key, value]) => [
        key,
        typeof value === "string" ? value.slice(0, 2000) : value,
      ]));
  }
  return result;
}

function formatProgress(input) {
  const parts = [];
  const progress = boundedString(input.progress, "progress", 240);
  const checkpointAt = boundedString(input.checkpoint_at, "checkpoint_at", 80);
  const nextCheckAt = boundedString(input.next_check_at, "next_check_at", 80);
  if (progress) parts.push(`进度：${progress}`);
  if (checkpointAt) parts.push(`最近存档：${checkpointAt}`);
  if (nextCheckAt) parts.push(`下次检查：${nextCheckAt}`);
  return parts;
}

function normalizeEventInput(input, binding) {
  const event = boundedString(input.event, "event", 32, true).toLowerCase();
  if (!binding.allowedEvents.includes(event)) {
    throw new NapCatNotifierError("EVENT_NOT_ALLOWED", `binding 不允许事件：${event}`);
  }
  const dedupeKey = boundedString(input.dedupe_key, "dedupe_key", 200, true);
  return {
    event,
    taskId: boundedString(input.task_id, "task_id", 128, true),
    runId: boundedString(input.run_id, "run_id", 128),
    dedupeKey,
    deliveryId: boundedString(input.delivery_id, "delivery_id", 128) || stableDeliveryId("event", dedupeKey),
    summary: boundedString(input.summary, "summary", 500),
    progress: boundedString(input.progress, "progress", 240),
    checkpointAt: boundedString(input.checkpoint_at, "checkpoint_at", 80),
    nextCheckAt: boundedString(input.next_check_at, "next_check_at", 80),
  };
}

function buildTrainingMessage(normalizedInput, nowDate) {
  const lines = [
    `[训练机][${normalizedInput.event.toUpperCase()}]`,
    `任务：${normalizedInput.taskId}`,
    `delivery_id：${normalizedInput.deliveryId}`,
  ];
  if (normalizedInput.runId) lines.push(`运行：${normalizedInput.runId}`);
  lines.push(...formatProgress({
    progress: normalizedInput.progress,
    checkpoint_at: normalizedInput.checkpointAt,
    next_check_at: normalizedInput.nextCheckAt,
  }));
  if (normalizedInput.summary) lines.push(`摘要：${normalizedInput.summary}`);
  lines.push(`时间：${nowDate.toISOString()}`);
  return lines.join("\n");
}

function normalizeTextInput(input) {
  const taskId = boundedString(input.task_id, "task_id", 128);
  const dedupeKey = boundedString(input.dedupe_key, "dedupe_key", 200, true);
  if (input.reply_required !== undefined && typeof input.reply_required !== "boolean") {
    throw new NapCatNotifierError("INVALID_ARGUMENT", "reply_required 必须是布尔值");
  }
  const replyRequired = input.reply_required === true;
  const expectedReply = boundedString(input.expected_reply, "expected_reply", 240);
  const replyDeadlineAt = boundedString(input.reply_deadline_at, "reply_deadline_at", 64);
  const nextCheckAt = boundedString(input.next_check_at, "next_check_at", 64);
  const hasReplyContract = input.reply_required !== undefined || expectedReply || replyDeadlineAt || nextCheckAt;
  if (hasReplyContract && !taskId) {
    throw new NapCatNotifierError("INVALID_ARGUMENT", "回复合同只允许用于带 task_id 的结构化任务消息");
  }
  if (replyRequired && !expectedReply) {
    throw new NapCatNotifierError("INVALID_ARGUMENT", "reply_required=true 时 expected_reply 不能为空");
  }
  if (!replyRequired && (expectedReply || replyDeadlineAt || nextCheckAt)) {
    throw new NapCatNotifierError("INVALID_ARGUMENT", "expected_reply、reply_deadline_at、next_check_at 需要 reply_required=true");
  }
  for (const [name, value] of [["reply_deadline_at", replyDeadlineAt], ["next_check_at", nextCheckAt]]) {
    if (value && !Number.isFinite(Date.parse(value))) {
      throw new NapCatNotifierError("INVALID_ARGUMENT", `${name} 必须是有效 ISO 时间`);
    }
  }
  return {
    event: "message",
    taskId: taskId || "fixed-group-text",
    runId: "",
    dedupeKey,
    deliveryId: boundedString(input.delivery_id, "delivery_id", 128) || stableDeliveryId("text", dedupeKey),
    text: boundedString(input.text, "text", 1000, true),
    sourceMachine: outboundMachineRole(input.source_machine, "source_machine", Boolean(taskId)),
    targetMachine: outboundMachineRole(input.target_machine, "target_machine", Boolean(taskId)),
    replyRequired,
    expectedReply,
    replyDeadlineAt: replyDeadlineAt ? new Date(replyDeadlineAt).toISOString() : "",
    nextCheckAt: nextCheckAt ? new Date(nextCheckAt).toISOString() : "",
  };
}

function buildTextMessage(normalizedInput, nowDate) {
  if (normalizedInput.taskId !== "fixed-group-text") {
    const lines = ["[Codex][TASK_MESSAGE]", `任务：${normalizedInput.taskId}`];
    if (normalizedInput.sourceMachine) lines.push(`来源机器：${normalizedInput.sourceMachine}`);
    if (normalizedInput.targetMachine) lines.push(`目标机器：${normalizedInput.targetMachine}`);
    lines.push(`delivery_id：${normalizedInput.deliveryId}`);
    if (normalizedInput.replyRequired) {
      lines.push("reply_required：true", `expected_reply：${normalizedInput.expectedReply}`);
      if (normalizedInput.replyDeadlineAt) lines.push(`reply_deadline_at：${normalizedInput.replyDeadlineAt}`);
      if (normalizedInput.nextCheckAt) lines.push(`next_check_at：${normalizedInput.nextCheckAt}`);
    }
    lines.push(`正文：${normalizedInput.text}`, `时间：${nowDate.toISOString()}`);
    return lines.join("\n");
  }
  return [
    "[Codex][MESSAGE]",
    `delivery_id：${normalizedInput.deliveryId}`,
    normalizedInput.text,
    `时间：${nowDate.toISOString()}`,
  ].join("\n");
}

function buildTaskFileIndexMessage(normalizedInput, file, nowDate) {
  const lines = [
    "[Codex][TASK_FILE_INDEX]",
    `任务：${normalizedInput.taskId}`,
    `来源机器：${normalizedInput.sourceMachine || "未指定"}`,
    `目标机器：${normalizedInput.targetMachine || "未指定"}`,
    `delivery_id：${normalizedInput.deliveryId}`,
    `file_transport：${file.fileTransport || normalizedInput.fileTransport || FILE_TRANSPORT_GROUP_UPLOAD}`,
    `file_id：${file.fileId}`,
  ];
  if (file.messageSeq) lines.push(`file_message_seq：${file.messageSeq}`);
  if (Number.isSafeInteger(file.busId) && file.busId >= 0) lines.push(`busid：${file.busId}`);
  lines.push(
    `文件名：${file.fileName}`,
    `字节数：${file.fileBytes}`,
    `sha256：${file.sha256}`,
    `时间：${nowDate.toISOString()}`,
  );
  return lines.join("\n");
}

function taskFileIndexDedupeKey(fileDedupeKey) {
  const digest = createHash("sha256").update(fileDedupeKey, "utf8").digest("hex");
  return `task-file-index:${digest}`;
}

function buildChatFileCqMessage(normalizedInput) {
  return `[CQ:file,file=${encodeCqValue(normalizedInput.filePath)},name=${encodeCqValue(normalizedInput.fileName)}]`;
}

function normalizeFileInput(input, maximumFileBytes) {
  const requestedPath = boundedString(input.file_path, "file_path", 4096, true);
  if (!path.isAbsolute(requestedPath)) {
    throw new NapCatNotifierError("FILE_PATH_NOT_ABSOLUTE", "file_path 必须是本机绝对路径");
  }
  let filePath;
  let fileStat;
  try {
    filePath = fs.realpathSync(requestedPath);
    fileStat = fs.statSync(filePath);
  } catch (error) {
    throw new NapCatNotifierError("FILE_NOT_FOUND", `无法读取待发送文件：${requestedPath}`, { cause: error });
  }
  if (!fileStat.isFile()) {
    throw new NapCatNotifierError("FILE_NOT_REGULAR", "file_path 必须指向普通文件");
  }
  if (fileStat.size <= 0) {
    throw new NapCatNotifierError("FILE_EMPTY", "拒绝发送空文件");
  }
  if (fileStat.size > maximumFileBytes) {
    throw new NapCatNotifierError("FILE_TOO_LARGE", `文件超过 ${maximumFileBytes} 字节上限`);
  }
  const requestedName = boundedString(input.name || path.basename(filePath), "name", 255, true);
  if (requestedName !== path.basename(requestedName) || requestedName === "." || requestedName === "..") {
    throw new NapCatNotifierError("INVALID_FILE_NAME", "name 只能是文件名，不能包含目录");
  }
  const taskId = boundedString(input.task_id, "task_id", 128);
  const sourceMachine = outboundMachineRole(input.source_machine, "source_machine", Boolean(taskId));
  const targetMachine = outboundMachineRole(input.target_machine, "target_machine", Boolean(taskId));
  const dedupeKey = boundedString(input.dedupe_key, "dedupe_key", 200, true);
  return {
    event: "file",
    taskId: taskId || "fixed-group-file",
    hasTaskId: Boolean(taskId),
    runId: "",
    dedupeKey,
    deliveryId: boundedString(input.delivery_id, "delivery_id", 128) || stableDeliveryId("file-index", dedupeKey),
    filePath,
    fileName: requestedName,
    fileBytes: fileStat.size,
    sourceMachine,
    targetMachine,
    fileTransport: FILE_TRANSPORT_GROUP_UPLOAD,
  };
}

function normalizeChatFileInput(input, maximumFileBytes) {
  const normalizedInput = normalizeFileInput(input, maximumFileBytes);
  return {
    ...normalizedInput,
    event: "chat_file",
    taskId: normalizedInput.hasTaskId ? normalizedInput.taskId : "fixed-group-chat-file",
    deliveryId: boundedString(input.delivery_id, "delivery_id", 128)
      || stableDeliveryId("chat-file-index", normalizedInput.dedupeKey),
    fileTransport: FILE_TRANSPORT_CHAT_ATTACHMENT,
  };
}

function normalizeDownloadInput(input) {
  const fileId = boundedString(input.file_id, "file_id", 2048, true);
  const destinationDirectory = boundedString(input.destination_dir, "destination_dir", 4096, true);
  if (!path.isAbsolute(destinationDirectory)) {
    throw new NapCatNotifierError("DOWNLOAD_DIRECTORY_NOT_ABSOLUTE", "destination_dir 必须是本机绝对路径");
  }
  const requestedName = boundedString(input.name, "name", 255);
  if (requestedName && (requestedName !== path.basename(requestedName) || requestedName === "." || requestedName === "..")) {
    throw new NapCatNotifierError("INVALID_FILE_NAME", "name 只能是文件名，不能包含目录");
  }
  const expectedFileName = boundedString(input.file_name, "file_name", 255);
  if (expectedFileName && (expectedFileName !== path.basename(expectedFileName) || expectedFileName === "." || expectedFileName === "..")) {
    throw new NapCatNotifierError("INVALID_FILE_NAME", "file_name 只能是文件名，不能包含目录");
  }
  let expectedFileBytes = null;
  if (input.file_bytes !== undefined && input.file_bytes !== null && input.file_bytes !== "") {
    const parsedFileBytes = Number(input.file_bytes);
    if (!Number.isSafeInteger(parsedFileBytes) || parsedFileBytes <= 0) {
      throw new NapCatNotifierError("INVALID_FILE_BYTES", "file_bytes 必须是正安全整数");
    }
    expectedFileBytes = parsedFileBytes;
  }
  const realSeq = boundedString(input.real_seq, "real_seq", 64);
  const fileTransport = boundedString(input.file_transport, "file_transport", 64);
  const messageSeq = boundedString(input.message_seq, "message_seq", 64);
  let busId = null;
  if (input.busid !== undefined && input.busid !== null && input.busid !== "") {
    const parsedBusId = Number(input.busid);
    if (!Number.isSafeInteger(parsedBusId) || parsedBusId < 0) {
      throw new NapCatNotifierError("INVALID_BUS_ID", "busid 必须是非负安全整数");
    }
    busId = parsedBusId;
  }
  return {
    fileId,
    destinationDirectory: path.resolve(destinationDirectory),
    requestedName,
    expectedFileName,
    expectedFileBytes,
    realSeq,
    fileTransport,
    messageSeq,
    busId,
  };
}

function sha256File(filePath) {
  return new Promise((resolve, reject) => {
    const digest = createHash("sha256");
    const stream = fs.createReadStream(filePath);
    stream.on("error", reject);
    stream.on("data", (chunk) => digest.update(chunk));
    stream.on("end", () => resolve(digest.digest("hex")));
  });
}

export function createNapCatNotifier(options = {}) {
  const env = options.env ?? process.env;
  const cwd = options.cwd ?? process.cwd();
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const now = options.now ?? (() => new Date());
  const writeState = options.writeState ?? atomicWriteJson;
  const bindingPath = resolveConfiguredPath(
    env.NAPCAT_MCP_BINDING_PATH,
    "binding.json",
    cwd,
    env,
  );
  const statePath = resolveConfiguredPath(
    env.NAPCAT_MCP_STATE_PATH,
    path.join("state", "dedupe.json"),
    cwd,
    env,
  );
  const configuredDataRoot = env.CODEX_TOOLKIT_NAPCAT_DATA_ROOT?.trim();
  const supervisorStateDir = configuredDataRoot
    ? path.join(resolveConfiguredPath(configuredDataRoot, ".", cwd, env), "state")
    : path.dirname(statePath);
  const supervisorRuntimeStatePath = options.supervisorRuntimeStatePath
    ?? path.join(supervisorStateDir, "supervisor-runtime.json");
  const baseUrl = String(env.NAPCAT_HTTP_URL || "http://127.0.0.1:3010").replace(/\/+$/, "");
  const accessToken = String(env.NAPCAT_ACCESS_TOKEN || "");
  const allowEmptyToken = env.NAPCAT_ALLOW_EMPTY_TOKEN === "1";
  const timeoutMs = positiveInteger(env.NAPCAT_HTTP_TIMEOUT_MS, 10000, 1000, 120000);
  const fileUploadTimeoutMs = positiveInteger(env.NAPCAT_FILE_UPLOAD_TIMEOUT_MS, 600000, 10000, 1800000);
  const fileDownloadTimeoutMs = positiveInteger(env.NAPCAT_FILE_DOWNLOAD_TIMEOUT_MS, 600000, 10000, 1800000);
  const maximumFileBytes = positiveInteger(env.NAPCAT_MAX_FILE_BYTES, 2147483648, 1, 10737418240);
  const groupFileAutoCleanupEnabled = env.NAPCAT_GROUP_FILE_AUTO_CLEANUP_ENABLED !== "0";
  const groupFileCountLimit = positiveInteger(
    env.NAPCAT_GROUP_FILE_COUNT_LIMIT,
    DEFAULT_GROUP_FILE_COUNT_LIMIT,
    100,
    100000,
  );
  const groupFileCleanupBatch = positiveInteger(
    env.NAPCAT_GROUP_FILE_CLEANUP_BATCH,
    DEFAULT_GROUP_FILE_CLEANUP_BATCH,
    1,
    500,
  );
  const groupFileCleanupPaceMs = positiveInteger(
    env.NAPCAT_GROUP_FILE_CLEANUP_PACE_MS,
    DEFAULT_GROUP_FILE_CLEANUP_PACE_MS,
    0,
    5000,
  );
  const groupFileScanCount = positiveInteger(
    env.NAPCAT_GROUP_FILE_SCAN_COUNT,
    Math.max(DEFAULT_GROUP_FILE_SCAN_COUNT, groupFileCountLimit),
    100,
    5000,
  );
  const inFlight = new Set();

  if (typeof fetchImpl !== "function") {
    throw new NapCatNotifierError("FETCH_UNAVAILABLE", "当前 Node 运行时没有 fetch 支持");
  }

  function writeStateAfterSideEffect(state) {
    try {
      writeState(statePath, state);
      return null;
    } catch (error) {
      return {
        ...publicError(error),
        code: error?.code || "STATE_WRITE_FAILED",
      };
    }
  }

  function persistenceResult(error) {
    return {
      statePersisted: error === null,
      statePersistenceError: error,
      ...(error ? { retryRecommended: false } : {}),
    };
  }

  function loadBinding() {
    return normalizeBinding(readJsonFile(bindingPath, "BINDING_MISSING"));
  }

  function requireConnectionConfiguration() {
    if (!/^https?:\/\/127\.0\.0\.1(?::\d+)?$/i.test(baseUrl) && !/^https?:\/\/localhost(?::\d+)?$/i.test(baseUrl)) {
      throw new NapCatNotifierError("NON_LOOPBACK_URL", "NAPCAT_HTTP_URL 必须是本机回环地址");
    }
    if (!accessToken && !allowEmptyToken) {
      throw new NapCatNotifierError("TOKEN_MISSING", "未配置 NAPCAT_ACCESS_TOKEN");
    }
  }

  async function callOneBotWithContext(action, params, requestTimeoutMs, context) {
    requireConnectionConfiguration();
    const controller = new AbortController();
    const hasSideEffects = ["send_group_msg", "send_private_msg", "upload_group_file", "upload_private_file"].includes(action);
    const abortFromCaller = () => controller.abort(context.signal.reason);
    context.signal.addEventListener("abort", abortFromCaller, { once: true });
    if (context.signal.aborted) abortFromCaller();
    const timeout = setTimeout(() => controller.abort(new NapCatNotifierError("ONEBOT_TIMEOUT", `OneBot 请求 ${action} 超时`, {
      outcomeUnknown: hasSideEffects,
    })), requestTimeoutMs);
    function wait(start) {
      if (controller.signal.aborted) return Promise.reject(controller.signal.reason);
      return new Promise((resolve, reject) => {
        let settled = false;
        const onAbort = () => { settled = true; reject(controller.signal.reason); };
        controller.signal.addEventListener("abort", onAbort, { once: true });
        Promise.resolve().then(() => {
          controller.signal.throwIfAborted();
          return start();
        }).then((value) => {
          controller.signal.removeEventListener("abort", onAbort);
          if (settled) { Promise.resolve().then(() => value?.body?.cancel()).catch(() => {}); return; }
          settled = true;
          controller.signal.aborted ? reject(controller.signal.reason) : resolve(value);
        }, (error) => {
          controller.signal.removeEventListener("abort", onAbort);
          if (!settled) { settled = true; reject(error); }
        });
      });
    }
    try {
      const response = await wait(() => fetchImpl(`${baseUrl}/${action}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}),
        },
        body: JSON.stringify(params),
        signal: controller.signal,
        ...(context?.rejectRedirect === true ? { redirect: "error" } : {}),
      }));
      const responseText = await wait(() => response.text());
      let envelope;
      try { envelope = JSON.parse(responseText); } catch (error) {
        throw new NapCatNotifierError("ONEBOT_INVALID_JSON", `OneBot ${action} 返回了无效 JSON`, {
          cause: error, outcomeUnknown: response.ok,
        });
      }
      if (!response.ok) throw new NapCatNotifierError("ONEBOT_HTTP_ERROR", `OneBot ${action} 返回 HTTP ${response.status}`, {
        outcomeUnknown: hasSideEffects && response.status >= 500,
        details: { status: response.status, retcode: envelope?.retcode ?? null },
      });
      if (envelope?.status !== "ok" || Number(envelope?.retcode ?? 0) !== 0) {
        throw new NapCatNotifierError("ONEBOT_ACTION_FAILED", `OneBot ${action} 执行失败`, {
          outcomeUnknown: hasSideEffects,
          details: { retcode: envelope?.retcode ?? null, wording: envelope?.wording ?? "" },
        });
      }
      controller.signal.throwIfAborted();
      return envelope.data ?? null;
    } catch (error) {
      if (controller.signal.aborted && controller.signal.reason instanceof NapCatNotifierError) throw controller.signal.reason;
      if (error instanceof NapCatNotifierError) throw error;
      throw new NapCatNotifierError(controller.signal.aborted ? "ONEBOT_TIMEOUT" : "ONEBOT_NETWORK_ERROR",
        controller.signal.aborted ? `OneBot 请求 ${action} 超时` : `OneBot 请求 ${action} 失败`, {
          cause: error, outcomeUnknown: true,
        });
    } finally {
      clearTimeout(timeout);
      context.signal.removeEventListener("abort", abortFromCaller);
    }
  }

  async function callOneBot(action, params = {}, requestTimeoutMs = timeoutMs, context) {
    if (context?.signal) return callOneBotWithContext(action, params, requestTimeoutMs, context);
    requireConnectionConfiguration();
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), requestTimeoutMs);
    let response;
    try {
      response = await fetchImpl(`${baseUrl}/${action}`, {
        method: "POST",
        ...(context?.rejectRedirect === true ? { redirect: "error" } : {}),
        headers: {
          "Content-Type": "application/json",
          ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}),
        },
        body: JSON.stringify(params),
        signal: controller.signal,
      });
    } catch (error) {
      const aborted = error?.name === "AbortError";
      throw new NapCatNotifierError(
        aborted ? "ONEBOT_TIMEOUT" : "ONEBOT_NETWORK_ERROR",
        aborted ? `OneBot 请求 ${action} 超时` : `OneBot 请求 ${action} 失败`,
        { cause: error, outcomeUnknown: true },
      );
    } finally {
      clearTimeout(timeout);
    }

    let envelope;
    const responseText = await response.text();
    try {
      envelope = JSON.parse(responseText);
    } catch (error) {
      throw new NapCatNotifierError("ONEBOT_INVALID_JSON", `OneBot ${action} 返回了无效 JSON`, {
        cause: error,
        outcomeUnknown: response.ok,
      });
    }
    if (!response.ok) {
      throw new NapCatNotifierError("ONEBOT_HTTP_ERROR", `OneBot ${action} 返回 HTTP ${response.status}`, {
        outcomeUnknown: (
          action === "send_group_msg"
          || action === "send_private_msg"
          || action === "upload_group_file"
          || action === "upload_private_file"
        ) && response.status >= 500,
        details: { status: response.status, retcode: envelope?.retcode ?? null },
      });
    }
    if (envelope?.status !== "ok" || Number(envelope?.retcode ?? 0) !== 0) {
      throw new NapCatNotifierError("ONEBOT_ACTION_FAILED", `OneBot ${action} 执行失败`, {
        outcomeUnknown:
          action === "send_group_msg"
          || action === "send_private_msg"
          || action === "upload_group_file"
          || action === "upload_private_file",
        details: { retcode: envelope?.retcode ?? null, wording: envelope?.wording ?? "" },
      });
    }
    return envelope.data ?? null;
  }

  async function readGroupHistoryEvidence(groupId, count = 50, messageSeq = "") {
    const history = await callOneBot("get_group_msg_history", {
      group_id: groupId,
      ...(messageSeq ? { message_seq: messageSeq } : {}),
      count,
      reverse_order: false,
      disable_get_url: true,
      parse_mult_msg: false,
      quick_reply: false,
    });
    return summarizeGroupHistory(
      Array.isArray(history?.messages) ? history.messages : [],
      loadBinding().expectedSelfId,
    );
  }

  async function readGroupHistoryForReconciliation(groupId, maxPages = 10) {
    const messagesByKey = new Map();
    const seenCursors = new Set();
    let cursor = "";
    let pagesScanned = 0;
    let stopReason = "page_limit_reached";
    while (pagesScanned < maxPages) {
      const page = await readGroupHistoryEvidence(groupId, 50, cursor);
      pagesScanned += 1;
      let added = 0;
      for (const message of page) {
        const key = `${message.messageId}\0${message.messageSeq}\0${message.realSeq}\0${message.time}`;
        if (messagesByKey.has(key)) continue;
        messagesByKey.set(key, message);
        added += 1;
      }
      if (!page.length || added === 0) {
        stopReason = "history_exhausted";
        break;
      }
      const numericMessageSeqs = page
        .map((message) => numericRealSeq(message.messageSeq))
        .filter((value) => value !== null);
      const nextCursor = numericMessageSeqs.length ? String(Math.min(...numericMessageSeqs)) : "";
      const currentCursor = numericRealSeq(cursor);
      if (
        !nextCursor
        || seenCursors.has(nextCursor)
        || (currentCursor !== null && Number(nextCursor) >= currentCursor)
      ) {
        stopReason = "missing_or_repeated_cursor";
        break;
      }
      seenCursors.add(nextCursor);
      cursor = nextCursor;
    }
    return {
      messages: [...messagesByKey.values()],
      pagesScanned,
      stopReason,
    };
  }

  async function captureGroupHistoryCheckpoint(groupId) {
    const messages = await readGroupHistoryEvidence(groupId);
    const realSeqValues = messages
      .map((message) => numericRealSeq(message.realSeq))
      .filter((value) => value !== null);
    return {
      maxRealSeq: realSeqValues.length ? Math.max(...realSeqValues) : null,
      messageCount: messages.length,
    };
  }

  async function verifyGroupHistoryDelivery(
    groupId,
    expectedMessage,
    expectedMessageId,
    checkpoint,
    expectedSelfId,
    expectedAttachments = [],
  ) {
    const messages = await readGroupHistoryEvidence(groupId);
    const expectedText = expectedMessageComparableText(expectedMessage, expectedAttachments);
    const candidate = messages.find((message) =>
      message.messageId === expectedMessageId
      && expectedMessageComparableText(message.text, expectedAttachments) === expectedText
      && summarizedMessageHasExpectedAttachments(message, expectedAttachments)
    );
    if (!candidate) {
      throw new NapCatNotifierError("MESSAGE_VERIFY_HISTORY_MISSING", "群历史没有找到本次消息的独立记录");
    }
    if (candidate.senderId && candidate.senderId !== expectedSelfId) {
      throw new NapCatNotifierError(
        "MESSAGE_VERIFY_HISTORY_SENDER_MISMATCH",
        "群历史中的匹配消息明确属于另一个发送账号",
      );
    }
    if (!candidate.isSelf) {
      throw new NapCatNotifierError("MESSAGE_VERIFY_HISTORY_NOT_SELF", "群历史中的匹配消息不是当前 OneBot 账号的发送记录");
    }
    const beforeRealSeq = numericRealSeq(checkpoint?.maxRealSeq);
    const deliveredRealSeq = numericRealSeq(candidate.realSeq);
    const emptyHistoryCheckpoint = Number(checkpoint?.messageCount) === 0;
    const realSeqAdvanced = deliveredRealSeq !== null
      && (beforeRealSeq === null ? emptyHistoryCheckpoint : deliveredRealSeq > beforeRealSeq);
    if (!realSeqAdvanced) {
      throw new NapCatNotifierError("MESSAGE_VERIFY_HISTORY_NOT_VISIBLE", "群历史只找到本地 self 记录，但真实序号没有前进，不能证明用户端可见", {
        details: {
          realSeqBefore: beforeRealSeq,
          deliveredRealSeq,
          postType: candidate.postType,
          messageSentType: candidate.messageSentType,
        },
      });
    }
    return {
      evidence: realSeqAdvanced
        ? (beforeRealSeq === null
          ? "onebot_action_and_first_self_history_record"
          : "onebot_action_and_self_history_sequence_advanced")
        : "onebot_action_and_matching_self_history_record",
      userVisibilityVerified: false,
      realSeqAdvanced,
      realSeqBefore: beforeRealSeq,
      deliveredRealSeq,
      messageSeq: candidate.messageSeq,
      postType: candidate.postType,
      messageSentType: candidate.messageSentType,
    };
  }

  async function reconcilePendingGroupMessage(binding, normalizedInput, existing, configuredTargetKey) {
    if (existing?.status !== "pending_send") return { entry: existing, reconciled: false };
    let targetId = String(existing.targetId ?? "");
    try {
      if (configuredTargetKey) {
        const targetCheck = await checkConfiguredTarget(binding, configuredTargetKey);
        if (targetCheck.target.type !== "group") {
          return {
            entry: {
              ...existing,
              reconciliation: { status: "unresolved", reason: "private_target_requires_explicit_receipt" },
            },
            reconciled: false,
          };
        }
        targetId = targetId || targetCheck.target.id;
      } else {
        await checkTarget(binding);
        targetId = targetId || binding.groupId;
      }
      const beforeRealSeq = numericRealSeq(existing.historyRealSeqBefore);
      const historyScan = await readGroupHistoryForReconciliation(targetId);
      const messages = historyScan.messages;
      const expectedAttachments = Array.isArray(existing.expectedAttachments) ? existing.expectedAttachments : [];
      const expectedDigest = existing.expectedMessageSha256 || comparableDeliveryTextSha256(normalizedInput.message, expectedAttachments);
      const createdAtMs = Date.parse(existing.createdAt ?? "");
      const candidates = messages.filter((message) =>
        message.isSelf
        && comparableDeliveryTextSha256(message.text, expectedAttachments) === expectedDigest
        && summarizedMessageHasExpectedAttachments(message, expectedAttachments)
        && (
          !Number.isFinite(createdAtMs)
          || (
            Number.isFinite(Date.parse(message.time ?? ""))
            && Date.parse(message.time) >= createdAtMs - RECONCILIATION_CLOCK_SKEW_MS
          )
        )
      );
      const emptyHistoryCheckpoint = Number(existing.historyMessageCountBefore) === 0;
      const reusedSequenceCandidate = candidates.find((message) => {
        const candidateRealSeq = numericRealSeq(message.realSeq);
        return message.historyEvidence === "self_history_reused_sequence"
          || (beforeRealSeq !== null && candidateRealSeq !== null && candidateRealSeq <= beforeRealSeq);
      });
      const checkedAt = now().toISOString();
      const unresolvedReason = candidates.length > 1
        ? "multiple_self_history_candidates"
        : (reusedSequenceCandidate
            ? "self_history_reused_sequence"
            : (candidates.length === 1
                ? "self_history_unconfirmed"
                : (beforeRealSeq === null && !emptyHistoryCheckpoint
                    ? "missing_pre_send_checkpoint"
                    : "no_matching_self_history")));
      const state = loadState(statePath);
      const currentEntry = state.entries[normalizedInput.dedupeKey] || existing;
      const unresolvedEntry = {
        ...currentEntry,
        reconciliation: {
          status: "unresolved",
          reason: unresolvedReason,
          candidateCount: candidates.length,
          candidateMessageId: candidates.length === 1 ? candidates[0].messageId : "",
          candidateRealSeq: candidates.length === 1 ? numericRealSeq(candidates[0].realSeq) : null,
          realSeqBefore: beforeRealSeq,
          userVisibilityVerified: false,
          historyPagesScanned: historyScan.pagesScanned,
          historyStopReason: historyScan.stopReason,
          checkedAt,
        },
      };
      state.entries[normalizedInput.dedupeKey] = unresolvedEntry;
      writeState(statePath, state);
      return { entry: unresolvedEntry, reconciled: false };
    } catch (error) {
      return {
        entry: {
          ...existing,
          reconciliation: {
            status: "unresolved",
            reason: "reconciliation_check_failed",
            error: publicError(error),
          },
        },
        reconciled: false,
      };
    }
  }

  async function cleanupGroupFilesBeforeUpload(groupId) {
    const summary = {
      enabled: groupFileAutoCleanupEnabled,
      groupId: String(groupId),
      checked: false,
      cleanupNeeded: false,
      deletedCount: 0,
      failedCount: 0,
      effectiveLimit: groupFileCountLimit,
      cleanupBatch: groupFileCleanupBatch,
      scanCount: groupFileScanCount,
      reportedFileCount: null,
      reportedLimitCount: null,
      reportedUsedSpace: null,
      reportedTotalSpace: null,
      listedRootFiles: 0,
      listedRootBytes: 0,
      oldestFileTime: null,
      newestFileTime: null,
      deletedSample: [],
      error: null,
    };
    if (!groupFileAutoCleanupEnabled) {
      return summary;
    }

    let systemInfo;
    try {
      systemInfo = await callOneBot("get_group_file_system_info", { group_id: groupId });
      summary.checked = true;
      summary.reportedFileCount = positiveNumberOrNull(systemInfo?.file_count);
      summary.reportedLimitCount = positiveNumberOrNull(systemInfo?.limit_count);
      summary.reportedUsedSpace = positiveNumberOrNull(systemInfo?.used_space);
      summary.reportedTotalSpace = positiveNumberOrNull(systemInfo?.total_space);
    } catch (error) {
      summary.error = publicError(error);
      return summary;
    }

    if (summary.reportedFileCount !== null && summary.reportedFileCount < groupFileCountLimit) {
      return summary;
    }

    let rootFiles;
    try {
      const rootData = await callOneBot("get_group_root_files", {
        group_id: groupId,
        file_count: groupFileScanCount,
      });
      rootFiles = Array.isArray(rootData?.files) ? rootData.files : [];
    } catch (error) {
      summary.error = publicError(error);
      return summary;
    }

    summary.listedRootFiles = rootFiles.length;
    summary.listedRootBytes = rootFiles.reduce((total, file) => total + (positiveNumberOrNull(file?.file_size ?? file?.size) ?? 0), 0);
    const fileTimes = rootFiles.map(groupFileTimestamp).filter((value) => value !== null);
    if (fileTimes.length) {
      summary.oldestFileTime = Math.min(...fileTimes);
      summary.newestFileTime = Math.max(...fileTimes);
    }

    const observedCount = Math.max(summary.reportedFileCount ?? 0, rootFiles.length);
    if (observedCount < groupFileCountLimit) {
      return summary;
    }
    summary.cleanupNeeded = true;

    const candidates = rootFiles
      .map((file, index) => ({ file, index, timestamp: groupFileTimestamp(file) }))
      .filter(({ file }) => {
        const fileId = String(file?.file_id ?? "");
        const fileName = String(file?.file_name ?? "");
        return Boolean(fileId) && !RELAY_FILE_BUNDLE_NAME_RE.test(fileName);
      })
      .sort((left, right) => {
        const leftTime = left.timestamp ?? Number.MAX_SAFE_INTEGER;
        const rightTime = right.timestamp ?? Number.MAX_SAFE_INTEGER;
        if (leftTime !== rightTime) return leftTime - rightTime;
        return left.index - right.index;
      })
      .slice(0, groupFileCleanupBatch);

    for (let index = 0; index < candidates.length; index += 1) {
      const { file } = candidates[index];
      if (index > 0 && groupFileCleanupPaceMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, groupFileCleanupPaceMs));
      }
      try {
        await callOneBot("delete_group_file", {
          group_id: groupId,
          file_id: String(file.file_id),
        });
        summary.deletedCount += 1;
        if (summary.deletedSample.length < 10) {
          summary.deletedSample.push(summarizeGroupFileForCleanup(file));
        }
      } catch (error) {
        summary.failedCount += 1;
        summary.error = publicError(error);
        break;
      }
    }

    return summary;
  }

  function verifyLogin(binding, loginInfo) {
    const actualSelfId = String(loginInfo?.user_id ?? loginInfo?.self_id ?? "");
    const actualNickname = String(loginInfo?.nickname ?? "");
    if (binding.expectedSelfId && actualSelfId !== binding.expectedSelfId) {
      throw new NapCatNotifierError("SELF_ID_MISMATCH", "当前 NapCat 登录账号与 binding 不一致", {
        details: { expectedSelfId: binding.expectedSelfId, actualSelfId },
      });
    }
    if (binding.expectedNickname && actualNickname && actualNickname !== binding.expectedNickname) {
      throw new NapCatNotifierError("NICKNAME_MISMATCH", "当前 NapCat 昵称与 binding 不一致", {
        details: { expectedNickname: binding.expectedNickname, actualNickname },
      });
    }
    return { actualSelfId, actualNickname };
  }

  function verifyGroup(binding, groupInfo) {
    const actualGroupId = String(groupInfo?.group_id ?? "");
    const actualGroupName = String(groupInfo?.group_name ?? "");
    const actualMemberCount = Number(groupInfo?.member_count ?? 0);
    if (actualGroupId !== binding.groupId) {
      throw new NapCatNotifierError("GROUP_ID_MISMATCH", "OneBot 返回的群号与 binding 不一致");
    }
    if (actualGroupName !== binding.groupName) {
      throw new NapCatNotifierError("GROUP_NAME_MISMATCH", "目标群名与 binding 不一致", {
        details: { expected: binding.groupName, actual: actualGroupName },
      });
    }
    if (actualMemberCount !== binding.expectedMemberCount) {
      throw new NapCatNotifierError("GROUP_MEMBER_COUNT_MISMATCH", "目标群成员数与 binding 不一致", {
        details: { expected: binding.expectedMemberCount, actual: actualMemberCount },
      });
    }
    return { actualGroupId, actualGroupName, actualMemberCount };
  }

  async function checkTarget(binding) {
    if (!binding.expectedSelfId || !binding.groupId) {
      throw new NapCatNotifierError("BINDING_INCOMPLETE", "binding.json 尚未填写 expectedSelfId 和 groupId");
    }
    const runtimeStatus = await callOneBot("get_status");
    if (runtimeStatus?.online !== true || runtimeStatus?.good !== true) {
      throw new NapCatNotifierError("NAPCAT_NOT_READY", "NapCat 当前不在线或状态异常");
    }
    const login = verifyLogin(binding, await callOneBot("get_login_info"));
    const group = binding.requireGroupIdentityCheckBeforeSend
      ? verifyGroup(binding, await callOneBot("get_group_info", { group_id: binding.groupId, no_cache: true }))
      : { actualGroupId: binding.groupId, actualGroupName: binding.groupName, actualMemberCount: null };
    return { runtimeStatus, login, group };
  }

  function requireControlPlane(binding) {
    if (!binding.controlPlane.enabled) {
      throw new NapCatNotifierError("CONTROL_PLANE_DISABLED", "binding 尚未启用 controlPlane");
    }
    return binding.controlPlane;
  }

  async function checkConfiguredTarget(binding, targetKey, context = {}) {
    const scopedCall = (action, params = {}) => callOneBot(action, params, undefined, context);
    const controlPlane = requireControlPlane(binding);
    const resolvedKey = boundedString(
      targetKey || controlPlane.defaultTargetKey,
      "target_key",
      64,
      true,
    );
    const target = controlPlane.targets[resolvedKey];
    if (!target) {
      throw new NapCatNotifierError("CONTROL_TARGET_NOT_FOUND", `binding 未定义控制目标：${resolvedKey}`);
    }
    const runtimeStatus = await scopedCall("get_status");
    if (runtimeStatus?.online !== true || runtimeStatus?.good !== true) {
      throw new NapCatNotifierError("NAPCAT_NOT_READY", "NapCat 当前不在线或状态异常");
    }
    const login = verifyLogin(binding, await scopedCall("get_login_info"));
    if (target.type === "private") {
      const friends = await scopedCall("get_friend_list", { no_cache: true });
      const friend = (Array.isArray(friends) ? friends : [])
        .find((item) => String(item?.user_id ?? "") === target.id);
      if (!friend) {
        throw new NapCatNotifierError("PRIVATE_TARGET_NOT_FRIEND", `私聊目标不在当前账号好友列表：${resolvedKey}`);
      }
      return {
        runtimeStatus,
        login,
        target: {
          targetKey: resolvedKey,
          type: "private",
          id: target.id,
          name: target.name || String(friend.remark ?? friend.nickname ?? ""),
        },
      };
    }
    const groupInfo = await scopedCall("get_group_info", { group_id: target.id, no_cache: true });
    if (context.strictGroupIdentity === true && String(groupInfo?.group_id ?? "") !== target.id) {
      throw new NapCatNotifierError("CONTROL_GROUP_ID_MISMATCH", `控制群号与 binding 不一致：${resolvedKey}`);
    }
    const actualName = String(groupInfo?.group_name ?? "");
    const actualMemberCount = Number(groupInfo?.member_count ?? 0);
    if (target.name && actualName !== target.name) {
      throw new NapCatNotifierError("CONTROL_GROUP_NAME_MISMATCH", `控制群名称与 binding 不一致：${resolvedKey}`);
    }
    if (target.expectedMemberCount && actualMemberCount !== target.expectedMemberCount) {
      throw new NapCatNotifierError("CONTROL_GROUP_MEMBER_COUNT_MISMATCH", `控制群成员数与 binding 不一致：${resolvedKey}`);
    }
    return {
      runtimeStatus,
      login,
      target: {
        targetKey: resolvedKey,
        type: "group",
        id: target.id,
        name: actualName,
        memberCount: actualMemberCount,
        mentionUserId: target.mentionUserId || "",
      },
    };
  }

  function getControlPlaneConfig() {
    const binding = loadBinding();
    const controlPlane = binding.controlPlane;
    return {
      enabled: controlPlane.enabled,
      machineIngressEnabled: controlPlane.machineIngressEnabled,
      localMachine: controlPlane.localMachine,
      trustedPeerQq: controlPlane.trustedPeerQq,
      expectedSelfId: binding.expectedSelfId,
      defaultTargetKey: controlPlane.defaultTargetKey,
      targets: Object.fromEntries(Object.entries(controlPlane.targets).map(([key, target]) => [
        key,
        {
          type: target.type,
          name: target.name,
          expectedMemberCount: target.expectedMemberCount,
          mentionConfigured: Boolean(target.mentionUserId),
        },
      ])),
    };
  }

  async function readConfiguredTargetMessages(input = {}) {
    const binding = loadBinding();
    const targetCheck = await checkConfiguredTarget(binding, input.target_key);
    const count = positiveInteger(input.count, 20, 1, 50);
    const action = targetCheck.target.type === "private"
      ? "get_friend_msg_history"
      : "get_group_msg_history";
    const history = await callOneBot(action, {
      ...(targetCheck.target.type === "private"
        ? { user_id: targetCheck.target.id }
        : { group_id: targetCheck.target.id }),
      count,
      reverse_order: input.reverse_order === true,
      disable_get_url: true,
      parse_mult_msg: false,
      quick_reply: false,
    });
    const messages = (Array.isArray(history?.messages) ? history.messages : [])
      .map((message) => summarizeGroupMessage(message, binding.expectedSelfId, input.include_owner_event_content === true));
    return {
      target: targetCheck.target,
      identity: targetCheck.login,
      requestedCount: count,
      returnedCount: messages.length,
      messages,
    };
  }

  async function status(optionsInput = {}) {
    let binding;
    try {
      binding = loadBinding();
      requireConnectionConfiguration();
    } catch (error) {
      return {
        ready: false,
        reachable: false,
        bindingPath,
        statePath,
        baseUrl,
        tokenConfigured: Boolean(accessToken),
        error: publicError(error),
      };
    }
    let runtimeStatus;
    try {
      runtimeStatus = await callOneBot("get_status", {}, timeoutMs, { rejectRedirect: true });
      const loginInfo = await callOneBot("get_login_info");
      let identity = null;
      let identityError = null;
      try {
        identity = verifyLogin(binding, loginInfo);
      } catch (error) {
        identityError = publicError(error);
      }
      let group = null;
      let groupError = null;
      if (optionsInput.include_group !== false && binding.groupId) {
        try {
          group = verifyGroup(binding, await callOneBot("get_group_info", {
            group_id: binding.groupId,
            no_cache: true,
          }));
        } catch (error) {
          groupError = publicError(error);
        }
      }
      const ready = Boolean(
        identity
        && (optionsInput.include_group === false || !binding.groupId || group)
        && runtimeStatus?.online === true
        && runtimeStatus?.good === true
      );
      return {
        ready,
        reachable: true,
        baseUrl,
        tokenConfigured: Boolean(accessToken),
        binding: {
          bindingName: binding.bindingName,
          expectedSelfId: binding.expectedSelfId,
          expectedNickname: binding.expectedNickname,
          groupId: binding.groupId,
          groupName: binding.groupName,
          expectedMemberCount: binding.expectedMemberCount,
        },
        controlPlane: {
          enabled: binding.controlPlane.enabled,
          machineIngressEnabled: binding.controlPlane.machineIngressEnabled,
          machineIngressReady: Boolean(
            ready
            && binding.controlPlane.enabled
            && binding.controlPlane.machineIngressEnabled
            && binding.controlPlane.localMachine
            && binding.controlPlane.trustedPeerQq
          ),
          localMachine: binding.controlPlane.localMachine,
          trustedPeerConfigured: Boolean(binding.controlPlane.trustedPeerQq),
          targetCount: Object.keys(binding.controlPlane.targets).length,
          defaultTargetKey: binding.controlPlane.defaultTargetKey,
        },
        runtimeStatus,
        identity,
        identityError,
        group,
        groupError,
        ...readManualLoginStatus(runtimeStatus, supervisorRuntimeStatePath, now),
      };
    } catch (error) {
      const loopbackProbe = oneBotLoopbackProbe(error, baseUrl);
      return {
        ready: false,
        reachable: runtimeStatus !== undefined,
        baseUrl,
        tokenConfigured: Boolean(accessToken),
        binding: {
          bindingName: binding.bindingName,
          expectedSelfId: binding.expectedSelfId,
          groupId: binding.groupId,
          groupName: binding.groupName,
        },
        controlPlane: {
          enabled: binding.controlPlane.enabled,
          machineIngressEnabled: binding.controlPlane.machineIngressEnabled,
          machineIngressReady: false,
          localMachine: binding.controlPlane.localMachine,
          trustedPeerConfigured: Boolean(binding.controlPlane.trustedPeerQq),
          targetCount: Object.keys(binding.controlPlane.targets).length,
          defaultTargetKey: binding.controlPlane.defaultTargetKey,
        },
        ...(runtimeStatus === undefined ? {} : { runtimeStatus }),
        error: publicError(error),
        ...(runtimeStatus === undefined && loopbackProbe === "loopback_family_unverified" ? { offlineRecoveryProbe: loopbackProbe } : {}),
        ...readManualLoginStatus(runtimeStatus, supervisorRuntimeStatePath, now, loopbackProbe === "connection_refused"),
      };
    }
  }

  async function discoverTarget() {
    const binding = loadBinding();
    const loginInfo = await callOneBot("get_login_info");
    const identity = verifyLogin(binding, loginInfo);
    const groups = await callOneBot("get_group_list", { no_cache: true });
    const candidates = (Array.isArray(groups) ? groups : [])
      .filter((group) => String(group.group_name ?? "") === binding.groupName)
      .filter((group) => Number(group.member_count ?? 0) === binding.expectedMemberCount)
      .map((group) => ({
        groupId: String(group.group_id ?? ""),
        groupName: String(group.group_name ?? ""),
        memberCount: Number(group.member_count ?? 0),
      }));
    return {
      bindingName: binding.bindingName,
      identity,
      expectedGroupName: binding.groupName,
      expectedMemberCount: binding.expectedMemberCount,
      candidates,
      uniqueMatch: candidates.length === 1 ? candidates[0] : null,
    };
  }

  async function readRecentMessages(input = {}) {
    const binding = loadBinding();
    const targetCheck = await checkTarget(binding);
    const count = positiveInteger(input.count, 20, 1, 50);
    const messageSeq = boundedString(input.message_seq, "message_seq", 64);
    const requestedTaskId = boundedString(input.task_id, "task_id", 128);
    const history = await callOneBot("get_group_msg_history", {
      group_id: binding.groupId,
      ...(messageSeq ? { message_seq: messageSeq } : {}),
      count,
      reverse_order: input.reverse_order === true,
      disable_get_url: true,
      parse_mult_msg: false,
      quick_reply: false,
    });
    const summarizedMessages = summarizeGroupHistory(
      Array.isArray(history?.messages) ? history.messages : [],
      binding.expectedSelfId,
    );
    const includeSelfHistory = input.include_self_history === true;
    const suppressedMessages = includeSelfHistory
      ? []
      : summarizedMessages.filter((message) => !message.safeForTaskRead);
    const scannedMessages = includeSelfHistory
      ? summarizedMessages
      : summarizedMessages.filter((message) => message.safeForTaskRead);
    const messages = requestedTaskId
      ? scannedMessages.filter((message) => message.taskId === requestedTaskId)
      : scannedMessages;
    return {
      target: targetCheck.group,
      identity: targetCheck.login,
      requestedCount: count,
      requestedTaskId: requestedTaskId || null,
      includeSelfHistory,
      scannedCount: summarizedMessages.length,
      safeScannedCount: scannedMessages.length,
      suppressedSelfHistoryCount: suppressedMessages.length,
      suppressedSelfHistoryMessageIds: suppressedMessages.map((message) => message.messageId),
      suppressedUnverifiedLocalEchoCount: suppressedMessages.length,
      suppressedUnverifiedLocalEchoMessageIds: suppressedMessages.map((message) => message.messageId),
      returnedCount: messages.length,
      messages,
    };
  }

  function previewTrainingEvent(input) {
    const binding = loadBinding();
    const normalizedInput = normalizeEventInput(input, binding);
    return {
      bindingName: binding.bindingName,
      target: {
        groupId: binding.groupId,
        groupName: binding.groupName,
        expectedMemberCount: binding.expectedMemberCount,
      },
      event: normalizedInput.event,
      dedupeKey: normalizedInput.dedupeKey,
      message: buildTrainingMessage(normalizedInput, now()),
    };
  }

  function previewTextMessage(input) {
    const binding = loadBinding();
    const normalizedInput = normalizeTextInput(input);
    return {
      bindingName: binding.bindingName,
      target: {
        groupId: binding.groupId,
        groupName: binding.groupName,
        expectedMemberCount: binding.expectedMemberCount,
      },
      dedupeKey: normalizedInput.dedupeKey,
      deliveryId: normalizedInput.deliveryId,
      message: buildTextMessage(normalizedInput, now()),
    };
  }

  async function previewFile(input) {
    const binding = loadBinding();
    const normalizedInput = normalizeFileInput(input, maximumFileBytes);
    return {
      bindingName: binding.bindingName,
      target: {
        groupId: binding.groupId,
        groupName: binding.groupName,
        expectedMemberCount: binding.expectedMemberCount,
      },
      dedupeKey: normalizedInput.dedupeKey,
      deliveryId: normalizedInput.deliveryId,
      filePath: normalizedInput.filePath,
      fileName: normalizedInput.fileName,
      fileBytes: normalizedInput.fileBytes,
      sha256: await sha256File(normalizedInput.filePath),
    };
  }

  async function previewConfiguredFile(input) {
    const binding = loadBinding();
    const normalizedInput = normalizeFileInput(input, maximumFileBytes);
    const targetCheck = await checkConfiguredTarget(binding, input.target_key);
    return {
      bindingName: binding.bindingName,
      target: targetCheck.target,
      dedupeKey: normalizedInput.dedupeKey,
      deliveryId: normalizedInput.deliveryId,
      filePath: normalizedInput.filePath,
      fileName: normalizedInput.fileName,
      fileBytes: normalizedInput.fileBytes,
      sha256: await sha256File(normalizedInput.filePath),
    };
  }

  async function groupFileStatus(input = {}) {
    const binding = loadBinding();
    const fileCount = positiveInteger(input.file_count, 100, 1, 5000);
    let targetCheck;
    let target;
    if (input.target_key) {
      targetCheck = await checkConfiguredTarget(binding, input.target_key);
      if (targetCheck.target.type !== "group") {
        throw new NapCatNotifierError("GROUP_FILE_STATUS_PRIVATE_UNSUPPORTED", "群文件状态只支持群聊目标，私聊没有群文件根目录");
      }
      target = targetCheck.target;
    } else {
      targetCheck = await checkTarget(binding);
      target = {
        targetKey: "fixed-group",
        type: "group",
        id: binding.groupId,
        name: targetCheck.group.actualGroupName,
        memberCount: targetCheck.group.actualMemberCount,
      };
    }
    const [systemInfo, rootData] = await Promise.all([
      callOneBot("get_group_file_system_info", { group_id: target.id }),
      callOneBot("get_group_root_files", { group_id: target.id, file_count: fileCount }),
    ]);
    const files = (Array.isArray(rootData?.files) ? rootData.files : [])
      .map((file) => summarizeGroupFileForCleanup(file));
    return {
      target,
      identity: targetCheck.login,
      requestedFileCount: fileCount,
      systemInfo: {
        fileCount: positiveNumberOrNull(systemInfo?.file_count),
        limitCount: positiveNumberOrNull(systemInfo?.limit_count),
        usedSpace: positiveNumberOrNull(systemInfo?.used_space),
        totalSpace: positiveNumberOrNull(systemInfo?.total_space),
      },
      returnedFileCount: files.length,
      files,
      folders: Array.isArray(rootData?.folders) ? rootData.folders : [],
    };
  }

  async function primeGroupFileLookup(binding, normalizedInput) {
    try {
      const expectedInputFileName = normalizedInput.expectedFileName || normalizedInput.requestedName || "";
      const expectedInputFileBytes = normalizedInput.expectedFileBytes;
      const history = await callOneBot("get_group_msg_history", {
        group_id: binding.groupId,
        ...(normalizedInput.messageSeq ? { message_seq: normalizedInput.messageSeq } : {}),
        count: 50,
        reverse_order: true,
        disable_get_url: true,
        parse_mult_msg: false,
        quick_reply: false,
      });
      const messages = Array.isArray(history?.messages) ? history.messages : [];
      const summarizedMessages = messages
        .map((message) => summarizeGroupMessage(message, binding.expectedSelfId))
        .sort((left, right) => {
          const leftTimestamp = Date.parse(left.time ?? "");
          const rightTimestamp = Date.parse(right.time ?? "");
          if (!Number.isFinite(leftTimestamp) || !Number.isFinite(rightTimestamp)) return 0;
          return leftTimestamp - rightTimestamp;
        });
      const matchingMessage = summarizedMessages
        .find((message) => message.attachments.some((attachment) =>
          fileIdEquivalent(attachment.fileId, normalizedInput.fileId)
        ));
      const matchingAttachment = matchingMessage?.attachments
        .find((attachment) =>
          fileIdEquivalent(attachment.fileId, normalizedInput.fileId)
        ) ?? null;
      if (matchingAttachment) {
        return {
          attempted: true,
          matched: true,
          resolution: fileIdEquivalent(matchingAttachment.fileId, normalizedInput.fileId)
            ? "exact_file_id"
            : "history_name_bytes",
          messageSeq: matchingMessage.messageSeq,
          resolvedFileId: matchingAttachment.fileId,
          resolvedBusId: matchingAttachment.busId,
        };
      }

      const realSeqMessage = normalizedInput.realSeq
        ? summarizedMessages.find((message) => String(message.realSeq ?? "") === normalizedInput.realSeq)
        : null;
      const realSeqAttachment = realSeqMessage?.attachments.find((attachment) =>
        attachmentMatchesDownloadCriteria(
          attachment,
          normalizedInput,
          expectedInputFileName,
          expectedInputFileBytes,
        )
      ) ?? null;
      if (realSeqAttachment) {
        return {
          attempted: true,
          matched: true,
          resolution: "real_seq_attachment",
          messageSeq: realSeqMessage.messageSeq,
          resolvedFileId: realSeqAttachment.fileId,
          resolvedBusId: realSeqAttachment.busId,
        };
      }

      const anchorIndex = normalizedInput.messageSeq
        ? summarizedMessages.findIndex((message) => message.messageSeq === normalizedInput.messageSeq)
        : -1;
      const anchorMessage = anchorIndex >= 0 ? summarizedMessages[anchorIndex] : null;
      const indexMetadata = anchorMessage ? taskFileIndexMetadata(anchorMessage.text) : null;
      const expectedFileName = indexMetadata?.fileName || expectedInputFileName;
      const expectedFileBytes = indexMetadata?.fileBytes ?? expectedInputFileBytes;
      const requestedNameMatches = !expectedInputFileName
        || !indexMetadata?.fileName
        || expectedInputFileName === indexMetadata.fileName;
      let resolvedMessage = null;
      let resolvedAttachment = null;
      const directAnchorAttachment = anchorMessage?.attachments.find((attachment) =>
        attachmentMatchesDownloadCriteria(attachment, normalizedInput, expectedFileName, expectedFileBytes)
      ) ?? null;
      if (directAnchorAttachment) {
        resolvedMessage = anchorMessage;
        resolvedAttachment = directAnchorAttachment;
      }
      if (
        !resolvedAttachment
        && anchorMessage
        && fileIdEquivalent(indexMetadata?.fileId, normalizedInput.fileId)
        && expectedFileName
        && expectedFileBytes !== null
        && requestedNameMatches
      ) {
        const anchorTimestamp = Date.parse(anchorMessage.time ?? "");
        const candidateMessages = summarizedMessages
          .map((message, index) => ({
            message,
            index,
            timestamp: Date.parse(message.time ?? ""),
          }))
          .filter((candidate) => candidate.index !== anchorIndex)
          .filter((candidate) =>
            Number.isFinite(anchorTimestamp)
            && Number.isFinite(candidate.timestamp)
            && anchorTimestamp - candidate.timestamp >= 0
            && anchorTimestamp - candidate.timestamp <= 300000
          )
          .sort((left, right) =>
            (anchorTimestamp - left.timestamp) - (anchorTimestamp - right.timestamp)
            || Math.abs(left.index - anchorIndex) - Math.abs(right.index - anchorIndex)
          );
        for (const candidate of candidateMessages) {
          const candidateMessage = candidate.message;
          if (candidateMessage.senderId !== anchorMessage.senderId) continue;
          const candidateAttachment = candidateMessage.attachments.find((attachment) =>
            attachment.fileName === expectedFileName
            && attachment.fileBytes === expectedFileBytes
          );
          if (!candidateAttachment) continue;
          resolvedMessage = candidateMessage;
          resolvedAttachment = candidateAttachment;
          break;
        }
      }
      if (resolvedAttachment) {
        return {
          attempted: true,
          matched: true,
          resolution: directAnchorAttachment ? "message_seq_attachment" : "legacy_task_index",
          messageSeq: resolvedMessage?.messageSeq ?? null,
          resolvedFileId: resolvedAttachment.fileId,
          resolvedBusId: resolvedAttachment.busId,
        };
      }
      const broadHistoryMessage = expectedInputFileName
        ? summarizedMessages.find((message) => message.attachments.some((attachment) =>
          attachmentMatchesDownloadCriteria(
            attachment,
            normalizedInput,
            expectedInputFileName,
            expectedInputFileBytes,
          )
        ))
        : null;
      const broadHistoryAttachment = broadHistoryMessage?.attachments.find((attachment) =>
        attachmentMatchesDownloadCriteria(
          attachment,
          normalizedInput,
          expectedInputFileName,
          expectedInputFileBytes,
        )
      ) ?? null;
      if (broadHistoryAttachment) {
        return {
          attempted: true,
          matched: true,
          resolution: "history_name_bytes",
          messageSeq: broadHistoryMessage.messageSeq,
          resolvedFileId: broadHistoryAttachment.fileId,
          resolvedBusId: broadHistoryAttachment.busId,
        };
      }
      const rootResolution = await resolveGroupRootFileLookup(
        binding.groupId,
        normalizedInput,
        expectedFileName,
        expectedFileBytes,
      );
      if (rootResolution?.matched) {
        return rootResolution;
      }
      return {
        attempted: true,
        matched: false,
        resolution: null,
        messageSeq: null,
        resolvedFileId: null,
        resolvedBusId: null,
        rootRefresh: rootResolution,
      };
    } catch (error) {
      return {
        attempted: true,
        matched: false,
        resolution: null,
        messageSeq: null,
        resolvedFileId: null,
        resolvedBusId: null,
        error: publicError(error),
      };
    }
  }

  async function downloadFile(input) {
    const binding = loadBinding();
    const normalizedInput = normalizeDownloadInput(input);
    const targetCheck = await checkTarget(binding);
    let lookupPayload = {
      group_id: binding.groupId,
      file_id: normalizedInput.fileId,
      ...(normalizedInput.busId !== null ? { busid: normalizedInput.busId } : {}),
    };
    let urlData;
    let cacheRefresh = null;
    try {
      urlData = await callOneBot("get_group_file_url", lookupPayload);
    } catch (firstError) {
      cacheRefresh = await primeGroupFileLookup(binding, normalizedInput);
      if (cacheRefresh.resolvedFileId) {
        lookupPayload = {
          group_id: binding.groupId,
          file_id: cacheRefresh.resolvedFileId,
          ...(cacheRefresh.resolvedBusId !== null ? { busid: cacheRefresh.resolvedBusId } : {}),
        };
      }
      try {
        urlData = await callOneBot("get_group_file_url", lookupPayload);
      } catch (retryError) {
        retryError.initialLookupError = publicError(firstError);
        retryError.cacheRefresh = cacheRefresh;
        throw retryError;
      }
    }
    const downloadUrl = String(urlData?.url ?? "");
    let parsedUrl;
    try {
      parsedUrl = new URL(downloadUrl);
    } catch (error) {
      throw new NapCatNotifierError("FILE_URL_INVALID", "NapCat 没有返回有效的群文件下载地址", { cause: error });
    }
    if (!["http:", "https:"].includes(parsedUrl.protocol)) {
      throw new NapCatNotifierError("FILE_URL_INVALID", "NapCat 返回的群文件下载地址不是 HTTP(S)");
    }

    const urlName = decodeURIComponent(path.posix.basename(parsedUrl.pathname || ""));
    const fallbackName = `napcat-file-${createHash("sha256").update(normalizedInput.fileId).digest("hex").slice(0, 12)}`;
    const fileName = normalizedInput.requestedName || urlName || fallbackName;
    if (fileName !== path.basename(fileName) || fileName === "." || fileName === "..") {
      throw new NapCatNotifierError("INVALID_FILE_NAME", "下载文件名包含目录或无效路径");
    }
    fs.mkdirSync(normalizedInput.destinationDirectory, { recursive: true });
    const destinationPath = path.join(normalizedInput.destinationDirectory, fileName);
    if (fs.existsSync(destinationPath)) {
      throw new NapCatNotifierError("DOWNLOAD_TARGET_EXISTS", `下载目标已存在，拒绝覆盖：${destinationPath}`);
    }
    const temporaryPath = `${destinationPath}.part-${process.pid}-${Date.now()}`;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), fileDownloadTimeoutMs);
    let response;
    try {
      response = await fetchImpl(downloadUrl, { signal: controller.signal });
      if (!response.ok) {
        throw new NapCatNotifierError("FILE_DOWNLOAD_HTTP_ERROR", `群文件下载返回 HTTP ${response.status}`);
      }
      const contentLength = Number(response.headers.get("content-length") ?? 0);
      if (Number.isFinite(contentLength) && contentLength > maximumFileBytes) {
        throw new NapCatNotifierError("FILE_TOO_LARGE", `下载文件超过 ${maximumFileBytes} 字节上限`);
      }
      if (!response.body) throw new NapCatNotifierError("FILE_DOWNLOAD_EMPTY_BODY", "群文件下载响应没有正文");

      let fileBytes = 0;
      const digest = createHash("sha256");
      const meter = new Transform({
        transform(chunk, encoding, callback) {
          fileBytes += chunk.length;
          if (fileBytes > maximumFileBytes) {
            callback(new NapCatNotifierError("FILE_TOO_LARGE", `下载文件超过 ${maximumFileBytes} 字节上限`));
            return;
          }
          digest.update(chunk);
          callback(null, chunk);
        },
      });
      await pipeline(Readable.fromWeb(response.body), meter, fs.createWriteStream(temporaryPath, { flags: "wx" }));
      if (fileBytes <= 0) throw new NapCatNotifierError("FILE_EMPTY", "拒绝保留空的群文件下载结果");
      fs.renameSync(temporaryPath, destinationPath);
      return {
        downloaded: true,
        fileId: normalizedInput.fileId,
        resolvedFileId: lookupPayload.file_id,
        resolvedBusId: lookupPayload.busid ?? null,
        fileName,
        filePath: destinationPath,
        fileBytes,
        sha256: digest.digest("hex"),
        target: targetCheck.group,
        identity: targetCheck.login,
        cacheRefresh,
      };
    } catch (error) {
      try {
        if (fs.existsSync(temporaryPath)) fs.unlinkSync(temporaryPath);
      } catch {
      }
      if (error instanceof NapCatNotifierError) throw error;
      const aborted = error?.name === "AbortError";
      throw new NapCatNotifierError(
        aborted ? "FILE_DOWNLOAD_TIMEOUT" : "FILE_DOWNLOAD_FAILED",
        aborted ? "群文件下载超时" : "群文件下载失败",
        { cause: error },
      );
    } finally {
      clearTimeout(timeout);
    }
  }

  async function sendTaskFileIndex(binding, normalizedInput, file) {
    const dedupeKey = taskFileIndexDedupeKey(normalizedInput.dedupeKey);
    try {
      const result = await sendFixedMessage(binding, {
        event: "task_file_index",
        taskId: normalizedInput.taskId,
        runId: "",
        dedupeKey,
        deliveryId: normalizedInput.deliveryId,
        message: buildTaskFileIndexMessage(normalizedInput, file, now()),
      });
      const existing = result.existing ?? {};
      return {
        status: result.sent ? (result.verified ? "sent_verified" : "sent_unverified") : (existing.status || result.reason || "not_sent"),
        sent: Boolean(result.sent),
        verified: result.verified ?? Boolean(existing.verified),
        duplicateSuppressed: Boolean(result.duplicateSuppressed),
        reason: result.reason ?? null,
        messageId: result.messageId ?? String(existing.messageId ?? ""),
        dedupeKey,
        deliveryId: normalizedInput.deliveryId,
        verificationError: result.verificationError ?? existing.verificationError ?? null,
        error: null,
      };
    } catch (error) {
      return {
        status: error.outcomeUnknown ? "pending_send" : "failed_before_ack",
        sent: false,
        verified: false,
        duplicateSuppressed: false,
        reason: null,
        messageId: "",
        dedupeKey,
        deliveryId: normalizedInput.deliveryId,
        verificationError: null,
        error: publicError(error),
      };
    }
  }

  function groupFileMatches(file, normalizedInput, expectedSelfId) {
    return String(file?.file_name ?? "") === normalizedInput.fileName
      && Number(file?.file_size ?? file?.size ?? -1) === normalizedInput.fileBytes
      && (!file?.uploader || String(file.uploader) === expectedSelfId);
  }

  function attachmentMatchesFile(attachment, normalizedInput, fileId = "") {
    return Boolean(attachment)
      && (
        (fileId && fileIdEquivalent(attachment.fileId, fileId))
        || (
          attachment.fileName === normalizedInput.fileName
          && attachment.fileBytes === normalizedInput.fileBytes
        )
      );
  }

  function attachmentMatchesDownloadCriteria(attachment, normalizedInput, expectedFileName, expectedFileBytes) {
    return Boolean(attachment)
      && attachment.type === "file"
      && (
        fileIdEquivalent(attachment.fileId, normalizedInput.fileId)
        || (
          expectedFileName
          && attachment.fileName === expectedFileName
          && (expectedFileBytes === null || attachment.fileBytes === expectedFileBytes)
        )
      );
  }

  function groupRootFileMatchesDownloadCriteria(file, normalizedInput, expectedFileName, expectedFileBytes) {
    const fileId = String(file?.file_id ?? "");
    const fileName = String(file?.file_name ?? "");
    const fileBytes = positiveNumberOrNull(file?.file_size ?? file?.size);
    return fileIdEquivalent(fileId, normalizedInput.fileId)
      || (
        expectedFileName
        && fileName === expectedFileName
        && (expectedFileBytes === null || fileBytes === expectedFileBytes)
      );
  }

  async function resolveGroupRootFileLookup(groupId, normalizedInput, expectedFileName, expectedFileBytes) {
    if (!expectedFileName && !normalizedInput.fileId) {
      return null;
    }
    const rootData = await callOneBot("get_group_root_files", {
      group_id: groupId,
      file_count: groupFileScanCount,
    });
    const rootFiles = Array.isArray(rootData?.files) ? rootData.files : [];
    const matches = rootFiles
      .filter((file) => groupRootFileMatchesDownloadCriteria(file, normalizedInput, expectedFileName, expectedFileBytes))
      .sort((left, right) => (groupFileTimestamp(right) ?? 0) - (groupFileTimestamp(left) ?? 0));
    if (matches.length === 1) {
      const match = matches[0];
      return {
        attempted: true,
        matched: true,
        resolution: fileIdEquivalent(match.file_id, normalizedInput.fileId)
          ? "group_root_exact_file_id"
          : "group_root_name_bytes",
        rootCandidateCount: matches.length,
        messageSeq: null,
        resolvedFileId: String(match.file_id ?? ""),
        resolvedBusId: Number.isSafeInteger(Number(match.busid)) ? Number(match.busid) : null,
        resolvedFile: summarizeGroupFileForCleanup(match),
      };
    }
    if (matches.length > 1) {
      return {
        attempted: true,
        matched: false,
        resolution: null,
        rootCandidateCount: matches.length,
        messageSeq: null,
        resolvedFileId: null,
        resolvedBusId: null,
        error: {
          code: "FILE_LOOKUP_AMBIGUOUS",
          message: "群文件根目录存在多份同名同大小候选，拒绝自动猜测下载目标",
          outcomeUnknown: false,
        },
      };
    }
    return {
      attempted: true,
      matched: false,
      resolution: null,
      rootCandidateCount: 0,
      messageSeq: null,
      resolvedFileId: null,
      resolvedBusId: null,
    };
  }

  async function findGroupUploadedFile(uploadGroupId, normalizedInput, binding) {
    const rootFiles = await callOneBot("get_group_root_files", {
      group_id: uploadGroupId,
      file_count: 100,
    });
    const candidates = Array.isArray(rootFiles?.files) ? rootFiles.files : [];
    const verifiedFile = candidates.find((file) =>
      groupFileMatches(file, normalizedInput, binding.expectedSelfId)
    ) ?? null;
    if (!verifiedFile) {
      throw new NapCatNotifierError("FILE_VERIFY_MISSING", "群文件列表中未找到刚上传的同名同大小文件");
    }
    return verifiedFile;
  }

  async function findGroupFileMessage(uploadGroupId, normalizedInput, binding, fileId = "") {
    const history = await callOneBot("get_group_msg_history", {
      group_id: uploadGroupId,
      count: 50,
      reverse_order: true,
      disable_get_url: true,
      parse_mult_msg: false,
      quick_reply: false,
    });
    const candidates = (Array.isArray(history?.messages) ? history.messages : [])
      .map((message) => summarizeGroupMessage(message, binding.expectedSelfId));
    const fileMessage = candidates.find((message) =>
      message.isSelf
      && message.attachments.some((attachment) =>
        attachmentMatchesFile(attachment, normalizedInput, fileId)
      )
    ) ?? null;
    const messageAttachment = fileMessage?.attachments.find((attachment) =>
      attachmentMatchesFile(attachment, normalizedInput, fileId)
    ) ?? null;
    if (!messageAttachment) {
      throw new NapCatNotifierError("FILE_MESSAGE_VERIFY_MISSING", "最近消息中未找到刚上传的同名同大小文件");
    }
    return { fileMessage, messageAttachment };
  }

  async function findPrivateFileMessage(uploadUserId, normalizedInput, binding, fileId = "") {
    const history = await callOneBot("get_friend_msg_history", {
      user_id: uploadUserId,
      count: 50,
      reverse_order: true,
      disable_get_url: true,
      parse_mult_msg: false,
      quick_reply: false,
    });
    const candidates = (Array.isArray(history?.messages) ? history.messages : [])
      .map((message) => summarizeGroupMessage(message, binding.expectedSelfId));
    const fileMessage = candidates.find((message) =>
      message.isSelf
      && message.attachments.some((attachment) =>
        attachmentMatchesFile(attachment, normalizedInput, fileId)
      )
    ) ?? null;
    const messageAttachment = fileMessage?.attachments.find((attachment) =>
      attachmentMatchesFile(attachment, normalizedInput, fileId)
    ) ?? null;
    if (!messageAttachment) {
      throw new NapCatNotifierError("PRIVATE_FILE_VERIFY_MISSING", "私聊最近消息中未找到刚上传的同名同大小文件");
    }
    return { fileMessage, messageAttachment };
  }

  async function recoverUnknownFileUpload({
    binding,
    targetType,
    uploadGroupId,
    uploadUserId,
    normalizedInput,
  }) {
    if (targetType === "private") {
      const { fileMessage, messageAttachment } = await findPrivateFileMessage(
        uploadUserId,
        normalizedInput,
        binding,
      );
      return {
        fileId: messageAttachment.fileId,
        verifiedFile: {
          file_id: messageAttachment.fileId,
          busid: messageAttachment.busId,
        },
        fileMessage,
        fileMessageLookupError: null,
      };
    }

    const verifiedFile = await findGroupUploadedFile(uploadGroupId, normalizedInput, binding);
    let fileMessage = null;
    let messageAttachment = null;
    let fileMessageLookupError = null;
    try {
      ({ fileMessage, messageAttachment } = await findGroupFileMessage(
        uploadGroupId,
        normalizedInput,
        binding,
      ));
    } catch (error) {
      fileMessageLookupError = publicError(error);
    }
    return {
      fileId: String(messageAttachment?.fileId ?? ""),
      verifiedFile,
      fileMessage,
      fileMessageLookupError,
    };
  }

  async function sendFileToGroupTarget(input, configuredTargetKey = "") {
    const binding = loadBinding();
    const normalizedInput = normalizeFileInput(input, maximumFileBytes);
    const currentTime = now();
    const state = loadState(statePath);
    pruneState(state, binding.dedupeRetentionDays, currentTime);
    const existing = state.entries[normalizedInput.dedupeKey];
      if (normalizedInput.hasTaskId && existing && existing.status !== "failed_before_ack") {
      if (existing.status === "sent_verified" && existing.fileId) {
        const file = {
          fileTransport: FILE_TRANSPORT_GROUP_UPLOAD,
          fileId: String(existing.fileId),
          messageSeq: String(existing.fileMessageSeq || ""),
          busId: Number.isSafeInteger(existing.fileBusId) ? existing.fileBusId : null,
          fileName: String(existing.fileName || normalizedInput.fileName),
          fileBytes: Number(existing.fileBytes ?? normalizedInput.fileBytes),
          sha256: String(existing.sha256 || await sha256File(normalizedInput.filePath)),
        };
        return {
          sent: false,
          duplicateSuppressed: true,
          reason: "file_already_uploaded",
          verified: true,
          fileTransport: FILE_TRANSPORT_GROUP_UPLOAD,
          fileId: file.fileId,
          verifiedFileId: String(existing.verifiedFileId ?? ""),
          verificationError: existing.verificationError ?? null,
          fileName: file.fileName,
          fileBytes: file.fileBytes,
          sha256: file.sha256,
          dedupeKey: normalizedInput.dedupeKey,
          deliveryId: normalizedInput.deliveryId,
          taskIndex: await sendTaskFileIndex(binding, normalizedInput, file),
        };
      }
      return {
        sent: false,
        duplicateSuppressed: true,
        reason: existing.status === "pending_send" ? "previous_outcome_unknown" : "already_sent",
        existing,
        taskIndex: {
          status: "blocked",
          sent: false,
          verified: false,
          duplicateSuppressed: false,
          reason: existing.status === "pending_send" ? "file_upload_pending" : "file_unverified",
          messageId: "",
          dedupeKey: taskFileIndexDedupeKey(normalizedInput.dedupeKey),
          verificationError: null,
          error: null,
        },
      };
    }
    if (existing && existing.status !== "failed_before_ack") {
      return {
        sent: false,
        duplicateSuppressed: true,
        reason: existing.status === "pending_send" ? "previous_outcome_unknown" : "already_sent",
        existing,
      };
    }
    if (inFlight.has(normalizedInput.dedupeKey)) {
      return { sent: false, duplicateSuppressed: true, reason: "in_flight" };
    }

    const fileSha256 = await sha256File(normalizedInput.filePath);
    inFlight.add(normalizedInput.dedupeKey);
    let releaseDedupeLock = null;
    let groupFileCleanup = null;
    try {
      const targetCheck = configuredTargetKey
        ? await checkConfiguredTarget(binding, configuredTargetKey)
        : await checkTarget(binding);
      const resolvedTarget = configuredTargetKey ? targetCheck.target : targetCheck.group;
      const targetType = configuredTargetKey ? targetCheck.target.type : "group";
      const uploadGroupId = configuredTargetKey ? targetCheck.target.id : binding.groupId;
      const uploadUserId = targetType === "private" ? targetCheck.target.id : "";
      const lockResult = acquireDedupeLock(statePath, normalizedInput.dedupeKey, currentTime);
      releaseDedupeLock = lockResult.release;
      if (!releaseDedupeLock && lockResult.existingLock?.stale) {
        throw new NapCatNotifierError(
          "STALE_SEND_LOCK",
          "发现超过 15 分钟的文件发送锁，拒绝自动删除；请先确认旧上传进程已退出。",
          { details: lockResult.existingLock },
        );
      }
      if (!releaseDedupeLock) {
        return { sent: false, duplicateSuppressed: true, reason: "cross_process_in_flight" };
      }

      const claimedState = loadState(statePath);
      pruneState(claimedState, binding.dedupeRetentionDays, currentTime);
      const claimedExisting = claimedState.entries[normalizedInput.dedupeKey];
      if (claimedExisting && claimedExisting.status !== "failed_before_ack") {
        return {
          sent: false,
          duplicateSuppressed: true,
          reason: claimedExisting.status === "pending_send" ? "previous_outcome_unknown" : "already_sent",
          existing: claimedExisting,
        };
      }
      claimedState.entries[normalizedInput.dedupeKey] = {
        status: "pending_send",
        event: normalizedInput.event,
        taskId: normalizedInput.taskId,
        runId: normalizedInput.runId,
        createdAt: claimedExisting?.createdAt || currentTime.toISOString(),
        updatedAt: currentTime.toISOString(),
        attempts: Number(claimedExisting?.attempts ?? 0) + 1,
        fileName: normalizedInput.fileName,
        fileBytes: normalizedInput.fileBytes,
        sha256: fileSha256,
        fileTransport: FILE_TRANSPORT_GROUP_UPLOAD,
        sourceMachine: normalizedInput.sourceMachine,
        targetMachine: normalizedInput.targetMachine,
      };
      writeState(statePath, claimedState);

      if (targetType === "group") {
        groupFileCleanup = await cleanupGroupFilesBeforeUpload(uploadGroupId);
      }

      let uploadData;
      try {
        uploadData = targetType === "private"
          ? await callOneBot("upload_private_file", {
            user_id: uploadUserId,
            file: normalizedInput.filePath,
            name: normalizedInput.fileName,
          }, fileUploadTimeoutMs)
          : await callOneBot("upload_group_file", {
            group_id: uploadGroupId,
            file: normalizedInput.filePath,
            name: normalizedInput.fileName,
            upload_file: true,
          }, fileUploadTimeoutMs);
      } catch (error) {
        let recovery = null;
        let recoveryError = null;
        if (error.outcomeUnknown) {
          try {
            recovery = await recoverUnknownFileUpload({
              binding,
              targetType,
              uploadGroupId,
              uploadUserId,
              normalizedInput,
            });
          } catch (recoveryFailure) {
            recoveryError = publicError(recoveryFailure);
          }
        }
        if (recovery?.fileId) {
          const recoveredAttachment = recovery.fileMessage?.attachments.find((attachment) =>
            attachmentMatchesFile(attachment, normalizedInput, recovery.fileId)
          ) ?? null;
          const attachmentBusId = Number(recoveredAttachment?.busId);
          const fileBusId = Number.isSafeInteger(attachmentBusId) && recoveredAttachment?.busId !== null
            ? attachmentBusId
            : (Number.isSafeInteger(Number(recovery.verifiedFile?.busid)) ? Number(recovery.verifiedFile.busid) : null);
          const finalState = loadState(statePath);
          finalState.entries[normalizedInput.dedupeKey] = {
            ...finalState.entries[normalizedInput.dedupeKey],
            status: "sent_verified",
            verified: true,
            fileTransport: FILE_TRANSPORT_GROUP_UPLOAD,
            fileId: recovery.fileId,
            verifiedFileId: String(recovery.verifiedFile?.file_id ?? ""),
            fileMessageId: String(recovery.fileMessage?.messageId ?? ""),
            fileMessageSeq: String(recovery.fileMessage?.messageSeq ?? ""),
            fileBusId,
            fileMessageLookupError: recovery.fileMessageLookupError,
            recoveredFromUnknownUpload: true,
            uploadError: publicError(error),
            groupFileCleanup,
            updatedAt: now().toISOString(),
          };
          const statePersistenceError = writeStateAfterSideEffect(finalState);
          const taskIndex = targetType === "group" && normalizedInput.hasTaskId
            ? await sendTaskFileIndex(binding, normalizedInput, {
              fileId: recovery.fileId,
              fileTransport: FILE_TRANSPORT_GROUP_UPLOAD,
              messageSeq: String(recovery.fileMessage?.messageSeq ?? ""),
              busId: fileBusId,
              fileName: normalizedInput.fileName,
              fileBytes: normalizedInput.fileBytes,
              sha256: fileSha256,
            })
            : null;
          return {
            sent: true,
            verified: true,
            recoveredFromUnknownUpload: true,
            uploadError: publicError(error),
            fileTransport: FILE_TRANSPORT_GROUP_UPLOAD,
            fileId: recovery.fileId,
            verifiedFileId: String(recovery.verifiedFile?.file_id ?? ""),
            verificationError: null,
            fileMessageId: String(recovery.fileMessage?.messageId ?? ""),
            fileMessageSeq: String(recovery.fileMessage?.messageSeq ?? ""),
            fileBusId,
            fileMessageLookupError: recovery.fileMessageLookupError,
            fileName: normalizedInput.fileName,
            fileBytes: normalizedInput.fileBytes,
            sha256: fileSha256,
            target: resolvedTarget,
            identity: targetCheck.login,
            groupFileCleanup,
            dedupeKey: normalizedInput.dedupeKey,
            deliveryId: normalizedInput.deliveryId,
            ...persistenceResult(statePersistenceError),
            ...(taskIndex ? { taskIndex } : {}),
          };
        }
        const failedState = loadState(statePath);
        failedState.entries[normalizedInput.dedupeKey] = {
          ...failedState.entries[normalizedInput.dedupeKey],
          status: error.outcomeUnknown ? "pending_send" : "failed_before_ack",
          updatedAt: now().toISOString(),
          error: publicError(error),
          recoveryError,
          groupFileCleanup,
        };
        try {
          writeState(statePath, failedState);
        } catch (stateError) {
          error.details = {
            ...(error.details ?? {}),
            statePersistenceError: publicError(stateError),
          };
        }
        if (groupFileCleanup) {
          error.details = {
            ...(error.details ?? {}),
            groupFileCleanupChecked: groupFileCleanup.checked,
            groupFileCleanupNeeded: groupFileCleanup.cleanupNeeded,
            groupFileCleanupDeletedCount: groupFileCleanup.deletedCount,
            groupFileCleanupFailedCount: groupFileCleanup.failedCount,
            groupFileReportedCount: groupFileCleanup.reportedFileCount,
            groupFileEffectiveLimit: groupFileCleanup.effectiveLimit,
          };
        }
        throw error;
      }

      const fileId = String(uploadData?.file_id ?? "");
      if (!fileId) {
        const missingFileId = new NapCatNotifierError(
          "FILE_ID_MISSING",
          "NapCat 返回成功但没有 file_id，文件上传结果未知",
          { outcomeUnknown: true },
        );
        const unknownState = loadState(statePath);
        unknownState.entries[normalizedInput.dedupeKey] = {
          ...unknownState.entries[normalizedInput.dedupeKey],
          status: "pending_send",
          updatedAt: now().toISOString(),
          error: publicError(missingFileId),
        };
        const statePersistenceError = writeStateAfterSideEffect(unknownState);
        if (statePersistenceError) {
          missingFileId.details = { statePersistenceError };
        }
        throw missingFileId;
      }

      const sentState = loadState(statePath);
      sentState.entries[normalizedInput.dedupeKey] = {
        ...sentState.entries[normalizedInput.dedupeKey],
        status: "sent_unverified",
        fileTransport: FILE_TRANSPORT_GROUP_UPLOAD,
        fileId,
        updatedAt: now().toISOString(),
      };
      let statePersistenceError = writeStateAfterSideEffect(sentState);

      let verified = false;
      let verificationError = null;
      let verifiedFile = null;
      let fileMessage = null;
      let fileMessageLookupError = null;
      try {
        if (targetType === "private") {
          const history = await callOneBot("get_friend_msg_history", {
            user_id: uploadUserId,
            count: 50,
            reverse_order: true,
            disable_get_url: true,
            parse_mult_msg: false,
            quick_reply: false,
          });
          const candidates = (Array.isArray(history?.messages) ? history.messages : [])
            .map((message) => summarizeGroupMessage(message, binding.expectedSelfId));
          fileMessage = candidates.find((message) =>
            message.isSelf
            && message.attachments.some((attachment) =>
              attachment.fileId === fileId
              || (
                attachment.fileName === normalizedInput.fileName
                && attachment.fileBytes === normalizedInput.fileBytes
              )
            )
          ) ?? null;
          const messageAttachment = fileMessage?.attachments.find((attachment) =>
            attachment.fileId === fileId
            || (
              attachment.fileName === normalizedInput.fileName
              && attachment.fileBytes === normalizedInput.fileBytes
            )
          ) ?? null;
          if (!messageAttachment) {
            throw new NapCatNotifierError("PRIVATE_FILE_VERIFY_MISSING", "私聊最近消息中未找到刚上传的同名同大小文件");
          }
          verifiedFile = {
            file_id: messageAttachment.fileId,
            busid: messageAttachment.busId,
          };
        } else {
          const rootFiles = await callOneBot("get_group_root_files", {
            group_id: uploadGroupId,
            file_count: 100,
          });
          const candidates = Array.isArray(rootFiles?.files) ? rootFiles.files : [];
          verifiedFile = candidates.find((file) =>
            String(file?.file_name ?? "") === normalizedInput.fileName
            && Number(file?.file_size ?? file?.size ?? -1) === normalizedInput.fileBytes
            && (!file?.uploader || String(file.uploader) === binding.expectedSelfId)
          ) ?? null;
          if (!verifiedFile) {
            throw new NapCatNotifierError("FILE_VERIFY_MISSING", "群文件列表中未找到刚上传的同名同大小文件");
          }
        }
        verified = true;
      } catch (error) {
        verificationError = publicError(error);
      }

      if (targetType === "group" && normalizedInput.hasTaskId) {
        try {
          const history = await callOneBot("get_group_msg_history", {
            group_id: uploadGroupId,
            count: 50,
            reverse_order: true,
            disable_get_url: true,
            parse_mult_msg: false,
            quick_reply: false,
          });
          const candidates = (Array.isArray(history?.messages) ? history.messages : [])
            .map((message) => summarizeGroupMessage(message, binding.expectedSelfId));
          fileMessage = candidates.find((message) =>
            message.isSelf
            && message.attachments.some((attachment) =>
              attachment.fileId === fileId
              || (
                attachment.fileName === normalizedInput.fileName
                && attachment.fileBytes === normalizedInput.fileBytes
              )
            )
          ) ?? null;
        } catch (error) {
          fileMessageLookupError = publicError(error);
        }
      }
      const messageAttachment = fileMessage?.attachments.find((attachment) =>
        attachment.fileId === fileId
        || (
          attachment.fileName === normalizedInput.fileName
          && attachment.fileBytes === normalizedInput.fileBytes
        )
      ) ?? null;
      const fileBusId = Number.isSafeInteger(messageAttachment?.busId)
        ? messageAttachment.busId
        : (Number.isSafeInteger(Number(verifiedFile?.busid)) ? Number(verifiedFile.busid) : null);

      const finalState = loadState(statePath);
      finalState.entries[normalizedInput.dedupeKey] = {
        ...finalState.entries[normalizedInput.dedupeKey],
        status: verified ? "sent_verified" : "sent_unverified",
        verified,
        fileId,
        verificationError,
        verifiedFileId: String(verifiedFile?.file_id ?? ""),
        fileMessageId: String(fileMessage?.messageId ?? ""),
        fileMessageSeq: String(fileMessage?.messageSeq ?? ""),
        fileBusId,
        fileMessageLookupError,
        groupFileCleanup,
        updatedAt: now().toISOString(),
      };
      statePersistenceError = writeStateAfterSideEffect(finalState);

      const taskIndex = normalizedInput.hasTaskId
        ? (verified
          ? await sendTaskFileIndex(binding, normalizedInput, {
            fileId,
            fileTransport: FILE_TRANSPORT_GROUP_UPLOAD,
            messageSeq: String(fileMessage?.messageSeq ?? ""),
            busId: fileBusId,
            fileName: normalizedInput.fileName,
            fileBytes: normalizedInput.fileBytes,
            sha256: fileSha256,
          })
          : {
            status: "blocked",
            sent: false,
            verified: false,
            duplicateSuppressed: false,
            reason: "file_unverified",
            messageId: "",
            dedupeKey: taskFileIndexDedupeKey(normalizedInput.dedupeKey),
            verificationError,
            error: null,
          })
        : null;

      return {
        sent: true,
        verified,
        fileTransport: FILE_TRANSPORT_GROUP_UPLOAD,
        fileId,
        verifiedFileId: String(verifiedFile?.file_id ?? ""),
        verificationError,
        fileMessageId: String(fileMessage?.messageId ?? ""),
        fileMessageSeq: String(fileMessage?.messageSeq ?? ""),
        fileBusId,
        fileMessageLookupError,
        fileName: normalizedInput.fileName,
        fileBytes: normalizedInput.fileBytes,
        sha256: fileSha256,
        target: resolvedTarget,
        identity: targetCheck.login,
        groupFileCleanup,
        dedupeKey: normalizedInput.dedupeKey,
        deliveryId: normalizedInput.deliveryId,
        ...persistenceResult(statePersistenceError),
        ...(taskIndex ? { taskIndex } : {}),
      };
    } finally {
      if (releaseDedupeLock) releaseDedupeLock();
      inFlight.delete(normalizedInput.dedupeKey);
    }
  }

  async function sendFile(input) {
    return sendFileToGroupTarget(input);
  }

  async function sendConfiguredFile(input) {
    const binding = loadBinding();
    const controlPlane = requireControlPlane(binding);
    const targetKey = boundedString(
      input.target_key || controlPlane.defaultTargetKey,
      "target_key",
      64,
      true,
    );
    if (input.task_id || input.source_machine || input.target_machine) {
      throw new NapCatNotifierError(
        "INVALID_ARGUMENT",
        "napcat_send_configured_file 不发送跨机任务索引；如需训练群任务文件，请继续使用 napcat_send_file",
      );
    }
    return sendFileToGroupTarget(input, targetKey);
  }

  async function previewChatFile(input) {
    const binding = loadBinding();
    const normalizedInput = normalizeChatFileInput(input, maximumFileBytes);
    return {
      bindingName: binding.bindingName,
      target: {
        groupId: binding.groupId,
        groupName: binding.groupName,
        expectedMemberCount: binding.expectedMemberCount,
      },
      dedupeKey: normalizedInput.dedupeKey,
      deliveryId: normalizedInput.deliveryId,
      fileTransport: normalizedInput.fileTransport,
      filePath: normalizedInput.filePath,
      fileName: normalizedInput.fileName,
      fileBytes: normalizedInput.fileBytes,
      sha256: await sha256File(normalizedInput.filePath),
      message: buildChatFileCqMessage(normalizedInput),
    };
  }

  async function previewConfiguredChatFile(input) {
    const binding = loadBinding();
    const controlPlane = requireControlPlane(binding);
    const targetKey = boundedString(
      input.target_key || controlPlane.defaultTargetKey,
      "target_key",
      64,
      true,
    );
    if (input.task_id || input.source_machine || input.target_machine) {
      throw new NapCatNotifierError(
        "INVALID_ARGUMENT",
        "napcat_preview_configured_chat_file 不发送跨机任务索引；如需训练群任务文件，请使用 napcat_preview_chat_file",
      );
    }
    const normalizedInput = normalizeChatFileInput(input, maximumFileBytes);
    const targetCheck = await checkConfiguredTarget(binding, targetKey);
    return {
      bindingName: binding.bindingName,
      target: targetCheck.target,
      dedupeKey: normalizedInput.dedupeKey,
      deliveryId: normalizedInput.deliveryId,
      fileTransport: normalizedInput.fileTransport,
      filePath: normalizedInput.filePath,
      fileName: normalizedInput.fileName,
      fileBytes: normalizedInput.fileBytes,
      sha256: await sha256File(normalizedInput.filePath),
      message: buildChatFileCqMessage(normalizedInput),
    };
  }

  function selectChatFileAttachment(attachments, normalizedInput) {
    return (Array.isArray(attachments) ? attachments : []).find((attachment) =>
      attachment?.type === "file"
      && attachment.fileName === normalizedInput.fileName
      && (attachment.fileBytes === normalizedInput.fileBytes || attachment.fileBytes === null)
    ) ?? null;
  }

  async function sendChatFileToTarget(input, configuredTargetKey = "") {
    const binding = loadBinding();
    const normalizedInput = normalizeChatFileInput(input, maximumFileBytes);
    if (configuredTargetKey && (input.task_id || input.source_machine || input.target_machine)) {
      throw new NapCatNotifierError(
        "INVALID_ARGUMENT",
        "napcat_send_configured_chat_file 不发送跨机任务索引；如需训练群任务文件，请使用 napcat_send_chat_file",
      );
    }
    const fileSha256 = await sha256File(normalizedInput.filePath);
    const expectedAttachments = [{
      type: "file",
      fileId: "",
      fileName: normalizedInput.fileName,
      fileBytes: normalizedInput.fileBytes,
    }];
    const result = await sendFixedMessage(binding, {
      ...normalizedInput,
      message: buildChatFileCqMessage(normalizedInput),
      expectedAttachments,
    }, configuredTargetKey);

    const existing = result.existing ?? {};
    const verifiedAttachment = selectChatFileAttachment(result.verifiedAttachments, normalizedInput);
    const fileId = String(verifiedAttachment?.fileId ?? existing.fileId ?? "");
    const fileBusId = Number.isSafeInteger(verifiedAttachment?.busId)
      ? verifiedAttachment.busId
      : (Number.isSafeInteger(existing.fileBusId) ? existing.fileBusId : null);
    const fileMessageSeq = String(
      result.verificationEvidence?.messageSeq
      ?? result.messageId
      ?? existing.fileMessageSeq
      ?? existing.messageId
      ?? "",
    );
    const fileRealSeq = result.verificationEvidence?.deliveredRealSeq ?? existing.fileRealSeq ?? null;

    let chatFileStatePersistenceError = null;
    if (result.sent) {
      const state = loadState(statePath);
      state.entries[normalizedInput.dedupeKey] = {
        ...state.entries[normalizedInput.dedupeKey],
        fileTransport: FILE_TRANSPORT_CHAT_ATTACHMENT,
        fileName: normalizedInput.fileName,
        fileBytes: normalizedInput.fileBytes,
        sha256: fileSha256,
        fileId,
        fileMessageId: String(result.messageId ?? ""),
        fileMessageSeq,
        fileRealSeq,
        fileBusId,
        updatedAt: now().toISOString(),
      };
      chatFileStatePersistenceError = writeStateAfterSideEffect(state);
    }

    let taskIndex = null;
    if (!configuredTargetKey && normalizedInput.hasTaskId) {
      if ((result.verified || existing.verified) && fileId) {
        taskIndex = await sendTaskFileIndex(binding, normalizedInput, {
          fileTransport: FILE_TRANSPORT_CHAT_ATTACHMENT,
          fileId,
          messageSeq: fileMessageSeq,
          busId: fileBusId,
          fileName: normalizedInput.fileName,
          fileBytes: normalizedInput.fileBytes,
          sha256: fileSha256,
        });
      } else {
        taskIndex = {
          status: "blocked",
          sent: false,
          verified: false,
          duplicateSuppressed: false,
          reason: "chat_file_unverified",
          messageId: "",
          dedupeKey: taskFileIndexDedupeKey(normalizedInput.dedupeKey),
          verificationError: result.verificationError ?? null,
          error: null,
        };
      }
    }

    return {
      ...result,
      fileTransport: FILE_TRANSPORT_CHAT_ATTACHMENT,
      fileId,
      fileMessageId: String(result.messageId ?? existing.fileMessageId ?? ""),
      fileMessageSeq,
      fileRealSeq,
      fileBusId,
      fileName: normalizedInput.fileName,
      fileBytes: normalizedInput.fileBytes,
      sha256: fileSha256,
      chatFileStatePersisted: !chatFileStatePersistenceError,
      chatFileStatePersistenceError,
      ...(taskIndex ? { taskIndex } : {}),
    };
  }

  async function sendChatFile(input) {
    return sendChatFileToTarget(input);
  }

  async function sendConfiguredChatFile(input) {
    const binding = loadBinding();
    const controlPlane = requireControlPlane(binding);
    const targetKey = boundedString(
      input.target_key || controlPlane.defaultTargetKey,
      "target_key",
      64,
      true,
    );
    return sendChatFileToTarget(input, targetKey);
  }

  async function sendFixedMessage(binding, normalizedInput, configuredTargetKey = "") {
    const currentTime = now();
    const preview = {
      bindingName: binding.bindingName,
      event: normalizedInput.event,
      taskId: normalizedInput.taskId,
      runId: normalizedInput.runId,
      dedupeKey: normalizedInput.dedupeKey,
      deliveryId: normalizedInput.deliveryId || "",
      message: normalizedInput.message,
    };
    const state = loadState(statePath);
    pruneState(state, binding.dedupeRetentionDays, currentTime);
    let existing = state.entries[normalizedInput.dedupeKey];
    if (existing && existing.status !== "failed_before_ack") {
      if (existing.status === "pending_send") {
        const reconciliationLock = acquireDedupeLock(statePath, normalizedInput.dedupeKey, currentTime);
        if (reconciliationLock.release) {
          try {
            const currentState = loadState(statePath);
            const currentEntry = currentState.entries[normalizedInput.dedupeKey] || existing;
            const reconciliation = await reconcilePendingGroupMessage(
              binding,
              normalizedInput,
              currentEntry,
              configuredTargetKey,
            );
            existing = reconciliation.entry;
          } finally {
            reconciliationLock.release();
          }
        }
      }
      return {
        sent: false,
        duplicateSuppressed: true,
        reason: existing.status === "pending_send" ? "previous_outcome_unknown" : "already_sent",
        existing,
      };
    }
    if (inFlight.has(normalizedInput.dedupeKey)) {
      return { sent: false, duplicateSuppressed: true, reason: "in_flight" };
    }

    if (normalizedInput.event === "heartbeat") {
      const minimumInterval = binding.minimumHeartbeatMinutes * 60000;
      const recentHeartbeat = Object.values(state.entries).find((entry) =>
        entry.event === "heartbeat"
        && entry.taskId === normalizedInput.taskId
        && String(entry.status || "").startsWith("sent_")
        && currentTime.getTime() - Date.parse(entry.updatedAt || entry.createdAt || "") < minimumInterval
      );
      if (recentHeartbeat) {
        return {
          sent: false,
          duplicateSuppressed: true,
          reason: "heartbeat_too_frequent",
          minimumHeartbeatMinutes: binding.minimumHeartbeatMinutes,
        };
      }
    }

    inFlight.add(normalizedInput.dedupeKey);
    let releaseDedupeLock = null;
    try {
      const targetCheck = configuredTargetKey
        ? await checkConfiguredTarget(binding, configuredTargetKey)
        : {
            ...(await checkTarget(binding)),
            target: null,
          };
      const resolvedTarget = configuredTargetKey
        ? targetCheck.target
        : {
            targetKey: "fixed-group",
            type: "group",
            id: binding.groupId,
            name: targetCheck.group.actualGroupName,
            memberCount: targetCheck.group.actualMemberCount,
          };
      const expectedAttachments = Array.isArray(normalizedInput.expectedAttachments)
        ? normalizedInput.expectedAttachments
        : expectedAttachmentsFromMessageText(preview.message);
      const expectedMessageSha256 = comparableDeliveryTextSha256(preview.message, expectedAttachments);
      const groupHistoryCheckpoint = resolvedTarget.type === "group"
        ? await captureGroupHistoryCheckpoint(resolvedTarget.id)
        : null;
      const lockResult = acquireDedupeLock(statePath, normalizedInput.dedupeKey, currentTime);
      releaseDedupeLock = lockResult.release;
      if (!releaseDedupeLock && lockResult.existingLock?.stale) {
        throw new NapCatNotifierError(
          "STALE_SEND_LOCK",
          "发现超过 15 分钟的发送锁，拒绝自动删除；请先确认旧通知进程已退出，再按 README 人工处理。",
          { details: lockResult.existingLock },
        );
      }
      if (!releaseDedupeLock) {
        return { sent: false, duplicateSuppressed: true, reason: "cross_process_in_flight" };
      }

      const claimedState = loadState(statePath);
      pruneState(claimedState, binding.dedupeRetentionDays, currentTime);
      const claimedExisting = claimedState.entries[normalizedInput.dedupeKey];
      if (claimedExisting && claimedExisting.status !== "failed_before_ack") {
        return {
          sent: false,
          duplicateSuppressed: true,
          reason: claimedExisting.status === "pending_send" ? "previous_outcome_unknown" : "already_sent",
          existing: claimedExisting,
        };
      }
      const previousAttempts = Number(claimedExisting?.attempts ?? 0);
      claimedState.entries[normalizedInput.dedupeKey] = {
        status: "pending_send",
        event: normalizedInput.event,
        taskId: normalizedInput.taskId,
        runId: normalizedInput.runId,
        deliveryId: normalizedInput.deliveryId || "",
        createdAt: claimedExisting?.createdAt || currentTime.toISOString(),
        updatedAt: currentTime.toISOString(),
        attempts: previousAttempts + 1,
        targetType: resolvedTarget.type,
        targetId: resolvedTarget.id,
        expectedMessageSha256,
        expectedAttachments,
        historyRealSeqBefore: groupHistoryCheckpoint?.maxRealSeq ?? null,
        historyMessageCountBefore: groupHistoryCheckpoint?.messageCount ?? null,
      };
      writeState(statePath, claimedState);

      let sendData;
      try {
        sendData = resolvedTarget.type === "private"
          ? await callOneBot("send_private_msg", {
              user_id: resolvedTarget.id,
              message: preview.message,
            })
          : await callOneBot("send_group_msg", {
              group_id: resolvedTarget.id,
              message: preview.message,
            });
      } catch (error) {
        const failedState = loadState(statePath);
        const entry = failedState.entries[normalizedInput.dedupeKey] || {};
        failedState.entries[normalizedInput.dedupeKey] = {
          ...entry,
          status: error.outcomeUnknown ? "pending_send" : "failed_before_ack",
          updatedAt: now().toISOString(),
          error: publicError(error),
        };
        try {
          writeState(statePath, failedState);
        } catch (stateError) {
          error.details = {
            ...(error.details ?? {}),
            statePersistenceError: publicError(stateError),
          };
        }
        throw error;
      }

      const messageId = String(sendData?.message_id ?? "");
      if (!messageId) {
        const missingMessageId = new NapCatNotifierError(
          "MESSAGE_ID_MISSING",
          "NapCat 返回成功但没有 message_id，发送结果未知",
          { outcomeUnknown: true },
        );
        const unknownState = loadState(statePath);
        unknownState.entries[normalizedInput.dedupeKey] = {
          ...unknownState.entries[normalizedInput.dedupeKey],
          status: "pending_send",
          updatedAt: now().toISOString(),
          error: publicError(missingMessageId),
        };
        const statePersistenceError = writeStateAfterSideEffect(unknownState);
        if (statePersistenceError) {
          missingMessageId.details = { statePersistenceError };
        }
        throw missingMessageId;
      }

      const sentState = loadState(statePath);
      sentState.entries[normalizedInput.dedupeKey] = {
        ...sentState.entries[normalizedInput.dedupeKey],
        status: "sent_unverified",
        messageId,
        updatedAt: now().toISOString(),
      };
      let statePersistenceError = writeStateAfterSideEffect(sentState);

      let verified = !binding.requireMessageVerification;
      let verificationError = null;
      let verificationEvidence = null;
      let verifiedAttachments = [];
      if (binding.requireMessageVerification) {
        try {
          const message = await callOneBot("get_msg", { message_id: messageId });
          const verifiedMessageId = String(message?.message_id ?? "");
          const verifiedGroupId = String(message?.group_id ?? "");
          const verifiedText = expectedMessageComparableText(oneBotMessageText(message), expectedAttachments);
          const expectedText = expectedMessageComparableText(preview.message, expectedAttachments);
          const verifiedSenderId = String(message?.sender?.user_id ?? message?.user_id ?? "");
          verifiedAttachments = oneBotDeferredAttachments(message);
          if (verifiedMessageId !== messageId) {
            throw new NapCatNotifierError("MESSAGE_VERIFY_ID_MISMATCH", "get_msg 返回的 message_id 不一致");
          }
          if (resolvedTarget.type === "group" && verifiedGroupId !== resolvedTarget.id) {
            throw new NapCatNotifierError("MESSAGE_VERIFY_GROUP_MISMATCH", "get_msg 返回的群号不是已配置目标群");
          }
          if (resolvedTarget.type === "private" && verifiedGroupId) {
            throw new NapCatNotifierError("MESSAGE_VERIFY_TYPE_MISMATCH", "get_msg 返回的消息不是私聊消息");
          }
          if (expectedAttachments.length && !messageHasExpectedAttachments(message, expectedAttachments)) {
            throw new NapCatNotifierError("MESSAGE_VERIFY_ATTACHMENT_MISMATCH", "get_msg 返回的媒体附件与发送内容不一致");
          }
          if ((!expectedAttachments.length || expectedText) && (!verifiedText || verifiedText !== expectedText)) {
            throw new NapCatNotifierError("MESSAGE_VERIFY_TEXT_MISMATCH", "get_msg 返回的通知正文与发送内容不一致");
          }
          if (verifiedSenderId && verifiedSenderId !== binding.expectedSelfId) {
            throw new NapCatNotifierError("MESSAGE_VERIFY_SENDER_MISMATCH", "get_msg 返回的发送账号与 binding 不一致");
          }
          if (resolvedTarget.type === "group") {
            verificationEvidence = await verifyGroupHistoryDelivery(
              resolvedTarget.id,
              preview.message,
              messageId,
              groupHistoryCheckpoint,
              binding.expectedSelfId,
              expectedAttachments,
            );
          } else {
            verificationEvidence = { evidence: "private_get_msg_verified" };
          }
          verified = true;
        } catch (error) {
          verificationError = publicError(error);
        }
      }

      const finalState = loadState(statePath);
      finalState.entries[normalizedInput.dedupeKey] = {
        ...finalState.entries[normalizedInput.dedupeKey],
        status: verified ? "sent_verified" : "sent_unverified",
        verified,
        messageId,
        verificationError,
        verificationEvidence,
        verifiedAttachments,
        userVisibilityVerified: false,
        updatedAt: now().toISOString(),
      };
      statePersistenceError = writeStateAfterSideEffect(finalState);

      return {
        sent: true,
        verified,
        messageId,
        verificationError,
        verificationEvidence,
        verifiedAttachments,
        userVisibilityVerified: false,
        target: configuredTargetKey ? resolvedTarget : targetCheck.group,
        identity: targetCheck.login,
        event: normalizedInput.event,
        taskId: normalizedInput.taskId,
        runId: normalizedInput.runId,
        dedupeKey: normalizedInput.dedupeKey,
        deliveryId: normalizedInput.deliveryId || "",
        ...persistenceResult(statePersistenceError),
      };
    } finally {
      if (releaseDedupeLock) releaseDedupeLock();
      inFlight.delete(normalizedInput.dedupeKey);
    }
  }

  async function sendTrainingEvent(input) {
    const binding = loadBinding();
    const normalizedInput = normalizeEventInput(input, binding);
    return sendFixedMessage(binding, {
      ...normalizedInput,
      message: buildTrainingMessage(normalizedInput, now()),
    });
  }

  async function sendTextMessage(input) {
    const binding = loadBinding();
    const normalizedInput = normalizeTextInput(input);
    return sendFixedMessage(binding, {
      ...normalizedInput,
      message: buildTextMessage(normalizedInput, now()),
    });
  }

  async function sendControlGroupMessage(input) {
    const binding = loadBinding();
    requireControlPlane(binding);
    const dedupeKey = boundedString(input.dedupe_key, "dedupe_key", 200, true);
    return sendFixedMessage(binding, {
      event: boundedString(input.event || "control", "event", 64, true),
      taskId: boundedString(input.task_id || "control-plane", "task_id", 128, true),
      runId: "",
      dedupeKey,
      deliveryId: "",
      message: boundedString(input.message, "message", 4000, true),
    });
  }

  async function sendConfiguredMessage(input) {
    const binding = loadBinding();
    const controlPlane = requireControlPlane(binding);
    const targetKey = boundedString(
      input.target_key || controlPlane.defaultTargetKey,
      "target_key",
      64,
      true,
    );
    const dedupeKey = boundedString(input.dedupe_key, "dedupe_key", 200, true);
    return sendFixedMessage(binding, {
      event: boundedString(input.event || "owner_alert", "event", 64, true),
      taskId: boundedString(input.task_id || "control-plane", "task_id", 128, true),
      runId: "",
      dedupeKey,
      deliveryId: "",
      message: boundedString(input.message, "message", 4000, true),
    }, targetKey);
  }

  const configuredFiles = createConfiguredFileAccess({
    loadBinding,
    checkConfiguredTarget,
    callOneBot,
    summarizeMessage: summarizeGroupMessage,
    fetchImpl,
    maximumFileBytes,
    fileDownloadTimeoutMs,
    ErrorClass: NapCatNotifierError,
  });

  function oneBotRelayFullText(message) {
    const MAX_RELAY_RAW_CHARS = 65536;
    if (Array.isArray(message?.message)) {
      const joined = message.message.map((segment) => {
        if (typeof segment === "string") return segment;
        if (segment?.type === "text") return String(segment?.data?.text ?? "");
        return "";
      }).join("");
      if (joined) return joined.slice(0, MAX_RELAY_RAW_CHARS);
    }
    if (typeof message?.raw_message === "string" && message.raw_message) {
      return decodeCqValue(message.raw_message).slice(0, MAX_RELAY_RAW_CHARS);
    }
    if (typeof message?.message === "string" && message.message) {
      return decodeCqValue(message.message).slice(0, MAX_RELAY_RAW_CHARS);
    }
    return "";
  }

  function summarizeRelayHistoryMessage(message, expectedSelfId) {
    const timestamp = Number(message?.time ?? 0);
    const senderId = String(message?.sender?.user_id ?? message?.user_id ?? "");
    const postType = String(message?.post_type ?? "").trim();
    const messageSentType = String(message?.message_sent_type ?? "").trim();
    const explicitSelf = postType === "message_sent" || messageSentType === "self";
    return {
      messageId: String(message?.message_id ?? ""),
      messageSeq: String(message?.message_seq ?? message?.message_id ?? ""),
      realSeq: String(message?.real_seq ?? "").trim(),
      time: Number.isFinite(timestamp) && timestamp > 0 ? new Date(timestamp * 1000).toISOString() : null,
      senderId,
      isSelf: Boolean((expectedSelfId && senderId === String(expectedSelfId)) || explicitSelf),
      postType,
      messageSentType,
      text: oneBotRelayFullText(message),
    };
  }

  async function callOneBotRelay(action, params = {}, optionsOrTimeout = {}) {
    if (typeof optionsOrTimeout === "number") {
      return callOneBot(action, params, optionsOrTimeout, { rejectRedirect: true });
    }
    const opts = optionsOrTimeout && typeof optionsOrTimeout === "object" ? optionsOrTimeout : {};
    const reqTimeout = Number.isSafeInteger(opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : timeoutMs;
    return callOneBot(action, params, reqTimeout, {
      ...(opts.signal ? { signal: opts.signal } : {}),
      rejectRedirect: opts.rejectRedirect !== false,
    });
  }

  async function relayVerifyAccountOnline(expectedSelfId, options = {}) {
    const normalizedExpected = String(expectedSelfId ?? "").trim();
    if (!normalizedExpected) {
      throw new NapCatNotifierError("SELF_ID_MISSING", "中继账号核验必须提供有效的 expectedSelfId");
    }
    const runtimeStatus = await callOneBotRelay("get_status", {}, options);
    if (runtimeStatus?.online !== true || runtimeStatus?.good !== true) {
      throw new NapCatNotifierError("NAPCAT_NOT_READY", "NapCat 当前不在线或状态异常");
    }
    const loginInfo = await callOneBotRelay("get_login_info", {}, options);
    const actualSelfId = String(loginInfo?.user_id ?? loginInfo?.self_id ?? "");
    const actualNickname = String(loginInfo?.nickname ?? "");
    if (actualSelfId !== normalizedExpected) {
      throw new NapCatNotifierError("SELF_ID_MISMATCH", "当前 NapCat 登录账号与期望账号不一致", {
        details: { expectedSelfId: normalizedExpected, actualSelfId },
      });
    }
    return { runtimeStatus, actualSelfId, actualNickname };
  }

  async function relayVerifyGroupIdentity({
    groupId,
    expectedGroupName = "",
    expectedMemberCount = null,
    verifyMemberCount = false,
  }, options = {}) {
    if (verifyMemberCount === true && (!Number.isSafeInteger(expectedMemberCount) || expectedMemberCount < 1)) {
      throw new NapCatNotifierError("GROUP_MEMBER_COUNT_MISSING", "启用 verifyMemberCount 时必须提供正整数 expectedMemberCount", {
        details: { groupId: String(groupId) },
      });
    }
    const groupInfo = await callOneBotRelay("get_group_info", { group_id: String(groupId), no_cache: true }, options);
    const actualGroupId = String(groupInfo?.group_id ?? "");
    const actualGroupName = String(groupInfo?.group_name ?? "");
    const actualMemberCount = Number(groupInfo?.member_count ?? 0);
    if (actualGroupId !== String(groupId)) {
      throw new NapCatNotifierError("GROUP_ID_MISMATCH", "OneBot 返回的群号与中继配置不一致", {
        details: { expected: String(groupId), actual: actualGroupId },
      });
    }
    if (expectedGroupName && actualGroupName !== expectedGroupName) {
      throw new NapCatNotifierError("GROUP_NAME_MISMATCH", "目标中继群名与配置不一致", {
        details: { expected: expectedGroupName, actual: actualGroupName },
      });
    }
    if (verifyMemberCount === true && actualMemberCount !== expectedMemberCount) {
      throw new NapCatNotifierError("GROUP_MEMBER_COUNT_MISMATCH", "目标中继群成员数与配置不一致", {
        details: { expected: expectedMemberCount, actual: actualMemberCount },
      });
    }
    return { actualGroupId, actualGroupName, actualMemberCount };
  }

  async function relayReadGroupHistoryMultiPage(groupId, maxPages = 10, expectedSelfId = "", options = {}) {
    const PAGE_SIZE = 50;
    const effectiveMaxPages = Math.max(1, Math.min(50, Number(maxPages) || 10));
    const shouldStopAfterPage = typeof options?.shouldStopAfterPage === "function" ? options.shouldStopAfterPage : null;
    const messagesByKey = new Map();
    const seenCursors = new Set();
    let cursor = "";
    let pagesScanned = 0;
    let stopReason = "page_limit_reached";
    while (pagesScanned < effectiveMaxPages) {
      options?.signal?.throwIfAborted?.();
      const history = await callOneBotRelay("get_group_msg_history", {
        group_id: String(groupId),
        ...(cursor ? { message_seq: cursor } : {}),
        count: PAGE_SIZE,
        reverse_order: false,
        disable_get_url: true,
        parse_mult_msg: false,
        quick_reply: false,
      }, options);
      const rawMessages = Array.isArray(history?.messages) ? history.messages : [];
      const page = rawMessages.map((msg) => summarizeRelayHistoryMessage(msg, expectedSelfId));
      pagesScanned += 1;
      let added = 0;
      for (const message of page) {
        const key = `${message.messageId}\0${message.messageSeq}\0${message.realSeq}\0${message.time}`;
        if (messagesByKey.has(key)) continue;
        messagesByKey.set(key, message);
        added += 1;
      }
      if (!page.length || added === 0 || rawMessages.length < PAGE_SIZE) {
        stopReason = "history_exhausted";
        break;
      }
      if (shouldStopAfterPage && shouldStopAfterPage(page) === true) {
        stopReason = "anchor_or_bootstrap_reached";
        break;
      }
      const numericMessageSeqs = page
        .map((message) => numericRealSeq(message.messageSeq))
        .filter((value) => value !== null);
      const nextCursor = numericMessageSeqs.length ? String(Math.min(...numericMessageSeqs)) : "";
      const currentCursor = numericRealSeq(cursor);
      if (
        !nextCursor
        || seenCursors.has(nextCursor)
        || (currentCursor !== null && Number(nextCursor) >= currentCursor)
      ) {
        stopReason = "missing_or_repeated_cursor";
        break;
      }
      seenCursors.add(nextCursor);
      cursor = nextCursor;
    }
    return {
      messages: [...messagesByKey.values()],
      pagesScanned,
      stopReason,
    };
  }

  async function relayCaptureGroupHistoryCheckpoint(groupId, expectedSelfId = "", options = {}) {
    const history = await callOneBotRelay("get_group_msg_history", {
      group_id: String(groupId),
      count: 50,
      reverse_order: false,
      disable_get_url: true,
      parse_mult_msg: false,
      quick_reply: false,
    }, options);
    const rawMessages = Array.isArray(history?.messages) ? history.messages : [];
    const messages = rawMessages.map((msg) => summarizeRelayHistoryMessage(msg, expectedSelfId));
    const realSeqValues = messages
      .map((message) => numericRealSeq(message.realSeq))
      .filter((value) => value !== null);
    return {
      maxRealSeq: realSeqValues.length ? Math.max(...realSeqValues) : null,
      messageCount: messages.length,
    };
  }

  async function relayVerifyGroupHistoryDelivery(
    groupId,
    expectedMessage,
    expectedMessageId,
    checkpoint,
    expectedSelfId,
    options = {},
  ) {
    const history = await callOneBotRelay("get_group_msg_history", {
      group_id: String(groupId),
      count: 50,
      reverse_order: false,
      disable_get_url: true,
      parse_mult_msg: false,
      quick_reply: false,
    }, options);
    const rawMessages = Array.isArray(history?.messages) ? history.messages : [];
    const messages = rawMessages.map((msg) => summarizeRelayHistoryMessage(msg, expectedSelfId));
    const normalizeLineEndings = (v) => String(v ?? "").replace(/\r\n?/g, "\n");
    const expectedNorm = normalizeLineEndings(expectedMessage);
    const candidate = messages.find((message) =>
      message.messageId === String(expectedMessageId)
      && normalizeLineEndings(message.text) === expectedNorm
    );
    if (!candidate) {
      throw new NapCatNotifierError("MESSAGE_VERIFY_HISTORY_MISSING", "中继群历史没有找到本次消息的完整独立记录");
    }
    if (candidate.senderId && expectedSelfId && candidate.senderId !== String(expectedSelfId)) {
      throw new NapCatNotifierError("MESSAGE_VERIFY_HISTORY_SENDER_MISMATCH", "中继群历史中的匹配消息属于另一个发送账号");
    }
    if (!candidate.isSelf) {
      throw new NapCatNotifierError("MESSAGE_VERIFY_HISTORY_NOT_SELF", "中继群历史中的匹配消息不是当前 OneBot 账号的发送记录");
    }
    const beforeRealSeq = numericRealSeq(checkpoint?.maxRealSeq);
    const deliveredRealSeq = numericRealSeq(candidate.realSeq);
    const emptyHistoryCheckpoint = Number(checkpoint?.messageCount) === 0;
    const realSeqAdvanced = deliveredRealSeq !== null
      && (beforeRealSeq === null ? emptyHistoryCheckpoint : deliveredRealSeq > beforeRealSeq);
    if (!realSeqAdvanced) {
      throw new NapCatNotifierError("MESSAGE_VERIFY_HISTORY_NOT_VISIBLE", "中继群历史仅见本地回显且真实序号未前进", {
        details: {
          realSeqBefore: beforeRealSeq,
          deliveredRealSeq,
          postType: candidate.postType,
          messageSentType: candidate.messageSentType,
        },
      });
    }
    return {
      evidence: beforeRealSeq === null
        ? "onebot_action_and_first_self_history_record"
        : "onebot_action_and_self_history_sequence_advanced",
      realSeqAdvanced,
      realSeqBefore: beforeRealSeq,
      deliveredRealSeq,
      messageSeq: candidate.messageSeq,
      postType: candidate.postType,
      messageSentType: candidate.messageSentType,
    };
  }

  const relayTransport = {
    callOneBot: callOneBotRelay,
    verifyAccountOnline: relayVerifyAccountOnline,
    verifyGroupIdentity: relayVerifyGroupIdentity,
    captureGroupHistoryCheckpoint: relayCaptureGroupHistoryCheckpoint,
    getGroupLatestRealSeq: relayCaptureGroupHistoryCheckpoint,
    verifyGroupHistoryDelivery: relayVerifyGroupHistoryDelivery,
    readGroupHistoryMultiPage: relayReadGroupHistoryMultiPage,
  };

  return {
    bindingPath,
    statePath,
    baseUrl,
    status,
    discoverTarget,
    getControlPlaneConfig,
    readRecentMessages,
    readConfiguredTargetMessages,
    readConfiguredRecent: configuredFiles.readConfiguredRecent,
    downloadConfiguredFile: configuredFiles.downloadConfiguredFile,
    groupFileStatus,
    previewTrainingEvent,
    previewTextMessage,
    previewFile,
    previewConfiguredFile,
    previewChatFile,
    previewConfiguredChatFile,
    downloadFile,
    sendTrainingEvent,
    sendTextMessage,
    sendControlGroupMessage,
    sendConfiguredMessage,
    sendFile,
    sendConfiguredFile,
    sendChatFile,
    sendConfiguredChatFile,
    _relayTransport: relayTransport,
  };
}

export function inspectLegacyTaskMetadata(text) {
  return structuredTaskMetadata(text);
}

export function inspectLegacyParsers(text, rawOneBotMessage = null) {
  return {
    taskMetadata: structuredTaskMetadata(text),
    fileIndex: taskFileIndexMetadata(text),
    controlSegments: oneBotControlSegments(rawOneBotMessage ?? { raw_message: text, message: [{ type: "text", data: { text } }] }),
  };
}
